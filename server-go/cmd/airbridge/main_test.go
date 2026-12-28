package main

import (
	"bytes"
	"crypto/tls"
	"net"
	"testing"

	"github.com/ursishant/airbridge/server-go/internal/config"
	"github.com/ursishant/airbridge/server-go/internal/installer"
	"github.com/ursishant/airbridge/server-go/internal/netinfo"
	"github.com/ursishant/airbridge/server-go/internal/persist"
	"github.com/ursishant/airbridge/server-go/internal/state"
)

func TestNewHTTPSConfigEnablesTLS13AndSessionResumption(t *testing.T) {
	cfg := newHTTPSConfig(tls.Certificate{})
	if cfg.MinVersion != tls.VersionTLS12 {
		t.Fatalf("expected MinVersion TLS 1.2 (0x%x), got 0x%x", tls.VersionTLS12, cfg.MinVersion)
	}
	if cfg.MaxVersion != tls.VersionTLS13 {
		t.Fatalf("expected MaxVersion TLS 1.3 (0x%x), got 0x%x", tls.VersionTLS13, cfg.MaxVersion)
	}
	if cfg.SessionTicketsDisabled {
		t.Fatalf("expected TLS session tickets to remain enabled for session resumption")
	}
	if len(cfg.Certificates) != 1 {
		t.Fatalf("expected 1 certificate in TLS config, got %d", len(cfg.Certificates))
	}
}

func TestTunedListenerAcceptsTCPConnection(t *testing.T) {
	rawLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen failed: %v", err)
	}
	ln := &tunedListener{Listener: rawLn}
	defer ln.Close()

	done := make(chan error, 1)
	go func() {
		conn, acceptErr := ln.Accept()
		if acceptErr != nil {
			done <- acceptErr
			return
		}
		_ = conn.Close()
		done <- nil
	}()

	client, err := net.Dial("tcp", rawLn.Addr().String())
	if err != nil {
		t.Fatalf("dial failed: %v", err)
	}
	_ = client.Close()

	if acceptErr := <-done; acceptErr != nil {
		t.Fatalf("tunedListener.Accept failed: %v", acceptErr)
	}
}

func TestResolveStartupConfigPreservesConfigJSONPorts(t *testing.T) {
	st := state.New()
	cfg := config.Config{
		Port:      6060,
		HTTPSPort: 6443,
	}
	emptyEnv := func(string) string { return "" }

	resolved := resolveStartupConfig(cfg, persist.Snapshot{}, false, emptyEnv, st)
	if resolved.Port != 6060 || resolved.HTTPSPort != 6443 {
		t.Fatalf("expected config.json ports 6060/6443 to take effect, got %d/%d", resolved.Port, resolved.HTTPSPort)
	}
	ns := st.NetworkSettings()
	if ns.HTTPPort != 6060 || ns.HTTPSPort != 6443 {
		t.Fatalf("expected state.NetworkSettings seeded to 6060/6443, got %d/%d", ns.HTTPPort, ns.HTTPSPort)
	}
}

func TestResolveStartupConfigRespectsPersistedAndEnvOverrides(t *testing.T) {
	st := state.New()
	cfg := config.Config{
		Port:      5050,
		HTTPSPort: 5443,
	}
	persisted := netinfo.NetworkSettings{
		HTTPPort:     8080,
		HTTPSPort:    8443,
		HTTPSEnabled: true,
	}
	snap := persist.Snapshot{NetworkSettings: &persisted}

	// Persisted NetworkSettings takes precedence over defaults when env vars are unset.
	resolved := resolveStartupConfig(cfg, snap, true, func(string) string { return "" }, st)
	if resolved.Port != 8080 || resolved.HTTPSPort != 8443 {
		t.Fatalf("expected persisted ports 8080/8443, got %d/%d", resolved.Port, resolved.HTTPSPort)
	}

	// Env vars override persisted NetworkSettings.
	cfgEnv := config.Config{Port: 9090, HTTPSPort: 9443}
	envMap := map[string]string{"PORT": "9090", "HTTPS_PORT": "9443", "DISABLE_HTTPS": "1"}
	resolvedEnv := resolveStartupConfig(cfgEnv, snap, true, func(k string) string { return envMap[k] }, st)
	if resolvedEnv.Port != 9090 || resolvedEnv.HTTPSPort != 9443 {
		t.Fatalf("expected env ports 9090/9443, got %d/%d", resolvedEnv.Port, resolvedEnv.HTTPSPort)
	}
}

func TestRunCLIDispatch(t *testing.T) {
	var stdout bytes.Buffer
	opts := installer.Options{
		Platform: "linux",
		HomeDir:  t.TempDir(),
		ExecPath: "/tmp/airbridge",
		Stdout:   &stdout,
		Stderr:   &stdout,
	}

	// Server flags like --hidden are not intercepted by CLI dispatch.
	if handled, err := runCLI([]string{"--hidden"}, opts); handled || err != nil {
		t.Fatalf("expected --hidden to fall through to server startup, got handled=%v err=%v", handled, err)
	}

	// autostart status is handled cleanly.
	if handled, err := runCLI([]string{"autostart", "status"}, opts); !handled || err != nil {
		t.Fatalf("expected autostart status to be handled, got handled=%v err=%v", handled, err)
	}
	if stdout.Len() == 0 {
		t.Fatalf("expected autostart status output")
	}
}
