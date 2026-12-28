package lifecycle

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/netinfo"
	"github.com/ursishant/airbridge/server-go/internal/security"
	"github.com/ursishant/airbridge/server-go/internal/tlscert"
)

const (
	WSCloseServerRestarting = 4005
	WSCloseServerStopping   = 4006
)

// RebindResult mirrors the Node.js serverLifecycle.rebind() contract.
type RebindResult struct {
	OK            bool
	StatusCode    int
	Code          string
	Error         string
	RolledBack    bool
	ActiveRuntime netinfo.RuntimePorts
	Teardown      func()
}

// Config configures the reloadable HTTP/HTTPS server lifecycle manager.
type Config struct {
	Host             string
	DataDir          string
	HostToken        string
	Handler          http.Handler
	GetHostname      func() string
	GetIPs           func() []string
	WrapListener     func(net.Listener) net.Listener
	NewTLSConfig     func(tls.Certificate) *tls.Config
	HTTPSErrorLog    *log.Logger
	OnRuntimeUpdated func(httpPort, httpsPort int, bundle *tlscert.Bundle, tlsStatus, tlsErr string)
	OnDrainWS        func(payload map[string]any, closeCode uint16, reason string)
	OnStop           func()
}

// Manager owns the active HTTP and HTTPS listeners/servers and supports staged port rebinding,
// rollback on bind conflict, and graceful shutdown.
type Manager struct {
	cfg Config

	mu               sync.Mutex
	httpSrv          *http.Server
	httpLn           net.Listener
	httpPort         int
	httpsSrv         *http.Server
	httpsLn          net.Listener
	httpsPort        int
	tlsBundle        *tlscert.Bundle
	writtenTokenPort int
	rebinding        bool
	stopping         bool
	stopCh           chan struct{}
	stopOnce         sync.Once
}

func New(cfg Config) *Manager {
	if strings.TrimSpace(cfg.Host) == "" {
		cfg.Host = "0.0.0.0"
	}
	return &Manager{
		cfg:    cfg,
		stopCh: make(chan struct{}),
	}
}

// StopChan is closed when Stop() completes so main() can exit cleanly.
func (m *Manager) StopChan() <-chan struct{} {
	return m.stopCh
}

// AttachInitial binds already-created startup servers/listeners to the manager.
func (m *Manager) AttachInitial(httpSrv *http.Server, httpLn net.Listener, httpPort int, httpsSrv *http.Server, httpsLn net.Listener, httpsPort int, bundle *tlscert.Bundle) {
	m.mu.Lock()
	m.httpSrv = httpSrv
	m.httpLn = httpLn
	m.httpPort = httpPort
	m.httpsSrv = httpsSrv
	m.httpsLn = httpsLn
	m.httpsPort = httpsPort
	m.tlsBundle = bundle
	m.mu.Unlock()

	m.rotateRuntimeToken(0, httpPort)
}

func (m *Manager) ActiveRuntime() netinfo.RuntimePorts {
	m.mu.Lock()
	defer m.mu.Unlock()
	var httpsPtr *int
	if m.httpsPort > 0 {
		p := m.httpsPort
		httpsPtr = &p
	}
	return netinfo.RuntimePorts{
		HTTPPort:     m.httpPort,
		HTTPSPort:    httpsPtr,
		HTTPSEnabled: m.httpsPort > 0,
	}
}

func (m *Manager) IsRebinding() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.rebinding
}

func (m *Manager) IsStopping() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.stopping
}

// CanStageRebind reports whether target ports do not overlap currently bound ports,
// allowing new listeners to be bound before tearing down old ones.
func (m *Manager) CanStageRebind(target netinfo.NetworkSettings) bool {
	norm := netinfo.NormalizeNetworkSettings(target)
	m.mu.Lock()
	curHTTP := m.httpPort
	curHTTPS := m.httpsPort
	m.mu.Unlock()

	if norm.HTTPPort == curHTTP || (curHTTPS > 0 && norm.HTTPPort == curHTTPS) {
		return false
	}
	if norm.HTTPSEnabled {
		if norm.HTTPSPort == curHTTP || (curHTTPS > 0 && norm.HTTPSPort == curHTTPS) {
			return false
		}
	}
	return true
}

// CheckPortsAvailable probes any target ports not currently held by this manager.
func (m *Manager) CheckPortsAvailable(target netinfo.NetworkSettings) (code string, protocol string, port int, errMsg string, ok bool) {
	norm := netinfo.NormalizeNetworkSettings(target)
	m.mu.Lock()
	curHTTP := m.httpPort
	curHTTPS := m.httpsPort
	m.mu.Unlock()

	if norm.HTTPPort != curHTTP && (curHTTPS <= 0 || norm.HTTPPort != curHTTPS) {
		if ln, err := net.Listen("tcp", fmt.Sprintf("%s:%d", m.cfg.Host, norm.HTTPPort)); err != nil {
			c, msg := formatBindError(err, norm.HTTPPort, "HTTP")
			return c, "HTTP", norm.HTTPPort, msg, false
		} else {
			_ = ln.Close()
		}
	}
	if norm.HTTPSEnabled && norm.HTTPSPort != curHTTP && (curHTTPS <= 0 || norm.HTTPSPort != curHTTPS) {
		if ln, err := net.Listen("tcp", fmt.Sprintf("%s:%d", m.cfg.Host, norm.HTTPSPort)); err != nil {
			c, msg := formatBindError(err, norm.HTTPSPort, "HTTPS")
			return c, "HTTPS", norm.HTTPSPort, msg, false
		} else {
			_ = ln.Close()
		}
	}
	return "", "", 0, "", true
}

func (m *Manager) newHTTPServer() *http.Server {
	return &http.Server{
		Handler:           m.cfg.Handler,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       300 * time.Second,
	}
}

func (m *Manager) newHTTPSServer() *http.Server {
	srv := &http.Server{
		Handler:           m.cfg.Handler,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       300 * time.Second,
	}
	if m.cfg.HTTPSErrorLog != nil {
		srv.ErrorLog = m.cfg.HTTPSErrorLog
	}
	return srv
}

func (m *Manager) wrapListener(ln net.Listener) net.Listener {
	if m.cfg.WrapListener != nil {
		return m.cfg.WrapListener(ln)
	}
	return ln
}

func (m *Manager) buildTLSConfig(cert tls.Certificate) *tls.Config {
	if m.cfg.NewTLSConfig != nil {
		return m.cfg.NewTLSConfig(cert)
	}
	return &tls.Config{
		Certificates: []tls.Certificate{cert},
		MinVersion:   tls.VersionTLS12,
		MaxVersion:   tls.VersionTLS13,
	}
}

func (m *Manager) bindTarget(target netinfo.NetworkSettings) (
	httpSrv *http.Server,
	httpLn net.Listener,
	boundHTTPPort int,
	httpsSrv *http.Server,
	httpsLn net.Listener,
	boundHTTPSPort int,
	bundle *tlscert.Bundle,
	errCode string,
	statusCode int,
	errMsg string,
) {
	rawHTTP, err := net.Listen("tcp", fmt.Sprintf("%s:%d", m.cfg.Host, target.HTTPPort))
	if err != nil {
		code, msg := formatBindError(err, target.HTTPPort, "HTTP")
		st := http.StatusInternalServerError
		if code == "EADDRINUSE" {
			st = http.StatusConflict
		}
		return nil, nil, 0, nil, nil, 0, nil, code, st, msg
	}
	httpLn = m.wrapListener(rawHTTP)
	boundHTTPPort = target.HTTPPort
	if tcp, ok := rawHTTP.Addr().(*net.TCPAddr); ok {
		boundHTTPPort = tcp.Port
	}
	httpSrv = m.newHTTPServer()

	if target.HTTPSEnabled {
		hostname := "airbridge-host"
		if m.cfg.GetHostname != nil {
			hostname = m.cfg.GetHostname()
		}
		var ips []string
		if m.cfg.GetIPs != nil {
			ips = m.cfg.GetIPs()
		}
		b, tlsErr := tlscert.LoadOrCreate(m.cfg.DataDir, hostname, ips)
		if tlsErr != nil {
			_ = httpLn.Close()
			return nil, nil, 0, nil, nil, 0, nil, "TLS_ERROR", http.StatusInternalServerError, fmt.Sprintf("Failed to prepare TLS certificate: %v", tlsErr)
		}
		rawHTTPS, lnErr := net.Listen("tcp", fmt.Sprintf("%s:%d", m.cfg.Host, target.HTTPSPort))
		if lnErr != nil {
			_ = httpLn.Close()
			code, msg := formatBindError(lnErr, target.HTTPSPort, "HTTPS")
			st := http.StatusInternalServerError
			if code == "EADDRINUSE" {
				st = http.StatusConflict
			}
			return nil, nil, 0, nil, nil, 0, nil, code, st, msg
		}
		boundHTTPSPort = target.HTTPSPort
		if tcp, ok := rawHTTPS.Addr().(*net.TCPAddr); ok {
			boundHTTPSPort = tcp.Port
		}
		httpsLn = tls.NewListener(m.wrapListener(rawHTTPS), m.buildTLSConfig(b.Cert))
		httpsSrv = m.newHTTPSServer()
		bundle = b
	}

	return httpSrv, httpLn, boundHTTPPort, httpsSrv, httpsLn, boundHTTPSPort, bundle, "", http.StatusOK, ""
}

// Rebind switches active HTTP/HTTPS listeners to target ports, rolling back on bind failure.
func (m *Manager) Rebind(target netinfo.NetworkSettings, deferTeardown bool) RebindResult {
	norm := netinfo.NormalizeNetworkSettings(target)

	m.mu.Lock()
	if m.rebinding || m.stopping {
		cur := m.activeRuntimeLocked()
		m.mu.Unlock()
		return RebindResult{
			OK:            false,
			StatusCode:    http.StatusConflict,
			Code:          "CONFLICT",
			Error:         "Server is already restarting or stopping",
			ActiveRuntime: cur,
		}
	}
	m.rebinding = true
	prevHTTPSrv := m.httpSrv
	prevHTTPLn := m.httpLn
	prevHTTPPort := m.httpPort
	prevTokenPort := m.writtenTokenPort
	if prevTokenPort <= 0 {
		prevTokenPort = prevHTTPPort
	}
	prevHTTPSSrv := m.httpsSrv
	prevHTTPSLn := m.httpsLn
	prevHTTPSPort := m.httpsPort
	prevBundle := m.tlsBundle
	canStage := m.canStageLocked(norm)
	m.mu.Unlock()

	if canStage {
		nextHTTPSrv, nextHTTPLn, boundHTTP, nextHTTPSSrv, nextHTTPSLn, boundHTTPS, bundle, code, stCode, errMsg := m.bindTarget(norm)
		if errMsg != "" {
			m.mu.Lock()
			m.rebinding = false
			cur := m.activeRuntimeLocked()
			m.mu.Unlock()
			return RebindResult{
				OK:            false,
				StatusCode:    stCode,
				Code:          code,
				Error:         errMsg,
				RolledBack:    true,
				ActiveRuntime: cur,
			}
		}

		// Start serving on the new listeners immediately.
		go func() {
			if err := nextHTTPSrv.Serve(nextHTTPLn); err != nil && !errors.Is(err, http.ErrServerClosed) {
				log.Printf("rebound HTTP server error: %v", err)
			}
		}()
		if nextHTTPSSrv != nil && nextHTTPSLn != nil {
			go func() {
				if err := nextHTTPSSrv.Serve(nextHTTPSLn); err != nil && !errors.Is(err, http.ErrServerClosed) {
					log.Printf("rebound HTTPS server error: %v", err)
				}
			}()
		}

		m.mu.Lock()
		m.httpSrv = nextHTTPSrv
		m.httpLn = nextHTTPLn
		m.httpPort = boundHTTP
		m.httpsSrv = nextHTTPSSrv
		m.httpsLn = nextHTTPSLn
		m.httpsPort = boundHTTPS
		m.tlsBundle = bundle
		newRuntime := m.activeRuntimeLocked()
		m.mu.Unlock()

		m.rotateRuntimeToken(prevTokenPort, boundHTTP)
		m.notifyRuntimeUpdated(boundHTTP, boundHTTPS, bundle)

		teardown := func() {
			defer func() {
				m.mu.Lock()
				m.rebinding = false
				m.mu.Unlock()
			}()
			if m.cfg.OnDrainWS != nil {
				m.cfg.OnDrainWS(map[string]any{
					"type":          "server_restarting",
					"activeRuntime": newRuntime,
				}, WSCloseServerRestarting, "Server restarting")
			}
			shutdownServer(prevHTTPSSrv, prevHTTPSLn)
			shutdownServer(prevHTTPSrv, prevHTTPLn)
		}

		if !deferTeardown {
			teardown()
			return RebindResult{
				OK:            true,
				StatusCode:    http.StatusOK,
				ActiveRuntime: newRuntime,
			}
		}

		return RebindResult{
			OK:            true,
			StatusCode:    http.StatusOK,
			ActiveRuntime: newRuntime,
			Teardown:      teardown,
		}
	}

	// Non-staged rebind (ports overlap with current listeners): close old, bind new, rollback on failure.
	defer func() {
		m.mu.Lock()
		m.rebinding = false
		m.mu.Unlock()
	}()

	if m.cfg.OnDrainWS != nil {
		m.cfg.OnDrainWS(map[string]any{
			"type": "server_restarting",
		}, WSCloseServerRestarting, "Server restarting")
	}
	shutdownServer(prevHTTPSSrv, prevHTTPSLn)
	shutdownServer(prevHTTPSrv, prevHTTPLn)

	nextHTTPSrv, nextHTTPLn, boundHTTP, nextHTTPSSrv, nextHTTPSLn, boundHTTPS, bundle, code, stCode, errMsg := m.bindTarget(norm)
	if errMsg != "" {
		// Roll back to previous ports.
		prevSettings := netinfo.NetworkSettings{
			HTTPPort:     prevHTTPPort,
			HTTPSEnabled: prevHTTPSPort > 0,
			HTTPSPort:    prevHTTPSPort,
		}
		if prevSettings.HTTPSPort <= 0 {
			prevSettings.HTTPSPort = netinfo.DefaultHTTPSPort
		}
		rbHTTPSrv, rbHTTPLn, rbHTTPPort, rbHTTPSSrv, rbHTTPSLn, rbHTTPSPort, rbBundle, _, _, rbErr := m.bindTarget(prevSettings)
		rolledBack := false
		if rbErr == "" {
			rolledBack = true
			go func() {
				if err := rbHTTPSrv.Serve(rbHTTPLn); err != nil && !errors.Is(err, http.ErrServerClosed) {
					log.Printf("rollback HTTP server error: %v", err)
				}
			}()
			if rbHTTPSSrv != nil && rbHTTPSLn != nil {
				go func() {
					if err := rbHTTPSSrv.Serve(rbHTTPSLn); err != nil && !errors.Is(err, http.ErrServerClosed) {
						log.Printf("rollback HTTPS server error: %v", err)
					}
				}()
			}
			m.mu.Lock()
			m.httpSrv = rbHTTPSrv
			m.httpLn = rbHTTPLn
			m.httpPort = rbHTTPPort
			m.httpsSrv = rbHTTPSSrv
			m.httpsLn = rbHTTPSLn
			m.httpsPort = rbHTTPSPort
			if rbBundle != nil {
				m.tlsBundle = rbBundle
			} else {
				m.tlsBundle = prevBundle
			}
			cur := m.activeRuntimeLocked()
			m.mu.Unlock()
			m.rotateRuntimeToken(prevTokenPort, rbHTTPPort)
			m.notifyRuntimeUpdated(rbHTTPPort, rbHTTPSPort, rbBundle)
			return RebindResult{
				OK:            false,
				StatusCode:    stCode,
				Code:          code,
				Error:         errMsg,
				RolledBack:    rolledBack,
				ActiveRuntime: cur,
			}
		}
		m.cleanupRuntimeToken(prevTokenPort)
		m.mu.Lock()
		cur := m.activeRuntimeLocked()
		m.mu.Unlock()
		return RebindResult{
			OK:            false,
			StatusCode:    stCode,
			Code:          code,
			Error:         errMsg,
			RolledBack:    false,
			ActiveRuntime: cur,
		}
	}

	go func() {
		if err := nextHTTPSrv.Serve(nextHTTPLn); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Printf("rebound HTTP server error: %v", err)
		}
	}()
	if nextHTTPSSrv != nil && nextHTTPSLn != nil {
		go func() {
			if err := nextHTTPSSrv.Serve(nextHTTPSLn); err != nil && !errors.Is(err, http.ErrServerClosed) {
				log.Printf("rebound HTTPS server error: %v", err)
			}
		}()
	}

	m.mu.Lock()
	m.httpSrv = nextHTTPSrv
	m.httpLn = nextHTTPLn
	m.httpPort = boundHTTP
	m.httpsSrv = nextHTTPSSrv
	m.httpsLn = nextHTTPSLn
	m.httpsPort = boundHTTPS
	m.tlsBundle = bundle
	newRuntime := m.activeRuntimeLocked()
	m.mu.Unlock()

	m.rotateRuntimeToken(prevTokenPort, boundHTTP)
	m.notifyRuntimeUpdated(boundHTTP, boundHTTPS, bundle)
	return RebindResult{
		OK:            true,
		StatusCode:    http.StatusOK,
		ActiveRuntime: newRuntime,
	}
}

// Stop gracefully drains WebSockets, shuts down HTTP/HTTPS servers, and closes StopChan.
func (m *Manager) Stop() error {
	m.mu.Lock()
	if m.stopping {
		m.mu.Unlock()
		return nil
	}
	m.stopping = true
	httpSrv := m.httpSrv
	httpLn := m.httpLn
	httpsSrv := m.httpsSrv
	httpsLn := m.httpsLn
	tokenPort := m.writtenTokenPort
	if tokenPort <= 0 {
		tokenPort = m.httpPort
	}
	m.mu.Unlock()

	if m.cfg.OnDrainWS != nil {
		m.cfg.OnDrainWS(map[string]any{
			"type": "server_stopping",
		}, WSCloseServerStopping, "Server stopping")
	}
	if m.cfg.OnStop != nil {
		m.cfg.OnStop()
	}
	shutdownServer(httpsSrv, httpsLn)
	shutdownServer(httpSrv, httpLn)
	m.cleanupRuntimeToken(tokenPort)
	m.stopOnce.Do(func() {
		close(m.stopCh)
	})
	return nil
}

func (m *Manager) rotateRuntimeToken(oldPort, newPort int) {
	if strings.TrimSpace(m.cfg.HostToken) == "" || strings.TrimSpace(m.cfg.DataDir) == "" {
		return
	}
	pid := os.Getpid()
	if newPort > 0 {
		if _, err := security.WriteHostRuntimeToken(m.cfg.DataDir, newPort, m.cfg.HostToken, pid); err != nil {
			log.Printf("warning: failed to write host runtime token for port %d: %v", newPort, err)
		} else {
			m.mu.Lock()
			m.writtenTokenPort = newPort
			m.mu.Unlock()
		}
	}
	if oldPort > 0 && oldPort != newPort {
		_ = security.RemoveHostRuntimeToken(m.cfg.DataDir, oldPort, pid)
	}
}

func (m *Manager) cleanupRuntimeToken(port int) {
	if strings.TrimSpace(m.cfg.DataDir) == "" || port <= 0 {
		return
	}
	_ = security.RemoveHostRuntimeToken(m.cfg.DataDir, port, os.Getpid())
	m.mu.Lock()
	if m.writtenTokenPort == port {
		m.writtenTokenPort = 0
	}
	m.mu.Unlock()
}

func (m *Manager) activeRuntimeLocked() netinfo.RuntimePorts {
	var httpsPtr *int
	if m.httpsPort > 0 {
		p := m.httpsPort
		httpsPtr = &p
	}
	return netinfo.RuntimePorts{
		HTTPPort:     m.httpPort,
		HTTPSPort:    httpsPtr,
		HTTPSEnabled: m.httpsPort > 0,
	}
}

func (m *Manager) canStageLocked(norm netinfo.NetworkSettings) bool {
	if norm.HTTPPort == m.httpPort || (m.httpsPort > 0 && norm.HTTPPort == m.httpsPort) {
		return false
	}
	if norm.HTTPSEnabled {
		if norm.HTTPSPort == m.httpPort || (m.httpsPort > 0 && norm.HTTPSPort == m.httpsPort) {
			return false
		}
	}
	return true
}

func (m *Manager) notifyRuntimeUpdated(httpPort, httpsPort int, bundle *tlscert.Bundle) {
	if m.cfg.OnRuntimeUpdated == nil {
		return
	}
	status := "disabled"
	if httpsPort > 0 && bundle != nil {
		status = "ready"
	}
	m.cfg.OnRuntimeUpdated(httpPort, httpsPort, bundle, status, "")
}

func shutdownServer(srv *http.Server, ln net.Listener) {
	if srv != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		_ = srv.Shutdown(ctx)
		cancel()
		_ = srv.Close()
	}
	if ln != nil {
		_ = ln.Close()
	}
}

func formatBindError(err error, port int, label string) (code string, msg string) {
	if isAddrInUse(err) {
		return "EADDRINUSE", fmt.Sprintf("%s port %d is already in use by another application.", label, port)
	}
	if errors.Is(err, os.ErrPermission) || errors.Is(err, syscall.EACCES) {
		return "EACCES", fmt.Sprintf("Permission denied when binding %s port %d. Choose a port between 1024 and 65535.", label, port)
	}
	return "BIND_FAILED", fmt.Sprintf("Failed to bind %s port %d: %v", label, port, err)
}

func isAddrInUse(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, syscall.EADDRINUSE) {
		return true
	}
	low := strings.ToLower(err.Error())
	return strings.Contains(low, "address already in use") ||
		strings.Contains(low, "only one usage of each socket address")
}
