package httpapi

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"io"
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

func newPhase4TestServer(t *testing.T) (*httptest.Server, string, string, *security.Manager) {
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
	sec := security.New()
	sh := share.New()
	hb := hub.New(st, cs)
	cfg := config.Config{Host: "127.0.0.1", Port: 5050, UploadsDir: upDir, DataDir: dataDir, Version: "1.2.0"}
	info := netinfo.Info{PrimaryIP: "192.168.1.10", AllIPs: []string{"192.168.1.10"}, Hostname: "host-mac", LocalHostname: "host-mac.local", OSDisplay: "macOS", IsMac: true}
	srv := httptest.NewServer(New(cfg, store, info, Options{State: st, Clips: cs, Hub: hb, Uploads: mgr, Security: sec, Shares: sh}).Handler())
	t.Cleanup(srv.Close)
	return srv, upDir, dataDir, sec
}

func makeAbenc2Fixture(metaCipherLen int) []byte {
	hdr := make([]byte, share.ABENC2FixedPrefixLen+metaCipherLen+64)
	copy(hdr[0:6], []byte("ABENC2"))
	binary.BigEndian.PutUint32(hdr[share.ABENC2HeaderBytes:share.ABENC2FixedPrefixLen], uint32(metaCipherLen))
	for i := share.ABENC2FixedPrefixLen; i < len(hdr); i++ {
		hdr[i] = byte(i & 0xff)
	}
	return hdr
}

func TestOfficePINApprovalPairingCodeAndPersistence(t *testing.T) {
	srv, _, dataDir, _ := newPhase4TestServer(t)

	// Host enables Office Security with PIN + approval required.
	cfgRes, _ := http.Post(srv.URL+"/api/office/configure", "application/json", strings.NewReader(`{"enabled":true,"requireApproval":true,"pin":"4829"}`))
	cfgRes.Body.Close()
	if cfgRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 configure, got %d", cfgRes.StatusCode)
	}

	// Non-host peer gets 401 on /api/files.
	req, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/files", nil)
	req.Header.Set("X-Airbridge-Simulated-Peer", "1")
	res, _ := http.DefaultClient.Do(req)
	res.Body.Close()
	if res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 without PIN, got %d", res.StatusCode)
	}

	// Wrong PIN fails with 401.
	badPin, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/office/verify-pin", strings.NewReader(`{"pin":"0000"}`))
	badPin.Header.Set("Content-Type", "application/json")
	badPin.Header.Set("X-Airbridge-Simulated-Peer", "1")
	badRes, _ := http.DefaultClient.Do(badPin)
	badRes.Body.Close()
	if badRes.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 wrong PIN, got %d", badRes.StatusCode)
	}

	// Right PIN returns 202 pending approval + session cookie with server-assigned deviceId (ignoring unsigned X-Device-Id).
	okPin, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/office/verify-pin", strings.NewReader(`{"pin":"4829","name":"iPad"}`))
	okPin.Header.Set("Content-Type", "application/json")
	okPin.Header.Set("X-Airbridge-Simulated-Peer", "1")
	okPin.Header.Set("X-Device-Id", "dev_ipad")
	okRes, _ := http.DefaultClient.Do(okPin)
	cookies := okRes.Cookies()
	var okBody struct {
		DeviceID string `json:"deviceId"`
	}
	_ = json.NewDecoder(okRes.Body).Decode(&okBody)
	okRes.Body.Close()
	if okRes.StatusCode != http.StatusAccepted || len(cookies) == 0 || okBody.DeviceID == "" || okBody.DeviceID == "dev_ipad" {
		t.Fatalf("expected 202 pending + cookie + fresh deviceId, got %d cookies=%d deviceId=%q", okRes.StatusCode, len(cookies), okBody.DeviceID)
	}

	// Still blocked (403) until host approves.
	waitReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/files", nil)
	waitReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
	for _, c := range cookies {
		waitReq.AddCookie(c)
	}
	waitRes, _ := http.DefaultClient.Do(waitReq)
	waitRes.Body.Close()
	if waitRes.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 while pending approval, got %d", waitRes.StatusCode)
	}

	// Host approves device -> now 200.
	appRes, _ := http.Post(srv.URL+"/api/office/approve-device", "application/json", strings.NewReader(`{"deviceId":"`+okBody.DeviceID+`","approve":true}`))
	appRes.Body.Close()
	if appRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 approve, got %d", appRes.StatusCode)
	}
	afterReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/files", nil)
	afterReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
	for _, c := range cookies {
		afterReq.AddCookie(c)
	}
	afterRes, _ := http.DefaultClient.Do(afterReq)
	afterRes.Body.Close()
	if afterRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 after approval, got %d", afterRes.StatusCode)
	}

	// Verify state.json persisted office config + approved device.
	snap, ok, err := persist.Load(dataDir)
	if err != nil || !ok || !snap.OfficeSecurity.Enabled || len(snap.ApprovedDevices) != 1 {
		t.Fatalf("unexpected persisted state: ok=%v err=%v snap=%#v", ok, err, snap)
	}

	// Single-use 6-digit pairing code works once and rejects reuse.
	codeRes, _ := http.Post(srv.URL+"/api/office/pairing-code", "application/json", nil)
	var codeOut struct {
		Code string `json:"code"`
	}
	_ = json.NewDecoder(codeRes.Body).Decode(&codeOut)
	codeRes.Body.Close()
	r1, _ := http.Post(srv.URL+"/api/office/redeem-code", "application/json", strings.NewReader(`{"code":"`+codeOut.Code+`"}`))
	r1.Body.Close()
	r2, _ := http.Post(srv.URL+"/api/office/redeem-code", "application/json", strings.NewReader(`{"code":"`+codeOut.Code+`"}`))
	r2.Body.Close()
	if r1.StatusCode != http.StatusOK || r2.StatusCode != http.StatusUnauthorized {
		t.Fatalf("pairing code single-use mismatch: r1=%d r2=%d", r1.StatusCode, r2.StatusCode)
	}
}

func TestShareEncryptedHeaderDoesNotConsumeQuotaAndDenyMarkerPersists(t *testing.T) {
	srv, upDir, _, sec := newPhase4TestServer(t)

	// Write valid ABENC2 file and legacy ABENC1 file.
	abenc2 := makeAbenc2Fixture(48)
	_ = os.WriteFile(filepath.Join(upDir, "secret.abenc"), abenc2, 0o644)
	_ = os.WriteFile(filepath.Join(upDir, "legacy.abenc"), []byte("ABENC1legacydata"), 0o644)

	// Create single-use PIN-protected share link for secret.abenc.
	cr, _ := http.Post(srv.URL+"/api/share-links", "application/json", strings.NewReader(`{"path":"secret.abenc","pin":"7777","singleUse":true}`))
	var created struct {
		Link share.Link `json:"link"`
	}
	_ = json.NewDecoder(cr.Body).Decode(&created)
	cr.Body.Close()
	if cr.StatusCode != http.StatusCreated {
		t.Fatalf("create share failed: %d", cr.StatusCode)
	}
	tok := created.Link.Token

	// Verify PIN -> obtain accessToken.
	vr, _ := http.Post(srv.URL+"/api/share/"+tok+"/verify", "application/json", strings.NewReader(`{"pin":"7777"}`))
	var vOut struct {
		AccessToken string `json:"accessToken"`
	}
	_ = json.NewDecoder(vr.Body).Decode(&vOut)
	vr.Body.Close()

	// Call encrypted-header 3 times: must return exact prefix and NOT consume single-use quota.
	wantLen := share.ABENC2FixedPrefixLen + 48
	for i := 0; i < 3; i++ {
		hr, err := http.Get(srv.URL + "/api/share/" + tok + "/encrypted-header?access=" + vOut.AccessToken)
		if err != nil {
			t.Fatal(err)
		}
		got, _ := io.ReadAll(hr.Body)
		hr.Body.Close()
		if hr.StatusCode != http.StatusOK || !bytes.Equal(got, abenc2[:wantLen]) {
			t.Fatalf("attempt %d: expected %d prefix bytes, got %d len=%d", i, wantLen, hr.StatusCode, len(got))
		}
	}

	// Single download succeeds, second returns 410 Gone.
	d1, _ := http.Get(srv.URL + "/api/share/" + tok + "/download?access=" + vOut.AccessToken)
	d1.Body.Close()
	d2, _ := http.Get(srv.URL + "/api/share/" + tok + "/download?access=" + vOut.AccessToken)
	d2.Body.Close()
	if d1.StatusCode != http.StatusOK || d2.StatusCode != http.StatusGone {
		t.Fatalf("expected 200 then 410, got %d then %d", d1.StatusCode, d2.StatusCode)
	}

	// Legacy ABENC1 rejected with 415.
	cr2, _ := http.Post(srv.URL+"/api/share-links", "application/json", strings.NewReader(`{"path":"legacy.abenc"}`))
	var created2 struct {
		Link share.Link `json:"link"`
	}
	_ = json.NewDecoder(cr2.Body).Decode(&created2)
	cr2.Body.Close()
	legRes, _ := http.Get(srv.URL + "/api/share/" + created2.Link.Token + "/encrypted-header")
	legRes.Body.Close()
	if legRes.StatusCode != http.StatusUnsupportedMediaType {
		t.Fatalf("expected 415 for legacy ABENC1, got %d", legRes.StatusCode)
	}

	// Targeted-file expiry keeps non-recipients denied after pruning.
	maxDL := 5
	sec.SetTargetedFile("private.txt", security.TargetedMeta{
		RecipientIDs:  []string{"dev_alice"},
		MaxDownloads:  &maxDL,
		DownloadCount: 0,
		ExpiresAt:     time.Now().Add(-time.Second).UnixMilli(),
	})
	if sec.IsPermittedForFile("private.txt", false, "dev_bob") {
		t.Fatal("non-recipient must be denied before prune")
	}
	if n := sec.PruneExpiredTargeted(time.Now().UnixMilli()); n != 1 {
		t.Fatalf("expected 1 expired marker, got %d", n)
	}
	if sec.IsPermittedForFile("private.txt", false, "dev_bob") {
		t.Fatal("non-recipient must remain denied after prune")
	}
	if n := sec.PruneExpiredTargeted(time.Now().UnixMilli()); n != 0 {
		t.Fatalf("expected idempotent prune=0, got %d", n)
	}
}
