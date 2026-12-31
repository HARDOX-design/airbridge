package httpapi

import (
	"bytes"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestZipEndpointsSupportByteRangesAndIfRange(t *testing.T) {
	srv, upDir := newPhase3TestServer(t)
	defer srv.Close()

	if err := os.MkdirAll(filepath.Join(upDir, "photos"), 0o755); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}
	if err := os.WriteFile(filepath.Join(upDir, "photos", "one.bin"), bytes.Repeat([]byte("A"), 2048), 0o644); err != nil {
		t.Fatalf("WriteFile one: %v", err)
	}
	if err := os.WriteFile(filepath.Join(upDir, "photos", "two.bin"), bytes.Repeat([]byte("B"), 1024), 0o644); err != nil {
		t.Fatalf("WriteFile two: %v", err)
	}

	cases := []struct {
		name   string
		method string
		path   string
		body   string
	}{
		{name: "root", method: http.MethodGet, path: "/api/download-zip"},
		{name: "folder", method: http.MethodGet, path: "/api/download-folder/photos"},
		{name: "batch", method: http.MethodPost, path: "/api/download-batch-zip", body: `{"paths":["photos/one.bin","photos/two.bin"]}`},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			makeReq := func(method string) *http.Request {
				var rdr io.Reader
				if tc.body != "" {
					rdr = strings.NewReader(tc.body)
				}
				req, err := http.NewRequest(method, srv.URL+tc.path, rdr)
				if err != nil {
					t.Fatalf("NewRequest: %v", err)
				}
				if tc.body != "" {
					req.Header.Set("Content-Type", "application/json")
				}
				return req
			}

			fullRes, err := http.DefaultClient.Do(makeReq(tc.method))
			if err != nil {
				t.Fatalf("full request: %v", err)
			}
			fullBytes, _ := io.ReadAll(fullRes.Body)
			_ = fullRes.Body.Close()
			if fullRes.StatusCode != http.StatusOK {
				t.Fatalf("expected 200, got %d", fullRes.StatusCode)
			}
			if got := fullRes.Header.Get("Accept-Ranges"); got != "bytes" {
				t.Fatalf("expected Accept-Ranges: bytes, got %q", got)
			}
			etag := fullRes.Header.Get("ETag")
			if !strings.HasPrefix(etag, `"abzip-`) || !strings.HasSuffix(etag, `"`) {
				t.Fatalf("expected strong abzip ETag, got %q", etag)
			}

			// Resume mid-archive with matching If-Range returns exact 206 slice.
			start := int64(len(fullBytes) / 3)
			end := start + 499
			rangeReq := makeReq(tc.method)
			rangeReq.Header.Set("Range", fmt.Sprintf("bytes=%d-%d", start, end))
			rangeReq.Header.Set("If-Range", etag)
			rangeRes, err := http.DefaultClient.Do(rangeReq)
			if err != nil {
				t.Fatalf("range request: %v", err)
			}
			sliceBytes, _ := io.ReadAll(rangeRes.Body)
			_ = rangeRes.Body.Close()
			if rangeRes.StatusCode != http.StatusPartialContent {
				t.Fatalf("expected 206, got %d", rangeRes.StatusCode)
			}
			wantCR := fmt.Sprintf("bytes %d-%d/%d", start, end, len(fullBytes))
			if gotCR := rangeRes.Header.Get("Content-Range"); gotCR != wantCR {
				t.Fatalf("Content-Range mismatch: got %q want %q", gotCR, wantCR)
			}
			if !bytes.Equal(sliceBytes, fullBytes[start:end+1]) {
				t.Fatalf("206 slice bytes mismatch")
			}

			// Suffix range works too.
			sufReq := makeReq(tc.method)
			sufReq.Header.Set("Range", "bytes=-64")
			sufRes, err := http.DefaultClient.Do(sufReq)
			if err != nil {
				t.Fatalf("suffix request: %v", err)
			}
			sufBytes, _ := io.ReadAll(sufRes.Body)
			_ = sufRes.Body.Close()
			if sufRes.StatusCode != http.StatusPartialContent || !bytes.Equal(sufBytes, fullBytes[len(fullBytes)-64:]) {
				t.Fatalf("suffix range failed: status=%d len=%d", sufRes.StatusCode, len(sufBytes))
			}

			// Mismatched If-Range falls back to 200 full archive instead of splicing stale bytes.
			staleReq := makeReq(tc.method)
			staleReq.Header.Set("Range", fmt.Sprintf("bytes=%d-%d", start, end))
			staleReq.Header.Set("If-Range", `"abzip-stale"`)
			staleRes, err := http.DefaultClient.Do(staleReq)
			if err != nil {
				t.Fatalf("stale If-Range request: %v", err)
			}
			staleBytes, _ := io.ReadAll(staleRes.Body)
			_ = staleRes.Body.Close()
			if staleRes.StatusCode != http.StatusOK || !bytes.Equal(staleBytes, fullBytes) {
				t.Fatalf("stale If-Range should return full 200, got status=%d len=%d", staleRes.StatusCode, len(staleBytes))
			}

			// Invalid / unsatisfiable range returns 416.
			badReq := makeReq(tc.method)
			badReq.Header.Set("Range", fmt.Sprintf("bytes=%d-", len(fullBytes)+10))
			badRes, err := http.DefaultClient.Do(badReq)
			if err != nil {
				t.Fatalf("bad range request: %v", err)
			}
			_ = badRes.Body.Close()
			if badRes.StatusCode != http.StatusRequestedRangeNotSatisfiable {
				t.Fatalf("expected 416, got %d", badRes.StatusCode)
			}
			if gotCR := badRes.Header.Get("Content-Range"); gotCR != fmt.Sprintf("bytes */%d", len(fullBytes)) {
				t.Fatalf("expected 416 Content-Range bytes */%d, got %q", len(fullBytes), gotCR)
			}

			// HEAD returns metadata without body for GET routes.
			if tc.method == http.MethodGet {
				headReq := makeReq(http.MethodHead)
				headRes, err := http.DefaultClient.Do(headReq)
				if err != nil {
					t.Fatalf("HEAD request: %v", err)
				}
				headBytes, _ := io.ReadAll(headRes.Body)
				_ = headRes.Body.Close()
				if headRes.StatusCode != http.StatusOK || len(headBytes) != 0 {
					t.Fatalf("expected empty 200 HEAD, got status=%d len=%d", headRes.StatusCode, len(headBytes))
				}
				if headRes.Header.Get("Accept-Ranges") != "bytes" || headRes.Header.Get("Content-Length") != fmt.Sprintf("%d", len(fullBytes)) {
					t.Fatalf("unexpected HEAD headers: %v", headRes.Header)
				}
			}
		})
	}
}
