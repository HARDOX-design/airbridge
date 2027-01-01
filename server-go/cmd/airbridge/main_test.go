package main

import (
	"bytes"
	"crypto/tls"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/config"
	"github.com/ursishant/airbridge/server-go/internal/hub"
	"github.com/ursishant/airbridge/server-go/internal/installer"
	"github.com/ursishant/airbridge/server-go/internal/lifecycle"
	"github.com/ursishant/airbridge/server-go/internal/netinfo"
	"github.com/ursishant/airbridge/server-go/internal/osclip"
	"github.com/ursishant/airbridge/server-go/internal/persist"
	"github.com/ursishant/airbridge/server-go/internal/state"
	"github.com/ursishant/airbridge/server-go/internal/tray"
	"github.com/ursishant/airbridge/server-go/internal/vault"
	"github.com/ursishant/airbridge/server-go/internal/ws"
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
	var stderr bytes.Buffer
	opts := installer.Options{
		Platform: "linux",
		HomeDir:  t.TempDir(),
		ExecPath: "/tmp/airbridge-server",
		Stdout:   &stdout,
		Stderr:   &stderr,
	}

	// Zero args and valid server flags fall through to server startup.
	for _, args := range [][]string{
		{},
		{"--hidden"},
		{"--no-tray"},
		{"--hidden", "--no-tray"},
	} {
		if handled, err := runCLI(args, opts); handled || err != nil {
			t.Fatalf("expected %v to fall through to server startup, got handled=%v err=%v", args, handled, err)
		}
	}

	// --help and -h print usage to stdout and exit cleanly.
	for _, flag := range []string{"--help", "-h"} {
		stdout.Reset()
		stderr.Reset()
		if handled, err := runCLI([]string{flag}, opts); !handled || err != nil {
			t.Fatalf("expected %s to be handled cleanly, got handled=%v err=%v", flag, handled, err)
		}
		if !strings.Contains(stdout.String(), "Usage: airbridge-server") || !strings.Contains(stdout.String(), "--hidden") || !strings.Contains(stdout.String(), "--no-tray") {
			t.Fatalf("expected usage output for %s, got %q", flag, stdout.String())
		}
		if stderr.Len() != 0 {
			t.Fatalf("expected empty stderr for %s, got %q", flag, stderr.String())
		}
	}

	// --version and -v print version to stdout and exit cleanly.
	for _, flag := range []string{"--version", "-v"} {
		stdout.Reset()
		stderr.Reset()
		if handled, err := runCLI([]string{flag}, opts); !handled || err != nil {
			t.Fatalf("expected %s to be handled cleanly, got handled=%v err=%v", flag, handled, err)
		}
		if !strings.Contains(stdout.String(), "airbridge-server "+config.Version) {
			t.Fatalf("expected version output for %s, got %q", flag, stdout.String())
		}
		if stderr.Len() != 0 {
			t.Fatalf("expected empty stderr for %s, got %q", flag, stderr.String())
		}
	}

	// Unknown CLI subcommands and flags fail fast with an error and write nothing to stdout.
	for _, args := range [][]string{
		{"discover"},
		{"completions", "bash"},
		{"completions", "zsh"},
		{"send", "./file.txt"},
		{"--unknown"},
		{"discover", "--help"},
		{"--hidden", "discover"},
		{"--no-tray", "--bogus"},
	} {
		stdout.Reset()
		stderr.Reset()
		handled, err := runCLI(args, opts)
		if !handled || err == nil {
			t.Fatalf("expected %v to be rejected with handled=true and error, got handled=%v err=%v", args, handled, err)
		}
		if stdout.Len() != 0 {
			t.Fatalf("expected empty stdout for invalid args %v, got %q", args, stdout.String())
		}
		if !strings.Contains(err.Error(), "unknown argument") || !strings.Contains(err.Error(), "npm link") {
			t.Fatalf("expected actionable CLI guidance for %v, got %q", args, err.Error())
		}
	}

	// autostart status is handled cleanly.
	stdout.Reset()
	stderr.Reset()
	if handled, err := runCLI([]string{"autostart", "status"}, opts); !handled || err != nil {
		t.Fatalf("expected autostart status to be handled, got handled=%v err=%v", handled, err)
	}
	if stdout.Len() == 0 {
		t.Fatalf("expected autostart status output")
	}

	// mac-launch --help is dispatched to maclaunch.Run.
	stdout.Reset()
	if handled, err := runCLI([]string{"mac-launch", "--help"}, opts); !handled || err != nil {
		t.Fatalf("expected mac-launch --help to be handled, got handled=%v err=%v", handled, err)
	}
	if !strings.Contains(stdout.String(), "airbridge mac-launch") {
		t.Fatalf("expected mac-launch help output, got %q", stdout.String())
	}
}

func TestResolveTrayURLsDynamicNetworkAndPorts(t *testing.T) {
	p5443 := 5443
	lan, https, port := resolveTrayURLs(
		netinfo.Info{PrimaryIP: "192.168.1.42"},
		"10.0.0.1",
		netinfo.RuntimePorts{HTTPPort: 5055, HTTPSPort: &p5443, HTTPSEnabled: true},
		5050,
	)
	if lan != "http://192.168.1.42:5055" || https != "https://192.168.1.42:5443" || port != 5055 {
		t.Fatalf("unexpected live URLs: lan=%q https=%q port=%d", lan, https, port)
	}

	// Network switch and HTTPS disabled
	lan2, https2, port2 := resolveTrayURLs(
		netinfo.Info{PrimaryIP: "10.10.20.99"},
		"192.168.1.42",
		netinfo.RuntimePorts{HTTPPort: 6060, HTTPSEnabled: false},
		5050,
	)
	if lan2 != "http://10.10.20.99:6060" || https2 != "" || port2 != 6060 {
		t.Fatalf("unexpected switched URLs: lan=%q https=%q port=%d", lan2, https2, port2)
	}

	// Fallback when live PrimaryIP and runtime HTTPPort are empty/zero
	lan3, https3, port3 := resolveTrayURLs(
		netinfo.Info{},
		"192.168.0.5",
		netinfo.RuntimePorts{},
		5050,
	)
	if lan3 != "http://192.168.0.5:5050" || https3 != "" || port3 != 5050 {
		t.Fatalf("unexpected fallback URLs: lan=%q https=%q port=%d", lan3, https3, port3)
	}
}

func TestHandleTrayActionFeedbackAndRestartGuard(t *testing.T) {
	var (
		mu             sync.Mutex
		feedback       string
		clearCount     int
		refreshCount   int
		copiedText     string
		rebindCalls    int
		restartingFlag atomic.Bool
	)
	curLAN := "http://192.168.1.10:5050"
	curPort := 5050

	baseDeps := func() trayActionDeps {
		return trayActionDeps{
			resolveURLs: func() (string, string, int) {
				return curLAN, "", curPort
			},
			openBrowser: func(string) error { return nil },
			writeClipboard: func(text string) error {
				copiedText = text
				return nil
			},
			officeStatus:     func() (bool, string) { return true, "4821" },
			toggleHostClip:   func() {},
			toggleExcludePwd: func() {},
			toggleRoomClip:   func() {},
			toggleAutostart:  func() error { return nil },
			isRebinding:      func() bool { return false },
			isStopping:       func() bool { return false },
			rebind:           func() lifecycle.RebindResult { rebindCalls++; return lifecycle.RebindResult{OK: true} },
			stop:             func() error { return nil },
			restarting:       &restartingFlag,
			setFeedback: func(msg string) {
				mu.Lock()
				feedback = msg
				mu.Unlock()
			},
			clearFeedback: func() {
				mu.Lock()
				feedback = ""
				clearCount++
				mu.Unlock()
			},
			refresh: func() {
				mu.Lock()
				refreshCount++
				mu.Unlock()
			},
		}
	}

	getFeedback := func() string {
		mu.Lock()
		defer mu.Unlock()
		return feedback
	}

	// open_dashboard failure -> feedback, then success -> clears feedback
	d := baseDeps()
	d.openBrowser = func(string) error { return errors.New("browser missing") }
	handleTrayAction("open_dashboard", d)
	if got := getFeedback(); got != "Failed to open AirBridge" {
		t.Fatalf("expected open_dashboard feedback, got %q", got)
	}
	handleTrayAction("open_dashboard", baseDeps())
	if got := getFeedback(); got != "" {
		t.Fatalf("expected feedback cleared on open_dashboard success, got %q", got)
	}

	// copy_lan_url failure -> feedback; success copies live URL
	d = baseDeps()
	d.writeClipboard = func(string) error { return errors.New("clip err") }
	handleTrayAction("copy_lan_url", d)
	if got := getFeedback(); got != "Failed to copy LAN URL" {
		t.Fatalf("expected copy_lan_url feedback, got %q", got)
	}
	curLAN = "http://10.0.0.88:5090"
	curPort = 5090
	handleTrayAction("copy_lan_url", baseDeps())
	if copiedText != "http://10.0.0.88:5090" {
		t.Fatalf("expected dynamic LAN URL copied, got %q", copiedText)
	}
	if got := getFeedback(); got != "" {
		t.Fatalf("expected feedback cleared on copy_lan_url success, got %q", got)
	}

	// copy_room_pin unavailable and clipboard failure
	d = baseDeps()
	d.officeStatus = func() (bool, string) { return false, "" }
	handleTrayAction("copy_room_pin", d)
	if got := getFeedback(); got != "Room PIN unavailable" {
		t.Fatalf("expected Room PIN unavailable feedback, got %q", got)
	}
	d = baseDeps()
	d.writeClipboard = func(string) error { return errors.New("clip err") }
	handleTrayAction("copy_room_pin", d)
	if got := getFeedback(); got != "Failed to copy Room PIN" {
		t.Fatalf("expected copy_room_pin feedback, got %q", got)
	}

	// toggle_autostart failure
	d = baseDeps()
	d.toggleAutostart = func() error { return errors.New("perm denied") }
	handleTrayAction("toggle_autostart", d)
	if got := getFeedback(); got != "Failed to update Launch at Startup" {
		t.Fatalf("expected toggle_autostart feedback, got %q", got)
	}

	// restart_server failure
	d = baseDeps()
	d.rebind = func() lifecycle.RebindResult {
		rebindCalls++
		return lifecycle.RebindResult{OK: false, Error: "port in use"}
	}
	handleTrayAction("restart_server", d)
	if got := getFeedback(); got != "Failed to restart server" {
		t.Fatalf("expected restart_server feedback, got %q", got)
	}
	if restartingFlag.Load() {
		t.Fatal("expected restartingFlag cleared after failed restart")
	}

	// restart_server guarded when lc.IsRebinding() is true
	prevCalls := rebindCalls
	d = baseDeps()
	d.isRebinding = func() bool { return true }
	handleTrayAction("restart_server", d)
	if rebindCalls != prevCalls {
		t.Fatalf("expected restart_server to skip when already rebinding")
	}

	// quit_airbridge failure
	stopErrDone := make(chan struct{})
	d = baseDeps()
	d.stop = func() error {
		defer close(stopErrDone)
		return errors.New("stop failed")
	}
	handleTrayAction("quit_airbridge", d)
	select {
	case <-stopErrDone:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for quit_airbridge stop call")
	}
	// Allow goroutine to set feedback after stop returns
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		if getFeedback() == "Failed to quit AirBridge" {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	if got := getFeedback(); got != "Failed to quit AirBridge" {
		t.Fatalf("expected quit_airbridge feedback, got %q", got)
	}
	if clearCount == 0 || refreshCount == 0 {
		t.Fatalf("expected clearFeedback and refresh to be invoked")
	}
}

func dialMainTestWS(t *testing.T, serverURL, path string) (net.Conn, *bytes.Buffer) {
	t.Helper()
	addr := strings.TrimPrefix(serverURL, "http://")
	conn, err := net.DialTimeout("tcp", addr, 2*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	req := "GET " + path + " HTTP/1.1\r\n" +
		"Host: " + addr + "\r\n" +
		"Upgrade: websocket\r\n" +
		"Connection: Upgrade\r\n" +
		"Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
		"Sec-WebSocket-Version: 13\r\n\r\n"
	if _, err := conn.Write([]byte(req)); err != nil {
		t.Fatal(err)
	}
	buf := make([]byte, 4096)
	var acc bytes.Buffer
	_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	for !bytes.Contains(acc.Bytes(), []byte("\r\n\r\n")) {
		n, err := conn.Read(buf)
		if err != nil {
			t.Fatal(err)
		}
		acc.Write(buf[:n])
	}
	headerEnd := bytes.Index(acc.Bytes(), []byte("\r\n\r\n"))
	if !strings.Contains(string(acc.Bytes()[:headerEnd]), "101 Switching Protocols") {
		t.Fatalf("expected 101 Switching Protocols, got %q", string(acc.Bytes()[:headerEnd]))
	}
	rem := bytes.NewBuffer(append([]byte(nil), acc.Bytes()[headerEnd+4:]...))
	return conn, rem
}

func readMainTestWSJSON(t *testing.T, conn net.Conn, rem *bytes.Buffer) map[string]any {
	t.Helper()
	readN := func(n int) []byte {
		out := make([]byte, n)
		got := 0
		if rem.Len() > 0 {
			k, _ := rem.Read(out)
			got += k
		}
		for got < n {
			_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
			k, err := conn.Read(out[got:])
			if err != nil {
				t.Fatal(err)
			}
			got += k
		}
		return out
	}
	for {
		hdr := readN(2)
		opcode := hdr[0] & 0x0F
		length := int(hdr[1] & 0x7F)
		switch length {
		case 126:
			ext := readN(2)
			length = int(ext[0])<<8 | int(ext[1])
		case 127:
			ext := readN(8)
			length = int(ext[4])<<24 | int(ext[5])<<16 | int(ext[6])<<8 | int(ext[7])
		}
		payload := readN(length)
		if opcode != 1 {
			continue
		}
		var msg map[string]any
		if err := json.Unmarshal(payload, &msg); err != nil {
			t.Fatalf("invalid ws json: %v", err)
		}
		return msg
	}
}

func waitMainTestWSType(t *testing.T, conn net.Conn, rem *bytes.Buffer, wantType string) map[string]any {
	t.Helper()
	for i := 0; i < 12; i++ {
		msg := readMainTestWSJSON(t, conn, rem)
		if msg["type"] == wantType {
			return msg
		}
	}
	t.Fatalf("did not receive ws message type %q", wantType)
	return nil
}

func TestToggleHostClipboardBroadcastsHostOnlyAndPeerEventsRefreshTray(t *testing.T) {
	st := state.New()
	hb := hub.New(st, nil)

	var clientChangeRefreshes atomic.Int32
	hb.SetClipboardHooks(
		func() { clientChangeRefreshes.Add(1) },
		nil,
		nil,
		nil,
	)

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		isHost := r.URL.Query().Get("host") == "1"
		id := r.URL.Query().Get("id")
		conn, err := ws.Upgrade(w, r, ws.DefaultMaxSize)
		if err != nil {
			return
		}
		hb.ServeConn(conn, state.DeviceInfo{ID: id, Name: id, OS: "macOS"}, isHost, map[string]any{
			"isHost": isHost,
		})
	}))
	t.Cleanup(ts.Close)

	hostConn, hostRem := dialMainTestWS(t, ts.URL, "/ws?host=1&id=host_1")
	_ = waitMainTestWSType(t, hostConn, hostRem, "init")

	peerConn, peerRem := dialMainTestWS(t, ts.URL, "/ws?host=0&id=peer_1")
	_ = waitMainTestWSType(t, peerConn, peerRem, "init")

	// Both connect events should have triggered onClientsChanged (tray refresh callback).
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && clientChangeRefreshes.Load() < 2 {
		time.Sleep(10 * time.Millisecond)
	}
	if got := clientChangeRefreshes.Load(); got < 2 {
		t.Fatalf("expected at least 2 client-change callbacks on connect, got %d", got)
	}

	var dirtyCount, reseedCount, notifyCount int
	// 1. Tray toggles host clipboard paused -> true
	next := toggleHostClipboardPaused(
		st,
		hb,
		func() { dirtyCount++ },
		func() { reseedCount++ },
		func() { notifyCount++ },
	)
	if !next.Paused || !next.ExcludePasswords {
		t.Fatalf("unexpected policy after pause toggle: %+v", next)
	}
	msg1 := waitMainTestWSType(t, hostConn, hostRem, "host_clipboard_policy_updated")
	p1, _ := msg1["hostClipboardSync"].(map[string]any)
	if p1["paused"] != true || p1["excludePasswords"] != true {
		t.Fatalf("unexpected host WS pause payload: %#v", msg1)
	}

	// 2. Tray toggles excludePasswords -> false
	next2 := toggleHostClipboardExcludePasswords(
		st,
		hb,
		func() { dirtyCount++ },
		func() { notifyCount++ },
	)
	if !next2.Paused || next2.ExcludePasswords {
		t.Fatalf("unexpected policy after excludePasswords toggle: %+v", next2)
	}
	msg2 := waitMainTestWSType(t, hostConn, hostRem, "host_clipboard_policy_updated")
	p2, _ := msg2["hostClipboardSync"].(map[string]any)
	if p2["paused"] != true || p2["excludePasswords"] != false {
		t.Fatalf("unexpected host WS excludePasswords payload: %#v", msg2)
	}

	// 3. Tray toggles paused -> false (resume triggers reseed)
	next3 := toggleHostClipboardPaused(
		st,
		hb,
		func() { dirtyCount++ },
		func() { reseedCount++ },
		func() { notifyCount++ },
	)
	if next3.Paused || reseedCount != 1 || dirtyCount != 3 || notifyCount != 3 {
		t.Fatalf("unexpected resume state: next=%+v reseed=%d dirty=%d notify=%d", next3, reseedCount, dirtyCount, notifyCount)
	}
	msg3 := waitMainTestWSType(t, hostConn, hostRem, "host_clipboard_policy_updated")
	p3, _ := msg3["hostClipboardSync"].(map[string]any)
	if p3["paused"] != false || p3["excludePasswords"] != false {
		t.Fatalf("unexpected host WS resume payload: %#v", msg3)
	}

	// Verify peer never received any host_clipboard_policy_updated event before a sentinel broadcast.
	hb.Broadcast(map[string]any{"type": "sentinel_check"})
	sawSentinel := false
	for i := 0; i < 12; i++ {
		pmsg := readMainTestWSJSON(t, peerConn, peerRem)
		if pmsg["type"] == "host_clipboard_policy_updated" {
			t.Fatalf("non-host peer unexpectedly received host_clipboard_policy_updated: %#v", pmsg)
		}
		if pmsg["type"] == "sentinel_check" {
			sawSentinel = true
			break
		}
	}
	if !sawSentinel {
		t.Fatal("expected peer to receive sentinel_check")
	}

	// 4. Disconnecting peer triggers onClientsChanged (tray refresh callback) again.
	beforeDisconnect := clientChangeRefreshes.Load()
	_ = peerConn.Close()
	deadline = time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && clientChangeRefreshes.Load() <= beforeDisconnect {
		time.Sleep(10 * time.Millisecond)
	}
	if got := clientChangeRefreshes.Load(); got <= beforeDisconnect {
		t.Fatalf("expected client-change callback on peer disconnect (before=%d, after=%d)", beforeDisconnect, got)
	}
}

func TestBuildTrayPeersCapsAtMaxVisiblePeers(t *testing.T) {
	if got := buildTrayPeers(nil); got != nil {
		t.Fatalf("expected nil for empty devices, got %+v", got)
	}
	devs := []state.DeviceInfo{
		{ID: "d1", Name: "Phone 1", OS: "Android"},
		{ID: "d2", Name: "Laptop 2", OS: "macOS"},
		{ID: "d3", Name: "Phone 3", OS: "iOS"},
		{ID: "d4", Name: "Tablet 4", OS: "Android"},
		{ID: "d5", Name: "Desktop 5", OS: "Linux"},
	}
	got := buildTrayPeers(devs)
	if len(got) != tray.MaxVisiblePeers {
		t.Fatalf("expected %d peers, got %d", tray.MaxVisiblePeers, len(got))
	}
	if got[0].ID != "d1" || got[1].ID != "d2" || got[2].ID != "d3" {
		t.Fatalf("unexpected peer order: %+v", got)
	}
}

func TestHandleTrayActionRingPeerAndSendClipboard(t *testing.T) {
	var (
		feedback     string
		refreshCount int
		sentTargetID string
		sentPayload  map[string]any
		sharedClip   string
	)
	longDeviceID := strings.Repeat("longdev_", 10) + "end"
	liveDevices := []state.DeviceInfo{
		{ID: "phone_1", Name: "Pixel 9", OS: "Android"},
		{ID: longDeviceID, Name: "iPhone Pro", OS: "iOS"},
	}
	allowClip := true
	peerCount := len(liveDevices)
	clipText := "hello from desktop"
	var clipErr error
	sendResult := true

	makeDeps := func() trayActionDeps {
		return trayActionDeps{
			resolveURLs:        func() (string, string, int) { return "http://192.168.1.10:5050", "", 5050 },
			openBrowser:        func(string) error { return nil },
			writeClipboard:     func(string) error { return nil },
			officeStatus:       func() (bool, string) { return false, "" },
			devices:            func() []state.DeviceInfo { return liveDevices },
			connectedCount:     func() int { return peerCount },
			hostName:           "Work-MacBook",
			roomAllowClipboard: func() bool { return allowClip },
			readHostClipboard:  func() (string, error) { return clipText, clipErr },
			shareClipboardText: func(text string) { sharedClip = text },
			sendToDevice: func(targetID string, msg any) bool {
				sentTargetID = targetID
				if m, ok := msg.(map[string]any); ok {
					sentPayload = m
				}
				return sendResult
			},
			setFeedback:   func(msg string) { feedback = msg },
			clearFeedback: func() { feedback = "" },
			refresh:       func() { refreshCount++ },
		}
	}

	// 1. Ring Android peer sends targeted ring_device message and sets confirmation feedback.
	handleTrayAction(tray.PeerRingActionID("phone_1"), makeDeps())
	if sentTargetID != "phone_1" {
		t.Fatalf("expected targetID phone_1, got %q", sentTargetID)
	}
	if sentPayload["type"] != "ring_device" || sentPayload["target"] != "android" || sentPayload["targetDeviceId"] != "phone_1" {
		t.Fatalf("unexpected ring payload: %+v", sentPayload)
	}
	if feedback != "Ringing Pixel 9..." {
		t.Fatalf("unexpected ring feedback: %q", feedback)
	}

	// 2. Ring peer with >63-byte device ID resolves via hashed PeerRingActionID.
	sentTargetID = ""
	sentPayload = nil
	handleTrayAction(tray.PeerRingActionID(longDeviceID), makeDeps())
	if sentTargetID != longDeviceID {
		t.Fatalf("expected hashed action ID to resolve to %q, got %q", longDeviceID, sentTargetID)
	}
	if sentPayload["target"] != "ios" || feedback != "Ringing iPhone Pro..." {
		t.Fatalf("unexpected iOS ring result: payload=%+v feedback=%q", sentPayload, feedback)
	}

	// 3. Ring unknown / offline peer shows offline feedback and triggers refresh.
	prevRefresh := refreshCount
	handleTrayAction(tray.PeerRingActionID("missing_peer"), makeDeps())
	if feedback != "Peer is offline" || refreshCount <= prevRefresh {
		t.Fatalf("expected offline feedback + refresh, got feedback=%q refreshDelta=%d", feedback, refreshCount-prevRefresh)
	}

	// 4. SendToDevice returning false shows peer-specific offline feedback.
	sendResult = false
	handleTrayAction(tray.PeerRingActionID("phone_1"), makeDeps())
	if feedback != "Pixel 9 is offline" {
		t.Fatalf("expected Pixel 9 offline feedback, got %q", feedback)
	}
	sendResult = true

	// 5. Send Clipboard to Peers succeeds when enabled and non-empty.
	handleTrayAction(tray.ActionSendClipboardToPeers, makeDeps())
	if sharedClip != "hello from desktop" || feedback != "Sent clipboard to peers" {
		t.Fatalf("expected clipboard shared + confirmation, got shared=%q feedback=%q", sharedClip, feedback)
	}

	// 6. Send Clipboard to Peers errors cleanly when empty.
	sharedClip = ""
	clipText = "   \n\t  "
	handleTrayAction(tray.ActionSendClipboardToPeers, makeDeps())
	if sharedClip != "" || feedback != "Host clipboard is empty" {
		t.Fatalf("expected empty clipboard feedback, got shared=%q feedback=%q", sharedClip, feedback)
	}

	// 7. Send Clipboard to Peers respects password-exclusion error.
	clipText = ""
	clipErr = osclip.ErrClipboardExcluded
	handleTrayAction(tray.ActionSendClipboardToPeers, makeDeps())
	if sharedClip != "" || feedback != "Clipboard excluded (password protection)" {
		t.Fatalf("expected password-excluded feedback, got shared=%q feedback=%q", sharedClip, feedback)
	}

	// 8. Send Clipboard to Peers respects AllowClipboard=false.
	clipErr = nil
	clipText = "secret"
	allowClip = false
	handleTrayAction(tray.ActionSendClipboardToPeers, makeDeps())
	if sharedClip != "" || feedback != "Room clipboard sync is disabled" {
		t.Fatalf("expected room clipboard disabled feedback, got shared=%q feedback=%q", sharedClip, feedback)
	}

	// 9. Send Clipboard to Peers errors cleanly when no peers are connected.
	allowClip = true
	peerCount = 0
	handleTrayAction(tray.ActionSendClipboardToPeers, makeDeps())
	if sharedClip != "" || feedback != "No connected peers" {
		t.Fatalf("expected no connected peers feedback, got shared=%q feedback=%q", sharedClip, feedback)
	}
}

func TestTrayExcludesHostClientsFromPeerListAndClipboardSend(t *testing.T) {
	st := state.New()
	hb := hub.New(st, nil)

	connectClient := func(id, name, osName string, isHost bool) (net.Conn, *bytes.Buffer) {
		t.Helper()
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			conn, err := ws.Upgrade(w, r, ws.DefaultMaxSize)
			if err != nil {
				return
			}
			hb.ServeConn(conn, state.DeviceInfo{ID: id, Name: name, OS: osName}, isHost, map[string]any{})
		}))
		t.Cleanup(srv.Close)
		conn, rem := dialMainTestWS(t, srv.URL, "/ws")
		_ = waitMainTestWSType(t, conn, rem, "init")
		return conn, rem
	}

	// 1. Only a host browser tab connected -> Connected Peers (0), Send Clipboard disabled & rejected.
	connectClient("host_tab_1", "Host Dashboard", "macOS", true)

	devs := hb.RemoteDevices()
	if len(devs) != 0 || hb.RemoteConnectedCount() != 0 {
		t.Fatalf("expected 0 remote peers with only host tab, got devs=%+v count=%d", devs, hb.RemoteConnectedCount())
	}
	hostOnlyMenu := tray.BuildMenu(tray.Snapshot{
		LANURL:         "http://192.168.1.10:5050",
		ConnectedPeers: len(devs),
		Peers:          buildTrayPeers(devs),
		AllowClipboard: true,
	})
	for _, it := range hostOnlyMenu.Items {
		if it.ID == "peers_info" && it.Label != "Connected Peers (0)" {
			t.Fatalf("expected Connected Peers (0) with only host tab, got %q", it.Label)
		}
		if it.ID == tray.ActionSendClipboardToPeers && it.Enabled {
			t.Fatalf("expected Send Clipboard to Peers disabled with only host tab")
		}
	}

	var feedback string
	var shared string
	handleTrayAction(tray.ActionSendClipboardToPeers, trayActionDeps{
		resolveURLs:        func() (string, string, int) { return "http://192.168.1.10:5050", "", 5050 },
		devices:            hb.RemoteDevices,
		connectedCount:     hb.RemoteConnectedCount,
		roomAllowClipboard: func() bool { return true },
		readHostClipboard:  func() (string, error) { return "hello", nil },
		shareClipboardText: func(text string) { shared = text },
		setFeedback:        func(msg string) { feedback = msg },
	})
	if shared != "" || feedback != "No connected peers" {
		t.Fatalf("expected Send Clipboard to Peers rejected with only host tab, got shared=%q feedback=%q", shared, feedback)
	}

	// 2. Three remote peers + one host tab -> all 3 remote peers visible, no overflow row.
	connectClient("peer_1", "Pixel 9", "Android", false)
	connectClient("peer_2", "iPhone 16", "iOS", false)
	connectClient("peer_3", "Linux Workstation", "Linux", false)

	remoteDevs := hb.RemoteDevices()
	if len(remoteDevs) != 3 || hb.RemoteConnectedCount() != 3 {
		t.Fatalf("expected 3 remote peers alongside host tab, got len=%d count=%d", len(remoteDevs), hb.RemoteConnectedCount())
	}
	threeMenu := tray.BuildMenu(tray.Snapshot{
		LANURL:         "http://192.168.1.10:5050",
		ConnectedPeers: len(remoteDevs),
		Peers:          buildTrayPeers(remoteDevs),
		AllowClipboard: true,
	})
	peersIdx := -1
	for i, it := range threeMenu.Items {
		if it.ID == "peers_info" {
			peersIdx = i
			break
		}
	}
	if peersIdx < 0 || threeMenu.Items[peersIdx].Label != "Connected Peers (3)" {
		t.Fatalf("expected Connected Peers (3) header, got idx=%d items=%+v", peersIdx, threeMenu.Items)
	}
	for i := 1; i <= 3; i++ {
		if strings.Contains(threeMenu.Items[peersIdx+i].Label, "Host Dashboard") {
			t.Fatalf("host tab must not appear in tray peer rows: %+v", threeMenu.Items[peersIdx+i])
		}
	}
	if threeMenu.Items[peersIdx+4].Type != "separator" {
		t.Fatalf("expected no overflow row for 3 remote peers + 1 host tab, got %+v", threeMenu.Items[peersIdx+4])
	}
}

func TestHandleTrayDropStagesFilesSharesClipboardAndRejectsUnsafePayloads(t *testing.T) {
	vaultDir := t.TempDir()
	srcDir := t.TempDir()
	store, err := vault.Open(vaultDir)
	if err != nil {
		t.Fatalf("vault.Open: %v", err)
	}
	defer func() { _ = store.Close() }()

	filePath := filepath.Join(srcDir, "slides.pdf")
	if err := os.WriteFile(filePath, []byte("pdf-bytes"), 0o644); err != nil {
		t.Fatalf("write file: %v", err)
	}
	hiddenPath := filepath.Join(srcDir, ".env")
	if err := os.WriteFile(hiddenPath, []byte("SECRET=1"), 0o644); err != nil {
		t.Fatalf("write hidden: %v", err)
	}
	symlinkPath := filepath.Join(srcDir, "alias.pdf")
	if err := os.Symlink(filePath, symlinkPath); err != nil {
		t.Fatalf("create symlink: %v", err)
	}

	var feedback string
	var broadcasted []vault.StagedFile
	var sharedClips []string
	deps := trayDropDeps{
		stagePaths: func(paths []string) (vault.StageResult, error) {
			return store.StageLocalPaths(paths, "auto_suffix")
		},
		broadcastFilesUploaded: func(files []vault.StagedFile) {
			broadcasted = append(broadcasted, files...)
		},
		roomAllowClipboard: func() bool { return true },
		shareClipboardText: func(text string) {
			sharedClips = append(sharedClips, text)
		},
		setFeedback: func(msg string) { feedback = msg },
	}

	// 1. Valid file drop stages into vault and broadcasts files_uploaded.
	handleTrayDrop(tray.DropEvent{Paths: []string{filePath}}, deps)
	if len(broadcasted) != 1 || broadcasted[0].Name != "slides.pdf" {
		t.Fatalf("expected slides.pdf broadcast, got %+v", broadcasted)
	}
	if feedback != "Shared slides.pdf" {
		t.Fatalf("unexpected file drop feedback: %q", feedback)
	}

	// 2. Web URL drop shares to room clipboard.
	handleTrayDrop(tray.DropEvent{URLs: []string{"https://airbridge.local/demo"}}, deps)
	if len(sharedClips) != 1 || sharedClips[0] != "https://airbridge.local/demo" {
		t.Fatalf("expected URL shared to clipboard, got %+v", sharedClips)
	}
	if feedback != "Shared link to clipboard" {
		t.Fatalf("unexpected URL drop feedback: %q", feedback)
	}

	// 3. Plain text drop shares to room clipboard.
	handleTrayDrop(tray.DropEvent{Text: "hello from macos"}, deps)
	if len(sharedClips) != 2 || sharedClips[1] != "hello from macos" {
		t.Fatalf("expected text shared to clipboard, got %+v", sharedClips)
	}
	if feedback != "Shared text to clipboard" {
		t.Fatalf("unexpected text drop feedback: %q", feedback)
	}

	// 4. Symlink drop fails safely with transient feedback.
	handleTrayDrop(tray.DropEvent{Paths: []string{symlinkPath}}, deps)
	if feedback != "Symlinks cannot be shared" {
		t.Fatalf("expected symlink rejection feedback, got %q", feedback)
	}

	// 5. Hidden file drop fails safely with transient feedback.
	handleTrayDrop(tray.DropEvent{Paths: []string{hiddenPath}}, deps)
	if feedback != "Hidden files cannot be shared" {
		t.Fatalf("expected hidden file rejection feedback, got %q", feedback)
	}

	// 6. Oversized drop flag and oversized text fail safely with transient feedback.
	handleTrayDrop(tray.DropEvent{Oversized: true}, deps)
	if feedback != "Dropped payload is too large" {
		t.Fatalf("expected oversized flag feedback, got %q", feedback)
	}
	handleTrayDrop(tray.DropEvent{Text: strings.Repeat("x", state.MaxClipboardBytes+1)}, deps)
	if feedback != "Dropped text is too large" {
		t.Fatalf("expected oversized text feedback, got %q", feedback)
	}
	if len(sharedClips) != 2 {
		t.Fatalf("oversized text must not be shared to clipboard, got %d clips", len(sharedClips))
	}
}
