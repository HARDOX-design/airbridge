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

	// Verify uploadCount incremented in /meta.
	mRes, _ := http.Get(srv.URL + "/api/share/" + tok + "/meta")
	var meta map[string]any
	_ = json.NewDecoder(mRes.Body).Decode(&meta)
	mRes.Body.Close()
	if meta["uploadCount"] != float64(1) || meta["exhausted"] != true {
		t.Fatalf("expected uploadCount=1 exhausted=true in meta, got %v", meta)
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
