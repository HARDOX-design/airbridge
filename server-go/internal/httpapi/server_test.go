package httpapi

import (
	"bytes"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ursishant/airbridge/server-go/internal/config"
	"github.com/ursishant/airbridge/server-go/internal/netinfo"
	"github.com/ursishant/airbridge/server-go/internal/updater"
	"github.com/ursishant/airbridge/server-go/internal/vault"
)

func newTestServer(t *testing.T) (*httptest.Server, string, string) {
	t.Helper()
	base := t.TempDir()
	uploads := filepath.Join(base, "uploads")
	// Mirror Linux standalone cache path containing a dot-prefixed parent directory.
	public := filepath.Join(base, ".cache", "airbridge", "web", "public")
	if err := os.MkdirAll(filepath.Join(public, "assets"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(public, "index.html"), []byte("<!doctype html><title>AirBridge Test</title>"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(public, "assets", "app-hash.js"), []byte("console.log('ok');"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(public, ".env"), []byte("SECRET=1"), 0o644); err != nil {
		t.Fatal(err)
	}

	store, err := vault.Open(uploads)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })

	cfg := config.Config{
		Host:       "127.0.0.1",
		Port:       5050,
		UploadsDir: uploads,
		PublicDir:  public,
		Version:    "1.2.0",
	}
	info := netinfo.Info{
		PrimaryIP:     "192.168.1.10",
		AllIPs:        []string{"192.168.1.10"},
		Hostname:      "test-host",
		LocalHostname: "test-host.local",
		OSDisplay:     "macOS",
		IsMac:         true,
	}
	srv := httptest.NewServer(New(cfg, store, info).Handler())
	t.Cleanup(srv.Close)
	return srv, uploads, public
}

func TestHealthInfoAndUpdateStatus(t *testing.T) {
	srv, _, _ := newTestServer(t)

	res, err := http.Get(srv.URL + "/api/health")
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Fatalf("expected 200, got %d", res.StatusCode)
	}
	var health map[string]any
	if err := json.NewDecoder(res.Body).Decode(&health); err != nil {
		t.Fatal(err)
	}
	if health["engine"] != "go" || health["version"] != "1.2.0" {
		t.Fatalf("unexpected health payload: %#v", health)
	}

	infoRes, err := http.Get(srv.URL + "/api/info")
	if err != nil {
		t.Fatal(err)
	}
	defer infoRes.Body.Close()
	var info map[string]any
	if err := json.NewDecoder(infoRes.Body).Decode(&info); err != nil {
		t.Fatal(err)
	}
	if info["primaryIp"] != "192.168.1.10" || info["port"] != float64(5050) || info["isHost"] != true {
		t.Fatalf("unexpected /api/info payload: %#v", info)
	}

	updRes, err := http.Get(srv.URL + "/api/update/status")
	if err != nil {
		t.Fatal(err)
	}
	defer updRes.Body.Close()
	var upd map[string]any
	if err := json.NewDecoder(updRes.Body).Decode(&upd); err != nil {
		t.Fatal(err)
	}
	if upd["currentVersion"] != "1.2.0" {
		t.Fatalf("unexpected update status: %#v", upd)
	}
}

func TestUploadListRangeDownloadAndDelete(t *testing.T) {
	srv, _, _ := newTestServer(t)

	// Upload same filename twice to confirm collision auto-suffixing.
	upload := func(name, content string) string {
		var body bytes.Buffer
		w := multipart.NewWriter(&body)
		fw, err := w.CreateFormFile("file", name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := io.WriteString(fw, content); err != nil {
			t.Fatal(err)
		}
		_ = w.Close()

		req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/upload", &body)
		req.Header.Set("Content-Type", w.FormDataContentType())
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		if res.StatusCode != http.StatusOK {
			b, _ := io.ReadAll(res.Body)
			t.Fatalf("upload failed (%d): %s", res.StatusCode, string(b))
		}
		var out struct {
			Files []struct {
				Name string `json:"name"`
			} `json:"files"`
		}
		if err := json.NewDecoder(res.Body).Decode(&out); err != nil {
			t.Fatal(err)
		}
		return out.Files[0].Name
	}

	first := upload("hello.txt", "0123456789abcdef")
	second := upload("hello.txt", "second")
	if first != "hello.txt" || second != "hello (1).txt" {
		t.Fatalf("unexpected names: %q, %q", first, second)
	}

	// Verify /api/files list.
	listRes, err := http.Get(srv.URL + "/api/files")
	if err != nil {
		t.Fatal(err)
	}
	defer listRes.Body.Close()
	var list struct {
		Files []vault.Entry `json:"files"`
	}
	if err := json.NewDecoder(listRes.Body).Decode(&list); err != nil {
		t.Fatal(err)
	}
	if len(list.Files) != 2 {
		t.Fatalf("expected 2 files, got %d", len(list.Files))
	}

	// Verify HTTP Range support.
	rangeReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/files-ranged/hello.txt", nil)
	rangeReq.Header.Set("Range", "bytes=0-4")
	rangeRes, err := http.DefaultClient.Do(rangeReq)
	if err != nil {
		t.Fatal(err)
	}
	defer rangeRes.Body.Close()
	chunk, _ := io.ReadAll(rangeRes.Body)
	if rangeRes.StatusCode != http.StatusPartialContent || string(chunk) != "01234" {
		t.Fatalf("expected 206 '01234', got %d %q", rangeRes.StatusCode, string(chunk))
	}

	// Delete file.
	delReq, _ := http.NewRequest(http.MethodDelete, srv.URL+"/api/files/hello.txt", nil)
	delRes, err := http.DefaultClient.Do(delReq)
	if err != nil {
		t.Fatal(err)
	}
	delRes.Body.Close()
	if delRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 delete, got %d", delRes.StatusCode)
	}
}

func TestVaultSecurityBlocksTraversalDotfilesAndSymlinks(t *testing.T) {
	srv, uploads, _ := newTestServer(t)

	// Create secret outside vault and symlink it inside vault.
	outside := filepath.Join(t.TempDir(), "secret.txt")
	if err := os.WriteFile(outside, []byte("top-secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(uploads, "escape.txt")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(uploads, ".hidden"), []byte("hidden"), 0o600); err != nil {
		t.Fatal(err)
	}

	for _, target := range []string{
		"/api/files/..%2Fsecret.txt",
		"/api/files/escape.txt",
		"/api/files/.hidden",
	} {
		res, err := http.Get(srv.URL + target)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode != http.StatusForbidden {
			t.Fatalf("%s: expected 403, got %d", target, res.StatusCode)
		}
	}
}

func TestDotCachePublicDirServesSpaAndBlocksDotfiles(t *testing.T) {
	srv, _, _ := newTestServer(t)

	for _, route := range []string{"/", "/join", "/share/abc123"} {
		res, err := http.Get(srv.URL + route)
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(res.Body)
		res.Body.Close()
		if res.StatusCode != http.StatusOK || !strings.Contains(string(body), "AirBridge Test") {
			t.Fatalf("%s: expected 200 SPA index, got %d %q", route, res.StatusCode, string(body))
		}
		if got := res.Header.Get("Cache-Control"); got != "no-cache" {
			t.Fatalf("%s: expected Cache-Control no-cache, got %q", route, got)
		}
	}

	assetRes, err := http.Get(srv.URL + "/assets/app-hash.js")
	if err != nil {
		t.Fatal(err)
	}
	assetRes.Body.Close()
	if assetRes.StatusCode != http.StatusOK || !strings.Contains(assetRes.Header.Get("Cache-Control"), "immutable") {
		t.Fatalf("expected 200 immutable asset, got %d %q", assetRes.StatusCode, assetRes.Header.Get("Cache-Control"))
	}

	envRes, err := http.Get(srv.URL + "/.env")
	if err != nil {
		t.Fatal(err)
	}
	envRes.Body.Close()
	if envRes.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 for /.env inside publicDir, got %d", envRes.StatusCode)
	}
}

func TestInfoCapabilitiesAndUnmatchedAPI(t *testing.T) {
	srv, _, _ := newTestServer(t)

	// Verify /api/info exposes explicit boolean capability flags matching Go server routes.
	infoRes, err := http.Get(srv.URL + "/api/info")
	if err != nil {
		t.Fatal(err)
	}
	defer infoRes.Body.Close()
	if infoRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 from /api/info, got %d", infoRes.StatusCode)
	}
	var info struct {
		Capabilities map[string]any `json:"capabilities"`
	}
	if err := json.NewDecoder(infoRes.Body).Decode(&info); err != nil {
		t.Fatal(err)
	}
	expectedFlags := map[string]bool{
		"qrJoinTickets":      true,
		"pairingEvents":      true,
		"roomSettings":       true,
		"receiveReview":      true,
		"vaultDestination":   true,
		"updateApplyRestart": false,
		"networkSettings":    true,
		"autostart":          true,
		"hostDiagnostics":    true,
		"openFirewall":       true,
		"applyFirewallRule":  true,
		"openInFinder":       true,
		"folderPicker":       true,
		"openUrl":            true,
		"remoteMediaControl": true,
		"remoteHostCommands": true,
		"iosShortcutShare":   true,
	}
	if len(info.Capabilities) != len(expectedFlags)+2 {
		t.Fatalf("expected %d capability entries, got %d: %#v", len(expectedFlags)+2, len(info.Capabilities), info.Capabilities)
	}
	for flag, want := range expectedFlags {
		rawVal, ok := info.Capabilities[flag]
		if !ok {
			t.Fatalf("missing capability flag %q in /api/info: %#v", flag, info.Capabilities)
		}
		val, isBool := rawVal.(bool)
		if !isBool || val != want {
			t.Fatalf("expected capability flag %q to be %v on Go server, got %#v", flag, want, rawVal)
		}
	}
	rawInputCap, ok := info.Capabilities["remoteInputControl"]
	if !ok {
		t.Fatalf("missing remoteInputControl capability object in /api/info: %#v", info.Capabilities)
	}
	inputCap, isMap := rawInputCap.(map[string]any)
	if !isMap {
		t.Fatalf("expected remoteInputControl to be an object, got %#v", rawInputCap)
	}
	for _, field := range []string{"pointer", "keyboard", "presenter", "permissionRequired"} {
		if _, exists := inputCap[field]; !exists {
			t.Fatalf("missing remoteInputControl.%s field: %#v", field, inputCap)
		}
	}
	if _, ok := info.Capabilities["remoteHostCommandPresets"].([]any); !ok {
		t.Fatalf("expected remoteHostCommandPresets array in /api/info capabilities, got %#v", info.Capabilities["remoteHostCommandPresets"])
	}

	// Verify unmatched /api/* endpoints (including exact /api via handleStatic) return HTTP 501 with FEATURE_UNAVAILABLE.
	unmatchedCases := []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/api"},
		{http.MethodPost, "/api/nonexistent-endpoint"},
	}
	for _, tc := range unmatchedCases {
		req, err := http.NewRequest(tc.method, srv.URL+tc.path, nil)
		if err != nil {
			t.Fatal(err)
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		var payload map[string]string
		decodeErr := json.NewDecoder(res.Body).Decode(&payload)
		res.Body.Close()
		if res.StatusCode != http.StatusNotImplemented {
			t.Fatalf("%s %s: expected 501, got %d", tc.method, tc.path, res.StatusCode)
		}
		if decodeErr != nil {
			t.Fatalf("%s %s: expected JSON body, got error: %v", tc.method, tc.path, decodeErr)
		}
		if payload["code"] != "FEATURE_UNAVAILABLE" {
			t.Fatalf("%s %s: expected code FEATURE_UNAVAILABLE, got %#v", tc.method, tc.path, payload)
		}
		if payload["error"] != "This action is not available on this server." {
			t.Fatalf("%s %s: unexpected error message: %#v", tc.method, tc.path, payload)
		}
	}
}

func TestUpdateStatusIsStandalone(t *testing.T) {
	t.Setenv("AIRBRIDGE_DISABLE_AUTO_UPDATE", "")

	cases := []struct {
		name           string
		upd            *updater.Updater
		wantStandalone bool
		wantDisabled   bool
	}{
		{
			name:           "standalone updater",
			upd:            updater.New("1.2.0", true),
			wantStandalone: true,
			wantDisabled:   false,
		},
		{
			name:           "non-standalone updater",
			upd:            updater.New("1.2.0", false),
			wantStandalone: false,
			wantDisabled:   true,
		},
		{
			name:           "nil updater disabled fallback",
			upd:            nil,
			wantStandalone: false,
			wantDisabled:   true,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			store, err := vault.Open(t.TempDir())
			if err != nil {
				t.Fatalf("vault.Open: %v", err)
			}
			t.Cleanup(func() { _ = store.Close() })

			api := New(config.Config{
				Host:       "127.0.0.1",
				Port:       5050,
				UploadsDir: t.TempDir(),
				DataDir:    t.TempDir(),
				Version:    "1.2.0",
			}, store, netinfo.Info{
				PrimaryIP: "127.0.0.1",
				Hostname:  "TestHost",
			}, Options{
				Updater: tc.upd,
			})

			rec := httptest.NewRecorder()
			req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:5050/api/update/status", nil)
			api.Handler().ServeHTTP(rec, req)

			if rec.Code != http.StatusOK {
				t.Fatalf("expected 200, got %d", rec.Code)
			}
			var payload map[string]any
			if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
				t.Fatalf("decode /api/update/status: %v", err)
			}
			gotStandalone, ok := payload["isStandalone"].(bool)
			if !ok {
				t.Fatalf("expected boolean isStandalone in payload, got %#v", payload)
			}
			if gotStandalone != tc.wantStandalone {
				t.Fatalf("expected isStandalone=%v, got %v (payload=%#v)", tc.wantStandalone, gotStandalone, payload)
			}
			if payload["currentVersion"] != "1.2.0" {
				t.Fatalf("expected currentVersion 1.2.0, got %#v", payload["currentVersion"])
			}
			if tc.wantDisabled {
				if payload["status"] != "disabled" || payload["enabled"] != false {
					t.Fatalf("expected disabled status, got %#v", payload)
				}
			}
		})
	}
}
