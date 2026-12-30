package httpapi

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/ursishant/airbridge/server-go/internal/clipimg"
	"github.com/ursishant/airbridge/server-go/internal/config"
	"github.com/ursishant/airbridge/server-go/internal/hub"
	"github.com/ursishant/airbridge/server-go/internal/netinfo"
	"github.com/ursishant/airbridge/server-go/internal/osclip"
	"github.com/ursishant/airbridge/server-go/internal/persist"
	"github.com/ursishant/airbridge/server-go/internal/security"
	"github.com/ursishant/airbridge/server-go/internal/state"
	"github.com/ursishant/airbridge/server-go/internal/vault"
)

func newHostSyncTestServer(t *testing.T) (*Server, *state.Store, *security.Manager) {
	t.Helper()
	base := t.TempDir()
	uploads := filepath.Join(base, "uploads")
	dataDir := filepath.Join(base, "data")

	store, err := vault.Open(uploads)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })

	clips, err := clipimg.Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = clips.Close() })

	st := state.New()
	sec := security.New()
	hb := hub.New(st, clips)
	oc := osclip.New(osclip.Config{
		Platform: "linux", // headless no-op so WriteText/WriteImageFile won't spawn OS binaries
	})

	cfg := config.Config{
		Host:       "127.0.0.1",
		Port:       5050,
		UploadsDir: uploads,
		DataDir:    dataDir,
		Version:    "1.2.0",
	}
	info := netinfo.Info{
		PrimaryIP:     "192.168.1.10",
		AllIPs:        []string{"192.168.1.10"},
		Hostname:      "test-host",
		LocalHostname: "test-host.local",
		OSDisplay:     "macOS",
		IsMac:         true,
	}

	srv := New(cfg, store, info, Options{
		State:    st,
		Clips:    clips,
		Hub:      hb,
		Security: sec,
		OSClip:   oc,
	})
	t.Cleanup(func() {
		if srv.configWriter != nil {
			_ = srv.configWriter.Flush()
		}
	})
	return srv, st, sec
}

func TestHostClipboardSyncPolicyEndpointAndAuth(t *testing.T) {
	srv, _, sec := newHostSyncTestServer(t)
	handler := srv.Handler()

	// 1. /api/info includes default hostClipboardSync policy
	infoReq := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:5050/api/info", nil)
	infoReq.RemoteAddr = "127.0.0.1:12345"
	infoRec := httptest.NewRecorder()
	handler.ServeHTTP(infoRec, infoReq)
	if infoRec.Code != http.StatusOK {
		t.Fatalf("expected 200 for /api/info, got %d", infoRec.Code)
	}
	var infoBody map[string]any
	if err := json.NewDecoder(infoRec.Body).Decode(&infoBody); err != nil {
		t.Fatal(err)
	}
	policyMap, ok := infoBody["hostClipboardSync"].(map[string]any)
	if !ok {
		t.Fatalf("expected hostClipboardSync in /api/info, got %#v", infoBody)
	}
	if policyMap["paused"] != false || policyMap["excludePasswords"] != true {
		t.Fatalf("unexpected default hostClipboardSync: %#v", policyMap)
	}

	// 2. Non-host peer receives 403 on GET and PATCH (even with token)
	peerGet := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:5050/api/clipboard/host-sync", nil)
	peerGet.RemoteAddr = "192.168.1.55:54321"
	peerGet.Header.Set("X-Airbridge-Host-Token", sec.HostSecret())
	peerGetRec := httptest.NewRecorder()
	handler.ServeHTTP(peerGetRec, peerGet)
	if peerGetRec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for non-loopback GET, got %d", peerGetRec.Code)
	}

	peerPatch := httptest.NewRequest(http.MethodPatch, "http://127.0.0.1:5050/api/clipboard/host-sync", strings.NewReader(`{"paused":true}`))
	peerPatch.RemoteAddr = "192.168.1.55:54321"
	peerPatch.Header.Set("Content-Type", "application/json")
	peerPatch.Header.Set("X-Airbridge-Host-Token", sec.HostSecret())
	peerPatchRec := httptest.NewRecorder()
	handler.ServeHTTP(peerPatchRec, peerPatch)
	if peerPatchRec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for non-loopback PATCH, got %d", peerPatchRec.Code)
	}

	// 3. Loopback without host token receives 403
	noTokenPatch := httptest.NewRequest(http.MethodPatch, "http://127.0.0.1:5050/api/clipboard/host-sync", strings.NewReader(`{"paused":true}`))
	noTokenPatch.RemoteAddr = "127.0.0.1:12345"
	noTokenPatch.Header.Set("Content-Type", "application/json")
	noTokenRec := httptest.NewRecorder()
	handler.ServeHTTP(noTokenRec, noTokenPatch)
	if noTokenRec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for loopback PATCH without host token, got %d", noTokenRec.Code)
	}

	// 4. Loopback with valid host token succeeds on GET and PATCH
	hostGet := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:5050/api/clipboard/host-sync", nil)
	hostGet.RemoteAddr = "127.0.0.1:12345"
	hostGet.Header.Set("X-Airbridge-Host-Token", sec.HostSecret())
	hostGetRec := httptest.NewRecorder()
	handler.ServeHTTP(hostGetRec, hostGet)
	if hostGetRec.Code != http.StatusOK {
		t.Fatalf("expected 200 for host GET, got %d", hostGetRec.Code)
	}

	// Invalid payload returns 400
	badPatch := httptest.NewRequest(http.MethodPatch, "http://127.0.0.1:5050/api/clipboard/host-sync", strings.NewReader(`{"paused":"not-a-bool"}`))
	badPatch.RemoteAddr = "127.0.0.1:12345"
	badPatch.Header.Set("Content-Type", "application/json")
	badPatch.Header.Set("X-Airbridge-Host-Token", sec.HostSecret())
	badPatchRec := httptest.NewRecorder()
	handler.ServeHTTP(badPatchRec, badPatch)
	if badPatchRec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid payload, got %d", badPatchRec.Code)
	}

	// Pause host clipboard sync
	pauseReq := httptest.NewRequest(http.MethodPatch, "http://127.0.0.1:5050/api/clipboard/host-sync", strings.NewReader(`{"paused":true}`))
	pauseReq.RemoteAddr = "127.0.0.1:12345"
	pauseReq.Header.Set("Content-Type", "application/json")
	pauseReq.Header.Set("X-Airbridge-Host-Token", sec.HostSecret())
	pauseRec := httptest.NewRecorder()
	handler.ServeHTTP(pauseRec, pauseReq)
	if pauseRec.Code != http.StatusOK {
		t.Fatalf("expected 200 for host PATCH pause, got %d", pauseRec.Code)
	}
	var pauseBody map[string]any
	if err := json.NewDecoder(pauseRec.Body).Decode(&pauseBody); err != nil {
		t.Fatal(err)
	}
	if pauseBody["paused"] != true || pauseBody["excludePasswords"] != true {
		t.Fatalf("unexpected pause response: %#v", pauseBody)
	}

	// Peer clipboard text and image still update room clipboard history while paused
	peerClipReq := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:5050/api/clipboard", strings.NewReader(`{"text":"peer clip while paused","from":"Phone"}`))
	peerClipReq.RemoteAddr = "192.168.1.55:54321"
	peerClipReq.Header.Set("Content-Type", "application/json")
	peerClipRec := httptest.NewRecorder()
	handler.ServeHTTP(peerClipRec, peerClipReq)
	if peerClipRec.Code != http.StatusCreated {
		t.Fatalf("expected 201 for peer text clip while paused, got %d", peerClipRec.Code)
	}

	tinyPNG := []byte{
		0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
		0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
		0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
		0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
		0x89, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x44, 0x41,
		0x54, 0x78, 0x9c, 0x63, 0x60, 0xf8, 0xcf, 0x00,
		0x00, 0x00, 0x04, 0x00, 0x01, 0xf6, 0x17, 0x38,
		0x55, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
		0x44, 0xae, 0x42, 0x60, 0x82,
	}
	peerImgReq := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:5050/api/clipboard/image", bytes.NewReader(tinyPNG))
	peerImgReq.RemoteAddr = "192.168.1.55:54321"
	peerImgReq.Header.Set("Content-Type", "image/png")
	peerImgRec := httptest.NewRecorder()
	handler.ServeHTTP(peerImgRec, peerImgReq)
	if peerImgRec.Code != http.StatusCreated {
		t.Fatalf("expected 201 for peer image clip while paused, got %d", peerImgRec.Code)
	}

	// Resume host clipboard sync
	resumeReq := httptest.NewRequest(http.MethodPatch, "http://127.0.0.1:5050/api/clipboard/host-sync", strings.NewReader(`{"paused":false}`))
	resumeReq.RemoteAddr = "127.0.0.1:12345"
	resumeReq.Header.Set("Content-Type", "application/json")
	resumeReq.Header.Set("X-Airbridge-Host-Token", sec.HostSecret())
	resumeRec := httptest.NewRecorder()
	handler.ServeHTTP(resumeRec, resumeReq)
	if resumeRec.Code != http.StatusOK {
		t.Fatalf("expected 200 for host PATCH resume, got %d", resumeRec.Code)
	}
}

func TestHostClipboardSyncPatchPersistsConfig(t *testing.T) {
	srv, st, sec := newHostSyncTestServer(t)
	handler := srv.Handler()

	req := httptest.NewRequest(
		http.MethodPatch,
		"http://127.0.0.1:5050/api/clipboard/host-sync",
		strings.NewReader(`{"paused":true,"excludePasswords":false}`),
	)
	req.RemoteAddr = "127.0.0.1:12345"
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Airbridge-Host-Token", sec.HostSecret())
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", rec.Code)
	}
	got := st.HostClipboardSync()
	if !got.Paused || got.ExcludePasswords {
		t.Fatalf("unexpected persisted policy in state: %+v", got)
	}
	snap, ok, err := persist.Load(srv.cfg.DataDir)
	if err != nil || !ok {
		t.Fatalf("expected persisted config.json to load, ok=%v err=%v", ok, err)
	}
	if snap.HostClipboardSync == nil || !snap.HostClipboardSync.Paused || snap.HostClipboardSync.ExcludePasswords {
		t.Fatalf("unexpected persisted policy on disk: %+v", snap.HostClipboardSync)
	}
}

func TestHostClipboardSyncPatchBroadcastsHostOnlyAndRefreshesTray(t *testing.T) {
	base := t.TempDir()
	uploadsDir := filepath.Join(base, "uploads")
	dataDir := filepath.Join(base, "data")

	store, err := vault.Open(uploadsDir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })

	clips, err := clipimg.Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = clips.Close() })

	st := state.New()
	sec := security.New()
	hb := hub.New(st, clips)
	oc := osclip.New(osclip.Config{Platform: "linux"})

	var trayRefreshes atomic.Int32
	cfg := config.Config{
		Host:       "127.0.0.1",
		Port:       5050,
		UploadsDir: uploadsDir,
		DataDir:    dataDir,
		Version:    "2.0.0",
	}
	info := netinfo.Info{
		PrimaryIP:     "192.168.1.10",
		AllIPs:        []string{"192.168.1.10"},
		Hostname:      "test-host",
		LocalHostname: "test-host.local",
		OSDisplay:     "macOS",
		IsMac:         true,
	}

	api := New(cfg, store, info, Options{
		State:         st,
		Clips:         clips,
		Hub:           hb,
		Security:      sec,
		OSClip:        oc,
		OnTrayRefresh: func() { trayRefreshes.Add(1) },
	})
	ts := httptest.NewServer(api.Handler())
	t.Cleanup(ts.Close)

	hostWS, status := dialWSWithHeaders(t, ts.URL, "ws?id=dev_host&name=HostMac", nil)
	if status != http.StatusSwitchingProtocols {
		t.Fatalf("expected host 101, got %d", status)
	}
	_ = waitForWSType(t, hostWS, "init")

	peerWS, status := dialWSWithHeaders(t, ts.URL, "ws?id=dev_peer&name=Phone", map[string]string{
		"X-Airbridge-Simulated-Peer": "1",
	})
	if status != http.StatusSwitchingProtocols {
		t.Fatalf("expected peer 101, got %d", status)
	}
	_ = waitForWSType(t, peerWS, "init")

	// 1. PATCH /api/clipboard/host-sync broadcasts host_clipboard_policy_updated to host only and refreshes tray.
	patchReq, _ := http.NewRequest(
		http.MethodPatch,
		ts.URL+"/api/clipboard/host-sync",
		strings.NewReader(`{"paused":true,"excludePasswords":false}`),
	)
	patchReq.Header.Set("Content-Type", "application/json")
	patchReq.Header.Set("X-Airbridge-Host-Token", sec.HostSecret())
	patchRes, err := http.DefaultClient.Do(patchReq)
	if err != nil {
		t.Fatal(err)
	}
	patchRes.Body.Close()
	if patchRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 from PATCH /api/clipboard/host-sync, got %d", patchRes.StatusCode)
	}
	if got := trayRefreshes.Load(); got != 1 {
		t.Fatalf("expected 1 tray refresh after host clipboard PATCH, got %d", got)
	}

	hostMsg := waitForWSType(t, hostWS, "host_clipboard_policy_updated")
	policyMap, ok := hostMsg["hostClipboardSync"].(map[string]any)
	if !ok || policyMap["paused"] != true || policyMap["excludePasswords"] != false {
		t.Fatalf("unexpected host_clipboard_policy_updated payload: %#v", hostMsg)
	}

	// 2. POST /api/office/room-settings refreshes tray and acts as a sentinel for peerWS.
	roomReq, _ := http.NewRequest(
		http.MethodPost,
		ts.URL+"/api/office/room-settings",
		strings.NewReader(`{"allowClipboard":false}`),
	)
	roomReq.Header.Set("Content-Type", "application/json")
	roomReq.Header.Set("X-Airbridge-Host-Token", sec.HostSecret())
	roomRes, err := http.DefaultClient.Do(roomReq)
	if err != nil {
		t.Fatal(err)
	}
	roomRes.Body.Close()
	if roomRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 from POST /api/office/room-settings, got %d", roomRes.StatusCode)
	}
	if got := trayRefreshes.Load(); got != 2 {
		t.Fatalf("expected 2 tray refreshes after room settings update, got %d", got)
	}

	// Drain peerWS until room_settings_updated arrives; fail if host_clipboard_policy_updated ever leaked.
	sawRoomSettings := false
	for i := 0; i < 12; i++ {
		op, payload := readWSFrame(t, peerWS)
		if op != 1 {
			continue
		}
		var msg map[string]any
		if err := json.Unmarshal(payload, &msg); err != nil {
			t.Fatalf("invalid peer json frame: %v", err)
		}
		if msg["type"] == "host_clipboard_policy_updated" {
			t.Fatalf("non-host peer unexpectedly received host_clipboard_policy_updated: %#v", msg)
		}
		if msg["type"] == "room_settings_updated" {
			sawRoomSettings = true
			break
		}
	}
	if !sawRoomSettings {
		t.Fatal("expected peerWS to receive room_settings_updated sentinel")
	}

	// 3. POST /api/office/configure refreshes tray immediately on Office PIN changes.
	officeReq, _ := http.NewRequest(
		http.MethodPost,
		ts.URL+"/api/office/configure",
		strings.NewReader(`{"enabled":true,"requireApproval":false,"pin":"4829"}`),
	)
	officeReq.Header.Set("Content-Type", "application/json")
	officeReq.Header.Set("X-Airbridge-Host-Token", sec.HostSecret())
	officeRes, err := http.DefaultClient.Do(officeReq)
	if err != nil {
		t.Fatal(err)
	}
	officeRes.Body.Close()
	if officeRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 from POST /api/office/configure, got %d", officeRes.StatusCode)
	}
	if got := trayRefreshes.Load(); got != 3 {
		t.Fatalf("expected 3 tray refreshes after Office PIN update, got %d", got)
	}
}
