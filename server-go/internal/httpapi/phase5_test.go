package httpapi

import (
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/ursishant/airbridge/server-go/internal/config"
	"github.com/ursishant/airbridge/server-go/internal/netinfo"
	"github.com/ursishant/airbridge/server-go/internal/tlscert"
	"github.com/ursishant/airbridge/server-go/internal/updater"
	"github.com/ursishant/airbridge/server-go/internal/vault"
)

func TestTLSCertPersistAndServeHTTPS(t *testing.T) {
	dataDir := t.TempDir()
	b1, err := tlscert.LoadOrCreate(dataDir, "MacBook", []string{"192.168.1.42"})
	if err != nil {
		t.Fatalf("LoadOrCreate first: %v", err)
	}
	for _, fname := range []string{"ca-cert.pem", "ca-key.pem", "cert.pem", "key.pem"} {
		if _, err := os.Stat(filepath.Join(dataDir, "tls", fname)); err != nil {
			t.Fatalf("%s missing: %v", fname, err)
		}
	}
	b2, err := tlscert.LoadOrCreate(dataDir, "MacBook", []string{"192.168.1.42"})
	if err != nil {
		t.Fatalf("LoadOrCreate second: %v", err)
	}
	if b1.Fingerprint != b2.Fingerprint {
		t.Fatalf("leaf fingerprint changed on reload: %q vs %q", b1.Fingerprint, b2.Fingerprint)
	}
	if b1.CAFingerprint != b2.CAFingerprint {
		t.Fatalf("CA fingerprint changed on reload: %q vs %q", b1.CAFingerprint, b2.CAFingerprint)
	}

	// Verify Root CA persists unchanged when host LAN IP changes while leaf is regenerated
	b3, err := tlscert.LoadOrCreate(dataDir, "MacBook", []string{"192.168.1.99"})
	if err != nil {
		t.Fatalf("LoadOrCreate after IP change: %v", err)
	}
	if b3.CAFingerprint != b1.CAFingerprint {
		t.Fatalf("expected Root CA fingerprint unchanged across IP change: %q vs %q", b1.CAFingerprint, b3.CAFingerprint)
	}
	if string(b3.CACertPEM) != string(b1.CACertPEM) {
		t.Fatalf("expected Root CA PEM unchanged across IP change")
	}
	if b3.Fingerprint == b1.Fingerprint {
		t.Fatalf("expected leaf fingerprint regenerated after IP change")
	}
	if len(b3.Cert.Certificate) != 2 {
		t.Fatalf("expected leaf + Root CA chain of length 2, got %d", len(b3.Cert.Certificate))
	}

	leaf, err := x509.ParseCertificate(b3.Cert.Certificate[0])
	if err != nil {
		t.Fatalf("parse leaf cert: %v", err)
	}
	caCert, err := x509.ParseCertificate(b3.Cert.Certificate[1])
	if err != nil {
		t.Fatalf("parse CA cert: %v", err)
	}
	if !caCert.IsCA || caCert.MaxPathLen != 0 || !caCert.MaxPathLenZero {
		t.Fatalf("expected Root CA with CA:TRUE, pathlen:0, got IsCA=%v MaxPathLen=%d MaxPathLenZero=%v", caCert.IsCA, caCert.MaxPathLen, caCert.MaxPathLenZero)
	}
	if leaf.IsCA {
		t.Fatalf("expected leaf cert CA:FALSE, got IsCA=true")
	}
	if err := leaf.CheckSignatureFrom(caCert); err != nil {
		t.Fatalf("expected leaf signed by Root CA: %v", err)
	}

	hasLoopback := false
	hasLAN := false
	for _, ip := range leaf.IPAddresses {
		if ip.Equal(net.ParseIP("127.0.0.1")) {
			hasLoopback = true
		}
		if ip.Equal(net.ParseIP("192.168.1.99")) {
			hasLAN = true
		}
	}
	if !hasLoopback || !hasLAN {
		t.Fatalf("expected 127.0.0.1 and 192.168.1.99 SANs, got %v", leaf.IPAddresses)
	}

	store, err := vault.Open(t.TempDir())
	if err != nil {
		t.Fatalf("vault.Open: %v", err)
	}
	defer store.Close()

	api := New(config.Config{Version: "1.2.0", Port: 5050, DataDir: dataDir}, store, netinfo.Info{
		PrimaryIP: "192.168.1.99",
		AllIPs:    []string{"192.168.1.99"},
		Hostname:  "MacBook",
	}, Options{
		TLSCertPEM:     b3.CACertPEM,
		TLSFingerprint: b3.CAFingerprint,
		HTTPSPort:      5443,
		Updater:        updater.New("1.2.0", false),
	})

	ln, err := tls.Listen("tcp", "127.0.0.1:0", &tls.Config{
		Certificates: []tls.Certificate{b3.Cert},
		MinVersion:   tls.VersionTLS12,
	})
	if err != nil {
		t.Fatalf("tls.Listen: %v", err)
	}
	srv := &http.Server{Handler: api.Handler()}
	go func() { _ = srv.Serve(ln) }()
	defer srv.Close()

	// Trust ONLY the original Root CA from b1 — must verify the rotated leaf b3 cleanly
	pool := x509.NewCertPool()
	if !pool.AppendCertsFromPEM(b1.CACertPEM) {
		t.Fatalf("failed to load Root CA PEM into pool")
	}
	client := &http.Client{
		Transport: &http.Transport{
			TLSClientConfig: &tls.Config{RootCAs: pool},
		},
	}

	resp, err := client.Get("https://" + ln.Addr().String() + "/api/office/tls-cert")
	if err != nil {
		t.Fatalf("HTTPS GET tls-cert: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200, got %d", resp.StatusCode)
	}
	if ct := resp.Header.Get("Content-Type"); ct != "application/x-x509-ca-cert" {
		t.Fatalf("expected Content-Type application/x-x509-ca-cert, got %q", ct)
	}
	if cd := resp.Header.Get("Content-Disposition"); !strings.HasPrefix(cd, "inline") {
		t.Fatalf("expected inline Content-Disposition, got %q", cd)
	}
	if fp := resp.Header.Get("X-Certificate-SHA256"); fp != b1.CAFingerprint {
		t.Fatalf("expected X-Certificate-SHA256 %q, got %q", b1.CAFingerprint, fp)
	}
	body, _ := io.ReadAll(resp.Body)
	if !strings.Contains(string(body), "BEGIN CERTIFICATE") || strings.Contains(string(body), "PRIVATE KEY") {
		t.Fatalf("unexpected PEM cert body: %q", string(body))
	}

	mcResp, err := client.Get("https://" + ln.Addr().String() + "/api/office/tls-cert?format=mobileconfig")
	if err != nil {
		t.Fatalf("HTTPS GET mobileconfig: %v", err)
	}
	defer mcResp.Body.Close()
	if mcResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for mobileconfig, got %d", mcResp.StatusCode)
	}
	if ct := mcResp.Header.Get("Content-Type"); ct != "application/x-apple-aspen-config" {
		t.Fatalf("expected Content-Type application/x-apple-aspen-config, got %q", ct)
	}
	mcBody, _ := io.ReadAll(mcResp.Body)
	if !strings.Contains(string(mcBody), `<plist version="1.0">`) || !strings.Contains(string(mcBody), "com.apple.security.root") {
		t.Fatalf("unexpected mobileconfig plist body: %q", string(mcBody))
	}

	infoResp, err := client.Get("https://" + ln.Addr().String() + "/api/info")
	if err != nil {
		t.Fatalf("HTTPS GET info: %v", err)
	}
	defer infoResp.Body.Close()
	var info map[string]any
	if err := json.NewDecoder(infoResp.Body).Decode(&info); err != nil {
		t.Fatalf("decode info: %v", err)
	}
	if info["tlsFingerprint"] != b1.CAFingerprint {
		t.Fatalf("expected tlsFingerprint %q, got %v", b1.CAFingerprint, info["tlsFingerprint"])
	}
	if info["httpsPort"] != float64(5443) {
		t.Fatalf("expected httpsPort 5443, got %v", info["httpsPort"])
	}
	if info["httpsUrl"] != "https://192.168.1.99:5443" {
		t.Fatalf("expected httpsUrl, got %v", info["httpsUrl"])
	}
}

func TestTLSCertAccessibleBeforeOfficePIN(t *testing.T) {
	store, err := vault.Open(t.TempDir())
	if err != nil {
		t.Fatalf("vault.Open: %v", err)
	}
	defer store.Close()

	dataDir := t.TempDir()
	b, err := tlscert.LoadOrCreate(dataDir, "Host", []string{"192.168.1.10"})
	if err != nil {
		t.Fatalf("LoadOrCreate: %v", err)
	}

	api := New(config.Config{Version: "1.2.0", Port: 5050, DataDir: dataDir}, store, netinfo.Info{
		PrimaryIP: "192.168.1.10",
		Hostname:  "Host",
	}, Options{
		TLSCertPEM:     b.CACertPEM,
		TLSFingerprint: b.CAFingerprint,
		HTTPSPort:      5443,
	})
	api.sec.ConfigureOffice(true, false, "123456")

	for _, tc := range []struct {
		url string
		ct  string
	}{
		{"http://127.0.0.1:5050/api/office/tls-cert", "application/x-x509-ca-cert"},
		{"http://127.0.0.1:5050/api/office/tls-cert?format=mobileconfig", "application/x-apple-aspen-config"},
		{"http://127.0.0.1:5050/api/office/tls-cert.mobileconfig", "application/x-apple-aspen-config"},
	} {
		req := httptest.NewRequest(http.MethodGet, tc.url, nil)
		req.Header.Set("X-Airbridge-Simulated-Peer", "1")
		req.RemoteAddr = "192.168.1.25:5555"
		rec := httptest.NewRecorder()
		api.Handler().ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("%s: expected accessible before PIN auth, got %d", tc.url, rec.Code)
		}
		if ct := rec.Header().Get("Content-Type"); ct != tc.ct {
			t.Fatalf("%s: expected Content-Type %q, got %q", tc.url, tc.ct, ct)
		}
		if strings.Contains(rec.Body.String(), "PRIVATE KEY") {
			t.Fatalf("%s: response leaked private key", tc.url)
		}
	}

	updReq := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:5050/api/update/check", nil)
	updReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
	updReq.RemoteAddr = "192.168.1.25:5555"
	updRec := httptest.NewRecorder()
	api.Handler().ServeHTTP(updRec, updReq)
	if updRec.Code != http.StatusUnauthorized {
		t.Fatalf("expected update/check rejected for unauthed peer, got %d", updRec.Code)
	}
}

func TestEmbeddedStaticSPAAndDotfileBlock(t *testing.T) {
	store, err := vault.Open(t.TempDir())
	if err != nil {
		t.Fatalf("vault.Open: %v", err)
	}
	defer store.Close()

	memFS := fstest.MapFS{
		"index.html":          {Data: []byte("<html><body>SPA</body></html>")},
		"assets/app-abc.js":   {Data: []byte("console.log('ok')")},
		"sw.js":               {Data: []byte("// sw")},
		".env":                {Data: []byte("SECRET=1")},
		"nested/.secret/file": {Data: []byte("nope")},
	}
	api := New(config.Config{Version: "1.2.0", Port: 5050}, store, netinfo.Info{PrimaryIP: "127.0.0.1"}, Options{
		EmbedFS: memFS,
	})

	cases := []struct {
		path   string
		status int
		cache  string
		body   string
	}{
		{"/", http.StatusOK, "no-cache", "SPA"},
		{"/join", http.StatusOK, "no-cache", "SPA"},
		{"/assets/app-abc.js", http.StatusOK, "public, max-age=31536000, immutable", "console.log"},
		{"/sw.js", http.StatusOK, "no-cache", "// sw"},
		{"/.env", http.StatusNotFound, "", ""},
		{"/nested/.secret/file", http.StatusNotFound, "", ""},
	}
	for _, tc := range cases {
		req := httptest.NewRequest(http.MethodGet, tc.path, nil)
		rec := httptest.NewRecorder()
		api.Handler().ServeHTTP(rec, req)
		if rec.Code != tc.status {
			t.Fatalf("%s: expected status %d, got %d", tc.path, tc.status, rec.Code)
		}
		if tc.cache != "" && rec.Header().Get("Cache-Control") != tc.cache {
			t.Fatalf("%s: expected Cache-Control %q, got %q", tc.path, tc.cache, rec.Header().Get("Cache-Control"))
		}
		if tc.body != "" && !strings.Contains(rec.Body.String(), tc.body) {
			t.Fatalf("%s: expected body containing %q, got %q", tc.path, tc.body, rec.Body.String())
		}
	}
}

func TestRoomDirectoryParityAndWSQueryID(t *testing.T) {
	store, err := vault.Open(t.TempDir())
	if err != nil {
		t.Fatalf("vault.Open: %v", err)
	}
	defer store.Close()

	api := New(config.Config{Version: "1.2.0", Port: 5050, DataDir: t.TempDir()}, store, netinfo.Info{
		PrimaryIP: "127.0.0.1",
		Hostname:  "MacBook",
	})
	api.sec.ConfigureOffice(true, false, "123456")

	ts := httptest.NewServer(api.Handler())
	defer ts.Close()

	infoRes, err := http.Get(ts.URL + "/api/info")
	if err != nil {
		t.Fatal(err)
	}
	var infoBody struct {
		DeviceID string `json:"deviceId"`
	}
	_ = json.NewDecoder(infoRes.Body).Decode(&infoBody)
	infoCookies := infoRes.Cookies()
	infoRes.Body.Close()
	if infoBody.DeviceID == "" || len(infoCookies) == 0 {
		t.Fatalf("expected /api/info to issue deviceId and signed cookie, got %q cookies=%d", infoBody.DeviceID, len(infoCookies))
	}

	ws := dialTestWSWithCookies(t, ts.URL, "?id=dev_spoofed&name=MacBook", infoCookies)
	initMsg := ws.readJSON(t)
	if initMsg["clientId"] != infoBody.DeviceID {
		t.Fatalf("expected clientId %q from signed cookie (ignoring ?id=), got %v", infoBody.DeviceID, initMsg["clientId"])
	}
	offSec, _ := initMsg["officeSecurity"].(map[string]any)
	if offSec == nil || offSec["enabled"] != true {
		t.Fatalf("expected init officeSecurity.enabled=true, got %v", initMsg["officeSecurity"])
	}
	dirRaw, _ := initMsg["roomDirectory"].([]any)
	if len(dirRaw) != 1 {
		t.Fatalf("expected 1 roomDirectory entry, got %v", dirRaw)
	}
	entry, _ := dirRaw[0].(map[string]any)
	if entry["deviceId"] != infoBody.DeviceID || entry["isOnline"] != true {
		t.Fatalf("expected deviceId=%s and isOnline=true, got %v", infoBody.DeviceID, entry)
	}

	hostTok := api.sec.HostSecret()
	patchReq, _ := http.NewRequest(http.MethodPatch, ts.URL+"/api/office/room-directory/"+infoBody.DeviceID, strings.NewReader(`{"roomAlias":"Studio Mac","isPinned":true}`))
	patchReq.Header.Set("Content-Type", "application/json")
	patchReq.Header.Set("X-AirBridge-Host-Token", hostTok)
	resp, err := http.DefaultClient.Do(patchReq)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PATCH room-directory expected 200, got %d", resp.StatusCode)
	}
	var patchBody struct {
		Entry struct {
			RoomAlias string `json:"roomAlias"`
			IsPinned  bool   `json:"isPinned"`
			IsOnline  bool   `json:"isOnline"`
		} `json:"entry"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&patchBody); err != nil {
		t.Fatal(err)
	}
	if patchBody.Entry.RoomAlias != "Studio Mac" || !patchBody.Entry.IsPinned || !patchBody.Entry.IsOnline {
		t.Fatalf("unexpected PATCH entry: %+v", patchBody.Entry)
	}

	delReq, _ := http.NewRequest(http.MethodDelete, ts.URL+"/api/office/room-directory/"+infoBody.DeviceID, nil)
	delReq.Header.Set("X-AirBridge-Host-Token", hostTok)
	delResp, err := http.DefaultClient.Do(delReq)
	if err != nil {
		t.Fatal(err)
	}
	defer delResp.Body.Close()
	if delResp.StatusCode != http.StatusOK {
		t.Fatalf("DELETE room-directory expected 200, got %d", delResp.StatusCode)
	}
}

func TestUploadPreflightNestedPathsSnapAndUnmatchedAPI404(t *testing.T) {
	uploadsDir := t.TempDir()
	store, err := vault.Open(uploadsDir)
	if err != nil {
		t.Fatalf("vault.Open: %v", err)
	}
	defer store.Close()

	api := New(config.Config{Version: "1.2.0", Port: 5050, DataDir: t.TempDir()}, store, netinfo.Info{PrimaryIP: "127.0.0.1"})

	// 1. Unmatched POST /api/... returns 501 FEATURE_UNAVAILABLE (not 405 from GET / fallback).
	missReq := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:5050/api/does-not-exist", nil)
	missRec := httptest.NewRecorder()
	api.Handler().ServeHTTP(missRec, missReq)
	if missRec.Code != http.StatusNotImplemented {
		t.Fatalf("expected 501 for unmatched POST /api/, got %d", missRec.Code)
	}
	var missResp map[string]string
	if err := json.NewDecoder(missRec.Body).Decode(&missResp); err != nil {
		t.Fatalf("decode unmatched /api/ response: %v", err)
	}
	if missResp["code"] != "FEATURE_UNAVAILABLE" {
		t.Fatalf("expected FEATURE_UNAVAILABLE code, got %#v", missResp)
	}

	// 2. Upload preflight returns approved + collisionCount.
	pfReq := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:5050/api/upload-preflight", strings.NewReader(`{"sender":"Mac","files":[{"relativePath":"100 Days challenge/Day 89/notes.txt","name":"notes.txt","size":12}]}`))
	pfReq.Header.Set("Content-Type", "application/json")
	pfRec := httptest.NewRecorder()
	api.Handler().ServeHTTP(pfRec, pfReq)
	if pfRec.Code != http.StatusOK {
		t.Fatalf("expected 200 from upload-preflight, got %d: %s", pfRec.Code, pfRec.Body.String())
	}
	var pfResp struct {
		Status         string `json:"status"`
		CollisionCount int    `json:"collisionCount"`
	}
	if err := json.NewDecoder(pfRec.Body).Decode(&pfResp); err != nil {
		t.Fatal(err)
	}
	if pfResp.Status != "approved" || pfResp.CollisionCount != 0 {
		t.Fatalf("unexpected preflight response: %+v", pfResp)
	}

	// 3. Nested folder upload preserves directory structure via paths JSON field.
	boundary := "abtestbound"
	mpBody := "--" + boundary + "\r\n" +
		"Content-Disposition: form-data; name=\"paths\"\r\n\r\n" +
		"[\"100 Days challenge/Day 89/notes.txt\"]\r\n" +
		"--" + boundary + "\r\n" +
		"Content-Disposition: form-data; name=\"files\"; filename=\"notes.txt\"\r\n" +
		"Content-Type: text/plain\r\n\r\n" +
		"nested-hello\r\n" +
		"--" + boundary + "--\r\n"
	upReq := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:5050/api/upload", strings.NewReader(mpBody))
	upReq.Header.Set("Content-Type", "multipart/form-data; boundary="+boundary)
	upRec := httptest.NewRecorder()
	api.Handler().ServeHTTP(upRec, upReq)
	if upRec.Code != http.StatusOK {
		t.Fatalf("nested upload failed %d: %s", upRec.Code, upRec.Body.String())
	}
	gotBytes, err := os.ReadFile(filepath.Join(uploadsDir, "100 Days challenge", "Day 89", "notes.txt"))
	if err != nil || string(gotBytes) != "nested-hello" {
		t.Fatalf("expected nested file with nested-hello, got %q (err=%v)", gotBytes, err)
	}

	// 4. Preflight now detects the collision.
	pfReq2 := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:5050/api/upload-preflight", strings.NewReader(`{"sender":"Mac","files":[{"relativePath":"100 Days challenge/Day 89/notes.txt","name":"notes.txt","size":12}]}`))
	pfReq2.Header.Set("Content-Type", "application/json")
	pfRec2 := httptest.NewRecorder()
	api.Handler().ServeHTTP(pfRec2, pfReq2)
	var pfResp2 struct {
		CollisionCount int `json:"collisionCount"`
	}
	_ = json.NewDecoder(pfRec2.Body).Decode(&pfResp2)
	if pfResp2.CollisionCount != 1 {
		t.Fatalf("expected collisionCount=1, got %d", pfResp2.CollisionCount)
	}

	// 5. /api/upload-snap works.
	snapBody := "--" + boundary + "\r\n" +
		"Content-Disposition: form-data; name=\"file\"; filename=\"snap.jpg\"\r\n" +
		"Content-Type: image/jpeg\r\n\r\n" +
		"SNAPDATA\r\n" +
		"--" + boundary + "--\r\n"
	snapReq := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:5050/api/upload-snap", strings.NewReader(snapBody))
	snapReq.Header.Set("Content-Type", "multipart/form-data; boundary="+boundary)
	snapRec := httptest.NewRecorder()
	api.Handler().ServeHTTP(snapRec, snapReq)
	if snapRec.Code != http.StatusOK {
		t.Fatalf("upload-snap failed %d: %s", snapRec.Code, snapRec.Body.String())
	}
}

func TestStaticServingDiskAndEmbeddedParity(t *testing.T) {
	store, err := vault.Open(t.TempDir())
	if err != nil {
		t.Fatalf("vault.Open: %v", err)
	}
	defer store.Close()

	files := map[string]string{
		"index.html":          "<html><body>SPA</body></html>",
		"assets/app-abc.js":   "console.log('ok')",
		"sw.js":               "// sw",
		".env":                "SECRET=1",
		"nested/.secret/file": "nope",
	}

	// Build disk publicDir matching the embedded fixture.
	pubDir := t.TempDir()
	for rel, content := range files {
		full := filepath.Join(pubDir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	// Add a symlink pointing outside pubDir to verify os.OpenRoot confinement.
	outsideDir := t.TempDir()
	outsideSecret := filepath.Join(outsideDir, "outside.txt")
	if err := os.WriteFile(outsideSecret, []byte("TOP-SECRET-OUTSIDE"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outsideSecret, filepath.Join(pubDir, "escape.txt")); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}

	memFS := fstest.MapFS{}
	for rel, content := range files {
		memFS[rel] = &fstest.MapFile{Data: []byte(content)}
	}

	diskAPI := New(config.Config{Version: "1.2.0", Port: 5050, PublicDir: pubDir}, store, netinfo.Info{PrimaryIP: "127.0.0.1"})
	embedAPI := New(config.Config{Version: "1.2.0", Port: 5050}, store, netinfo.Info{PrimaryIP: "127.0.0.1"}, Options{
		EmbedFS: memFS,
	})

	cases := []struct {
		path   string
		status int
		cache  string
		body   string
	}{
		{"/", http.StatusOK, "no-cache", "SPA"},
		{"/index.html", http.StatusOK, "no-cache", "SPA"},
		{"/join", http.StatusOK, "no-cache", "SPA"},
		{"/assets/app-abc.js", http.StatusOK, "public, max-age=31536000, immutable", "console.log"},
		{"/sw.js", http.StatusOK, "no-cache", "// sw"},
		{"/.env", http.StatusNotFound, "", ""},
		{"/nested/.secret/file", http.StatusNotFound, "", ""},
	}

	modes := []struct {
		name string
		h    http.Handler
	}{
		{"disk", diskAPI.Handler()},
		{"embedded", embedAPI.Handler()},
	}

	for _, mode := range modes {
		for _, tc := range cases {
			req := httptest.NewRequest(http.MethodGet, tc.path, nil)
			rec := httptest.NewRecorder()
			mode.h.ServeHTTP(rec, req)
			if rec.Code != tc.status {
				t.Fatalf("%s %s: expected status %d, got %d", mode.name, tc.path, tc.status, rec.Code)
			}
			if tc.cache != "" && rec.Header().Get("Cache-Control") != tc.cache {
				t.Fatalf("%s %s: expected Cache-Control %q, got %q", mode.name, tc.path, tc.cache, rec.Header().Get("Cache-Control"))
			}
			if tc.body != "" && !strings.Contains(rec.Body.String(), tc.body) {
				t.Fatalf("%s %s: expected body containing %q, got %q", mode.name, tc.path, tc.body, rec.Body.String())
			}
		}
	}

	// Disk symlink escape must never leak outside file content.
	escReq := httptest.NewRequest(http.MethodGet, "/escape.txt", nil)
	escRec := httptest.NewRecorder()
	diskAPI.Handler().ServeHTTP(escRec, escReq)
	if strings.Contains(escRec.Body.String(), "TOP-SECRET-OUTSIDE") {
		t.Fatalf("symlink escape leaked outside file content")
	}

	// Missing index.html: disk mode returns 404, embedded mode serves placeholder HTML.
	emptyPubDir := t.TempDir()
	missingDiskAPI := New(config.Config{Version: "1.2.0", Port: 5050, PublicDir: emptyPubDir}, store, netinfo.Info{PrimaryIP: "127.0.0.1"})
	missingDiskRec := httptest.NewRecorder()
	missingDiskAPI.Handler().ServeHTTP(missingDiskRec, httptest.NewRequest(http.MethodGet, "/", nil))
	if missingDiskRec.Code != http.StatusNotFound {
		t.Fatalf("missing index.html in disk mode: expected 404, got %d", missingDiskRec.Code)
	}

	missingEmbedAPI := New(config.Config{Version: "1.2.0", Port: 5050}, store, netinfo.Info{PrimaryIP: "127.0.0.1"}, Options{
		EmbedFS: fstest.MapFS{},
	})
	missingEmbedRec := httptest.NewRecorder()
	missingEmbedAPI.Handler().ServeHTTP(missingEmbedRec, httptest.NewRequest(http.MethodGet, "/", nil))
	if missingEmbedRec.Code != http.StatusOK || !strings.Contains(missingEmbedRec.Body.String(), "AirBridge Go Server") {
		t.Fatalf("missing index.html in embedded mode: expected 200 placeholder, got %d %q", missingEmbedRec.Code, missingEmbedRec.Body.String())
	}
}
