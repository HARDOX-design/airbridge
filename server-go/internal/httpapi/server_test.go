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
		Capabilities map[string]bool `json:"capabilities"`
	}
	if err := json.NewDecoder(infoRes.Body).Decode(&info); err != nil {
		t.Fatal(err)
	}
	expectedFlags := []string{
		"qrJoinTickets",
		"pairingEvents",
		"roomSettings",
		"vaultDestination",
		"updateApplyRestart",
		"networkSettings",
		"autostart",
		"hostDiagnostics",
		"openFirewall",
		"openInFinder",
	}
	if len(info.Capabilities) != len(expectedFlags) {
		t.Fatalf("expected %d capability flags, got %d: %#v", len(expectedFlags), len(info.Capabilities), info.Capabilities)
	}
	for _, flag := range expectedFlags {
		val, ok := info.Capabilities[flag]
		if !ok {
			t.Fatalf("missing capability flag %q in /api/info: %#v", flag, info.Capabilities)
		}
		if val {
			t.Fatalf("expected capability flag %q to be false on Go server, got true", flag)
		}
	}

	// Verify unmatched /api/* endpoints (including exact /api via handleStatic) return HTTP 501 with FEATURE_UNAVAILABLE.
	unmatchedCases := []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/api"},
		{http.MethodGet, "/api/diagnostics"},
		{http.MethodGet, "/api/network-settings"},
		{http.MethodGet, "/api/network-settings/autostart"},
		{http.MethodPost, "/api/office/join-ticket"},
		{http.MethodPost, "/api/office/redeem-ticket"},
		{http.MethodGet, "/api/office/pairing-events"},
		{http.MethodPost, "/api/office/room-settings"},
		{http.MethodPost, "/api/vault/destination"},
		{http.MethodPost, "/api/update/apply-restart"},
		{http.MethodPost, "/api/diagnostics/open-firewall"},
		{http.MethodPost, "/api/open-in-finder"},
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

