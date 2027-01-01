package main

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"runtime"
	"strings"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/autostart"
	"github.com/ursishant/airbridge/server-go/internal/clipimg"
	"github.com/ursishant/airbridge/server-go/internal/config"
	"github.com/ursishant/airbridge/server-go/internal/directpipe"
	"github.com/ursishant/airbridge/server-go/internal/embedui"
	"github.com/ursishant/airbridge/server-go/internal/httpapi"
	"github.com/ursishant/airbridge/server-go/internal/hub"
	"github.com/ursishant/airbridge/server-go/internal/installer"
	"github.com/ursishant/airbridge/server-go/internal/lifecycle"
	"github.com/ursishant/airbridge/server-go/internal/maclaunch"
	"github.com/ursishant/airbridge/server-go/internal/netinfo"
	"github.com/ursishant/airbridge/server-go/internal/osclip"
	"github.com/ursishant/airbridge/server-go/internal/osinput"
	"github.com/ursishant/airbridge/server-go/internal/osmedia"
	"github.com/ursishant/airbridge/server-go/internal/persist"
	"github.com/ursishant/airbridge/server-go/internal/ratelimit"
	"github.com/ursishant/airbridge/server-go/internal/security"
	"github.com/ursishant/airbridge/server-go/internal/share"
	"github.com/ursishant/airbridge/server-go/internal/state"
	"github.com/ursishant/airbridge/server-go/internal/tlscert"
	"github.com/ursishant/airbridge/server-go/internal/tray"
	"github.com/ursishant/airbridge/server-go/internal/updater"
	"github.com/ursishant/airbridge/server-go/internal/uploads"
	"github.com/ursishant/airbridge/server-go/internal/vault"
)

const serverUsageText = `Usage: airbridge-server [options | command]

Start the standalone AirBridge local host server.

Server options:
  --hidden       Start without automatically opening the browser
  --no-tray      Disable the native system tray / menu bar helper
  -h, --help     Show this help message
  -v, --version  Show version information

Installer commands:
  install        Configure AirBridge directories, config, and optional autostart
  uninstall      Remove AirBridge service, shortcuts, and installed binary
  autostart      Manage login autostart (status, enable, disable)

Note: Transfer CLI subcommands (discover, send, ls, get, clipboard, peers, completions)
are provided by the Node.js ` + "`airbridge`" + ` CLI (bin/airbridge.js).
Install it from a repository checkout with: npm link
`

func runCLI(args []string, opts installer.Options) (bool, error) {
	if len(args) == 0 {
		return false, nil
	}

	switch args[0] {
	case "install":
		return true, installer.RunInstall(args[1:], opts)
	case "uninstall":
		return true, installer.RunUninstall(args[1:], opts)
	case "autostart":
		return true, installer.RunAutostart(args[1:], opts)
	case "mac-launch":
		return true, maclaunch.Run(args[1:], maclaunch.Options{
			HomeDir:  opts.HomeDir,
			ExecPath: opts.ExecPath,
			RunCmd:   opts.RunCmd,
			Stdout:   opts.Stdout,
			Stderr:   opts.Stderr,
		})
	}

	stdout := opts.Stdout
	if stdout == nil {
		stdout = os.Stdout
	}

	var unknown []string
	showHelp := false
	showVersion := false
	for _, arg := range args {
		switch arg {
		case "--hidden", "--no-tray":
		case "-h", "--help":
			showHelp = true
		case "-v", "--version":
			showVersion = true
		default:
			unknown = append(unknown, arg)
		}
	}

	if len(unknown) > 0 {
		return true, fmt.Errorf(
			"unknown argument(s): %s\n"+
				"airbridge-server starts the standalone AirBridge host server and does not implement transfer CLI subcommands.\n"+
				"To run CLI commands (discover, send, ls, get, clipboard, peers, completions), install the Node.js `airbridge` CLI:\n"+
				"  git clone https://github.com/ursishant/airbridge.git && cd airbridge && npm link\n"+
				"  airbridge %s\n\n"+
				"Run 'airbridge-server --help' for supported server options.",
			strings.Join(unknown, " "),
			strings.Join(args, " "),
		)
	}

	if showHelp {
		_, err := fmt.Fprint(stdout, serverUsageText)
		return true, err
	}
	if showVersion {
		_, err := fmt.Fprintf(stdout, "airbridge-server %s\n", config.Version)
		return true, err
	}

	return false, nil
}

func resolveStartupConfig(cfg config.Config, snap persist.Snapshot, hasSnap bool, getenv func(string) string, st *state.Store) config.Config {
	if hasSnap && snap.NetworkSettings != nil {
		st.SetNetworkSettings(*snap.NetworkSettings)
	} else {
		ns := st.NetworkSettings()
		ns.HTTPPort = cfg.Port
		ns.HTTPSPort = cfg.HTTPSPort
		st.SetNetworkSettings(ns)
	}

	// Resolve startup HTTP/HTTPS ports from persisted networkSettings (or config.json) unless env vars override.
	startupNet := netinfo.ResolveStartupNetworkConfig(getenv, st.NetworkSettings())
	if strings.TrimSpace(getenv("PORT")) == "" {
		cfg.Port = startupNet.HTTPPort
	}
	if strings.TrimSpace(getenv("HTTPS_PORT")) == "" {
		cfg.HTTPSPort = startupNet.HTTPSPort
	}
	if strings.TrimSpace(getenv("DISABLE_HTTPS")) == "" {
		cfg.DisableTLS = !startupNet.HTTPSEnabled
	}
	return cfg
}

func main() {
	if handled, err := runCLI(os.Args[1:], installer.Options{}); handled {
		if err != nil {
			fmt.Fprintf(os.Stderr, "error: %v\n", err)
			os.Exit(1)
		}
		return
	}

	updater.CleanupOldBinary()

	cfg := config.Load()

	st := state.New()
	sec := security.New()
	sh := share.New()
	dp := directpipe.New()
	snap, hasSnap, snapErr := persist.Load(cfg.DataDir)
	if snapErr == nil && hasSnap {
		st.Restore(snap.Clipboard, snap.Chat)
		sec.RestoreOffice(snap.OfficeSecurity, snap.ApprovedDevices, snap.TargetedFiles)
		sec.PruneExpiredTargeted(time.Now().UnixMilli())
		sh.Restore(snap.ShareLinks)
		if snap.RoomSettings != nil {
			st.SetRoomSettings(*snap.RoomSettings)
		}
		if snap.HostClipboardSync != nil {
			st.SetHostClipboardSync(*snap.HostClipboardSync)
		}
		if strings.TrimSpace(snap.VaultDestination) != "" {
			st.SetVaultDestination(snap.VaultDestination)
		}
		if snap.OfficeSecurity.SchemaVersion < 2 {
			_ = persist.SaveConfig(cfg.DataDir, persist.BuildConfigSnapshot(st, sec, sh))
		}
	}

	// Restore persisted vaultDestination on boot unless AIRBRIDGE_UPLOADS_DIR is explicitly set.
	uploadsDir := cfg.UploadsDir
	if strings.TrimSpace(os.Getenv("AIRBRIDGE_UPLOADS_DIR")) == "" {
		if persistedDest := st.VaultDestination(); persistedDest != "" && vault.IsUsableDirectory(persistedDest) {
			uploadsDir = persistedDest
		}
	}

	cfg = resolveStartupConfig(cfg, snap, snapErr == nil && hasSnap, os.Getenv, st)

	store, err := vault.Open(uploadsDir)
	if err != nil {
		log.Fatalf("failed to open vault directory %q: %v", uploadsDir, err)
	}

	clipStore, err := clipimg.Open(cfg.DataDir)
	if err != nil {
		log.Fatalf("failed to open clipboard image store under %q: %v", cfg.DataDir, err)
	}
	defer clipStore.Close()

	uploadMgr, err := uploads.Open(cfg.DataDir)
	if err != nil {
		log.Fatalf("failed to open chunk upload store under %q: %v", cfg.DataDir, err)
	}
	defer uploadMgr.Close()

	hb := hub.New(st, clipStore)
	info := netinfo.DetectWithSettings(st.NetworkSettings())
	embedded := embedui.FS()
	upd := updater.New(cfg.Version, embedded != nil)
	rl := ratelimit.New(st.NetworkSettings().TransferRateLimitBytesPerSec)

	configWriter := persist.NewWriter(0, func() error {
		return persist.SaveConfig(cfg.DataDir, persist.BuildConfigSnapshot(st, sec, sh))
	})
	historyWriter := persist.NewWriter(50*time.Millisecond, func() error {
		return persist.SaveHistory(cfg.DataDir, persist.BuildHistorySnapshot(st))
	})

	clipWatcher := osclip.New(osclip.Config{
		SeedOnStart: true,
		CanSync: func() bool {
			return hb.ConnectedCount() > 0 && st.RoomSettings().AllowClipboard && !st.HostClipboardSync().Paused
		},
		ExcludePasswords: func() bool {
			return st.HostClipboardSync().ExcludePasswords
		},
		OnText: func(text string) {
			if !st.RoomSettings().AllowClipboard || st.HostClipboardSync().Paused {
				return
			}
			item := st.NewTextClip(text, info.Hostname, "", 0)
			st.AddClipboard(item)
			historyWriter.MarkDirty()
			hb.Broadcast(map[string]any{
				"type":    "clipboard_sync",
				"payload": item,
			})
		},
		OnImage: func(data []byte, filename string) {
			if !st.RoomSettings().AllowClipboard || st.HostClipboardSync().Paused {
				return
			}
			saved, saveErr := clipStore.Save(data, filename)
			if saveErr != nil {
				return
			}
			item := state.ClipboardItem{
				ID:        saved.ID,
				Kind:      "image",
				Text:      "",
				ImageID:   saved.ImageID,
				ImageURL:  saved.ImageURL,
				MimeType:  saved.MimeType,
				Size:      saved.Size,
				Filename:  saved.Filename,
				SHA256:    saved.SHA256,
				From:      info.Hostname,
				Timestamp: saved.Timestamp,
			}
			st.AddClipboard(item)
			clipStore.PruneTo(state.ClipboardImageIDs(st.ClipboardHistory()))
			historyWriter.MarkDirty()
			hb.Broadcast(map[string]any{
				"type":    "clipboard_sync",
				"payload": item,
			})
		},
	})
	clipCaps := clipWatcher.Capabilities()
	if clipCaps.Platform == "linux" && clipCaps.DisplayServer != "none" {
		if !clipCaps.CanRead {
			log.Printf("warning: host clipboard sync disabled on Linux (%s): no clipboard tool found. %s", clipCaps.DisplayServer, clipCaps.Hint)
		} else if !clipCaps.CanReadImage {
			log.Printf("warning: host clipboard image sync unavailable on Linux (%s, using %s): %s", clipCaps.DisplayServer, clipCaps.ReadTool, clipCaps.Hint)
		}
	}
	var autostartEnabled atomic.Bool
	var trayMgrPtr atomic.Pointer[tray.Manager]
	refreshTray := func() {
		if tm := trayMgrPtr.Load(); tm != nil {
			tm.Refresh()
		}
	}

	mediaCtrl := osmedia.New(osmedia.Config{})
	mediaPoller := osmedia.NewPoller(osmedia.PollerConfig{
		Controller: mediaCtrl,
		IsEnabled: func() bool {
			return st.RoomSettings().AllowRemoteMediaControl
		},
		HasClients: func() bool {
			return hb.ActiveClientCount() > 0
		},
		OnUpdate: func(ms osmedia.MediaState) {
			hb.Broadcast(map[string]any{
				"type":    "media_state_update",
				"payload": ms,
			})
		},
	})
	hb.SetMediaHooks(mediaCtrl, mediaPoller.NotifyStateChanged, mediaPoller.RecordBroadcastState)
	inputCtrl := osinput.New(osinput.Config{})
	defer inputCtrl.Shutdown()
	hb.SetInputController(inputCtrl)
	hb.SetClipboardHooks(
		func() {
			clipWatcher.NotifyStateChanged()
			mediaPoller.NotifyStateChanged()
			go refreshTray()
		},
		func(text string) {
			if st.HostClipboardSync().Paused {
				return
			}
			clipWatcher.SetLastText(text)
			go func() { _ = clipWatcher.WriteText(text) }()
		},
		clipWatcher.SetLastText,
		historyWriter.MarkDirty,
	)

	var tlsBundle *tlscert.Bundle
	var httpsListener net.Listener
	httpsPort := 0
	tlsStatus := "disabled"
	tlsErrMsg := ""
	if !cfg.DisableTLS {
		bundle, tlsErr := tlscert.LoadOrCreate(cfg.DataDir, info.Hostname, info.AllIPs)
		if tlsErr != nil {
			tlsStatus = "error"
			tlsErrMsg = tlsErr.Error()
			log.Printf("warning: failed to prepare TLS certificate: %v (HTTPS disabled)", tlsErr)
		} else {
			httpsAddr := fmt.Sprintf("%s:%d", cfg.Host, cfg.HTTPSPort)
			rawLn, lnErr := net.Listen("tcp", httpsAddr)
			if lnErr != nil {
				tlsStatus = "error"
				tlsErrMsg = lnErr.Error()
				log.Printf("warning: failed to listen on HTTPS %s: %v (HTTPS disabled)", httpsAddr, lnErr)
			} else {
				ln := tls.NewListener(&tunedListener{Listener: rawLn}, newHTTPSConfig(bundle.Cert))
				tlsBundle = bundle
				httpsListener = ln
				tlsStatus = "ready"
				if tcpAddr, ok := rawLn.Addr().(*net.TCPAddr); ok {
					httpsPort = tcpAddr.Port
				} else {
					httpsPort = cfg.HTTPSPort
				}
			}
		}
	}

	opts := httpapi.Options{
		State:           st,
		Clips:           clipStore,
		Hub:             hb,
		Uploads:         uploadMgr,
		Security:        sec,
		Shares:          sh,
		DirectPipe:      dp,
		OSClip:          clipWatcher,
		ConfigWriter:    configWriter,
		OnConfigChange:  configWriter.MarkDirty,
		OnHistoryChange: historyWriter.MarkDirty,
		OnAutostartChange: func(enabled bool) {
			autostartEnabled.Store(enabled)
			refreshTray()
		},
		OnTrayRefresh: refreshTray,
		Updater:       upd,
		EmbedFS:       embedded,
		HTTPSPort:     httpsPort,
		TLSStatus:     tlsStatus,
		TLSError:      tlsErrMsg,
		RateLimiter:   rl,
		DetectNet:     netinfo.DetectWithSettings,
		TrayGlobalRevokeHotkey: func() bool {
			if tm := trayMgrPtr.Load(); tm != nil {
				return tm.IsReady() && tm.Capabilities().GlobalRevokeHotkey
			}
			return false
		},
	}
	if tlsBundle != nil {
		opts.TLSCertPEM = tlsBundle.CACertPEM
		opts.TLSFingerprint = tlsBundle.CAFingerprint
		opts.TLSValidTo = tlsBundle.ValidTo
	}
	api := httpapi.New(cfg, store, info, opts)

	cleanupCtx, stopCleanup := context.WithCancel(context.Background())
	defer stopCleanup()
	clipWatcher.Start(cleanupCtx)
	defer clipWatcher.Stop()
	mediaPoller.Start(cleanupCtx)
	defer mediaPoller.Stop()
	go func() {
		ticker := time.NewTicker(5 * time.Minute)
		defer ticker.Stop()
		for {
			select {
			case <-cleanupCtx.Done():
				return
			case now := <-ticker.C:
				if sec.PruneExpiredTargeted(now.UnixMilli()) > 0 {
					configWriter.MarkDirty()
				}
				sec.PruneExpired()
				dp.PruneExpired()
				uploadMgr.ReapExpired(24 * time.Hour)
			}
		}
	}()

	if upd.Status().Enabled {
		go func() {
			timer := time.NewTimer(3 * time.Second)
			defer timer.Stop()
			select {
			case <-cleanupCtx.Done():
				return
			case <-timer.C:
				res := upd.CheckAndUpdate()
				if res.Status == "ready" {
					log.Printf("update downloaded: v%s (restart to apply)", res.DownloadedVersion)
				} else if res.Status == "error" && res.Error != "" {
					log.Printf("update check failed: %s", res.Error)
				}
			}
		}()
	}

	addr := fmt.Sprintf("%s:%d", cfg.Host, cfg.Port)
	srv := &http.Server{
		Addr:              addr,
		Handler:           api.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       300 * time.Second,
	}
	httpsErrLog := log.New(tlsNoiseFilter{out: os.Stderr}, "", log.LstdFlags)
	var httpsSrv *http.Server
	if httpsListener != nil {
		httpsSrv = &http.Server{
			Handler:           api.Handler(),
			ReadHeaderTimeout: 10 * time.Second,
			IdleTimeout:       300 * time.Second,
			ErrorLog:          httpsErrLog,
		}
	}

	httpLn, httpLnErr := net.Listen("tcp", addr)
	if httpLnErr != nil {
		log.Fatalf("failed to listen on %s: %v", addr, httpLnErr)
	}
	listenPort := cfg.Port
	if tcpAddr, ok := httpLn.Addr().(*net.TCPAddr); ok {
		listenPort = tcpAddr.Port
	}
	tunedHTTPLn := &tunedListener{Listener: httpLn}

	lc := lifecycle.New(lifecycle.Config{
		Host:      cfg.Host,
		DataDir:   cfg.DataDir,
		HostToken: sec.HostSecret(),
		Handler:   api.Handler(),
		GetHostname: func() string {
			return info.Hostname
		},
		GetIPs: func() []string {
			return netinfo.DetectWithSettings(st.NetworkSettings()).AllIPs
		},
		WrapListener: func(ln net.Listener) net.Listener {
			return &tunedListener{Listener: ln}
		},
		NewTLSConfig:  newHTTPSConfig,
		HTTPSErrorLog: httpsErrLog,
		OnRuntimeUpdated: func(newHTTPPort, newHTTPSPort int, bundle *tlscert.Bundle, status, errMsg string) {
			api.UpdateRuntime(newHTTPPort, newHTTPSPort, bundle, status, errMsg)
			refreshTray()
		},
		OnDrainWS: func(payload map[string]any, closeCode uint16, reason string) {
			hb.CloseAllWithEvent(payload, closeCode, reason)
		},
		OnStop: func() {
			if tm := trayMgrPtr.Load(); tm != nil {
				tm.Stop()
			}
			stopCleanup()
			sh.CloseAllSSE()
			_ = configWriter.Flush()
			_ = historyWriter.Flush()
		},
	})
	lc.AttachInitial(srv, tunedHTTPLn, listenPort, httpsSrv, httpsListener, httpsPort, tlsBundle)
	api.SetLifecycle(lc)
	api.UpdateRuntime(listenPort, httpsPort, tlsBundle, tlsStatus, tlsErrMsg)

	if tray.ShouldEnable(os.Args[1:], os.Getenv, runtime.GOOS) {
		exePath, _ := os.Executable()
		if helperPath := tray.FindHelper(runtime.GOOS, os.Getenv, exePath); helperPath != "" {
			if status, statusErr := autostart.GetStatus(autostart.Options{}); statusErr == nil {
				autostartEnabled.Store(status.Enabled)
			}
			var trayRestarting atomic.Bool
			resolveLiveURLs := func() (string, string, int) {
				liveNet := netinfo.DetectWithSettings(st.NetworkSettings())
				return resolveTrayURLs(liveNet, info.PrimaryIP, lc.ActiveRuntime(), listenPort)
			}
			trayMgr := tray.New(tray.Config{
				HelperPath: helperPath,
				Snapshot: func() tray.Snapshot {
					lanURL, httpsURL, _ := resolveLiveURLs()
					off := sec.OfficeStatus()
					hc := st.HostClipboardSync()
					rs := st.RoomSettings()
					devs := hb.RemoteDevices()
					return tray.Snapshot{
						LANURL:              lanURL,
						HTTPSURL:            httpsURL,
						ConnectedPeers:      len(devs),
						Peers:               buildTrayPeersWithLimit(devs, tray.MaxVisibleSubmenuPeers),
						OfficePINEnabled:    off.Enabled,
						OfficePIN:           off.PIN,
						HostClipboardPaused: hc.Paused,
						ExcludePasswords:    hc.ExcludePasswords,
						AllowClipboard:      rs.AllowClipboard,
						AllowRemoteInput:    rs.AllowRemoteInput,
						AutostartEnabled:    autostartEnabled.Load(),
						Restarting:          trayRestarting.Load() || lc.IsRebinding(),
					}
				},
				OnAction: func(actionID string) {
					tm := trayMgrPtr.Load()
					handleTrayAction(actionID, trayActionDeps{
						resolveURLs: resolveLiveURLs,
						openBrowser: openBrowser,
						writeClipboard: func(text string) error {
							clipWatcher.SetLastText(text)
							return clipWatcher.WriteText(text)
						},
						officeStatus: func() (bool, string) {
							off := sec.OfficeStatus()
							return off.Enabled, off.PIN
						},
						devices:        hb.RemoteDevices,
						connectedCount: hb.RemoteConnectedCount,
						sendToDevice:   hb.SendToDevice,
						hostName:       info.Hostname,
						roomAllowClipboard: func() bool {
							return st.RoomSettings().AllowClipboard
						},
						readHostClipboard: clipWatcher.ReadText,
						shareClipboardText: func(text string) {
							clipWatcher.SetLastText(text)
							item := st.NewTextClip(text, info.Hostname, "", 0)
							st.AddClipboard(item)
							historyWriter.MarkDirty()
							hb.Broadcast(map[string]any{
								"type":    "clipboard_sync",
								"payload": item,
							})
						},
						toggleHostClip: func() {
							toggleHostClipboardPaused(st, hb, configWriter.MarkDirty, clipWatcher.Reseed, clipWatcher.NotifyStateChanged)
						},
						toggleExcludePwd: func() {
							toggleHostClipboardExcludePasswords(st, hb, configWriter.MarkDirty, clipWatcher.NotifyStateChanged)
						},
						toggleRoomClip: func() {
							rs := st.RoomSettings()
							rs.AllowClipboard = !rs.AllowClipboard
							updated := st.SetRoomSettings(rs)
							configWriter.MarkDirty()
							hb.Broadcast(map[string]any{
								"type":         "room_settings_updated",
								"roomSettings": updated,
							})
							clipWatcher.NotifyStateChanged()
						},
						revokeRemoteInput: func() {
							rs := st.RoomSettings()
							if !rs.AllowRemoteInput {
								hb.NotifyInputSettingsChanged(false)
								return
							}
							rs.AllowRemoteInput = false
							updated := st.SetRoomSettings(rs)
							configWriter.MarkDirty()
							hb.NotifyInputSettingsChanged(false)
							hb.Broadcast(map[string]any{
								"type":         "room_settings_updated",
								"roomSettings": updated,
							})
						},
						toggleAutostart: func() error {
							var status autostart.Status
							var autoErr error
							if autostartEnabled.Load() {
								status, autoErr = autostart.Disable(autostart.Options{})
							} else {
								status, autoErr = autostart.Enable(autostart.Options{})
							}
							if autoErr != nil {
								return autoErr
							}
							autostartEnabled.Store(status.Enabled)
							return nil
						},
						isRebinding: lc.IsRebinding,
						isStopping:  lc.IsStopping,
						rebind: func() lifecycle.RebindResult {
							return lc.Rebind(st.NetworkSettings(), false)
						},
						stop:          lc.Stop,
						restarting:    &trayRestarting,
						setFeedback:   tm.SetFeedback,
						clearFeedback: tm.ClearFeedback,
						refresh:       tm.Refresh,
					})
				},
				OnDrop: func(evt tray.DropEvent) {
					tm := trayMgrPtr.Load()
					handleTrayDrop(evt, trayDropDeps{
						stagePaths: func(paths []string) (vault.StageResult, error) {
							activeStore, release := api.AcquireStore()
							defer release()
							policy := state.NormalizeCollisionPolicy(st.RoomSettings().CollisionPolicy)
							return activeStore.StageLocalPaths(paths, policy)
						},
						broadcastFilesUploaded: func(files []vault.StagedFile) {
							hb.Broadcast(map[string]any{
								"type":  "files_uploaded",
								"files": files,
							})
						},
						roomAllowClipboard: func() bool {
							return st.RoomSettings().AllowClipboard
						},
						shareClipboardText: func(text string) {
							clipWatcher.SetLastText(text)
							item := st.NewTextClip(text, info.Hostname, "", 0)
							st.AddClipboard(item)
							historyWriter.MarkDirty()
							hb.Broadcast(map[string]any{
								"type":    "clipboard_sync",
								"payload": item,
							})
						},
						setFeedback: tm.SetFeedback,
					})
				},
			})
			trayMgrPtr.Store(trayMgr)
			if trayMgr.Start(cleanupCtx) {
				defer trayMgr.Stop()
			}
		}
	}

	fmt.Println("============================================================")
	fmt.Printf("   AirBridge (Go engine v%s) - Phase 5 Side-by-Side\n", cfg.Version)
	fmt.Println("============================================================")
	fmt.Printf("  Default (LAN IP):  http://%s:%d\n", info.PrimaryIP, listenPort)
	fmt.Printf("  Localhost:         http://localhost:%d\n", listenPort)
	if httpsPort > 0 && tlsBundle != nil {
		fmt.Printf("  HTTPS (LAN IP):    https://%s:%d\n", info.PrimaryIP, httpsPort)
		fmt.Printf("  TLS Fingerprint:   %s\n", tlsBundle.Fingerprint)
	}
	fmt.Printf("  Save Directory:    %s\n", store.Dir())
	fmt.Printf("  Data Directory:    %s\n", cfg.DataDir)
	if cfg.PublicDir != "" {
		fmt.Printf("  Public Dir:        %s\n", cfg.PublicDir)
	} else if embedded != nil {
		fmt.Printf("  UI Bundle:         embedded\n")
	}
	fmt.Println("============================================================")

	errCh := make(chan error, 2)
	go func() {
		if err := srv.Serve(tunedHTTPLn); err != nil && err != http.ErrServerClosed {
			errCh <- err
		}
	}()
	if httpsSrv != nil {
		go func() {
			if err := httpsSrv.Serve(httpsListener); err != nil && err != http.ErrServerClosed {
				log.Printf("HTTPS server error: %v", err)
			}
		}()
	}

	if cfg.AutoOpen {
		openURL := fmt.Sprintf("http://localhost:%d", listenPort)
		go func() {
			if err := openBrowser(openURL); err != nil {
				log.Printf("warning: failed to open browser for %s: %v", openURL, err)
			}
		}()
	}

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)

	select {
	case err := <-errCh:
		if err != nil {
			_ = lc.Stop()
			log.Fatalf("server error: %v", err)
		}
	case <-lc.StopChan():
		log.Printf("server stopped via host API")
		api.WaitPendingRelaunch()
	case sig := <-sigCh:
		log.Printf("received %s, shutting down gracefully", sig)
		_ = lc.Stop()
	}
}

const (
	tcpKeepAlivePeriod = 60 * time.Second
	tcpSocketBufBytes  = 8 << 20
)

func newHTTPSConfig(cert tls.Certificate) *tls.Config {
	return &tls.Config{
		Certificates:           []tls.Certificate{cert},
		MinVersion:             tls.VersionTLS12,
		MaxVersion:             tls.VersionTLS13,
		SessionTicketsDisabled: false,
	}
}

type tunedListener struct {
	net.Listener
}

func (l *tunedListener) Accept() (net.Conn, error) {
	conn, err := l.Listener.Accept()
	if err != nil {
		return nil, err
	}
	if tcp, ok := conn.(*net.TCPConn); ok {
		_ = tcp.SetNoDelay(true)
		_ = tcp.SetKeepAlive(true)
		_ = tcp.SetKeepAlivePeriod(tcpKeepAlivePeriod)
		_ = tcp.SetReadBuffer(tcpSocketBufBytes)
		_ = tcp.SetWriteBuffer(tcpSocketBufBytes)
	}
	return conn, nil
}

type tlsNoiseFilter struct {
	out *os.File
}

func (f tlsNoiseFilter) Write(p []byte) (int, error) {
	msg := string(p)
	// Suppress expected self-signed cert probe rejections from unpinned browsers.
	if strings.Contains(msg, "TLS handshake error") &&
		(strings.Contains(msg, "tls: unknown certificate") ||
			strings.Contains(msg, "tls: bad certificate") ||
			strings.Contains(msg, "tls: client offered only unsupported versions") ||
			strings.HasSuffix(strings.TrimSpace(msg), ": EOF")) {
		return len(p), nil
	}
	return f.out.Write(p)
}

func resolveTrayURLs(liveNet netinfo.Info, fallbackIP string, rt netinfo.RuntimePorts, fallbackHTTPPort int) (lanURL string, httpsURL string, httpPort int) {
	primaryIP := strings.TrimSpace(liveNet.PrimaryIP)
	if primaryIP == "" {
		primaryIP = strings.TrimSpace(fallbackIP)
	}
	if primaryIP == "" {
		primaryIP = "localhost"
	}
	httpPort = rt.HTTPPort
	if httpPort <= 0 {
		httpPort = fallbackHTTPPort
	}
	lanURL = fmt.Sprintf("http://%s:%d", primaryIP, httpPort)
	if rt.HTTPSEnabled && rt.HTTPSPort != nil && *rt.HTTPSPort > 0 {
		httpsURL = fmt.Sprintf("https://%s:%d", primaryIP, *rt.HTTPSPort)
	}
	return lanURL, httpsURL, httpPort
}

func toggleHostClipboardPaused(
	st *state.Store,
	hb *hub.Hub,
	markConfigDirty func(),
	reseedClip func(),
	notifyClipChanged func(),
) state.HostClipboardSyncPolicy {
	cur := st.HostClipboardSync()
	nextPaused := !cur.Paused
	prev, next := st.UpdateHostClipboardSync(&nextPaused, nil)
	if markConfigDirty != nil {
		markConfigDirty()
	}
	if prev.Paused && !next.Paused && reseedClip != nil {
		reseedClip()
	}
	if hb != nil {
		hb.BroadcastHostOnly(map[string]any{
			"type":              "host_clipboard_policy_updated",
			"hostClipboardSync": next,
		})
	}
	if notifyClipChanged != nil {
		notifyClipChanged()
	}
	return next
}

func toggleHostClipboardExcludePasswords(
	st *state.Store,
	hb *hub.Hub,
	markConfigDirty func(),
	notifyClipChanged func(),
) state.HostClipboardSyncPolicy {
	cur := st.HostClipboardSync()
	nextExclude := !cur.ExcludePasswords
	_, next := st.UpdateHostClipboardSync(nil, &nextExclude)
	if markConfigDirty != nil {
		markConfigDirty()
	}
	if hb != nil {
		hb.BroadcastHostOnly(map[string]any{
			"type":              "host_clipboard_policy_updated",
			"hostClipboardSync": next,
		})
	}
	if notifyClipChanged != nil {
		notifyClipChanged()
	}
	return next
}

func buildTrayPeers(devs []state.DeviceInfo) []tray.Peer {
	return buildTrayPeersWithLimit(devs, tray.MaxVisiblePeers)
}

func buildTrayPeersWithLimit(devs []state.DeviceInfo, maxPeers int) []tray.Peer {
	if len(devs) == 0 || maxPeers <= 0 {
		return nil
	}
	limit := min(len(devs), maxPeers)
	peers := make([]tray.Peer, 0, limit)
	for _, d := range devs[:limit] {
		peers = append(peers, tray.Peer{
			ID:         d.ID,
			Name:       d.Name,
			OS:         d.OS,
			DeviceType: d.DeviceType,
		})
	}
	return peers
}

type trayActionDeps struct {
	resolveURLs        func() (lanURL string, httpsURL string, httpPort int)
	openBrowser        func(url string) error
	writeClipboard     func(text string) error
	officeStatus       func() (enabled bool, pin string)
	devices            func() []state.DeviceInfo
	connectedCount     func() int
	sendToDevice       func(targetID string, msg any) bool
	hostName           string
	roomAllowClipboard func() bool
	readHostClipboard  func() (string, error)
	shareClipboardText func(text string)
	toggleHostClip     func()
	toggleExcludePwd   func()
	toggleRoomClip     func()
	revokeRemoteInput  func()
	toggleAutostart    func() error
	isRebinding        func() bool
	isStopping         func() bool
	rebind             func() lifecycle.RebindResult
	stop               func() error
	restarting         *atomic.Bool
	setFeedback        func(msg string)
	clearFeedback      func()
	refresh            func()
}

func handleTrayAction(actionID string, deps trayActionDeps) {
	lanURL, _, port := deps.resolveURLs()
	setFeedback := func(msg string) {
		if deps.setFeedback != nil {
			deps.setFeedback(msg)
		}
	}
	clearFeedback := func() {
		if deps.clearFeedback != nil {
			deps.clearFeedback()
		}
	}
	refresh := func() {
		if deps.refresh != nil {
			deps.refresh()
		}
	}

	switch actionID {
	case "open_dashboard":
		if err := deps.openBrowser(fmt.Sprintf("http://localhost:%d", port)); err != nil {
			log.Printf("warning: failed to open dashboard: %v", err)
			setFeedback("Failed to open AirBridge")
			return
		}
		clearFeedback()
	case "copy_lan_url":
		if err := deps.writeClipboard(lanURL); err != nil {
			log.Printf("warning: failed to copy LAN URL: %v", err)
			setFeedback("Failed to copy LAN URL")
			return
		}
		clearFeedback()
		refresh()
	case "copy_room_pin":
		enabled, pin := deps.officeStatus()
		if !enabled || strings.TrimSpace(pin) == "" {
			log.Printf("warning: failed to copy Room PIN: room PIN unavailable")
			setFeedback("Room PIN unavailable")
			return
		}
		if err := deps.writeClipboard(pin); err != nil {
			log.Printf("warning: failed to copy Room PIN: %v", err)
			setFeedback("Failed to copy Room PIN")
			return
		}
		clearFeedback()
	case tray.ActionRevokeRemoteInput:
		if deps.revokeRemoteInput != nil {
			deps.revokeRemoteInput()
			setFeedback("Remote control revoked")
			refresh()
		}
	case tray.ActionSendClipboardToPeers:
		if deps.roomAllowClipboard != nil && !deps.roomAllowClipboard() {
			setFeedback("Room clipboard sync is disabled")
			return
		}
		if deps.connectedCount != nil && deps.connectedCount() <= 0 {
			setFeedback("No connected peers")
			return
		}
		if deps.readHostClipboard == nil || deps.shareClipboardText == nil {
			setFeedback("Host clipboard unavailable")
			return
		}
		text, err := deps.readHostClipboard()
		if err != nil {
			if errors.Is(err, osclip.ErrClipboardExcluded) {
				setFeedback("Clipboard excluded (password protection)")
				return
			}
			if errors.Is(err, osclip.ErrClipboardUnavailable) {
				setFeedback("Host clipboard unavailable")
				return
			}
			log.Printf("warning: failed to read host clipboard: %v", err)
			setFeedback("Failed to read host clipboard")
			return
		}
		if strings.TrimSpace(text) == "" {
			setFeedback("Host clipboard is empty")
			return
		}
		if len(text) > state.MaxClipboardBytes {
			setFeedback("Host clipboard text is too large")
			return
		}
		deps.shareClipboardText(text)
		setFeedback("Sent clipboard to peers")
	case "toggle_host_clipboard_sync":
		deps.toggleHostClip()
		clearFeedback()
		refresh()
	case "toggle_exclude_passwords":
		deps.toggleExcludePwd()
		clearFeedback()
		refresh()
	case "toggle_room_clipboard":
		deps.toggleRoomClip()
		clearFeedback()
		refresh()
	case "toggle_autostart":
		if err := deps.toggleAutostart(); err != nil {
			log.Printf("warning: failed to toggle autostart: %v", err)
			setFeedback("Failed to update Launch at Startup")
			return
		}
		clearFeedback()
		refresh()
	case "restart_server":
		if (deps.isRebinding != nil && deps.isRebinding()) || (deps.isStopping != nil && deps.isStopping()) {
			return
		}
		if deps.restarting != nil && !deps.restarting.CompareAndSwap(false, true) {
			return
		}
		defer func() {
			if deps.restarting != nil {
				deps.restarting.Store(false)
			}
			refresh()
		}()
		clearFeedback()
		refresh()
		res := deps.rebind()
		if !res.OK {
			log.Printf("warning: failed to restart server: %s", res.Error)
			setFeedback("Failed to restart server")
		}
	case "quit_airbridge":
		clearFeedback()
		go func() {
			if err := deps.stop(); err != nil {
				log.Printf("warning: failed to quit AirBridge: %v", err)
				setFeedback("Failed to quit AirBridge")
			}
		}()
	default:
		if tray.IsPeerRingAction(actionID) {
			handleTrayRingPeer(actionID, deps, setFeedback, refresh)
		}
	}
}

func handleTrayRingPeer(actionID string, deps trayActionDeps, setFeedback func(string), refresh func()) {
	if deps.devices == nil || deps.sendToDevice == nil {
		setFeedback("Peer is offline")
		refresh()
		return
	}
	var target *state.DeviceInfo
	for _, dev := range deps.devices() {
		if tray.PeerRingActionID(dev.ID) == actionID {
			d := dev
			target = &d
			break
		}
	}
	if target == nil {
		setFeedback("Peer is offline")
		refresh()
		return
	}

	displayName := strings.TrimSpace(target.Name)
	if displayName == "" {
		displayName = target.ID
	}
	ringTarget := "mobile"
	switch strings.ToLower(strings.TrimSpace(target.OS)) {
	case "ios":
		ringTarget = "ios"
	case "android":
		ringTarget = "android"
	}
	hostName := strings.TrimSpace(deps.hostName)
	if hostName == "" {
		hostName = "Host"
	}

	sent := deps.sendToDevice(target.ID, map[string]any{
		"type":           "ring_device",
		"target":         ringTarget,
		"targetDeviceId": target.ID,
		"deviceId":       target.ID,
		"from":           hostName,
		"fromId":         "host",
		"fromName":       hostName,
	})
	if !sent {
		setFeedback(fmt.Sprintf("%s is offline", displayName))
		refresh()
		return
	}
	setFeedback(fmt.Sprintf("Ringing %s...", displayName))
}

type trayDropDeps struct {
	stagePaths             func(paths []string) (vault.StageResult, error)
	broadcastFilesUploaded func(files []vault.StagedFile)
	roomAllowClipboard     func() bool
	shareClipboardText     func(text string)
	setFeedback            func(msg string)
}

func formatTrayStageError(err error) string {
	switch {
	case errors.Is(err, vault.ErrSymlinkForbidden):
		return "Symlinks cannot be shared"
	case errors.Is(err, vault.ErrHiddenPathForbidden):
		return "Hidden files cannot be shared"
	case errors.Is(err, vault.ErrPathTraversal), errors.Is(err, vault.ErrRelativePath):
		return "Invalid file path dropped"
	case errors.Is(err, vault.ErrVaultOverlap):
		return "Item is already in AirBridge vault"
	case errors.Is(err, vault.ErrTooManyStageInputs):
		return fmt.Sprintf("Too many items dropped (max %d)", vault.MaxStageInputPaths)
	case errors.Is(err, vault.ErrStageLimitExceeded):
		return fmt.Sprintf("Too many files in drop (max %d)", vault.MaxStageFiles)
	case errors.Is(err, vault.ErrNoTransferableFiles):
		return "No transferable files found"
	case errors.Is(err, vault.ErrNotFound):
		return "Dropped file not found"
	default:
		return "Failed to share dropped items"
	}
}

func handleTrayDrop(evt tray.DropEvent, deps trayDropDeps) {
	setFeedback := func(msg string) {
		if deps.setFeedback != nil {
			deps.setFeedback(msg)
		}
	}

	if evt.Oversized {
		setFeedback("Dropped payload is too large")
		return
	}

	cleanPaths := make([]string, 0, len(evt.Paths))
	for _, p := range evt.Paths {
		if strings.TrimSpace(p) != "" {
			cleanPaths = append(cleanPaths, p)
		}
	}
	if len(cleanPaths) > 0 {
		if deps.stagePaths == nil {
			setFeedback("File staging unavailable")
			return
		}
		res, err := deps.stagePaths(cleanPaths)
		if err != nil {
			log.Printf("warning: tray drop staging failed: %v", err)
			setFeedback(formatTrayStageError(err))
			return
		}
		if len(res.Files) > 0 {
			if deps.broadcastFilesUploaded != nil {
				deps.broadcastFilesUploaded(res.Files)
			}
			if len(res.Files) == 1 {
				setFeedback(fmt.Sprintf("Shared %s", res.Files[0].Name))
			} else {
				setFeedback(fmt.Sprintf("Shared %d files", len(res.Files)))
			}
			return
		}
		if len(res.SkippedFiles) > 0 {
			if len(res.SkippedFiles) == 1 {
				setFeedback(fmt.Sprintf("Skipped existing %s", res.SkippedFiles[0].Name))
			} else {
				setFeedback(fmt.Sprintf("Skipped %d existing files", len(res.SkippedFiles)))
			}
			return
		}
		setFeedback("No transferable files found")
		return
	}

	cleanURLs := make([]string, 0, len(evt.URLs))
	for _, rawURL := range evt.URLs {
		if trimmed := strings.TrimSpace(rawURL); trimmed != "" {
			cleanURLs = append(cleanURLs, trimmed)
		}
	}
	fromURLs := len(cleanURLs) > 0
	text := evt.Text
	if fromURLs {
		text = strings.Join(cleanURLs, "\n")
	}

	if strings.TrimSpace(text) != "" {
		if deps.roomAllowClipboard != nil && !deps.roomAllowClipboard() {
			setFeedback("Room clipboard sync is disabled")
			return
		}
		if len(text) > state.MaxClipboardBytes {
			setFeedback("Dropped text is too large")
			return
		}
		if deps.shareClipboardText == nil {
			setFeedback("Clipboard sharing unavailable")
			return
		}
		deps.shareClipboardText(text)
		if fromURLs {
			setFeedback("Shared link to clipboard")
		} else {
			setFeedback("Shared text to clipboard")
		}
		return
	}

	setFeedback("Nothing to share")
}
