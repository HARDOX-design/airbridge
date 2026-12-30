package httpapi

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ursishant/airbridge/server-go/internal/config"
	"github.com/ursishant/airbridge/server-go/internal/netinfo"
	"github.com/ursishant/airbridge/server-go/internal/ratelimit"
	"github.com/ursishant/airbridge/server-go/internal/vault"
)

func newVaultHeaderTestServer(t *testing.T, rateBytesPerSec int64, useTLS bool) (*httptest.Server, *http.Client, string) {
	t.Helper()
	base := t.TempDir()
	uploads := filepath.Join(base, "uploads")
	public := filepath.Join(base, "public")
	if err := os.MkdirAll(public, 0o755); err != nil {
		t.Fatal(err)
	}
	store, err := vault.Open(uploads)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })

	cfg := config.Config{
		Host:       "127.0.0.1",
		Port:       5050,
		UploadsDir: uploads,
		PublicDir:  public,
		Version:    "1.2.0",
	}
	info := netinfo.Info{
		PrimaryIP:     "127.0.0.1",
		AllIPs:        []string{"127.0.0.1"},
		Hostname:      "test-host",
		LocalHostname: "test-host.local",
		OSDisplay:     "Linux",
	}
	var opts []Options
	if rateBytesPerSec > 0 {
		opts = append(opts, Options{RateLimiter: ratelimit.New(rateBytesPerSec)})
	}
	handler := New(cfg, store, info, opts...).Handler()
	if useTLS {
		srv := httptest.NewTLSServer(handler)
		t.Cleanup(srv.Close)
		return srv, srv.Client(), uploads
	}
	srv := httptest.NewServer(handler)
	t.Cleanup(srv.Close)
	return srv, srv.Client(), uploads
}

func TestVaultFileSecurityHeaders(t *testing.T) {
	// Minimal valid PNG header so sniffing or MIME resolution produces image/png.
	pngBytes := []byte{
		0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n',
		0x00, 0x00, 0x00, 0x0d, 'I', 'H', 'D', 'R',
	}
	files := map[string][]byte{
		"probe.html":  []byte("<!doctype html><html><body>probe</body></html>\n"),
		"probe.HTML":  []byte("<!doctype html><html><body>upper</body></html>\n"),
		"probe.htm":   []byte("<html><body>htm</body></html>\n"),
		"probe.xhtml": []byte("<html xmlns=\"http://www.w3.org/1999/xhtml\"><body>xhtml</body></html>\n"),
		"probe.svg":   []byte("<svg xmlns=\"http://www.w3.org/2000/svg\"><text>probe</text></svg>\n"),
		"probe.SVG":   []byte("<svg xmlns=\"http://www.w3.org/2000/svg\"><text>upper</text></svg>\n"),
		"probe.xml":   []byte("<?xml version=\"1.0\"?><root/>"),
		"probe.js":    []byte("console.log('probe');\n"),
		"probe.mjs":   []byte("export const x = 1;\n"),
		"doc.pdf":     []byte("%PDF-1.4\n%probe\n"),
		"doc.PDF":     []byte("%PDF-1.4\n%upper\n"),
		"photo.png":   pngBytes,
		"clip.mp4":    []byte{0x00, 0x00, 0x00, 0x18, 'f', 't', 'y', 'p', 'm', 'p', '4', '2'},
	}

	modes := []struct {
		name   string
		rate   int64
		useTLS bool
	}{
		{name: "standard", rate: 0, useTLS: false},
		{name: "rate_limited", rate: 10 * 1024 * 1024, useTLS: false},
		{name: "fast_tls", rate: 0, useTLS: true},
	}

	for _, mode := range modes {
		t.Run(mode.name, func(t *testing.T) {
			srv, client, uploads := newVaultHeaderTestServer(t, mode.rate, mode.useTLS)
			for name, data := range files {
				if err := os.WriteFile(filepath.Join(uploads, name), data, 0o600); err != nil {
					t.Fatalf("write %s: %v", name, err)
				}
			}

			// 1. Download routes (/api/files/ and /api/files-ranged/) must force attachment + octet-stream for every file type.
			for _, prefix := range []string{"/api/files/", "/api/files-ranged/"} {
				for _, name := range []string{"probe.html", "probe.HTML", "probe.svg", "probe.SVG", "doc.pdf", "photo.png", "clip.mp4"} {
					res, err := client.Get(srv.URL + prefix + name)
					if err != nil {
						t.Fatalf("%s%s: %v", prefix, name, err)
					}
					_, _ = io.ReadAll(res.Body)
					res.Body.Close()

					if res.StatusCode != http.StatusOK {
						t.Fatalf("%s%s: expected 200, got %d", prefix, name, res.StatusCode)
					}
					if got := res.Header.Get("X-Content-Type-Options"); got != "nosniff" {
						t.Errorf("%s%s: expected X-Content-Type-Options=nosniff, got %q", prefix, name, got)
					}
					if got := res.Header.Get("Content-Type"); got != "application/octet-stream" {
						t.Errorf("%s%s: expected Content-Type=application/octet-stream, got %q", prefix, name, got)
					}
					cd := res.Header.Get("Content-Disposition")
					if !strings.HasPrefix(cd, "attachment; ") || !strings.Contains(cd, "filename*=UTF-8''") {
						t.Errorf("%s%s: expected attachment Content-Disposition with RFC 5987 filename*, got %q", prefix, name, cd)
					}
				}
			}

			// 2. /api/files-raw/ must force sandbox CSP + attachment + octet-stream for all unsafe inline extensions (case-insensitive).
			for _, name := range []string{"probe.html", "probe.HTML", "probe.htm", "probe.xhtml", "probe.svg", "probe.SVG", "probe.xml", "probe.js", "probe.mjs"} {
				res, err := client.Get(srv.URL + "/api/files-raw/" + name)
				if err != nil {
					t.Fatalf("/api/files-raw/%s: %v", name, err)
				}
				_, _ = io.ReadAll(res.Body)
				res.Body.Close()

				if res.StatusCode != http.StatusOK {
					t.Fatalf("/api/files-raw/%s: expected 200, got %d", name, res.StatusCode)
				}
				if got := res.Header.Get("X-Content-Type-Options"); got != "nosniff" {
					t.Errorf("/api/files-raw/%s: expected nosniff, got %q", name, got)
				}
				if got := res.Header.Get("Content-Type"); got != "application/octet-stream" {
					t.Errorf("/api/files-raw/%s: expected application/octet-stream, got %q", name, got)
				}
				if got := res.Header.Get("Content-Security-Policy"); got != vaultSandboxCSP {
					t.Errorf("/api/files-raw/%s: expected sandbox CSP %q, got %q", name, vaultSandboxCSP, got)
				}
				cd := res.Header.Get("Content-Disposition")
				if !strings.HasPrefix(cd, "attachment; ") || !strings.Contains(cd, "filename*=UTF-8''") {
					t.Errorf("/api/files-raw/%s: expected attachment Content-Disposition, got %q", name, cd)
				}
			}

			// 3. /api/files-raw/ preserves inline PDF preview with non-sandbox PDF CSP (case-insensitive).
			for _, name := range []string{"doc.pdf", "doc.PDF"} {
				res, err := client.Get(srv.URL + "/api/files-raw/" + name)
				if err != nil {
					t.Fatalf("/api/files-raw/%s: %v", name, err)
				}
				_, _ = io.ReadAll(res.Body)
				res.Body.Close()

				if res.StatusCode != http.StatusOK {
					t.Fatalf("/api/files-raw/%s: expected 200, got %d", name, res.StatusCode)
				}
				if got := res.Header.Get("Content-Type"); got != "application/pdf" {
					t.Errorf("/api/files-raw/%s: expected application/pdf, got %q", name, got)
				}
				if got := res.Header.Get("Content-Security-Policy"); got != vaultPDFCSP {
					t.Errorf("/api/files-raw/%s: expected PDF CSP %q, got %q", name, vaultPDFCSP, got)
				}
				cd := res.Header.Get("Content-Disposition")
				if !strings.HasPrefix(cd, "inline; ") || !strings.Contains(cd, "filename*=UTF-8''") {
					t.Errorf("/api/files-raw/%s: expected inline Content-Disposition, got %q", name, cd)
				}
			}

			// 4. /api/files-raw/ preserves inline media preview with sandbox CSP and proper Content-Type.
			for name, wantCT := range map[string]string{
				"photo.png": "image/png",
				"clip.mp4":  "video/mp4",
			} {
				res, err := client.Get(srv.URL + "/api/files-raw/" + name)
				if err != nil {
					t.Fatalf("/api/files-raw/%s: %v", name, err)
				}
				_, _ = io.ReadAll(res.Body)
				res.Body.Close()

				if res.StatusCode != http.StatusOK {
					t.Fatalf("/api/files-raw/%s: expected 200, got %d", name, res.StatusCode)
				}
				if got := res.Header.Get("Content-Type"); !strings.HasPrefix(got, wantCT) {
					t.Errorf("/api/files-raw/%s: expected Content-Type prefix %q, got %q", name, wantCT, got)
				}
				if got := res.Header.Get("Content-Security-Policy"); got != vaultSandboxCSP {
					t.Errorf("/api/files-raw/%s: expected sandbox CSP %q, got %q", name, vaultSandboxCSP, got)
				}
				if got := res.Header.Get("Content-Disposition"); got != "" {
					t.Errorf("/api/files-raw/%s: expected empty Content-Disposition for inline media, got %q", name, got)
				}
			}

			// 5. ?download=1 on /api/files-raw/ forces attachment + octet-stream even for PDF and media.
			for _, name := range []string{"doc.pdf", "photo.png"} {
				res, err := client.Get(srv.URL + "/api/files-raw/" + name + "?download=1")
				if err != nil {
					t.Fatalf("/api/files-raw/%s?download=1: %v", name, err)
				}
				_, _ = io.ReadAll(res.Body)
				res.Body.Close()

				if got := res.Header.Get("Content-Type"); got != "application/octet-stream" {
					t.Errorf("/api/files-raw/%s?download=1: expected application/octet-stream, got %q", name, got)
				}
				if cd := res.Header.Get("Content-Disposition"); !strings.HasPrefix(cd, "attachment; ") {
					t.Errorf("/api/files-raw/%s?download=1: expected attachment Content-Disposition, got %q", name, cd)
				}
			}

			// 6. Range requests on /api/files-ranged/ still return 206 with forced octet-stream + attachment.
			req, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/files-ranged/probe.html", nil)
			req.Header.Set("Range", "bytes=0-14")
			rangeRes, err := client.Do(req)
			if err != nil {
				t.Fatalf("range request: %v", err)
			}
			body, _ := io.ReadAll(rangeRes.Body)
			rangeRes.Body.Close()
			if rangeRes.StatusCode != http.StatusPartialContent {
				t.Fatalf("expected 206, got %d", rangeRes.StatusCode)
			}
			if string(body) != "<!doctype html>" {
				t.Errorf("unexpected ranged body: %q", string(body))
			}
			if got := rangeRes.Header.Get("Content-Type"); got != "application/octet-stream" {
				t.Errorf("ranged response: expected application/octet-stream, got %q", got)
			}
			if cd := rangeRes.Header.Get("Content-Disposition"); !strings.HasPrefix(cd, "attachment; ") {
				t.Errorf("ranged response: expected attachment Content-Disposition, got %q", cd)
			}
		})
	}
}

func TestFormatContentDispositionSanitization(t *testing.T) {
	tests := []struct {
		name        string
		disposition string
		filename    string
		want        string
	}{
		{
			name:        "simple ascii",
			disposition: "attachment",
			filename:    "probe.html",
			want:        `attachment; filename="probe.html"; filename*=UTF-8''probe.html`,
		},
		{
			name:        "quotes and newlines",
			disposition: "attachment",
			filename:    "evil\"name\r\nX-Injected: 1.html",
			want:        `attachment; filename="evil_nameX-Injected: 1.html"; filename*=UTF-8''evil%22nameX-Injected%3A%201.html`,
		},
		{
			name:        "non-ascii utf8",
			disposition: "inline",
			filename:    "résumé final.pdf",
			want:        `inline; filename="r__sum__ final.pdf"; filename*=UTF-8''r%C3%A9sum%C3%A9%20final.pdf`,
		},
		{
			name:        "semicolon and backslash",
			disposition: "attachment",
			filename:    `a;b\c.svg`,
			want:        `attachment; filename="a;b_c.svg"; filename*=UTF-8''a%3Bb%5Cc.svg`,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := formatContentDisposition(tc.disposition, tc.filename)
			if strings.ContainsAny(got, "\r\n") {
				t.Fatalf("header value must not contain CR/LF: %q", got)
			}
			if got != tc.want {
				t.Fatalf("got %q, want %q", got, tc.want)
			}
		})
	}
}

func TestOpenVaultFileErrorsAndLeaseRelease(t *testing.T) {
	base := t.TempDir()
	uploads := filepath.Join(base, "uploads")
	public := filepath.Join(base, "public")
	if err := os.MkdirAll(filepath.Join(uploads, "subdir"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(public, 0o755); err != nil {
		t.Fatal(err)
	}
	store, err := vault.Open(uploads)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })

	cfg := config.Config{
		Host:       "127.0.0.1",
		Port:       5050,
		UploadsDir: uploads,
		PublicDir:  public,
		Version:    "1.2.0",
	}
	info := netinfo.Info{
		PrimaryIP:     "127.0.0.1",
		AllIPs:        []string{"127.0.0.1"},
		Hostname:      "test-host",
		LocalHostname: "test-host.local",
		OSDisplay:     "Linux",
	}
	api := New(cfg, store, info)
	handler := api.Handler()

	baselineRefs := api.storeSlot.refs.Load()

	tests := []struct {
		name       string
		target     string
		wantStatus int
		wantErr    string
	}{
		{
			name:       "files directory returns dir error",
			target:     "/api/files/subdir",
			wantStatus: http.StatusBadRequest,
			wantErr:    "Cannot serve directory as file",
		},
		{
			name:       "files-ranged directory returns dir error",
			target:     "/api/files-ranged/subdir",
			wantStatus: http.StatusBadRequest,
			wantErr:    "Cannot serve directory as file",
		},
		{
			name:       "files-raw directory returns dir error",
			target:     "/api/files-raw/subdir",
			wantStatus: http.StatusBadRequest,
			wantErr:    "Cannot serve directory as file",
		},
		{
			name:       "thumbnails directory returns Not a file",
			target:     "/api/thumbnails/subdir",
			wantStatus: http.StatusBadRequest,
			wantErr:    "Not a file",
		},
		{
			name:       "files missing returns 404",
			target:     "/api/files/does-not-exist.txt",
			wantStatus: http.StatusNotFound,
			wantErr:    "File not found",
		},
		{
			name:       "thumbnails missing returns 404",
			target:     "/api/thumbnails/does-not-exist.png",
			wantStatus: http.StatusNotFound,
			wantErr:    "File not found",
		},
		{
			name:       "files traversal returns 403",
			target:     "/api/files/..%2Fsecret.txt",
			wantStatus: http.StatusForbidden,
			wantErr:    "Forbidden",
		},
		{
			name:       "thumbnails traversal returns 403",
			target:     "/api/thumbnails/..%2Fsecret.png",
			wantStatus: http.StatusForbidden,
			wantErr:    "Forbidden",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, tc.target, nil)
			req.Host = "127.0.0.1:5050"
			req.RemoteAddr = "127.0.0.1:43210"
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)

			if rec.Code != tc.wantStatus {
				t.Fatalf("%s: expected status %d, got %d (body=%s)", tc.target, tc.wantStatus, rec.Code, rec.Body.String())
			}
			var payload map[string]string
			if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
				t.Fatalf("%s: invalid JSON body %q: %v", tc.target, rec.Body.String(), err)
			}
			if payload["error"] != tc.wantErr {
				t.Fatalf("%s: expected error %q, got %q", tc.target, tc.wantErr, payload["error"])
			}
			if gotRefs := api.storeSlot.refs.Load(); gotRefs != baselineRefs {
				t.Fatalf("%s: store lease leaked: refs=%d, want %d", tc.target, gotRefs, baselineRefs)
			}
		})
	}
}
