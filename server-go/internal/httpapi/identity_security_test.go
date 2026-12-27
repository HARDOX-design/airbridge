package httpapi

import (
	"bytes"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/directpipe"
	"github.com/ursishant/airbridge/server-go/internal/security"
	"github.com/ursishant/airbridge/server-go/internal/state"
)

func bootstrapPeerIdentity(t *testing.T, baseURL string) (string, string, []*http.Cookie) {
	t.Helper()
	req, _ := http.NewRequest(http.MethodGet, baseURL+"/api/info", nil)
	req.Header.Set("X-Airbridge-Simulated-Peer", "1")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/info expected 200, got %d", res.StatusCode)
	}
	var out struct {
		DeviceID    string `json:"deviceId"`
		DeviceToken string `json:"deviceToken"`
	}
	if err := json.NewDecoder(res.Body).Decode(&out); err != nil {
		t.Fatal(err)
	}
	cookies := res.Cookies()
	if out.DeviceID == "" || out.DeviceToken == "" {
		t.Fatalf("expected deviceId and deviceToken from /api/info, got %+v", out)
	}
	var foundDeviceCookie bool
	for _, c := range cookies {
		if c.Name == security.DeviceCookieName && c.HttpOnly && c.Value != "" {
			foundDeviceCookie = true
		}
	}
	if !foundDeviceCookie {
		t.Fatalf("expected HttpOnly %s cookie from /api/info, got %v", security.DeviceCookieName, cookies)
	}
	return out.DeviceID, out.DeviceToken, cookies
}

func TestSignedIdentityBlocksChatDMAndClipboardSpoofing(t *testing.T) {
	srv := newPhase2TestServer(t)

	aliceID, _, aliceCookies := bootstrapPeerIdentity(t, srv.URL)
	bobID, _, bobCookies := bootstrapPeerIdentity(t, srv.URL)

	aliceWS := dialTestWSWithCookies(t, srv.URL, "?name=Alice", aliceCookies)
	bobWS := dialTestWSWithCookies(t, srv.URL, "?name=Bob", bobCookies)
	if id := aliceWS.waitForType(t, "init")["clientId"]; id != aliceID {
		t.Fatalf("alice WS clientId mismatch: got %v want %s", id, aliceID)
	}
	if id := bobWS.waitForType(t, "init")["clientId"]; id != bobID {
		t.Fatalf("bob WS clientId mismatch: got %v want %s", id, bobID)
	}

	const dmCanary = "TOP-SECRET-DM-CANARY-98765"
	aliceWS.writeJSON(t, map[string]any{
		"type":    "send_message",
		"payload": map[string]any{"id": "dm-canary", "text": dmCanary, "targetId": bobID},
	})
	bobWS.waitForType(t, "chat_message")

	// Probe 1: Spoofing query param deviceId, id, X-Device-Id, or x-airbridge-device-id without signed token must NOT leak DM.
	spoofReqs := []*http.Request{
		func() *http.Request {
			r, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/chat?deviceId="+bobID, nil)
			r.Header.Set("X-Airbridge-Simulated-Peer", "1")
			return r
		}(),
		func() *http.Request {
			r, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/chat?id="+bobID, nil)
			r.Header.Set("X-Airbridge-Simulated-Peer", "1")
			return r
		}(),
		func() *http.Request {
			r, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/chat", nil)
			r.Header.Set("X-Airbridge-Simulated-Peer", "1")
			r.Header.Set("X-Device-Id", bobID)
			return r
		}(),
		func() *http.Request {
			r, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/chat", nil)
			r.Header.Set("X-Airbridge-Simulated-Peer", "1")
			r.Header.Set("x-airbridge-device-id", bobID)
			return r
		}(),
	}
	for i, req := range spoofReqs {
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(res.Body)
		res.Body.Close()
		if strings.Contains(string(body), dmCanary) {
			t.Fatalf("probe %d leaked private DM to unverified caller: %s", i, string(body))
		}
	}

	// Legitimate Bob with signed cookie sees the DM.
	bobReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/chat", nil)
	bobReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
	for _, c := range bobCookies {
		bobReq.AddCookie(c)
	}
	bobRes, _ := http.DefaultClient.Do(bobReq)
	bobBody, _ := io.ReadAll(bobRes.Body)
	bobRes.Body.Close()
	if !strings.Contains(string(bobBody), dmCanary) {
		t.Fatalf("legitimate bob should see DM, got %s", string(bobBody))
	}

	// Probe 2: Alice adds a clipboard item; attacker spoofing X-Device-Id: aliceID gets 403.
	addReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/clipboard", strings.NewReader(`{"text":"alice secret clip","from":"Alice"}`))
	addReq.Header.Set("Content-Type", "application/json")
	addReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
	for _, c := range aliceCookies {
		addReq.AddCookie(c)
	}
	addRes, err := http.DefaultClient.Do(addReq)
	if err != nil {
		t.Fatal(err)
	}
	var added struct {
		Item state.ClipboardItem `json:"item"`
	}
	_ = json.NewDecoder(addRes.Body).Decode(&added)
	addRes.Body.Close()
	if addRes.StatusCode != http.StatusCreated || added.Item.FromID != aliceID {
		t.Fatalf("expected 201 clip owned by %s, got %d %+v", aliceID, addRes.StatusCode, added.Item)
	}

	delSpoof, _ := http.NewRequest(http.MethodDelete, srv.URL+"/api/clipboard/"+added.Item.ID, nil)
	delSpoof.Header.Set("X-Airbridge-Simulated-Peer", "1")
	delSpoof.Header.Set("X-Device-Id", aliceID)
	delSpoof.Header.Set("x-airbridge-device-id", aliceID)
	dsRes, _ := http.DefaultClient.Do(delSpoof)
	dsRes.Body.Close()
	if dsRes.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for spoofed clipboard delete, got %d", dsRes.StatusCode)
	}

	// Alice deletes her own clip with signed cookie -> 200.
	delOwn, _ := http.NewRequest(http.MethodDelete, srv.URL+"/api/clipboard/"+added.Item.ID, nil)
	delOwn.Header.Set("X-Airbridge-Simulated-Peer", "1")
	for _, c := range aliceCookies {
		delOwn.AddCookie(c)
	}
	doRes, _ := http.DefaultClient.Do(delOwn)
	doRes.Body.Close()
	if doRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for owner clipboard delete, got %d", doRes.StatusCode)
	}
}

func TestOfficeAuthNeverSignsCallerSuppliedIDAndSessionWinsOverHeaders(t *testing.T) {
	srv, _, _, sec := newPhase4TestServer(t)
	sec.ConfigureOffice(true, false, "4829")

	// 1. POST /api/office/verify-pin with unsigned X-Device-Id: victim must mint a fresh ID, never "victim".
	vpReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/office/verify-pin", strings.NewReader(`{"pin":"4829","name":"Peer"}`))
	vpReq.Header.Set("Content-Type", "application/json")
	vpReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
	vpReq.Header.Set("X-Device-Id", "victim")
	vpRes, err := http.DefaultClient.Do(vpReq)
	if err != nil {
		t.Fatal(err)
	}
	var vpBody struct {
		DeviceID string `json:"deviceId"`
		Token    string `json:"token"`
	}
	_ = json.NewDecoder(vpRes.Body).Decode(&vpBody)
	vpCookies := vpRes.Cookies()
	vpRes.Body.Close()
	if vpRes.StatusCode != http.StatusOK || vpBody.DeviceID == "" || vpBody.DeviceID == "victim" {
		t.Fatalf("verify-pin must ignore unsigned X-Device-Id=victim, got %d deviceId=%q", vpRes.StatusCode, vpBody.DeviceID)
	}

	// 2. POST /api/office/redeem-code with unsigned X-Device-Id: victim must also mint a fresh ID.
	codeRes := doHostJSON(t, http.MethodPost, srv.URL+"/api/office/pairing-code", sec.HostSecret(), "")
	var codeOut struct {
		Code string `json:"code"`
	}
	_ = json.NewDecoder(codeRes.Body).Decode(&codeOut)
	codeRes.Body.Close()

	rdReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/office/redeem-code", strings.NewReader(`{"code":"`+codeOut.Code+`"}`))
	rdReq.Header.Set("Content-Type", "application/json")
	rdReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
	rdReq.Header.Set("X-Device-Id", "victim")
	rdRes, _ := http.DefaultClient.Do(rdReq)
	var rdBody struct {
		DeviceID string `json:"deviceId"`
	}
	_ = json.NewDecoder(rdRes.Body).Decode(&rdBody)
	rdRes.Body.Close()
	if rdRes.StatusCode != http.StatusOK || rdBody.DeviceID == "" || rdBody.DeviceID == "victim" {
		t.Fatalf("redeem-code must ignore unsigned X-Device-Id=victim, got %d deviceId=%q", rdRes.StatusCode, rdBody.DeviceID)
	}

	// 3. Authenticated peer omitting airbridge_device cookie (sending only session cookie + spoofed X-Device-Id)
	// must resolve to session's tokDev, never the spoofed header.
	var sessionCookie *http.Cookie
	for _, c := range vpCookies {
		if c.Name == security.SessionCookieName {
			sessionCookie = c
		}
	}
	if sessionCookie == nil {
		t.Fatal("expected airbridge_session cookie from verify-pin")
	}

	clipReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/clipboard", strings.NewReader(`{"text":"session bound","from":"Peer"}`))
	clipReq.Header.Set("Content-Type", "application/json")
	clipReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
	clipReq.Header.Set("X-Device-Id", "victim")
	clipReq.AddCookie(sessionCookie)
	clipRes, _ := http.DefaultClient.Do(clipReq)
	var clipOut struct {
		Item state.ClipboardItem `json:"item"`
	}
	_ = json.NewDecoder(clipRes.Body).Decode(&clipOut)
	clipRes.Body.Close()
	if clipRes.StatusCode != http.StatusCreated || clipOut.Item.FromID != vpBody.DeviceID {
		t.Fatalf("expected clip FromID=%q from session token, got %d FromID=%q", vpBody.DeviceID, clipRes.StatusCode, clipOut.Item.FromID)
	}

	// 4. Even if another valid airbridge_device cookie is presented alongside the session cookie,
	// session tokDev takes precedence.
	otherDevCookie := &http.Cookie{Name: security.DeviceCookieName, Value: sec.SignDeviceToken("dev_other")}
	clipReq2, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/clipboard", strings.NewReader(`{"text":"session precedence","from":"Peer"}`))
	clipReq2.Header.Set("Content-Type", "application/json")
	clipReq2.Header.Set("X-Airbridge-Simulated-Peer", "1")
	clipReq2.AddCookie(sessionCookie)
	clipReq2.AddCookie(otherDevCookie)
	clipRes2, _ := http.DefaultClient.Do(clipReq2)
	var clipOut2 struct {
		Item state.ClipboardItem `json:"item"`
	}
	_ = json.NewDecoder(clipRes2.Body).Decode(&clipOut2)
	clipRes2.Body.Close()
	if clipRes2.StatusCode != http.StatusCreated || clipOut2.Item.FromID != vpBody.DeviceID {
		t.Fatalf("expected session tokDev %q to take precedence over device cookie, got %q", vpBody.DeviceID, clipOut2.Item.FromID)
	}
}

func TestDirectDropAndParallelUploadsRejectImpersonationAndKeepSignedDownloadToken(t *testing.T) {
	srv, _ := newDirectTestServer(t)

	aliceID, _, aliceCookies := bootstrapPeerIdentity(t, srv.URL)
	bobID, _, bobCookies := bootstrapPeerIdentity(t, srv.URL)

	bobWS := dialTestWSWithCookies(t, srv.URL, "?name=Bob", bobCookies)
	if id := bobWS.waitForType(t, "init")["clientId"]; id != bobID {
		t.Fatalf("bob WS id mismatch: got %v want %s", id, bobID)
	}

	// Unverified peer cannot create Direct Drop offer even with spoofed X-Device-Id.
	unauthOffer, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/direct-pipe/offer", strings.NewReader(`{"targetId":"`+bobID+`","filename":"a.txt","size":5}`))
	unauthOffer.Header.Set("Content-Type", "application/json")
	unauthOffer.Header.Set("X-Airbridge-Simulated-Peer", "1")
	unauthOffer.Header.Set("X-Device-Id", aliceID)
	uoRes, _ := http.DefaultClient.Do(unauthOffer)
	uoRes.Body.Close()
	if uoRes.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for unverified direct-pipe offer, got %d", uoRes.StatusCode)
	}

	// Verified Alice creates offer for Bob.
	payload := []byte("DIRECT-DROP-OK")
	offerReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/direct-pipe/offer", strings.NewReader(
		`{"targetId":"`+bobID+`","filename":"ok.txt","size":`+jsonNum(len(payload))+`,"senderName":"Alice"}`,
	))
	offerReq.Header.Set("Content-Type", "application/json")
	offerReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
	for _, c := range aliceCookies {
		offerReq.AddCookie(c)
	}
	offerRes, _ := http.DefaultClient.Do(offerReq)
	var offerOut struct {
		Offer         directpipe.Offer `json:"offer"`
		DownloadToken string           `json:"downloadToken"`
	}
	_ = json.NewDecoder(offerRes.Body).Decode(&offerOut)
	offerRes.Body.Close()
	if offerRes.StatusCode != http.StatusCreated || offerOut.Offer.PipeID == "" || offerOut.DownloadToken == "" {
		t.Fatalf("expected 201 offer + downloadToken, got %d %+v", offerRes.StatusCode, offerOut)
	}
	pipeID := offerOut.Offer.PipeID

	// Spoofed upload, download, and decline using unsigned headers must all return 403.
	spoofUp, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/direct-pipe/"+pipeID+"/upload", bytes.NewReader(payload))
	spoofUp.Header.Set("X-Airbridge-Simulated-Peer", "1")
	spoofUp.Header.Set("X-Device-Id", aliceID)
	suRes, _ := http.DefaultClient.Do(spoofUp)
	suRes.Body.Close()
	if suRes.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for spoofed direct-pipe upload, got %d", suRes.StatusCode)
	}

	spoofDL, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/direct-pipe/"+pipeID+"/download?deviceId="+bobID, nil)
	spoofDL.Header.Set("X-Airbridge-Simulated-Peer", "1")
	spoofDL.Header.Set("X-Device-Id", bobID)
	sdRes, _ := http.DefaultClient.Do(spoofDL)
	sdRes.Body.Close()
	if sdRes.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for spoofed direct-pipe download, got %d", sdRes.StatusCode)
	}

	spoofDec, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/direct-pipe/"+pipeID+"/decline", nil)
	spoofDec.Header.Set("X-Airbridge-Simulated-Peer", "1")
	spoofDec.Header.Set("X-Device-Id", bobID)
	sdecRes, _ := http.DefaultClient.Do(spoofDec)
	sdecRes.Body.Close()
	if sdecRes.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for spoofed direct-pipe decline, got %d", sdecRes.StatusCode)
	}

	// Legitimate signed downloadToken (tok query param) still works without cookies.
	var wg sync.WaitGroup
	var upCode, dlCode int
	var dlBytes []byte
	wg.Add(2)
	go func() {
		defer wg.Done()
		uReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/direct-pipe/"+pipeID+"/upload", bytes.NewReader(payload))
		uReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
		for _, c := range aliceCookies {
			uReq.AddCookie(c)
		}
		uRes, err := http.DefaultClient.Do(uReq)
		if err == nil {
			upCode = uRes.StatusCode
			uRes.Body.Close()
		}
	}()
	go func() {
		defer wg.Done()
		time.Sleep(20 * time.Millisecond)
		dReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/direct-pipe/"+pipeID+"/download?tok="+offerOut.DownloadToken, nil)
		dReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
		dRes, err := http.DefaultClient.Do(dReq)
		if err == nil {
			dlCode = dRes.StatusCode
			dlBytes, _ = io.ReadAll(dRes.Body)
			dRes.Body.Close()
		}
	}()
	wg.Wait()
	if upCode != http.StatusOK || dlCode != http.StatusOK || !bytes.Equal(dlBytes, payload) {
		t.Fatalf("signed tok download failed: up=%d dl=%d body=%q", upCode, dlCode, string(dlBytes))
	}
}

func TestParallelUploadRejectsImpersonationAndUnverifiedPeers(t *testing.T) {
	srv, _ := newPhase3TestServer(t)

	aliceID, _, aliceCookies := bootstrapPeerIdentity(t, srv.URL)
	_, _, eveCookies := bootstrapPeerIdentity(t, srv.URL)

	makeChunkReq := func(fileID string, idx, total int, data string, cookies []*http.Cookie, spoofHeader string) *http.Request {
		var buf bytes.Buffer
		w := multipart.NewWriter(&buf)
		_ = w.WriteField("fileId", fileID)
		_ = w.WriteField("filename", "secret.bin")
		_ = w.WriteField("chunkIndex", string(rune('0'+idx)))
		_ = w.WriteField("totalChunks", string(rune('0'+total)))
		fw, _ := w.CreateFormFile("chunk", "secret.bin")
		_, _ = io.WriteString(fw, data)
		_ = w.Close()

		req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/upload-parallel", &buf)
		req.Header.Set("Content-Type", w.FormDataContentType())
		req.Header.Set("X-Airbridge-Simulated-Peer", "1")
		if spoofHeader != "" {
			req.Header.Set("X-Device-Id", spoofHeader)
		}
		for _, c := range cookies {
			req.AddCookie(c)
		}
		return req
	}

	// Non-host peer without verified cookie cannot start a parallel upload.
	unauthRes, _ := http.DefaultClient.Do(makeChunkReq("xfer_sec_1", 0, 2, "A", nil, aliceID))
	unauthRes.Body.Close()
	if unauthRes.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for unverified peer parallel upload, got %d", unauthRes.StatusCode)
	}

	// Verified Alice starts chunk 0.
	okRes, _ := http.DefaultClient.Do(makeChunkReq("xfer_sec_1", 0, 2, "HELLO ", aliceCookies, ""))
	okRes.Body.Close()
	if okRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for verified alice chunk 0, got %d", okRes.StatusCode)
	}

	// Spoofed write, status, pause, and abort (both without cookies and with Eve's cookie + spoofed header) must fail with 403.
	spoofWriteRes, _ := http.DefaultClient.Do(makeChunkReq("xfer_sec_1", 1, 2, "EVIL", eveCookies, aliceID))
	spoofWriteRes.Body.Close()
	if spoofWriteRes.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for cross-device chunk write, got %d", spoofWriteRes.StatusCode)
	}

	for _, tc := range []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/api/upload-parallel/xfer_sec_1/status"},
		{http.MethodPost, "/api/upload-parallel/xfer_sec_1/pause"},
		{http.MethodDelete, "/api/upload-parallel/xfer_sec_1"},
	} {
		// Unverified caller spoofing X-Device-Id: aliceID
		r1, _ := http.NewRequest(tc.method, srv.URL+tc.path, nil)
		r1.Header.Set("X-Airbridge-Simulated-Peer", "1")
		r1.Header.Set("X-Device-Id", aliceID)
		res1, _ := http.DefaultClient.Do(r1)
		res1.Body.Close()
		if res1.StatusCode != http.StatusForbidden {
			t.Fatalf("%s %s unverified spoof expected 403, got %d", tc.method, tc.path, res1.StatusCode)
		}

		// Verified Eve spoofing X-Device-Id: aliceID
		r2, _ := http.NewRequest(tc.method, srv.URL+tc.path, nil)
		r2.Header.Set("X-Airbridge-Simulated-Peer", "1")
		r2.Header.Set("X-Device-Id", aliceID)
		for _, c := range eveCookies {
			r2.AddCookie(c)
		}
		res2, _ := http.DefaultClient.Do(r2)
		res2.Body.Close()
		if res2.StatusCode != http.StatusForbidden {
			t.Fatalf("%s %s eve spoof expected 403, got %d", tc.method, tc.path, res2.StatusCode)
		}
	}

	// Legitimate Alice can abort her own upload.
	abReq, _ := http.NewRequest(http.MethodDelete, srv.URL+"/api/upload-parallel/xfer_sec_1", nil)
	abReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
	for _, c := range aliceCookies {
		abReq.AddCookie(c)
	}
	abRes, _ := http.DefaultClient.Do(abReq)
	abRes.Body.Close()
	if abRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for owner abort, got %d", abRes.StatusCode)
	}
}
