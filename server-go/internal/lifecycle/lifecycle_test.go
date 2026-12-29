package lifecycle

import (
	"crypto/tls"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/netinfo"
	"github.com/ursishant/airbridge/server-go/internal/security"
	"github.com/ursishant/airbridge/server-go/internal/tlscert"
)

func reserveFreePort(t *testing.T) int {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close()
	return port
}

func TestStagedRebindRollbackAndStop(t *testing.T) {
	dataDir := t.TempDir()
	sec := security.New()
	handler := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	})

	p1 := reserveFreePort(t)
	ln1, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", p1))
	if err != nil {
		t.Fatal(err)
	}
	srv1 := &http.Server{Handler: handler}
	go func() { _ = srv1.Serve(ln1) }()

	mgr := New(Config{
		Host:      "127.0.0.1",
		DataDir:   dataDir,
		HostToken: sec.HostSecret(),
		Handler:   handler,
	})
	mgr.AttachInitial(srv1, ln1, p1, nil, nil, 0, nil)

	// Initial startup writes host-token-<p1>.json with matching PID and secret.
	rec1, err := security.ReadHostRuntimeToken(dataDir, p1)
	if err != nil {
		t.Fatalf("expected host-token-%d.json on AttachInitial: %v", p1, err)
	}
	if rec1.Version != 1 || rec1.PID != os.Getpid() || rec1.Port != p1 || rec1.Token != sec.HostSecret() {
		t.Fatalf("unexpected initial token record: %+v", rec1)
	}

	// Hold a conflicting port to verify rollback on EADDRINUSE.
	conflictLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer conflictLn.Close()
	conflictPort := conflictLn.Addr().(*net.TCPAddr).Port

	conflictRes := mgr.Rebind(netinfo.NetworkSettings{
		HTTPPort:     conflictPort,
		HTTPSEnabled: false,
		HTTPSPort:    5443,
	}, true)
	if conflictRes.OK || conflictRes.Code != "EADDRINUSE" || !conflictRes.RolledBack {
		t.Fatalf("expected EADDRINUSE rollback, got %+v", conflictRes)
	}
	// Original port and its token file must still be intact.
	if _, err := security.ReadHostRuntimeToken(dataDir, p1); err != nil {
		t.Fatalf("expected original host-token-%d.json to remain after rollback: %v", p1, err)
	}
	resp, err := http.Get(fmt.Sprintf("http://127.0.0.1:%d/", p1))
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("expected original port %d still alive after rollback, err=%v", p1, err)
	}
	_ = resp.Body.Close()

	// Staged rebind to a fresh free port.
	p2 := reserveFreePort(t)
	rebindRes := mgr.Rebind(netinfo.NetworkSettings{
		HTTPPort:     p2,
		HTTPSEnabled: false,
		HTTPSPort:    5443,
	}, true)
	if !rebindRes.OK || rebindRes.ActiveRuntime.HTTPPort != p2 {
		t.Fatalf("expected staged rebind to %d, got %+v", p2, rebindRes)
	}
	// Old port token must be removed and new port token created.
	if _, err := os.Stat(filepath.Join(dataDir, fmt.Sprintf("host-token-%d.json", p1))); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected old host-token-%d.json to be removed after rebind, err=%v", p1, err)
	}
	rec2, err := security.ReadHostRuntimeToken(dataDir, p2)
	if err != nil {
		t.Fatalf("expected new host-token-%d.json after rebind: %v", p2, err)
	}
	if rec2.Port != p2 || rec2.PID != os.Getpid() || rec2.Token != sec.HostSecret() {
		t.Fatalf("unexpected rotated token record: %+v", rec2)
	}
	resp2, err := http.Get(fmt.Sprintf("http://127.0.0.1:%d/", p2))
	if err != nil || resp2.StatusCode != http.StatusOK {
		t.Fatalf("expected new port %d serving, err=%v", p2, err)
	}
	_ = resp2.Body.Close()
	if rebindRes.Teardown != nil {
		rebindRes.Teardown()
	}

	// Clean Stop removes token file and closes StopChan.
	if err := mgr.Stop(); err != nil {
		t.Fatalf("Stop failed: %v", err)
	}
	select {
	case <-mgr.StopChan():
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for StopChan to close")
	}
	if _, err := os.Stat(filepath.Join(dataDir, fmt.Sprintf("host-token-%d.json", p2))); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected host-token-%d.json to be removed on Stop, err=%v", p2, err)
	}
}

func TestStopDoesNotRemoveTokenOwnedByDifferentPID(t *testing.T) {
	dataDir := t.TempDir()
	sec := security.New()
	handler := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	})

	p1 := reserveFreePort(t)
	ln1, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", p1))
	if err != nil {
		t.Fatal(err)
	}
	srv1 := &http.Server{Handler: handler}
	go func() { _ = srv1.Serve(ln1) }()

	mgr := New(Config{
		Host:      "127.0.0.1",
		DataDir:   dataDir,
		HostToken: sec.HostSecret(),
		Handler:   handler,
	})
	mgr.AttachInitial(srv1, ln1, p1, nil, nil, 0, nil)

	// Simulate another AirBridge process taking over the same port token file.
	otherPID := os.Getpid() + 10000
	if _, err := security.WriteHostRuntimeToken(dataDir, p1, "0123456789abcdef0123456789abcdef", otherPID); err != nil {
		t.Fatalf("failed to write other-PID token file: %v", err)
	}

	if err := mgr.Stop(); err != nil {
		t.Fatalf("Stop failed: %v", err)
	}

	rec, err := security.ReadHostRuntimeToken(dataDir, p1)
	if err != nil {
		t.Fatalf("expected other-PID token file to be preserved on Stop, err=%v", err)
	}
	if rec.PID != otherPID {
		t.Fatalf("expected preserved PID %d, got %d", otherPID, rec.PID)
	}
}

func TestActiveRuntimeMatchesState(t *testing.T) {
	mgr := New(Config{Host: "127.0.0.1", DataDir: t.TempDir()})
	mgr.AttachInitial(nil, nil, 5050, nil, nil, 0, nil)
	rt := mgr.ActiveRuntime()
	if rt.HTTPPort != 5050 || rt.HTTPSEnabled || rt.HTTPSPort != nil {
		t.Fatalf("expected HTTP-only runtime on 5050, got %+v", rt)
	}

	mgr.AttachInitial(nil, nil, 5050, nil, nil, 5443, nil)
	rt = mgr.ActiveRuntime()
	if rt.HTTPPort != 5050 || !rt.HTTPSEnabled || rt.HTTPSPort == nil || *rt.HTTPSPort != 5443 {
		t.Fatalf("expected HTTP+HTTPS runtime on 5050/5443, got %+v", rt)
	}
}

func TestStagedRebindImmediateTeardownAndHTTPS(t *testing.T) {
	dataDir := t.TempDir()
	handler := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	})

	p1 := reserveFreePort(t)
	ln1, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", p1))
	if err != nil {
		t.Fatal(err)
	}
	srv1 := &http.Server{Handler: handler}
	go func() { _ = srv1.Serve(ln1) }()

	type updateEvent struct {
		httpPort  int
		httpsPort int
		bundle    *tlscert.Bundle
		tlsStatus string
	}
	var mu sync.Mutex
	var updates []updateEvent

	mgr := New(Config{
		Host:    "127.0.0.1",
		DataDir: dataDir,
		Handler: handler,
		OnRuntimeUpdated: func(httpPort, httpsPort int, bundle *tlscert.Bundle, tlsStatus, _ string) {
			mu.Lock()
			updates = append(updates, updateEvent{httpPort: httpPort, httpsPort: httpsPort, bundle: bundle, tlsStatus: tlsStatus})
			mu.Unlock()
		},
	})
	mgr.AttachInitial(srv1, ln1, p1, nil, nil, 0, nil)
	t.Cleanup(func() { _ = mgr.Stop() })

	p2 := reserveFreePort(t)
	p2TLS := reserveFreePort(t)
	res := mgr.Rebind(netinfo.NetworkSettings{
		HTTPPort:     p2,
		HTTPSEnabled: true,
		HTTPSPort:    p2TLS,
	}, false)
	if !res.OK || res.Teardown != nil || res.ActiveRuntime.HTTPPort != p2 || !res.ActiveRuntime.HTTPSEnabled || res.ActiveRuntime.HTTPSPort == nil || *res.ActiveRuntime.HTTPSPort != p2TLS {
		t.Fatalf("expected staged HTTPS rebind with immediate teardown, got %+v", res)
	}

	tlsClient := &http.Client{
		Transport: &http.Transport{
			TLSClientConfig: &tls.Config{InsecureSkipVerify: true},
		},
	}
	resp, err := tlsClient.Get(fmt.Sprintf("https://127.0.0.1:%d/", p2TLS))
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("expected rebound HTTPS port %d serving, err=%v", p2TLS, err)
	}
	_ = resp.Body.Close()

	mu.Lock()
	defer mu.Unlock()
	if len(updates) != 1 || updates[0].httpPort != p2 || updates[0].httpsPort != p2TLS || updates[0].bundle == nil || updates[0].tlsStatus != "ready" {
		t.Fatalf("unexpected OnRuntimeUpdated events: %+v", updates)
	}
}

func TestNonStagedRebindAndRollback(t *testing.T) {
	dataDir := t.TempDir()
	handler := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	})

	p1 := reserveFreePort(t)
	ln1, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", p1))
	if err != nil {
		t.Fatal(err)
	}
	srv1 := &http.Server{Handler: handler}
	go func() { _ = srv1.Serve(ln1) }()

	type updateEvent struct {
		httpPort  int
		httpsPort int
		bundle    *tlscert.Bundle
		tlsStatus string
	}
	var mu sync.Mutex
	var updates []updateEvent
	var drainCalls int

	mgr := New(Config{
		Host:    "127.0.0.1",
		DataDir: dataDir,
		Handler: handler,
		OnDrainWS: func(_ map[string]any, _ uint16, _ string) {
			mu.Lock()
			drainCalls++
			mu.Unlock()
		},
		OnRuntimeUpdated: func(httpPort, httpsPort int, bundle *tlscert.Bundle, tlsStatus, _ string) {
			mu.Lock()
			updates = append(updates, updateEvent{httpPort: httpPort, httpsPort: httpsPort, bundle: bundle, tlsStatus: tlsStatus})
			mu.Unlock()
		},
	})
	prevBundle := &tlscert.Bundle{}
	mgr.AttachInitial(srv1, ln1, p1, nil, nil, 0, prevBundle)
	t.Cleanup(func() { _ = mgr.Stop() })

	// 1. Non-staged rollback: keep HTTP port p1 (so CanStageRebind == false), target occupied HTTPS port.
	conflictLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer conflictLn.Close()
	conflictPort := conflictLn.Addr().(*net.TCPAddr).Port

	rollbackTarget := netinfo.NetworkSettings{
		HTTPPort:     p1,
		HTTPSEnabled: true,
		HTTPSPort:    conflictPort,
	}
	if mgr.CanStageRebind(rollbackTarget) {
		t.Fatal("expected CanStageRebind=false when HTTP port overlaps")
	}
	rbRes := mgr.Rebind(rollbackTarget, false)
	if rbRes.OK || rbRes.Code != "EADDRINUSE" || !rbRes.RolledBack || rbRes.ActiveRuntime.HTTPPort != p1 || rbRes.ActiveRuntime.HTTPSEnabled {
		t.Fatalf("expected non-staged EADDRINUSE rollback to HTTP %d, got %+v", p1, rbRes)
	}
	resp, err := http.Get(fmt.Sprintf("http://127.0.0.1:%d/", p1))
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("expected rolled-back HTTP port %d serving, err=%v", p1, err)
	}
	_ = resp.Body.Close()

	// Verify rollback preserved prevBundle on mgr.tlsBundle while notifying with nil rbBundle.
	mgr.mu.Lock()
	gotBundle := mgr.tlsBundle
	mgr.mu.Unlock()
	if gotBundle != prevBundle {
		t.Fatalf("expected rollback to preserve prevBundle when rbBundle is nil")
	}
	mu.Lock()
	if len(updates) != 1 || updates[0].bundle != nil || updates[0].tlsStatus != "disabled" || drainCalls != 1 {
		mu.Unlock()
		t.Fatalf("unexpected rollback callbacks: updates=%+v drainCalls=%d", updates, drainCalls)
	}
	mu.Unlock()

	// 2. Non-staged rebind success: keep HTTP port p1 and enable HTTPS on a fresh free port.
	pTLS := reserveFreePort(t)
	rebindTarget := netinfo.NetworkSettings{
		HTTPPort:     p1,
		HTTPSEnabled: true,
		HTTPSPort:    pTLS,
	}
	if mgr.CanStageRebind(rebindTarget) {
		t.Fatal("expected CanStageRebind=false for overlapping HTTP port")
	}
	okRes := mgr.Rebind(rebindTarget, false)
	if !okRes.OK || okRes.ActiveRuntime.HTTPPort != p1 || !okRes.ActiveRuntime.HTTPSEnabled || okRes.ActiveRuntime.HTTPSPort == nil || *okRes.ActiveRuntime.HTTPSPort != pTLS {
		t.Fatalf("expected non-staged rebind success on %d/%d, got %+v", p1, pTLS, okRes)
	}
	resp2, err := http.Get(fmt.Sprintf("http://127.0.0.1:%d/", p1))
	if err != nil || resp2.StatusCode != http.StatusOK {
		t.Fatalf("expected non-staged HTTP port %d serving, err=%v", p1, err)
	}
	_ = resp2.Body.Close()

	tlsClient := &http.Client{
		Transport: &http.Transport{
			TLSClientConfig: &tls.Config{InsecureSkipVerify: true},
		},
	}
	respTLS, err := tlsClient.Get(fmt.Sprintf("https://127.0.0.1:%d/", pTLS))
	if err != nil || respTLS.StatusCode != http.StatusOK {
		t.Fatalf("expected non-staged HTTPS port %d serving, err=%v", pTLS, err)
	}
	_ = respTLS.Body.Close()

	mu.Lock()
	defer mu.Unlock()
	if len(updates) != 2 || updates[1].httpPort != p1 || updates[1].httpsPort != pTLS || updates[1].bundle == nil || updates[1].tlsStatus != "ready" {
		t.Fatalf("unexpected non-staged success callbacks: %+v", updates)
	}
}
