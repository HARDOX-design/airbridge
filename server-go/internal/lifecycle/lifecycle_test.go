package lifecycle

import (
	"fmt"
	"net"
	"net/http"
	"testing"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/netinfo"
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
		Host:    "127.0.0.1",
		DataDir: dataDir,
		Handler: handler,
	})
	mgr.AttachInitial(srv1, ln1, p1, nil, nil, 0, nil)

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
	// Original port must still be serving.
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
	resp2, err := http.Get(fmt.Sprintf("http://127.0.0.1:%d/", p2))
	if err != nil || resp2.StatusCode != http.StatusOK {
		t.Fatalf("expected new port %d serving, err=%v", p2, err)
	}
	_ = resp2.Body.Close()
	if rebindRes.Teardown != nil {
		rebindRes.Teardown()
	}

	// Clean Stop closes StopChan.
	if err := mgr.Stop(); err != nil {
		t.Fatalf("Stop failed: %v", err)
	}
	select {
	case <-mgr.StopChan():
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for StopChan to close")
	}
}
