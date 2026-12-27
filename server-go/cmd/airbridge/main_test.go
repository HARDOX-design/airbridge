package main

import (
	"crypto/tls"
	"net"
	"testing"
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
