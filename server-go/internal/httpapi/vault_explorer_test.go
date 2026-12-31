package httpapi

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/ursishant/airbridge/server-go/internal/clipimg"
	"github.com/ursishant/airbridge/server-go/internal/config"
	"github.com/ursishant/airbridge/server-go/internal/hub"
	"github.com/ursishant/airbridge/server-go/internal/netinfo"
	"github.com/ursishant/airbridge/server-go/internal/security"
	"github.com/ursishant/airbridge/server-go/internal/share"
	"github.com/ursishant/airbridge/server-go/internal/state"
	"github.com/ursishant/airbridge/server-go/internal/uploads"
	"github.com/ursishant/airbridge/server-go/internal/vault"
)

func newVaultExplorerTestServer(t *testing.T) (*httptest.Server, *Server, string) {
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
	sh := share.New()
	cfg := config.Config{Host: "127.0.0.1", Port: 5050, UploadsDir: upDir, DataDir: dataDir, Version: "1.2.0"}
	info := netinfo.Info{PrimaryIP: "192.168.1.10", AllIPs: []string{"192.168.1.10"}, Hostname: "host-mac", LocalHostname: "host-mac.local", OSDisplay: "macOS", IsMac: true}
	apiSrv := New(cfg, store, info, Options{State: st, Clips: cs, Hub: hb, Uploads: mgr, Security: sec, Shares: sh})
	ts := httptest.NewServer(apiSrv.Handler())
	t.Cleanup(ts.Close)
	return ts, apiSrv, upDir
}

func TestVaultExplorerListDir(t *testing.T) {
	ts, _, upDir := newVaultExplorerTestServer(t)

	_ = os.MkdirAll(filepath.Join(upDir, "proj", "empty-sub"), 0o755)
	_ = os.MkdirAll(filepath.Join(upDir, "proj", "assets", "icons"), 0o755)
	_ = os.WriteFile(filepath.Join(upDir, "proj", "readme.md"), []byte("hello"), 0o644)
	_ = os.WriteFile(filepath.Join(upDir, "proj", "assets", "logo.png"), []byte("pngdata"), 0o644)
	_ = os.WriteFile(filepath.Join(upDir, "proj", ".hidden"), []byte("secret"), 0o644)

	resp, err := http.Get(ts.URL + "/api/files?dir=" + url.QueryEscape("proj"))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200, got %d", resp.StatusCode)
	}
	var payload struct {
		Dir   string        `json:"dir"`
		Files []vault.Entry `json:"files"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
		t.Fatal(err)
	}
	if payload.Dir != "proj" {
		t.Fatalf("expected dir=proj, got %q", payload.Dir)
	}
	names := make([]string, 0, len(payload.Files))
	var emptySub, readme *vault.Entry
	for i := range payload.Files {
		names = append(names, payload.Files[i].Name)
		if payload.Files[i].Name == "empty-sub" {
			emptySub = &payload.Files[i]
		}
		if payload.Files[i].Name == "readme.md" {
			readme = &payload.Files[i]
		}
	}
	slices.Sort(names)
	if !slices.Equal(names, []string{"assets", "empty-sub", "readme.md"}) {
		t.Fatalf("unexpected direct children: %v", names)
	}
	if emptySub == nil || !emptySub.IsDirectory || emptySub.RelPath != "proj/empty-sub" || emptySub.FileCount != 0 {
		t.Fatalf("unexpected empty-sub entry: %+v", emptySub)
	}
	if readme == nil || readme.IsDirectory || readme.RelPath != "proj/readme.md" || readme.Path != "/api/files/proj/readme.md" {
		t.Fatalf("unexpected readme entry: %+v", readme)
	}

	// Reject traversal, hidden segment, file-as-dir, missing dir
	for _, tc := range []struct {
		dir  string
		want int
	}{
		{"../outside", http.StatusForbidden},
		{"proj/.hidden", http.StatusForbidden},
		{"proj/readme.md", http.StatusBadRequest},
		{"proj/missing", http.StatusNotFound},
	} {
		r, err := http.Get(ts.URL + "/api/files?dir=" + url.QueryEscape(tc.dir))
		if err != nil {
			t.Fatal(err)
		}
		_ = r.Body.Close()
		if r.StatusCode != tc.want {
			t.Fatalf("dir=%q: expected %d, got %d", tc.dir, tc.want, r.StatusCode)
		}
	}
}

func TestVaultExplorerMkdirAndMove(t *testing.T) {
	ts, apiSrv, upDir := newVaultExplorerTestServer(t)

	postJSON := func(endpoint string, body any, headers map[string]string) *http.Response {
		t.Helper()
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		req, err := http.NewRequest(http.MethodPost, ts.URL+endpoint, bytes.NewReader(b))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Content-Type", "application/json")
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		return resp
	}

	// 1. Mkdir at root and nested
	r1 := postJSON("/api/files/mkdir", map[string]any{"name": "workspace"}, nil)
	_ = r1.Body.Close()
	if r1.StatusCode != http.StatusCreated {
		t.Fatalf("mkdir root: expected 201, got %d", r1.StatusCode)
	}
	r2 := postJSON("/api/files/mkdir", map[string]any{"dir": "workspace", "name": "docs"}, nil)
	_ = r2.Body.Close()
	if r2.StatusCode != http.StatusCreated {
		t.Fatalf("mkdir nested: expected 201, got %d", r2.StatusCode)
	}
	rDup := postJSON("/api/files/mkdir", map[string]any{"dir": "workspace", "name": "docs"}, nil)
	_ = rDup.Body.Close()
	if rDup.StatusCode != http.StatusConflict {
		t.Fatalf("mkdir dup: expected 409, got %d", rDup.StatusCode)
	}
	rHidden := postJSON("/api/files/mkdir", map[string]any{"dir": "workspace", "name": ".secret"}, nil)
	_ = rHidden.Body.Close()
	if rHidden.StatusCode != http.StatusBadRequest {
		t.Fatalf("mkdir hidden: expected 400, got %d", rHidden.StatusCode)
	}
	rTrav := postJSON("/api/files/mkdir", map[string]any{"dir": "../escape", "name": "bad"}, nil)
	_ = rTrav.Body.Close()
	if rTrav.StatusCode != http.StatusForbidden {
		t.Fatalf("mkdir traversal: expected 403, got %d", rTrav.StatusCode)
	}

	// 2. Enforce AllowUploads=false for simulated peer
	rs := apiSrv.state.RoomSettings()
	rs.AllowUploads = false
	apiSrv.state.SetRoomSettings(rs)
	rBlocked := postJSON("/api/files/mkdir", map[string]any{"dir": "workspace", "name": "nope"}, map[string]string{
		"X-AirBridge-Simulated-Peer": "1",
	})
	_ = rBlocked.Body.Close()
	if rBlocked.StatusCode != http.StatusForbidden {
		t.Fatalf("mkdir peer with allowUploads=false: expected 403, got %d", rBlocked.StatusCode)
	}
	rs.AllowUploads = true
	apiSrv.state.SetRoomSettings(rs)

	// 3. Setup source/dest with targeted rule & active share link
	_ = os.MkdirAll(filepath.Join(upDir, "srcDir", "childDir"), 0o755)
	_ = os.MkdirAll(filepath.Join(upDir, "destDir"), 0o755)
	_ = os.WriteFile(filepath.Join(upDir, "srcDir", "note.txt"), []byte("hello note"), 0o644)
	_ = os.WriteFile(filepath.Join(upDir, "srcDir", "childDir", "deep.txt"), []byte("deep"), 0o644)

	apiSrv.sec.SetTargetedFile("srcDir/note.txt", security.TargetedMeta{
		RecipientIDs: []string{"peer-allowed"},
	})
	link, err := apiSrv.shares.CreateFromOptions(share.CreateOptions{
		Mode: "send",
		Items: []share.LinkItem{{
			Index:       0,
			RelPath:     "srcDir/note.txt",
			Name:        "note.txt",
			IsDirectory: false,
			Size:        10,
		}},
		Name: "note.txt",
	})
	if err != nil {
		t.Fatal(err)
	}

	// Unauthorized peer cannot move targeted file
	deniedToken := apiSrv.sec.SignDeviceToken("peer-denied")
	rDenied := postJSON("/api/files/move", map[string]any{
		"sourcePath": "srcDir/note.txt",
		"targetDir":  "destDir",
	}, map[string]string{
		"X-AirBridge-Simulated-Peer": "1",
		"X-AirBridge-Device-Id":      "peer-denied",
		"X-AirBridge-Device-Token":   deniedToken,
	})
	_ = rDenied.Body.Close()
	if rDenied.StatusCode != http.StatusForbidden {
		t.Fatalf("unauthorized peer move: expected 403, got %d", rDenied.StatusCode)
	}

	// Reject moving folder into itself or descendant
	rSelf := postJSON("/api/files/move", map[string]any{
		"sourcePath": "srcDir",
		"targetDir":  "srcDir",
	}, nil)
	_ = rSelf.Body.Close()
	if rSelf.StatusCode != http.StatusBadRequest {
		t.Fatalf("self move: expected 400, got %d", rSelf.StatusCode)
	}
	rDesc := postJSON("/api/files/move", map[string]any{
		"sourcePath": "srcDir",
		"targetDir":  "srcDir/childDir",
	}, nil)
	_ = rDesc.Body.Close()
	if rDesc.StatusCode != http.StatusBadRequest {
		t.Fatalf("descendant move: expected 400, got %d", rDesc.StatusCode)
	}
	rEscape := postJSON("/api/files/move", map[string]any{
		"sourcePath": "srcDir/note.txt",
		"targetDir":  "../../tmp",
	}, nil)
	_ = rEscape.Body.Close()
	if rEscape.StatusCode != http.StatusForbidden {
		t.Fatalf("escape move: expected 403, got %d", rEscape.StatusCode)
	}

	// Move file and verify targeted rule + share link migration
	rMove := postJSON("/api/files/move", map[string]any{
		"sourcePath": "srcDir/note.txt",
		"targetDir":  "destDir",
	}, nil)
	_ = rMove.Body.Close()
	if rMove.StatusCode != http.StatusOK {
		t.Fatalf("move file: expected 200, got %d", rMove.StatusCode)
	}
	if _, err := os.Stat(filepath.Join(upDir, "destDir", "note.txt")); err != nil {
		t.Fatalf("expected moved file at destDir/note.txt: %v", err)
	}
	if !apiSrv.sec.IsPermittedForFile("destDir/note.txt", false, "peer-allowed") {
		t.Fatalf("expected peer-allowed to retain permission after move")
	}
	if apiSrv.sec.IsPermittedForFile("destDir/note.txt", false, "peer-denied") {
		t.Fatalf("expected peer-denied to remain blocked after move")
	}
	gotLink, ok := apiSrv.shares.GetByID(link.ID)
	if !ok || gotLink.Revoked || gotLink.Path != "destDir/note.txt" {
		t.Fatalf("expected active share link migrated to destDir/note.txt, got ok=%v link=%+v", ok, gotLink)
	}

	// Move folder srcDir into destDir
	rMoveDir := postJSON("/api/files/move", map[string]any{
		"sourcePath": "srcDir",
		"targetDir":  "destDir",
	}, nil)
	_ = rMoveDir.Body.Close()
	if rMoveDir.StatusCode != http.StatusOK {
		t.Fatalf("move dir: expected 200, got %d", rMoveDir.StatusCode)
	}
	if _, err := os.Stat(filepath.Join(upDir, "destDir", "srcDir", "childDir", "deep.txt")); err != nil {
		t.Fatalf("expected moved folder contents at destDir/srcDir/childDir/deep.txt: %v", err)
	}
}
