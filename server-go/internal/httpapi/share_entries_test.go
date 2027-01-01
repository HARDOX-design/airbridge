package httpapi

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ursishant/airbridge/server-go/internal/security"
	"github.com/ursishant/airbridge/server-go/internal/share"
)

func TestShareLazyDirectoryBrowsingPerFileDownloadPreviewAndEncryptedHeader(t *testing.T) {
	srv, upDir, _, sec := newPhase4TestServer(t)
	hostTok := sec.HostSecret()

	rootDir := filepath.Join(upDir, "BrowseRoot")
	subDir := filepath.Join(rootDir, "docs")
	hiddenDir := filepath.Join(rootDir, ".hidden")
	privateOnlyDir := filepath.Join(rootDir, "private-only")
	for _, d := range []string{subDir, hiddenDir, privateOnlyDir} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	_ = os.WriteFile(filepath.Join(rootDir, "readme.txt"), []byte("root-readme-body"), 0o644)
	_ = os.WriteFile(filepath.Join(rootDir, ".env"), []byte("SECRET=1"), 0o644)
	_ = os.WriteFile(filepath.Join(rootDir, "targeted.txt"), []byte("private-targeted"), 0o644)
	_ = os.WriteFile(filepath.Join(subDir, "guide.md"), []byte("# Nested Guide"), 0o644)
	_ = os.WriteFile(filepath.Join(hiddenDir, "nope.txt"), []byte("hidden"), 0o644)
	_ = os.WriteFile(filepath.Join(privateOnlyDir, "host-only.txt"), []byte("host-only"), 0o644)

	abenc := makeAbenc2Fixture(16)
	_ = os.WriteFile(filepath.Join(subDir, "vault.txt.abenc"), abenc, 0o644)

	outsidePath := filepath.Join(upDir, "outside-secret.txt")
	_ = os.WriteFile(outsidePath, []byte("outside-do-not-leak"), 0o644)
	_ = os.Symlink(outsidePath, filepath.Join(rootDir, "escape.txt"))

	sec.SetTargetedFile("BrowseRoot/targeted.txt", security.TargetedMeta{RecipientIDs: []string{"dev_alice"}})
	sec.SetTargetedFile("BrowseRoot/private-only/host-only.txt", security.TargetedMeta{RecipientIDs: []string{"dev_alice"}})

	// Create PIN-protected shared folder link with maxDownloads=3
	cr := doHostJSON(t, http.MethodPost, srv.URL+"/api/share-links", hostTok, `{"mode":"send","path":"BrowseRoot","requirePin":true,"pin":"4321","maxDownloads":3}`)
	var created map[string]any
	_ = json.NewDecoder(cr.Body).Decode(&created)
	cr.Body.Close()
	if cr.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201, got %d: %v", cr.StatusCode, created)
	}
	tok, _ := created["token"].(string)

	// /entries without PIN -> 401
	noPinRes, err := http.Get(srv.URL + "/api/share/" + tok + "/entries")
	if err != nil {
		t.Fatal(err)
	}
	assertNoOfficeSessionCookies(t, noPinRes)
	noPinRes.Body.Close()
	if noPinRes.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 without PIN, got %d", noPinRes.StatusCode)
	}

	// Verify PIN
	verRes, err := http.Post(srv.URL+"/api/share/"+tok+"/verify", "application/json", strings.NewReader(`{"pin":"4321"}`))
	if err != nil {
		t.Fatal(err)
	}
	var verBody map[string]any
	_ = json.NewDecoder(verRes.Body).Decode(&verBody)
	verRes.Body.Close()
	if verRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 verify, got %d", verRes.StatusCode)
	}
	accessTok, _ := verBody["accessToken"].(string)

	doGuest := func(method, rawURL string) *http.Response {
		t.Helper()
		req, err := http.NewRequest(method, rawURL, nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("X-AirBridge-Share-Access", accessTok)
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		assertNoOfficeSessionCookies(t, res)
		return res
	}

	// Root entries: directories first, excludes hidden/targeted/private-only/symlink
	rootRes := doGuest(http.MethodGet, srv.URL+"/api/share/"+tok+"/entries")
	if rootRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 root entries, got %d", rootRes.StatusCode)
	}
	if rootRes.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("expected Cache-Control: no-store, got %q", rootRes.Header.Get("Cache-Control"))
	}
	var rootData struct {
		ItemIndex *int   `json:"itemIndex"`
		RootName  string `json:"rootName"`
		Path      string `json:"path"`
		Entries   []struct {
			Name        string `json:"name"`
			Path        string `json:"path"`
			IsDirectory bool   `json:"isDirectory"`
			Size        int64  `json:"size"`
			FileCount   *int   `json:"fileCount"`
		} `json:"entries"`
	}
	_ = json.NewDecoder(rootRes.Body).Decode(&rootData)
	rootRes.Body.Close()

	if rootData.RootName != "BrowseRoot" || rootData.Path != "" || rootData.ItemIndex != nil {
		t.Fatalf("unexpected root metadata: %+v", rootData)
	}
	if len(rootData.Entries) != 2 || rootData.Entries[0].Path != "docs" || !rootData.Entries[0].IsDirectory || rootData.Entries[1].Path != "readme.txt" || rootData.Entries[1].IsDirectory {
		t.Fatalf("unexpected root entries: %+v", rootData.Entries)
	}
	if rootData.Entries[0].FileCount == nil || *rootData.Entries[0].FileCount != 2 {
		t.Fatalf("expected docs fileCount=2, got %+v", rootData.Entries[0].FileCount)
	}

	// Nested entries under docs
	nestedRes := doGuest(http.MethodGet, srv.URL+"/api/share/"+tok+"/entries?path=docs")
	var nestedData struct {
		Path    string `json:"path"`
		Entries []struct {
			Path string `json:"path"`
		} `json:"entries"`
	}
	_ = json.NewDecoder(nestedRes.Body).Decode(&nestedData)
	nestedRes.Body.Close()
	if nestedRes.StatusCode != http.StatusOK || nestedData.Path != "docs" || len(nestedData.Entries) != 2 {
		t.Fatalf("unexpected nested entries: status=%d data=%+v", nestedRes.StatusCode, nestedData)
	}

	// Path traversal, backslashes, absolute paths, dotfiles, and symlink escapes must be rejected
	for _, bad := range []string{"../outside-secret.txt", "docs/../../outside-secret.txt", `docs\guide.md`, "/etc/passwd", ".env", ".hidden", "escape.txt"} {
		q := url.QueryEscape(bad)
		r1 := doGuest(http.MethodGet, srv.URL+"/api/share/"+tok+"/entries?path="+q)
		r1.Body.Close()
		if r1.StatusCode != http.StatusBadRequest && r1.StatusCode != http.StatusForbidden && r1.StatusCode != http.StatusNotFound {
			t.Fatalf("entries should reject %q, got %d", bad, r1.StatusCode)
		}
		r2 := doGuest(http.MethodGet, srv.URL+"/api/share/"+tok+"/download?path="+q)
		r2.Body.Close()
		if r2.StatusCode != http.StatusBadRequest && r2.StatusCode != http.StatusForbidden && r2.StatusCode != http.StatusNotFound {
			t.Fatalf("download should reject %q, got %d", bad, r2.StatusCode)
		}
	}

	// Targeted file returns 404 on download
	tgtRes := doGuest(http.MethodGet, srv.URL+"/api/share/"+tok+"/download?path=targeted.txt")
	tgtRes.Body.Close()
	if tgtRes.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 for targeted file, got %d", tgtRes.StatusCode)
	}

	// Preview blocked when maxDownloads is set -> 403
	capPrev := doGuest(http.MethodGet, srv.URL+"/api/share/"+tok+"/preview?path="+url.QueryEscape("docs/guide.md"))
	capPrev.Body.Close()
	if capPrev.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for capped preview, got %d", capPrev.StatusCode)
	}

	// Encrypted header HEAD and GET for nested .abenc
	wantHdrLen := share.ABENC2FixedPrefixLen + 16
	hdrHead := doGuest(http.MethodHead, srv.URL+"/api/share/"+tok+"/encrypted-header?path="+url.QueryEscape("docs/vault.txt.abenc"))
	hdrHead.Body.Close()
	if hdrHead.StatusCode != http.StatusOK || hdrHead.ContentLength != int64(wantHdrLen) {
		t.Fatalf("expected 200 HEAD encrypted-header len=%d, got %d len=%d", wantHdrLen, hdrHead.StatusCode, hdrHead.ContentLength)
	}
	hdrGet := doGuest(http.MethodGet, srv.URL+"/api/share/"+tok+"/encrypted-header?path="+url.QueryEscape("docs/vault.txt.abenc"))
	hdrBytes, _ := io.ReadAll(hdrGet.Body)
	hdrGet.Body.Close()
	if hdrGet.StatusCode != http.StatusOK || !bytes.Equal(hdrBytes, abenc[:wantHdrLen]) {
		t.Fatalf("expected exact ABENC2 prefix, got %d len=%d", hdrGet.StatusCode, len(hdrBytes))
	}

	// HEAD download for single file does not consume quota; GET downloads exact file
	headDl := doGuest(http.MethodHead, srv.URL+"/api/share/"+tok+"/download?path="+url.QueryEscape("docs/guide.md"))
	headDl.Body.Close()
	if headDl.StatusCode != http.StatusOK || headDl.ContentLength != int64(len("# Nested Guide")) {
		t.Fatalf("expected 200 HEAD single-file download, got %d len=%d", headDl.StatusCode, headDl.ContentLength)
	}
	fileDl := doGuest(http.MethodGet, srv.URL+"/api/share/"+tok+"/download?path="+url.QueryEscape("docs/guide.md"))
	fileBody, _ := io.ReadAll(fileDl.Body)
	fileDl.Body.Close()
	if fileDl.StatusCode != http.StatusOK || string(fileBody) != "# Nested Guide" {
		t.Fatalf("expected nested guide content, got %d %q", fileDl.StatusCode, string(fileBody))
	}

	// Full folder ZIP download still works when path is omitted
	zipDl := doGuest(http.MethodGet, srv.URL+"/api/share/"+tok+"/download")
	zipDl.Body.Close()
	if zipDl.StatusCode != http.StatusOK || !strings.Contains(zipDl.Header.Get("Content-Type"), "application/zip") {
		t.Fatalf("expected 200 zip when path omitted, got %d ct=%q", zipDl.StatusCode, zipDl.Header.Get("Content-Type"))
	}

	// Unlimited multi-item bundle with folder item=0 and file item=1
	bCr := doHostJSON(t, http.MethodPost, srv.URL+"/api/share-links", hostTok, `{"mode":"send","paths":["BrowseRoot","outside-secret.txt"]}`)
	var bundle map[string]any
	_ = json.NewDecoder(bCr.Body).Decode(&bundle)
	bCr.Body.Close()
	if bCr.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 bundle, got %d", bCr.StatusCode)
	}
	bTok, _ := bundle["token"].(string)

	// Missing ?item= on bundle -> 400
	bNoItem, _ := http.Get(srv.URL + "/api/share/" + bTok + "/entries")
	bNoItem.Body.Close()
	if bNoItem.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for bundle entries without ?item=, got %d", bNoItem.StatusCode)
	}

	// Non-directory item=1 -> 400
	bFileItem, _ := http.Get(srv.URL + "/api/share/" + bTok + "/entries?item=1")
	bFileItem.Body.Close()
	if bFileItem.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for non-directory bundle item, got %d", bFileItem.StatusCode)
	}

	// Folder item=0 succeeds
	bFolderRes, _ := http.Get(srv.URL + "/api/share/" + bTok + "/entries?item=0&path=docs")
	var bFolderData struct {
		ItemIndex *int `json:"itemIndex"`
		Entries   []struct {
			Path string `json:"path"`
		} `json:"entries"`
	}
	_ = json.NewDecoder(bFolderRes.Body).Decode(&bFolderData)
	bFolderRes.Body.Close()
	if bFolderRes.StatusCode != http.StatusOK || bFolderData.ItemIndex == nil || *bFolderData.ItemIndex != 0 || len(bFolderData.Entries) != 2 {
		t.Fatalf("unexpected bundle folder entries: status=%d data=%+v", bFolderRes.StatusCode, bFolderData)
	}

	// Preview HEAD and GET on bundle folder child file succeed
	prevHeadReq, _ := http.NewRequest(http.MethodHead, srv.URL+"/api/share/"+bTok+"/preview?item=0&path="+url.QueryEscape("docs/guide.md"), nil)
	prevHeadRes, _ := http.DefaultClient.Do(prevHeadReq)
	prevHeadRes.Body.Close()
	if prevHeadRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 HEAD preview, got %d", prevHeadRes.StatusCode)
	}

	prevGetRes, _ := http.Get(srv.URL + "/api/share/" + bTok + "/preview?item=0&path=" + url.QueryEscape("docs/guide.md"))
	prevBody, _ := io.ReadAll(prevGetRes.Body)
	prevGetRes.Body.Close()
	if prevGetRes.StatusCode != http.StatusOK || string(prevBody) != "# Nested Guide" {
		t.Fatalf("expected 200 GET preview, got %d %q", prevGetRes.StatusCode, string(prevBody))
	}

	// Preview of nested .abenc returns 403
	prevAbenc, _ := http.Get(srv.URL + "/api/share/" + bTok + "/preview?item=0&path=" + url.QueryEscape("docs/vault.txt.abenc"))
	prevAbenc.Body.Close()
	if prevAbenc.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for nested .abenc preview, got %d", prevAbenc.StatusCode)
	}
}

func TestShareFolderApprovalScopedToSubPath(t *testing.T) {
	srv, upDir, _, sec := newPhase4TestServer(t)
	hostTok := sec.HostSecret()

	dirPath := filepath.Join(upDir, "ApprovalFolder")
	if err := os.MkdirAll(dirPath, 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(dirPath, "a.txt"), []byte("alpha-file"), 0o644)
	_ = os.WriteFile(filepath.Join(dirPath, "b.txt"), []byte("beta-file"), 0o644)

	cr := doHostJSON(t, http.MethodPost, srv.URL+"/api/share-links", hostTok, `{"mode":"send","path":"ApprovalFolder","autoAccept":false}`)
	var created map[string]any
	_ = json.NewDecoder(cr.Body).Decode(&created)
	cr.Body.Close()
	id, _ := created["id"].(string)
	tok, _ := created["token"].(string)

	// Request access specifically for a.txt
	reqRes, err := http.Post(srv.URL+"/api/share/"+tok+"/request-access", "application/json", strings.NewReader(`{"action":"download","path":"a.txt"}`))
	if err != nil {
		t.Fatal(err)
	}
	var reqBody map[string]any
	_ = json.NewDecoder(reqRes.Body).Decode(&reqBody)
	reqRes.Body.Close()
	if reqRes.StatusCode != http.StatusAccepted {
		t.Fatalf("expected 202 request-access, got %d", reqRes.StatusCode)
	}
	reqID, _ := reqBody["requestId"].(string)

	// Host approves
	decRes := doHostJSON(t, http.MethodPost, srv.URL+"/api/share-links/"+id+"/requests/"+reqID+"/decision", hostTok, `{"decision":"approve"}`)
	decRes.Body.Close()
	if decRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 approve decision, got %d", decRes.StatusCode)
	}

	stRes, _ := http.Get(srv.URL + "/api/share/" + tok + "/request-status/" + reqID)
	var stBody map[string]any
	_ = json.NewDecoder(stRes.Body).Decode(&stBody)
	stRes.Body.Close()
	approvalTok, _ := stBody["approvalToken"].(string)
	if approvalTok == "" {
		t.Fatalf("expected approvalToken, got %v", stBody)
	}

	// Reusing a.txt token for b.txt -> 403
	wrongFile, _ := http.Get(srv.URL + "/api/share/" + tok + "/download?path=b.txt&approval=" + url.QueryEscape(approvalTok))
	wrongFile.Body.Close()
	if wrongFile.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for mismatched subPath, got %d", wrongFile.StatusCode)
	}

	// Reusing a.txt token for full folder ZIP -> 403
	wrongZip, _ := http.Get(srv.URL + "/api/share/" + tok + "/download?approval=" + url.QueryEscape(approvalTok))
	wrongZip.Body.Close()
	if wrongZip.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for full folder ZIP with child-scoped approval, got %d", wrongZip.StatusCode)
	}

	// Using a.txt token for a.txt -> 200
	okRes, _ := http.Get(srv.URL + "/api/share/" + tok + "/download?path=a.txt&approval=" + url.QueryEscape(approvalTok))
	okBody, _ := io.ReadAll(okRes.Body)
	okRes.Body.Close()
	if okRes.StatusCode != http.StatusOK || string(okBody) != "alpha-file" {
		t.Fatalf("expected 200 alpha-file, got %d %q", okRes.StatusCode, string(okBody))
	}
}

func TestShareInputAndTargetHelperParity(t *testing.T) {
	srv, upDir, _, sec := newPhase4TestServer(t)
	hostTok := sec.HostSecret()

	folderPath := filepath.Join(upDir, "ParityFolder")
	if err := os.MkdirAll(folderPath, 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(folderPath, "public.txt"), []byte("public"), 0o644)
	_ = os.WriteFile(filepath.Join(folderPath, "excluded.txt"), []byte("excluded"), 0o644)
	_ = os.WriteFile(filepath.Join(upDir, "single.txt"), []byte("single"), 0o644)
	sec.SetTargetedFile("ParityFolder/excluded.txt", security.TargetedMeta{RecipientIDs: []string{"dev_host"}})

	decodeMap := func(res *http.Response) map[string]any {
		t.Helper()
		defer res.Body.Close()
		var out map[string]any
		if err := json.NewDecoder(res.Body).Decode(&out); err != nil {
			t.Fatalf("failed to decode json response: %v", err)
		}
		return out
	}

	// 1. Multi-item bundle for request-access validation parity (errorCode and no "status" field)
	bCr := doHostJSON(t, http.MethodPost, srv.URL+"/api/share-links", hostTok, `{"mode":"send","paths":["ParityFolder","single.txt"],"autoAccept":false}`)
	bCreated := decodeMap(bCr)
	if bCr.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 bundle, got %d: %v", bCr.StatusCode, bCreated)
	}
	bTok, _ := bCreated["token"].(string)

	// Invalid itemIndex -> 400 with SHARE_INVALID_ITEM_INDEX and no status key
	rBadIdx, err := http.Post(srv.URL+"/api/share/"+bTok+"/request-access", "application/json", strings.NewReader(`{"action":"download","itemIndex":99}`))
	if err != nil {
		t.Fatal(err)
	}
	badIdxBody := decodeMap(rBadIdx)
	if rBadIdx.StatusCode != http.StatusBadRequest || badIdxBody["errorCode"] != "SHARE_INVALID_ITEM_INDEX" {
		t.Fatalf("expected 400 SHARE_INVALID_ITEM_INDEX, got %d %v", rBadIdx.StatusCode, badIdxBody)
	}
	if _, hasStatus := badIdxBody["status"]; hasStatus {
		t.Fatalf("request-access must omit status key on item index error: %v", badIdxBody)
	}

	// Missing itemIndex with bundle path -> 400 with SHARE_INVALID_ITEM_INDEX and no status key
	rMissingIdx, err := http.Post(srv.URL+"/api/share/"+bTok+"/request-access", "application/json", strings.NewReader(`{"action":"download","path":"public.txt"}`))
	if err != nil {
		t.Fatal(err)
	}
	missingIdxBody := decodeMap(rMissingIdx)
	if rMissingIdx.StatusCode != http.StatusBadRequest || missingIdxBody["errorCode"] != "SHARE_INVALID_ITEM_INDEX" {
		t.Fatalf("expected 400 SHARE_INVALID_ITEM_INDEX for bundle path without itemIndex, got %d %v", rMissingIdx.StatusCode, missingIdxBody)
	}
	if _, hasStatus := missingIdxBody["status"]; hasStatus {
		t.Fatalf("request-access must omit status key on missing bundle index: %v", missingIdxBody)
	}

	// Invalid dotfile path -> 403 and no status key
	rDot, err := http.Post(srv.URL+"/api/share/"+bTok+"/request-access", "application/json", strings.NewReader(`{"action":"download","itemIndex":0,"path":".secret"}`))
	if err != nil {
		t.Fatal(err)
	}
	dotBody := decodeMap(rDot)
	if rDot.StatusCode != http.StatusForbidden || dotBody["error"] != "Forbidden path" {
		t.Fatalf("expected 403 Forbidden path, got %d %v", rDot.StatusCode, dotBody)
	}
	if _, hasStatus := dotBody["status"]; hasStatus {
		t.Fatalf("request-access must omit status key on subpath validation error: %v", dotBody)
	}

	// Targeted-excluded subpath -> 404 and no status key
	rExcl, err := http.Post(srv.URL+"/api/share/"+bTok+"/request-access", "application/json", strings.NewReader(`{"action":"download","itemIndex":0,"path":"excluded.txt"}`))
	if err != nil {
		t.Fatal(err)
	}
	exclBody := decodeMap(rExcl)
	if rExcl.StatusCode != http.StatusNotFound || exclBody["error"] != "The requested item was not found" {
		t.Fatalf("expected 404 for excluded subpath in request-access, got %d %v", rExcl.StatusCode, exclBody)
	}
	if _, hasStatus := exclBody["status"]; hasStatus {
		t.Fatalf("request-access must omit status key on excluded target: %v", exclBody)
	}

	// 2. Approval check runs BEFORE target resolution / exclusion checks on encrypted-header and download
	unapprovedHdr, err := http.Get(srv.URL + "/api/share/" + bTok + "/encrypted-header?item=0&path=excluded.txt")
	if err != nil {
		t.Fatal(err)
	}
	unapprovedHdrBody := decodeMap(unapprovedHdr)
	if unapprovedHdr.StatusCode != http.StatusForbidden || unapprovedHdrBody["status"] != "approval_required" {
		t.Fatalf("expected 403 approval_required before exclusion check on encrypted-header, got %d %v", unapprovedHdr.StatusCode, unapprovedHdrBody)
	}

	unapprovedDl, err := http.Get(srv.URL + "/api/share/" + bTok + "/download?item=0&path=excluded.txt")
	if err != nil {
		t.Fatal(err)
	}
	unapprovedDlBody := decodeMap(unapprovedDl)
	if unapprovedDl.StatusCode != http.StatusForbidden || unapprovedDlBody["status"] != "approval_required" || unapprovedDlBody["errorCode"] != "SHARE_APPROVAL_REQUIRED" {
		t.Fatalf("expected 403 approval_required before exclusion check on download, got %d %v", unapprovedDl.StatusCode, unapprovedDlBody)
	}

	// 3. Preview rejects folder root and entries rejects file root with exact error payloads
	fCr := doHostJSON(t, http.MethodPost, srv.URL+"/api/share-links", hostTok, `{"mode":"send","path":"ParityFolder","autoAccept":true}`)
	fCreated := decodeMap(fCr)
	fTok, _ := fCreated["token"].(string)

	prevDir, err := http.Get(srv.URL + "/api/share/" + fTok + "/preview")
	if err != nil {
		t.Fatal(err)
	}
	prevDirBody := decodeMap(prevDir)
	if prevDir.StatusCode != http.StatusBadRequest || prevDirBody["status"] != "bad_request" || prevDirBody["error"] != "Folders cannot be previewed inline" {
		t.Fatalf("expected 400 folder preview rejection, got %d %v", prevDir.StatusCode, prevDirBody)
	}

	sCr := doHostJSON(t, http.MethodPost, srv.URL+"/api/share-links", hostTok, `{"mode":"send","path":"single.txt","autoAccept":true}`)
	sCreated := decodeMap(sCr)
	sTok, _ := sCreated["token"].(string)

	entFile, err := http.Get(srv.URL + "/api/share/" + sTok + "/entries?path=sub")
	if err != nil {
		t.Fatal(err)
	}
	entFileBody := decodeMap(entFile)
	if entFile.StatusCode != http.StatusBadRequest || entFileBody["status"] != "bad_request" || entFileBody["error"] != "Only shared folders can be browsed" {
		t.Fatalf("expected 400 directory-root rejection in entries, got %d %v", entFile.StatusCode, entFileBody)
	}
}

func TestShareTargetedFilesExcludedFromZipTopLevelAndCreate(t *testing.T) {
	srv, upDir, _, sec := newPhase4TestServer(t)
	hostTok := sec.HostSecret()

	rootDir := filepath.Join(upDir, "BrowseRoot")
	docsDir := filepath.Join(rootDir, "docs")
	privateOnlyDir := filepath.Join(rootDir, "private-only")
	onlyTargetedDir := filepath.Join(upDir, "OnlyTargeted")
	for _, d := range []string{docsDir, privateOnlyDir, onlyTargetedDir} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	_ = os.WriteFile(filepath.Join(rootDir, "public.txt"), []byte("public-body"), 0o644)
	_ = os.WriteFile(filepath.Join(rootDir, "targeted.txt"), []byte("secret-targeted-body"), 0o644)
	_ = os.WriteFile(filepath.Join(docsDir, "guide.md"), []byte("# Public Guide"), 0o644)
	_ = os.WriteFile(filepath.Join(privateOnlyDir, "host-only.txt"), []byte("secret-nested"), 0o644)
	_ = os.WriteFile(filepath.Join(upDir, "standalone.txt"), []byte("standalone-public"), 0o644)
	_ = os.WriteFile(filepath.Join(onlyTargetedDir, "secret.txt"), []byte("only-secret"), 0o644)
	_ = os.WriteFile(filepath.Join(upDir, "later-targeted.txt"), []byte("will-become-targeted"), 0o644)
	_ = os.WriteFile(filepath.Join(upDir, "later-targeted.txt.abenc"), makeAbenc2Fixture(16), 0o644)

	sec.SetTargetedFile("BrowseRoot/targeted.txt", security.TargetedMeta{RecipientIDs: []string{"dev_alice"}})
	sec.SetTargetedFile("BrowseRoot/private-only/host-only.txt", security.TargetedMeta{RecipientIDs: []string{"dev_alice"}})
	sec.SetTargetedFile("OnlyTargeted/secret.txt", security.TargetedMeta{RecipientIDs: []string{"dev_alice"}})

	readZipNames := func(res *http.Response) map[string]bool {
		t.Helper()
		defer res.Body.Close()
		raw, err := io.ReadAll(res.Body)
		if err != nil {
			t.Fatal(err)
		}
		zr, err := zip.NewReader(bytes.NewReader(raw), int64(len(raw)))
		if err != nil {
			t.Fatalf("failed to open zip response: %v", err)
		}
		names := make(map[string]bool, len(zr.File))
		for _, f := range zr.File {
			names[f.Name] = true
		}
		return names
	}

	// 1. Direct share link creation for a targeted file (single or in bundle) must be rejected with 403.
	createTargetedSingle := doHostJSON(t, http.MethodPost, srv.URL+"/api/share-links", hostTok, `{"mode":"send","path":"BrowseRoot/targeted.txt"}`)
	createTargetedSingle.Body.Close()
	if createTargetedSingle.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 creating share link for targeted file, got %d", createTargetedSingle.StatusCode)
	}

	createTargetedBundle := doHostJSON(t, http.MethodPost, srv.URL+"/api/share-links", hostTok, `{"mode":"send","paths":["standalone.txt","BrowseRoot/targeted.txt"]}`)
	createTargetedBundle.Body.Close()
	if createTargetedBundle.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 creating bundle share link with targeted file, got %d", createTargetedBundle.StatusCode)
	}

	// 2. Folder ZIP download includes public files and excludes targeted files.
	folderCr := doHostJSON(t, http.MethodPost, srv.URL+"/api/share-links", hostTok, `{"mode":"send","path":"BrowseRoot"}`)
	var folderCreated map[string]any
	_ = json.NewDecoder(folderCr.Body).Decode(&folderCreated)
	folderCr.Body.Close()
	if folderCr.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 for BrowseRoot share, got %d: %v", folderCr.StatusCode, folderCreated)
	}
	folderTok, _ := folderCreated["token"].(string)

	folderZipRes, err := http.Get(srv.URL + "/api/share/" + folderTok + "/download")
	if err != nil {
		t.Fatal(err)
	}
	if folderZipRes.StatusCode != http.StatusOK {
		folderZipRes.Body.Close()
		t.Fatalf("expected 200 for folder ZIP, got %d", folderZipRes.StatusCode)
	}
	folderNames := readZipNames(folderZipRes)
	if !folderNames["public.txt"] || !folderNames["docs/guide.md"] {
		t.Fatalf("expected public files in folder ZIP, got %v", folderNames)
	}
	if folderNames["targeted.txt"] || folderNames["private-only/host-only.txt"] {
		t.Fatalf("targeted files must be excluded from folder ZIP, got %v", folderNames)
	}

	// 3. Bundle ZIP download includes public files and excludes targeted files.
	bundleCr := doHostJSON(t, http.MethodPost, srv.URL+"/api/share-links", hostTok, `{"mode":"send","paths":["BrowseRoot","standalone.txt"]}`)
	var bundleCreated map[string]any
	_ = json.NewDecoder(bundleCr.Body).Decode(&bundleCreated)
	bundleCr.Body.Close()
	if bundleCr.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 for bundle share, got %d: %v", bundleCr.StatusCode, bundleCreated)
	}
	bundleTok, _ := bundleCreated["token"].(string)

	bundleZipRes, err := http.Get(srv.URL + "/api/share/" + bundleTok + "/download")
	if err != nil {
		t.Fatal(err)
	}
	if bundleZipRes.StatusCode != http.StatusOK {
		bundleZipRes.Body.Close()
		t.Fatalf("expected 200 for bundle ZIP, got %d", bundleZipRes.StatusCode)
	}
	bundleNames := readZipNames(bundleZipRes)
	if !bundleNames["BrowseRoot/public.txt"] || !bundleNames["BrowseRoot/docs/guide.md"] || !bundleNames["standalone.txt"] {
		t.Fatalf("expected public files in bundle ZIP, got %v", bundleNames)
	}
	if bundleNames["BrowseRoot/targeted.txt"] || bundleNames["BrowseRoot/private-only/host-only.txt"] {
		t.Fatalf("targeted files must be excluded from bundle ZIP, got %v", bundleNames)
	}

	// Marking standalone.txt targeted after bundle creation also excludes it from bundle ZIP.
	sec.SetTargetedFile("standalone.txt", security.TargetedMeta{RecipientIDs: []string{"dev_alice"}})
	bundleZipRes2, err := http.Get(srv.URL + "/api/share/" + bundleTok + "/download")
	if err != nil {
		t.Fatal(err)
	}
	if bundleZipRes2.StatusCode != http.StatusOK {
		bundleZipRes2.Body.Close()
		t.Fatalf("expected 200 for second bundle ZIP, got %d", bundleZipRes2.StatusCode)
	}
	bundleNames2 := readZipNames(bundleZipRes2)
	if bundleNames2["standalone.txt"] || bundleNames2["BrowseRoot/targeted.txt"] {
		t.Fatalf("newly targeted file must be excluded from bundle ZIP, got %v", bundleNames2)
	}

	// 4. Folder containing ONLY targeted files returns HTTP 404 and does not consume single-use quota.
	onlyCr := doHostJSON(t, http.MethodPost, srv.URL+"/api/share-links", hostTok, `{"mode":"send","path":"OnlyTargeted","singleUse":true}`)
	var onlyCreated map[string]any
	_ = json.NewDecoder(onlyCr.Body).Decode(&onlyCreated)
	onlyCr.Body.Close()
	if onlyCr.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 for OnlyTargeted share, got %d: %v", onlyCr.StatusCode, onlyCreated)
	}
	onlyTok, _ := onlyCreated["token"].(string)

	onlyZipRes, err := http.Get(srv.URL + "/api/share/" + onlyTok + "/download")
	if err != nil {
		t.Fatal(err)
	}
	var onlyErrBody map[string]string
	_ = json.NewDecoder(onlyZipRes.Body).Decode(&onlyErrBody)
	onlyZipRes.Body.Close()
	if onlyZipRes.StatusCode != http.StatusNotFound || onlyErrBody["status"] != "not_found" {
		t.Fatalf("expected 404 not_found for all-targeted folder ZIP, got %d %v", onlyZipRes.StatusCode, onlyErrBody)
	}

	// Add a public file to OnlyTargeted; single-use quota must still be intact.
	_ = os.WriteFile(filepath.Join(onlyTargetedDir, "now-public.txt"), []byte("ok"), 0o644)
	onlyZipRetry, err := http.Get(srv.URL + "/api/share/" + onlyTok + "/download")
	if err != nil {
		t.Fatal(err)
	}
	if onlyZipRetry.StatusCode != http.StatusOK {
		onlyZipRetry.Body.Close()
		t.Fatalf("expected 200 after adding public file (quota not consumed), got %d", onlyZipRetry.StatusCode)
	}
	onlyRetryNames := readZipNames(onlyZipRetry)
	if !onlyRetryNames["now-public.txt"] || onlyRetryNames["secret.txt"] {
		t.Fatalf("unexpected entries in OnlyTargeted retry ZIP: %v", onlyRetryNames)
	}

	// 5. Top-level single-file share (targeted after link creation) returns 404 not_found on download, preview, and encrypted-header.
	plainCr := doHostJSON(t, http.MethodPost, srv.URL+"/api/share-links", hostTok, `{"mode":"send","path":"later-targeted.txt"}`)
	var plainCreated map[string]any
	_ = json.NewDecoder(plainCr.Body).Decode(&plainCreated)
	plainCr.Body.Close()
	if plainCr.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 for later-targeted.txt share, got %d", plainCr.StatusCode)
	}
	plainTok, _ := plainCreated["token"].(string)

	abencCr := doHostJSON(t, http.MethodPost, srv.URL+"/api/share-links", hostTok, `{"mode":"send","path":"later-targeted.txt.abenc"}`)
	var abencCreated map[string]any
	_ = json.NewDecoder(abencCr.Body).Decode(&abencCreated)
	abencCr.Body.Close()
	if abencCr.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 for later-targeted.txt.abenc share, got %d", abencCr.StatusCode)
	}
	abencTok, _ := abencCreated["token"].(string)

	sec.SetTargetedFile("later-targeted.txt", security.TargetedMeta{RecipientIDs: []string{"dev_alice"}})
	sec.SetTargetedFile("later-targeted.txt.abenc", security.TargetedMeta{RecipientIDs: []string{"dev_alice"}})

	for _, tc := range []struct {
		name   string
		method string
		url    string
	}{
		{"top-level download GET", http.MethodGet, srv.URL + "/api/share/" + plainTok + "/download"},
		{"top-level download HEAD", http.MethodHead, srv.URL + "/api/share/" + plainTok + "/download"},
		{"top-level preview GET", http.MethodGet, srv.URL + "/api/share/" + plainTok + "/preview"},
		{"top-level preview HEAD", http.MethodHead, srv.URL + "/api/share/" + plainTok + "/preview"},
		{"top-level encrypted-header GET", http.MethodGet, srv.URL + "/api/share/" + abencTok + "/encrypted-header"},
		{"top-level encrypted-header HEAD", http.MethodHead, srv.URL + "/api/share/" + abencTok + "/encrypted-header"},
	} {
		req, _ := http.NewRequest(tc.method, tc.url, nil)
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("%s request failed: %v", tc.name, err)
		}
		var errBody map[string]string
		if tc.method == http.MethodGet {
			_ = json.NewDecoder(res.Body).Decode(&errBody)
		}
		res.Body.Close()
		if res.StatusCode != http.StatusNotFound {
			t.Fatalf("%s: expected 404, got %d (%v)", tc.name, res.StatusCode, errBody)
		}
		if tc.method == http.MethodGet && errBody["status"] != "not_found" {
			t.Fatalf("%s: expected status=not_found, got %v", tc.name, errBody)
		}
	}
}
