package lifecycle

import (
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/netinfo"
	"github.com/ursishant/airbridge/server-go/internal/security"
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
	if _, err := os.Stat(filepath.Join(dataDir, fmt.Sprintf("host-token-%d.json", p1))); !os.IsNotExist(err) {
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
	if _, err := os.Stat(filepath.Join(dataDir, fmt.Sprintf("host-token-%d.json", p2))); !os.IsNotExist(err) {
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
