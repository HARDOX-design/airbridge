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
	"time"

	"github.com/ursishant/airbridge/server-go/internal/clipimg"
	"github.com/ursishant/airbridge/server-go/internal/config"
	"github.com/ursishant/airbridge/server-go/internal/hub"
	"github.com/ursishant/airbridge/server-go/internal/netinfo"
	"github.com/ursishant/airbridge/server-go/internal/security"
	"github.com/ursishant/airbridge/server-go/internal/share"
	"github.com/ursishant/airbridge/server-go/internal/state"
	"github.com/ursishant/airbridge/server-go/internal/uploads"
	"github.com/ursishant/airbridge/server-go/internal/vault"
)

func newShortcutTestServer(t *testing.T) (*httptest.Server, string, *state.Store, *security.Manager) {
	t.Helper()
	base := t.TempDir()
	upDir := filepath.Join(base, "uploads")
	dataDir := filepath.Join(base, "data")
	store, err := vault.Open(upDir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	cs, err := clipimg.Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cs.Close() })
	mgr, err := uploads.Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = mgr.Close() })
	st := state.New()
	sec := security.New()
	sh := share.New()
	hb := hub.New(st, cs)
	cfg := config.Config{Host: "127.0.0.1", Port: 5050, UploadsDir: upDir, DataDir: dataDir, Version: "2.0.0"}
	info := netinfo.Info{PrimaryIP: "192.168.1.10", AllIPs: []string{"192.168.1.10"}, Hostname: "host-mac", LocalHostname: "host-mac.local", OSDisplay: "macOS", IsMac: true}
	srv := httptest.NewServer(New(cfg, store, info, Options{State: st, Clips: cs, Hub: hb, Uploads: mgr, Security: sec, Shares: sh}).Handler())
	t.Cleanup(srv.Close)
	return srv, upDir, st, sec
}

func TestShortcutEndpointsAuthUploadsAndScoping(t *testing.T) {
	srv, upDir, st, sec := newShortcutTestServer(t)
	hostTok := sec.HostSecret()

	// 1. /api/info exposes iosShortcutShare: true.
	infoRes, err := http.Get(srv.URL + "/api/info")
	if err != nil {
		t.Fatal(err)
	}
	var infoBody struct {
		Capabilities map[string]any `json:"capabilities"`
	}
	if err := json.NewDecoder(infoRes.Body).Decode(&infoBody); err != nil {
		t.Fatal(err)
	}
	infoRes.Body.Close()
	if infoBody.Capabilities["iosShortcutShare"] != true {
		t.Fatalf("expected capabilities.iosShortcutShare == true, got %#v", infoBody.Capabilities["iosShortcutShare"])
	}

	// 2. Enable Office Security with PIN + approval.
	cfgRes := doHostJSON(t, http.MethodPost, srv.URL+"/api/office/configure", hostTok, `{"enabled":true,"requireApproval":true,"pin":"4829"}`)
	cfgRes.Body.Close()
	if cfgRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 configure, got %d", cfgRes.StatusCode)
	}

	// 3. Unauthenticated peer cannot mint shortcut token on either route.
	for _, ep := range []string{"/api/shortcut-token", "/api/office/shortcut-token"} {
		req, _ := http.NewRequest(http.MethodPost, srv.URL+ep, strings.NewReader(`{}`))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Airbridge-Simulated-Peer", "1")
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode != http.StatusUnauthorized {
			t.Fatalf("expected 401 on unauth %s, got %d", ep, res.StatusCode)
		}
	}

	// 4. Peer verifies PIN -> pending approval, then host approves.
	verifyReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/office/verify-pin", strings.NewReader(`{"pin":"4829","deviceName":"iPhone"}`))
	verifyReq.Header.Set("Content-Type", "application/json")
	verifyReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
	verifyRes, err := http.DefaultClient.Do(verifyReq)
	if err != nil {
		t.Fatal(err)
	}
	var verifyBody struct {
		DeviceID string `json:"deviceId"`
		Token    string `json:"token"`
	}
	_ = json.NewDecoder(verifyRes.Body).Decode(&verifyBody)
	verifyRes.Body.Close()
	if verifyRes.StatusCode != http.StatusAccepted || verifyBody.DeviceID == "" || verifyBody.Token == "" {
		t.Fatalf("expected 202 pending verify-pin, got %d %+v", verifyRes.StatusCode, verifyBody)
	}

	// Pending peer still cannot mint shortcut token.
	pendMintReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/shortcut-token", strings.NewReader(`{}`))
	pendMintReq.Header.Set("Content-Type", "application/json")
	pendMintReq.Header.Set("Authorization", "Bearer "+verifyBody.Token)
	pendMintReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
	pendMintRes, err := http.DefaultClient.Do(pendMintReq)
	if err != nil {
		t.Fatal(err)
	}
	pendMintRes.Body.Close()
	if pendMintRes.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for pending peer mint, got %d", pendMintRes.StatusCode)
	}

	// Host approves peer.
	appRes := doHostJSON(t, http.MethodPost, srv.URL+"/api/office/approve-device", hostTok, `{"deviceId":"`+verifyBody.DeviceID+`","approve":true}`)
	appRes.Body.Close()
	if appRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 approve-device, got %d", appRes.StatusCode)
	}

	// Approved peer mints shortcut token via both /api/shortcut-token and /api/office/shortcut-token.
	var shortcutTok string
	for _, ep := range []string{"/api/shortcut-token", "/api/office/shortcut-token"} {
		mintReq, _ := http.NewRequest(http.MethodPost, srv.URL+ep, strings.NewReader(`{}`))
		mintReq.Header.Set("Content-Type", "application/json")
		mintReq.Header.Set("Authorization", "Bearer "+verifyBody.Token)
		mintReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
		mintRes, err := http.DefaultClient.Do(mintReq)
		if err != nil {
			t.Fatal(err)
		}
		var mintBody struct {
			Success     bool   `json:"success"`
			Token       string `json:"token"`
			ExpiresInMs int64  `json:"expiresInMs"`
		}
		_ = json.NewDecoder(mintRes.Body).Decode(&mintBody)
		mintRes.Body.Close()
		if mintRes.StatusCode != http.StatusOK || !mintBody.Success || mintBody.Token == "" || mintBody.ExpiresInMs != security.ShortcutTokenTTL.Milliseconds() {
			t.Fatalf("unexpected %s response: status=%d body=%+v", ep, mintRes.StatusCode, mintBody)
		}
		shortcutTok = mintBody.Token
	}

	// 5. Shortcut token MUST be rejected on other API endpoints (GET /api/files, POST /api/upload, POST /api/shortcut-token).
	for _, tc := range []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/api/files"},
		{http.MethodPost, "/api/upload"},
		{http.MethodPost, "/api/shortcut-token"},
	} {
		req, _ := http.NewRequest(tc.method, srv.URL+tc.path, nil)
		req.Header.Set("X-AirBridge-Shortcut-Token", shortcutTok)
		req.Header.Set("X-Airbridge-Simulated-Peer", "1")
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode != http.StatusUnauthorized {
			t.Fatalf("expected 401 when sending shortcut token to %s %s, got %d", tc.method, tc.path, res.StatusCode)
		}
	}

	// 6. POST /api/shortcut-share with JSON text/URL payload returns deepLink.
	textReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/shortcut-share", strings.NewReader(`{"title":"Article","text":"Read later","url":"https://example.com/post"}`))
	textReq.Header.Set("Content-Type", "application/json")
	textReq.Header.Set("X-AirBridge-Shortcut-Token", shortcutTok)
	textReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
	textRes, err := http.DefaultClient.Do(textReq)
	if err != nil {
		t.Fatal(err)
	}
	var textBody struct {
		Success  bool   `json:"success"`
		Kind     string `json:"kind"`
		Title    string `json:"title"`
		Text     string `json:"text"`
		URL      string `json:"url"`
		DeepLink string `json:"deepLink"`
	}
	_ = json.NewDecoder(textRes.Body).Decode(&textBody)
	textRes.Body.Close()
	if textRes.StatusCode != http.StatusOK || !textBody.Success || textBody.Kind != "text" || !strings.Contains(textBody.DeepLink, "share_target=text") {
		t.Fatalf("unexpected text shortcut-share response: status=%d body=%+v", textRes.StatusCode, textBody)
	}

	// 7. POST /api/shortcut-share with multipart files (both "files" and "file" form fields).
	var mpBuf bytes.Buffer
	mw := multipart.NewWriter(&mpBuf)
	fw1, _ := mw.CreateFormFile("files", "photo1.txt")
	_, _ = io.WriteString(fw1, "hello from files field")
	fw2, _ := mw.CreateFormFile("file", "photo2.txt")
	_, _ = io.WriteString(fw2, "hello from file field")
	_ = mw.WriteField("sender", "iPhone Shortcut")
	_ = mw.Close()

	fileReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/shortcut-share", &mpBuf)
	fileReq.Header.Set("Content-Type", mw.FormDataContentType())
	fileReq.Header.Set("X-AirBridge-Shortcut-Token", shortcutTok)
	fileReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
	fileRes, err := http.DefaultClient.Do(fileReq)
	if err != nil {
		t.Fatal(err)
	}
	var fileBody struct {
		Success       bool                   `json:"success"`
		Kind          string                 `json:"kind"`
		UploadedCount int                    `json:"uploadedCount"`
		Files         []shortcutUploadedFile `json:"files"`
		DeepLink      string                 `json:"deepLink"`
	}
	_ = json.NewDecoder(fileRes.Body).Decode(&fileBody)
	fileRes.Body.Close()
	if fileRes.StatusCode != http.StatusOK || !fileBody.Success || fileBody.Kind != "files" || fileBody.UploadedCount != 2 || len(fileBody.Files) != 2 {
		t.Fatalf("unexpected file shortcut-share response: status=%d body=%+v", fileRes.StatusCode, fileBody)
	}
	if !strings.Contains(fileBody.DeepLink, "share_target=files") || !strings.Contains(fileBody.DeepLink, "shortcut_uploaded=2") {
		t.Fatalf("unexpected file deepLink: %s", fileBody.DeepLink)
	}
	if data, err := os.ReadFile(filepath.Join(upDir, "photo1.txt")); err != nil || string(data) != "hello from files field" {
		t.Fatalf("expected photo1.txt saved, err=%v data=%q", err, string(data))
	}
	if data, err := os.ReadFile(filepath.Join(upDir, "photo2.txt")); err != nil || string(data) != "hello from file field" {
		t.Fatalf("expected photo2.txt saved, err=%v data=%q", err, string(data))
	}

	// 8. Empty payload returns 400.
	emptyReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/shortcut-share", strings.NewReader(`{}`))
	emptyReq.Header.Set("Content-Type", "application/json")
	emptyReq.Header.Set("X-AirBridge-Shortcut-Token", shortcutTok)
	emptyReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
	emptyRes, err := http.DefaultClient.Do(emptyReq)
	if err != nil {
		t.Fatal(err)
	}
	emptyRes.Body.Close()
	if emptyRes.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for empty shortcut-share payload, got %d", emptyRes.StatusCode)
	}

	// 9. Cross-site check is enforced on POST /api/shortcut-share.
	xsiteReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/shortcut-share", strings.NewReader(`{"text":"x"}`))
	xsiteReq.Header.Set("Content-Type", "application/json")
	xsiteReq.Header.Set("X-AirBridge-Shortcut-Token", shortcutTok)
	xsiteReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
	xsiteReq.Header.Set("Sec-Fetch-Site", "cross-site")
	xsiteRes, err := http.DefaultClient.Do(xsiteReq)
	if err != nil {
		t.Fatal(err)
	}
	xsiteRes.Body.Close()
	if xsiteRes.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for cross-site shortcut-share, got %d", xsiteRes.StatusCode)
	}

	// 10. Upload permission (AllowUploads: false) is enforced for non-host peer.
	cur := st.RoomSettings()
	cur.AllowUploads = false
	st.SetRoomSettings(cur)
	disReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/shortcut-share", strings.NewReader(`{"text":"blocked"}`))
	disReq.Header.Set("Content-Type", "application/json")
	disReq.Header.Set("X-AirBridge-Shortcut-Token", shortcutTok)
	disReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
	disRes, err := http.DefaultClient.Do(disReq)
	if err != nil {
		t.Fatal(err)
	}
	disRes.Body.Close()
	if disRes.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 when AllowUploads is false, got %d", disRes.StatusCode)
	}
	cur.AllowUploads = true
	st.SetRoomSettings(cur)

	// 11. Wrong-IP, expired, unapproved, and revoked tokens are rejected with 401.
	wrongIPTok := sec.IssueShortcutToken("10.0.0.99", verifyBody.DeviceID, true, time.Hour)
	expiredTok := sec.IssueShortcutToken("127.0.0.1", verifyBody.DeviceID, true, time.Nanosecond)
	time.Sleep(2 * time.Millisecond)
	unapprovedTok := sec.IssueShortcutToken("127.0.0.1", "dev_unapproved", false, time.Hour)

	for name, badTok := range map[string]string{
		"wrongIP":    wrongIPTok,
		"expired":    expiredTok,
		"unapproved": unapprovedTok,
	} {
		req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/shortcut-share", strings.NewReader(`{"text":"nope"}`))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-AirBridge-Shortcut-Token", badTok)
		req.Header.Set("X-Airbridge-Simulated-Peer", "1")
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode != http.StatusUnauthorized && res.StatusCode != http.StatusForbidden {
			t.Fatalf("expected 401/403 for %s shortcut token, got %d", name, res.StatusCode)
		}
	}

	// Revoking the device immediately rejects its previously valid shortcut token.
	sec.RevokeDevice(verifyBody.DeviceID)
	revReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/shortcut-share", strings.NewReader(`{"text":"after revoke"}`))
	revReq.Header.Set("Content-Type", "application/json")
	revReq.Header.Set("X-AirBridge-Shortcut-Token", shortcutTok)
	revReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
	revRes, err := http.DefaultClient.Do(revReq)
	if err != nil {
		t.Fatal(err)
	}
	revRes.Body.Close()
	if revRes.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 after device revocation, got %d", revRes.StatusCode)
	}
}
