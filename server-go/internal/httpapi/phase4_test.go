package httpapi

import (
	"bufio"
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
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
	srv, _, dataDir, sec := newPhase4TestServer(t)
	hostTok := sec.HostSecret()

	// Host enables Office Security with PIN + approval required.
	cfgRes := doHostJSON(t, http.MethodPost, srv.URL+"/api/office/configure", hostTok, `{"enabled":true,"requireApproval":true,"pin":"4829"}`)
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
	appRes := doHostJSON(t, http.MethodPost, srv.URL+"/api/office/approve-device", hostTok, `{"deviceId":"`+okBody.DeviceID+`","approve":true}`)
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

	// Verify config.json persisted office config + approved device without touching history.json.
	fi, err := os.Stat(persist.ConfigPath(dataDir))
	if err != nil {
		t.Fatalf("expected config.json to exist: %v", err)
	}
	if perm := fi.Mode().Perm(); perm != 0o600 {
		t.Fatalf("expected config.json permissions 0600, got %04o", perm)
	}
	if _, err := os.Stat(persist.HistoryPath(dataDir)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected history.json not to be written by office security updates")
	}
	snap, ok, err := persist.Load(dataDir)
	if err != nil || !ok || !snap.OfficeSecurity.Enabled || len(snap.ApprovedDevices) != 1 {
		t.Fatalf("unexpected persisted state: ok=%v err=%v snap=%#v", ok, err, snap)
	}

	// Single-use 6-digit pairing code works once and rejects reuse.
	codeRes := doHostJSON(t, http.MethodPost, srv.URL+"/api/office/pairing-code", hostTok, "")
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
	hostTok := sec.HostSecret()
	cr := doHostJSON(t, http.MethodPost, srv.URL+"/api/share-links", hostTok, `{"path":"secret.abenc","pin":"7777","singleUse":true}`)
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
	cr2 := doHostJSON(t, http.MethodPost, srv.URL+"/api/share-links", hostTok, `{"path":"legacy.abenc"}`)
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

func dialWSWithHeaders(t *testing.T, serverURL, path string, extraHeaders map[string]string) (*testWSClient, int) {
	t.Helper()
	u, err := url.Parse(serverURL)
	if err != nil {
		t.Fatal(err)
	}
	conn, err := net.DialTimeout("tcp", u.Host, 3*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	keyBytes := make([]byte, 16)
	_, _ = rand.Read(keyBytes)
	key := base64.StdEncoding.EncodeToString(keyBytes)

	var sb strings.Builder
	fmt.Fprintf(&sb, "GET /%s HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n", path, u.Host, key)
	for k, v := range extraHeaders {
		fmt.Fprintf(&sb, "%s: %s\r\n", k, v)
	}
	sb.WriteString("\r\n")
	if _, err := conn.Write([]byte(sb.String())); err != nil {
		t.Fatal(err)
	}
	br := bufio.NewReader(conn)
	resp, err := http.ReadResponse(br, nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusSwitchingProtocols {
		_ = conn.Close()
		return nil, resp.StatusCode
	}
	t.Cleanup(func() { _ = conn.Close() })
	return &testWSClient{conn: conn, br: br}, resp.StatusCode
}

func readWSFrame(t *testing.T, c *testWSClient) (opcode byte, payload []byte) {
	t.Helper()
	_ = c.conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	var hdr [2]byte
	if _, err := io.ReadFull(c.br, hdr[:]); err != nil {
		t.Fatalf("read ws frame header: %v", err)
	}
	opcode = hdr[0] & 0x0F
	l := uint64(hdr[1] & 0x7F)
	switch l {
	case 126:
		var ext [2]byte
		if _, err := io.ReadFull(c.br, ext[:]); err != nil {
			t.Fatal(err)
		}
		l = uint64(binary.BigEndian.Uint16(ext[:]))
	case 127:
		var ext [8]byte
		if _, err := io.ReadFull(c.br, ext[:]); err != nil {
			t.Fatal(err)
		}
		l = binary.BigEndian.Uint64(ext[:])
	}
	payload = make([]byte, l)
	if l > 0 {
		if _, err := io.ReadFull(c.br, payload); err != nil {
			t.Fatal(err)
		}
	}
	return opcode, payload
}

func waitForWSType(t *testing.T, c *testWSClient, wantType string) map[string]any {
	t.Helper()
	for i := 0; i < 12; i++ {
		op, payload := readWSFrame(t, c)
		if op != 1 {
			continue
		}
		var msg map[string]any
		if err := json.Unmarshal(payload, &msg); err != nil {
			t.Fatalf("invalid json frame: %v", err)
		}
		if msg["type"] == wantType {
			return msg
		}
	}
	t.Fatalf("did not receive message type %q", wantType)
	return nil
}

func TestOfficeSecurityUpdateReauthenticatesAndClosesPeerWS(t *testing.T) {
	srv, _, _, sec := newPhase4TestServer(t)

	// Connect host and peer WebSockets while Office Mode is disabled.
	hostWS, status := dialWSWithHeaders(t, srv.URL, "ws?id=dev_host&name=HostMac", nil)
	if status != http.StatusSwitchingProtocols {
		t.Fatalf("expected host 101, got %d", status)
	}
	_ = waitForWSType(t, hostWS, "init")

	peerWS, status := dialWSWithHeaders(t, srv.URL, "ws?id=dev_peer&name=Alice", map[string]string{
		"X-Airbridge-Simulated-Peer": "1",
	})
	if status != http.StatusSwitchingProtocols {
		t.Fatalf("expected peer 101, got %d", status)
	}
	_ = waitForWSType(t, peerWS, "init")

	// Host enables Office Mode with PIN.
	hostTok := sec.HostSecret()
	cfgRes := doHostJSON(t, http.MethodPost, srv.URL+"/api/office/configure", hostTok, `{"enabled":true,"requireApproval":false,"pin":"4829"}`)
	cfgRes.Body.Close()
	if cfgRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 configure, got %d", cfgRes.StatusCode)
	}

	// Peer receives office_security_updated with reauthenticate: true and redacted PIN, then clean close frame (1000).
	peerMsg := waitForWSType(t, peerWS, "office_security_updated")
	if peerMsg["reauthenticate"] != true {
		t.Fatalf("expected peer reauthenticate=true, got %#v", peerMsg)
	}
	peerSec, _ := peerMsg["officeSecurity"].(map[string]any)
	if pin, hasPin := peerSec["pin"]; hasPin && pin != "" {
		t.Fatalf("peer office_security_updated leaked plaintext PIN: %#v", peerSec)
	}
	closeOp, closePayload := readWSFrame(t, peerWS)
	if closeOp != 8 || len(closePayload) < 2 || binary.BigEndian.Uint16(closePayload[:2]) != 4001 {
		t.Fatalf("expected close frame 4001, got opcode=%d payload=%x", closeOp, closePayload)
	}

	// Host receives office_security_updated WITH PIN and stays connected.
	hostMsg := waitForWSType(t, hostWS, "office_security_updated")
	hostSec, _ := hostMsg["officeSecurity"].(map[string]any)
	if hostSec["pin"] != "4829" {
		t.Fatalf("expected host office_security_updated to include PIN 4829, got %#v", hostSec)
	}

	// Unauthenticated peer reconnect is rejected with 401.
	_, reStatus := dialWSWithHeaders(t, srv.URL, "ws?id=dev_peer&name=Alice", map[string]string{
		"X-Airbridge-Simulated-Peer": "1",
	})
	if reStatus != http.StatusUnauthorized {
		t.Fatalf("expected 401 on peer WS reconnect without PIN, got %d", reStatus)
	}

	// Peer verifies PIN sending both deviceName and name (frontend adapter contract).
	vpReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/office/verify-pin",
		strings.NewReader(`{"pin":"4829","deviceId":"dev_peer","deviceName":"Alice MacBook","name":"Alice MacBook"}`))
	vpReq.Header.Set("Content-Type", "application/json")
	vpReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
	vpReq.Header.Set("x-airbridge-device-id", "dev_peer")
	vpRes, err := http.DefaultClient.Do(vpReq)
	if err != nil {
		t.Fatal(err)
	}
	cookies := vpRes.Cookies()
	vpRes.Body.Close()
	if vpRes.StatusCode != http.StatusOK || len(cookies) == 0 {
		t.Fatalf("expected 200 verify-pin with cookies, got %d cookies=%d", vpRes.StatusCode, len(cookies))
	}

	var cookiePairs []string
	for _, c := range cookies {
		cookiePairs = append(cookiePairs, c.Name+"="+c.Value)
	}
	cookieHeader := strings.Join(cookiePairs, "; ")

	// Authenticated peer reconnects successfully.
	peerWS2, status2 := dialWSWithHeaders(t, srv.URL, "ws?id=dev_peer&name=Alice", map[string]string{
		"X-Airbridge-Simulated-Peer": "1",
		"Cookie":                     cookieHeader,
	})
	if status2 != http.StatusSwitchingProtocols {
		t.Fatalf("expected authed peer 101, got %d", status2)
	}
	_ = waitForWSType(t, peerWS2, "init")

	// Host rotates PIN and enables requireApproval -> peer is disconnected and old cookie rejected with 401.
	rotRes := doHostJSON(t, http.MethodPost, srv.URL+"/api/office/configure", hostTok, `{"enabled":true,"requireApproval":true,"pin":"7391"}`)
	rotRes.Body.Close()
	if rotRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 rotate PIN, got %d", rotRes.StatusCode)
	}

	rotMsg := waitForWSType(t, peerWS2, "office_security_updated")
	if rotMsg["reauthenticate"] != true {
		t.Fatalf("expected reauthenticate=true on PIN rotation, got %#v", rotMsg)
	}
	closeOp2, closePayload2 := readWSFrame(t, peerWS2)
	if closeOp2 != 8 || len(closePayload2) < 2 || binary.BigEndian.Uint16(closePayload2[:2]) != 4001 {
		t.Fatalf("expected close frame 4001 on PIN rotation, got opcode=%d payload=%x", closeOp2, closePayload2)
	}

	// Reconnect with stale cookie must be rejected with 401.
	_, staleStatus := dialWSWithHeaders(t, srv.URL, "ws?id=dev_peer&name=Alice", map[string]string{
		"X-Airbridge-Simulated-Peer": "1",
		"Cookie":                     cookieHeader,
	})
	if staleStatus != http.StatusUnauthorized {
		t.Fatalf("expected 401 on stale session cookie after PIN rotation, got %d", staleStatus)
	}

	// Re-verifying with new PIN and both deviceName + name records real peer name in pending approval queue.
	vpReq2, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/office/verify-pin",
		strings.NewReader(`{"pin":"7391","deviceId":"dev_peer","deviceName":"Alice MacBook","name":"Alice MacBook"}`))
	vpReq2.Header.Set("Content-Type", "application/json")
	vpReq2.Header.Set("X-Airbridge-Simulated-Peer", "1")
	vpReq2.Header.Set("x-airbridge-device-id", "dev_peer")
	vpRes2, err := http.DefaultClient.Do(vpReq2)
	if err != nil {
		t.Fatal(err)
	}
	vpRes2.Body.Close()
	if vpRes2.StatusCode != http.StatusAccepted {
		t.Fatalf("expected 202 pending approval, got %d", vpRes2.StatusCode)
	}
	pending := sec.PendingList()
	if len(pending) != 1 || pending[0].Name != "Alice MacBook" {
		t.Fatalf("expected pending approval queue to record real peer name 'Alice MacBook', got %#v", pending)
	}
}

func TestSaveConfigStateOnStateChangeAndFallback(t *testing.T) {
	store, err := vault.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })

	// Case 1: When OnStateChange is provided (without ConfigWriter/OnConfigChange),
	// saveConfigState invokes OnStateChange instead of writing config.json directly.
	dataDir1 := t.TempDir()
	st1 := state.New()
	sec1 := security.New()
	sh1 := share.New()
	called := 0
	s1 := New(
		config.Config{Host: "127.0.0.1", Port: 5050, DataDir: dataDir1, Version: "1.2.0"},
		store,
		netinfo.Info{PrimaryIP: "127.0.0.1"},
		Options{
			State:         st1,
			Security:      sec1,
			Shares:        sh1,
			OnStateChange: func() { called++ },
		},
	)
	sec1.ConfigureOffice(true, false, "1357")
	s1.saveConfigState()
	if called != 1 {
		t.Fatalf("expected OnStateChange to be invoked once, got %d", called)
	}
	if _, statErr := os.Stat(persist.ConfigPath(dataDir1)); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("expected OnStateChange caller to own disk writes, but config.json exists (err=%v)", statErr)
	}

	// Case 2: When OnStateChange, ConfigWriter, and OnConfigChange are all nil,
	// saveConfigState falls back to synchronous config.json persistence via persist.BuildConfigSnapshot.
	dataDir2 := t.TempDir()
	st2 := state.New()
	sec2 := security.New()
	sh2 := share.New()
	s2 := New(
		config.Config{Host: "127.0.0.1", Port: 5050, DataDir: dataDir2, Version: "1.2.0"},
		store,
		netinfo.Info{PrimaryIP: "127.0.0.1"},
		Options{
			State:    st2,
			Security: sec2,
			Shares:   sh2,
		},
	)
	sec2.ConfigureOffice(true, true, "9753")
	st2.SetVaultDestination("/tmp/fallback-vault")
	s2.saveConfigState()

	loaded, ok, loadErr := persist.Load(dataDir2)
	if loadErr != nil || !ok {
		t.Fatalf("expected fallback config.json to persist and load cleanly: ok=%v err=%v", ok, loadErr)
	}
	if !loaded.OfficeSecurity.Enabled || !loaded.OfficeSecurity.RequireApproval {
		t.Fatalf("expected persisted officeSecurity, got %+v", loaded.OfficeSecurity)
	}
	if loaded.VaultDestination != "/tmp/fallback-vault" {
		t.Fatalf("expected persisted vaultDestination '/tmp/fallback-vault', got %q", loaded.VaultDestination)
	}
}
