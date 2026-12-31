package httpapi

import (
	"bytes"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ursishant/airbridge/server-go/internal/config"
	"github.com/ursishant/airbridge/server-go/internal/netinfo"
	"github.com/ursishant/airbridge/server-go/internal/osmedia"
	"github.com/ursishant/airbridge/server-go/internal/vault"
)

func TestMediaArtworkEndpointSecurityAndServing(t *testing.T) {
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

	s := New(config.Config{
		Host:       "127.0.0.1",
		Port:       5050,
		UploadsDir: uploads,
		PublicDir:  public,
		Version:    "1.2.0",
	}, store, netinfo.Info{
		PrimaryIP: "192.168.1.10",
		AllIPs:    []string{"192.168.1.10"},
		Hostname:  "test-host",
	})

	ctrl := osmedia.New(osmedia.Config{GOOS: "linux"})
	s.hub.SetMediaHooks(ctrl, nil, nil)

	pngBytes := []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 'I', 'H', 'D', 'R'}
	hash := ctrl.StoreArtwork(pngBytes)
	if !osmedia.IsValidArtworkHash(hash) {
		t.Fatalf("expected valid artwork hash, got %q", hash)
	}

	ts := httptest.NewServer(s.Handler())
	t.Cleanup(ts.Close)

	// 1. Disabled by default -> 403 Forbidden
	res, err := http.Get(ts.URL + "/api/media/artwork?hash=" + hash)
	if err != nil {
		t.Fatal(err)
	}
	_ = res.Body.Close()
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 when allowRemoteMediaControl is false, got %d", res.StatusCode)
	}

	// 2. Enable remote media control
	rs := s.state.RoomSettings()
	rs.AllowRemoteMediaControl = true
	s.state.SetRoomSettings(rs)

	// 3. Invalid hash -> 400 Bad Request
	res, err = http.Get(ts.URL + "/api/media/artwork?hash=not-a-sha256")
	if err != nil {
		t.Fatal(err)
	}
	_ = res.Body.Close()
	if res.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid hash, got %d", res.StatusCode)
	}

	// 4. Unknown valid hash -> 404 Not Found
	res, err = http.Get(ts.URL + "/api/media/artwork?hash=" + strings.Repeat("0", 64))
	if err != nil {
		t.Fatal(err)
	}
	_ = res.Body.Close()
	if res.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 for unknown hash, got %d", res.StatusCode)
	}

	// 5. Valid cached PNG -> 200 OK with strict headers
	res, err = http.Get(ts.URL + "/api/media/artwork?hash=" + hash)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(res.Body)
	_ = res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for cached artwork, got %d", res.StatusCode)
	}
	if res.Header.Get("Content-Type") != "image/png" {
		t.Fatalf("expected image/png content-type, got %q", res.Header.Get("Content-Type"))
	}
	if res.Header.Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("expected nosniff header, got %q", res.Header.Get("X-Content-Type-Options"))
	}
	if !bytes.Equal(body, pngBytes) {
		t.Fatalf("artwork bytes mismatch")
	}

	// 6. Unauthorized LAN request when PIN is enabled -> 401 Unauthorized
	s.sec.ConfigureOffice(true, false, "1234")
	req := httptest.NewRequest(http.MethodGet, "http://192.168.1.10:5050/api/media/artwork?hash="+hash, nil)
	req.RemoteAddr = "192.168.1.55:43210"
	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 for unauthorized LAN client, got %d", rec.Code)
	}
}
