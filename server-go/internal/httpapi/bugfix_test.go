package httpapi

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"mime/multipart"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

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
