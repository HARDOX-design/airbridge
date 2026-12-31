package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/autostart"
	"github.com/ursishant/airbridge/server-go/internal/clipimg"
	"github.com/ursishant/airbridge/server-go/internal/config"
	"github.com/ursishant/airbridge/server-go/internal/hub"
	"github.com/ursishant/airbridge/server-go/internal/lifecycle"
	"github.com/ursishant/airbridge/server-go/internal/netinfo"
	"github.com/ursishant/airbridge/server-go/internal/osclip"
	"github.com/ursishant/airbridge/server-go/internal/persist"
	"github.com/ursishant/airbridge/server-go/internal/ratelimit"
	"github.com/ursishant/airbridge/server-go/internal/security"
	"github.com/ursishant/airbridge/server-go/internal/state"
	"github.com/ursishant/airbridge/server-go/internal/updater"
	"github.com/ursishant/airbridge/server-go/internal/vault"
)

type desktopTestEnv struct {
	srv       *httptest.Server
	api       *Server
	sec       *security.Manager
	st        *state.Store
	hb        *hub.Hub
	rl        *ratelimit.Limiter
	dataDir   string
	uploads   string
	hostToken string
}

func newDesktopTestEnv(t *testing.T, extraOpts ...func(*Options)) *desktopTestEnv {
	t.Helper()
	base := t.TempDir()
	uploads := filepath.Join(base, "uploads")
	dataDir := filepath.Join(base, "data")
	store, err := vault.Open(uploads)
	if err != nil {
		t.Fatal(err)
	}
	cfg := config.Config{
		Host:       "127.0.0.1",
		Port:       5050,
		HTTPSPort:  5443,
		UploadsDir: uploads,
		DataDir:    dataDir,
		Version:    "2.0.0-test",
	}
	st := state.New()
	sec := security.New()
	hb := hub.New(st, nil)
	rl := ratelimit.New(0)
	info := netinfo.Info{
		PrimaryIP: "192.168.1.10",
		AllIPs:    []string{"192.168.1.10", "172.17.0.1"},
		Interfaces: []netinfo.InterfaceEntry{
			{Interface: "en0", Address: "192.168.1.10", IsWifi: true, IsPrimary: true},
			{Interface: "docker0", Address: "172.17.0.1", IsVirtual: true},
		},
		Hostname:      "test-host",
		LocalHostname: "test-host.local",
		OSDisplay:     "Linux",
		IsLinux:       true,
	}
	opts := Options{
		State:          st,
		Hub:            hb,
		Security:       sec,
		RateLimiter:    rl,
		HTTPSPort:      5443,
		TLSFingerprint: "AA:BB:CC",
		TLSValidTo:     "2028-01-01T00:00:00Z",
		TLSStatus:      "ready",
	}
	for _, fn := range extraOpts {
		fn(&opts)
	}
	api := New(cfg, store, info, opts)
	ts := httptest.NewServer(api.Handler())
	t.Cleanup(func() {
		ts.Close()
		cur, rel := api.acquireStore()
		rel()
		if cur != nil {
			_ = cur.Close()
		}
	})
	return &desktopTestEnv{
		srv:       ts,
		api:       api,
		sec:       sec,
		st:        st,
		hb:        hb,
		rl:        rl,
		dataDir:   dataDir,
		uploads:   uploads,
		hostToken: sec.HostSecret(),
	}
}

func doDesktopHostJSON(t *testing.T, method, url, hostToken string, body any, extraHeaders map[string]string) (*http.Response, map[string]any) {
	t.Helper()
	var reader io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		reader = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, url, reader)
	if err != nil {
		t.Fatal(err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if hostToken != "" {
		req.Header.Set("x-airbridge-host-token", hostToken)
	}
	for k, v := range extraHeaders {
		req.Header.Set(k, v)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	var parsed map[string]any
	_ = json.NewDecoder(res.Body).Decode(&parsed)
	_ = res.Body.Close()
	return res, parsed
}

func TestRoomSettingsUpdatePersistBroadcastAndEnforce(t *testing.T) {
	env := newDesktopTestEnv(t)

	// Without host token -> 403.
	res, _ := doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/office/room-settings", "", map[string]any{"roomName": "Denied"}, nil)
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 without host token, got %d", res.StatusCode)
	}

	// Simulated peer even with host token -> 403.
	res, _ = doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/office/room-settings", env.hostToken, map[string]any{"roomName": "Denied"}, map[string]string{
		"X-Airbridge-Simulated-Peer": "1",
	})
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for simulated peer, got %d", res.StatusCode)
	}

	// Validation errors -> 400.
	res, _ = doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/office/room-settings", env.hostToken, map[string]any{"maxParticipants": 101}, nil)
	if res.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for maxParticipants=101, got %d", res.StatusCode)
	}
	res, _ = doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/office/room-settings", env.hostToken, map[string]any{"collisionPolicy": "clobber"}, nil)
	if res.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid collisionPolicy, got %d", res.StatusCode)
	}

	// Connect a host WS listener to verify room_settings_updated broadcast.
	hostWS := dialTestWS(t, env.srv.URL, "?name=Host")
	_ = hostWS.readJSON(t) // init

	res, body := doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/office/room-settings", env.hostToken, map[string]any{
		"roomName":             "Design Studio",
		"maxParticipants":      1,
		"allowUploads":         true,
		"allowChat":            false,
		"allowClipboard":       true,
		"collisionPolicy":      "skip",
		"requireReceiveReview": true,
	}, nil)
	if res.StatusCode != http.StatusOK || body["success"] != true {
		t.Fatalf("expected 200 success, got %d: %v", res.StatusCode, body)
	}

	// Verify broadcast received on WS.
	var gotEvent map[string]any
	for i := 0; i < 6; i++ {
		msg := hostWS.readJSON(t)
		if msg["type"] == "room_settings_updated" {
			gotEvent = msg
			break
		}
	}
	if gotEvent == nil {
		t.Fatal("expected room_settings_updated WS broadcast")
	}

	// Verify persisted in config.json without touching history.json.
	if fi, statErr := os.Stat(persist.ConfigPath(env.dataDir)); statErr != nil {
		t.Fatalf("expected config.json to exist: %v", statErr)
	} else if perm := fi.Mode().Perm(); perm != 0o600 {
		t.Fatalf("expected config.json permissions 0600, got %04o", perm)
	}
	if _, statErr := os.Stat(persist.HistoryPath(env.dataDir)); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("expected history.json not to be written by roomSettings update")
	}
	snap, ok, err := persist.Load(env.dataDir)
	if err != nil || !ok || snap.RoomSettings == nil {
		t.Fatalf("expected persisted roomSettings in config.json, ok=%v err=%v", ok, err)
	}
	if snap.RoomSettings.RoomName != "Design Studio" || snap.RoomSettings.MaxParticipants != 1 || snap.RoomSettings.CollisionPolicy != "skip" || !snap.RoomSettings.RequireReceiveReview || snap.RoomSettings.AllowChat {
		t.Fatalf("unexpected persisted roomSettings: %+v", snap.RoomSettings)
	}

	// Verify maxParticipants=1 rejects a new non-host peer with room_full.
	peerWS := dialTestWSWithHeaders(t, env.srv.URL, "?name=Peer", map[string]string{"X-Airbridge-Simulated-Peer": "1"})
	msg := peerWS.readJSON(t)
	if msg["type"] != "room_full" {
		t.Fatalf("expected room_full for peer when maxParticipants=1, got %v", msg)
	}

	// Verify room collisionPolicy="skip" is applied during upload without query override.
	uploadFile := func(name, content string) map[string]any {
		var buf bytes.Buffer
		mw := multipart.NewWriter(&buf)
		fw, err := mw.CreateFormFile("files", name)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = fw.Write([]byte(content))
		_ = mw.Close()
		req, _ := http.NewRequest(http.MethodPost, env.srv.URL+"/api/upload", &buf)
		req.Header.Set("Content-Type", mw.FormDataContentType())
		upRes, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer upRes.Body.Close()
		var out map[string]any
		_ = json.NewDecoder(upRes.Body).Decode(&out)
		return out
	}
	first := uploadFile("spec.txt", "v1")
	if first["count"] != float64(1) {
		t.Fatalf("expected first upload count=1, got %v", first)
	}
	second := uploadFile("spec.txt", "v2")
	if second["count"] != float64(0) {
		t.Fatalf("expected second upload skipped under skip policy, got %v", second)
	}
	data, _ := os.ReadFile(filepath.Join(env.uploads, "spec.txt"))
	if string(data) != "v1" {
		t.Fatalf("expected original file untouched under skip policy, got %q", string(data))
	}
}

func TestVaultDestinationSwitchPersistAndInFlightSafety(t *testing.T) {
	env := newDesktopTestEnv(t)

	// Non-host rejected with 403.
	res, _ := doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/vault/destination", "", map[string]any{"destination": t.TempDir()}, nil)
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 without host token, got %d", res.StatusCode)
	}

	// Non-directory file rejected with 400.
	fileTarget := filepath.Join(t.TempDir(), "not-a-dir.txt")
	_ = os.WriteFile(fileTarget, []byte("x"), 0o644)
	res, _ = doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/vault/destination", env.hostToken, map[string]any{"destination": fileTarget}, nil)
	if res.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for file target, got %d", res.StatusCode)
	}

	// Symlink target rejected with 400.
	realDir := t.TempDir()
	linkDir := filepath.Join(t.TempDir(), "sym-dest")
	if err := os.Symlink(realDir, linkDir); err == nil {
		res, _ = doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/vault/destination", env.hostToken, map[string]any{"destination": linkDir}, nil)
		if res.StatusCode != http.StatusBadRequest {
			t.Fatalf("expected 400 for symlink destination, got %d", res.StatusCode)
		}
	}

	// Hold an in-flight lease on the original vault store while switching.
	oldStore, releaseOld := env.api.acquireStore()
	newDest := filepath.Join(t.TempDir(), "project-vault")
	res, body := doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/vault/destination", env.hostToken, map[string]any{"destination": newDest}, nil)
	if res.StatusCode != http.StatusOK || body["success"] != true {
		t.Fatalf("expected 200 switching vault destination, got %d: %v", res.StatusCode, body)
	}
	if body["activeTransfersInOriginalDir"] != float64(1) {
		t.Fatalf("expected activeTransfersInOriginalDir=1, got %v", body["activeTransfersInOriginalDir"])
	}

	// In-flight write against previous store still succeeds cleanly.
	if _, _, _, err := oldStore.SaveStreamRel("inflight.txt", "auto_suffix", strings.NewReader("in-flight-ok")); err != nil {
		t.Fatalf("in-flight write on previous store failed: %v", err)
	}
	releaseOld()

	// Verify persisted in config.json without touching history.json.
	if _, statErr := os.Stat(persist.HistoryPath(env.dataDir)); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("expected history.json not to be written by vaultDestination update")
	}
	snap, ok, err := persist.Load(env.dataDir)
	if err != nil || !ok || snap.VaultDestination == "" {
		t.Fatalf("expected vaultDestination persisted, ok=%v err=%v val=%q", ok, err, snap.VaultDestination)
	}

	// Verify new file in newDest is listed via /api/files.
	_ = os.WriteFile(filepath.Join(newDest, "fresh.txt"), []byte("hello"), 0o644)
	listRes, err := http.Get(env.srv.URL + "/api/files")
	if err != nil {
		t.Fatal(err)
	}
	defer listRes.Body.Close()
	var listBody struct {
		Files []vault.Entry `json:"files"`
	}
	_ = json.NewDecoder(listRes.Body).Decode(&listBody)
	if len(listBody.Files) != 1 || listBody.Files[0].Name != "fresh.txt" {
		t.Fatalf("expected fresh.txt in new vault, got %+v", listBody.Files)
	}
}

func TestOpenInFinderSecurityAndReveal(t *testing.T) {
	var revealedPath string
	var revealedIsDir bool
	env := newDesktopTestEnv(t, func(o *Options) {
		o.OpenFileManager = func(targetPath string, isDir bool) (string, error) {
			revealedPath = targetPath
			revealedIsDir = isDir
			return "linux", nil
		}
	})

	_ = os.WriteFile(filepath.Join(env.uploads, "report.pdf"), []byte("pdf"), 0o644)
	_ = os.MkdirAll(filepath.Join(env.uploads, "docs"), 0o755)
	outside := filepath.Join(t.TempDir(), "secret.txt")
	_ = os.WriteFile(outside, []byte("secret"), 0o644)
	_ = os.Symlink(outside, filepath.Join(env.uploads, "escape.txt"))

	// Non-host -> 403.
	res, _ := doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/open-in-finder", "", map[string]any{"filename": "report.pdf"}, nil)
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 without host token, got %d", res.StatusCode)
	}

	// Traversal, absolute path, symlink -> 403.
	for _, bad := range []string{"../secret.txt", "/etc/passwd", "escape.txt"} {
		res, _ = doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/open-in-finder", env.hostToken, map[string]any{"filename": bad}, nil)
		if res.StatusCode != http.StatusForbidden {
			t.Fatalf("expected 403 for %q, got %d", bad, res.StatusCode)
		}
	}

	// Missing file -> 404.
	res, _ = doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/open-in-finder", env.hostToken, map[string]any{"filename": "missing.txt"}, nil)
	if res.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 for missing file, got %d", res.StatusCode)
	}

	// Valid file reveal -> 200.
	res, body := doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/open-in-finder", env.hostToken, map[string]any{"filename": "report.pdf"}, nil)
	if res.StatusCode != http.StatusOK || body["success"] != true || body["opened"] != "report.pdf" || revealedIsDir {
		t.Fatalf("unexpected file reveal response: %d %v (path=%q isDir=%v)", res.StatusCode, body, revealedPath, revealedIsDir)
	}

	// Empty filename reveals vault root dir.
	res, body = doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/open-in-finder", env.hostToken, map[string]any{}, nil)
	if res.StatusCode != http.StatusOK || body["success"] != true || !revealedIsDir {
		t.Fatalf("expected vault root reveal, got %d %v (isDir=%v)", res.StatusCode, body, revealedIsDir)
	}
}

func TestOpenURL(t *testing.T) {
	var openedURL string
	var launchErr error
	env := newDesktopTestEnv(t, func(o *Options) {
		o.OpenBrowserURL = func(targetURL string) (string, error) {
			openedURL = targetURL
			return "macos", launchErr
		}
	})

	// Non-host requests -> 403.
	res, _ := doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/open-url", "", map[string]any{"url": "https://example.com"}, nil)
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 without host token, got %d", res.StatusCode)
	}
	res, _ = doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/open-url", "wrong-token", map[string]any{"url": "https://example.com"}, nil)
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 with wrong host token, got %d", res.StatusCode)
	}
	res, _ = doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/open-url", env.hostToken, map[string]any{"url": "https://example.com"}, map[string]string{
		"X-Airbridge-Simulated-Peer": "1",
	})
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for simulated peer, got %d", res.StatusCode)
	}

	// Missing, invalid, or disallowed URL schemes -> 400.
	badPayloads := []any{
		map[string]any{},
		map[string]any{"url": ""},
		map[string]any{"url": "   "},
		map[string]any{"url": "not-a-url"},
		map[string]any{"url": "file:///etc/passwd"},
		map[string]any{"url": "javascript:alert(1)"},
		map[string]any{"url": "ftp://example.com/file.txt"},
		map[string]any{"url": "https://"},
		map[string]any{"url": "http:///only-path"},
	}
	for _, payload := range badPayloads {
		openedURL = ""
		res, _ = doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/open-url", env.hostToken, payload, nil)
		if res.StatusCode != http.StatusBadRequest {
			t.Fatalf("expected 400 for payload %#v, got %d", payload, res.StatusCode)
		}
		if openedURL != "" {
			t.Fatalf("launcher should not be called for invalid payload %#v", payload)
		}
	}

	// Valid HTTP and HTTPS URLs -> 200.
	for _, validURL := range []string{"http://example.com/test?a=1", "https://airbridge.local/docs#intro"} {
		openedURL = ""
		res, body := doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/open-url", env.hostToken, map[string]any{"url": validURL}, nil)
		if res.StatusCode != http.StatusOK || body["success"] != true || body["opened"] != validURL || body["platform"] != "macos" {
			t.Fatalf("unexpected open-url response for %q: %d %v", validURL, res.StatusCode, body)
		}
		if openedURL != validURL {
			t.Fatalf("expected launcher called with %q, got %q", validURL, openedURL)
		}
	}

	// Launcher failure -> 500.
	launchErr = os.ErrNotExist
	res, body := doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/open-url", env.hostToken, map[string]any{"url": "https://example.com"}, nil)
	if res.StatusCode != http.StatusInternalServerError || body["error"] != "Failed to open URL" {
		t.Fatalf("expected 500 on launcher error, got %d %v", res.StatusCode, body)
	}

	// Cross-platform launcher command construction without shell interpolation.
	testURL := "https://example.com/a?b=1&c=2"
	p, cmd, args := browserURLCommand("darwin", testURL)
	if p != "macos" || cmd != "open" || len(args) != 2 || args[0] != "--" || args[1] != testURL {
		t.Fatalf("unexpected darwin command: %q %q %v", p, cmd, args)
	}
	p, cmd, args = browserURLCommand("windows", testURL)
	if p != "windows" || cmd != "rundll32.exe" || len(args) != 2 || args[0] != "url.dll,FileProtocolHandler" || args[1] != testURL {
		t.Fatalf("unexpected windows command: %q %q %v", p, cmd, args)
	}
	p, cmd, args = browserURLCommand("linux", testURL)
	if p != "linux" || cmd != "xdg-open" || len(args) != 1 || args[0] != testURL {
		t.Fatalf("unexpected linux command: %q %q %v", p, cmd, args)
	}
}

type mockLifecycle struct {
	runtime      netinfo.RuntimePorts
	rebinding    bool
	stopping     bool
	stopped      atomic.Bool
	rebindRes    lifecycle.RebindResult
	canStage     bool
	checkPortsFn func(netinfo.NetworkSettings) (string, string, int, string, bool)
	rebindFn     func(netinfo.NetworkSettings, bool) lifecycle.RebindResult
	stopFn       func() error
}

func (m *mockLifecycle) ActiveRuntime() netinfo.RuntimePorts { return m.runtime }
func (m *mockLifecycle) IsRebinding() bool                   { return m.rebinding }
func (m *mockLifecycle) IsStopping() bool                    { return m.stopping }
func (m *mockLifecycle) CanStageRebind(netinfo.NetworkSettings) bool {
	return m.canStage
}
func (m *mockLifecycle) CheckPortsAvailable(target netinfo.NetworkSettings) (string, string, int, string, bool) {
	if m.checkPortsFn != nil {
		return m.checkPortsFn(target)
	}
	return "", "", 0, "", true
}
func (m *mockLifecycle) Rebind(target netinfo.NetworkSettings, deferTeardown bool) lifecycle.RebindResult {
	if m.rebindFn != nil {
		return m.rebindFn(target, deferTeardown)
	}
	return m.rebindRes
}
func (m *mockLifecycle) Stop() error {
	m.stopped.Store(true)
	if m.stopFn != nil {
		return m.stopFn()
	}
	return nil
}

func TestNetworkSettingsAutostartAndDiagnostics(t *testing.T) {
	autoHome := t.TempDir()
	p5443 := 5443
	p5060 := 5060
	mockLC := &mockLifecycle{
		runtime:  netinfo.RuntimePorts{HTTPPort: 5050, HTTPSPort: &p5443, HTTPSEnabled: true},
		canStage: true,
		rebindRes: lifecycle.RebindResult{
			OK:            true,
			StatusCode:    http.StatusOK,
			ActiveRuntime: netinfo.RuntimePorts{HTTPPort: p5060, HTTPSPort: nil, HTTPSEnabled: false},
		},
	}
	autoOpts := &autostart.Options{
		Platform: "linux",
		HomeDir:  autoHome,
		ExecPath: "/usr/local/bin/airbridge",
		WorkDir:  "/usr/local/bin",
		RunCmd: func(string, ...string) (string, error) {
			return "", nil
		},
	}
	env := newDesktopTestEnv(t, func(o *Options) {
		o.Lifecycle = mockLC
		o.AutostartOpts = autoOpts
		o.OpenFirewall = func() (bool, string, error) {
			return false, "linux", nil
		}
	})

	// GET /api/network-settings requires host token.
	res, _ := doDesktopHostJSON(t, http.MethodGet, env.srv.URL+"/api/network-settings", "", nil, nil)
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for GET /api/network-settings without token, got %d", res.StatusCode)
	}
	res, body := doDesktopHostJSON(t, http.MethodGet, env.srv.URL+"/api/network-settings", env.hostToken, nil, nil)
	if res.StatusCode != http.StatusOK || body["networkSettings"] == nil || body["preview"] == nil {
		t.Fatalf("expected 200 network settings payload, got %d: %v", res.StatusCode, body)
	}

	// POST /api/network-settings validates and persists.
	res, _ = doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/network-settings", env.hostToken, map[string]any{"httpPort": 80}, nil)
	if res.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for privileged port, got %d", res.StatusCode)
	}
	res, body = doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/network-settings", env.hostToken, map[string]any{
		"httpPort":                     5060,
		"httpsEnabled":                 false,
		"httpsPort":                    5444,
		"interfaceFilterMode":          "blocklist",
		"interfacePatterns":            []string{"docker*"},
		"transferRateLimitBytesPerSec": 1048576,
	}, nil)
	if res.StatusCode != http.StatusOK || body["success"] != true || body["restartRequired"] != true {
		t.Fatalf("expected 200 with restartRequired=true, got %d: %v", res.StatusCode, body)
	}
	if env.rl.Rate() != 1048576 {
		t.Fatalf("expected rate limiter updated to 1048576, got %d", env.rl.Rate())
	}

	// POST /api/network-settings/restart staged success.
	res, body = doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/network-settings/restart", env.hostToken, nil, nil)
	if res.StatusCode != http.StatusOK || body["staged"] != true || body["bound"] != true {
		t.Fatalf("expected staged restart 200, got %d: %v", res.StatusCode, body)
	}

	// POST /api/network-settings/stop invokes lifecycle Stop.
	res, body = doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/network-settings/stop", env.hostToken, nil, nil)
	if res.StatusCode != http.StatusOK || body["stopping"] != true {
		t.Fatalf("expected stop 200, got %d: %v", res.StatusCode, body)
	}
	time.Sleep(60 * time.Millisecond)
	if !mockLC.stopped.Load() {
		t.Fatal("expected lifecycle Stop() to be invoked")
	}

	// GET/POST /api/network-settings/autostart.
	res, body = doDesktopHostJSON(t, http.MethodGet, env.srv.URL+"/api/network-settings/autostart", env.hostToken, nil, nil)
	if res.StatusCode != http.StatusOK || body["enabled"] != false {
		t.Fatalf("expected autostart disabled initially, got %d: %v", res.StatusCode, body)
	}
	res, _ = doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/network-settings/autostart", env.hostToken, map[string]any{"enabled": "yes"}, nil)
	if res.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for non-boolean enabled, got %d", res.StatusCode)
	}
	res, body = doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/network-settings/autostart", env.hostToken, map[string]any{"enabled": true}, nil)
	if res.StatusCode != http.StatusOK || body["success"] != true || body["enabled"] != true {
		t.Fatalf("expected autostart enabled, got %d: %v", res.StatusCode, body)
	}

	// GET /api/diagnostics (office-auth protected) and POST /api/diagnostics/open-firewall.
	env.sec.ConfigureOffice(true, false, "123456")
	res, _ = doDesktopHostJSON(t, http.MethodGet, env.srv.URL+"/api/diagnostics", "", nil, map[string]string{
		"X-Airbridge-Simulated-Peer": "1",
	})
	if res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 for unauthed peer on /api/diagnostics when office mode enabled, got %d", res.StatusCode)
	}
	res, diag := doDesktopHostJSON(t, http.MethodGet, env.srv.URL+"/api/diagnostics", "", nil, nil)
	if res.StatusCode != http.StatusOK || diag["ok"] != true || diag["firewall"] == nil || diag["tls"] == nil {
		t.Fatalf("expected 200 diagnostics payload for host, got %d: %v", res.StatusCode, diag)
	}
	fwRaw, _ := json.Marshal(diag["firewall"])
	if strings.Contains(string(fwRaw), "which node") {
		t.Fatalf("firewall commands must reference Go binary instead of node: %s", string(fwRaw))
	}

	res, _ = doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/diagnostics/open-firewall", "", nil, nil)
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for open-firewall without host token, got %d", res.StatusCode)
	}
	res, fwRes := doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/diagnostics/open-firewall", env.hostToken, nil, nil)
	if res.StatusCode != http.StatusOK || fwRes["ok"] != true || fwRes["supported"] != false || fwRes["platform"] != "linux" {
		t.Fatalf("unexpected open-firewall response: %d %v", res.StatusCode, fwRes)
	}
}

func TestApplyFirewallRule(t *testing.T) {
	var mode atomic.Int32 // 0 = windows verified, 1 = uac canceled, 2 = timeout, 3 = linux unsupported
	var gotHTTP, gotHTTPS int

	env := newDesktopTestEnv(t, func(o *Options) {
		o.HTTPSPort = 5443
		o.ApplyFirewallRule = func(_ context.Context, httpPort, httpsPort int) (ApplyFirewallResult, error) {
			gotHTTP = httpPort
			gotHTTPS = httpsPort
			rules := buildWindowsFirewallRules(httpPort, httpsPort)
			switch mode.Load() {
			case 1:
				return ApplyFirewallResult{
					Supported: true,
					Platform:  "windows",
					Applied:   false,
					Verified:  false,
					Canceled:  true,
					Code:      "UAC_CANCELED",
					Rules:     rules,
				}, errors.New("canceled by the user")
			case 2:
				return ApplyFirewallResult{
					Supported: true,
					Platform:  "windows",
					Applied:   false,
					Verified:  false,
					Code:      "TIMEOUT",
					Rules:     rules,
				}, context.DeadlineExceeded
			case 3:
				return ApplyFirewallResult{
					Supported: false,
					Platform:  "linux",
					Applied:   false,
					Verified:  false,
					Rules:     []FirewallRuleStatus{},
				}, nil
			default:
				for i := range rules {
					rules[i].Verified = true
				}
				return ApplyFirewallResult{
					Supported: true,
					Platform:  "windows",
					Applied:   true,
					Verified:  true,
					Rules:     rules,
				}, nil
			}
		}
	})

	// Missing host token must be rejected with 403.
	res, _ := doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/diagnostics/apply-firewall-rule", "", nil, nil)
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 without host token, got %d", res.StatusCode)
	}

	// Simulated peer even with host token must be rejected with 403.
	res, _ = doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/diagnostics/apply-firewall-rule?simulatePeer=1", env.hostToken, nil, nil)
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for simulated peer, got %d", res.StatusCode)
	}

	// Windows verified apply uses runtime ports (ignores spoofed body).
	res, body := doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/diagnostics/apply-firewall-rule", env.hostToken, map[string]any{
		"httpPort":  9999,
		"httpsPort": 8888,
	}, nil)
	if res.StatusCode != http.StatusOK || body["ok"] != true || body["applied"] != true || body["verified"] != true {
		t.Fatalf("unexpected verified apply response: %d %v", res.StatusCode, body)
	}
	if gotHTTP == 9999 || gotHTTPS != 5443 {
		t.Fatalf("expected runtime ports instead of spoofed body, got http=%d https=%d", gotHTTP, gotHTTPS)
	}
	rulesRaw, ok := body["rules"].([]any)
	if !ok || len(rulesRaw) != 3 {
		t.Fatalf("expected 3 rules (HTTP, HTTPS, mDNS), got %v", body["rules"])
	}

	// UAC cancellation returns 400 with canceled: true.
	mode.Store(1)
	res, body = doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/diagnostics/apply-firewall-rule", env.hostToken, nil, nil)
	if res.StatusCode != http.StatusBadRequest || body["canceled"] != true || body["code"] != "UAC_CANCELED" {
		t.Fatalf("expected 400 UAC_CANCELED, got %d %v", res.StatusCode, body)
	}

	// Timeout returns 504 with TIMEOUT code.
	mode.Store(2)
	res, body = doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/diagnostics/apply-firewall-rule", env.hostToken, nil, nil)
	if res.StatusCode != http.StatusGatewayTimeout || body["code"] != "TIMEOUT" {
		t.Fatalf("expected 504 TIMEOUT, got %d %v", res.StatusCode, body)
	}

	// Non-Windows fallback returns 200 with supported: false.
	mode.Store(3)
	res, body = doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/diagnostics/apply-firewall-rule", env.hostToken, nil, nil)
	if res.StatusCode != http.StatusOK || body["supported"] != false || body["applied"] != false {
		t.Fatalf("expected 200 supported=false, got %d %v", res.StatusCode, body)
	}
}

func TestVaultPickFolder(t *testing.T) {
	pickedDir := t.TempDir()
	initialDir := t.TempDir()
	var capturedInitial string
	var mode atomic.Int32 // 0 = select, 1 = cancel, 2 = unavailable, 3 = block

	blockStarted := make(chan struct{}, 1)
	blockRelease := make(chan struct{})

	env := newDesktopTestEnv(t, func(o *Options) {
		o.PickFolder = func(_ context.Context, initPath string) (string, bool, error) {
			capturedInitial = initPath
			switch mode.Load() {
			case 1:
				return "", true, nil
			case 2:
				return "", false, ErrFolderPickerUnavailable
			case 3:
				blockStarted <- struct{}{}
				<-blockRelease
				return pickedDir, false, nil
			default:
				return pickedDir + string(os.PathSeparator), false, nil
			}
		}
	})

	// 1. Without host token -> 403.
	res, _ := doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/vault/pick-folder", "", map[string]any{}, nil)
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 without host token, got %d", res.StatusCode)
	}

	// Simulated peer -> 403.
	res, _ = doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/vault/pick-folder", env.hostToken, map[string]any{}, map[string]string{
		"X-Airbridge-Simulated-Peer": "1",
	})
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for simulated peer, got %d", res.StatusCode)
	}

	// 2. Folder selection -> 200 with sanitized path and initialPath forwarded.
	res, body := doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/vault/pick-folder", env.hostToken, map[string]any{
		"initialPath": initialDir,
	}, nil)
	if res.StatusCode != http.StatusOK || body["success"] != true || body["cancelled"] != false {
		t.Fatalf("expected 200 folder selection, got %d: %v", res.StatusCode, body)
	}
	wantDisplay := vault.SanitizeDisplayPath(pickedDir)
	if body["path"] != wantDisplay {
		t.Fatalf("expected path %q, got %v", wantDisplay, body["path"])
	}
	if capturedInitial != initialDir {
		t.Fatalf("expected initialPath %q forwarded to picker, got %q", initialDir, capturedInitial)
	}

	// Non-existent initialPath falls back to active store dir.
	res, _ = doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/vault/pick-folder", env.hostToken, map[string]any{
		"initialPath": filepath.Join(t.TempDir(), "does-not-exist"),
	}, nil)
	if res.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 when initialPath does not exist, got %d", res.StatusCode)
	}
	if capturedInitial != env.uploads {
		t.Fatalf("expected fallback initialPath %q, got %q", env.uploads, capturedInitial)
	}

	// 3. Cancellation -> 200 with cancelled: true.
	mode.Store(1)
	res, body = doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/vault/pick-folder", env.hostToken, map[string]any{}, nil)
	if res.StatusCode != http.StatusOK || body["success"] != true || body["cancelled"] != true {
		t.Fatalf("expected 200 cancelled response, got %d: %v", res.StatusCode, body)
	}
	if _, hasPath := body["path"]; hasPath {
		t.Fatalf("expected no path field on cancel, got %v", body)
	}

	// 4. Headless / unavailable -> 501 FEATURE_UNAVAILABLE.
	mode.Store(2)
	res, body = doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/vault/pick-folder", env.hostToken, map[string]any{}, nil)
	if res.StatusCode != http.StatusNotImplemented || body["code"] != "FEATURE_UNAVAILABLE" {
		t.Fatalf("expected 501 FEATURE_UNAVAILABLE, got %d: %v", res.StatusCode, body)
	}

	// 5. Concurrent picker -> 409 Conflict.
	mode.Store(3)
	firstDone := make(chan int, 1)
	go func() {
		r1, _ := doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/vault/pick-folder", env.hostToken, map[string]any{}, nil)
		firstDone <- r1.StatusCode
	}()

	select {
	case <-blockStarted:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for first picker request to start")
	}

	res2, body2 := doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/vault/pick-folder", env.hostToken, map[string]any{}, nil)
	if res2.StatusCode != http.StatusConflict {
		close(blockRelease)
		t.Fatalf("expected 409 Conflict for concurrent picker, got %d: %v", res2.StatusCode, body2)
	}
	close(blockRelease)

	if firstStatus := <-firstDone; firstStatus != http.StatusOK {
		t.Fatalf("expected first picker request to finish with 200, got %d", firstStatus)
	}

	// 6. Default headless Linux fallback returns 501 FEATURE_UNAVAILABLE when DISPLAY/WAYLAND_DISPLAY unset.
	if runtime.GOOS == "linux" {
		t.Setenv("DISPLAY", "")
		t.Setenv("WAYLAND_DISPLAY", "")
		headlessEnv := newDesktopTestEnv(t)
		resHeadless, bodyHeadless := doDesktopHostJSON(t, http.MethodPost, headlessEnv.srv.URL+"/api/vault/pick-folder", headlessEnv.hostToken, map[string]any{}, nil)
		if resHeadless.StatusCode != http.StatusNotImplemented || bodyHeadless["code"] != "FEATURE_UNAVAILABLE" {
			t.Fatalf("expected headless Linux 501 FEATURE_UNAVAILABLE, got %d: %v", resHeadless.StatusCode, bodyHeadless)
		}
	}
}

func TestLinuxClipboardDiagnosticsAndCopyHost501(t *testing.T) {
	t.Setenv("WAYLAND_DISPLAY", "")
	t.Setenv("DISPLAY", ":99")
	t.Setenv("PATH", t.TempDir())

	clipStore, err := clipimg.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	watcher := osclip.New(osclip.Config{Platform: "linux"})
	env := newDesktopTestEnv(t, func(o *Options) {
		o.Clips = clipStore
		o.OSClip = watcher
	})

	// /api/info includes hostClipboard
	res, infoBody := doDesktopHostJSON(t, http.MethodGet, env.srv.URL+"/api/info", "", nil, nil)
	if res.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 /api/info, got %d", res.StatusCode)
	}
	hcInfo, ok := infoBody["hostClipboard"].(map[string]any)
	if !ok || hcInfo["displayServer"] != "x11" || hcInfo["status"] != "unavailable" {
		t.Fatalf("unexpected /api/info hostClipboard: %v", infoBody["hostClipboard"])
	}

	// /api/diagnostics includes hostClipboard
	res, diagBody := doDesktopHostJSON(t, http.MethodGet, env.srv.URL+"/api/diagnostics", "", nil, nil)
	if res.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 /api/diagnostics, got %d", res.StatusCode)
	}
	hcDiag, ok := diagBody["hostClipboard"].(map[string]any)
	if !ok || hcDiag["displayServer"] != "x11" || hcDiag["status"] != "unavailable" {
		t.Fatalf("unexpected /api/diagnostics hostClipboard: %v", diagBody["hostClipboard"])
	}

	// POST /api/clipboard/image/{id}/copy-host returns 501 CLIPBOARD_TOOL_MISSING with hint
	res, copyBody := doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/clipboard/image/img_1/copy-host", env.hostToken, nil, nil)
	if res.StatusCode != http.StatusNotImplemented {
		t.Fatalf("expected 501 copy-host, got %d: %v", res.StatusCode, copyBody)
	}
	if copyBody["code"] != "CLIPBOARD_TOOL_MISSING" || copyBody["displayServer"] != "x11" {
		t.Fatalf("unexpected copy-host 501 body: %v", copyBody)
	}
	hint, _ := copyBody["hint"].(string)
	if !strings.Contains(hint, "xclip") {
		t.Fatalf("expected xclip install hint in copy-host 501 body, got %q", hint)
	}
}

func TestDiagnosticsRedactsHostBinaryPathForPeers(t *testing.T) {
	env := newDesktopTestEnv(t)

	rawExe, err := os.Executable()
	if err != nil || strings.TrimSpace(rawExe) == "" {
		t.Fatalf("failed to resolve test executable path: %v", err)
	}
	resolvedExe := rawExe
	if evalPath, symErr := filepath.EvalSymlinks(rawExe); symErr == nil && evalPath != "" {
		resolvedExe = evalPath
	}

	extractMacOSCommand := func(t *testing.T, diag map[string]any) string {
		t.Helper()
		fw, ok := diag["firewall"].(map[string]any)
		if !ok {
			t.Fatalf("expected firewall object in diagnostics, got %T", diag["firewall"])
		}
		cmds, ok := fw["commands"].(map[string]any)
		if !ok {
			t.Fatalf("expected firewall.commands object, got %T", fw["commands"])
		}
		macos, ok := cmds["macos"].([]any)
		if !ok || len(macos) == 0 {
			t.Fatalf("expected non-empty firewall.commands.macos, got %v", cmds["macos"])
		}
		first, ok := macos[0].(map[string]any)
		if !ok {
			t.Fatalf("expected firewall.commands.macos[0] object, got %T", macos[0])
		}
		cmd, _ := first["command"].(string)
		return cmd
	}

	// Simulated non-host peer via header must not receive the host executable path.
	res, peerDiag := doDesktopHostJSON(t, http.MethodGet, env.srv.URL+"/api/diagnostics", "", nil, map[string]string{
		"X-Airbridge-Simulated-Peer": "1",
	})
	if res.StatusCode != http.StatusOK || peerDiag["ok"] != true {
		t.Fatalf("expected 200 diagnostics payload for simulated peer, got %d: %v", res.StatusCode, peerDiag)
	}
	if peerDiag["isHost"] != false {
		t.Fatalf("expected isHost=false for simulated peer, got %v", peerDiag["isHost"])
	}
	peerCmd := extractMacOSCommand(t, peerDiag)
	if strings.Contains(peerCmd, resolvedExe) || strings.Contains(peerCmd, rawExe) {
		t.Fatalf("non-host diagnostics leaked host binary path: %s", peerCmd)
	}
	if strings.Contains(peerCmd, "which node") {
		t.Fatalf("firewall command must not reference node: %s", peerCmd)
	}
	if !strings.Contains(peerCmd, "$(which airbridge)") {
		t.Fatalf("expected non-host firewall command to use $(which airbridge) placeholder, got: %s", peerCmd)
	}

	// Simulated non-host peer via query parameter must also redact the host executable path.
	res, queryPeerDiag := doDesktopHostJSON(t, http.MethodGet, env.srv.URL+"/api/diagnostics?simulatePeer=1", "", nil, nil)
	if res.StatusCode != http.StatusOK || queryPeerDiag["isHost"] != false {
		t.Fatalf("expected 200 with isHost=false for simulatePeer=1, got %d: %v", res.StatusCode, queryPeerDiag)
	}
	queryPeerCmd := extractMacOSCommand(t, queryPeerDiag)
	if strings.Contains(queryPeerCmd, resolvedExe) || strings.Contains(queryPeerCmd, rawExe) {
		t.Fatalf("simulatePeer=1 diagnostics leaked host binary path: %s", queryPeerCmd)
	}
	if !strings.Contains(queryPeerCmd, "$(which airbridge)") {
		t.Fatalf("expected simulatePeer=1 firewall command to use $(which airbridge) placeholder, got: %s", queryPeerCmd)
	}

	// Loopback host request should retain the copyable resolved executable path.
	res, hostDiag := doDesktopHostJSON(t, http.MethodGet, env.srv.URL+"/api/diagnostics", "", nil, nil)
	if res.StatusCode != http.StatusOK || hostDiag["isHost"] != true {
		t.Fatalf("expected 200 with isHost=true for host, got %d: %v", res.StatusCode, hostDiag)
	}
	hostCmd := extractMacOSCommand(t, hostDiag)
	if !strings.Contains(hostCmd, resolvedExe) {
		t.Fatalf("expected host diagnostics to contain resolved executable path %q, got: %s", resolvedExe, hostCmd)
	}
	if strings.Contains(hostCmd, "which node") {
		t.Fatalf("host firewall command must not reference node: %s", hostCmd)
	}
}

func TestNetworkSettingsRestartAndStopPreflightErrors(t *testing.T) {
	// 1. Nil lifecycle manager -> 403 for unauthorized, 503 for authorized host.
	envNoLC := newDesktopTestEnv(t)

	res, body := doDesktopHostJSON(t, http.MethodPost, envNoLC.srv.URL+"/api/network-settings/restart", "", nil, nil)
	if res.StatusCode != http.StatusForbidden || body["error"] != "Only the host machine can restart the server" {
		t.Fatalf("expected 403 restart error, got %d: %v", res.StatusCode, body)
	}
	res, body = doDesktopHostJSON(t, http.MethodPost, envNoLC.srv.URL+"/api/network-settings/stop", "", nil, nil)
	if res.StatusCode != http.StatusForbidden || body["error"] != "Only the host machine can stop the server" {
		t.Fatalf("expected 403 stop error, got %d: %v", res.StatusCode, body)
	}

	// Simulated peer even with valid host token -> 403.
	res, body = doDesktopHostJSON(t, http.MethodPost, envNoLC.srv.URL+"/api/network-settings/restart?simulatePeer=1", envNoLC.hostToken, nil, nil)
	if res.StatusCode != http.StatusForbidden || body["error"] != "Only the host machine can restart the server" {
		t.Fatalf("expected 403 for simulated peer on restart, got %d: %v", res.StatusCode, body)
	}
	res, body = doDesktopHostJSON(t, http.MethodPost, envNoLC.srv.URL+"/api/network-settings/stop?simulatePeer=1", envNoLC.hostToken, nil, nil)
	if res.StatusCode != http.StatusForbidden || body["error"] != "Only the host machine can stop the server" {
		t.Fatalf("expected 403 for simulated peer on stop, got %d: %v", res.StatusCode, body)
	}

	// Nil lifecycle -> 503.
	for _, path := range []string{"/api/network-settings/restart", "/api/network-settings/stop"} {
		res, body = doDesktopHostJSON(t, http.MethodPost, envNoLC.srv.URL+path, envNoLC.hostToken, nil, nil)
		if res.StatusCode != http.StatusServiceUnavailable || body["error"] != "Server lifecycle manager is unavailable" {
			t.Fatalf("expected 503 for %s with nil lifecycle, got %d: %v", path, res.StatusCode, body)
		}
	}

	// 2. Rebinding or stopping conflicts -> 409 with activeRuntime.
	p5443 := 5443
	mockLC := &mockLifecycle{
		runtime:   netinfo.RuntimePorts{HTTPPort: 5050, HTTPSPort: &p5443, HTTPSEnabled: true},
		rebinding: true,
	}
	envConflict := newDesktopTestEnv(t, func(o *Options) {
		o.Lifecycle = mockLC
	})

	for _, path := range []string{"/api/network-settings/restart", "/api/network-settings/stop"} {
		res, body = doDesktopHostJSON(t, http.MethodPost, envConflict.srv.URL+path, envConflict.hostToken, nil, nil)
		if res.StatusCode != http.StatusConflict || body["error"] != "Server is already restarting or stopping" || body["activeRuntime"] == nil {
			t.Fatalf("expected 409 rebinding conflict for %s, got %d: %v", path, res.StatusCode, body)
		}
	}

	mockLC.rebinding = false
	mockLC.stopping = true
	for _, path := range []string{"/api/network-settings/restart", "/api/network-settings/stop"} {
		res, body = doDesktopHostJSON(t, http.MethodPost, envConflict.srv.URL+path, envConflict.hostToken, nil, nil)
		if res.StatusCode != http.StatusConflict || body["error"] != "Server is already restarting or stopping" || body["activeRuntime"] == nil {
			t.Fatalf("expected 409 stopping conflict for %s, got %d: %v", path, res.StatusCode, body)
		}
	}
}

func TestNetworkSettingsRestartStagedAndNonStagedExecution(t *testing.T) {
	p5443 := 5443
	p5445 := 5445
	teardownCh := make(chan struct{}, 1)
	rebindCh := make(chan bool, 1)

	mockLC := &mockLifecycle{
		runtime:  netinfo.RuntimePorts{HTTPPort: 5050, HTTPSPort: &p5443, HTTPSEnabled: true},
		canStage: true,
		rebindRes: lifecycle.RebindResult{
			OK:            true,
			StatusCode:    http.StatusOK,
			ActiveRuntime: netinfo.RuntimePorts{HTTPPort: 5060, HTTPSPort: &p5445, HTTPSEnabled: true},
			Teardown: func() {
				teardownCh <- struct{}{}
			},
		},
	}

	env := newDesktopTestEnv(t, func(o *Options) {
		o.Lifecycle = mockLC
	})

	// Configure target settings with HTTPS enabled.
	res, _ := doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/network-settings", env.hostToken, map[string]any{
		"httpPort":     5060,
		"httpsEnabled": true,
		"httpsPort":    5445,
	}, nil)
	if res.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 updating network settings, got %d", res.StatusCode)
	}

	// 1. Staged restart with HTTPS enabled and delayed teardown callback.
	res, body := doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/network-settings/restart", env.hostToken, nil, nil)
	if res.StatusCode != http.StatusOK || body["staged"] != true || body["bound"] != true {
		t.Fatalf("expected staged restart 200, got %d: %v", res.StatusCode, body)
	}
	if body["redirectUrl"] != "http://localhost:5060" || body["primaryUrl"] != "http://192.168.1.10:5060" || body["httpsRedirectUrl"] != "https://localhost:5445" {
		t.Fatalf("unexpected staged restart URLs: %v", body)
	}
	select {
	case <-teardownCh:
	case <-time.After(500 * time.Millisecond):
		t.Fatal("timed out waiting for delayed staged teardown execution")
	}

	// Verify audit log records "Rebound from HTTP 5050 to HTTP 5060 / HTTPS 5445".
	foundStagedAudit := false
	for _, ev := range env.sec.AuditLog() {
		if ev.Action == "server_restarted" && strings.Contains(ev.Detail, "Rebound from HTTP 5050 to HTTP 5060 / HTTPS 5445") {
			foundStagedAudit = true
			break
		}
	}
	if !foundStagedAudit {
		t.Fatalf("expected staged restart audit entry, got %+v", env.sec.AuditLog())
	}

	// 2. Non-staged restart conflict via CheckPortsAvailable -> 409.
	mockLC.canStage = false
	mockLC.checkPortsFn = func(netinfo.NetworkSettings) (string, string, int, string, bool) {
		return "EADDRINUSE", "HTTPS", 5445, "HTTPS port 5445 is already in use by another application.", false
	}
	res, body = doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/network-settings/restart", env.hostToken, nil, nil)
	if res.StatusCode != http.StatusConflict || body["code"] != "EADDRINUSE" || body["rolledBack"] != true {
		t.Fatalf("expected 409 port conflict on non-staged restart, got %d: %v", res.StatusCode, body)
	}

	// 3. Non-staged restart success with delayed Rebind(settings, false).
	mockLC.checkPortsFn = nil
	mockLC.rebindFn = func(_ netinfo.NetworkSettings, deferTeardown bool) lifecycle.RebindResult {
		rebindCh <- deferTeardown
		return lifecycle.RebindResult{OK: true, StatusCode: http.StatusOK}
	}
	res, body = doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/network-settings/restart", env.hostToken, nil, nil)
	if res.StatusCode != http.StatusOK || body["staged"] != false || body["bound"] != false {
		t.Fatalf("expected non-staged restart 200, got %d: %v", res.StatusCode, body)
	}
	if body["redirectUrl"] != "http://localhost:5060" || body["primaryUrl"] != "http://192.168.1.10:5060" || body["httpsRedirectUrl"] != "https://localhost:5445" {
		t.Fatalf("unexpected non-staged restart URLs: %v", body)
	}
	select {
	case deferred := <-rebindCh:
		if deferred {
			t.Fatal("expected non-staged delayed Rebind to be called with deferTeardown=false")
		}
	case <-time.After(500 * time.Millisecond):
		t.Fatal("timed out waiting for delayed non-staged Rebind execution")
	}

	// Verify audit log records "Rebinding from HTTP 5050 to HTTP 5060 / HTTPS 5445".
	foundNonStagedAudit := false
	for _, ev := range env.sec.AuditLog() {
		if ev.Action == "server_restarted" && strings.Contains(ev.Detail, "Rebinding from HTTP 5050 to HTTP 5060 / HTTPS 5445") {
			foundNonStagedAudit = true
			break
		}
	}
	if !foundNonStagedAudit {
		t.Fatalf("expected non-staged restart audit entry, got %+v", env.sec.AuditLog())
	}
}

func TestUpdateStatusCapabilitiesAndApplyRestart(t *testing.T) {
	// 1. Default (nil updater, nil lifecycle): isStandalone=false and updateApplyRestart=false.
	envDefault := newDesktopTestEnv(t)
	res, statusBody := doDesktopHostJSON(t, http.MethodGet, envDefault.srv.URL+"/api/update/status", "", nil, nil)
	if res.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 from /api/update/status, got %d", res.StatusCode)
	}
	if v, ok := statusBody["isStandalone"]; !ok || v != false {
		t.Fatalf("expected fallback isStandalone=false, got %v", statusBody)
	}
	res, infoBody := doDesktopHostJSON(t, http.MethodGet, envDefault.srv.URL+"/api/info", "", nil, nil)
	if res.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 from /api/info, got %d", res.StatusCode)
	}
	caps, _ := infoBody["capabilities"].(map[string]any)
	if caps["updateApplyRestart"] != false {
		t.Fatalf("expected updateApplyRestart=false without standalone/lifecycle, got %v", caps["updateApplyRestart"])
	}

	// 2. Standalone updater without lifecycle -> isStandalone=true, updateApplyRestart=false, POST -> 503.
	envStandaloneNoLC := newDesktopTestEnv(t, func(o *Options) {
		o.Updater = updater.New("2.0.0", true)
	})
	res, statusBody = doDesktopHostJSON(t, http.MethodGet, envStandaloneNoLC.srv.URL+"/api/update/status", "", nil, nil)
	if res.StatusCode != http.StatusOK || statusBody["isStandalone"] != true {
		t.Fatalf("expected isStandalone=true from standalone updater, got %d: %v", res.StatusCode, statusBody)
	}
	res, infoBody = doDesktopHostJSON(t, http.MethodGet, envStandaloneNoLC.srv.URL+"/api/info", "", nil, nil)
	caps, _ = infoBody["capabilities"].(map[string]any)
	if caps["updateApplyRestart"] != false {
		t.Fatalf("expected updateApplyRestart=false when lifecycle is nil, got %v", caps["updateApplyRestart"])
	}
	res, body := doDesktopHostJSON(t, http.MethodPost, envStandaloneNoLC.srv.URL+"/api/update/apply-restart", envStandaloneNoLC.hostToken, nil, nil)
	if res.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 when lifecycle is nil, got %d: %v", res.StatusCode, body)
	}

	// 3. Non-standalone updater with lifecycle -> updateApplyRestart=false, POST -> 400.
	mockLCNonStandalone := &mockLifecycle{runtime: netinfo.RuntimePorts{HTTPPort: 5050}}
	envNonStandalone := newDesktopTestEnv(t, func(o *Options) {
		o.Updater = updater.New("2.0.0", false)
		o.Lifecycle = mockLCNonStandalone
	})
	res, infoBody = doDesktopHostJSON(t, http.MethodGet, envNonStandalone.srv.URL+"/api/info", "", nil, nil)
	caps, _ = infoBody["capabilities"].(map[string]any)
	if caps["updateApplyRestart"] != false {
		t.Fatalf("expected updateApplyRestart=false for non-standalone build, got %v", caps["updateApplyRestart"])
	}
	res, body = doDesktopHostJSON(t, http.MethodPost, envNonStandalone.srv.URL+"/api/update/apply-restart", envNonStandalone.hostToken, nil, nil)
	if res.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for non-standalone build, got %d: %v", res.StatusCode, body)
	}

	// 4. Standalone + lifecycle: test auth (403), conflicts (409), not-ready (409), and success (200) + stop-before-relaunch ordering.
	var currentStatus atomic.Value
	currentStatus.Store(updater.Status{
		Status:         "downloading",
		Enabled:        true,
		IsStandalone:   true,
		CurrentVersion: "2.0.0",
		LatestVersion:  "2.1.0",
	})

	var eventsMu sync.Mutex
	var events []string
	relaunchDone := make(chan struct{}, 1)
	var relaunchExec string
	var relaunchEnv []string

	mockLC := &mockLifecycle{
		runtime: netinfo.RuntimePorts{HTTPPort: 5050},
		stopFn: func() error {
			eventsMu.Lock()
			events = append(events, "stop")
			eventsMu.Unlock()
			return nil
		},
	}

	env := newDesktopTestEnv(t, func(o *Options) {
		o.Lifecycle = mockLC
		o.UpdateStatus = func() updater.Status {
			return currentStatus.Load().(updater.Status)
		}
		o.RelaunchProcess = func(execPath string, _ []string, envVars []string) error {
			eventsMu.Lock()
			events = append(events, "relaunch")
			relaunchExec = execPath
			relaunchEnv = append([]string(nil), envVars...)
			eventsMu.Unlock()
			relaunchDone <- struct{}{}
			return nil
		}
	})

	// Capabilities should advertise updateApplyRestart=true.
	res, infoBody = doDesktopHostJSON(t, http.MethodGet, env.srv.URL+"/api/info", "", nil, nil)
	caps, _ = infoBody["capabilities"].(map[string]any)
	if caps["updateApplyRestart"] != true {
		t.Fatalf("expected updateApplyRestart=true for standalone build with lifecycle, got %v", caps["updateApplyRestart"])
	}

	// Missing host token -> 403.
	res, _ = doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/update/apply-restart", "", nil, nil)
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 without host token, got %d", res.StatusCode)
	}

	// Simulated peer -> 403.
	res, _ = doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/update/apply-restart?simulatePeer=1", env.hostToken, nil, nil)
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for simulated peer, got %d", res.StatusCode)
	}

	// Rebinding or stopping -> 409.
	mockLC.rebinding = true
	res, body = doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/update/apply-restart", env.hostToken, nil, nil)
	if res.StatusCode != http.StatusConflict {
		t.Fatalf("expected 409 while rebinding, got %d: %v", res.StatusCode, body)
	}
	mockLC.rebinding = false
	mockLC.stopping = true
	res, body = doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/update/apply-restart", env.hostToken, nil, nil)
	if res.StatusCode != http.StatusConflict {
		t.Fatalf("expected 409 while stopping, got %d: %v", res.StatusCode, body)
	}
	mockLC.stopping = false

	// Status != ready -> 409.
	res, body = doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/update/apply-restart", env.hostToken, nil, nil)
	if res.StatusCode != http.StatusConflict {
		t.Fatalf("expected 409 when update status is downloading, got %d: %v", res.StatusCode, body)
	}

	// Mark update ready -> 200, second call -> 409, stop runs before relaunch, env suppresses auto-open.
	currentStatus.Store(updater.Status{
		Status:            "ready",
		Enabled:           true,
		IsStandalone:      true,
		CurrentVersion:    "2.0.0",
		LatestVersion:     "2.1.0",
		DownloadedVersion: "2.1.0",
	})

	res, body = doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/update/apply-restart", env.hostToken, nil, nil)
	if res.StatusCode != http.StatusOK || body["success"] != true || body["restarting"] != true {
		t.Fatalf("expected 200 {success:true, restarting:true}, got %d: %v", res.StatusCode, body)
	}

	// Duplicate call while restart is scheduled -> 409.
	res, body = doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/update/apply-restart", env.hostToken, nil, nil)
	if res.StatusCode != http.StatusConflict {
		t.Fatalf("expected 409 on duplicate apply-restart, got %d: %v", res.StatusCode, body)
	}

	select {
	case <-relaunchDone:
	case <-time.After(500 * time.Millisecond):
		t.Fatal("timed out waiting for relaunch callback")
	}
	env.api.WaitPendingRelaunch()

	eventsMu.Lock()
	gotEvents := append([]string(nil), events...)
	gotExec := relaunchExec
	gotEnv := append([]string(nil), relaunchEnv...)
	eventsMu.Unlock()

	if len(gotEvents) != 2 || gotEvents[0] != "stop" || gotEvents[1] != "relaunch" {
		t.Fatalf("expected [stop relaunch] ordering, got %v", gotEvents)
	}
	if gotExec == "" {
		t.Fatal("expected non-empty executable path in relaunch callback")
	}
	hasAutoOpenFalse := false
	hasNoAutoOpen1 := false
	for _, entry := range gotEnv {
		if entry == "AUTO_OPEN=false" {
			hasAutoOpenFalse = true
		}
		if entry == "AIRBRIDGE_NO_AUTO_OPEN=1" {
			hasNoAutoOpen1 = true
		}
	}
	if !hasAutoOpenFalse || !hasNoAutoOpen1 {
		t.Fatalf("expected AUTO_OPEN=false and AIRBRIDGE_NO_AUTO_OPEN=1 in relaunch env, got %v", gotEnv)
	}
}

func TestPostAutostartInvokesOnAutostartChangeCallback(t *testing.T) {
	autoHome := t.TempDir()
	autoOpts := &autostart.Options{
		Platform: "linux",
		HomeDir:  autoHome,
		ExecPath: "/usr/local/bin/airbridge",
		WorkDir:  "/usr/local/bin",
		RunCmd: func(string, ...string) (string, error) {
			return "", nil
		},
	}

	var observed []bool
	env := newDesktopTestEnv(t, func(o *Options) {
		o.AutostartOpts = autoOpts
		o.OnAutostartChange = func(enabled bool) {
			observed = append(observed, enabled)
		}
	})

	// Unauthorized request does not invoke callback.
	res, _ := doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/network-settings/autostart", "", map[string]any{"enabled": true}, nil)
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 without host token, got %d", res.StatusCode)
	}
	if len(observed) != 0 {
		t.Fatalf("expected no callback on 403, got %v", observed)
	}

	// Invalid payload does not invoke callback.
	res, _ = doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/network-settings/autostart", env.hostToken, map[string]any{"enabled": "invalid"}, nil)
	if res.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 on invalid enabled field, got %d", res.StatusCode)
	}
	if len(observed) != 0 {
		t.Fatalf("expected no callback on 400, got %v", observed)
	}

	// Enable invokes callback with true.
	res, body := doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/network-settings/autostart", env.hostToken, map[string]any{"enabled": true}, nil)
	if res.StatusCode != http.StatusOK || body["enabled"] != true {
		t.Fatalf("expected 200 enabled=true, got %d: %v", res.StatusCode, body)
	}

	// Disable invokes callback with false.
	res, body = doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/network-settings/autostart", env.hostToken, map[string]any{"enabled": false}, nil)
	if res.StatusCode != http.StatusOK || body["enabled"] != false {
		t.Fatalf("expected 200 enabled=false, got %d: %v", res.StatusCode, body)
	}

	if len(observed) != 2 || !observed[0] || observed[1] {
		t.Fatalf("expected OnAutostartChange calls [true, false], got %v", observed)
	}
}
