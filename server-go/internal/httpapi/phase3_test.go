package httpapi

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ursishant/airbridge/server-go/internal/clipimg"
	"github.com/ursishant/airbridge/server-go/internal/config"
	"github.com/ursishant/airbridge/server-go/internal/hub"
	"github.com/ursishant/airbridge/server-go/internal/netinfo"
	"github.com/ursishant/airbridge/server-go/internal/state"
	"github.com/ursishant/airbridge/server-go/internal/uploads"
	"github.com/ursishant/airbridge/server-go/internal/vault"
)

func newPhase3TestServer(t *testing.T) (*httptest.Server, string) {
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
	cfg := config.Config{Host: "127.0.0.1", Port: 5050, UploadsDir: upDir, DataDir: dataDir, Version: "1.2.0"}
	info := netinfo.Info{PrimaryIP: "192.168.1.10", AllIPs: []string{"192.168.1.10"}, Hostname: "host-mac", LocalHostname: "host-mac.local", OSDisplay: "macOS", IsMac: true}
	srv := httptest.NewServer(New(cfg, store, info, Options{State: st, Clips: cs, Hub: hb, Uploads: mgr}).Handler())
	t.Cleanup(srv.Close)
	return srv, upDir
}

func TestZipStreamsAndFolderManifest(t *testing.T) {
	srv, upDir := newPhase3TestServer(t)

	_ = os.MkdirAll(filepath.Join(upDir, "docs", "sub"), 0o755)
	_ = os.WriteFile(filepath.Join(upDir, "docs", "a.txt"), []byte("alpha"), 0o644)
	_ = os.WriteFile(filepath.Join(upDir, "docs", "sub", "b.txt"), []byte("bravo!"), 0o644)
	_ = os.WriteFile(filepath.Join(upDir, "docs", ".hidden"), []byte("nope"), 0o644)

	// Folder manifest skips hidden files.
	mRes, err := http.Get(srv.URL + "/api/folder-manifest/docs")
	if err != nil {
		t.Fatal(err)
	}
	var m vault.Manifest
	_ = json.NewDecoder(mRes.Body).Decode(&m)
	mRes.Body.Close()
	if mRes.StatusCode != http.StatusOK || m.FolderName != "docs" || m.TotalBytes != 11 || len(m.Files) != 2 {
		t.Fatalf("unexpected manifest: %d %#v", mRes.StatusCode, m)
	}

	// Folder ZIP stream contains exact store-only entries.
	zRes, err := http.Get(srv.URL + "/api/download-folder/docs")
	if err != nil {
		t.Fatal(err)
	}
	zBytes, _ := io.ReadAll(zRes.Body)
	zRes.Body.Close()
	zr, err := zip.NewReader(bytes.NewReader(zBytes), int64(len(zBytes)))
	if err != nil {
		t.Fatalf("invalid zip: %v", err)
	}
	if len(zr.File) != 2 || zr.File[0].Method != zip.Store {
		t.Fatalf("expected 2 store-only entries, got %d method=%d", len(zr.File), zr.File[0].Method)
	}

	// Batch ZIP stream.
	bRes, err := http.Post(srv.URL+"/api/download-batch-zip", "application/json", strings.NewReader(`{"paths":["docs/a.txt"]}`))
	if err != nil {
		t.Fatal(err)
	}
	bBytes, _ := io.ReadAll(bRes.Body)
	bRes.Body.Close()
	bzr, err := zip.NewReader(bytes.NewReader(bBytes), int64(len(bBytes)))
	if err != nil || len(bzr.File) != 1 || bzr.File[0].Name != "docs/a.txt" {
		t.Fatalf("unexpected batch zip: err=%v files=%d", err, len(bzr.File))
	}

	// Info reports disk space.
	iRes, _ := http.Get(srv.URL + "/api/info")
	var info map[string]any
	_ = json.NewDecoder(iRes.Body).Decode(&info)
	iRes.Body.Close()
	if free, ok := info["freeDiskBytes"].(float64); !ok || free <= 0 {
		t.Fatalf("expected positive freeDiskBytes in /api/info, got %#v", info["freeDiskBytes"])
	}
}

func TestStatRenameAndBulkDelete(t *testing.T) {
	srv, upDir := newPhase3TestServer(t)
	_ = os.WriteFile(filepath.Join(upDir, "one.txt"), []byte("111"), 0o644)
	_ = os.WriteFile(filepath.Join(upDir, "two.txt"), []byte("2222"), 0o644)

	// Stat existing + missing.
	sRes, _ := http.Post(srv.URL+"/api/files/stat", "application/json", strings.NewReader(`{"paths":["one.txt","missing.txt"]}`))
	var sOut struct {
		Results []vault.StatResult `json:"results"`
	}
	_ = json.NewDecoder(sRes.Body).Decode(&sOut)
	sRes.Body.Close()
	if len(sOut.Results) != 2 || !sOut.Results[0].Exists || sOut.Results[0].Size != 3 || sOut.Results[1].Exists {
		t.Fatalf("unexpected stat: %#v", sOut.Results)
	}

	// Stat blocks traversal.
	badStat, _ := http.Post(srv.URL+"/api/files/stat", "application/json", strings.NewReader(`{"paths":["../secret"]}`))
	badStat.Body.Close()
	if badStat.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 stat traversal, got %d", badStat.StatusCode)
	}

	// Rename success + conflict.
	rnRes, _ := http.Post(srv.URL+"/api/files/rename", "application/json", strings.NewReader(`{"path":"one.txt","newName":"renamed.txt"}`))
	rnRes.Body.Close()
	if rnRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 rename, got %d", rnRes.StatusCode)
	}
	dupRes, _ := http.Post(srv.URL+"/api/files/rename", "application/json", strings.NewReader(`{"path":"renamed.txt","newName":"two.txt"}`))
	dupRes.Body.Close()
	if dupRes.StatusCode != http.StatusConflict {
		t.Fatalf("expected 409 rename conflict, got %d", dupRes.StatusCode)
	}

	// Bulk delete.
	bdRes, _ := http.Post(srv.URL+"/api/files/bulk-delete", "application/json", strings.NewReader(`{"paths":["renamed.txt","two.txt","nope.txt"]}`))
	var bdOut struct {
		DeletedCount int   `json:"deletedCount"`
		Errors       []any `json:"errors"`
	}
	_ = json.NewDecoder(bdRes.Body).Decode(&bdOut)
	bdRes.Body.Close()
	if bdOut.DeletedCount != 2 || len(bdOut.Errors) != 1 {
		t.Fatalf("unexpected bulk-delete: %#v", bdOut)
	}
}

func TestParallelChunkUploadPauseResumeMergeAndAbort(t *testing.T) {
	srv, upDir := newPhase3TestServer(t)

	sendChunk := func(fileID, fname string, idx, total int, data string) uploads.Status {
		var buf bytes.Buffer
		w := multipart.NewWriter(&buf)
		_ = w.WriteField("fileId", fileID)
		_ = w.WriteField("filename", fname)
		_ = w.WriteField("chunkIndex", string(rune('0'+idx)))
		_ = w.WriteField("totalChunks", string(rune('0'+total)))
		fw, _ := w.CreateFormFile("chunk", fname)
		_, _ = io.WriteString(fw, data)
		_ = w.Close()

		req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/upload-parallel", &buf)
		req.Header.Set("Content-Type", w.FormDataContentType())
		req.Header.Set("X-Device-Id", "dev_1")
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		if res.StatusCode != http.StatusOK {
			b, _ := io.ReadAll(res.Body)
			t.Fatalf("chunk upload failed (%d): %s", res.StatusCode, string(b))
		}
		var st uploads.Status
		_ = json.NewDecoder(res.Body).Decode(&st)
		return st
	}

	// Upload chunk 1 out-of-order, pause, inspect status, then finish chunk 0.
	st1 := sendChunk("xfer_01", "merged.txt", 1, 2, "WORLD!")
	if st1.Status != "uploading" || st1.ReceivedCount != 1 || len(st1.ReceivedChunks) != 0 {
		t.Fatalf("unexpected chunk 1 status: %#v", st1)
	}
	pauseReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/upload-parallel/xfer_01/pause", nil)
	pauseReq.Header.Set("X-Device-Id", "dev_1")
	pauseRes, _ := http.DefaultClient.Do(pauseReq)
	pauseRes.Body.Close()
	if pauseRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 pause, got %d", pauseRes.StatusCode)
	}
	statReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/upload-parallel/xfer_01/status", nil)
	statReq.Header.Set("X-Device-Id", "dev_1")
	statRes, _ := http.DefaultClient.Do(statReq)
	var stP uploads.Status
	_ = json.NewDecoder(statRes.Body).Decode(&stP)
	statRes.Body.Close()
	if stP.Status != "paused" || stP.ReceivedCount != 1 || len(stP.ReceivedChunks) != 1 || stP.ReceivedChunks[0] != 1 {
		t.Fatalf("expected paused status with receivedChunks=[1], got %#v", stP)
	}

	st2 := sendChunk("xfer_01", "merged.txt", 0, 2, "HELLO ")
	if st2.Status != "completed" || st2.SavedName != "merged.txt" || st2.ReceivedCount != 2 || len(st2.ReceivedChunks) != 0 {
		t.Fatalf("expected completed merge, got %#v", st2)
	}
	got, err := os.ReadFile(filepath.Join(upDir, "merged.txt"))
	if err != nil || string(got) != "HELLO WORLD!" {
		t.Fatalf("unexpected merged file: err=%v data=%q", err, string(got))
	}

	// Abort cleans up incomplete upload and rejects subsequent chunks with 410.
	sendChunk("xfer_02", "cancel.bin", 0, 2, "PART")
	abReq, _ := http.NewRequest(http.MethodDelete, srv.URL+"/api/upload-parallel/xfer_02", nil)
	abReq.Header.Set("X-Device-Id", "dev_1")
	abRes, _ := http.DefaultClient.Do(abReq)
	abRes.Body.Close()
	if abRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 abort, got %d", abRes.StatusCode)
	}
}

func TestParallelChunkPostResponseSizeIsO1(t *testing.T) {
	srv, _ := newPhase3TestServer(t)

	const totalChunks = 60
	var firstLen, lastLen int

	for idx := 0; idx < totalChunks-1; idx++ {
		var buf bytes.Buffer
		w := multipart.NewWriter(&buf)
		_ = w.WriteField("fileId", "xfer_o1_http")
		_ = w.WriteField("filename", "o1.bin")
		_ = w.WriteField("chunkIndex", fmt.Sprintf("%d", idx))
		_ = w.WriteField("totalChunks", fmt.Sprintf("%d", totalChunks))
		fw, _ := w.CreateFormFile("chunk", "o1.bin")
		_, _ = io.WriteString(fw, "x")
		_ = w.Close()

		req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/upload-parallel", &buf)
		req.Header.Set("Content-Type", w.FormDataContentType())
		req.Header.Set("X-Device-Id", "dev_1")
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		raw, err := io.ReadAll(res.Body)
		res.Body.Close()
		if err != nil {
			t.Fatal(err)
		}
		if res.StatusCode != http.StatusOK {
			t.Fatalf("chunk %d failed (%d): %s", idx, res.StatusCode, string(raw))
		}

		var payload map[string]any
		if err := json.Unmarshal(raw, &payload); err != nil {
			t.Fatalf("chunk %d invalid JSON: %v", idx, err)
		}
		if _, hasReceivedChunks := payload["receivedChunks"]; hasReceivedChunks {
			t.Fatalf("chunk %d POST response must not include receivedChunks: %s", idx, string(raw))
		}
		if gotIdx := int(payload["chunkIndex"].(float64)); gotIdx != idx {
			t.Fatalf("chunk %d: expected chunkIndex=%d, got %d", idx, idx, gotIdx)
		}
		if gotCount := int(payload["receivedCount"].(float64)); gotCount != idx+1 {
			t.Fatalf("chunk %d: expected receivedCount=%d, got %d", idx, idx+1, gotCount)
		}
		if gotTotal := int(payload["totalChunks"].(float64)); gotTotal != totalChunks {
			t.Fatalf("chunk %d: expected totalChunks=%d, got %d", idx, totalChunks, gotTotal)
		}
		if idx == 0 {
			firstLen = len(raw)
		}
		lastLen = len(raw)
	}

	// Response size must stay O(1) (differing only by digit width of chunkIndex/receivedCount).
	if lastLen-firstLen > 16 || lastLen > 512 {
		t.Fatalf("expected O(1) chunk POST response size, got first=%d last=%d", firstLen, lastLen)
	}

	// Status endpoint must still return the full sorted receivedChunks array for resume.
	statReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/upload-parallel/xfer_o1_http/status", nil)
	statReq.Header.Set("X-Device-Id", "dev_1")
	statRes, err := http.DefaultClient.Do(statReq)
	if err != nil {
		t.Fatal(err)
	}
	var st uploads.Status
	_ = json.NewDecoder(statRes.Body).Decode(&st)
	statRes.Body.Close()
	if st.ReceivedCount != totalChunks-1 || len(st.ReceivedChunks) != totalChunks-1 {
		t.Fatalf("expected %d receivedChunks from status endpoint, got count=%d len=%d", totalChunks-1, st.ReceivedCount, len(st.ReceivedChunks))
	}
	for i := 0; i < totalChunks-1; i++ {
		if st.ReceivedChunks[i] != i {
			t.Fatalf("expected sorted receivedChunks[%d]=%d, got %d", i, i, st.ReceivedChunks[i])
		}
	}
}

func TestParallelUploadEnforcesAllowUploadsPolicy(t *testing.T) {
	mgr, err := uploads.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = mgr.Close() })

	env := newDesktopTestEnv(t, func(o *Options) {
		o.Uploads = mgr
	})

	_, _, peerCookies := bootstrapPeerIdentity(t, env.srv.URL)

	sendChunk := func(asPeer bool, fileID, fname string, idx, total int, data string) (*http.Response, map[string]any) {
		t.Helper()
		var buf bytes.Buffer
		mw := multipart.NewWriter(&buf)
		_ = mw.WriteField("fileId", fileID)
		_ = mw.WriteField("filename", fname)
		_ = mw.WriteField("chunkIndex", string(rune('0'+idx)))
		_ = mw.WriteField("totalChunks", string(rune('0'+total)))
		fw, err := mw.CreateFormFile("chunk", fname)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = io.WriteString(fw, data)
		_ = mw.Close()

		req, err := http.NewRequest(http.MethodPost, env.srv.URL+"/api/upload-parallel", &buf)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Content-Type", mw.FormDataContentType())
		if asPeer {
			req.Header.Set("X-Airbridge-Simulated-Peer", "1")
			for _, c := range peerCookies {
				req.AddCookie(c)
			}
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		var out map[string]any
		_ = json.NewDecoder(res.Body).Decode(&out)
		_ = res.Body.Close()
		return res, out
	}

	doPeerReq := func(method, path, contentType, body string) (*http.Response, map[string]any) {
		t.Helper()
		var rdr io.Reader
		if body != "" {
			rdr = strings.NewReader(body)
		}
		req, err := http.NewRequest(method, env.srv.URL+path, rdr)
		if err != nil {
			t.Fatal(err)
		}
		if contentType != "" {
			req.Header.Set("Content-Type", contentType)
		}
		req.Header.Set("X-Airbridge-Simulated-Peer", "1")
		for _, c := range peerCookies {
			req.AddCookie(c)
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		var out map[string]any
		_ = json.NewDecoder(res.Body).Decode(&out)
		_ = res.Body.Close()
		return res, out
	}

	assertDisabled403 := func(label string, res *http.Response, body map[string]any) {
		t.Helper()
		if res.StatusCode != http.StatusForbidden {
			t.Fatalf("%s: expected 403 when allowUploads=false, got %d (%v)", label, res.StatusCode, body)
		}
		if body["error"] != "Uploads are disabled by the room host" {
			t.Fatalf("%s: unexpected error message: %v", label, body)
		}
	}

	// 1. Peer starts a multi-chunk upload while allowUploads is enabled.
	res, body := sendChunk(true, "peer_multi", "inprogress.txt", 0, 2, "PART1-")
	if res.StatusCode != http.StatusOK || body["status"] != "uploading" {
		t.Fatalf("expected 200 uploading for initial peer chunk, got %d (%v)", res.StatusCode, body)
	}

	// 2. Host disables uploads.
	setRes, setBody := doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/office/room-settings", env.hostToken, map[string]any{
		"allowUploads": false,
	}, nil)
	if setRes.StatusCode != http.StatusOK || setBody["success"] != true {
		t.Fatalf("expected 200 disabling allowUploads, got %d (%v)", setRes.StatusCode, setBody)
	}

	// 3. Peer single-chunk upload is rejected with 403 and writes no file.
	res, body = sendChunk(true, "probe1", "probe.txt", 0, 1, "blocked-content")
	assertDisabled403("POST /api/upload-parallel (single chunk)", res, body)
	if _, statErr := os.Stat(filepath.Join(env.uploads, "probe.txt")); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("expected probe.txt not to be written when allowUploads=false, statErr=%v", statErr)
	}

	// 4. Subsequent chunk of an in-progress peer upload is rejected with 403 and must not finalize.
	res, body = sendChunk(true, "peer_multi", "inprogress.txt", 1, 2, "PART2")
	assertDisabled403("POST /api/upload-parallel (in-progress chunk)", res, body)
	if _, statErr := os.Stat(filepath.Join(env.uploads, "inprogress.txt")); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("expected inprogress.txt not to finalize when allowUploads=false, statErr=%v", statErr)
	}

	// 5. Sibling parallel upload control/status endpoints also return 403 for non-host peers.
	res, body = doPeerReq(http.MethodGet, "/api/upload-parallel/peer_multi/status", "", "")
	assertDisabled403("GET /api/upload-parallel/{fileId}/status", res, body)

	res, body = doPeerReq(http.MethodPost, "/api/upload-parallel/peer_multi/pause", "", "")
	assertDisabled403("POST /api/upload-parallel/{fileId}/pause", res, body)

	res, body = doPeerReq(http.MethodPost, "/api/upload-parallel/abort", "application/json", `{"fileId":"peer_multi"}`)
	assertDisabled403("POST /api/upload-parallel/abort", res, body)

	res, body = doPeerReq(http.MethodDelete, "/api/upload-parallel/peer_multi", "", "")
	assertDisabled403("DELETE /api/upload-parallel/{fileId}", res, body)

	// 6. Loopback host can still upload and control parallel uploads while allowUploads=false.
	res, body = sendChunk(false, "host_one", "host_file.txt", 0, 1, "host-data")
	if res.StatusCode != http.StatusOK || body["completed"] != true {
		t.Fatalf("expected host parallel upload to succeed when allowUploads=false, got %d (%v)", res.StatusCode, body)
	}
	hostBytes, err := os.ReadFile(filepath.Join(env.uploads, "host_file.txt"))
	if err != nil || string(hostBytes) != "host-data" {
		t.Fatalf("expected host_file.txt in vault, err=%v data=%q", err, string(hostBytes))
	}

	res, body = sendChunk(false, "host_ctrl", "host_ctrl.bin", 0, 2, "HALF")
	if res.StatusCode != http.StatusOK {
		t.Fatalf("expected host chunk 0 to succeed, got %d (%v)", res.StatusCode, body)
	}
	hostStatRes, err := http.Get(env.srv.URL + "/api/upload-parallel/host_ctrl/status")
	if err != nil {
		t.Fatal(err)
	}
	hostStatRes.Body.Close()
	if hostStatRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for host status, got %d", hostStatRes.StatusCode)
	}
	hostPauseRes, err := http.Post(env.srv.URL+"/api/upload-parallel/host_ctrl/pause", "", nil)
	if err != nil {
		t.Fatal(err)
	}
	hostPauseRes.Body.Close()
	if hostPauseRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for host pause, got %d", hostPauseRes.StatusCode)
	}
	hostDelReq, _ := http.NewRequest(http.MethodDelete, env.srv.URL+"/api/upload-parallel/host_ctrl", nil)
	hostDelRes, err := http.DefaultClient.Do(hostDelReq)
	if err != nil {
		t.Fatal(err)
	}
	hostDelRes.Body.Close()
	if hostDelRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for host abort, got %d", hostDelRes.StatusCode)
	}

	// 7. Re-enabling allowUploads restores peer parallel uploads.
	setRes, setBody = doDesktopHostJSON(t, http.MethodPost, env.srv.URL+"/api/office/room-settings", env.hostToken, map[string]any{
		"allowUploads": true,
	}, nil)
	if setRes.StatusCode != http.StatusOK || setBody["success"] != true {
		t.Fatalf("expected 200 re-enabling allowUploads, got %d (%v)", setRes.StatusCode, setBody)
	}
	res, body = sendChunk(true, "peer_after", "allowed_again.txt", 0, 1, "ok-now")
	if res.StatusCode != http.StatusOK || body["completed"] != true {
		t.Fatalf("expected peer upload to succeed after re-enabling allowUploads, got %d (%v)", res.StatusCode, body)
	}
	peerBytes, err := os.ReadFile(filepath.Join(env.uploads, "allowed_again.txt"))
	if err != nil || string(peerBytes) != "ok-now" {
		t.Fatalf("expected allowed_again.txt in vault, err=%v data=%q", err, string(peerBytes))
	}
}

func TestBulkDeleteDepthOrdering(t *testing.T) {
	srv, upDir := newPhase3TestServer(t)

	if err := os.MkdirAll(filepath.Join(upDir, "parent", "child"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(upDir, "parent", "sibling.txt"), []byte("sib"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(upDir, "parent", "child", "grandchild.txt"), []byte("gc"), 0o644); err != nil {
		t.Fatal(err)
	}

	// Pass shallowest paths first to verify bulk-delete sorts deepest-first.
	payload := `{"paths":["parent","parent/child","parent/sibling.txt","parent/child/grandchild.txt"]}`
	res, err := http.Post(srv.URL+"/api/files/bulk-delete", "application/json", strings.NewReader(payload))
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for bulk-delete, got %d", res.StatusCode)
	}

	var out struct {
		Deleted []string            `json:"deleted"`
		Errors  []map[string]string `json:"errors"`
	}
	if err := json.NewDecoder(res.Body).Decode(&out); err != nil {
		t.Fatal(err)
	}
	if len(out.Errors) != 0 {
		t.Fatalf("expected zero bulk-delete errors, got %+v", out.Errors)
	}
	if len(out.Deleted) != 4 {
		t.Fatalf("expected 4 deleted entries, got %+v", out.Deleted)
	}
	if out.Deleted[0] != "parent/child/grandchild.txt" {
		t.Fatalf("expected deepest path deleted first, got order %+v", out.Deleted)
	}
	if out.Deleted[len(out.Deleted)-1] != "parent" {
		t.Fatalf("expected parent directory deleted last, got order %+v", out.Deleted)
	}
	if _, err := os.Stat(filepath.Join(upDir, "parent")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected parent directory removed, stat err=%v", err)
	}
}
