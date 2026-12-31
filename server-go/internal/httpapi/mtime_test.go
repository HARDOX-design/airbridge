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
