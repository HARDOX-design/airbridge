package httpapi

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ursishant/airbridge/server-go/internal/config"
	"github.com/ursishant/airbridge/server-go/internal/netinfo"
	"github.com/ursishant/airbridge/server-go/internal/security"
	"github.com/ursishant/airbridge/server-go/internal/share"
	"github.com/ursishant/airbridge/server-go/internal/vault"
)

func fetchHostToken(t *testing.T, baseURL string) string {
	t.Helper()
	res, err := http.Get(baseURL + "/api/info")
	if err != nil {
		t.Fatalf("GET /api/info: %v", err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/info status=%d", res.StatusCode)
	}
	var info map[string]any
	if err := json.NewDecoder(res.Body).Decode(&info); err != nil {
		t.Fatalf("decode /api/info: %v", err)
	}
	tok, _ := info["hostToken"].(string)
	if tok == "" {
		t.Fatalf("expected non-empty hostToken from /api/info, got %v", info)
	}
	return tok
}

func doHostJSON(t *testing.T, method, targetURL, hostToken, body string) *http.Response {
	t.Helper()
	var r io.Reader
	if body != "" {
		r = strings.NewReader(body)
	}
	req, err := http.NewRequest(method, targetURL, r)
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	if body != "" || method == http.MethodPost || method == http.MethodPatch || method == http.MethodPut {
		req.Header.Set("Content-Type", "application/json")
	}
	if hostToken != "" {
		req.Header.Set("X-AirBridge-Host-Token", hostToken)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, targetURL, err)
	}
	return res
}

func TestCrossOriginAndFetchMetadataMiddleware(t *testing.T) {
	srv, upDir, _, sec := newPhase4TestServer(t)
	hostTok := fetchHostToken(t, srv.URL)

	// Enable Office Security as legitimate same-origin host.
	enableReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/office/configure", strings.NewReader(`{"enabled":true,"requireApproval":true,"pin":"4321"}`))
	enableReq.Header.Set("Origin", srv.URL)
	enableReq.Header.Set("Sec-Fetch-Site", "same-origin")
	enableReq.Header.Set("Content-Type", "application/json; charset=utf-8")
	enableReq.Header.Set("X-AirBridge-Host-Token", hostTok)
	enableRes, err := http.DefaultClient.Do(enableReq)
	if err != nil {
		t.Fatal(err)
	}
	enableRes.Body.Close()
	if enableRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for same-origin host configure, got %d", enableRes.StatusCode)
	}
	if !sec.OfficeStatus().Enabled {
		t.Fatal("expected officeSecurity.enabled=true")
	}

	// Cross-site simple POST with text/plain and untrusted Origin must return 403 and leave Office Security enabled.
	attackReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/office/configure", strings.NewReader(`{"enabled":false,"requireApproval":false}`))
	attackReq.Header.Set("Origin", "https://example.invalid")
	attackReq.Header.Set("Sec-Fetch-Site", "cross-site")
	attackReq.Header.Set("Content-Type", "text/plain")
	attackRes, err := http.DefaultClient.Do(attackReq)
	if err != nil {
		t.Fatal(err)
	}
	attackRes.Body.Close()
	if attackRes.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for cross-site POST, got %d", attackRes.StatusCode)
	}
	if !sec.OfficeStatus().Enabled {
		t.Fatal("officeSecurity.enabled must remain true after blocked cross-site POST")
	}

	// Cross-site Sec-Fetch-Site alone (even with valid host token) must be rejected with 403.
	sfsReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/office/configure", strings.NewReader(`{"enabled":false}`))
	sfsReq.Header.Set("Sec-Fetch-Site", "cross-site")
	sfsReq.Header.Set("Content-Type", "application/json")
	sfsReq.Header.Set("X-AirBridge-Host-Token", hostTok)
	sfsRes, _ := http.DefaultClient.Do(sfsReq)
	sfsRes.Body.Close()
	if sfsRes.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for Sec-Fetch-Site: cross-site, got %d", sfsRes.StatusCode)
	}

	// Untrusted Origin values (foreign domain, null, wrong port) must be rejected with 403.
	for _, badOrigin := range []string{
		"https://example.invalid",
		"null",
		"http://127.0.0.1:65432",
		"javascript:alert(1)",
	} {
		req, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/info", nil)
		req.Header.Set("Origin", badOrigin)
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode != http.StatusForbidden {
			t.Fatalf("Origin %q: expected 403, got %d", badOrigin, res.StatusCode)
		}
	}

	// Non-browser loopback requests omitting Origin & Sec-Fetch-Site still succeed on /api/health and /api/info.
	for _, path := range []string{"/api/health", "/api/info"} {
		res, err := http.Get(srv.URL + path)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode != http.StatusOK {
			t.Fatalf("%s without Origin/Sec-Fetch-Site: expected 200, got %d", path, res.StatusCode)
		}
	}

	// Public share-link GET navigation with Sec-Fetch-Site: cross-site (no Origin) remains accessible,
	// while cross-site POST /api/share/{token}/verify is blocked with 403.
	if err := os.WriteFile(filepath.Join(upDir, "public.txt"), []byte("hello-share"), 0o644); err != nil {
		t.Fatal(err)
	}
	createRes := doHostJSON(t, http.MethodPost, srv.URL+"/api/share-links", hostTok, `{"path":"public.txt"}`)
	var created struct {
		Link share.Link `json:"link"`
	}
	_ = json.NewDecoder(createRes.Body).Decode(&created)
	createRes.Body.Close()
	if createRes.StatusCode != http.StatusCreated {
		t.Fatalf("create share link failed: %d", createRes.StatusCode)
	}

	navReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/share/"+created.Link.Token+"/download", nil)
	navReq.Header.Set("Sec-Fetch-Site", "cross-site")
	navRes, err := http.DefaultClient.Do(navReq)
	if err != nil {
		t.Fatal(err)
	}
	navBody, _ := io.ReadAll(navRes.Body)
	navRes.Body.Close()
	if navRes.StatusCode != http.StatusOK || string(navBody) != "hello-share" {
		t.Fatalf("expected cross-site GET share download 200 'hello-share', got %d %q", navRes.StatusCode, string(navBody))
	}

	verifyCrossReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/share/"+created.Link.Token+"/verify", strings.NewReader(`{"pin":"0000"}`))
	verifyCrossReq.Header.Set("Sec-Fetch-Site", "cross-site")
	verifyCrossReq.Header.Set("Content-Type", "application/json")
	verifyCrossRes, err := http.DefaultClient.Do(verifyCrossReq)
	if err != nil {
		t.Fatal(err)
	}
	verifyCrossRes.Body.Close()
	if verifyCrossRes.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for cross-site POST share verify, got %d", verifyCrossRes.StatusCode)
	}
}

func TestJSONContentTypeEnforcement(t *testing.T) {
	srv, _, _, sec := newPhase4TestServer(t)
	hostTok := sec.HostSecret()

	// text/plain on JSON POST must be rejected with 415 even with valid host token.
	for _, ct := range []string{"text/plain", "application/x-www-form-urlencoded", ""} {
		req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/office/configure", strings.NewReader(`{"enabled":true}`))
		if ct != "" {
			req.Header.Set("Content-Type", ct)
		}
		req.Header.Set("X-AirBridge-Host-Token", hostTok)
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode != http.StatusUnsupportedMediaType {
			t.Fatalf("Content-Type %q on /api/office/configure: expected 415, got %d", ct, res.StatusCode)
		}
	}

	// Non-host JSON POST endpoints also reject text/plain with 415.
	clipReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/clipboard", strings.NewReader(`{"text":"hello"}`))
	clipReq.Header.Set("Content-Type", "text/plain")
	clipRes, _ := http.DefaultClient.Do(clipReq)
	clipRes.Body.Close()
	if clipRes.StatusCode != http.StatusUnsupportedMediaType {
		t.Fatalf("expected 415 for text/plain /api/clipboard, got %d", clipRes.StatusCode)
	}

	// application/json with charset parameter is accepted.
	okReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/clipboard", strings.NewReader(`{"text":"hello"}`))
	okReq.Header.Set("Content-Type", "application/json; charset=utf-8")
	okRes, _ := http.DefaultClient.Do(okReq)
	okRes.Body.Close()
	if okRes.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 for application/json; charset=utf-8 /api/clipboard, got %d", okRes.StatusCode)
	}

	// Empty-body POST /api/clipboard/clear without Content-Type (used by SPA) succeeds with host token,
	// while text/plain on /api/clipboard/clear is rejected with 415.
	emptyClearReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/clipboard/clear", nil)
	emptyClearReq.Header.Set("X-AirBridge-Host-Token", hostTok)
	emptyClearRes, _ := http.DefaultClient.Do(emptyClearReq)
	emptyClearRes.Body.Close()
	if emptyClearRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for empty-body /api/clipboard/clear, got %d", emptyClearRes.StatusCode)
	}

	textClearReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/clipboard/clear", strings.NewReader(`{"includePinned":true}`))
	textClearReq.Header.Set("Content-Type", "text/plain")
	textClearReq.Header.Set("X-AirBridge-Host-Token", hostTok)
	textClearRes, _ := http.DefaultClient.Do(textClearReq)
	textClearRes.Body.Close()
	if textClearRes.StatusCode != http.StatusUnsupportedMediaType {
		t.Fatalf("expected 415 for text/plain /api/clipboard/clear, got %d", textClearRes.StatusCode)
	}
}

func TestAllHostOnlyEndpointsRequireValidHostToken(t *testing.T) {
	srv, upDir, _, sec := newPhase4TestServer(t)
	hostTok := sec.HostSecret()

	if err := os.WriteFile(filepath.Join(upDir, "doc.txt"), []byte("data"), 0o644); err != nil {
		t.Fatal(err)
	}
	createRes := doHostJSON(t, http.MethodPost, srv.URL+"/api/share-links", hostTok, `{"path":"doc.txt"}`)
	var created struct {
		ID string `json:"id"`
	}
	_ = json.NewDecoder(createRes.Body).Decode(&created)
	createRes.Body.Close()
	if createRes.StatusCode != http.StatusCreated || created.ID == "" {
		t.Fatalf("setup share link failed: %d", createRes.StatusCode)
	}

	endpoints := []struct {
		method string
		path   string
		body   string
	}{
		// server.go (3)
		{http.MethodPost, "/api/chat/clear", ""},
		{http.MethodPost, "/api/clipboard/clear", `{"includePinned":false}`},
		{http.MethodPost, "/api/clipboard/image/nonexistent/copy-host", ""},
		// phase4.go (11)
		{http.MethodPost, "/api/office/configure", `{"enabled":false}`},
		{http.MethodPost, "/api/office/approve-device", `{"deviceId":"dev1","approved":true}`},
		{http.MethodPost, "/api/office/kick-device", `{"deviceId":"dev1"}`},
		{http.MethodPost, "/api/office/pairing-code", ""},
		{http.MethodGet, "/api/office/security-audit", ""},
		{http.MethodPost, "/api/share-links", `{"path":"doc.txt"}`},
		{http.MethodGet, "/api/share-links", ""},
		{http.MethodGet, "/api/share-links/" + created.ID, ""},
		{http.MethodPatch, "/api/share-links/" + created.ID, `{"singleUse":true}`},
		{http.MethodDelete, "/api/share-links/" + created.ID, ""},
		{http.MethodPost, "/api/share-links/" + created.ID + "/requests/req1/decision", `{"decision":"accept"}`},
		// phase5.go (3)
		{http.MethodPatch, "/api/office/room-directory/dev1", `{"isPinned":true}`},
		{http.MethodDelete, "/api/office/room-directory/dev1", ""},
		{http.MethodPost, "/api/update/check", ""},
	}

	for _, ep := range endpoints {
		for _, tokCase := range []struct {
			name  string
			token string
		}{
			{"missing", ""},
			{"invalid", "deadbeef-wrong-token"},
		} {
			var bodyReader io.Reader
			if ep.body != "" {
				bodyReader = strings.NewReader(ep.body)
			}
			req, err := http.NewRequest(ep.method, srv.URL+ep.path, bodyReader)
			if err != nil {
				t.Fatal(err)
			}
			if ep.body != "" {
				req.Header.Set("Content-Type", "application/json")
			}
			if tokCase.token != "" {
				req.Header.Set("X-AirBridge-Host-Token", tokCase.token)
			}
			res, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			res.Body.Close()
			if res.StatusCode != http.StatusForbidden {
				t.Fatalf("%s %s (%s host token): expected 403, got %d", ep.method, ep.path, tokCase.name, res.StatusCode)
			}
		}
	}

	// Verify valid host token succeeds on host-only endpoints.
	for _, tc := range []struct {
		method string
		path   string
		body   string
		want   int
	}{
		{http.MethodGet, "/api/office/security-audit", "", http.StatusOK},
		{http.MethodGet, "/api/share-links", "", http.StatusOK},
		{http.MethodGet, "/api/share-links/" + created.ID, "", http.StatusOK},
		{http.MethodPost, "/api/update/check", "", http.StatusOK},
		{http.MethodDelete, "/api/share-links/" + created.ID, "", http.StatusOK},
	} {
		res := doHostJSON(t, tc.method, srv.URL+tc.path, hostTok, tc.body)
		res.Body.Close()
		if res.StatusCode != tc.want {
			t.Fatalf("%s %s with valid host token: expected %d, got %d", tc.method, tc.path, tc.want, res.StatusCode)
		}
	}
}

func TestHostTokenEmissionRestrictedInHandleInfo(t *testing.T) {
	store, err := vault.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()

	sec := security.New()
	api := New(
		config.Config{Host: "127.0.0.1", Port: 5050, Version: "1.2.0"},
		store,
		netinfo.Info{PrimaryIP: "192.168.1.10", AllIPs: []string{"192.168.1.10"}, Hostname: "host-mac", LocalHostname: "host-mac.local"},
		Options{Security: sec},
	)

	callHandleInfo := func(headers map[string]string, remoteAddr string) map[string]any {
		req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:5050/api/info", nil)
		req.RemoteAddr = remoteAddr
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		rec := httptest.NewRecorder()
		api.handleInfo(rec, req)
		var out map[string]any
		if err := json.NewDecoder(rec.Body).Decode(&out); err != nil {
			t.Fatalf("decode info: %v", err)
		}
		return out
	}

	// Same-origin loopback emits hostToken.
	sameOrigin := callHandleInfo(map[string]string{
		"Origin":         "http://127.0.0.1:5050",
		"Sec-Fetch-Site": "same-origin",
	}, "127.0.0.1:54321")
	if sameOrigin["hostToken"] != sec.HostSecret() {
		t.Fatalf("expected hostToken for same-origin loopback, got %v", sameOrigin["hostToken"])
	}

	// Non-browser loopback (no Origin / Sec-Fetch-Site) emits hostToken.
	cliLoopback := callHandleInfo(nil, "127.0.0.1:54321")
	if cliLoopback["hostToken"] != sec.HostSecret() {
		t.Fatalf("expected hostToken for non-browser loopback, got %v", cliLoopback["hostToken"])
	}

	// Cross-site loopback must NOT emit hostToken even if handleInfo is called directly.
	crossSite := callHandleInfo(map[string]string{
		"Origin":         "https://example.invalid",
		"Sec-Fetch-Site": "cross-site",
	}, "127.0.0.1:54321")
	if _, exists := crossSite["hostToken"]; exists {
		t.Fatalf("must not emit hostToken for cross-site request, got %v", crossSite["hostToken"])
	}

	// Non-loopback peer must NOT emit hostToken.
	peer := callHandleInfo(map[string]string{
		"Origin":         "http://192.168.1.10:5050",
		"Sec-Fetch-Site": "same-origin",
	}, "192.168.1.99:54321")
	if _, exists := peer["hostToken"]; exists {
		t.Fatalf("must not emit hostToken for non-loopback peer, got %v", peer["hostToken"])
	}
}
