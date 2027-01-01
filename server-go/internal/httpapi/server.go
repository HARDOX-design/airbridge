package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"mime"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/autostart"
	"github.com/ursishant/airbridge/server-go/internal/clipimg"
	"github.com/ursishant/airbridge/server-go/internal/config"
	"github.com/ursishant/airbridge/server-go/internal/directpipe"
	"github.com/ursishant/airbridge/server-go/internal/diskinfo"
	"github.com/ursishant/airbridge/server-go/internal/hub"
	"github.com/ursishant/airbridge/server-go/internal/netinfo"
	"github.com/ursishant/airbridge/server-go/internal/osclip"
	"github.com/ursishant/airbridge/server-go/internal/oscommands"
	"github.com/ursishant/airbridge/server-go/internal/osmedia"
	"github.com/ursishant/airbridge/server-go/internal/persist"
	"github.com/ursishant/airbridge/server-go/internal/preflight"
	"github.com/ursishant/airbridge/server-go/internal/ratelimit"
	"github.com/ursishant/airbridge/server-go/internal/security"
	"github.com/ursishant/airbridge/server-go/internal/share"
	"github.com/ursishant/airbridge/server-go/internal/state"
	"github.com/ursishant/airbridge/server-go/internal/thumbnails"
	"github.com/ursishant/airbridge/server-go/internal/tlscert"
	"github.com/ursishant/airbridge/server-go/internal/updater"
	"github.com/ursishant/airbridge/server-go/internal/uploads"
	"github.com/ursishant/airbridge/server-go/internal/vault"
	"github.com/ursishant/airbridge/server-go/internal/ws"
)

type vaultSlot struct {
	store *vault.Store
	refs  atomic.Int64
}

type Server struct {
	cfg                    config.Config
	storeMu                sync.RWMutex
	storeSlot              *vaultSlot
	net                    netinfo.Info
	state                  *state.Store
	clips                  *clipimg.Store
	hub                    *hub.Hub
	uploads                *uploads.Manager
	preflight              *preflight.Manager
	sec                    *security.Manager
	shares                 *share.Store
	direct                 *directpipe.Manager
	osclip                 *osclip.Watcher
	onStateChange          func()
	onConfigChange         func()
	onHistoryChange        func()
	onAutostartChange      func(enabled bool)
	onTrayRefresh          func()
	trayGlobalRevokeHotkey func() bool
	configWriter           *persist.Writer
	upd                    *updater.Updater
	embedFS                fs.FS
	rateLimiter            *ratelimit.Limiter
	lifecycle              LifecycleController
	autostartOpts          *autostart.Options
	detectNetFn            func(netinfo.NetworkSettings) netinfo.Info
	openFileManager        func(targetPath string, isDir bool) (string, error)
	openBrowserURL         func(targetURL string) (string, error)
	openFirewall           func() (bool, string, error)
	applyFirewallRule      func(ctx context.Context, httpPort, httpsPort int) (ApplyFirewallResult, error)
	pickFolder             func(ctx context.Context, initialPath string) (string, bool, error)
	pickFolderBusy         atomic.Bool
	updateStatusFn         func() updater.Status
	relaunchFn             func(execPath string, args []string, env []string) error
	updateRestartScheduled atomic.Bool
	relaunchWG             sync.WaitGroup

	runtimeMu      sync.RWMutex
	httpPort       int
	httpsPort      int
	tlsCertPEM     []byte
	tlsFingerprint string
	tlsValidTo     string
	tlsStatus      string
	tlsErrMsg      string

	thumbs          *thumbnails.Service
	pairingSSE      *pairingSSEBroker
	ephemeralMu     sync.Mutex
	ephemeralTimers map[string]*time.Timer
	hostCmdExec     *oscommands.Executor
	hostCmdMu       sync.Mutex
	hostCmdCooldown map[string]time.Time
	hostCmdRateHits map[string][]time.Time
	hostCmdNow      func() time.Time
	hostCmdCoolDur  time.Duration
	hostCmdRateWin  time.Duration
	hostCmdRateMax  int
	mux             *http.ServeMux
	pubAbs          string
}

type Options struct {
	State                  *state.Store
	Clips                  *clipimg.Store
	Hub                    *hub.Hub
	Uploads                *uploads.Manager
	Preflight              *preflight.Manager
	Security               *security.Manager
	Shares                 *share.Store
	DirectPipe             *directpipe.Manager
	OSClip                 *osclip.Watcher
	OnStateChange          func()
	OnConfigChange         func()
	OnHistoryChange        func()
	OnAutostartChange      func(enabled bool)
	OnTrayRefresh          func()
	TrayGlobalRevokeHotkey func() bool
	ConfigWriter           *persist.Writer
	Updater                *updater.Updater
	EmbedFS                fs.FS
	TLSCertPEM             []byte
	TLSFingerprint         string
	TLSValidTo             string
	TLSStatus              string
	TLSError               string
	HTTPSPort              int
	RateLimiter            *ratelimit.Limiter
	Lifecycle              LifecycleController
	AutostartOpts          *autostart.Options
	DetectNet              func(netinfo.NetworkSettings) netinfo.Info
	OpenFileManager        func(targetPath string, isDir bool) (string, error)
	OpenBrowserURL         func(targetURL string) (string, error)
	OpenFirewall           func() (bool, string, error)
	ApplyFirewallRule      func(ctx context.Context, httpPort, httpsPort int) (ApplyFirewallResult, error)
	PickFolder             func(ctx context.Context, initialPath string) (string, bool, error)
	UpdateStatus           func() updater.Status
	RelaunchProcess        func(execPath string, args []string, env []string) error
}

func New(cfg config.Config, store *vault.Store, info netinfo.Info, opts ...Options) *Server {
	pubAbs := ""
	if cfg.PublicDir != "" {
		if abs, err := filepath.Abs(cfg.PublicDir); err == nil {
			if st, statErr := os.Stat(abs); statErr == nil && st.IsDir() {
				pubAbs = abs
			}
		}
	}

	var st *state.Store
	var cs *clipimg.Store
	var hb *hub.Hub
	var up *uploads.Manager
	var pf *preflight.Manager
	var sec *security.Manager
	var sh *share.Store
	var dp *directpipe.Manager
	var oc *osclip.Watcher
	var onStateChange func()
	var onConfigChange func()
	var onHistoryChange func()
	var onAutostartChange func(bool)
	var onTrayRefresh func()
	var trayGlobalRevokeHotkey func() bool
	var configWriter *persist.Writer
	var upd *updater.Updater
	var embedFS fs.FS
	var tlsCertPEM []byte
	var tlsFingerprint string
	var tlsValidTo string
	var tlsStatus string
	var tlsErrMsg string
	var httpsPort int
	var rl *ratelimit.Limiter
	var lc LifecycleController
	var autoOpts *autostart.Options
	var detectNet func(netinfo.NetworkSettings) netinfo.Info
	var openFM func(string, bool) (string, error)
	var openURL func(string) (string, error)
	var openFW func() (bool, string, error)
	var applyFW func(context.Context, int, int) (ApplyFirewallResult, error)
	var pickFld func(context.Context, string) (string, bool, error)
	var updateStatusFn func() updater.Status
	var relaunchFn func(string, []string, []string) error
	if len(opts) > 0 {
		st = opts[0].State
		cs = opts[0].Clips
		hb = opts[0].Hub
		up = opts[0].Uploads
		pf = opts[0].Preflight
		sec = opts[0].Security
		sh = opts[0].Shares
		dp = opts[0].DirectPipe
		oc = opts[0].OSClip
		onStateChange = opts[0].OnStateChange
		onConfigChange = opts[0].OnConfigChange
		onHistoryChange = opts[0].OnHistoryChange
		onAutostartChange = opts[0].OnAutostartChange
		onTrayRefresh = opts[0].OnTrayRefresh
		trayGlobalRevokeHotkey = opts[0].TrayGlobalRevokeHotkey
		configWriter = opts[0].ConfigWriter
		upd = opts[0].Updater
		embedFS = opts[0].EmbedFS
		tlsCertPEM = opts[0].TLSCertPEM
		tlsFingerprint = opts[0].TLSFingerprint
		tlsValidTo = opts[0].TLSValidTo
		tlsStatus = opts[0].TLSStatus
		tlsErrMsg = opts[0].TLSError
		httpsPort = opts[0].HTTPSPort
		rl = opts[0].RateLimiter
		lc = opts[0].Lifecycle
		autoOpts = opts[0].AutostartOpts
		detectNet = opts[0].DetectNet
		openFM = opts[0].OpenFileManager
		openURL = opts[0].OpenBrowserURL
		openFW = opts[0].OpenFirewall
		applyFW = opts[0].ApplyFirewallRule
		pickFld = opts[0].PickFolder
		updateStatusFn = opts[0].UpdateStatus
		relaunchFn = opts[0].RelaunchProcess
	}
	if st == nil {
		st = state.New()
	}
	if hb == nil {
		hb = hub.New(st, cs)
	}
	if sec == nil {
		sec = security.New()
	}
	if sh == nil {
		sh = share.New()
	}
	if rl == nil {
		rl = ratelimit.New(st.NetworkSettings().TransferRateLimitBytesPerSec)
	}
	if pf == nil {
		pf = preflight.New(preflight.Options{})
	}

	slot := &vaultSlot{store: store}
	slot.refs.Store(1)

	s := &Server{
		cfg:                    cfg,
		storeSlot:              slot,
		net:                    info,
		state:                  st,
		clips:                  cs,
		hub:                    hb,
		uploads:                up,
		preflight:              pf,
		sec:                    sec,
		shares:                 sh,
		direct:                 dp,
		osclip:                 oc,
		onStateChange:          onStateChange,
		onConfigChange:         onConfigChange,
		onHistoryChange:        onHistoryChange,
		onAutostartChange:      onAutostartChange,
		onTrayRefresh:          onTrayRefresh,
		trayGlobalRevokeHotkey: trayGlobalRevokeHotkey,
		configWriter:           configWriter,
		upd:                    upd,
		embedFS:                embedFS,
		rateLimiter:            rl,
		lifecycle:              lc,
		autostartOpts:          autoOpts,
		detectNetFn:            detectNet,
		openFileManager:        openFM,
		openBrowserURL:         openURL,
		openFirewall:           openFW,
		applyFirewallRule:      applyFW,
		pickFolder:             pickFld,
		updateStatusFn:         updateStatusFn,
		relaunchFn:             relaunchFn,
		httpPort:               cfg.Port,
		httpsPort:              httpsPort,
		tlsCertPEM:             tlsCertPEM,
		tlsFingerprint:         tlsFingerprint,
		tlsValidTo:             tlsValidTo,
		tlsStatus:              tlsStatus,
		tlsErrMsg:              tlsErrMsg,
		thumbs:                 thumbnails.New(thumbnails.Options{}),
		pairingSSE:             newPairingSSEBroker(maxPairingSSEClientsTotal, maxPairingSSEClientsPerIP),
		ephemeralTimers:        make(map[string]*time.Timer),
		hostCmdExec:            oscommands.New(),
		hostCmdCooldown:        make(map[string]time.Time),
		hostCmdRateHits:        make(map[string][]time.Time),
		hostCmdNow:             time.Now,
		hostCmdCoolDur:         defaultRemoteHostCommandCooldown,
		hostCmdRateWin:         defaultRemoteHostCommandRateWindow,
		hostCmdRateMax:         defaultRemoteHostCommandRateMax,
		mux:                    http.NewServeMux(),
		pubAbs:                 pubAbs,
	}
	if s.configWriter == nil && s.onConfigChange == nil && s.onStateChange == nil && s.cfg.DataDir != "" {
		s.configWriter = persist.NewWriter(0, func() error {
			return persist.SaveConfig(s.cfg.DataDir, persist.BuildConfigSnapshot(s.state, s.sec, s.shares))
		})
	}
	for _, epLink := range s.shares.ListEphemeralLinks() {
		if epLink.ExpiresAt > 0 {
			s.scheduleEphemeralExpiry(epLink)
		}
	}
	s.routes()
	return s
}

// AcquireStore returns the currently active vault store and a release callback.
func (s *Server) AcquireStore() (*vault.Store, func()) {
	return s.acquireStore()
}

func (s *Server) acquireStore() (*vault.Store, func()) {
	s.storeMu.RLock()
	slot := s.storeSlot
	slot.refs.Add(1)
	s.storeMu.RUnlock()
	released := false
	return slot.store, func() {
		if released {
			return
		}
		released = true
		if slot.refs.Add(-1) == 0 && slot.store != nil {
			_ = slot.store.Close()
		}
	}
}

func (s *Server) swapStore(next *vault.Store) (prevDir string, activeInPrev int) {
	nextSlot := &vaultSlot{store: next}
	nextSlot.refs.Store(1)

	s.storeMu.Lock()
	old := s.storeSlot
	s.storeSlot = nextSlot
	s.storeMu.Unlock()

	if old == nil {
		return "", 0
	}
	if old.store != nil {
		old.store.InvalidateListCache()
		prevDir = old.store.Dir()
	}
	rem := old.refs.Add(-1)
	if rem == 0 && old.store != nil {
		_ = old.store.Close()
	}
	if rem < 0 {
		rem = 0
	}
	return prevDir, int(rem)
}

func (s *Server) activeStoreDir() string {
	s.storeMu.RLock()
	slot := s.storeSlot
	s.storeMu.RUnlock()
	if slot == nil || slot.store == nil {
		return ""
	}
	return slot.store.Dir()
}

// UpdateRuntime updates active HTTP/HTTPS port and TLS metadata after a live rebind.
func (s *Server) UpdateRuntime(httpPort, httpsPort int, bundle *tlscert.Bundle, tlsStatus, tlsErr string) {
	s.runtimeMu.Lock()
	if httpPort > 0 {
		s.httpPort = httpPort
	}
	s.httpsPort = httpsPort
	if bundle != nil && httpsPort > 0 {
		if len(bundle.CACertPEM) > 0 {
			s.tlsCertPEM = bundle.CACertPEM
		} else {
			s.tlsCertPEM = bundle.CertPEM
		}
		if bundle.CAFingerprint != "" {
			s.tlsFingerprint = bundle.CAFingerprint
		} else {
			s.tlsFingerprint = bundle.Fingerprint
		}
		s.tlsValidTo = bundle.ValidTo
	} else if httpsPort <= 0 {
		s.tlsCertPEM = nil
		s.tlsFingerprint = ""
		s.tlsValidTo = ""
	}
	if tlsStatus != "" {
		s.tlsStatus = tlsStatus
	}
	s.tlsErrMsg = tlsErr
	s.runtimeMu.Unlock()
}

// SetLifecycle attaches a LifecycleController after server construction.
func (s *Server) SetLifecycle(lc LifecycleController) {
	s.runtimeMu.Lock()
	s.lifecycle = lc
	s.runtimeMu.Unlock()
}

func (s *Server) activeLifecycle() LifecycleController {
	s.runtimeMu.RLock()
	lc := s.lifecycle
	s.runtimeMu.RUnlock()
	return lc
}

// WaitPendingRelaunch blocks until any scheduled update-restart relaunch finishes spawning.
func (s *Server) WaitPendingRelaunch() {
	s.relaunchWG.Wait()
}

func (s *Server) activePorts() (int, int) {
	s.runtimeMu.RLock()
	hp, hsp := s.httpPort, s.httpsPort
	s.runtimeMu.RUnlock()
	if hp <= 0 {
		hp = s.cfg.Port
	}
	return hp, hsp
}

func (s *Server) currentNetInfo() netinfo.Info {
	ns := s.state.NetworkSettings()
	if s.detectNetFn != nil {
		return s.detectNetFn(ns)
	}
	// Preserve caller-injected netinfo.Info (e.g. unit tests with mock IPs/hostname),
	// while still honoring interface filters if configured.
	out := s.net
	if len(out.Interfaces) == 0 && len(out.AllIPs) > 0 {
		raw := make([]netinfo.RawInterfaceAddr, 0, len(out.AllIPs))
		for _, ip := range out.AllIPs {
			raw = append(raw, netinfo.RawInterfaceAddr{Name: "en0", Address: ip})
		}
		primary, entries, allIgnored := netinfo.EvaluateInterfaces(raw, ns)
		if ns.InterfaceFilterMode != "" && ns.InterfaceFilterMode != "none" && len(ns.InterfacePatterns) > 0 {
			out.PrimaryIP = primary
		}
		for i := range entries {
			entries[i].IsPrimary = entries[i].Address == out.PrimaryIP
		}
		out.Interfaces = entries
		out.AllIgnored = allIgnored
	} else if len(out.Interfaces) > 0 && ns.InterfaceFilterMode != "" && ns.InterfaceFilterMode != "none" && len(ns.InterfacePatterns) > 0 {
		raw := make([]netinfo.RawInterfaceAddr, 0, len(out.Interfaces))
		for _, e := range out.Interfaces {
			raw = append(raw, netinfo.RawInterfaceAddr{Name: e.Interface, Address: e.Address})
		}
		primary, entries, allIgnored := netinfo.EvaluateInterfaces(raw, ns)
		out.PrimaryIP = primary
		out.Interfaces = entries
		out.AllIgnored = allIgnored
	}
	return out
}

func (s *Server) Handler() http.Handler {
	return withSecurityHeaders(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if ws.IsUpgrade(r) {
			s.handleWSUpgrade(w, r)
			return
		}
		if strings.HasPrefix(r.URL.Path, "/api/") {
			if !s.isAllowedHost(r) {
				s.sec.LogAudit("host_rejected", clientIP(r), "Blocked host: "+truncateDetail(r.Host, 120))
				writeJSON(w, http.StatusForbidden, map[string]string{"error": "Host not allowed"})
				return
			}
			secFetchSite := strings.ToLower(strings.TrimSpace(r.Header.Get("Sec-Fetch-Site")))
			if secFetchSite == "cross-site" && !isPublicShareReadRequest(r) {
				s.sec.LogAudit("sec_fetch_blocked", clientIP(r), fmt.Sprintf("Blocked cross-site %s %s", r.Method, truncateDetail(r.URL.Path, 100)))
				writeJSON(w, http.StatusForbidden, map[string]string{"error": "Cross-site API requests are forbidden"})
				return
			}
			if origin := strings.TrimSpace(r.Header.Get("Origin")); origin != "" {
				if !s.isAllowedOrigin(r, origin) {
					s.sec.LogAudit("origin_rejected", clientIP(r), "Blocked origin: "+truncateDetail(origin, 120))
					writeJSON(w, http.StatusForbidden, map[string]string{"error": "Origin not allowed"})
					return
				}
			}
		}
		if s.requiresAuthPath(r.URL.Path) {
			authed, pending := s.sec.IsAuthorized(r, isLoopbackRequest(r), s.resolveClientDeviceID(r))
			if !authed && security.IsShortcutTokenAllowedRoute(r) {
				if _, ok := s.sec.VerifyShortcutToken(security.ExtractShortcutToken(r), clientIP(r)); ok {
					authed = true
					pending = false
				}
			}
			if !authed && security.IsDownloadTokenAllowedRoute(r) {
				if _, ok := s.sec.VerifyDownloadToken(strings.TrimSpace(r.URL.Query().Get("dlToken")), clientIP(r)); ok {
					authed = true
					pending = false
				}
			}
			if !authed && r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/api/direct-pipe/") && strings.HasSuffix(r.URL.Path, "/download") {
				pipeID := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/api/direct-pipe/"), "/download")
				if tok := strings.TrimSpace(r.URL.Query().Get("tok")); tok != "" && pipeID != "" {
					if subj, _, ok := s.sec.VerifyToken(tok, "dpipe:"+pipeID); ok && subj != "" {
						authed = true
						pending = false
					}
				}
			}
			if !authed {
				status := http.StatusUnauthorized
				msg := "Room PIN required"
				if pending {
					status = http.StatusForbidden
					msg = "Host approval required"
				}
				writeJSON(w, status, map[string]any{"error": msg, "requiresAuth": true, "isPendingApproval": pending})
				return
			}
		}
		s.mux.ServeHTTP(w, r)
	}))
}

func (s *Server) routes() {
	s.mux.HandleFunc("GET /api/health", s.handleHealth)
	s.mux.HandleFunc("GET /api/info", s.handleInfo)
	s.mux.HandleFunc("GET /api/update/status", s.handleUpdateStatus)

	s.mux.HandleFunc("GET /api/files", s.handleListFiles)
	s.mux.HandleFunc("POST /api/upload", s.handleUpload)
	s.mux.HandleFunc("POST /api/shortcut-token", s.handleShortcutToken)
	s.mux.HandleFunc("POST /api/office/shortcut-token", s.handleShortcutToken)
	s.mux.HandleFunc("POST /api/shortcut-share", s.handleShortcutShare)
	s.mux.HandleFunc("GET /api/files/", s.handleServeFile("/api/files/"))
	s.mux.HandleFunc("GET /api/files-ranged/", s.handleServeFile("/api/files-ranged/"))
	s.mux.HandleFunc("GET /api/files-raw/", s.handleServeFile("/api/files-raw/"))
	s.mux.HandleFunc("GET /api/thumbnails/", s.handleServeThumbnail)
	s.mux.HandleFunc("DELETE /api/files/", s.handleDeleteFile)

	s.mux.HandleFunc("GET /api/chat", s.handleChatList)
	s.mux.HandleFunc("POST /api/chat/clear", s.handleChatClear)
	s.mux.HandleFunc("GET /api/media/artwork", s.handleMediaArtwork)

	s.mux.HandleFunc("GET /api/clipboard", s.handleClipboardList)
	s.mux.HandleFunc("POST /api/clipboard", s.handleClipboardAdd)
	s.mux.HandleFunc("GET /api/clipboard/host-sync", s.handleHostClipboardSyncGet)
	s.mux.HandleFunc("PATCH /api/clipboard/host-sync", s.handleHostClipboardSyncPatch)
	s.mux.HandleFunc("POST /api/clipboard/image", s.handleClipboardImageAdd)
	s.mux.HandleFunc("GET /api/clipboard/image/{id}", s.handleClipboardImageGet)
	s.mux.HandleFunc("POST /api/clipboard/image/{id}/copy-host", s.handleClipboardImageCopyHost)
	s.mux.HandleFunc("PATCH /api/clipboard/{id}/pin", s.handleClipboardPin)
	s.mux.HandleFunc("POST /api/clipboard/delete-batch", s.handleClipboardDeleteBatch)
	s.mux.HandleFunc("DELETE /api/clipboard/{id}", s.handleClipboardDelete)
	s.mux.HandleFunc("POST /api/clipboard/clear", s.handleClipboardClear)

	s.registerPhase3Routes()
	s.registerPhase4Routes()
	s.registerPhase5Routes()
	s.registerDirectRoutes()
	s.registerDesktopSettingsRoutes()
	s.registerRemoteCommandRoutes()
	s.mux.HandleFunc("/api/", s.handleAPIUnmatched)
	s.mux.HandleFunc("/", s.handleStatic)
}

func (s *Server) handleAPIUnmatched(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusNotImplemented, map[string]string{
		"code":  "FEATURE_UNAVAILABLE",
		"error": "This action is not available on this server.",
	})
}

func (s *Server) handleWSUpgrade(w http.ResponseWriter, r *http.Request) {
	if !s.isAllowedHost(r) {
		s.sec.LogAudit("host_rejected", clientIP(r), "Blocked WS host: "+truncateDetail(r.Host, 120))
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Host not allowed"})
		return
	}
	isHost := isLoopbackRequest(r)
	if strings.EqualFold(strings.TrimSpace(r.Header.Get("Sec-Fetch-Site")), "cross-site") {
		s.sec.LogAudit("sec_fetch_blocked", clientIP(r), "Blocked cross-site WS upgrade")
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Cross-site WebSocket connections are forbidden"})
		return
	}
	if origin := strings.TrimSpace(r.Header.Get("Origin")); origin != "" {
		if !s.isAllowedOrigin(r, origin) {
			s.sec.LogAudit("origin_rejected", clientIP(r), "Blocked WS origin: "+truncateDetail(origin, 120))
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "Forbidden origin"})
			return
		}
	}
	devID := s.resolveClientDeviceID(r)
	authed, pending := s.sec.IsAuthorized(r, isHost, devID)
	if !authed {
		status := http.StatusUnauthorized
		msg := "Room PIN required"
		if pending {
			status = http.StatusForbidden
			msg = "Host approval required"
		}
		writeJSON(w, status, map[string]any{"error": msg, "requiresAuth": true, "isPendingApproval": pending})
		return
	}
	if devID == "" {
		devID = state.GenerateID("dev")
	}
	devToken := s.sec.SignDeviceToken(devID)
	if s.verifiedCookieDeviceID(r) != devID {
		s.sec.SetCookie(w, security.DeviceCookieName, devToken, s.isSecureCookie(r))
	}
	conn, err := ws.Upgrade(w, r, ws.DefaultMaxSize)
	if err != nil {
		return
	}
	remoteIP := clientIP(r)
	name := strings.TrimSpace(r.URL.Query().Get("name"))
	if name == "" && isHost {
		name = s.net.Hostname
	}
	initial := state.DeviceInfo{
		ID:   devID,
		Name: name,
		OS:   sniffOSFromUA(r.UserAgent()),
		IP:   remoteIP,
	}
	serverInfo := s.serverInfoMap(isHost, s.canEmitHostToken(r))
	serverInfo["deviceId"] = devID
	serverInfo["deviceToken"] = devToken
	s.hub.ServeConn(conn, initial, isHost, serverInfo)
}

func (s *Server) serverInfoMap(isHost bool, emitHostToken bool) map[string]any {
	info := s.currentNetInfo()
	interfaces := info.Interfaces
	if interfaces == nil {
		interfaces = []netinfo.InterfaceEntry{}
	}
	off := s.sec.OfficeStatus()
	officeOut := map[string]any{
		"enabled":           off.Enabled,
		"requiresAuth":      off.Enabled && !isHost,
		"requireApproval":   off.Enabled && off.RequireApproval,
		"isPendingApproval": false,
	}
	if isHost && off.Enabled {
		officeOut["pin"] = off.PIN
	}
	httpPort, httpsPort := s.activePorts()
	s.runtimeMu.RLock()
	tlsFingerprint := s.tlsFingerprint
	s.runtimeMu.RUnlock()

	storeDir := s.activeStoreDir()
	baseURL := fmt.Sprintf("http://%s:%d", info.PrimaryIP, httpPort)
	out := map[string]any{
		"primaryIp":            info.PrimaryIP,
		"allIps":               interfaces,
		"port":                 httpPort,
		"httpsPort":            nil,
		"tls":                  map[string]any{"enabled": false},
		"url":                  baseURL,
		"localHostname":        info.LocalHostname,
		"hostname":             info.Hostname,
		"platform":             runtimePlatform(),
		"os":                   info.OSDisplay,
		"isWindows":            info.IsWindows,
		"isMac":                info.IsMac,
		"isLinux":              info.IsLinux,
		"isHost":               isHost,
		"downloadsDir":         vault.SanitizeDisplayPath(storeDir),
		"connectedCount":       s.hub.ConnectedCount(),
		"directDropSupported":  s.direct != nil,
		"roomSettings":         s.state.RoomSettings(),
		"hostClipboardSync":    s.state.HostClipboardSync(),
		"officeSecurity":       officeOut,
		"skipClientUploadHash": true,
		"capabilities":         s.serverCapabilities(),
		"hostClipboard":        s.hostClipboardCapabilities(),
	}
	if httpsPort > 0 {
		out["httpsPort"] = httpsPort
		out["httpsUrl"] = fmt.Sprintf("https://%s:%d", info.PrimaryIP, httpsPort)
		out["tls"] = map[string]any{"enabled": true}
		if tlsFingerprint != "" {
			out["tlsFingerprint"] = tlsFingerprint
		}
	}
	if isHost {
		if emitHostToken {
			out["hostToken"] = s.sec.HostSecret()
		}
		out["globalRevokeHotkeyActive"] = s.globalRevokeHotkeyActive()
		if off.Enabled {
			out["approvedDevices"] = s.sec.ApprovedList()
			out["pendingApprovalRequests"] = s.sec.PendingList()
		}
	}
	if sp, ok := diskinfo.Stat(storeDir); ok {
		out["freeDiskBytes"] = sp.FreeBytes
		out["availableUploadBytes"] = sp.AvailableBytes
	}
	return out
}

func (s *Server) globalRevokeHotkeyActive() bool {
	if s.trayGlobalRevokeHotkey != nil {
		return s.trayGlobalRevokeHotkey()
	}
	return false
}

func (s *Server) hostClipboardCapabilities() osclip.Capabilities {
	if s.osclip != nil {
		return s.osclip.Capabilities()
	}
	return osclip.New(osclip.Config{}).Capabilities()
}

func (s *Server) currentUpdateStatus() updater.Status {
	if s.updateStatusFn != nil {
		return s.updateStatusFn()
	}
	if s.upd != nil {
		return s.upd.Status()
	}
	return updater.Status{
		Status:         "disabled",
		Enabled:        false,
		IsStandalone:   false,
		CurrentVersion: s.cfg.Version,
	}
}

func (s *Server) serverCapabilities() map[string]any {
	canApplyUpdateRestart := s.activeLifecycle() != nil && s.currentUpdateStatus().IsStandalone
	return map[string]any{
		"qrJoinTickets":            true,
		"pairingEvents":            true,
		"roomSettings":             true,
		"receiveReview":            true,
		"vaultDestination":         true,
		"updateApplyRestart":       canApplyUpdateRestart,
		"networkSettings":          true,
		"autostart":                true,
		"hostDiagnostics":          true,
		"openFirewall":             true,
		"applyFirewallRule":        true,
		"openInFinder":             true,
		"folderPicker":             true,
		"openUrl":                  true,
		"remoteMediaControl":       true,
		"remoteHostCommands":       true,
		"remoteHostCommandPresets": s.supportedRemoteHostCommandPresets(),
		"remoteInputControl":       s.hub.InputCapabilities(),
		"iosShortcutShare":         true,
	}
}

func (s *Server) handleHealth(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"status":  "ok",
		"engine":  "go",
		"version": s.cfg.Version,
	})
}

func (s *Server) handleInfo(w http.ResponseWriter, r *http.Request) {
	devID := s.resolveClientDeviceID(r)
	if devID == "" {
		devID = state.GenerateID("dev")
	}
	devToken := s.sec.SignDeviceToken(devID)
	if s.verifiedCookieDeviceID(r) != devID {
		s.sec.SetCookie(w, security.DeviceCookieName, devToken, s.isSecureCookie(r))
	}
	info := s.serverInfoMap(isLoopbackRequest(r), s.canEmitHostToken(r))
	info["deviceId"] = devID
	info["deviceToken"] = devToken
	writeJSON(w, http.StatusOK, info)
}

func (s *Server) handleUpdateStatus(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, s.currentUpdateStatus())
}

func (s *Server) saveConfigState() {
	if s.configWriter != nil {
		_ = s.configWriter.SaveNow()
	} else if s.onConfigChange != nil {
		s.onConfigChange()
	}
	if s.onStateChange != nil {
		s.onStateChange()
	}
}

func (s *Server) persistConfig() {
	if s.onConfigChange != nil {
		s.onConfigChange()
	} else if s.configWriter != nil {
		s.configWriter.MarkDirty()
	}
	if s.onStateChange != nil {
		s.onStateChange()
	}
}

func (s *Server) persistHistory() {
	if s.onHistoryChange != nil {
		s.onHistoryChange()
	} else if s.onStateChange != nil {
		s.onStateChange()
	}
}

func (s *Server) notifyTrayRefresh() {
	if s.onTrayRefresh != nil {
		s.onTrayRefresh()
	}
}

func (s *Server) isFilePermitted(r *http.Request, relPath string) bool {
	isHost := isLoopbackRequest(r)
	devID := s.resolveClientDeviceID(r)
	return s.sec.IsPermittedForFile(relPath, isHost, devID)
}

func (s *Server) isPathOrPrefixPermitted(r *http.Request, relPath string) bool {
	isHost := isLoopbackRequest(r)
	devID := s.resolveClientDeviceID(r)
	return s.sec.IsPermittedForPathOrPrefix(relPath, isHost, devID)
}

func (s *Server) filePermitFunc(r *http.Request) func(relPath string) bool {
	if isLoopbackRequest(r) {
		return nil
	}
	devID := s.resolveClientDeviceID(r)
	return s.sec.FilePermitSnapshot(false, devID)
}

func (s *Server) handleListFiles(w http.ResponseWriter, r *http.Request) {
	store, release := s.acquireStore()
	defer release()
	if rawDir := strings.TrimSpace(r.URL.Query().Get("dir")); rawDir != "" {
		dirRel, files, err := store.ListDirFiltered(rawDir, s.filePermitFunc(r))
		if err != nil {
			switch {
			case errors.Is(err, vault.ErrNotFound):
				writeJSON(w, http.StatusNotFound, map[string]string{"error": "Folder not found"})
			case errors.Is(err, vault.ErrNotDir):
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Requested path is not a folder"})
			case errors.Is(err, vault.ErrForbidden):
				writeJSON(w, http.StatusForbidden, map[string]string{"error": "Forbidden"})
			default:
				writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Failed to read directory"})
			}
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"dir": dirRel, "files": files})
		return
	}
	files, err := store.ListFiltered(s.filePermitFunc(r))
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Failed to read directory"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"files": files})
}

const (
	vaultSandboxCSP = "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline';"
	vaultPDFCSP     = "default-src 'none'; img-src 'self' data:; object-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'self';"
)

var unsafeInlineExts = map[string]struct{}{
	".html":  {},
	".htm":   {},
	".xhtml": {},
	".svg":   {},
	".xml":   {},
	".js":    {},
	".mjs":   {},
}

func formatContentDisposition(disposition, filename string) string {
	cleaned := strings.NewReplacer("\r", "", "\n", "").Replace(filename)
	if cleaned == "" {
		cleaned = "download"
	}
	var asciiFallback strings.Builder
	asciiFallback.Grow(len(cleaned))
	for i := 0; i < len(cleaned); i++ {
		b := cleaned[i]
		if b < 0x20 || b >= 0x7f || b == '"' || b == '\\' {
			asciiFallback.WriteByte('_')
		} else {
			asciiFallback.WriteByte(b)
		}
	}
	return fmt.Sprintf(`%s; filename="%s"; filename*=UTF-8''%s`, disposition, asciiFallback.String(), encodeRFC5987(cleaned))
}

func encodeRFC5987(s string) string {
	const hexDigits = "0123456789ABCDEF"
	var b strings.Builder
	b.Grow(len(s))
	for i := 0; i < len(s); i++ {
		c := s[i]
		isAttrChar := (c >= 'a' && c <= 'z') ||
			(c >= 'A' && c <= 'Z') ||
			(c >= '0' && c <= '9') ||
			c == '!' || c == '#' || c == '$' || c == '&' ||
			c == '+' || c == '-' || c == '.' || c == '^' ||
			c == '_' || c == '`' || c == '|' || c == '~'
		if isAttrChar {
			b.WriteByte(c)
		} else {
			b.WriteByte('%')
			b.WriteByte(hexDigits[c>>4])
			b.WriteByte(hexDigits[c&0x0f])
		}
	}
	return b.String()
}

func applyVaultFileHeaders(w http.ResponseWriter, r *http.Request, prefix, baseName string) {
	inlineSafe := prefix == "/api/files-raw/" && r.URL.Query().Get("download") != "1"
	if inlineSafe {
		ext := strings.ToLower(filepath.Ext(baseName))
		if _, unsafe := unsafeInlineExts[ext]; unsafe {
			w.Header().Set("Content-Security-Policy", vaultSandboxCSP)
			w.Header().Set("Content-Type", "application/octet-stream")
			w.Header().Set("Content-Disposition", formatContentDisposition("attachment", baseName))
		} else if ext == ".pdf" {
			// Built-in browser PDF viewers fail inside an opaque sandbox origin.
			w.Header().Set("Content-Security-Policy", vaultPDFCSP)
			w.Header().Set("Content-Type", "application/pdf")
			w.Header().Set("Content-Disposition", formatContentDisposition("inline", baseName))
		} else {
			w.Header().Set("Content-Security-Policy", vaultSandboxCSP)
		}
		return
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Disposition", formatContentDisposition("attachment", baseName))
}

func (s *Server) openVaultFile(w http.ResponseWriter, r *http.Request, prefix, dirErrMsg string) (*os.File, os.FileInfo, string, string, func(), bool) {
	rawRel, err := decodeRequestSubpath(r, prefix)
	if err != nil {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Forbidden"})
		return nil, nil, "", "", nil, false
	}
	normRel, err := vault.NormalizeRelPath(rawRel)
	if err != nil {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Forbidden"})
		return nil, nil, "", "", nil, false
	}
	if !s.isFilePermitted(r, normRel) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Forbidden"})
		return nil, nil, "", "", nil, false
	}
	store, release := s.acquireStore()
	f, info, baseName, err := store.OpenFile(normRel)
	if err != nil {
		release()
		switch {
		case errors.Is(err, vault.ErrNotFound):
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "File not found"})
		case errors.Is(err, vault.ErrIsDir):
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": dirErrMsg})
		default:
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "Forbidden"})
		}
		return nil, nil, "", "", nil, false
	}
	cleanup := func() {
		_ = f.Close()
		release()
	}
	return f, info, baseName, normRel, cleanup, true
}

func (s *Server) handleServeFile(prefix string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		f, info, baseName, normRel, cleanup, ok := s.openVaultFile(w, r, prefix, "Cannot serve directory as file")
		if !ok {
			return
		}
		defer cleanup()

		if r.Method == http.MethodGet && !isLoopbackRequest(r) {
			permitted, consumed := s.sec.ConsumeTargetedDownload(normRel, false, s.resolveClientDeviceID(r))
			if !permitted {
				writeJSON(w, http.StatusForbidden, map[string]string{"error": "Forbidden"})
				return
			}
			if consumed {
				s.persistConfig()
			}
		}

		applyVaultFileHeaders(w, r, prefix, baseName)
		if s.rateLimiter != nil && s.rateLimiter.Rate() > 0 && r.Method == http.MethodGet {
			if serveFilePaced(w, r, f, baseName, info, s.rateLimiter) {
				return
			}
		}
		if r.TLS != nil && r.Method == http.MethodGet &&
			r.Header.Get("If-Range") == "" &&
			r.Header.Get("If-Modified-Since") == "" &&
			r.Header.Get("If-None-Match") == "" {
			if serveFileFastTLS(w, r, f, baseName, info) {
				return
			}
		}
		http.ServeContent(w, r, baseName, info.ModTime(), f)
	}
}

func (s *Server) handleServeThumbnail(w http.ResponseWriter, r *http.Request) {
	f, info, _, normRel, cleanup, ok := s.openVaultFile(w, r, "/api/thumbnails/", "Not a file")
	if !ok {
		return
	}
	defer cleanup()

	width := thumbnails.NormalizeWidth(r.URL.Query().Get("w"))
	res, ok := s.thumbs.Get(normRel, f, info, width)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	if !ok || len(res.Data) == 0 {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	contentType := res.ContentType
	if contentType == "" {
		contentType = "image/jpeg"
	}
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Content-Length", strconv.Itoa(len(res.Data)))
	w.Header().Set("Cache-Control", "private, max-age=86400")
	w.Header().Set("Content-Security-Policy", "sandbox; default-src 'none'; img-src 'self' data:;")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(res.Data)
}

func (s *Server) handleMediaArtwork(w http.ResponseWriter, r *http.Request) {
	if !s.state.RoomSettings().AllowRemoteMediaControl {
		writeJSON(w, http.StatusForbidden, map[string]string{
			"error": "Remote media control is disabled by the room host",
		})
		return
	}
	hash := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("hash")))
	if !osmedia.IsValidArtworkHash(hash) {
		writeJSON(w, http.StatusBadRequest, map[string]string{
			"error": "Invalid artwork hash",
		})
		return
	}
	if s.hub == nil {
		writeJSON(w, http.StatusNotFound, map[string]string{
			"error": "Artwork not found",
		})
		return
	}
	entry, ok := s.hub.ActiveMediaController().GetArtwork(hash)
	if !ok || len(entry.Data) == 0 || len(entry.Data) > osmedia.MaxArtworkBytes ||
		(entry.MimeType != "image/png" && entry.MimeType != "image/jpeg" && entry.MimeType != "image/webp") {
		writeJSON(w, http.StatusNotFound, map[string]string{
			"error": "Artwork not found",
		})
		return
	}
	w.Header().Set("Content-Type", entry.MimeType)
	w.Header().Set("Content-Length", strconv.Itoa(len(entry.Data)))
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "private, max-age=3600, immutable")
	w.Header().Set("Content-Security-Policy", "sandbox; default-src 'none'; img-src 'self';")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(entry.Data)
}

var tlsCopyBufPool = sync.Pool{
	New: func() any {
		b := make([]byte, 1<<20) // 1 MiB pooled buffer avoids 32 KiB read/4 KiB write TLS overhead
		return &b
	},
}

func serveFilePaced(w http.ResponseWriter, r *http.Request, f *os.File, baseName string, info os.FileInfo, rl *ratelimit.Limiter) bool {
	return serveFileStreamed(w, r, f, baseName, info, rl)
}

func serveFileFastTLS(w http.ResponseWriter, r *http.Request, f *os.File, baseName string, info os.FileInfo) bool {
	return serveFileStreamed(w, r, f, baseName, info, nil)
}

func parseSingleByteRange(rawRange string, size int64) (start, end int64, hasRange, ok bool) {
	rng := strings.TrimSpace(rawRange)
	if rng == "" {
		return 0, size - 1, false, true
	}
	if size <= 0 || !strings.HasPrefix(rng, "bytes=") || strings.Contains(rng, ",") {
		return 0, 0, true, false
	}
	spec := strings.TrimPrefix(rng, "bytes=")
	parts := strings.SplitN(spec, "-", 2)
	if len(parts) != 2 {
		return 0, 0, true, false
	}
	start = 0
	end = size - 1
	if parts[0] == "" {
		suffix, err := strconv.ParseInt(parts[1], 10, 64)
		if err != nil || suffix <= 0 {
			return 0, 0, true, false
		}
		if suffix > size {
			suffix = size
		}
		start = size - suffix
		return start, end, true, true
	}
	s, err := strconv.ParseInt(parts[0], 10, 64)
	if err != nil || s < 0 || s >= size {
		return 0, 0, true, false
	}
	start = s
	if parts[1] != "" {
		e, err := strconv.ParseInt(parts[1], 10, 64)
		if err != nil || e < start {
			return 0, 0, true, false
		}
		if e < end {
			end = e
		}
	}
	return start, end, true, true
}

func serveFileStreamed(w http.ResponseWriter, r *http.Request, f *os.File, baseName string, info os.FileInfo, rl *ratelimit.Limiter) bool {
	size := info.Size()
	start := int64(0)
	end := size - 1
	status := http.StatusOK

	if rng := strings.TrimSpace(r.Header.Get("Range")); rng != "" {
		var hasRange, ok bool
		start, end, hasRange, ok = parseSingleByteRange(rng, size)
		if hasRange && !ok {
			return false
		}
		if hasRange {
			if _, err := f.Seek(start, io.SeekStart); err != nil {
				return false
			}
			status = http.StatusPartialContent
			w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, end, size))
		}
	}

	contentLen := end - start + 1
	if size == 0 {
		contentLen = 0
	}
	if w.Header().Get("Content-Type") == "" {
		if ct := mime.TypeByExtension(filepath.Ext(baseName)); ct != "" {
			w.Header().Set("Content-Type", ct)
		} else {
			w.Header().Set("Content-Type", "application/octet-stream")
		}
	}
	w.Header().Set("Accept-Ranges", "bytes")
	w.Header().Set("Last-Modified", info.ModTime().UTC().Format(http.TimeFormat))
	w.Header().Set("Content-Length", strconv.FormatInt(contentLen, 10))
	w.WriteHeader(status)
	if contentLen <= 0 {
		return true
	}
	var dst io.Writer = w
	if rl != nil {
		dst = rl.WrapWriter(r.Context(), w)
	}
	bufPtr := tlsCopyBufPool.Get().(*[]byte)
	_, _ = io.CopyBuffer(dst, io.LimitReader(f, contentLen), *bufPtr)
	tlsCopyBufPool.Put(bufPtr)
	return true
}

func (s *Server) handleDeleteFile(w http.ResponseWriter, r *http.Request) {
	rawRel, err := decodeRequestSubpath(r, "/api/files/")
	if err != nil {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Forbidden"})
		return
	}
	normRel, err := vault.NormalizeRelPath(rawRel)
	if err != nil {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Forbidden"})
		return
	}
	if !s.isPathOrPrefixPermitted(r, normRel) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Forbidden"})
		return
	}
	store, release := s.acquireStore()
	defer release()
	if err := store.Delete(normRel); err != nil {
		switch {
		case errors.Is(err, vault.ErrNotFound):
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "File not found"})
		default:
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "Forbidden"})
		}
		return
	}
	if s.sec.DeleteTargeted(normRel) {
		s.persistConfig()
	}
	s.hub.Broadcast(map[string]any{
		"type": "file_deleted",
		"path": normRel,
	})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleChatList(w http.ResponseWriter, r *http.Request) {
	clientID := s.resolveClientDeviceID(r)
	writeJSON(w, http.StatusOK, map[string]any{
		"messages": s.state.ChatHistoryFor(clientID),
	})
}

func (s *Server) handleChatClear(w http.ResponseWriter, r *http.Request) {
	if !s.isHostAuthorized(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Only the host machine can clear chat history"})
		return
	}
	s.state.ClearBroadcastChat()
	s.hub.Broadcast(map[string]any{
		"type":  "chat_cleared",
		"scope": "broadcast",
	})
	writeJSON(w, http.StatusOK, map[string]any{"success": true})
}

func (s *Server) isAuthorizedHostRequest(r *http.Request) bool {
	if !isLoopbackRequest(r) {
		return false
	}
	token := strings.TrimSpace(r.Header.Get("X-Airbridge-Host-Token"))
	return s.sec.VerifyHostToken(token)
}

func (s *Server) handleHostClipboardSyncGet(w http.ResponseWriter, r *http.Request) {
	if !s.isAuthorizedHostRequest(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{
			"error": "Only the host machine can view host clipboard sync policy",
		})
		return
	}
	policy := s.state.HostClipboardSync()
	writeJSON(w, http.StatusOK, map[string]any{
		"paused":            policy.Paused,
		"excludePasswords":  policy.ExcludePasswords,
		"hostClipboardSync": policy,
	})
}

func (s *Server) handleHostClipboardSyncPatch(w http.ResponseWriter, r *http.Request) {
	if !s.isAuthorizedHostRequest(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{
			"error": "Only the host machine can update host clipboard sync policy",
		})
		return
	}
	var body struct {
		Paused           *bool `json:"paused"`
		ExcludePasswords *bool `json:"excludePasswords"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid policy payload"})
		return
	}
	prev, next := s.state.UpdateHostClipboardSync(body.Paused, body.ExcludePasswords)
	s.saveConfigState()
	if s.osclip != nil {
		if prev.Paused && !next.Paused {
			s.osclip.Reseed()
		}
		s.osclip.NotifyStateChanged()
	}
	if s.hub != nil {
		s.hub.BroadcastHostOnly(map[string]any{
			"type":              "host_clipboard_policy_updated",
			"hostClipboardSync": next,
		})
	}
	s.notifyTrayRefresh()
	writeJSON(w, http.StatusOK, map[string]any{
		"success":           true,
		"paused":            next.Paused,
		"excludePasswords":  next.ExcludePasswords,
		"hostClipboardSync": next,
	})
}

func (s *Server) handleClipboardList(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"items": s.state.ClipboardHistory(),
	})
}

func (s *Server) handleClipboardAdd(w http.ResponseWriter, r *http.Request) {
	isHost := isLoopbackRequest(r)
	if !isHost && !s.state.RoomSettings().AllowClipboard {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Clipboard sync is disabled by the room host"})
		return
	}
	if !requireJSONContentType(w, r) {
		return
	}
	var body struct {
		Text      string `json:"text"`
		From      string `json:"from"`
		Timestamp int64  `json:"timestamp"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, state.MaxClipboardBytes+4096)).Decode(&body); err != nil || body.Text == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Clipboard text is required"})
		return
	}
	if len(body.Text) > state.MaxClipboardBytes {
		writeJSON(w, http.StatusRequestEntityTooLarge, map[string]string{"error": "Clipboard text exceeds the 256 KiB limit"})
		return
	}
	item := s.state.NewTextClip(body.Text, body.From, s.resolveClientDeviceID(r), body.Timestamp)
	s.state.AddClipboard(item)
	if s.osclip != nil && strings.TrimSpace(body.Text) != "" && !s.state.HostClipboardSync().Paused {
		s.osclip.SetLastText(body.Text)
		if !isHost {
			txt := body.Text
			go func() { _ = s.osclip.WriteText(txt) }()
		}
	}
	s.persistHistory()
	s.hub.Broadcast(map[string]any{
		"type":    "clipboard_sync",
		"payload": item,
	})
	writeJSON(w, http.StatusCreated, map[string]any{
		"success": true,
		"item":    item,
	})
}

func (s *Server) handleClipboardImageAdd(w http.ResponseWriter, r *http.Request) {
	isHost := isLoopbackRequest(r)
	if !isHost && !s.state.RoomSettings().AllowClipboard {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Clipboard sync is disabled by the room host"})
		return
	}
	if s.clips == nil {
		writeJSON(w, http.StatusNotImplemented, map[string]string{"error": "Clipboard image storage is not configured"})
		return
	}
	data, err := io.ReadAll(io.LimitReader(r.Body, clipimg.MaxImageBytes+1))
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Failed to read clipboard image"})
		return
	}
	if len(data) == 0 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Clipboard image bytes are required"})
		return
	}
	if len(data) > clipimg.MaxImageBytes {
		writeJSON(w, http.StatusRequestEntityTooLarge, map[string]string{"error": "Clipboard image exceeds 10 MiB limit"})
		return
	}
	decodedName, _ := url.PathUnescape(r.Header.Get("X-Clipboard-Filename"))
	decodedFrom, _ := url.PathUnescape(r.Header.Get("X-Clipboard-From"))
	saved, saveErr := s.clips.Save(data, decodedName)
	if saveErr != nil {
		if errors.Is(saveErr, clipimg.ErrUnsupportedType) {
			writeJSON(w, http.StatusUnsupportedMediaType, map[string]string{"error": "Only PNG, JPEG, WebP, and GIF clipboard images are supported"})
			return
		}
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Failed to save clipboard image"})
		return
	}

	from := strings.TrimSpace(decodedFrom)
	if from == "" {
		from = "Host"
	}
	clipItem := state.ClipboardItem{
		ID:        saved.ID,
		Kind:      "image",
		Text:      "",
		ImageID:   saved.ImageID,
		ImageURL:  saved.ImageURL,
		MimeType:  saved.MimeType,
		Size:      saved.Size,
		Filename:  saved.Filename,
		SHA256:    saved.SHA256,
		From:      from,
		FromID:    s.resolveClientDeviceID(r),
		Timestamp: saved.Timestamp,
	}
	s.state.AddClipboard(clipItem)
	s.pruneClipImages()
	if s.osclip != nil && !s.state.HostClipboardSync().Paused {
		s.osclip.SetLastImageHash(saved.SHA256)
		if !isHost {
			fp, mt, sha := saved.FilePath, saved.MimeType, saved.SHA256
			go func() { _ = s.osclip.WriteImageFile(fp, mt, sha) }()
		}
	}
	s.persistHistory()
	s.hub.Broadcast(map[string]any{
		"type":    "clipboard_sync",
		"payload": clipItem,
	})
	writeJSON(w, http.StatusCreated, map[string]any{
		"success": true,
		"item":    clipItem,
	})
}

func (s *Server) handleClipboardImageGet(w http.ResponseWriter, r *http.Request) {
	if s.clips == nil {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "Clipboard image not found"})
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	resolved, err := s.clips.Resolve(id)
	if err != nil {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "Clipboard image not found"})
		return
	}
	defer resolved.File.Close()

	w.Header().Set("Content-Type", resolved.MimeType)
	w.Header().Set("Cache-Control", "private, max-age=86400")
	if r.URL.Query().Get("download") == "1" {
		fname := fmt.Sprintf("%s.%s", id, resolved.Ext)
		if entry, ok := s.state.FindClipboard(id); ok && entry.Filename != "" {
			fname = strings.ReplaceAll(entry.Filename, `"`, "_")
		}
		w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, fname))
	}
	http.ServeContent(w, r, id+"."+resolved.Ext, time.Time{}, resolved.File)
}

func (s *Server) handleClipboardImageCopyHost(w http.ResponseWriter, r *http.Request) {
	if !s.isHostAuthorized(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Only the host machine can copy images to the host clipboard"})
		return
	}
	if s.clips == nil || s.osclip == nil {
		writeJSON(w, http.StatusNotImplemented, map[string]string{"error": "Host clipboard image copy is unavailable"})
		return
	}
	if !s.osclip.ImageWriteSupported() {
		caps := s.osclip.Capabilities()
		isMissingLinuxTool := caps.Platform == "linux" && caps.DisplayServer != "none"
		errMsg := "Host clipboard image copy is unavailable"
		code := "CLIPBOARD_UNAVAILABLE"
		if isMissingLinuxTool {
			errMsg = "Host clipboard image copy requires wl-clipboard (Wayland) or xclip (X11)"
			code = "CLIPBOARD_TOOL_MISSING"
		}
		writeJSON(w, http.StatusNotImplemented, map[string]any{
			"error":         errMsg,
			"code":          code,
			"hint":          caps.Hint,
			"displayServer": caps.DisplayServer,
			"hostClipboard": caps,
		})
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	resolved, err := s.clips.Resolve(id)
	if err != nil {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "Clipboard image not found"})
		return
	}
	_ = resolved.File.Close()
	sha := ""
	if entry, ok := s.state.FindClipboard(id); ok {
		sha = entry.SHA256
	}
	if err := s.osclip.WriteImageFile(resolved.FilePath, resolved.MimeType, sha); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Could not write image to host clipboard"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"success": true})
}

func (s *Server) handleClipboardPin(w http.ResponseWriter, r *http.Request) {
	isHost := isLoopbackRequest(r)
	if !isHost && !s.state.RoomSettings().AllowClipboard {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Clipboard sync is disabled by the room host"})
		return
	}
	if !requireJSONContentType(w, r) {
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	var body struct {
		Pinned *bool `json:"pinned"`
	}
	_ = json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body)
	updated, err := s.state.PinClipboard(id, body.Pinned)
	if err != nil {
		switch {
		case errors.Is(err, state.ErrClipNotFound):
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "Clipboard item not found"})
		case errors.Is(err, state.ErrPinLimit):
			writeJSON(w, http.StatusConflict, map[string]any{
				"error":     fmt.Sprintf("Maximum of %d pinned clips reached. Unpin an item first.", state.MaxPinnedClips),
				"code":      "CLIPBOARD_PIN_LIMIT",
				"maxPinned": state.MaxPinnedClips,
			})
		default:
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Failed to update pin state"})
		}
		return
	}
	msg := map[string]any{
		"type":   "clipboard_pin",
		"id":     id,
		"pinned": updated.Pinned,
		"item":   updated,
	}
	if updated.Pinned {
		msg["pinnedAt"] = updated.PinnedAt
	}
	s.hub.Broadcast(msg)
	s.persistHistory()
	writeJSON(w, http.StatusOK, map[string]any{
		"success": true,
		"item":    updated,
	})
}

const maxClipboardDeleteBatch = 200

func (s *Server) handleClipboardDeleteBatch(w http.ResponseWriter, r *http.Request) {
	if !requireJSONContentType(w, r) {
		return
	}
	var body struct {
		IDs []string `json:"ids"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 64*1024)).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Clipboard item IDs must be a non-empty array"})
		return
	}
	if len(body.IDs) == 0 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Clipboard item IDs must be a non-empty array"})
		return
	}
	if len(body.IDs) > maxClipboardDeleteBatch {
		writeJSON(w, http.StatusBadRequest, map[string]string{
			"error": fmt.Sprintf("Cannot delete more than %d clipboard items per request", maxClipboardDeleteBatch),
		})
		return
	}

	uniqueIDs := make([]string, 0, len(body.IDs))
	seen := make(map[string]struct{}, len(body.IDs))
	for _, rawID := range body.IDs {
		trimmed := strings.TrimSpace(rawID)
		if trimmed == "" {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Clipboard item IDs must be non-empty strings"})
			return
		}
		if _, dup := seen[trimmed]; !dup {
			seen[trimmed] = struct{}{}
			uniqueIDs = append(uniqueIDs, trimmed)
		}
	}

	deleted, notFound, forbidden, err := s.state.DeleteClipboardBatch(uniqueIDs, s.isHostAuthorized(r), s.resolveClientDeviceID(r))
	if err != nil {
		switch {
		case errors.Is(err, state.ErrForbidden):
			writeJSON(w, http.StatusForbidden, map[string]any{
				"error":        "Only the host or original sender can delete these clipboard items",
				"forbiddenIds": forbidden,
			})
		case errors.Is(err, state.ErrClipNotFound):
			writeJSON(w, http.StatusNotFound, map[string]any{
				"error":       "Clipboard items not found",
				"deletedIds":  []string{},
				"notFoundIds": notFound,
			})
		default:
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Failed to delete clipboard items"})
		}
		return
	}

	deletedIDs := make([]string, 0, len(deleted))
	for _, item := range deleted {
		deletedIDs = append(deletedIDs, item.ID)
		if item.ImageID != "" && s.clips != nil {
			s.clips.DeleteByID(item.ImageID)
		}
	}

	s.hub.Broadcast(map[string]any{
		"type": "clipboard_delete_batch",
		"ids":  deletedIDs,
	})
	s.persistHistory()
	writeJSON(w, http.StatusOK, map[string]any{
		"success":     true,
		"deletedIds":  deletedIDs,
		"notFoundIds": notFound,
	})
}

func (s *Server) handleClipboardDelete(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	removed, err := s.state.DeleteClipboard(id, isLoopbackRequest(r), s.resolveClientDeviceID(r))
	if err != nil {
		switch {
		case errors.Is(err, state.ErrClipNotFound):
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "Clipboard item not found"})
		case errors.Is(err, state.ErrForbidden):
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "Forbidden"})
		default:
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Failed to delete clipboard item"})
		}
		return
	}
	if removed.ImageID != "" && s.clips != nil {
		s.clips.DeleteByID(removed.ImageID)
	}
	s.hub.Broadcast(map[string]any{
		"type": "clipboard_delete",
		"id":   removed.ID,
	})
	s.persistHistory()
	writeJSON(w, http.StatusOK, map[string]any{
		"success": true,
		"id":      removed.ID,
	})
}

func (s *Server) handleClipboardClear(w http.ResponseWriter, r *http.Request) {
	if !s.isHostAuthorized(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Only the host machine can clear clipboard history"})
		return
	}
	hasBody, ok := requireOptionalJSONContentType(w, r)
	if !ok {
		return
	}
	var body struct {
		IncludePinned bool `json:"includePinned"`
	}
	if hasBody {
		_ = json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body)
	}
	preserved, _ := s.state.ClearClipboard(body.IncludePinned)
	s.pruneClipImages()
	s.hub.Broadcast(map[string]any{
		"type":            "clipboard_cleared",
		"preservedPinned": preserved,
	})
	s.persistHistory()
	writeJSON(w, http.StatusOK, map[string]any{
		"success":         true,
		"preservedPinned": preserved,
	})
}

func (s *Server) pruneClipImages() {
	if s.clips == nil {
		return
	}
	s.clips.PruneTo(state.ClipboardImageIDs(s.state.ClipboardHistory()))
}

func (s *Server) handleStatic(w http.ResponseWriter, r *http.Request) {
	if strings.HasPrefix(r.URL.Path, "/api/") || r.URL.Path == "/api" {
		s.handleAPIUnmatched(w, r)
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "Method Not Allowed", http.StatusMethodNotAllowed)
		return
	}
	if strings.HasPrefix(r.URL.Path, "/sw-download/") {
		http.Error(w, "Service worker download stream unavailable", http.StatusNotFound)
		return
	}
	if s.pubAbs == "" {
		if s.embedFS != nil && serveStaticFS(w, r, s.embedFS) {
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
		_, _ = io.WriteString(w, "<!doctype html><html><body><h1>AirBridge Go Server</h1><p>Phase 5 API, WebSockets &amp; TLS ready. Pass AIRBRIDGE_PUBLIC_DIR or build with -tags embed_ui to serve the React UI.</p></body></html>")
		return
	}

	pubRoot, err := os.OpenRoot(s.pubAbs)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer pubRoot.Close()
	if !serveStaticFS(w, r, pubRoot.FS()) {
		http.NotFound(w, r)
	}
}

func serveStaticFS(w http.ResponseWriter, r *http.Request, fsys fs.FS) bool {
	// Block dot-prefixed segments inside publicDir while allowing parent dirs like ~/.cache/...
	rel := strings.TrimPrefix(path.Clean("/"+r.URL.Path), "/")
	if rel != "" && rel != "." {
		for _, seg := range strings.Split(rel, "/") {
			if strings.HasPrefix(seg, ".") {
				http.NotFound(w, r)
				return true
			}
		}
		if !strings.Contains(rel, "\\") && fs.ValidPath(rel) {
			if f, err := fsys.Open(rel); err == nil {
				defer f.Close()
				if st, statErr := f.Stat(); statErr == nil && !st.IsDir() {
					if strings.HasPrefix(rel, "assets/") {
						w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
					} else if isNoCacheFile(rel) {
						w.Header().Set("Cache-Control", "no-cache")
					}
					if rs, ok := f.(io.ReadSeeker); ok {
						http.ServeContent(w, r, path.Base(rel), st.ModTime(), rs)
					} else {
						_, _ = io.Copy(w, f)
					}
					return true
				}
			}
		}
	}

	idx, err := fsys.Open("index.html")
	if err != nil {
		return false
	}
	defer idx.Close()
	st, err := idx.Stat()
	if err != nil || st.IsDir() {
		return false
	}
	w.Header().Set("Cache-Control", "no-cache")
	if rs, ok := idx.(io.ReadSeeker); ok {
		http.ServeContent(w, r, "index.html", st.ModTime(), rs)
		return true
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	_, _ = io.Copy(w, idx)
	return true
}

func isNoCacheFile(rel string) bool {
	switch rel {
	case "index.html", "sw.js", "boot.js", "manifest.webmanifest":
		return true
	default:
		return false
	}
}

func decodeRequestSubpath(r *http.Request, prefix string) (string, error) {
	rawPath := r.URL.EscapedPath()
	if !strings.HasPrefix(rawPath, prefix) {
		return "", vault.ErrForbidden
	}
	rest := strings.TrimPrefix(rawPath, prefix)
	decoded, err := url.PathUnescape(rest)
	if err != nil {
		return "", vault.ErrForbidden
	}
	return decoded, nil
}

func clientIP(r *http.Request) string {
	hostOnly := r.RemoteAddr
	if h, _, err := net.SplitHostPort(r.RemoteAddr); err == nil {
		hostOnly = h
	}
	return hostOnly
}

func isLoopbackRequest(r *http.Request) bool {
	if r.Header.Get("X-Airbridge-Simulated-Peer") != "" {
		return false
	}
	if r.URL != nil && r.URL.Query().Get("simulatePeer") == "1" {
		return false
	}
	if r.Header.Get("X-Forwarded-For") != "" ||
		r.Header.Get("X-Forwarded-Host") != "" ||
		r.Header.Get("X-Real-Ip") != "" ||
		r.Header.Get("Forwarded") != "" {
		return false
	}
	ip := net.ParseIP(clientIP(r))
	if ip == nil {
		return false
	}
	if ip.IsLoopback() {
		return true
	}
	ifaces, err := net.Interfaces()
	if err != nil {
		return false
	}
	for _, iface := range ifaces {
		addrs, addrErr := iface.Addrs()
		if addrErr != nil {
			continue
		}
		for _, addr := range addrs {
			var candidate net.IP
			switch v := addr.(type) {
			case *net.IPNet:
				candidate = v.IP
			case *net.IPAddr:
				candidate = v.IP
			}
			if candidate != nil && candidate.Equal(ip) {
				return true
			}
		}
	}
	return false
}

func (s *Server) isHostAuthorized(r *http.Request) bool {
	if !isLoopbackRequest(r) {
		return false
	}
	tok := strings.TrimSpace(r.Header.Get("X-AirBridge-Host-Token"))
	if tok == "" {
		return false
	}
	return s.sec.VerifyHostToken(tok)
}

func (s *Server) canEmitHostToken(r *http.Request) bool {
	if !isLoopbackRequest(r) {
		return false
	}
	if !s.isAllowedHost(r) {
		return false
	}
	secFetchSite := strings.ToLower(strings.TrimSpace(r.Header.Get("Sec-Fetch-Site")))
	if secFetchSite == "cross-site" {
		return false
	}
	origin := strings.TrimSpace(r.Header.Get("Origin"))
	if origin != "" {
		return s.isAllowedOrigin(r, origin)
	}
	if secFetchSite != "" && secFetchSite != "same-origin" && secFetchSite != "none" {
		return false
	}
	return true
}

func isPublicShareReadRequest(r *http.Request) bool {
	return (r.Method == http.MethodGet || r.Method == http.MethodHead) &&
		strings.HasPrefix(r.URL.Path, "/api/share/")
}

func (s *Server) isAllowedOrigin(r *http.Request, rawOrigin string) bool {
	u, err := url.Parse(rawOrigin)
	if err != nil {
		return false
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return false
	}
	if u.User != nil || u.Host == "" || u.Hostname() == "" {
		return false
	}
	if (u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.Fragment != "" {
		return false
	}

	originHost := strings.ToLower(u.Hostname())
	if !s.isAllowedLocalHost(originHost) {
		return false
	}

	originPort := u.Port()
	if originPort == "" {
		if scheme == "https" {
			originPort = "443"
		} else {
			originPort = "80"
		}
	}

	return s.isAllowedPort(r, scheme, originPort)
}

func (s *Server) isAllowedHost(r *http.Request) bool {
	if r == nil {
		return false
	}
	scheme := requestScheme(r)
	host, port, ok := splitHostPortWithDefault(scheme, r.Host)
	if !ok {
		return false
	}
	if !s.isAllowedLocalHost(host) {
		return false
	}
	return s.isAllowedPort(r, scheme, port)
}

func (s *Server) isAllowedPort(r *http.Request, scheme, port string) bool {
	if port == "" {
		return false
	}
	httpPort, httpsPort := s.activePorts()
	if scheme == "http" && httpPort > 0 && port == strconv.Itoa(httpPort) {
		return true
	}
	if scheme == "https" && httpsPort > 0 && port == strconv.Itoa(httpsPort) {
		return true
	}
	if scheme == requestScheme(r) {
		if lp := localAddrPort(r); lp != "" && port == lp {
			return true
		}
	}
	return false
}

func localAddrPort(r *http.Request) string {
	if r == nil {
		return ""
	}
	addr, ok := r.Context().Value(http.LocalAddrContextKey).(net.Addr)
	if !ok || addr == nil {
		return ""
	}
	_, p, err := net.SplitHostPort(addr.String())
	if err != nil {
		return ""
	}
	return p
}

func (s *Server) isAllowedLocalHost(host string) bool {
	if host == "localhost" || host == "127.0.0.1" || host == "::1" {
		return true
	}
	if s.net.PrimaryIP != "" && strings.EqualFold(host, s.net.PrimaryIP) {
		return true
	}
	for _, ip := range s.net.AllIPs {
		if ip != "" && strings.EqualFold(host, ip) {
			return true
		}
	}
	if s.net.Hostname != "" && strings.EqualFold(host, s.net.Hostname) {
		return true
	}
	if s.net.LocalHostname != "" && strings.EqualFold(host, s.net.LocalHostname) {
		return true
	}
	if osHost, err := os.Hostname(); err == nil && osHost != "" {
		clean := strings.TrimSuffix(strings.ToLower(osHost), ".local")
		if host == strings.ToLower(osHost) || host == clean+".local" {
			return true
		}
	}
	return false
}

func requestScheme(r *http.Request) string {
	if r != nil && r.TLS != nil {
		return "https"
	}
	return "http"
}

func splitHostPortWithDefault(scheme, hostport string) (string, string, bool) {
	hostport = strings.TrimSpace(hostport)
	if hostport == "" {
		return "", "", false
	}
	h, p, err := net.SplitHostPort(hostport)
	if err != nil {
		h = strings.TrimPrefix(strings.TrimSuffix(hostport, "]"), "[")
		if scheme == "https" {
			p = "443"
		} else {
			p = "80"
		}
	}
	if h == "" {
		return "", "", false
	}
	return strings.ToLower(h), p, true
}

func hasJSONContentType(r *http.Request) bool {
	ct := strings.TrimSpace(r.Header.Get("Content-Type"))
	if ct == "" {
		return false
	}
	mediaType, _, err := mime.ParseMediaType(ct)
	if err != nil {
		return false
	}
	return strings.EqualFold(mediaType, "application/json")
}

func requireJSONContentType(w http.ResponseWriter, r *http.Request) bool {
	if !hasJSONContentType(r) {
		writeJSON(w, http.StatusUnsupportedMediaType, map[string]string{"error": "Content-Type must be application/json"})
		return false
	}
	return true
}

func requireOptionalJSONContentType(w http.ResponseWriter, r *http.Request) (hasBody bool, ok bool) {
	ct := strings.TrimSpace(r.Header.Get("Content-Type"))
	if ct == "" && r.ContentLength == 0 {
		return false, true
	}
	if !hasJSONContentType(r) {
		writeJSON(w, http.StatusUnsupportedMediaType, map[string]string{"error": "Content-Type must be application/json"})
		return false, false
	}
	return true, true
}

func truncateDetail(s string, maxLen int) string {
	if len(s) <= maxLen {
		return s
	}
	return s[:maxLen]
}

func (s *Server) verifiedCookieDeviceID(r *http.Request) string {
	if raw := strings.TrimSpace(r.Header.Get("x-airbridge-device-token")); raw != "" {
		if id, ok := s.sec.VerifyDeviceToken(raw); ok {
			return id
		}
	}
	if c, err := r.Cookie(security.DeviceCookieName); err == nil && c.Value != "" {
		if id, ok := s.sec.VerifyDeviceToken(c.Value); ok {
			return id
		}
	}
	return ""
}

func (s *Server) resolveClientDeviceID(r *http.Request) string {
	if id := s.sec.VerifiedSessionDeviceID(r); id != "" {
		return id
	}
	return s.verifiedCookieDeviceID(r)
}

func sniffOSFromUA(ua string) string {
	l := strings.ToLower(ua)
	switch {
	case strings.Contains(l, "iphone") || strings.Contains(l, "ipad"):
		return "iOS"
	case strings.Contains(l, "android"):
		return "Android"
	case strings.Contains(l, "mac os") || strings.Contains(l, "macintosh"):
		return "macOS"
	case strings.Contains(l, "windows"):
		return "Windows"
	case strings.Contains(l, "linux"):
		return "Linux"
	default:
		return "Browser"
	}
}

func withSecurityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "same-origin")
		next.ServeHTTP(w, r)
	})
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}
