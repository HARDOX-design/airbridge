package httpapi

import (
	"archive/zip"
	"bufio"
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
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/clipimg"
	"github.com/ursishant/airbridge/server-go/internal/config"
	"github.com/ursishant/airbridge/server-go/internal/hub"
	"github.com/ursishant/airbridge/server-go/internal/netinfo"
	"github.com/ursishant/airbridge/server-go/internal/persist"
	"github.com/ursishant/airbridge/server-go/internal/security"
	"github.com/ursishant/airbridge/server-go/internal/share"
	"github.com/ursishant/airbridge/server-go/internal/state"
	"github.com/ursishant/airbridge/server-go/internal/uploads"
	"github.com/ursishant/airbridge/server-go/internal/vault"
)

func assertNoOfficeSessionCookies(t *testing.T, res *http.Response) {
	t.Helper()
	for _, c := range res.Cookies() {
		if c.Name == security.SessionCookieName || c.Name == security.DeviceCookieName {
			t.Fatalf("guest share route must never mint office cookie %q", c.Name)
		}
	}
}

func TestShareBundleCreationZipDownloadAndItemEncryptedHeader(t *testing.T) {
	srv, upDir, _, sec := newPhase4TestServer(t)
	hostTok := sec.HostSecret()

	_ = os.WriteFile(filepath.Join(upDir, "one.txt"), []byte("first-file"), 0o644)
	_ = os.WriteFile(filepath.Join(upDir, "two.txt"), []byte("second-file"), 0o644)
	abenc := makeAbenc2Fixture(32)
	_ = os.WriteFile(filepath.Join(upDir, "three.abenc"), abenc, 0o644)

	// Create bundle with 3 files.
	cr := doHostJSON(t, http.MethodPost, srv.URL+"/api/share-links", hostTok, `{"mode":"send","paths":["one.txt","two.txt","three.abenc"]}`)
	var created map[string]any
	_ = json.NewDecoder(cr.Body).Decode(&created)
	cr.Body.Close()
	if cr.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201, got %d: %v", cr.StatusCode, created)
	}
	if created["isBundle"] != true {
		t.Fatalf("expected isBundle=true, got %v", created["isBundle"])
	}
	items, _ := created["items"].([]any)
	if len(items) != 3 {
		t.Fatalf("expected 3 items in bundle, got %d (%v)", len(items), items)
	}
	tok, _ := created["token"].(string)

	// Download full bundle ZIP and inspect every file inside.
	dlRes, err := http.Get(srv.URL + "/api/share/" + tok + "/download")
	if err != nil {
		t.Fatal(err)
	}
	assertNoOfficeSessionCookies(t, dlRes)
	zipBytes, _ := io.ReadAll(dlRes.Body)
	dlRes.Body.Close()
	if dlRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 bundle ZIP, got %d", dlRes.StatusCode)
	}
	zr, err := zip.NewReader(bytes.NewReader(zipBytes), int64(len(zipBytes)))
	if err != nil {
		t.Fatalf("invalid bundle ZIP: %v", err)
	}
	gotFiles := make(map[string][]byte)
	for _, f := range zr.File {
		rc, err := f.Open()
		if err != nil {
			t.Fatal(err)
		}
		b, _ := io.ReadAll(rc)
		rc.Close()
		gotFiles[f.Name] = b
	}
	if string(gotFiles["one.txt"]) != "first-file" || string(gotFiles["two.txt"]) != "second-file" || !bytes.Equal(gotFiles["three.abenc"], abenc) {
		t.Fatalf("bundle ZIP contents mismatch: keys=%v", gotFiles)
	}

	// Download single item by ?item=1.
	itemRes, err := http.Get(srv.URL + "/api/share/" + tok + "/download?item=1")
	if err != nil {
		t.Fatal(err)
	}
	itemBody, _ := io.ReadAll(itemRes.Body)
	itemRes.Body.Close()
	if itemRes.StatusCode != http.StatusOK || string(itemBody) != "second-file" {
		t.Fatalf("expected second-file for item=1, got %d %q", itemRes.StatusCode, string(itemBody))
	}

	// Encrypted header on bundle requires ?item=.
	hdrNoItem, _ := http.Get(srv.URL + "/api/share/" + tok + "/encrypted-header")
	hdrNoItem.Body.Close()
	if hdrNoItem.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for bundle encrypted-header without ?item=, got %d", hdrNoItem.StatusCode)
	}

	// Encrypted header on ?item=2 returns exact ABENC2 prefix.
	hdrItem2, _ := http.Get(srv.URL + "/api/share/" + tok + "/encrypted-header?item=2")
	hdrBytes, _ := io.ReadAll(hdrItem2.Body)
	hdrItem2.Body.Close()
	wantLen := share.ABENC2FixedPrefixLen + 32
	if hdrItem2.StatusCode != http.StatusOK || !bytes.Equal(hdrBytes, abenc[:wantLen]) {
		t.Fatalf("expected 200 + %d header bytes for item=2, got %d len=%d", wantLen, hdrItem2.StatusCode, len(hdrBytes))
	}
}

func makeMultipartUpload(t *testing.T, fieldName, fileName string, content []byte, pathsJSON string) (*bytes.Buffer, string) {
	t.Helper()
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	if pathsJSON != "" {
		_ = mw.WriteField("paths", pathsJSON)
	}
	fw, err := mw.CreateFormFile(fieldName, fileName)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = fw.Write(content)
	_ = mw.Close()
	return &buf, mw.FormDataContentType()
}

func TestShareReceiveDropboxUploadQuotaAndTraversalBlock(t *testing.T) {
	srv, upDir, _, sec := newPhase4TestServer(t)
	hostTok := sec.HostSecret()

	// Create pathless receive drop-box link (singleUse -> maxDownloads=1).
	cr := doHostJSON(t, http.MethodPost, srv.URL+"/api/share-links", hostTok, `{"mode":"receive","singleUse":true}`)
	var created map[string]any
	_ = json.NewDecoder(cr.Body).Decode(&created)
	cr.Body.Close()
	if cr.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 for receive link, got %d: %v", cr.StatusCode, created)
	}
	tok, _ := created["token"].(string)
	dropFolder, _ := created["dropFolder"].(string)
	if created["mode"] != "receive" || dropFolder == "" {
		t.Fatalf("expected mode=receive and dropFolder, got %v", created)
	}

	// Traversal upload attempt must be rejected with 403 and not escape dropFolder.
	badBuf, badCT := makeMultipartUpload(t, "files", "evil.txt", []byte("nope"), `["../escape.txt"]`)
	badRes, err := http.Post(srv.URL+"/api/share/"+tok+"/upload", badCT, badBuf)
	if err != nil {
		t.Fatal(err)
	}
	assertNoOfficeSessionCookies(t, badRes)
	badRes.Body.Close()
	if badRes.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for traversal upload, got %d", badRes.StatusCode)
	}
	if _, statErr := os.Stat(filepath.Join(upDir, "escape.txt")); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatal("traversal upload must not write outside drop folder")
	}

	// Valid upload saves into isolated dropFolder and increments uploadCount.
	okBuf, okCT := makeMultipartUpload(t, "files", "guest-note.txt", []byte("hello from guest"), "")
	okRes, err := http.Post(srv.URL+"/api/share/"+tok+"/upload", okCT, okBuf)
	if err != nil {
		t.Fatal(err)
	}
	assertNoOfficeSessionCookies(t, okRes)
	var upOut map[string]any
	_ = json.NewDecoder(okRes.Body).Decode(&upOut)
	okRes.Body.Close()
	if okRes.StatusCode != http.StatusCreated || upOut["uploadedCount"] != float64(1) {
		t.Fatalf("expected 201 uploadedCount=1, got %d %v", okRes.StatusCode, upOut)
	}
	savedBytes, err := os.ReadFile(filepath.Join(upDir, dropFolder, "guest-note.txt"))
	if err != nil || string(savedBytes) != "hello from guest" {
		t.Fatalf("expected saved file in %s, err=%v content=%q", dropFolder, err, string(savedBytes))
	}

	// Verify /meta returns 410 Gone with status=exhausted and mode=receive after single-use upload quota exhausted.
	mRes, _ := http.Get(srv.URL + "/api/share/" + tok + "/meta")
	assertNoOfficeSessionCookies(t, mRes)
	var metaErr map[string]any
	_ = json.NewDecoder(mRes.Body).Decode(&metaErr)
	mRes.Body.Close()
	if mRes.StatusCode != http.StatusGone || metaErr["status"] != "exhausted" || metaErr["mode"] != "receive" {
		t.Fatalf("expected 410 status=exhausted mode=receive in meta, got %d %v", mRes.StatusCode, metaErr)
	}
	if _, leaked := metaErr["name"]; leaked {
		t.Fatalf("inactive /meta must not leak file metadata: %v", metaErr)
	}

	// Verify uploadCount incremented on host link endpoint.
	linkID, _ := created["id"].(string)
	hReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/share-links/"+linkID, nil)
	hReq.Header.Set("X-AirBridge-Host-Token", hostTok)
	hRes, err := http.DefaultClient.Do(hReq)
	if err != nil {
		t.Fatal(err)
	}
	var hostLink map[string]any
	_ = json.NewDecoder(hRes.Body).Decode(&hostLink)
	hRes.Body.Close()
	if hRes.StatusCode != http.StatusOK || hostLink["uploadCount"] != float64(1) {
		t.Fatalf("expected host link uploadCount=1, got %d %v", hRes.StatusCode, hostLink)
	}

	// Second upload to single-use receive link must return 410 Gone.
	againBuf, againCT := makeMultipartUpload(t, "files", "second.txt", []byte("blocked"), "")
	againRes, _ := http.Post(srv.URL+"/api/share/"+tok+"/upload", againCT, againBuf)
	againRes.Body.Close()
	if againRes.StatusCode != http.StatusGone {
		t.Fatalf("expected 410 Gone after single-use upload quota exhausted, got %d", againRes.StatusCode)
	}
}

func TestShareManualApprovalDownloadAndUpload(t *testing.T) {
	srv, upDir, _, sec := newPhase4TestServer(t)
	hostTok := sec.HostSecret()
	_ = os.WriteFile(filepath.Join(upDir, "manual.txt"), []byte("approved-content"), 0o644)

	// Create send link with autoAccept: false.
	cr := doHostJSON(t, http.MethodPost, srv.URL+"/api/share-links", hostTok, `{"mode":"send","path":"manual.txt","autoAccept":false}`)
	var created map[string]any
	_ = json.NewDecoder(cr.Body).Decode(&created)
	cr.Body.Close()
	id, _ := created["id"].(string)
	tok, _ := created["token"].(string)

	// Direct download without approval token -> 403.
	d0, _ := http.Get(srv.URL + "/api/share/" + tok + "/download")
	assertNoOfficeSessionCookies(t, d0)
	d0.Body.Close()
	if d0.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 when autoAccept=false without approval, got %d", d0.StatusCode)
	}

	// Guest requests access -> 202 pending.
	rRes, _ := http.Post(srv.URL+"/api/share/"+tok+"/request-access", "application/json", strings.NewReader(`{"action":"download","deviceLabel":"Guest Safari"}`))
	assertNoOfficeSessionCookies(t, rRes)
	var reqOut map[string]any
	_ = json.NewDecoder(rRes.Body).Decode(&reqOut)
	rRes.Body.Close()
	if rRes.StatusCode != http.StatusAccepted || reqOut["status"] != "pending" {
		t.Fatalf("expected 202 pending, got %d %v", rRes.StatusCode, reqOut)
	}
	reqID, _ := reqOut["requestId"].(string)

	// Guest polls status -> pending.
	st1, _ := http.Get(srv.URL + "/api/share/" + tok + "/request-status/" + reqID)
	var st1Out map[string]any
	_ = json.NewDecoder(st1.Body).Decode(&st1Out)
	st1.Body.Close()
	if st1.StatusCode != http.StatusOK || st1Out["status"] != "pending" {
		t.Fatalf("expected pending status, got %d %v", st1.StatusCode, st1Out)
	}

	// Host approves request.
	decRes := doHostJSON(t, http.MethodPost, srv.URL+"/api/share-links/"+id+"/requests/"+reqID+"/decision", hostTok, `{"decision":"accept"}`)
	decRes.Body.Close()
	if decRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 decision, got %d", decRes.StatusCode)
	}

	// Guest polls status -> approved + approvalToken.
	st2, _ := http.Get(srv.URL + "/api/share/" + tok + "/request-status/" + reqID)
	var st2Out map[string]any
	_ = json.NewDecoder(st2.Body).Decode(&st2Out)
	st2.Body.Close()
	approvalTok, _ := st2Out["approvalToken"].(string)
	if st2.StatusCode != http.StatusOK || st2Out["status"] != "approved" || approvalTok == "" {
		t.Fatalf("expected approved with token, got %d %v", st2.StatusCode, st2Out)
	}

	// Download with approvalToken -> 200.
	d1, _ := http.Get(srv.URL + "/api/share/" + tok + "/download?approval=" + approvalTok)
	body1, _ := io.ReadAll(d1.Body)
	d1.Body.Close()
	if d1.StatusCode != http.StatusOK || string(body1) != "approved-content" {
		t.Fatalf("expected 200 approved-content, got %d %q", d1.StatusCode, string(body1))
	}
}

func TestShareSSELiveEventsAndCleanup(t *testing.T) {
	base := t.TempDir()
	upDir := filepath.Join(base, "uploads")
	dataDir := filepath.Join(base, "data")
	store, _ := vault.Open(upDir)
	t.Cleanup(func() { _ = store.Close() })
	sh := share.New()
	sec := security.New()
	hostTok := sec.HostSecret()
	cfg := config.Config{Host: "127.0.0.1", Port: 5050, UploadsDir: upDir, DataDir: dataDir, Version: "1.2.0"}
	info := netinfo.Info{PrimaryIP: "192.168.1.10", AllIPs: []string{"192.168.1.10"}, Hostname: "host"}
	srv := httptest.NewServer(New(cfg, store, info, Options{Security: sec, Shares: sh}).Handler())
	t.Cleanup(func() {
		sh.CloseAllSSE()
		srv.Close()
	})

	_ = os.WriteFile(filepath.Join(upDir, "live.txt"), []byte("live"), 0o644)
	cr := doHostJSON(t, http.MethodPost, srv.URL+"/api/share-links", hostTok, `{"mode":"send","path":"live.txt"}`)
	var created map[string]any
	_ = json.NewDecoder(cr.Body).Decode(&created)
	cr.Body.Close()
	id, _ := created["id"].(string)
	tok, _ := created["token"].(string)

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	sseReq, _ := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL+"/api/share/"+tok+"/events", nil)
	sseReq.Header.Set("Accept", "text/event-stream")
	sseRes, err := http.DefaultClient.Do(sseReq)
	if err != nil {
		t.Fatal(err)
	}
	defer sseRes.Body.Close()
	assertNoOfficeSessionCookies(t, sseRes)
	if sseRes.StatusCode != http.StatusOK || !strings.HasPrefix(sseRes.Header.Get("Content-Type"), "text/event-stream") {
		t.Fatalf("expected 200 text/event-stream, got %d %q", sseRes.StatusCode, sseRes.Header.Get("Content-Type"))
	}

	reader := bufio.NewReader(sseRes.Body)
	// Read initial ": connected" line.
	line, err := reader.ReadString('\n')
	if err != nil || !strings.Contains(line, "connected") {
		t.Fatalf("expected : connected, got %q err=%v", line, err)
	}
	_, _ = reader.ReadString('\n') // blank line

	// Trigger PATCH (requirePin=true) -> expect pin_updated SSE frame.
	pRes := doHostJSON(t, http.MethodPatch, srv.URL+"/api/share-links/"+id, hostTok, `{"requirePin":true,"pin":"1234"}`)
	pRes.Body.Close()

	evLine, err := reader.ReadString('\n')
	dataLine, err2 := reader.ReadString('\n')
	_, _ = reader.ReadString('\n')
	if err != nil || err2 != nil || strings.TrimSpace(evLine) != "event: status" || !strings.Contains(dataLine, `"status":"pin_updated"`) {
		t.Fatalf("expected pin_updated SSE frame, got %q / %q (errs=%v, %v)", evLine, dataLine, err, err2)
	}

	// Trigger DELETE (revoke) -> expect revoked SSE frame and clean stream termination.
	delRes := doHostJSON(t, http.MethodDelete, srv.URL+"/api/share-links/"+id, hostTok, "")
	delRes.Body.Close()

	evLine2, err := reader.ReadString('\n')
	dataLine2, err2 := reader.ReadString('\n')
	if err != nil || err2 != nil || strings.TrimSpace(evLine2) != "event: status" || !strings.Contains(dataLine2, `"status":"revoked"`) {
		t.Fatalf("expected revoked SSE frame, got %q / %q (errs=%v, %v)", evLine2, dataLine2, err, err2)
	}

	deadline := time.Now().Add(2 * time.Second)
	for sh.ActiveSSECount() > 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if sh.ActiveSSECount() != 0 {
		t.Fatalf("expected 0 active SSE subscribers after revoke, got %d", sh.ActiveSSECount())
	}
}

func TestSharePreviewPoliciesAndListFilters(t *testing.T) {
	srv, upDir, _, sec := newPhase4TestServer(t)
	hostTok := sec.HostSecret()
	_ = os.WriteFile(filepath.Join(upDir, "hello.txt"), []byte("preview-me"), 0o644)
	_ = os.WriteFile(filepath.Join(upDir, "other.txt"), []byte("other"), 0o644)

	// 1. Unlimited autoAccept file -> GET & HEAD preview allowed without incrementing downloadCount.
	cr1 := doHostJSON(t, http.MethodPost, srv.URL+"/api/share-links", hostTok, `{"mode":"send","path":"hello.txt","autoAccept":true}`)
	var l1 map[string]any
	_ = json.NewDecoder(cr1.Body).Decode(&l1)
	cr1.Body.Close()
	tok1, _ := l1["token"].(string)

	headReq, _ := http.NewRequest(http.MethodHead, srv.URL+"/api/share/"+tok1+"/preview", nil)
	headRes, _ := http.DefaultClient.Do(headReq)
	headRes.Body.Close()
	if headRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 HEAD preview, got %d", headRes.StatusCode)
	}

	pRes, _ := http.Get(srv.URL + "/api/share/" + tok1 + "/preview")
	pBody, _ := io.ReadAll(pRes.Body)
	pRes.Body.Close()
	if pRes.StatusCode != http.StatusOK || string(pBody) != "preview-me" || !strings.HasPrefix(pRes.Header.Get("Content-Disposition"), "inline;") {
		t.Fatalf("expected inline preview, got %d %q disp=%q", pRes.StatusCode, string(pBody), pRes.Header.Get("Content-Disposition"))
	}

	// 2. Single-use link -> preview rejected with 403.
	cr2 := doHostJSON(t, http.MethodPost, srv.URL+"/api/share-links", hostTok, `{"mode":"send","path":"hello.txt","singleUse":true}`)
	var l2 map[string]any
	_ = json.NewDecoder(cr2.Body).Decode(&l2)
	cr2.Body.Close()
	p2, _ := http.Get(srv.URL + "/api/share/" + l2["token"].(string) + "/preview")
	p2.Body.Close()
	if p2.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 preview on single-use link, got %d", p2.StatusCode)
	}

	// 3. Download-limited link -> preview rejected with 403.
	cr3 := doHostJSON(t, http.MethodPost, srv.URL+"/api/share-links", hostTok, `{"mode":"send","path":"hello.txt","maxDownloads":3}`)
	var l3 map[string]any
	_ = json.NewDecoder(cr3.Body).Decode(&l3)
	cr3.Body.Close()
	p3, _ := http.Get(srv.URL + "/api/share/" + l3["token"].(string) + "/preview")
	p3.Body.Close()
	if p3.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 preview on download-limited link, got %d", p3.StatusCode)
	}

	// 4. Manual approval link -> preview rejected with 403.
	cr4 := doHostJSON(t, http.MethodPost, srv.URL+"/api/share-links", hostTok, `{"mode":"send","path":"hello.txt","autoAccept":false}`)
	var l4 map[string]any
	_ = json.NewDecoder(cr4.Body).Decode(&l4)
	cr4.Body.Close()
	p4, _ := http.Get(srv.URL + "/api/share/" + l4["token"].(string) + "/preview")
	p4.Body.Close()
	if p4.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 preview on autoAccept=false link, got %d", p4.StatusCode)
	}

	// 5. PIN-protected link without verification -> preview rejected with 401.
	cr5 := doHostJSON(t, http.MethodPost, srv.URL+"/api/share-links", hostTok, `{"mode":"send","path":"other.txt","requirePin":true,"pin":"5555"}`)
	var l5 map[string]any
	_ = json.NewDecoder(cr5.Body).Decode(&l5)
	cr5.Body.Close()
	p5, _ := http.Get(srv.URL + "/api/share/" + l5["token"].(string) + "/preview")
	p5.Body.Close()
	if p5.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 preview without PIN verification, got %d", p5.StatusCode)
	}

	// 6. Receive link for list filter check.
	cr6 := doHostJSON(t, http.MethodPost, srv.URL+"/api/share-links", hostTok, `{"mode":"receive"}`)
	cr6.Body.Close()

	// Filter by ?mode=receive.
	lr := doHostJSON(t, http.MethodGet, srv.URL+"/api/share-links?mode=receive", hostTok, "")
	var listRecv struct {
		Links []map[string]any `json:"links"`
	}
	_ = json.NewDecoder(lr.Body).Decode(&listRecv)
	lr.Body.Close()
	if len(listRecv.Links) != 1 || listRecv.Links[0]["mode"] != "receive" {
		t.Fatalf("expected 1 receive link from ?mode=receive, got %v", listRecv.Links)
	}

	// Filter by ?path=other.txt.
	lp := doHostJSON(t, http.MethodGet, srv.URL+"/api/share-links?path=other.txt", hostTok, "")
	var listPath struct {
		Links []map[string]any `json:"links"`
	}
	_ = json.NewDecoder(lp.Body).Decode(&listPath)
	lp.Body.Close()
	if len(listPath.Links) != 1 || listPath.Links[0]["path"] != "other.txt" {
		t.Fatalf("expected 1 link for ?path=other.txt, got %v", listPath.Links)
	}
}

func TestShareLinksPersistAcrossRestartWith0600StateFile(t *testing.T) {
	base := t.TempDir()
	upDir := filepath.Join(base, "uploads")
	dataDir := filepath.Join(base, "data")
	_ = os.MkdirAll(upDir, 0o755)
	_ = os.WriteFile(filepath.Join(upDir, "persist.txt"), []byte("survive-restart"), 0o644)

	startServer := func(restore bool) (*httptest.Server, *share.Store, *security.Manager, func()) {
		store, err := vault.Open(upDir)
		if err != nil {
			t.Fatal(err)
		}
		cs, err := clipimg.Open(dataDir)
		if err != nil {
			t.Fatal(err)
		}
		mgr, err := uploads.Open(dataDir)
		if err != nil {
			t.Fatal(err)
		}
		st := state.New()
		sec := security.New()
		sh := share.New()
		if restore {
			snap, ok, loadErr := persist.Load(dataDir)
			if loadErr != nil || !ok {
				t.Fatalf("failed to load state.json: ok=%v err=%v", ok, loadErr)
			}
			sh.Restore(snap.ShareLinks)
		}
		hb := hub.New(st, cs)
		cfg := config.Config{Host: "127.0.0.1", Port: 5050, UploadsDir: upDir, DataDir: dataDir, Version: "1.2.0"}
		info := netinfo.Info{PrimaryIP: "192.168.1.10", AllIPs: []string{"192.168.1.10"}, Hostname: "host"}
		srv := httptest.NewServer(New(cfg, store, info, Options{State: st, Clips: cs, Hub: hb, Uploads: mgr, Security: sec, Shares: sh}).Handler())
		cleanup := func() {
			sh.CloseAllSSE()
			srv.Close()
			_ = mgr.Close()
			_ = cs.Close()
			_ = store.Close()
		}
		return srv, sh, sec, cleanup
	}

	// First boot: create PIN-protected send link + receive link, perform download and upload.
	srv1, _, sec1, cleanup1 := startServer(false)
	hostTok1 := sec1.HostSecret()
	crSend := doHostJSON(t, http.MethodPost, srv1.URL+"/api/share-links", hostTok1, `{"mode":"send","path":"persist.txt","requirePin":true,"pin":"8899","maxDownloads":5}`)
	var sendLink map[string]any
	_ = json.NewDecoder(crSend.Body).Decode(&sendLink)
	crSend.Body.Close()
	sendTok, _ := sendLink["token"].(string)

	vr, _ := http.Post(srv1.URL+"/api/share/"+sendTok+"/verify", "application/json", strings.NewReader(`{"pin":"8899"}`))
	var vOut struct {
		AccessToken string `json:"accessToken"`
	}
	_ = json.NewDecoder(vr.Body).Decode(&vOut)
	vr.Body.Close()
	dl, _ := http.Get(srv1.URL + "/api/share/" + sendTok + "/download?access=" + vOut.AccessToken)
	dl.Body.Close()

	crRecv := doHostJSON(t, http.MethodPost, srv1.URL+"/api/share-links", hostTok1, `{"mode":"receive","maxDownloads":4}`)
	var recvLink map[string]any
	_ = json.NewDecoder(crRecv.Body).Decode(&recvLink)
	crRecv.Body.Close()
	recvTok, _ := recvLink["token"].(string)

	upBuf, upCT := makeMultipartUpload(t, "files", "uploaded.txt", []byte("abc"), "")
	upRes, _ := http.Post(srv1.URL+"/api/share/"+recvTok+"/upload", upCT, upBuf)
	upRes.Body.Close()
	cleanup1()

	// Check config.json permissions are 0600 and history.json was not written.
	fi, err := os.Stat(persist.ConfigPath(dataDir))
	if err != nil {
		t.Fatalf("expected config.json to exist: %v", err)
	}
	if perm := fi.Mode().Perm(); perm != 0o600 {
		t.Fatalf("expected config.json permissions 0600, got %04o", perm)
	}
	if _, err := os.Stat(persist.HistoryPath(dataDir)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected history.json not to be written by share-link mutations")
	}

	// Second boot: restore from config.json and verify PINs and counters survived.
	srv2, _, _, cleanup2 := startServer(true)
	defer cleanup2()

	badPin, _ := http.Post(srv2.URL+"/api/share/"+sendTok+"/verify", "application/json", strings.NewReader(`{"pin":"0000"}`))
	badPin.Body.Close()
	if badPin.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 for wrong PIN after restart, got %d", badPin.StatusCode)
	}
	goodPin, _ := http.Post(srv2.URL+"/api/share/"+sendTok+"/verify", "application/json", strings.NewReader(`{"pin":"8899"}`))
	goodPin.Body.Close()
	if goodPin.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for original PIN after restart, got %d", goodPin.StatusCode)
	}

	mSend, _ := http.Get(srv2.URL + "/api/share/" + sendTok + "/meta")
	var sendMeta map[string]any
	_ = json.NewDecoder(mSend.Body).Decode(&sendMeta)
	mSend.Body.Close()
	if sendMeta["downloadCount"] != float64(1) || sendMeta["maxDownloads"] != float64(5) {
		t.Fatalf("expected downloadCount=1 maxDownloads=5 after restart, got %v", sendMeta)
	}

	mRecv, _ := http.Get(srv2.URL + "/api/share/" + recvTok + "/meta")
	var recvMeta map[string]any
	_ = json.NewDecoder(mRecv.Body).Decode(&recvMeta)
	mRecv.Body.Close()
	if recvMeta["mode"] != "receive" || recvMeta["uploadCount"] != float64(1) || recvMeta["maxDownloads"] != float64(4) {
		t.Fatalf("expected mode=receive uploadCount=1 maxDownloads=4 after restart, got %v", recvMeta)
	}
}

func TestSharePatchClearMaxDownloadsParity(t *testing.T) {
	srv, upDir, _, sec := newPhase4TestServer(t)
	hostTok := sec.HostSecret()
	_ = os.WriteFile(filepath.Join(upDir, "capped.txt"), []byte("payload"), 0o644)

	cr := doHostJSON(t, http.MethodPost, srv.URL+"/api/share-links", hostTok, `{"mode":"send","path":"capped.txt","maxDownloads":5}`)
	var created map[string]any
	_ = json.NewDecoder(cr.Body).Decode(&created)
	cr.Body.Close()
	if cr.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201, got %d: %v", cr.StatusCode, created)
	}
	id, _ := created["id"].(string)
	if created["maxDownloads"] != float64(5) || created["singleUse"] != false {
		t.Fatalf("expected maxDownloads=5 singleUse=false, got %v", created)
	}

	// Omitting maxDownloads keeps existing limit of 5.
	pKeep := doHostJSON(t, http.MethodPatch, srv.URL+"/api/share-links/"+id, hostTok, `{"autoAccept":true}`)
	var kept map[string]any
	_ = json.NewDecoder(pKeep.Body).Decode(&kept)
	pKeep.Body.Close()
	if pKeep.StatusCode != http.StatusOK || kept["maxDownloads"] != float64(5) {
		t.Fatalf("expected maxDownloads=5 when omitted, got %d %v", pKeep.StatusCode, kept)
	}

	// Explicit maxDownloads: null + singleUse: false resets limit > 1 to unlimited (null).
	pNull := doHostJSON(t, http.MethodPatch, srv.URL+"/api/share-links/"+id, hostTok, `{"maxDownloads":null,"singleUse":false}`)
	var cleared map[string]any
	_ = json.NewDecoder(pNull.Body).Decode(&cleared)
	pNull.Body.Close()
	if pNull.StatusCode != http.StatusOK || cleared["maxDownloads"] != nil || cleared["singleUse"] != false {
		t.Fatalf("expected maxDownloads=nil singleUse=false after null patch, got %d %v", pNull.StatusCode, cleared)
	}

	// Re-apply limit 3, then clear via explicit 0.
	pThree := doHostJSON(t, http.MethodPatch, srv.URL+"/api/share-links/"+id, hostTok, `{"maxDownloads":3}`)
	pThree.Body.Close()
	if pThree.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 setting maxDownloads=3, got %d", pThree.StatusCode)
	}
	pZero := doHostJSON(t, http.MethodPatch, srv.URL+"/api/share-links/"+id, hostTok, `{"maxDownloads":0,"singleUse":false}`)
	var clearedZero map[string]any
	_ = json.NewDecoder(pZero.Body).Decode(&clearedZero)
	pZero.Body.Close()
	if pZero.StatusCode != http.StatusOK || clearedZero["maxDownloads"] != nil || clearedZero["singleUse"] != false {
		t.Fatalf("expected maxDownloads=nil singleUse=false after 0 patch, got %d %v", pZero.StatusCode, clearedZero)
	}
}

func TestShareMetaInactiveReturns410AndHTTPSPortParity(t *testing.T) {
	base := t.TempDir()
	upDir := filepath.Join(base, "uploads")
	dataDir := filepath.Join(base, "data")
	store, err := vault.Open(upDir)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	cs, err := clipimg.Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer cs.Close()
	mgr, err := uploads.Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer mgr.Close()

	_ = os.WriteFile(filepath.Join(upDir, "secret.abenc"), makeAbenc2Fixture(16), 0o644)

	st := state.New()
	sec := security.New()
	sh := share.New()
	hb := hub.New(st, cs)
	cfg := config.Config{Host: "127.0.0.1", Port: 5050, UploadsDir: upDir, DataDir: dataDir, Version: "1.2.0"}
	info := netinfo.Info{PrimaryIP: "192.168.1.10", AllIPs: []string{"192.168.1.10"}, Hostname: "host"}
	apiSrv := New(cfg, store, info, Options{State: st, Clips: cs, Hub: hb, Uploads: mgr, Security: sec, Shares: sh, HTTPSPort: 5443})
	srv := httptest.NewServer(apiSrv.Handler())
	defer func() {
		sh.CloseAllSSE()
		srv.Close()
	}()
	hostTok := sec.HostSecret()

	// 1. Active link includes httpsPort when HTTPS is active.
	cr := doHostJSON(t, http.MethodPost, srv.URL+"/api/share-links", hostTok, `{"mode":"send","path":"secret.abenc","maxDownloads":1,"autoAccept":true}`)
	var created map[string]any
	_ = json.NewDecoder(cr.Body).Decode(&created)
	cr.Body.Close()
	id, _ := created["id"].(string)
	tok, _ := created["token"].(string)

	mActive, err := http.Get(srv.URL + "/api/share/" + tok + "/meta")
	if err != nil {
		t.Fatal(err)
	}
	assertNoOfficeSessionCookies(t, mActive)
	var activeMeta map[string]any
	_ = json.NewDecoder(mActive.Body).Decode(&activeMeta)
	mActive.Body.Close()
	if mActive.StatusCode != http.StatusOK || activeMeta["httpsPort"] != float64(5443) {
		t.Fatalf("expected 200 with httpsPort=5443, got %d %v", mActive.StatusCode, activeMeta)
	}

	// 2. When HTTPS is disabled (port 0), httpsPort is null.
	apiSrv.UpdateRuntime(5050, 0, nil, "disabled", "")
	mNoHTTPS, _ := http.Get(srv.URL + "/api/share/" + tok + "/meta")
	var noHTTPSMeta map[string]any
	_ = json.NewDecoder(mNoHTTPS.Body).Decode(&noHTTPSMeta)
	mNoHTTPS.Body.Close()
	if mNoHTTPS.StatusCode != http.StatusOK || noHTTPSMeta["httpsPort"] != nil {
		t.Fatalf("expected 200 with httpsPort=nil when HTTPS disabled, got %d %v", mNoHTTPS.StatusCode, noHTTPSMeta)
	}

	// 3. Exhausted link returns 410 with status=exhausted and mode=send, no leaked metadata.
	dl, _ := http.Get(srv.URL + "/api/share/" + tok + "/download")
	dl.Body.Close()
	if dl.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on first download, got %d", dl.StatusCode)
	}
	mExhausted, _ := http.Get(srv.URL + "/api/share/" + tok + "/meta")
	assertNoOfficeSessionCookies(t, mExhausted)
	var exhaustedBody map[string]any
	_ = json.NewDecoder(mExhausted.Body).Decode(&exhaustedBody)
	mExhausted.Body.Close()
	if mExhausted.StatusCode != http.StatusGone || exhaustedBody["status"] != "exhausted" || exhaustedBody["mode"] != "send" || exhaustedBody["error"] == "" {
		t.Fatalf("expected 410 status=exhausted mode=send, got %d %v", mExhausted.StatusCode, exhaustedBody)
	}
	if _, leaked := exhaustedBody["name"]; leaked {
		t.Fatalf("exhausted /meta must not leak metadata: %v", exhaustedBody)
	}

	// 4. Revoked link returns 410 with status=revoked and mode=send.
	pRevoke := doHostJSON(t, http.MethodPatch, srv.URL+"/api/share-links/"+id, hostTok, `{"revoked":true}`)
	pRevoke.Body.Close()
	mRevoked, _ := http.Get(srv.URL + "/api/share/" + tok + "/meta")
	assertNoOfficeSessionCookies(t, mRevoked)
	var revokedBody map[string]any
	_ = json.NewDecoder(mRevoked.Body).Decode(&revokedBody)
	mRevoked.Body.Close()
	if mRevoked.StatusCode != http.StatusGone || revokedBody["status"] != "revoked" || revokedBody["mode"] != "send" {
		t.Fatalf("expected 410 status=revoked mode=send, got %d %v", mRevoked.StatusCode, revokedBody)
	}

	// 5. Expired link returns 410 with status=expired and mode=send.
	sh.Restore([]share.PersistedLink{
		{
			ID:        "expired-id",
			Token:     "expired-tok",
			SharePath: "/s/expired-tok",
			Mode:      "send",
			Path:      "secret.abenc",
			Name:      "secret.abenc",
			ExpiresIn: "15m",
			ExpiresAt: time.Now().Add(-time.Minute).UnixMilli(),
			CreatedAt: time.Now().Add(-20 * time.Minute).UnixMilli(),
		},
	})
	mExpired, _ := http.Get(srv.URL + "/api/share/expired-tok/meta")
	assertNoOfficeSessionCookies(t, mExpired)
	var expiredBody map[string]any
	_ = json.NewDecoder(mExpired.Body).Decode(&expiredBody)
	mExpired.Body.Close()
	if mExpired.StatusCode != http.StatusGone || expiredBody["status"] != "expired" || expiredBody["mode"] != "send" {
		t.Fatalf("expected 410 status=expired mode=send, got %d %v", mExpired.StatusCode, expiredBody)
	}
	if _, leaked := expiredBody["name"]; leaked {
		t.Fatalf("expired /meta must not leak metadata: %v", expiredBody)
	}

	// 6. Unknown token returns 404 with status=not_found.
	mMissing, _ := http.Get(srv.URL + "/api/share/nonexistent-token/meta")
	assertNoOfficeSessionCookies(t, mMissing)
	var missingBody map[string]any
	_ = json.NewDecoder(mMissing.Body).Decode(&missingBody)
	mMissing.Body.Close()
	if mMissing.StatusCode != http.StatusNotFound || missingBody["status"] != "not_found" {
		t.Fatalf("expected 404 status=not_found, got %d %v", mMissing.StatusCode, missingBody)
	}
}

func TestShareDownloadCompletedEventsAndEphemeralPurge(t *testing.T) {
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
	cfg := config.Config{Host: "127.0.0.1", Port: 5050, UploadsDir: upDir, DataDir: dataDir, Version: "1.2.0"}
	info := netinfo.Info{PrimaryIP: "192.168.1.10", AllIPs: []string{"192.168.1.10"}, Hostname: "host-mac", LocalHostname: "host-mac.local", OSDisplay: "macOS", IsMac: true}
	srv := httptest.NewServer(New(cfg, store, info, Options{State: st, Clips: cs, Hub: hb, Uploads: mgr, Security: sec, Shares: sh}).Handler())
	t.Cleanup(func() {
		sh.CloseAllSSE()
		srv.Close()
	})
	hostTok := sec.HostSecret()

	// 1. Ephemeral single-use file: SSE emits download_started -> download_completed -> exhausted and file is purged.
	file1Path := filepath.Join(upDir, "ephemeral-go.txt")
	_ = os.WriteFile(file1Path, []byte("go-ephemeral-body"), 0o644)

	cr := doHostJSON(t, http.MethodPost, srv.URL+"/api/share-links", hostTok, `{"mode":"send","path":"ephemeral-go.txt","singleUse":true,"ephemeral":true}`)
	if cr.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 creating ephemeral link, got %d", cr.StatusCode)
	}
	var created map[string]any
	_ = json.NewDecoder(cr.Body).Decode(&created)
	cr.Body.Close()
	if created["ephemeral"] != true || created["singleUse"] != true {
		t.Fatalf("expected ephemeral=true singleUse=true, got %v", created)
	}
	tok, _ := created["token"].(string)

	// Verify Snapshot/Restore persists Ephemeral flag.
	snap := sh.Snapshot()
	foundEphemeral := false
	for _, pl := range snap {
		if pl.Token == tok && pl.Ephemeral {
			foundEphemeral = true
			break
		}
	}
	if !foundEphemeral {
		t.Fatalf("expected ephemeral link in Snapshot()")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	sseReq, _ := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL+"/api/share/"+tok+"/events", nil)
	sseReq.Header.Set("Accept", "text/event-stream")
	sseRes, err := http.DefaultClient.Do(sseReq)
	if err != nil {
		t.Fatal(err)
	}
	defer sseRes.Body.Close()

	reader := bufio.NewReader(sseRes.Body)
	if _, err := reader.ReadString('\n'); err != nil {
		t.Fatal(err)
	}
	_, _ = reader.ReadString('\n')

	dlRes, err := http.Get(srv.URL + "/api/share/" + tok + "/download")
	if err != nil {
		t.Fatal(err)
	}
	dlBytes, _ := io.ReadAll(dlRes.Body)
	dlRes.Body.Close()
	if dlRes.StatusCode != http.StatusOK || string(dlBytes) != "go-ephemeral-body" {
		t.Fatalf("unexpected download response: %d %q", dlRes.StatusCode, string(dlBytes))
	}

	readEventStatus := func() map[string]any {
		evLine, err1 := reader.ReadString('\n')
		dataLine, err2 := reader.ReadString('\n')
		_, _ = reader.ReadString('\n')
		if err1 != nil || err2 != nil || strings.TrimSpace(evLine) != "event: status" {
			t.Fatalf("unexpected SSE frame: %q / %q (errs=%v, %v)", evLine, dataLine, err1, err2)
		}
		raw := strings.TrimPrefix(strings.TrimSpace(dataLine), "data: ")
		var payload map[string]any
		if err := json.Unmarshal([]byte(raw), &payload); err != nil {
			t.Fatalf("invalid SSE JSON %q: %v", raw, err)
		}
		return payload
	}

	ev1 := readEventStatus()
	ev2 := readEventStatus()
	ev3 := readEventStatus()
	if ev1["status"] != "download_started" || ev2["status"] != "download_completed" || ev3["status"] != "exhausted" {
		t.Fatalf("expected download_started -> download_completed -> exhausted, got %v -> %v -> %v", ev1["status"], ev2["status"], ev3["status"])
	}
	if ev1["mode"] != "send" || ev1["downloadCount"] != float64(1) || ev1["activeDownloads"] != float64(1) || ev1["maxDownloads"] != float64(1) || ev1["singleUse"] != true || ev1["ephemeral"] != true {
		t.Fatalf("unexpected download_started payload: %#v", ev1)
	}
	if ev2["mode"] != "send" || ev2["completedDownloads"] != float64(1) || ev2["activeDownloads"] != float64(0) || ev2["maxDownloads"] != float64(1) || ev2["singleUse"] != true || ev2["ephemeral"] != true {
		t.Fatalf("unexpected download_completed payload: %#v", ev2)
	}
	if ev3["mode"] != "send" || ev3["downloadCount"] != float64(1) || ev3["completedDownloads"] != float64(1) || ev3["activeDownloads"] != float64(0) || ev3["maxDownloads"] != float64(1) || ev3["singleUse"] != true || ev3["ephemeral"] != true {
		t.Fatalf("unexpected exhausted payload: %#v", ev3)
	}

	if _, statErr := os.Stat(file1Path); !os.IsNotExist(statErr) {
		t.Fatalf("expected ephemeral file to be deleted after single-use download, statErr=%v", statErr)
	}

	// 2. Shared file referenced by another active link is NOT deleted on ephemeral purge.
	sharedPath := filepath.Join(upDir, "shared-go.txt")
	_ = os.WriteFile(sharedPath, []byte("shared-body"), 0o644)

	keepRes := doHostJSON(t, http.MethodPost, srv.URL+"/api/share-links", hostTok, `{"mode":"send","path":"shared-go.txt"}`)
	keepRes.Body.Close()

	ephRes2 := doHostJSON(t, http.MethodPost, srv.URL+"/api/share-links", hostTok, `{"mode":"send","path":"shared-go.txt","singleUse":true,"ephemeral":true}`)
	var eph2 map[string]any
	_ = json.NewDecoder(ephRes2.Body).Decode(&eph2)
	ephRes2.Body.Close()
	tok2, _ := eph2["token"].(string)

	dl2, err := http.Get(srv.URL + "/api/share/" + tok2 + "/download")
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.ReadAll(dl2.Body)
	dl2.Body.Close()
	if _, statErr := os.Stat(sharedPath); statErr != nil {
		t.Fatalf("expected shared file referenced by another active link to remain, got %v", statErr)
	}

	// 3. Revoking an ephemeral link deletes its unreferenced vault file.
	revPath := filepath.Join(upDir, "revoke-go.txt")
	_ = os.WriteFile(revPath, []byte("revoke-body"), 0o644)
	ephRes3 := doHostJSON(t, http.MethodPost, srv.URL+"/api/share-links", hostTok, `{"mode":"send","path":"revoke-go.txt","singleUse":true,"ephemeral":true}`)
	var eph3 map[string]any
	_ = json.NewDecoder(ephRes3.Body).Decode(&eph3)
	ephRes3.Body.Close()
	id3, _ := eph3["id"].(string)

	delRes := doHostJSON(t, http.MethodDelete, srv.URL+"/api/share-links/"+id3, hostTok, "")
	delRes.Body.Close()
	if delRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 revoking ephemeral link, got %d", delRes.StatusCode)
	}
	if _, statErr := os.Stat(revPath); !os.IsNotExist(statErr) {
		t.Fatalf("expected ephemeral file to be deleted on revoke, statErr=%v", statErr)
	}
}

func TestShareDownloadPayloadAndSSEHelpers(t *testing.T) {
	unlimitedLink := share.Link{
		ID:                 "link-unlimited",
		Path:               "report.pdf",
		Mode:               "send",
		DownloadCount:      2,
		CompletedDownloads: 1,
		ActiveDownloads:    1,
		MaxDownloads:       0,
		SingleUse:          false,
		Ephemeral:          false,
	}
	limitedLink := share.Link{
		ID:                 "link-limited",
		Path:               "secret.txt",
		Mode:               "receive",
		DownloadCount:      3,
		CompletedDownloads: 3,
		ActiveDownloads:    0,
		MaxDownloads:       3,
		SingleUse:          true,
		Ephemeral:          true,
	}

	gotBroadcastNil := shareDownloadBroadcastPayload("consumed", unlimitedLink)
	wantBroadcastNil := map[string]any{
		"type":               "share_links_updated",
		"action":             "consumed",
		"id":                 "link-unlimited",
		"path":               "report.pdf",
		"downloadCount":      2,
		"completedDownloads": 1,
		"activeDownloads":    1,
		"maxDownloads":       nil,
		"singleUse":          false,
		"ephemeral":          false,
	}
	if !reflect.DeepEqual(gotBroadcastNil, wantBroadcastNil) {
		t.Fatalf("shareDownloadBroadcastPayload(nil maxDownloads) mismatch:\ngot:  %#v\nwant: %#v", gotBroadcastNil, wantBroadcastNil)
	}

	gotBroadcastLimited := shareDownloadBroadcastPayload("download_completed", limitedLink)
	wantBroadcastLimited := map[string]any{
		"type":               "share_links_updated",
		"action":             "download_completed",
		"id":                 "link-limited",
		"path":               "secret.txt",
		"downloadCount":      3,
		"completedDownloads": 3,
		"activeDownloads":    0,
		"maxDownloads":       3,
		"singleUse":          true,
		"ephemeral":          true,
	}
	if !reflect.DeepEqual(gotBroadcastLimited, wantBroadcastLimited) {
		t.Fatalf("shareDownloadBroadcastPayload(non-zero maxDownloads) mismatch:\ngot:  %#v\nwant: %#v", gotBroadcastLimited, wantBroadcastLimited)
	}

	gotSSENil := shareReceiptSSEPayload("download_started", "send", unlimitedLink)
	wantSSENil := map[string]any{
		"status":             "download_started",
		"mode":               "send",
		"downloadCount":      2,
		"completedDownloads": 1,
		"activeDownloads":    1,
		"maxDownloads":       nil,
		"singleUse":          false,
		"ephemeral":          false,
	}
	if !reflect.DeepEqual(gotSSENil, wantSSENil) {
		t.Fatalf("shareReceiptSSEPayload(nil maxDownloads) mismatch:\ngot:  %#v\nwant: %#v", gotSSENil, wantSSENil)
	}

	gotSSELimited := shareReceiptSSEPayload("revoked", limitedLink.Mode, limitedLink)
	wantSSELimited := map[string]any{
		"status":             "revoked",
		"mode":               "receive",
		"downloadCount":      3,
		"completedDownloads": 3,
		"activeDownloads":    0,
		"maxDownloads":       3,
		"singleUse":          true,
		"ephemeral":          true,
	}
	if !reflect.DeepEqual(gotSSELimited, wantSSELimited) {
		t.Fatalf("shareReceiptSSEPayload(non-zero maxDownloads) mismatch:\ngot:  %#v\nwant: %#v", gotSSELimited, wantSSELimited)
	}

	rec := httptest.NewRecorder()
	writeSSEHeaders(rec)
	if rec.Code != http.StatusOK {
		t.Fatalf("writeSSEHeaders status = %d, want %d", rec.Code, http.StatusOK)
	}
	for header, want := range map[string]string{
		"Content-Type":      "text/event-stream",
		"Cache-Control":     "no-store",
		"Connection":        "keep-alive",
		"X-Accel-Buffering": "no",
	} {
		if got := rec.Header().Get(header); got != want {
			t.Fatalf("writeSSEHeaders header %q = %q, want %q", header, got, want)
		}
	}

	// Verify inactive-link SSE payloads preserve link mode and SSE headers for receive links.
	srv, _, _, sec := newPhase4TestServer(t)
	hostTok := sec.HostSecret()

	createRes := doHostJSON(t, http.MethodPost, srv.URL+"/api/share-links", hostTok, `{"mode":"receive","label":"Dropzone"}`)
	if createRes.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 creating receive link, got %d", createRes.StatusCode)
	}
	var created map[string]any
	_ = json.NewDecoder(createRes.Body).Decode(&created)
	createRes.Body.Close()
	linkID, _ := created["id"].(string)
	tok, _ := created["token"].(string)

	revRes := doHostJSON(t, http.MethodPatch, srv.URL+"/api/share-links/"+linkID, hostTok, `{"revoked":true}`)
	revRes.Body.Close()
	if revRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 revoking receive link, got %d", revRes.StatusCode)
	}

	req, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/share/"+tok+"/events", nil)
	req.Header.Set("Accept", "text/event-stream")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()

	if res.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for inactive receive SSE, got %d", res.StatusCode)
	}
	if res.Header.Get("Content-Type") != "text/event-stream" || res.Header.Get("Cache-Control") != "no-store" || res.Header.Get("X-Accel-Buffering") != "no" {
		t.Fatalf("unexpected SSE headers on inactive receive link: %v", res.Header)
	}
	body, _ := io.ReadAll(res.Body)
	lines := strings.Split(strings.TrimSpace(string(body)), "\n")
	if len(lines) < 2 || lines[0] != "event: status" || !strings.HasPrefix(lines[1], "data: ") {
		t.Fatalf("unexpected inactive SSE frame: %q", string(body))
	}
	var payload map[string]any
	if err := json.Unmarshal([]byte(strings.TrimPrefix(lines[1], "data: ")), &payload); err != nil {
		t.Fatalf("invalid inactive SSE JSON: %v", err)
	}
	if payload["status"] != "revoked" || payload["mode"] != "receive" || payload["maxDownloads"] != nil || payload["downloadCount"] != float64(0) || payload["completedDownloads"] != float64(0) || payload["activeDownloads"] != float64(0) || payload["singleUse"] != false || payload["ephemeral"] != false {
		t.Fatalf("unexpected inactive receive SSE payload: %#v", payload)
	}
}
