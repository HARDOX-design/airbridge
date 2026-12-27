package httpapi

import (
	"bufio"
	"bytes"
	"crypto/rand"
	"crypto/sha1"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"mime/multipart"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/persist"
	"github.com/ursishant/airbridge/server-go/internal/share"
	"github.com/ursishant/airbridge/server-go/internal/state"
	"github.com/ursishant/airbridge/server-go/internal/tlscert"
	"github.com/ursishant/airbridge/server-go/internal/uploads"
)

func TestBugFixWSAuthOriginAndPINLeak(t *testing.T) {
	srv, _, _, sec := newPhase4TestServer(t)
	sec.ConfigureOffice(true, false, "4829")

	// 1. Unauthenticated WS peer must be rejected with 401.
	req, _ := http.NewRequest(http.MethodGet, srv.URL+"/ws?id=eve", nil)
	req.Header.Set("Connection", "Upgrade")
	req.Header.Set("Upgrade", "websocket")
	req.Header.Set("Sec-WebSocket-Version", "13")
	req.Header.Set("Sec-WebSocket-Key", "dGhlIHNhbXBsZSBub25jZQ==")
	req.Header.Set("X-Airbridge-Simulated-Peer", "1")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected unauthed WS rejected with 401, got %d", res.StatusCode)
	}

	// 2. Cross-origin WS upgrade must be rejected with 403.
	badOrigin, _ := http.NewRequest(http.MethodGet, srv.URL+"/ws?id=host", nil)
	badOrigin.Header.Set("Connection", "Upgrade")
	badOrigin.Header.Set("Upgrade", "websocket")
	badOrigin.Header.Set("Sec-WebSocket-Version", "13")
	badOrigin.Header.Set("Sec-WebSocket-Key", "dGhlIHNhbXBsZSBub25jZQ==")
	badOrigin.Header.Set("Origin", "https://evil.example")
	badRes, err := http.DefaultClient.Do(badOrigin)
	if err != nil {
		t.Fatal(err)
	}
	badRes.Body.Close()
	if badRes.StatusCode != http.StatusForbidden {
		t.Fatalf("expected cross-origin WS rejected with 403, got %d", badRes.StatusCode)
	}

	// 3. ConfigureOffice rotates SessionVersion on PIN change (and ignores invalid PIN).
	vBefore := sec.OfficeStatus().SessionVersion
	sec.ConfigureOffice(true, false, "abc")
	if sec.OfficeStatus().SessionVersion != vBefore {
		t.Fatalf("invalid PIN must not rotate SessionVersion")
	}
	sec.ConfigureOffice(true, false, "9911")
	if sec.OfficeStatus().SessionVersion != vBefore+1 {
		t.Fatalf("PIN change must rotate SessionVersion")
	}
}

func TestBugFixApprovalDenySessionSpoofAndKick(t *testing.T) {
	srv, _, _, sec := newPhase4TestServer(t)

	// Enable PIN + approval required.
	cfgRes, _ := http.Post(srv.URL+"/api/office/configure", "application/json", strings.NewReader(`{"enabled":true,"requireApproval":true,"pin":"4829"}`))
	cfgRes.Body.Close()

	// Alice submits PIN; unsigned x-airbridge-device-id is ignored and server assigns a fresh signed ID.
	vpAlice, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/office/verify-pin", strings.NewReader(`{"pin":"4829","name":"Alice"}`))
	vpAlice.Header.Set("Content-Type", "application/json")
	vpAlice.Header.Set("X-Airbridge-Simulated-Peer", "1")
	vpAlice.Header.Set("x-airbridge-device-id", "dev_alice")
	aliceRes, _ := http.DefaultClient.Do(vpAlice)
	aliceCookies := aliceRes.Cookies()
	var aliceBody map[string]any
	_ = json.NewDecoder(aliceRes.Body).Decode(&aliceBody)
	aliceRes.Body.Close()
	aliceID, _ := aliceBody["deviceId"].(string)
	if aliceRes.StatusCode != http.StatusAccepted || aliceBody["pendingApproval"] != true || aliceID == "" || aliceID == "dev_alice" {
		t.Fatalf("expected 202 with pendingApproval=true and fresh deviceId, got %d %v", aliceRes.StatusCode, aliceBody)
	}

	// Missing boolean on approve-device must return 400 (never silently approve).
	missRes, _ := http.Post(srv.URL+"/api/office/approve-device", "application/json", strings.NewReader(`{"deviceId":"`+aliceID+`"}`))
	missRes.Body.Close()
	if missRes.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 on missing approved boolean, got %d", missRes.StatusCode)
	}

	// Deny using frontend field name "approved": false.
	denyRes, _ := http.Post(srv.URL+"/api/office/approve-device", "application/json", strings.NewReader(`{"deviceId":"`+aliceID+`","approved":false}`))
	denyRes.Body.Close()
	if denyRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 deny, got %d", denyRes.StatusCode)
	}
	checkAlice, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/files", nil)
	checkAlice.Header.Set("X-Airbridge-Simulated-Peer", "1")
	for _, c := range aliceCookies {
		checkAlice.AddCookie(c)
	}
	caRes, _ := http.DefaultClient.Do(checkAlice)
	caRes.Body.Close()
	if caRes.StatusCode != http.StatusUnauthorized && caRes.StatusCode != http.StatusForbidden {
		t.Fatalf("denied peer must remain blocked, got %d", caRes.StatusCode)
	}

	// Approval-status reports denied=true and status="denied" when authenticated with signed cookies.
	stReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/office/approval-status", nil)
	stReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
	for _, c := range aliceCookies {
		stReq.AddCookie(c)
	}
	stRes, _ := http.DefaultClient.Do(stReq)
	var stBody map[string]any
	_ = json.NewDecoder(stRes.Body).Decode(&stBody)
	stRes.Body.Close()
	if stBody["status"] != "denied" || stBody["denied"] != true {
		t.Fatalf("expected status=denied, got %v", stBody)
	}

	// Approve Alice, then verify a spoofer claiming Alice's ID + PIN still gets blocked.
	vpAlice2, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/office/verify-pin", strings.NewReader(`{"pin":"4829","name":"Alice"}`))
	vpAlice2.Header.Set("Content-Type", "application/json")
	vpAlice2.Header.Set("X-Airbridge-Simulated-Peer", "1")
	for _, c := range aliceCookies {
		vpAlice2.AddCookie(c)
	}
	a2Res, _ := http.DefaultClient.Do(vpAlice2)
	a2Cookies := a2Res.Cookies()
	a2Res.Body.Close()
	appRes, _ := http.Post(srv.URL+"/api/office/approve-device", "application/json", strings.NewReader(`{"deviceId":"`+aliceID+`","approved":true}`))
	appRes.Body.Close()

	spoof, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/office/verify-pin", strings.NewReader(`{"pin":"4829","name":"Eve"}`))
	spoof.Header.Set("Content-Type", "application/json")
	spoof.Header.Set("X-Airbridge-Simulated-Peer", "1")
	spoof.Header.Set("x-airbridge-device-id", aliceID)
	spRes, _ := http.DefaultClient.Do(spoof)
	spCookies := spRes.Cookies()
	spRes.Body.Close()
	spCheck, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/files", nil)
	spCheck.Header.Set("X-Airbridge-Simulated-Peer", "1")
	for _, c := range spCookies {
		spCheck.AddCookie(c)
	}
	scRes, _ := http.DefaultClient.Do(spCheck)
	scRes.Body.Close()
	if scRes.StatusCode == http.StatusOK {
		t.Fatalf("spoofer reusing approved deviceId must NOT bypass host approval")
	}

	// Kick revokes Bob even when requireApproval is turned off.
	_ = a2Cookies
	sec.ConfigureOffice(true, false, "4829")
	vpBob, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/office/verify-pin", strings.NewReader(`{"pin":"4829","name":"Bob"}`))
	vpBob.Header.Set("Content-Type", "application/json")
	vpBob.Header.Set("X-Airbridge-Simulated-Peer", "1")
	bobRes, _ := http.DefaultClient.Do(vpBob)
	bobCookies := bobRes.Cookies()
	var bobBody map[string]any
	_ = json.NewDecoder(bobRes.Body).Decode(&bobBody)
	bobRes.Body.Close()
	bobID, _ := bobBody["deviceId"].(string)

	kRes, _ := http.Post(srv.URL+"/api/office/kick-device", "application/json", strings.NewReader(`{"deviceId":"`+bobID+`"}`))
	kRes.Body.Close()
	bobCheck, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/files", nil)
	bobCheck.Header.Set("X-Airbridge-Simulated-Peer", "1")
	for _, c := range bobCookies {
		bobCheck.AddCookie(c)
	}
	bcRes, _ := http.DefaultClient.Do(bobCheck)
	bcRes.Body.Close()
	if bcRes.StatusCode != http.StatusUnauthorized {
		t.Fatalf("kicked peer must get 401 even without requireApproval, got %d", bcRes.StatusCode)
	}
}

func TestBugFixPrivateChatPersistDotfileOverflowAndShareQuota(t *testing.T) {
	srv, upDir, dataDir, _ := newPhase4TestServer(t)

	// 1. Private 1:1 chat preserved via AllChatHistory() in savePersistentState().
	st := state.New()
	st.AddChatMessage(state.ChatMessage{ID: "m1", Text: "secret dm", From: "Alice", FromID: "a", TargetID: "b", TargetName: "Bob"})
	if err := persist.Save(dataDir, persist.Snapshot{Chat: st.AllChatHistory()}); err != nil {
		t.Fatal(err)
	}
	snap, ok, err := persist.Load(dataDir)
	if err != nil || !ok || len(snap.Chat) != 1 || snap.Chat[0].TargetID != "b" {
		t.Fatalf("private chat dropped during persist: ok=%v err=%v chat=%+v", ok, err, snap.Chat)
	}

	// 2. Leading-space dotfile trick (" .env") must NOT create ".env".
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	_ = mw.WriteField("paths", `[" .env"]`)
	fw, _ := mw.CreateFormFile("files", " .env")
	_, _ = io.WriteString(fw, "SECRET=1")
	_ = mw.Close()
	upReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/upload", &buf)
	upReq.Header.Set("Content-Type", mw.FormDataContentType())
	upRes, _ := http.DefaultClient.Do(upReq)
	upRes.Body.Close()
	if _, err := os.Stat(filepath.Join(upDir, ".env")); err == nil {
		t.Fatalf("hidden .env was created via leading-space bypass")
	}

	// 3. Preflight integer overflow returns 507.
	halfMax := int64(math.MaxInt64/2) + 100
	ovBody := fmt.Sprintf(`{"sender":"Eve","files":[{"relativePath":"a.bin","size":%d},{"relativePath":"b.bin","size":%d}]}`, halfMax, halfMax)
	ovRes, _ := http.Post(srv.URL+"/api/upload-preflight", "application/json", strings.NewReader(ovBody))
	ovRes.Body.Close()
	if ovRes.StatusCode != http.StatusInsufficientStorage {
		t.Fatalf("expected 507 on integer overflow preflight, got %d", ovRes.StatusCode)
	}

	// 4. Missing file does NOT burn single-use share link quota; verify returns verified=true; x-airbridge-share-access works.
	filePath := filepath.Join(upDir, "once.txt")
	_ = os.WriteFile(filePath, []byte("ONCE"), 0o644)
	cr, _ := http.Post(srv.URL+"/api/share-links", "application/json", strings.NewReader(`{"path":"once.txt","pin":"1234","singleUse":true}`))
	var created map[string]any
	_ = json.NewDecoder(cr.Body).Decode(&created)
	cr.Body.Close()
	tok, _ := created["token"].(string)
	if tok == "" || created["requirePin"] != true {
		t.Fatalf("expected top-level token and requirePin=true, got %v", created)
	}
	vr, _ := http.Post(srv.URL+"/api/share/"+tok+"/verify", "application/json", strings.NewReader(`{"pin":"1234"}`))
	var vBody map[string]any
	_ = json.NewDecoder(vr.Body).Decode(&vBody)
	vr.Body.Close()
	if vBody["verified"] != true {
		t.Fatalf("expected verified=true, got %v", vBody)
	}
	accessTok, _ := vBody["accessToken"].(string)

	_ = os.Remove(filePath)
	missDL, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/share/"+tok+"/download", nil)
	missDL.Header.Set("x-airbridge-share-access", accessTok)
	mr, _ := http.DefaultClient.Do(missDL)
	mr.Body.Close()
	if mr.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 when file missing, got %d", mr.StatusCode)
	}

	// Restore file: single-use quota must still be intact -> 200 OK.
	_ = os.WriteFile(filePath, []byte("ONCE"), 0o644)
	okDL, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/share/"+tok+"/download", nil)
	okDL.Header.Set("x-airbridge-share-access", accessTok)
	or, _ := http.DefaultClient.Do(okDL)
	or.Body.Close()
	if or.StatusCode != http.StatusOK {
		t.Fatalf("quota was burned by missing file; expected 200, got %d", or.StatusCode)
	}

	// 5. Parallel upload ownership check rejects empty ownerID when owned by another verified device.
	infoRes, _ := http.Get(srv.URL + "/api/info")
	ownerCookies := infoRes.Cookies()
	infoRes.Body.Close()

	var cbuf bytes.Buffer
	cw := multipart.NewWriter(&cbuf)
	_ = cw.WriteField("fileId", "owned_xfer_1")
	_ = cw.WriteField("filename", "owned.bin")
	_ = cw.WriteField("chunkIndex", "0")
	_ = cw.WriteField("totalChunks", "2")
	cfw, _ := cw.CreateFormFile("chunk", "owned.bin")
	_, _ = io.WriteString(cfw, "part0")
	_ = cw.Close()
	cReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/upload-parallel", &cbuf)
	cReq.Header.Set("Content-Type", cw.FormDataContentType())
	for _, c := range ownerCookies {
		cReq.AddCookie(c)
	}
	cRes, _ := http.DefaultClient.Do(cReq)
	cRes.Body.Close()

	abReq, _ := http.NewRequest(http.MethodDelete, srv.URL+"/api/upload-parallel/owned_xfer_1", nil)
	abRes, _ := http.DefaultClient.Do(abReq)
	abRes.Body.Close()
	if abRes.StatusCode != http.StatusForbidden {
		t.Fatalf("empty ownerID must be forbidden from aborting another device's upload, got %d", abRes.StatusCode)
	}
	_ = uploads.ErrForbidden
	_ = share.ErrNotFound
}

func TestBugFixShareLinkRecordPatchAndTLSCertSANRefresh(t *testing.T) {
	srv, upDir, dataDir, _ := newPhase4TestServer(t)
	_ = os.WriteFile(filepath.Join(upDir, "report.pdf"), []byte("%PDF-1.4"), 0o644)

	// 1. Create with UI payload shape: requirePin=true (no pin string), expiresIn="1h".
	cr, _ := http.Post(srv.URL+"/api/share-links", "application/json", strings.NewReader(`{"mode":"send","path":"report.pdf","expiresIn":"1h","requirePin":true,"singleUse":true,"autoAccept":true}`))
	var created map[string]any
	_ = json.NewDecoder(cr.Body).Decode(&created)
	cr.Body.Close()
	if cr.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 create, got %d: %v", cr.StatusCode, created)
	}
	id, _ := created["id"].(string)
	tok, _ := created["token"].(string)
	pin, _ := created["pin"].(string)
	if created["sharePath"] != "/share/"+tok || created["mode"] != "send" || created["expiresIn"] != "1h" || len(pin) != 4 {
		t.Fatalf("unexpected ShareLinkRecord: %v", created)
	}
	items, _ := created["items"].([]any)
	if len(items) != 1 {
		t.Fatalf("expected 1 item, got %v", created["items"])
	}

	// 2. PATCH updates expiresIn, maxDownloads, singleUse, and regeneratePin.
	pReq, _ := http.NewRequest(http.MethodPatch, srv.URL+"/api/share-links/"+id, strings.NewReader(`{"expiresIn":"24h","maxDownloads":3,"singleUse":false,"regeneratePin":true}`))
	pReq.Header.Set("Content-Type", "application/json")
	pRes, _ := http.DefaultClient.Do(pReq)
	var patched map[string]any
	_ = json.NewDecoder(pRes.Body).Decode(&patched)
	pRes.Body.Close()
	if pRes.StatusCode != http.StatusOK || patched["expiresIn"] != "24h" || patched["maxDownloads"] != float64(3) || patched["singleUse"] != false {
		t.Fatalf("unexpected PATCH response: %d %v", pRes.StatusCode, patched)
	}
	newPin, _ := patched["pin"].(string)
	if len(newPin) != 4 {
		t.Fatalf("expected regenerated 4-digit pin, got %q", newPin)
	}

	// 3. Public /meta reports verified=false before PIN, verified=true with access header.
	mRes, _ := http.Get(srv.URL + "/api/share/" + tok + "/meta")
	var meta1 map[string]any
	_ = json.NewDecoder(mRes.Body).Decode(&meta1)
	mRes.Body.Close()
	if meta1["requirePin"] != true || meta1["verified"] != false || meta1["mode"] != "send" {
		t.Fatalf("unexpected unverified meta: %v", meta1)
	}
	vRes, _ := http.Post(srv.URL+"/api/share/"+tok+"/verify", "application/json", strings.NewReader(`{"pin":"`+newPin+`"}`))
	var vBody map[string]any
	_ = json.NewDecoder(vRes.Body).Decode(&vBody)
	vRes.Body.Close()
	acc, _ := vBody["accessToken"].(string)
	mReq2, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/share/"+tok+"/meta", nil)
	mReq2.Header.Set("x-airbridge-share-access", acc)
	mRes2, _ := http.DefaultClient.Do(mReq2)
	var meta2 map[string]any
	_ = json.NewDecoder(mRes2.Body).Decode(&meta2)
	mRes2.Body.Close()
	if meta2["verified"] != true {
		t.Fatalf("expected verified=true with access token, got %v", meta2)
	}

	// 4. tlscert regenerates cert when LAN IP changes (missing from cached SANs).
	b1, err := tlscert.LoadOrCreate(dataDir, "Mac", []string{"192.168.1.10"})
	if err != nil {
		t.Fatal(err)
	}
	b2, err := tlscert.LoadOrCreate(dataDir, "Mac", []string{"192.168.1.10"})
	if err != nil || b1.Fingerprint != b2.Fingerprint {
		t.Fatalf("expected cached cert reused for same IP, err=%v", err)
	}
	b3, err := tlscert.LoadOrCreate(dataDir, "Mac", []string{"192.168.1.41"})
	if err != nil || b3.Fingerprint == b1.Fingerprint {
		t.Fatalf("expected cert regenerated for new LAN IP, err=%v", err)
	}
}

func dialTestWSWithHeaders(t *testing.T, serverURL, query string, headers map[string]string) *testWSClient {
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

	var req strings.Builder
	fmt.Fprintf(&req, "GET /%s HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n", query, u.Host, key)
	for k, v := range headers {
		fmt.Fprintf(&req, "%s: %s\r\n", k, v)
	}
	req.WriteString("\r\n")
	if _, err := conn.Write([]byte(req.String())); err != nil {
		t.Fatal(err)
	}
	br := bufio.NewReader(conn)
	resp, err := http.ReadResponse(br, nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusSwitchingProtocols {
		t.Fatalf("expected 101, got %d", resp.StatusCode)
	}
	h := sha1.New()
	_, _ = io.WriteString(h, key+"258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
	wantAccept := base64.StdEncoding.EncodeToString(h.Sum(nil))
	if got := resp.Header.Get("Sec-WebSocket-Accept"); got != wantAccept {
		t.Fatalf("bad accept header: got %q want %q", got, wantAccept)
	}
	t.Cleanup(func() { _ = conn.Close() })
	return &testWSClient{conn: conn, br: br}
}

func readTestWSFrame(c *testWSClient, timeout time.Duration) (byte, []byte, error) {
	_ = c.conn.SetReadDeadline(time.Now().Add(timeout))
	var hdr [2]byte
	if _, err := io.ReadFull(c.br, hdr[:]); err != nil {
		return 0, nil, err
	}
	opcode := hdr[0] & 0x0F
	l := uint64(hdr[1] & 0x7F)
	switch l {
	case 126:
		var ext [2]byte
		if _, err := io.ReadFull(c.br, ext[:]); err != nil {
			return opcode, nil, err
		}
		l = uint64(binary.BigEndian.Uint16(ext[:]))
	case 127:
		var ext [8]byte
		if _, err := io.ReadFull(c.br, ext[:]); err != nil {
			return opcode, nil, err
		}
		l = binary.BigEndian.Uint64(ext[:])
	}
	payload := make([]byte, int(l))
	if _, err := io.ReadFull(c.br, payload); err != nil {
		return opcode, nil, err
	}
	return opcode, payload, nil
}

func tryWriteTestWSJSON(c *testWSClient, v any) error {
	payload, err := json.Marshal(v)
	if err != nil {
		return err
	}
	var hdr [10]byte
	hdr[0] = 0x81 // FIN + Text
	n := 2
	switch {
	case len(payload) < 126:
		hdr[1] = 0x80 | byte(len(payload))
	case len(payload) <= 65535:
		hdr[1] = 0x80 | 126
		binary.BigEndian.PutUint16(hdr[2:4], uint16(len(payload)))
		n = 4
	default:
		hdr[1] = 0x80 | 127
		binary.BigEndian.PutUint64(hdr[2:10], uint64(len(payload)))
		n = 10
	}
	var mask [4]byte
	_, _ = rand.Read(mask[:])
	masked := make([]byte, len(payload))
	for i := range payload {
		masked[i] = payload[i] ^ mask[i%4]
	}
	if _, err := c.conn.Write(hdr[:n]); err != nil {
		return err
	}
	if _, err := c.conn.Write(mask[:]); err != nil {
		return err
	}
	_, err = c.conn.Write(masked)
	return err
}

func assertPeerEvictedWithoutCanary(t *testing.T, peerWS *testWSClient, canary string) {
	t.Helper()
	sawSecurityUpdate := false
	closed := false
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		opcode, payload, err := readTestWSFrame(peerWS, 500*time.Millisecond)
		if err != nil {
			closed = true
			break
		}
		if opcode == 0x8 {
			closed = true
			if len(payload) >= 2 {
				code := binary.BigEndian.Uint16(payload[:2])
				if code != 4001 {
					t.Fatalf("expected close code 4001, got %d (%q)", code, string(payload[2:]))
				}
			}
			break
		}
		if opcode == 0x1 {
			if strings.Contains(string(payload), canary) {
				t.Fatalf("evicted peer received post-lockdown canary %q: %s", canary, string(payload))
			}
			var msg map[string]any
			if json.Unmarshal(payload, &msg) == nil && msg["type"] == "office_security_updated" {
				sawSecurityUpdate = true
				if off, ok := msg["officeSecurity"].(map[string]any); ok {
					if pin, _ := off["pin"].(string); pin != "" {
						t.Fatalf("peer office_security_updated leaked PIN %q", pin)
					}
				}
			}
		}
	}
	if !closed {
		t.Fatalf("expected non-host peer WebSocket to close after office security change")
	}
	if !sawSecurityUpdate {
		t.Fatalf("expected peer to receive office_security_updated before close")
	}
}

func TestBugFixDisconnectNonHostWSOnOfficeSecurityChange(t *testing.T) {
	srv, _, _, _ := newPhase4TestServer(t)

	// 1. Connect loopback host WS and non-host peer WS before lockdown.
	hostWS := dialTestWSWithHeaders(t, srv.URL, "ws?id=host1", nil)
	hostWS.waitForType(t, "init")

	peerWS := dialTestWSWithHeaders(t, srv.URL, "ws?id=peer1", map[string]string{
		"X-Airbridge-Simulated-Peer": "1",
	})
	peerWS.waitForType(t, "init")

	// 2. Host enables Office Security (PIN + approval required).
	cfgRes, err := http.Post(srv.URL+"/api/office/configure", "application/json", strings.NewReader(`{"enabled":true,"requireApproval":true,"pin":"4829"}`))
	if err != nil {
		t.Fatal(err)
	}
	cfgRes.Body.Close()
	if cfgRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 configure, got %d", cfgRes.StatusCode)
	}

	// 3. Host broadcasts a post-lockdown clipboard canary.
	const clipCanary = "CANARY_POST_LOCKDOWN_CLIP_9042"
	clipRes, err := http.Post(srv.URL+"/api/clipboard", "application/json", strings.NewReader(`{"text":"`+clipCanary+`","from":"Host"}`))
	if err != nil {
		t.Fatal(err)
	}
	clipRes.Body.Close()
	if clipRes.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 clipboard, got %d", clipRes.StatusCode)
	}

	// 4. Peer WS must receive office_security_updated (sanitized) and close without seeing the canary.
	assertPeerEvictedWithoutCanary(t, peerWS, clipCanary)

	// 5. Evicted peer cannot inject send_message frames into chat history.
	const chatCanary = "CANARY_UNAUTH_PEER_CHAT_9042"
	_ = tryWriteTestWSJSON(peerWS, map[string]any{
		"type":    "send_message",
		"payload": map[string]any{"text": chatCanary, "from": "Peer"},
	})
	time.Sleep(50 * time.Millisecond)
	chatRes, err := http.Get(srv.URL + "/api/chat")
	if err != nil {
		t.Fatal(err)
	}
	chatRaw, _ := io.ReadAll(chatRes.Body)
	chatRes.Body.Close()
	if strings.Contains(string(chatRaw), chatCanary) {
		t.Fatalf("evicted peer injected chat message %q into history: %s", chatCanary, string(chatRaw))
	}

	// 6. Loopback host WS stays connected and receives both office_security_updated and clipboard_sync.
	hostSecMsg := hostWS.waitForType(t, "office_security_updated")
	if off, ok := hostSecMsg["officeSecurity"].(map[string]any); !ok || off["pin"] != "4829" {
		t.Fatalf("expected host office_security_updated with pin=4829, got %v", hostSecMsg)
	}
	hostClipMsg := hostWS.waitForType(t, "clipboard_sync")
	if payload, ok := hostClipMsg["payload"].(map[string]any); !ok || payload["text"] != clipCanary {
		t.Fatalf("expected host to receive post-lockdown clipboard_sync, got %v", hostClipMsg)
	}

	// 7. Authenticated non-host peer is also evicted when Room PIN is rotated.
	cfgRes2, err := http.Post(srv.URL+"/api/office/configure", "application/json", strings.NewReader(`{"enabled":true,"requireApproval":false,"pin":"4829"}`))
	if err != nil {
		t.Fatal(err)
	}
	cfgRes2.Body.Close()

	vpReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/office/verify-pin", strings.NewReader(`{"pin":"4829","name":"Peer2"}`))
	vpReq.Header.Set("Content-Type", "application/json")
	vpReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
	vpReq.Header.Set("x-airbridge-device-id", "dev_peer2")
	vpRes, err := http.DefaultClient.Do(vpReq)
	if err != nil {
		t.Fatal(err)
	}
	var cookiePairs []string
	for _, c := range vpRes.Cookies() {
		cookiePairs = append(cookiePairs, c.Name+"="+c.Value)
	}
	vpRes.Body.Close()
	if vpRes.StatusCode != http.StatusOK || len(cookiePairs) == 0 {
		t.Fatalf("expected 200 verify-pin with cookies, got %d cookies=%d", vpRes.StatusCode, len(cookiePairs))
	}

	peerWS2 := dialTestWSWithHeaders(t, srv.URL, "ws?id=dev_peer2", map[string]string{
		"X-Airbridge-Simulated-Peer": "1",
		"Cookie":                     strings.Join(cookiePairs, "; "),
	})
	peerWS2.waitForType(t, "init")

	rotRes, err := http.Post(srv.URL+"/api/office/configure", "application/json", strings.NewReader(`{"enabled":true,"requireApproval":false,"pin":"7315"}`))
	if err != nil {
		t.Fatal(err)
	}
	rotRes.Body.Close()

	const rotCanary = "CANARY_POST_ROTATION_CLIP_9042"
	rotClipRes, err := http.Post(srv.URL+"/api/clipboard", "application/json", strings.NewReader(`{"text":"`+rotCanary+`","from":"Host"}`))
	if err != nil {
		t.Fatal(err)
	}
	rotClipRes.Body.Close()

	assertPeerEvictedWithoutCanary(t, peerWS2, rotCanary)
	hostRotClip := hostWS.waitForType(t, "clipboard_sync")
	if payload, ok := hostRotClip["payload"].(map[string]any); !ok || payload["text"] != rotCanary {
		t.Fatalf("expected host to receive post-rotation clipboard_sync, got %v", hostRotClip)
	}

	// 8. Disabling Office Security does NOT disconnect existing non-host peers.
	vpReq3, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/office/verify-pin", strings.NewReader(`{"pin":"7315","name":"Peer3"}`))
	vpReq3.Header.Set("Content-Type", "application/json")
	vpReq3.Header.Set("X-Airbridge-Simulated-Peer", "1")
	vpReq3.Header.Set("x-airbridge-device-id", "dev_peer3")
	vpRes3, err := http.DefaultClient.Do(vpReq3)
	if err != nil {
		t.Fatal(err)
	}
	var cookiePairs3 []string
	for _, c := range vpRes3.Cookies() {
		cookiePairs3 = append(cookiePairs3, c.Name+"="+c.Value)
	}
	vpRes3.Body.Close()

	peerWS3 := dialTestWSWithHeaders(t, srv.URL, "ws?id=dev_peer3", map[string]string{
		"X-Airbridge-Simulated-Peer": "1",
		"Cookie":                     strings.Join(cookiePairs3, "; "),
	})
	peerWS3.waitForType(t, "init")

	disRes, err := http.Post(srv.URL+"/api/office/configure", "application/json", strings.NewReader(`{"enabled":false,"requireApproval":false,"pin":"7315"}`))
	if err != nil {
		t.Fatal(err)
	}
	disRes.Body.Close()

	const afterDisableClip = "POST_DISABLE_CLIP_OK"
	disClipRes, err := http.Post(srv.URL+"/api/clipboard", "application/json", strings.NewReader(`{"text":"`+afterDisableClip+`","from":"Host"}`))
	if err != nil {
		t.Fatal(err)
	}
	disClipRes.Body.Close()

	peerWS3.waitForType(t, "office_security_updated")
	peerClip := peerWS3.waitForType(t, "clipboard_sync")
	if payload, ok := peerClip["payload"].(map[string]any); !ok || payload["text"] != afterDisableClip {
		t.Fatalf("expected peer to remain connected when Office Security is disabled, got %v", peerClip)
	}
}
