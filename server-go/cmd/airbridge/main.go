package main

import (
	"context"
	"crypto/tls"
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
	"github.com/ursishant/airbridge/server-go/internal/netinfo"
	"github.com/ursishant/airbridge/server-go/internal/osclip"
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
	default:
		return false, nil
	}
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
		if strings.TrimSpace(snap.VaultDestination) != "" {
			st.SetVaultDestination(snap.VaultDestination)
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

	buildConfig := func() persist.ConfigSnapshot {
		rs := st.RoomSettings()
		ns := st.NetworkSettings()
		return persist.ConfigSnapshot{
			OfficeSecurity:   sec.OfficeStatus(),
			ApprovedDevices:  sec.ApprovedList(),
			TargetedFiles:    sec.TargetedSnapshot(),
			ShareLinks:       sh.Snapshot(),
			RoomSettings:     &rs,
			NetworkSettings:  &ns,
			VaultDestination: st.VaultDestination(),
		}
	}
	buildHistory := func() persist.HistorySnapshot {
		return persist.HistorySnapshot{
			Clipboard: st.ClipboardHistory(),
			Chat:      st.AllChatHistory(),
		}
	}

	configWriter := persist.NewWriter(0, func() error {
		return persist.SaveConfig(cfg.DataDir, buildConfig())
	})
	historyWriter := persist.NewWriter(50*time.Millisecond, func() error {
		return persist.SaveHistory(cfg.DataDir, buildHistory())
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
	hb.SetClipboardHooks(
		clipWatcher.NotifyStateChanged,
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
		Updater:         upd,
		EmbedFS:         embedded,
		HTTPSPort:       httpsPort,
		TLSStatus:       tlsStatus,
		TLSError:        tlsErrMsg,
		RateLimiter:     rl,
		DetectNet:       netinfo.DetectWithSettings,
	}
	if tlsBundle != nil {
		opts.TLSCertPEM = tlsBundle.CertPEM
		opts.TLSFingerprint = tlsBundle.Fingerprint
		opts.TLSValidTo = tlsBundle.ValidTo
	}
	api := httpapi.New(cfg, store, info, opts)

	cleanupCtx, stopCleanup := context.WithCancel(context.Background())
	defer stopCleanup()
	clipWatcher.Start(cleanupCtx)
	defer clipWatcher.Stop()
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

	var trayMgr *tray.Manager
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
		},
		OnDrainWS: func(payload map[string]any, closeCode uint16, reason string) {
			hb.CloseAllWithEvent(payload, closeCode, reason)
		},
		OnStop: func() {
			if trayMgr != nil {
				trayMgr.Stop()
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
			var autostartEnabled atomic.Bool
			if status, statusErr := autostart.GetStatus(autostart.Options{}); statusErr == nil {
				autostartEnabled.Store(status.Enabled)
			}
			trayMgr = tray.New(tray.Config{
				HelperPath: helperPath,
				Snapshot: func() tray.Snapshot {
					rt := lc.ActiveRuntime()
					port := rt.HTTPPort
					if port <= 0 {
						port = listenPort
					}
					off := sec.OfficeStatus()
					hc := st.HostClipboardSync()
					rs := st.RoomSettings()
					return tray.Snapshot{
						LANURL:              fmt.Sprintf("http://%s:%d", info.PrimaryIP, port),
						ConnectedPeers:      hb.ConnectedCount(),
						OfficePINEnabled:    off.Enabled,
						OfficePIN:           off.PIN,
						HostClipboardPaused: hc.Paused,
						ExcludePasswords:    hc.ExcludePasswords,
						AllowClipboard:      rs.AllowClipboard,
						AutostartEnabled:    autostartEnabled.Load(),
					}
				},
				OnAction: func(actionID string) {
					rt := lc.ActiveRuntime()
					port := rt.HTTPPort
					if port <= 0 {
						port = listenPort
					}
					lanURL := fmt.Sprintf("http://%s:%d", info.PrimaryIP, port)
					switch actionID {
					case "open_dashboard":
						if err := openBrowser(fmt.Sprintf("http://localhost:%d", port)); err != nil {
							log.Printf("warning: failed to open dashboard: %v", err)
						}
					case "copy_lan_url":
						clipWatcher.SetLastText(lanURL)
						if err := clipWatcher.WriteText(lanURL); err != nil {
							log.Printf("warning: failed to copy LAN URL: %v", err)
						}
					case "copy_room_pin":
						off := sec.OfficeStatus()
						if off.Enabled && off.PIN != "" {
							clipWatcher.SetLastText(off.PIN)
							if err := clipWatcher.WriteText(off.PIN); err != nil {
								log.Printf("warning: failed to copy Room PIN: %v", err)
							}
						}
					case "toggle_host_clipboard_sync":
						cur := st.HostClipboardSync()
						nextPaused := !cur.Paused
						prev, next := st.UpdateHostClipboardSync(&nextPaused, nil)
						if prev.Paused && !next.Paused {
							clipWatcher.Reseed()
						}
						clipWatcher.NotifyStateChanged()
						trayMgr.Refresh()
					case "toggle_exclude_passwords":
						cur := st.HostClipboardSync()
						nextExclude := !cur.ExcludePasswords
						st.UpdateHostClipboardSync(nil, &nextExclude)
						clipWatcher.NotifyStateChanged()
						trayMgr.Refresh()
					case "toggle_room_clipboard":
						rs := st.RoomSettings()
						rs.AllowClipboard = !rs.AllowClipboard
						updated := st.SetRoomSettings(rs)
						configWriter.MarkDirty()
						hb.Broadcast(map[string]any{
							"type":         "room_settings_updated",
							"roomSettings": updated,
						})
						clipWatcher.NotifyStateChanged()
						trayMgr.Refresh()
					case "toggle_autostart":
						var status autostart.Status
						var autoErr error
						if autostartEnabled.Load() {
							status, autoErr = autostart.Disable(autostart.Options{})
						} else {
							status, autoErr = autostart.Enable(autostart.Options{})
						}
						if autoErr != nil {
							log.Printf("warning: failed to toggle autostart: %v", autoErr)
						} else {
							autostartEnabled.Store(status.Enabled)
						}
						trayMgr.Refresh()
					case "quit_airbridge":
						go func() { _ = lc.Stop() }()
					}
				},
			})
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
	case sig := <-sigCh:
		log.Printf("received %s, shutting down gracefully", sig)
		_ = lc.Stop()
	}
}

const (
	tcpKeepAlivePeriod = 60 * time.Second
	tcpSocketBufBytes  = 2 << 20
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
