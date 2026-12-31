package httpapi

import (
	"bytes"
	"encoding/json"
	"fmt"
	"mime/multipart"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"
)

func TestUploadAndDownloadPreservesMtime(t *testing.T) {
	ts, upDir := newPhase3TestServer(t)

	expectedA := time.Date(2022, 5, 18, 11, 22, 33, 0, time.UTC)
	expectedB := time.Date(2021, 1, 9, 4, 5, 6, 0, time.UTC)
	mtimesJSON, err := json.Marshal([]int64{expectedA.UnixMilli(), expectedB.UnixMilli()})
	if err != nil {
		t.Fatal(err)
	}

	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	if err := mw.WriteField("paths", `["photo.jpg","docs/report.txt"]`); err != nil {
		t.Fatal(err)
	}
	if err := mw.WriteField("mtimes", string(mtimesJSON)); err != nil {
		t.Fatal(err)
	}
	fw1, err := mw.CreateFormFile("files", "photo.jpg")
	if err != nil {
		t.Fatal(err)
	}
	_, _ = fw1.Write([]byte("photo-data"))
	fw2, err := mw.CreateFormFile("files", "report.txt")
	if err != nil {
		t.Fatal(err)
	}
	_, _ = fw2.Write([]byte("report-data"))
	if err := mw.Close(); err != nil {
		t.Fatal(err)
	}

	req, err := http.NewRequest(http.MethodPost, ts.URL+"/api/upload", &body)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", mw.FormDataContentType())
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 from /api/upload, got %d", resp.StatusCode)
	}

	infoA, err := os.Stat(filepath.Join(upDir, "photo.jpg"))
	if err != nil {
		t.Fatal(err)
	}
	if diff := infoA.ModTime().Sub(expectedA).Abs(); diff > time.Second {
		t.Fatalf("photo.jpg mtime mismatch: got %v, expected %v", infoA.ModTime(), expectedA)
	}
	if runtime.GOOS != "windows" && infoA.Mode()&0o111 != 0 {
		t.Fatalf("photo.jpg must not have executable bits, mode=%o", infoA.Mode())
	}

	infoB, err := os.Stat(filepath.Join(upDir, "docs", "report.txt"))
	if err != nil {
		t.Fatal(err)
	}
	if diff := infoB.ModTime().Sub(expectedB).Abs(); diff > time.Second {
		t.Fatalf("docs/report.txt mtime mismatch: got %v, expected %v", infoB.ModTime(), expectedB)
	}

	dlResp, err := http.Get(ts.URL + "/api/files/photo.jpg")
	if err != nil {
		t.Fatal(err)
	}
	_ = dlResp.Body.Close()
	if dlResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 from /api/files/photo.jpg, got %d", dlResp.StatusCode)
	}
	lm := dlResp.Header.Get("Last-Modified")
	parsedLM, err := http.ParseTime(lm)
	if err != nil {
		t.Fatalf("invalid Last-Modified header %q: %v", lm, err)
	}
	if diff := parsedLM.Sub(expectedA).Abs(); diff > time.Second {
		t.Fatalf("Last-Modified mismatch: got %v, expected %v", parsedLM, expectedA)
	}
}

func TestUploadParallelPreservesMtime(t *testing.T) {
	ts, upDir := newPhase3TestServer(t)
	expected := time.Date(2020, 8, 24, 15, 30, 45, 0, time.UTC)

	sendChunk := func(chunkIdx int, data string, includeMtime bool) {
		t.Helper()
		var body bytes.Buffer
		mw := multipart.NewWriter(&body)
		_ = mw.WriteField("fileId", "mtime_parallel_01")
		_ = mw.WriteField("chunkIndex", fmt.Sprintf("%d", chunkIdx))
		_ = mw.WriteField("totalChunks", "2")
		_ = mw.WriteField("filename", "backup.bin")
		_ = mw.WriteField("relativePath", "nested/backup.bin")
		if includeMtime {
			_ = mw.WriteField("mtimeMs", fmt.Sprintf("%d", expected.UnixMilli()))
		}
		fw, err := mw.CreateFormFile("chunk", "backup.bin")
		if err != nil {
			t.Fatal(err)
		}
		_, _ = fw.Write([]byte(data))
		if err := mw.Close(); err != nil {
			t.Fatal(err)
		}

		req, err := http.NewRequest(http.MethodPost, ts.URL+"/api/upload-parallel", &body)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Content-Type", mw.FormDataContentType())
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("chunk %d failed with status %d", chunkIdx, resp.StatusCode)
		}
	}

	// Send mtimeMs on chunk 0 and omit on chunk 1 to ensure transfer retains it across chunks.
	sendChunk(0, "hello-", true)
	sendChunk(1, "world", false)

	info, err := os.Stat(filepath.Join(upDir, "nested", "backup.bin"))
	if err != nil {
		t.Fatal(err)
	}
	if diff := info.ModTime().Sub(expected).Abs(); diff > time.Second {
		t.Fatalf("parallel upload mtime mismatch: got %v, expected %v", info.ModTime(), expected)
	}
	if runtime.GOOS != "windows" && info.Mode()&0o111 != 0 {
		t.Fatalf("parallel uploaded file must not have executable bits, mode=%o", info.Mode())
	}
}

func TestUploadIgnoresInvalidOrMissingMtime(t *testing.T) {
	ts, upDir := newPhase3TestServer(t)

	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	_ = mw.WriteField("paths", `["neg.txt","bad.txt"]`)
	_ = mw.WriteField("mtimes", `[-1000,"invalid-date"]`)
	fw1, _ := mw.CreateFormFile("files", "neg.txt")
	_, _ = fw1.Write([]byte("a"))
	fw2, _ := mw.CreateFormFile("files", "bad.txt")
	_, _ = fw2.Write([]byte("b"))
	_ = mw.Close()

	req, err := http.NewRequest(http.MethodPost, ts.URL+"/api/upload", &body)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", mw.FormDataContentType())
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 when mtimes are invalid, got %d", resp.StatusCode)
	}
	if _, err := os.Stat(filepath.Join(upDir, "neg.txt")); err != nil {
		t.Fatalf("expected neg.txt to be saved: %v", err)
	}
	if _, err := os.Stat(filepath.Join(upDir, "bad.txt")); err != nil {
		t.Fatalf("expected bad.txt to be saved: %v", err)
	}
}

func TestUploadPreservesTrailingMtimesAndSkipsExisting(t *testing.T) {
	ts, upDir := newPhase3TestServer(t)

	// Pre-create an existing file with a distinct mtime to verify skip policy does not alter it.
	existingPath := filepath.Join(upDir, "existing.txt")
	if err := os.WriteFile(existingPath, []byte("original"), 0o644); err != nil {
		t.Fatal(err)
	}
	originalMtime := time.Date(2019, 3, 14, 9, 26, 53, 0, time.UTC)
	if err := os.Chtimes(existingPath, originalMtime, originalMtime); err != nil {
		t.Fatal(err)
	}

	attemptedSkipMtime := time.Date(2024, 1, 1, 0, 0, 0, 0, time.UTC)
	expectedTrailing := time.Date(2021, 7, 4, 12, 34, 56, 0, time.UTC)
	mtimesJSON, err := json.Marshal([]int64{attemptedSkipMtime.UnixMilli(), expectedTrailing.UnixMilli()})
	if err != nil {
		t.Fatal(err)
	}

	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	_ = mw.WriteField("collisionPolicy", "skip")
	_ = mw.WriteField("paths", `["existing.txt","docs/trailing.txt"]`)
	fw1, err := mw.CreateFormFile("files", "existing.txt")
	if err != nil {
		t.Fatal(err)
	}
	_, _ = fw1.Write([]byte("new-content-should-skip"))
	fw2, err := mw.CreateFormFile("files", "trailing.txt")
	if err != nil {
		t.Fatal(err)
	}
	_, _ = fw2.Write([]byte("trailing-data"))
	// Append mtimes AFTER all file parts.
	if err := mw.WriteField("mtimes", string(mtimesJSON)); err != nil {
		t.Fatal(err)
	}
	if err := mw.Close(); err != nil {
		t.Fatal(err)
	}

	req, err := http.NewRequest(http.MethodPost, ts.URL+"/api/upload", &body)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", mw.FormDataContentType())
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 from /api/upload with trailing mtimes, got %d", resp.StatusCode)
	}

	infoExisting, err := os.Stat(existingPath)
	if err != nil {
		t.Fatal(err)
	}
	if diff := infoExisting.ModTime().Sub(originalMtime).Abs(); diff > time.Second {
		t.Fatalf("skipped file mtime must not be altered: got %v, expected %v", infoExisting.ModTime(), originalMtime)
	}

	infoTrailing, err := os.Stat(filepath.Join(upDir, "docs", "trailing.txt"))
	if err != nil {
		t.Fatal(err)
	}
	if diff := infoTrailing.ModTime().Sub(expectedTrailing).Abs(); diff > time.Second {
		t.Fatalf("trailing mtimes mismatch: got %v, expected %v", infoTrailing.ModTime(), expectedTrailing)
	}

	// Also verify scalar trailing mtimeMs field after a file part.
	expectedScalar := time.Date(2020, 2, 20, 20, 20, 20, 0, time.UTC)
	var body2 bytes.Buffer
	mw2 := multipart.NewWriter(&body2)
	fw3, err := mw2.CreateFormFile("files", "scalar-trailing.txt")
	if err != nil {
		t.Fatal(err)
	}
	_, _ = fw3.Write([]byte("scalar-data"))
	_ = mw2.WriteField("mtimeMs", fmt.Sprintf("%d", expectedScalar.UnixMilli()))
	_ = mw2.Close()

	req2, err := http.NewRequest(http.MethodPost, ts.URL+"/api/upload", &body2)
	if err != nil {
		t.Fatal(err)
	}
	req2.Header.Set("Content-Type", mw2.FormDataContentType())
	resp2, err := http.DefaultClient.Do(req2)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp2.Body.Close()
	if resp2.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 from /api/upload with trailing mtimeMs, got %d", resp2.StatusCode)
	}
	infoScalar, err := os.Stat(filepath.Join(upDir, "scalar-trailing.txt"))
	if err != nil {
		t.Fatal(err)
	}
	if diff := infoScalar.ModTime().Sub(expectedScalar).Abs(); diff > time.Second {
		t.Fatalf("scalar trailing mtimeMs mismatch: got %v, expected %v", infoScalar.ModTime(), expectedScalar)
	}
}

func TestUploadParallelPreservesTrailingMtime(t *testing.T) {
	ts, upDir := newPhase3TestServer(t)

	// Case 1: 2-chunk upload with trailing mtimeMs on chunk 0 (non-final chunk).
	expectedMulti := time.Date(2020, 11, 12, 13, 14, 15, 0, time.UTC)
	postChunk := func(fileID, relPath string, chunkIdx, totalChunks int, data, policy string, trailingMtime *time.Time) {
		t.Helper()
		var body bytes.Buffer
		mw := multipart.NewWriter(&body)
		_ = mw.WriteField("fileId", fileID)
		_ = mw.WriteField("chunkIndex", fmt.Sprintf("%d", chunkIdx))
		_ = mw.WriteField("totalChunks", fmt.Sprintf("%d", totalChunks))
		_ = mw.WriteField("filename", filepath.Base(relPath))
		_ = mw.WriteField("relativePath", relPath)
		if policy != "" {
			_ = mw.WriteField("collisionPolicy", policy)
		}
		fw, err := mw.CreateFormFile("chunk", filepath.Base(relPath))
		if err != nil {
			t.Fatal(err)
		}
		_, _ = fw.Write([]byte(data))
		if trailingMtime != nil {
			_ = mw.WriteField("mtimeMs", fmt.Sprintf("%d", trailingMtime.UnixMilli()))
		}
		if err := mw.Close(); err != nil {
			t.Fatal(err)
		}

		req, err := http.NewRequest(http.MethodPost, ts.URL+"/api/upload-parallel", &body)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Content-Type", mw.FormDataContentType())
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("parallel chunk %d failed with status %d", chunkIdx, resp.StatusCode)
		}
	}

	postChunk("trailing_multi_01", "nested/multi.bin", 0, 2, "part-a-", "", &expectedMulti)
	postChunk("trailing_multi_01", "nested/multi.bin", 1, 2, "part-b", "", nil)

	infoMulti, err := os.Stat(filepath.Join(upDir, "nested", "multi.bin"))
	if err != nil {
		t.Fatal(err)
	}
	if diff := infoMulti.ModTime().Sub(expectedMulti).Abs(); diff > time.Second {
		t.Fatalf("parallel multi-chunk trailing mtimeMs mismatch: got %v, expected %v", infoMulti.ModTime(), expectedMulti)
	}

	// Case 2: Single-chunk (final) upload with trailing mtimeMs.
	expectedSingle := time.Date(2021, 9, 10, 11, 12, 13, 0, time.UTC)
	postChunk("trailing_single_01", "single.bin", 0, 1, "only-chunk", "", &expectedSingle)

	infoSingle, err := os.Stat(filepath.Join(upDir, "single.bin"))
	if err != nil {
		t.Fatal(err)
	}
	if diff := infoSingle.ModTime().Sub(expectedSingle).Abs(); diff > time.Second {
		t.Fatalf("parallel single-chunk trailing mtimeMs mismatch: got %v, expected %v", infoSingle.ModTime(), expectedSingle)
	}

	// Case 3: Collision policy "skip" must not alter existing file's mtime even with trailing mtimeMs.
	skipPath := filepath.Join(upDir, "keep-me.bin")
	if err := os.WriteFile(skipPath, []byte("keep"), 0o644); err != nil {
		t.Fatal(err)
	}
	keepMtime := time.Date(2018, 6, 1, 8, 0, 0, 0, time.UTC)
	if err := os.Chtimes(skipPath, keepMtime, keepMtime); err != nil {
		t.Fatal(err)
	}
	overrideAttempt := time.Date(2024, 5, 5, 5, 5, 5, 0, time.UTC)
	postChunk("trailing_skip_01", "keep-me.bin", 0, 1, "should-skip", "skip", &overrideAttempt)

	infoSkip, err := os.Stat(skipPath)
	if err != nil {
		t.Fatal(err)
	}
	if diff := infoSkip.ModTime().Sub(keepMtime).Abs(); diff > time.Second {
		t.Fatalf("skipped parallel upload must not alter existing mtime: got %v, expected %v", infoSkip.ModTime(), keepMtime)
	}
}

func TestUploadParallelBoundsOversizedAndExcessiveTrailingParts(t *testing.T) {
	ts, upDir := newPhase3TestServer(t)

	// 1. Oversized trailing part (> 4096 bytes) before mtimeMs: stops safely without crashing or applying smuggled fields.
	var bodyOversized bytes.Buffer
	mw1 := multipart.NewWriter(&bodyOversized)
	_ = mw1.WriteField("fileId", "bounded_oversized_01")
	_ = mw1.WriteField("chunkIndex", "0")
	_ = mw1.WriteField("totalChunks", "1")
	_ = mw1.WriteField("filename", "bounded1.bin")
	fw1, _ := mw1.CreateFormFile("chunk", "bounded1.bin")
	_, _ = fw1.Write([]byte("chunk-payload-1"))
	_ = mw1.WriteField("junk", string(bytes.Repeat([]byte("A"), 8192)))
	_ = mw1.WriteField("mtimeMs", fmt.Sprintf("%d", time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC).UnixMilli()))
	_ = mw1.Close()

	req1, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/upload-parallel", &bodyOversized)
	req1.Header.Set("Content-Type", mw1.FormDataContentType())
	resp1, err := http.DefaultClient.Do(req1)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp1.Body.Close()
	if resp1.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 with oversized trailing part, got %d", resp1.StatusCode)
	}
	if _, err := os.Stat(filepath.Join(upDir, "bounded1.bin")); err != nil {
		t.Fatalf("expected bounded1.bin to be saved: %v", err)
	}

	// 2. Excessive trailing part count (> maxParallelTrailingParts) + unexpected trailing file part.
	var bodyMany bytes.Buffer
	mw2 := multipart.NewWriter(&bodyMany)
	_ = mw2.WriteField("fileId", "bounded_many_01")
	_ = mw2.WriteField("chunkIndex", "0")
	_ = mw2.WriteField("totalChunks", "1")
	_ = mw2.WriteField("filename", "bounded2.bin")
	fw2, _ := mw2.CreateFormFile("chunk", "bounded2.bin")
	_, _ = fw2.Write([]byte("chunk-payload-2"))
	for i := 0; i < 30; i++ {
		_ = mw2.WriteField(fmt.Sprintf("extra_%d", i), "val")
	}
	extraFile, _ := mw2.CreateFormFile("extraFile", "ignored.bin")
	_, _ = extraFile.Write([]byte("ignored-payload"))
	_ = mw2.Close()

	req2, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/upload-parallel", &bodyMany)
	req2.Header.Set("Content-Type", mw2.FormDataContentType())
	resp2, err := http.DefaultClient.Do(req2)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp2.Body.Close()
	if resp2.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 with excessive trailing parts, got %d", resp2.StatusCode)
	}
	if _, err := os.Stat(filepath.Join(upDir, "bounded2.bin")); err != nil {
		t.Fatalf("expected bounded2.bin to be saved: %v", err)
	}
}

func TestShareDropUploadPreservesLeadingAndTrailingMtimes(t *testing.T) {
	srv, upDir, _, sec := newPhase4TestServer(t)
	hostTok := sec.HostSecret()

	createReceiveLink := func(name string) (string, string) {
		t.Helper()
		cr := doHostJSON(t, http.MethodPost, srv.URL+"/api/share-links", hostTok, fmt.Sprintf(`{"mode":"receive","name":%q,"autoAccept":true}`, name))
		var created map[string]any
		_ = json.NewDecoder(cr.Body).Decode(&created)
		cr.Body.Close()
		if cr.StatusCode != http.StatusCreated {
			t.Fatalf("expected 201 creating receive link, got %d: %v", cr.StatusCode, created)
		}
		tok, _ := created["token"].(string)
		dropFolder, _ := created["dropFolder"].(string)
		return tok, dropFolder
	}

	// 1. Leading mtimes
	tok1, drop1 := createReceiveLink("guest-leading")
	expected1 := time.Date(2022, 6, 15, 10, 20, 30, 0, time.UTC)
	expected2 := time.Date(2021, 12, 25, 8, 0, 0, 0, time.UTC)
	mtimes1, _ := json.Marshal([]any{expected1.UnixMilli(), expected2.UnixMilli(), -500})

	var body1 bytes.Buffer
	mw1 := multipart.NewWriter(&body1)
	_ = mw1.WriteField("paths", `["album/a.jpg","album/b.jpg","album/c.txt"]`)
	_ = mw1.WriteField("mtimes", string(mtimes1))
	f1, _ := mw1.CreateFormFile("files", "a.jpg")
	_, _ = f1.Write([]byte("img-a"))
	f2, _ := mw1.CreateFormFile("files", "b.jpg")
	_, _ = f2.Write([]byte("img-b"))
	f3, _ := mw1.CreateFormFile("files", "c.txt")
	_, _ = f3.Write([]byte("txt-c"))
	_ = mw1.Close()

	req1, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/share/"+tok1+"/upload", &body1)
	req1.Header.Set("Content-Type", mw1.FormDataContentType())
	res1, err := http.DefaultClient.Do(req1)
	if err != nil {
		t.Fatal(err)
	}
	res1.Body.Close()
	if res1.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 for guest drop with leading mtimes, got %d", res1.StatusCode)
	}

	info1, err := os.Stat(filepath.Join(upDir, drop1, "album", "a.jpg"))
	if err != nil {
		t.Fatal(err)
	}
	if diff := info1.ModTime().Sub(expected1).Abs(); diff > time.Second {
		t.Fatalf("share drop a.jpg mtime mismatch: got %v, expected %v", info1.ModTime(), expected1)
	}
	info2, err := os.Stat(filepath.Join(upDir, drop1, "album", "b.jpg"))
	if err != nil {
		t.Fatal(err)
	}
	if diff := info2.ModTime().Sub(expected2).Abs(); diff > time.Second {
		t.Fatalf("share drop b.jpg mtime mismatch: got %v, expected %v", info2.ModTime(), expected2)
	}
	if _, err := os.Stat(filepath.Join(upDir, drop1, "album", "c.txt")); err != nil {
		t.Fatalf("expected c.txt with invalid mtime to still be saved: %v", err)
	}

	// 2. Trailing mtimes
	tok2, drop2 := createReceiveLink("guest-trailing")
	expectedTrailing := time.Date(2020, 4, 5, 6, 7, 8, 0, time.UTC)
	mtimes2, _ := json.Marshal([]int64{expectedTrailing.UnixMilli()})

	var body2 bytes.Buffer
	mw2 := multipart.NewWriter(&body2)
	_ = mw2.WriteField("paths", `["sunset.jpg"]`)
	ft, _ := mw2.CreateFormFile("files", "sunset.jpg")
	_, _ = ft.Write([]byte("sunset-data"))
	_ = mw2.WriteField("mtimes", string(mtimes2))
	_ = mw2.Close()

	req2, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/share/"+tok2+"/upload", &body2)
	req2.Header.Set("Content-Type", mw2.FormDataContentType())
	res2, err := http.DefaultClient.Do(req2)
	if err != nil {
		t.Fatal(err)
	}
	res2.Body.Close()
	if res2.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 for guest drop with trailing mtimes, got %d", res2.StatusCode)
	}
	infoTrailing, err := os.Stat(filepath.Join(upDir, drop2, "sunset.jpg"))
	if err != nil {
		t.Fatal(err)
	}
	if diff := infoTrailing.ModTime().Sub(expectedTrailing).Abs(); diff > time.Second {
		t.Fatalf("share drop trailing mtime mismatch: got %v, expected %v", infoTrailing.ModTime(), expectedTrailing)
	}
}

func TestUploadTrailingMtimesPreservesMtime(t *testing.T) {
	ts, upDir := newPhase3TestServer(t)

	expectedA := time.Date(2022, 5, 18, 11, 22, 33, 0, time.UTC)
	expectedB := time.Date(2021, 1, 9, 4, 5, 6, 0, time.UTC)
	mtimesJSON, err := json.Marshal([]int64{expectedA.UnixMilli(), expectedB.UnixMilli()})
	if err != nil {
		t.Fatal(err)
	}

	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	if err := mw.WriteField("paths", `["trailing-a.jpg","docs/trailing-b.txt"]`); err != nil {
		t.Fatal(err)
	}
	fw1, err := mw.CreateFormFile("files", "trailing-a.jpg")
	if err != nil {
		t.Fatal(err)
	}
	_, _ = fw1.Write([]byte("photo-data"))
	fw2, err := mw.CreateFormFile("files", "trailing-b.txt")
	if err != nil {
		t.Fatal(err)
	}
	_, _ = fw2.Write([]byte("report-data"))
	// Append mtimes AFTER file parts.
	if err := mw.WriteField("mtimes", string(mtimesJSON)); err != nil {
		t.Fatal(err)
	}
	if err := mw.Close(); err != nil {
		t.Fatal(err)
	}

	req, err := http.NewRequest(http.MethodPost, ts.URL+"/api/upload", &body)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", mw.FormDataContentType())
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 from /api/upload, got %d", resp.StatusCode)
	}

	infoA, err := os.Stat(filepath.Join(upDir, "trailing-a.jpg"))
	if err != nil {
		t.Fatal(err)
	}
	if diff := infoA.ModTime().Sub(expectedA).Abs(); diff > time.Second {
		t.Fatalf("trailing-a.jpg mtime mismatch: got %v, expected %v", infoA.ModTime(), expectedA)
	}

	infoB, err := os.Stat(filepath.Join(upDir, "docs", "trailing-b.txt"))
	if err != nil {
		t.Fatal(err)
	}
	if diff := infoB.ModTime().Sub(expectedB).Abs(); diff > time.Second {
		t.Fatalf("docs/trailing-b.txt mtime mismatch: got %v, expected %v", infoB.ModTime(), expectedB)
	}

	dlResp, err := http.Get(ts.URL + "/api/files/trailing-a.jpg")
	if err != nil {
		t.Fatal(err)
	}
	_ = dlResp.Body.Close()
	if dlResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 from /api/files/trailing-a.jpg, got %d", dlResp.StatusCode)
	}
	lm := dlResp.Header.Get("Last-Modified")
	parsedLM, err := http.ParseTime(lm)
	if err != nil {
		t.Fatalf("invalid Last-Modified header %q: %v", lm, err)
	}
	if diff := parsedLM.Sub(expectedA).Abs(); diff > time.Second {
		t.Fatalf("Last-Modified mismatch: got %v, expected %v", parsedLM, expectedA)
	}
}

func TestUploadTrailingMtimeMsPreservesMtime(t *testing.T) {
	ts, upDir := newPhase3TestServer(t)

	expected := time.Date(2019, 11, 3, 8, 15, 20, 0, time.UTC)

	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	fw, err := mw.CreateFormFile("files", "single-trailing.txt")
	if err != nil {
		t.Fatal(err)
	}
	_, _ = fw.Write([]byte("single-file-data"))
	// Append scalar mtimeMs AFTER file part.
	if err := mw.WriteField("mtimeMs", fmt.Sprintf("%d", expected.UnixMilli())); err != nil {
		t.Fatal(err)
	}
	if err := mw.Close(); err != nil {
		t.Fatal(err)
	}

	req, err := http.NewRequest(http.MethodPost, ts.URL+"/api/upload", &body)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", mw.FormDataContentType())
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 from /api/upload, got %d", resp.StatusCode)
	}

	info, err := os.Stat(filepath.Join(upDir, "single-trailing.txt"))
	if err != nil {
		t.Fatal(err)
	}
	if diff := info.ModTime().Sub(expected).Abs(); diff > time.Second {
		t.Fatalf("single-trailing.txt mtime mismatch: got %v, expected %v", info.ModTime(), expected)
	}
}

func TestUploadSkippedFilePreservesExistingMtime(t *testing.T) {
	ts, upDir := newPhase3TestServer(t)

	originalMtime := time.Date(2018, 3, 14, 9, 26, 53, 0, time.UTC)
	existingPath := filepath.Join(upDir, "existing.txt")
	if err := os.WriteFile(existingPath, []byte("original-content"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(existingPath, originalMtime, originalMtime); err != nil {
		t.Fatal(err)
	}

	newAttemptMtime := time.Date(2023, 7, 1, 12, 0, 0, 0, time.UTC)
	freshMtime := time.Date(2020, 2, 2, 2, 2, 2, 0, time.UTC)
	mtimesJSON, err := json.Marshal([]int64{newAttemptMtime.UnixMilli(), freshMtime.UnixMilli()})
	if err != nil {
		t.Fatal(err)
	}

	// Test trailing mtimes with collisionPolicy=skip:
	// index 0 ("existing.txt") is skipped and must keep originalMtime;
	// index 1 ("fresh.txt") is saved and must receive freshMtime.
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	if err := mw.WriteField("collisionPolicy", "skip"); err != nil {
		t.Fatal(err)
	}
	if err := mw.WriteField("paths", `["existing.txt","fresh.txt"]`); err != nil {
		t.Fatal(err)
	}
	fw1, err := mw.CreateFormFile("files", "existing.txt")
	if err != nil {
		t.Fatal(err)
	}
	_, _ = fw1.Write([]byte("replacement-content"))
	fw2, err := mw.CreateFormFile("files", "fresh.txt")
	if err != nil {
		t.Fatal(err)
	}
	_, _ = fw2.Write([]byte("fresh-content"))
	if err := mw.WriteField("mtimes", string(mtimesJSON)); err != nil {
		t.Fatal(err)
	}
	if err := mw.Close(); err != nil {
		t.Fatal(err)
	}

	req, err := http.NewRequest(http.MethodPost, ts.URL+"/api/upload", &body)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", mw.FormDataContentType())
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 from /api/upload, got %d", resp.StatusCode)
	}

	existingInfo, err := os.Stat(existingPath)
	if err != nil {
		t.Fatal(err)
	}
	if diff := existingInfo.ModTime().Sub(originalMtime).Abs(); diff > time.Second {
		t.Fatalf("skipped existing.txt mtime was overwritten: got %v, expected %v", existingInfo.ModTime(), originalMtime)
	}

	freshInfo, err := os.Stat(filepath.Join(upDir, "fresh.txt"))
	if err != nil {
		t.Fatal(err)
	}
	if diff := freshInfo.ModTime().Sub(freshMtime).Abs(); diff > time.Second {
		t.Fatalf("fresh.txt mtime mismatch: got %v, expected %v", freshInfo.ModTime(), freshMtime)
	}
}
