package httpapi

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/clipimg"
	"github.com/ursishant/airbridge/server-go/internal/config"
	"github.com/ursishant/airbridge/server-go/internal/hub"
	"github.com/ursishant/airbridge/server-go/internal/netinfo"
	"github.com/ursishant/airbridge/server-go/internal/security"
	"github.com/ursishant/airbridge/server-go/internal/state"
	"github.com/ursishant/airbridge/server-go/internal/uploads"
	"github.com/ursishant/airbridge/server-go/internal/vault"
)

func newTargetedTestServer(t *testing.T) (*httptest.Server, string, *security.Manager, *atomic.Int32) {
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
	hb := hub.New(st, cs)
	sec := security.New()
	var persistCount atomic.Int32
	cfg := config.Config{Host: "127.0.0.1", Port: 5050, UploadsDir: upDir, DataDir: dataDir, Version: "1.2.0"}
	info := netinfo.Info{PrimaryIP: "192.168.1.10", AllIPs: []string{"192.168.1.10"}, Hostname: "host-mac", LocalHostname: "host-mac.local", OSDisplay: "macOS", IsMac: true}
	srv := httptest.NewServer(New(cfg, store, info, Options{
		State:         st,
		Clips:         cs,
		Hub:           hb,
		Uploads:       mgr,
		Security:      sec,
		OnStateChange: func() { persistCount.Add(1) },
	}).Handler())
	t.Cleanup(srv.Close)
	return srv, upDir, sec, &persistCount
}

func doPeerRequest(t *testing.T, sec *security.Manager, method, url, devID, body string) *http.Response {
	t.Helper()
	var reader io.Reader
	if body != "" {
		reader = strings.NewReader(body)
	}
	req, err := http.NewRequest(method, url, reader)
	if err != nil {
		t.Fatal(err)
	}
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	if devID != "" {
		req.Header.Set("X-Airbridge-Simulated-Peer", "1")
		req.AddCookie(&http.Cookie{Name: security.DeviceCookieName, Value: sec.SignDeviceToken(devID)})
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	return res
}

func readZipNames(t *testing.T, res *http.Response) []string {
	t.Helper()
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(res.Body)
		t.Fatalf("expected 200 zip, got %d: %s", res.StatusCode, string(b))
	}
	b, err := io.ReadAll(res.Body)
	if err != nil {
		t.Fatal(err)
	}
	zr, err := zip.NewReader(bytes.NewReader(b), int64(len(b)))
	if err != nil {
		t.Fatalf("invalid zip: %v", err)
	}
	names := make([]string, 0, len(zr.File))
	for _, f := range zr.File {
		names = append(names, f.Name)
	}
	return names
}

func TestTargetedFileAccessControlsAcrossVaultHandlers(t *testing.T) {
	srv, upDir, sec, _ := newTargetedTestServer(t)

	_ = os.WriteFile(filepath.Join(upDir, "public.txt"), []byte("public"), 0o644)
	_ = os.WriteFile(filepath.Join(upDir, "secret.txt"), []byte("top-secret"), 0o644)
	_ = os.WriteFile(filepath.Join(upDir, "expired.txt"), []byte("old-secret"), 0o644)
	_ = os.WriteFile(filepath.Join(upDir, "exhausted.txt"), []byte("used-up"), 0o644)
	_ = os.MkdirAll(filepath.Join(upDir, "mixed"), 0o755)
	_ = os.WriteFile(filepath.Join(upDir, "mixed", "open.txt"), []byte("open"), 0o644)
	_ = os.WriteFile(filepath.Join(upDir, "mixed", "private.txt"), []byte("priv12345"), 0o644)
	_ = os.MkdirAll(filepath.Join(upDir, "secret_only"), 0o755)
	_ = os.WriteFile(filepath.Join(upDir, "secret_only", "hidden.txt"), []byte("only-allowed"), 0o644)

	maxOne := 1
	sec.SetTargetedFile("secret.txt", security.TargetedMeta{
		RecipientIDs: []string{"dev_allowed"},
		ExpiresAt:    time.Now().Add(time.Hour).UnixMilli(),
	})
	sec.SetTargetedFile("expired.txt", security.TargetedMeta{
		RecipientIDs: []string{"dev_allowed"},
		ExpiresAt:    1000,
	})
	sec.SetTargetedFile("exhausted.txt", security.TargetedMeta{
		RecipientIDs:  []string{"dev_allowed"},
		MaxDownloads:  &maxOne,
		DownloadCount: 1,
	})
	sec.SetTargetedFile("mixed/private.txt", security.TargetedMeta{
		RecipientIDs: []string{"dev_allowed"},
	})
	sec.SetTargetedFile("secret_only/hidden.txt", security.TargetedMeta{
		RecipientIDs: []string{"dev_allowed"},
	})

	// 1. Direct serve handlers: /api/files/, /api/files-ranged/, /api/files-raw/
	for _, prefix := range []string{"/api/files/", "/api/files-ranged/", "/api/files-raw/"} {
		for _, tc := range []struct {
			name   string
			path   string
			devID  string
			status int
		}{
			{"unauth_secret", "secret.txt", "dev_unauthorized", http.StatusForbidden},
			{"unauth_path_variant", "mixed//private.txt", "dev_unauthorized", http.StatusForbidden},
			{"allowed_expired", "expired.txt", "dev_allowed", http.StatusForbidden},
			{"allowed_exhausted", "exhausted.txt", "dev_allowed", http.StatusForbidden},
			{"allowed_secret", "secret.txt", "dev_allowed", http.StatusOK},
			{"unauth_public", "public.txt", "dev_unauthorized", http.StatusOK},
			{"host_secret", "secret.txt", "", http.StatusOK},
			{"host_expired", "expired.txt", "", http.StatusOK},
			{"host_exhausted", "exhausted.txt", "", http.StatusOK},
		} {
			res := doPeerRequest(t, sec, http.MethodGet, srv.URL+prefix+tc.path, tc.devID, "")
			res.Body.Close()
			if res.StatusCode != tc.status {
				t.Fatalf("%s%s (%s): expected %d, got %d", prefix, tc.path, tc.name, tc.status, res.StatusCode)
			}
		}
	}

	// 2. GET /api/files omits unpermitted files, omits secret_only dir, and adjusts mixed dir stats.
	listRes := doPeerRequest(t, sec, http.MethodGet, srv.URL+"/api/files", "dev_unauthorized", "")
	var listOut struct {
		Files []vault.Entry `json:"files"`
	}
	_ = json.NewDecoder(listRes.Body).Decode(&listOut)
	listRes.Body.Close()
	if listRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 list, got %d", listRes.StatusCode)
	}
	seen := map[string]vault.Entry{}
	for _, e := range listOut.Files {
		seen[e.Name] = e
	}
	for _, forbidden := range []string{"secret.txt", "expired.txt", "exhausted.txt", "secret_only"} {
		if _, ok := seen[forbidden]; ok {
			t.Fatalf("expected %q omitted from /api/files for unauthorized peer, got %#v", forbidden, listOut.Files)
		}
	}
	if _, ok := seen["public.txt"]; !ok {
		t.Fatalf("expected public.txt in /api/files")
	}
	if mixed, ok := seen["mixed"]; !ok || mixed.FileCount != 1 || mixed.Size != 4 {
		t.Fatalf("expected mixed dir filtered to 1 file / 4 bytes, got %#v", mixed)
	}

	// Host still sees everything in GET /api/files.
	hostListRes := doPeerRequest(t, sec, http.MethodGet, srv.URL+"/api/files", "", "")
	var hostListOut struct {
		Files []vault.Entry `json:"files"`
	}
	_ = json.NewDecoder(hostListRes.Body).Decode(&hostListOut)
	hostListRes.Body.Close()
	if len(hostListOut.Files) != 6 {
		t.Fatalf("expected host to see all 6 top-level entries, got %d", len(hostListOut.Files))
	}

	// 3. GET /api/folder-manifest and /api/folder-manifest/mixed omit unpermitted files.
	rootManRes := doPeerRequest(t, sec, http.MethodGet, srv.URL+"/api/folder-manifest", "dev_unauthorized", "")
	var rootMan vault.Manifest
	_ = json.NewDecoder(rootManRes.Body).Decode(&rootMan)
	rootManRes.Body.Close()
	if len(rootMan.Files) != 2 || rootMan.TotalBytes != 10 {
		t.Fatalf("expected only public.txt and mixed/open.txt (10 bytes) in root manifest, got %#v", rootMan)
	}

	subManRes := doPeerRequest(t, sec, http.MethodGet, srv.URL+"/api/folder-manifest/mixed", "dev_unauthorized", "")
	var subMan vault.Manifest
	_ = json.NewDecoder(subManRes.Body).Decode(&subMan)
	subManRes.Body.Close()
	if len(subMan.Files) != 1 || subMan.Files[0].RelativePath != "open.txt" || subMan.TotalBytes != 4 {
		t.Fatalf("expected only open.txt in mixed manifest, got %#v", subMan)
	}

	// 4. GET /api/download-zip and /api/download-folder/mixed omit unpermitted files.
	rootZipNames := readZipNames(t, doPeerRequest(t, sec, http.MethodGet, srv.URL+"/api/download-zip", "dev_unauthorized", ""))
	if len(rootZipNames) != 2 {
		t.Fatalf("expected 2 files in root zip for unauthorized peer, got %v", rootZipNames)
	}
	for _, n := range rootZipNames {
		if strings.Contains(n, "secret") || strings.Contains(n, "expired") || strings.Contains(n, "exhausted") || strings.Contains(n, "private") {
			t.Fatalf("restricted file %q leaked in root zip", n)
		}
	}
	subZipNames := readZipNames(t, doPeerRequest(t, sec, http.MethodGet, srv.URL+"/api/download-folder/mixed", "dev_unauthorized", ""))
	if len(subZipNames) != 1 || subZipNames[0] != "open.txt" {
		t.Fatalf("expected only open.txt in mixed folder zip, got %v", subZipNames)
	}

	// 5. POST /api/download-batch-zip returns 403 for restricted file or secret-only dir.
	for _, body := range []string{
		`{"paths":["secret.txt"]}`,
		`{"paths":["public.txt","secret.txt"]}`,
		`{"paths":["secret_only"]}`,
	} {
		res := doPeerRequest(t, sec, http.MethodPost, srv.URL+"/api/download-batch-zip", "dev_unauthorized", body)
		res.Body.Close()
		if res.StatusCode != http.StatusForbidden {
			t.Fatalf("batch-zip %s: expected 403, got %d", body, res.StatusCode)
		}
	}

	// 6. POST /api/files/stat returns 403 for restricted file / secret_only dir, and filtered size for mixed dir.
	for _, body := range []string{
		`{"paths":["secret.txt"]}`,
		`{"paths":["secret_only"]}`,
	} {
		res := doPeerRequest(t, sec, http.MethodPost, srv.URL+"/api/files/stat", "dev_unauthorized", body)
		res.Body.Close()
		if res.StatusCode != http.StatusForbidden {
			t.Fatalf("stat %s: expected 403, got %d", body, res.StatusCode)
		}
	}
	statMixedRes := doPeerRequest(t, sec, http.MethodPost, srv.URL+"/api/files/stat", "dev_unauthorized", `{"paths":["mixed"]}`)
	var statOut struct {
		Results []vault.StatResult `json:"results"`
	}
	_ = json.NewDecoder(statMixedRes.Body).Decode(&statOut)
	statMixedRes.Body.Close()
	if statMixedRes.StatusCode != http.StatusOK || len(statOut.Results) != 1 || statOut.Results[0].Size != 4 {
		t.Fatalf("expected filtered mixed stat size 4, got %d %#v", statMixedRes.StatusCode, statOut.Results)
	}

	// 7. Mutations by unauthorized peer return 403 and do not modify files.
	mutChecks := []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodPost, "/api/files/rename", `{"path":"secret.txt","newName":"stolen.txt"}`},
		{http.MethodPost, "/api/files/rename", `{"path":"mixed","newName":"mixed2"}`},
		{http.MethodDelete, "/api/files/secret.txt", ""},
		{http.MethodDelete, "/api/files/mixed", ""},
		{http.MethodPost, "/api/files/delete", `{"path":"secret.txt"}`},
		{http.MethodPost, "/api/files/bulk-delete", `{"paths":["secret.txt"]}`},
		{http.MethodDelete, "/api/files/bulk-delete", `{"paths":["public.txt","secret.txt"]}`},
	}
	for _, mc := range mutChecks {
		res := doPeerRequest(t, sec, mc.method, srv.URL+mc.path, "dev_unauthorized", mc.body)
		res.Body.Close()
		if res.StatusCode != http.StatusForbidden {
			t.Fatalf("%s %s %s: expected 403, got %d", mc.method, mc.path, mc.body, res.StatusCode)
		}
	}
	if _, err := os.Stat(filepath.Join(upDir, "secret.txt")); err != nil {
		t.Fatalf("secret.txt should still exist after denied mutations: %v", err)
	}
	if _, err := os.Stat(filepath.Join(upDir, "public.txt")); err != nil {
		t.Fatalf("public.txt should still exist when bulk-delete contained a forbidden path: %v", err)
	}
}

func TestTargetedDownloadLimitAndMetadataSync(t *testing.T) {
	srv, upDir, sec, persistCount := newTargetedTestServer(t)
	_ = os.WriteFile(filepath.Join(upDir, "once.txt"), []byte("one-shot"), 0o644)
	_ = os.WriteFile(filepath.Join(upDir, "move.txt"), []byte("movable"), 0o644)

	maxOne := 1
	sec.SetTargetedFile("once.txt", security.TargetedMeta{
		RecipientIDs: []string{"dev_allowed"},
		MaxDownloads: &maxOne,
		ExpiresAt:    time.Now().Add(time.Hour).UnixMilli(),
	})
	sec.SetTargetedFile("move.txt", security.TargetedMeta{
		RecipientIDs: []string{"dev_allowed"},
	})

	// First GET by allowed peer succeeds and increments downloadCount + persists state.
	r1 := doPeerRequest(t, sec, http.MethodGet, srv.URL+"/api/files/once.txt", "dev_allowed", "")
	body1, _ := io.ReadAll(r1.Body)
	r1.Body.Close()
	if r1.StatusCode != http.StatusOK || string(body1) != "one-shot" {
		t.Fatalf("expected first download 200 'one-shot', got %d %q", r1.StatusCode, string(body1))
	}
	if persistCount.Load() < 1 {
		t.Fatalf("expected onStateChange called after targeted download")
	}

	// Second GET by the same allowed peer returns 403 (exhausted).
	r2 := doPeerRequest(t, sec, http.MethodGet, srv.URL+"/api/files/once.txt", "dev_allowed", "")
	r2.Body.Close()
	if r2.StatusCode != http.StatusForbidden {
		t.Fatalf("expected second download 403, got %d", r2.StatusCode)
	}

	// Host can still download even after peer quota is exhausted.
	rHost := doPeerRequest(t, sec, http.MethodGet, srv.URL+"/api/files/once.txt", "", "")
	rHost.Body.Close()
	if rHost.StatusCode != http.StatusOK {
		t.Fatalf("expected host download 200, got %d", rHost.StatusCode)
	}

	// Permitted peer renames move.txt -> moved.txt; targeted metadata follows the new path.
	beforePersist := persistCount.Load()
	rnRes := doPeerRequest(t, sec, http.MethodPost, srv.URL+"/api/files/rename", "dev_allowed", `{"path":"move.txt","newName":"moved.txt"}`)
	rnRes.Body.Close()
	if rnRes.StatusCode != http.StatusOK {
		t.Fatalf("expected permitted rename 200, got %d", rnRes.StatusCode)
	}
	if persistCount.Load() <= beforePersist {
		t.Fatalf("expected onStateChange called after targeted rename")
	}
	unauthMoved := doPeerRequest(t, sec, http.MethodGet, srv.URL+"/api/files/moved.txt", "dev_unauthorized", "")
	unauthMoved.Body.Close()
	if unauthMoved.StatusCode != http.StatusForbidden {
		t.Fatalf("expected moved.txt to remain 403 for unauthorized peer, got %d", unauthMoved.StatusCode)
	}

	// Permitted peer deletes moved.txt; targeted metadata is removed and persisted.
	beforePersist = persistCount.Load()
	delRes := doPeerRequest(t, sec, http.MethodDelete, srv.URL+"/api/files/moved.txt", "dev_allowed", "")
	delRes.Body.Close()
	if delRes.StatusCode != http.StatusOK {
		t.Fatalf("expected permitted delete 200, got %d", delRes.StatusCode)
	}
	if persistCount.Load() <= beforePersist {
		t.Fatalf("expected onStateChange called after targeted delete")
	}
	if _, ok := sec.GetTargetedFile("moved.txt"); ok {
		t.Fatalf("expected targeted metadata removed after delete")
	}
}

func doMultipartPeerUpload(
	t *testing.T,
	sec *security.Manager,
	url string,
	devID string,
	fields map[string]string,
	fileField string,
	fileName string,
	fileContent string,
) *http.Response {
	t.Helper()
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	for k, v := range fields {
		if err := mw.WriteField(k, v); err != nil {
			t.Fatal(err)
		}
	}
	fw, err := mw.CreateFormFile(fileField, fileName)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fw.Write([]byte(fileContent)); err != nil {
		t.Fatal(err)
	}
	if err := mw.Close(); err != nil {
		t.Fatal(err)
	}
	req, err := http.NewRequest(http.MethodPost, url, &buf)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", mw.FormDataContentType())
	if devID != "" {
		req.Header.Set("X-Airbridge-Simulated-Peer", "1")
		req.AddCookie(&http.Cookie{Name: security.DeviceCookieName, Value: sec.SignDeviceToken(devID)})
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	return res
}

func TestUploadCollisionPolicyAndTargetedFileACLs(t *testing.T) {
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
	hb := hub.New(st, cs)
	sec := security.New()
	cfg := config.Config{Host: "127.0.0.1", Port: 5050, UploadsDir: upDir, DataDir: dataDir, Version: "1.2.0"}
	info := netinfo.Info{PrimaryIP: "192.168.1.10", AllIPs: []string{"192.168.1.10"}, Hostname: "host-mac", LocalHostname: "host-mac.local", OSDisplay: "macOS", IsMac: true}
	srv := httptest.NewServer(New(cfg, store, info, Options{
		State:    st,
		Clips:    cs,
		Hub:      hb,
		Uploads:  mgr,
		Security: sec,
	}).Handler())
	t.Cleanup(srv.Close)

	mustWrite := func(rel, content string) {
		t.Helper()
		full := filepath.Join(upDir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	mustRead := func(rel string) string {
		t.Helper()
		b, err := os.ReadFile(filepath.Join(upDir, filepath.FromSlash(rel)))
		if err != nil {
			t.Fatalf("read %s: %v", rel, err)
		}
		return string(b)
	}

	mustWrite("host-doc.txt", "host-original")
	mustWrite("targeted-upload.txt", "secret-upload")
	mustWrite("targeted-parallel.txt", "secret-parallel")
	mustWrite("mixed/private.txt", "secret-nested")

	sec.SetTargetedFile("targeted-upload.txt", security.TargetedMeta{RecipientIDs: []string{"dev_other_recipient"}})
	sec.SetTargetedFile("targeted-parallel.txt", security.TargetedMeta{RecipientIDs: []string{"dev_other_recipient"}})
	sec.SetTargetedFile("mixed/private.txt", security.TargetedMeta{RecipientIDs: []string{"dev_other_recipient"}})

	// 1. Non-host POST /api/upload?collisionPolicy=overwrite on host-doc.txt under auto_suffix must auto-suffix, not overwrite.
	res := doMultipartPeerUpload(t, sec, srv.URL+"/api/upload?collisionPolicy=overwrite", "dev_attacker", nil, "files", "host-doc.txt", "peer-overwrite")
	var upOut struct {
		Files []struct {
			RelativePath string `json:"relativePath"`
		} `json:"files"`
	}
	_ = json.NewDecoder(res.Body).Decode(&upOut)
	res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 auto-suffixed upload, got %d", res.StatusCode)
	}
	if len(upOut.Files) != 1 || upOut.Files[0].RelativePath == "host-doc.txt" {
		t.Fatalf("expected host-doc.txt to be auto-suffixed, got %#v", upOut.Files)
	}
	if got := mustRead("host-doc.txt"); got != "host-original" {
		t.Fatalf("host-doc.txt was overwritten: got %q", got)
	}

	// 2. Non-host POST /api/upload?collisionPolicy=overwrite on unauthorized targeted file returns 403 and preserves file.
	res = doMultipartPeerUpload(t, sec, srv.URL+"/api/upload?collisionPolicy=overwrite", "dev_attacker", nil, "files", "targeted-upload.txt", "pwned")
	res.Body.Close()
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for targeted-upload.txt overwrite, got %d", res.StatusCode)
	}
	if got := mustRead("targeted-upload.txt"); got != "secret-upload" {
		t.Fatalf("targeted-upload.txt was modified: got %q", got)
	}

	// 3. Non-host POST /api/upload with form collisionPolicy=overwrite and nested path variant mixed//private.txt returns 403.
	res = doMultipartPeerUpload(t, sec, srv.URL+"/api/upload", "dev_attacker", map[string]string{
		"collisionPolicy": "overwrite",
		"paths":           `["mixed//private.txt"]`,
	}, "files", "private.txt", "pwned-nested")
	res.Body.Close()
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for nested path variant overwrite, got %d", res.StatusCode)
	}
	if got := mustRead("mixed/private.txt"); got != "secret-nested" {
		t.Fatalf("mixed/private.txt was modified: got %q", got)
	}

	// 4. Non-host POST /api/upload-parallel with collisionPolicy=overwrite on host-doc.txt under auto_suffix auto-suffixes.
	res = doMultipartPeerUpload(t, sec, srv.URL+"/api/upload-parallel", "dev_attacker", map[string]string{
		"fileId":          "pf_host_doc_1",
		"filename":        "host-doc.txt",
		"chunkIndex":      "0",
		"totalChunks":     "1",
		"collisionPolicy": "overwrite",
	}, "chunk", "host-doc.txt", "peer-parallel-overwrite")
	var pOut struct {
		SavedName string `json:"savedName"`
	}
	_ = json.NewDecoder(res.Body).Decode(&pOut)
	res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 auto-suffixed parallel upload, got %d", res.StatusCode)
	}
	if pOut.SavedName == "host-doc.txt" || pOut.SavedName == "" {
		t.Fatalf("expected auto-suffixed savedName for host-doc.txt, got %q", pOut.SavedName)
	}
	if got := mustRead("host-doc.txt"); got != "host-original" {
		t.Fatalf("host-doc.txt was overwritten by parallel upload: got %q", got)
	}

	// 5. Non-host POST /api/upload-parallel with collisionPolicy=overwrite on unauthorized targeted file returns 403.
	res = doMultipartPeerUpload(t, sec, srv.URL+"/api/upload-parallel", "dev_attacker", map[string]string{
		"fileId":          "pf_overwrite_test_1",
		"filename":        "targeted-parallel.txt",
		"chunkIndex":      "0",
		"totalChunks":     "1",
		"collisionPolicy": "overwrite",
	}, "chunk", "targeted-parallel.txt", "pwned-parallel")
	res.Body.Close()
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for targeted-parallel.txt overwrite, got %d", res.StatusCode)
	}
	if got := mustRead("targeted-parallel.txt"); got != "secret-parallel" {
		t.Fatalf("targeted-parallel.txt was modified: got %q", got)
	}

	// 6. Even when room policy is explicitly "overwrite", non-host peers get 403 on targeted files across upload, snap, and multi-chunk parallel.
	rs := st.RoomSettings()
	rs.CollisionPolicy = "overwrite"
	st.SetRoomSettings(rs)

	res = doMultipartPeerUpload(t, sec, srv.URL+"/api/upload", "dev_attacker", nil, "files", "targeted-upload.txt", "pwned-room-overwrite")
	res.Body.Close()
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 on /api/upload under room overwrite policy, got %d", res.StatusCode)
	}
	if got := mustRead("targeted-upload.txt"); got != "secret-upload" {
		t.Fatalf("targeted-upload.txt was modified under room overwrite policy: got %q", got)
	}

	res = doMultipartPeerUpload(t, sec, srv.URL+"/api/upload-snap", "dev_attacker", nil, "file", "targeted-upload.txt", "pwned-snap")
	res.Body.Close()
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 on /api/upload-snap under room overwrite policy, got %d", res.StatusCode)
	}
	if got := mustRead("targeted-upload.txt"); got != "secret-upload" {
		t.Fatalf("targeted-upload.txt was modified by /api/upload-snap: got %q", got)
	}

	// Cross-chunk bypass attempt: chunk 0 uses auto_suffix with targeted filename; chunk 1 switches filename and uses room overwrite policy.
	res = doMultipartPeerUpload(t, sec, srv.URL+"/api/upload-parallel", "dev_attacker", map[string]string{
		"fileId":          "pf_cross_chunk_1",
		"filename":        "targeted-parallel.txt",
		"chunkIndex":      "0",
		"totalChunks":     "2",
		"collisionPolicy": "auto_suffix",
	}, "chunk", "targeted-parallel.txt", "part0-")
	res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Fatalf("expected chunk 0 to be accepted, got %d", res.StatusCode)
	}
	res = doMultipartPeerUpload(t, sec, srv.URL+"/api/upload-parallel", "dev_attacker", map[string]string{
		"fileId":      "pf_cross_chunk_1",
		"filename":    "innocent.txt",
		"chunkIndex":  "1",
		"totalChunks": "2",
	}, "chunk", "innocent.txt", "part1")
	res.Body.Close()
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 on final merge of cross-chunk targeted overwrite, got %d", res.StatusCode)
	}
	if got := mustRead("targeted-parallel.txt"); got != "secret-parallel" {
		t.Fatalf("targeted-parallel.txt was modified by cross-chunk parallel upload: got %q", got)
	}

	// 7. Positive test: host (loopback) overwrites with collisionPolicy=overwrite still succeed even when room policy is auto_suffix.
	rs.CollisionPolicy = "auto_suffix"
	st.SetRoomSettings(rs)

	res = doMultipartPeerUpload(t, sec, srv.URL+"/api/upload?collisionPolicy=overwrite", "", nil, "files", "host-doc.txt", "host-updated")
	var hostUpOut struct {
		Files []struct {
			RelativePath string `json:"relativePath"`
		} `json:"files"`
	}
	_ = json.NewDecoder(res.Body).Decode(&hostUpOut)
	res.Body.Close()
	if res.StatusCode != http.StatusOK || len(hostUpOut.Files) != 1 || hostUpOut.Files[0].RelativePath != "host-doc.txt" {
		t.Fatalf("expected host overwrite 200 on host-doc.txt, got %d %#v", res.StatusCode, hostUpOut.Files)
	}
	if got := mustRead("host-doc.txt"); got != "host-updated" {
		t.Fatalf("expected host-doc.txt to be updated, got %q", got)
	}

	res = doMultipartPeerUpload(t, sec, srv.URL+"/api/upload-parallel", "", map[string]string{
		"fileId":          "pf_host_overwrite_1",
		"filename":        "targeted-parallel.txt",
		"chunkIndex":      "0",
		"totalChunks":     "1",
		"collisionPolicy": "overwrite",
	}, "chunk", "targeted-parallel.txt", "host-parallel-updated")
	var hostPOut struct {
		SavedName string `json:"savedName"`
	}
	_ = json.NewDecoder(res.Body).Decode(&hostPOut)
	res.Body.Close()
	if res.StatusCode != http.StatusOK || hostPOut.SavedName != "targeted-parallel.txt" {
		t.Fatalf("expected host parallel overwrite 200 on targeted-parallel.txt, got %d %q", res.StatusCode, hostPOut.SavedName)
	}
	if got := mustRead("targeted-parallel.txt"); got != "host-parallel-updated" {
		t.Fatalf("expected targeted-parallel.txt to be updated by host, got %q", got)
	}
}
