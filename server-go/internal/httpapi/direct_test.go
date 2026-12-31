package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/ursishant/airbridge/server-go/internal/clipimg"
	"github.com/ursishant/airbridge/server-go/internal/config"
	"github.com/ursishant/airbridge/server-go/internal/directpipe"
	"github.com/ursishant/airbridge/server-go/internal/hub"
	"github.com/ursishant/airbridge/server-go/internal/netinfo"
	"github.com/ursishant/airbridge/server-go/internal/security"
	"github.com/ursishant/airbridge/server-go/internal/share"
	"github.com/ursishant/airbridge/server-go/internal/state"
	"github.com/ursishant/airbridge/server-go/internal/vault"
)

func newDirectTestServer(t *testing.T) (*httptest.Server, string) {
	t.Helper()
	srv, upDir, _ := newDirectTestServerWithSec(t)
	return srv, upDir
}

func newDirectTestServerWithSec(t *testing.T) (*httptest.Server, string, *security.Manager) {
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
	st := state.New()
	hb := hub.New(st, cs)
	dp := directpipe.New()
	sec := security.New()
	cfg := config.Config{Host: "127.0.0.1", Port: 5050, UploadsDir: upDir, DataDir: dataDir, Version: "2.0.0-beta.2"}
	info := netinfo.Info{PrimaryIP: "192.168.1.41", Hostname: "Mac"}
	srv := httptest.NewServer(New(cfg, store, info, Options{
		State:      st,
		Clips:      cs,
		Hub:        hb,
		Security:   sec,
		Shares:     share.New(),
		DirectPipe: dp,
	}).Handler())
	t.Cleanup(srv.Close)
	return srv, upDir, sec
}

func TestDirectSignalPrivateRelayAndOfflineError(t *testing.T) {
	srv, _ := newDirectTestServer(t)

	infoRes, err := http.Get(srv.URL + "/api/info")
	if err != nil {
		t.Fatal(err)
	}
	var infoBody map[string]any
	_ = json.NewDecoder(infoRes.Body).Decode(&infoBody)
	infoRes.Body.Close()
	if infoBody["directDropSupported"] != true {
		t.Fatalf("expected directDropSupported=true in /api/info, got %v", infoBody["directDropSupported"])
	}

	alice := dialTestWS(t, srv.URL, "?name=Alice")
	bob := dialTestWS(t, srv.URL, "?name=Bob")
	initA := alice.waitForType(t, "init")
	initB := bob.waitForType(t, "init")
	aliceID, _ := initA["clientId"].(string)
	bobID, _ := initB["clientId"].(string)

	// Send signal strictly from Alice to Bob.
	alice.writeJSON(t, map[string]any{
		"type": "direct_signal",
		"payload": map[string]any{
			"targetId": bobID,
			"signal":   map[string]any{"kind": "offer", "name": "clip.mp4", "size": 42},
		},
	})

	var got map[string]any
	for i := 0; i < 6; i++ {
		msg := bob.readJSON(t)
		if msg["type"] == "direct_signal" {
			got = msg
			break
		}
	}
	if got == nil || got["fromId"] != aliceID || got["fromName"] != "Alice" {
		t.Fatalf("expected direct_signal from %s to %s, got %v", aliceID, bobID, got)
	}

	// Sending to offline peer returns direct_signal_error to sender.
	alice.writeJSON(t, map[string]any{
		"type": "direct_signal",
		"payload": map[string]any{
			"targetId": "ghost",
			"signal":   map[string]any{"kind": "offer"},
		},
	})
	var errMsg map[string]any
	for i := 0; i < 6; i++ {
		msg := alice.readJSON(t)
		if msg["type"] == "direct_signal_error" {
			errMsg = msg
			break
		}
	}
	if errMsg == nil || errMsg["targetId"] != "ghost" || errMsg["reason"] != "peer_offline" {
		t.Fatalf("expected peer_offline error, got %v", errMsg)
	}
}

func TestDirectPipeStreamsZeroDiskAndEnforcesAuth(t *testing.T) {
	srv, upDir := newDirectTestServer(t)

	bob := dialTestWS(t, srv.URL, "?name=Bob")
	initB := bob.waitForType(t, "init")
	bobID, _ := initB["clientId"].(string)

	// Bootstrap verified device cookies for Alice and Eve via /api/info.
	aliceInfo, err := http.Get(srv.URL + "/api/info")
	if err != nil {
		t.Fatal(err)
	}
	aliceCookies := aliceInfo.Cookies()
	aliceInfo.Body.Close()

	eveInfo, err := http.Get(srv.URL + "/api/info")
	if err != nil {
		t.Fatal(err)
	}
	eveCookies := eveInfo.Cookies()
	eveInfo.Body.Close()

	payload := bytes.Repeat([]byte("AIRDROP-DIRECT-"), 8192)
	offerReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/direct-pipe/offer", strings.NewReader(
		`{"targetId":"`+bobID+`","filename":"photo.jpg","size":`+jsonNum(len(payload))+`,"contentType":"image/jpeg","senderName":"Alice"}`,
	))
	offerReq.Header.Set("Content-Type", "application/json")
	for _, c := range aliceCookies {
		offerReq.AddCookie(c)
	}
	offerRes, err := http.DefaultClient.Do(offerReq)
	if err != nil {
		t.Fatal(err)
	}
	var offerBody struct {
		Offer directpipe.Offer `json:"offer"`
	}
	_ = json.NewDecoder(offerRes.Body).Decode(&offerBody)
	offerRes.Body.Close()
	if offerRes.StatusCode != http.StatusCreated || offerBody.Offer.PipeID == "" {
		t.Fatalf("expected 201 offer, got %d %+v", offerRes.StatusCode, offerBody)
	}
	pipeID := offerBody.Offer.PipeID

	// Unauthorized third party cannot download.
	eveReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/direct-pipe/"+pipeID+"/download", nil)
	for _, c := range eveCookies {
		eveReq.AddCookie(c)
	}
	eveRes, _ := http.DefaultClient.Do(eveReq)
	eveRes.Body.Close()
	if eveRes.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for unauthorized receiver, got %d", eveRes.StatusCode)
	}

	// Stream concurrently from Alice -> Bob.
	var wg sync.WaitGroup
	var upStatus int
	var upBody struct {
		Success     bool    `json:"success"`
		Bytes       int64   `json:"bytes"`
		Transferred int64   `json:"transferred"`
		Total       int64   `json:"total"`
		SpeedBps    float64 `json:"speedBps"`
	}
	var gotBytes []byte
	var dlErr error
	wg.Add(2)
	go func() {
		defer wg.Done()
		uReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/direct-pipe/"+pipeID+"/upload", bytes.NewReader(payload))
		for _, c := range aliceCookies {
			uReq.AddCookie(c)
		}
		uRes, err := http.DefaultClient.Do(uReq)
		if err == nil {
			upStatus = uRes.StatusCode
			_ = json.NewDecoder(uRes.Body).Decode(&upBody)
			uRes.Body.Close()
		}
	}()
	go func() {
		defer wg.Done()
		time.Sleep(30 * time.Millisecond)
		dReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/direct-pipe/"+pipeID+"/download", nil)
		for _, c := range bob.cookies {
			dReq.AddCookie(c)
		}
		dRes, err := http.DefaultClient.Do(dReq)
		if err != nil {
			dlErr = err
			return
		}
		defer dRes.Body.Close()
		gotBytes, dlErr = io.ReadAll(dRes.Body)
	}()
	wg.Wait()

	if upStatus != http.StatusOK || dlErr != nil || !bytes.Equal(gotBytes, payload) {
		t.Fatalf("stream mismatch: upStatus=%d dlErr=%v gotLen=%d wantLen=%d", upStatus, dlErr, len(gotBytes), len(payload))
	}
	if !upBody.Success || upBody.Bytes != int64(len(payload)) || upBody.Transferred != int64(len(payload)) || upBody.Total != int64(len(payload)) || upBody.SpeedBps <= 0 {
		t.Fatalf("unexpected upload response stats: %+v", upBody)
	}

	// Zero files written to host vault directory.
	entries, _ := os.ReadDir(upDir)
	if len(entries) != 0 {
		t.Fatalf("expected 0 files written to host vault, got %d", len(entries))
	}

	// Receiver should get direct_pipe_offer and direct_pipe_done over WS.
	var sawOffer, sawDone bool
	for i := 0; i < 8; i++ {
		msg := bob.readJSON(t)
		switch msg["type"] {
		case "direct_pipe_offer":
			sawOffer = true
		case "direct_pipe_done":
			if msg["pipeId"] == pipeID {
				sawDone = true
			}
		}
		if sawOffer && sawDone {
			break
		}
	}
	if !sawOffer || !sawDone {
		t.Fatalf("expected direct_pipe_offer and direct_pipe_done, got offer=%v done=%v", sawOffer, sawDone)
	}
}

func TestDownloadZipSetsExactContentLength(t *testing.T) {
	srv, upDir := newDirectTestServer(t)
	if err := os.MkdirAll(filepath.Join(upDir, "album"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(upDir, "album", "pic.txt"), []byte("hello zip"), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, ep := range []string{"/api/download-zip", "/api/download-folder/album"} {
		res, err := http.Get(srv.URL + ep)
		if err != nil {
			t.Fatal(err)
		}
		body, err := io.ReadAll(res.Body)
		res.Body.Close()
		if err != nil {
			t.Fatal(err)
		}
		if res.StatusCode != http.StatusOK {
			t.Fatalf("%s returned %d", ep, res.StatusCode)
		}
		cl := res.Header.Get("Content-Length")
		if cl == "" || cl != jsonNum(len(body)) {
			t.Fatalf("%s Content-Length mismatch: header=%q actual=%d", ep, cl, len(body))
		}
	}
}

func jsonNum(n int) string {
	b, _ := json.Marshal(n)
	return string(b)
}

func TestDirectPipeUploadAbortCancelsImmediatelyAndNotifiesTarget(t *testing.T) {
	srv, _ := newDirectTestServer(t)

	alice := dialTestWS(t, srv.URL, "?name=Alice")
	bob := dialTestWS(t, srv.URL, "?name=Bob")
	initA := alice.waitForType(t, "init")
	initB := bob.waitForType(t, "init")
	_ = initA
	bobID, _ := initB["clientId"].(string)

	offerReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/direct-pipe/offer", strings.NewReader(
		`{"targetId":"`+bobID+`","filename":"movie.mkv","size":1048576,"contentType":"video/x-matroska","senderName":"Alice"}`,
	))
	offerReq.Header.Set("Content-Type", "application/json")
	for _, c := range alice.cookies {
		offerReq.AddCookie(c)
	}
	offerRes, err := http.DefaultClient.Do(offerReq)
	if err != nil {
		t.Fatal(err)
	}
	var offerBody struct {
		Offer directpipe.Offer `json:"offer"`
	}
	_ = json.NewDecoder(offerRes.Body).Decode(&offerBody)
	offerRes.Body.Close()
	if offerRes.StatusCode != http.StatusCreated || offerBody.Offer.PipeID == "" {
		t.Fatalf("expected 201 offer, got %d %+v", offerRes.StatusCode, offerBody)
	}
	pipeID := offerBody.Offer.PipeID

	// Start upload with a cancelable request context while Bob has not accepted yet.
	upCtx, cancelUpload := context.WithCancel(context.Background())
	upDone := make(chan int, 1)
	go func() {
		uReq := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:5050/api/direct-pipe/"+pipeID+"/upload", bytes.NewReader(make([]byte, 4096))).WithContext(upCtx)
		for _, c := range alice.cookies {
			uReq.AddCookie(c)
		}
		rec := httptest.NewRecorder()
		srv.Config.Handler.ServeHTTP(rec, uReq)
		upDone <- rec.Code
	}()

	// Wait briefly so handleDirectPipeUpload is blocked in StreamUpload awaiting receiverReady.
	time.Sleep(40 * time.Millisecond)
	cancelStarted := time.Now()
	cancelUpload()

	select {
	case code := <-upDone:
		if time.Since(cancelStarted) > time.Second {
			t.Fatalf("upload request took too long to abort: %v", time.Since(cancelStarted))
		}
		if code != http.StatusGone {
			t.Fatalf("expected 410 Gone on aborted upload, got %d", code)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("upload request did not return after context cancellation")
	}

	// Receiver should receive direct_pipe_offer followed by direct_pipe_declined (cancellation).
	var sawOffer, sawCanceled bool
	for i := 0; i < 8; i++ {
		msg := bob.readJSON(t)
		switch msg["type"] {
		case "direct_pipe_offer":
			sawOffer = true
		case "direct_pipe_declined":
			if msg["pipeId"] == pipeID {
				sawCanceled = true
			}
		}
		if sawOffer && sawCanceled {
			break
		}
	}
	if !sawOffer || !sawCanceled {
		t.Fatalf("expected bob to receive direct_pipe_offer and direct_pipe_declined, got offer=%v canceled=%v", sawOffer, sawCanceled)
	}

	// Pipe must be removed immediately so a subsequent download returns 404.
	dReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/direct-pipe/"+pipeID+"/download", nil)
	for _, c := range bob.cookies {
		dReq.AddCookie(c)
	}
	dRes, err := http.DefaultClient.Do(dReq)
	if err != nil {
		t.Fatal(err)
	}
	dRes.Body.Close()
	if dRes.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 after upload abort removed pipe, got %d", dRes.StatusCode)
	}
}

func TestDirectPipeDeclineNotifiesBothSenderAndReceiver(t *testing.T) {
	srv, _ := newDirectTestServer(t)

	alice := dialTestWS(t, srv.URL, "?name=Alice")
	bob := dialTestWS(t, srv.URL, "?name=Bob")
	_ = alice.waitForType(t, "init")
	initB := bob.waitForType(t, "init")
	bobID, _ := initB["clientId"].(string)

	offerReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/direct-pipe/offer", strings.NewReader(
		`{"targetId":"`+bobID+`","filename":"notes.txt","size":64,"contentType":"text/plain","senderName":"Alice"}`,
	))
	offerReq.Header.Set("Content-Type", "application/json")
	for _, c := range alice.cookies {
		offerReq.AddCookie(c)
	}
	offerRes, err := http.DefaultClient.Do(offerReq)
	if err != nil {
		t.Fatal(err)
	}
	var offerBody struct {
		Offer directpipe.Offer `json:"offer"`
	}
	_ = json.NewDecoder(offerRes.Body).Decode(&offerBody)
	offerRes.Body.Close()
	pipeID := offerBody.Offer.PipeID

	decReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/direct-pipe/"+pipeID+"/decline", nil)
	for _, c := range bob.cookies {
		decReq.AddCookie(c)
	}
	decRes, err := http.DefaultClient.Do(decReq)
	if err != nil {
		t.Fatal(err)
	}
	decRes.Body.Close()
	if decRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on decline, got %d", decRes.StatusCode)
	}

	var aliceNotified, bobNotified bool
	for i := 0; i < 6; i++ {
		msg := alice.readJSON(t)
		if msg["type"] == "direct_pipe_declined" && msg["pipeId"] == pipeID {
			aliceNotified = true
			break
		}
	}
	for i := 0; i < 6; i++ {
		msg := bob.readJSON(t)
		if msg["type"] == "direct_pipe_declined" && msg["pipeId"] == pipeID {
			bobNotified = true
			break
		}
	}
	if !aliceNotified || !bobNotified {
		t.Fatalf("expected both sender and receiver to receive direct_pipe_declined, got alice=%v bob=%v", aliceNotified, bobNotified)
	}
}

func postDirectOffer(t *testing.T, sec *security.Manager, srvURL, senderID, targetID, filename string, size int, simulatedPeer bool, extraBody string) (int, directpipe.Offer) {
	t.Helper()
	body := fmt.Sprintf(`{"targetId":%q,"filename":%q,"size":%d,"contentType":"application/octet-stream","senderName":"Sender"%s}`, targetID, filename, size, extraBody)
	req, err := http.NewRequest(http.MethodPost, srvURL+"/api/direct-pipe/offer", strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	if senderID != "" {
		req.AddCookie(&http.Cookie{Name: security.DeviceCookieName, Value: sec.SignDeviceToken(senderID)})
	}
	if simulatedPeer {
		req.Header.Set("X-Airbridge-Simulated-Peer", "1")
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	var parsed struct {
		Offer directpipe.Offer `json:"offer"`
	}
	_ = json.NewDecoder(res.Body).Decode(&parsed)
	return res.StatusCode, parsed.Offer
}

func declineDirectPipe(t *testing.T, sec *security.Manager, srvURL, pipeID, callerID string) int {
	t.Helper()
	req, err := http.NewRequest(http.MethodPost, srvURL+"/api/direct-pipe/"+pipeID+"/decline", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.AddCookie(&http.Cookie{Name: security.DeviceCookieName, Value: sec.SignDeviceToken(callerID)})
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	return res.StatusCode
}

func completeDirectPipeTransfer(t *testing.T, sec *security.Manager, srvURL, pipeID, senderID, targetID string, payload []byte) {
	t.Helper()
	var wg sync.WaitGroup
	var upStatus, dlStatus int
	var got []byte
	var dlErr error
	wg.Add(2)
	go func() {
		defer wg.Done()
		uReq, _ := http.NewRequest(http.MethodPost, srvURL+"/api/direct-pipe/"+pipeID+"/upload", bytes.NewReader(payload))
		uReq.AddCookie(&http.Cookie{Name: security.DeviceCookieName, Value: sec.SignDeviceToken(senderID)})
		uRes, err := http.DefaultClient.Do(uReq)
		if err == nil {
			upStatus = uRes.StatusCode
			uRes.Body.Close()
		}
	}()
	go func() {
		defer wg.Done()
		time.Sleep(15 * time.Millisecond)
		dReq, _ := http.NewRequest(http.MethodGet, srvURL+"/api/direct-pipe/"+pipeID+"/download", nil)
		dReq.AddCookie(&http.Cookie{Name: security.DeviceCookieName, Value: sec.SignDeviceToken(targetID)})
		dRes, err := http.DefaultClient.Do(dReq)
		if err != nil {
			dlErr = err
			return
		}
		defer dRes.Body.Close()
		dlStatus = dRes.StatusCode
		got, dlErr = io.ReadAll(dRes.Body)
	}()
	wg.Wait()
	if upStatus != http.StatusOK || dlStatus != http.StatusOK || dlErr != nil || !bytes.Equal(got, payload) {
		t.Fatalf("transfer failed: up=%d dl=%d err=%v gotLen=%d wantLen=%d", upStatus, dlStatus, dlErr, len(got), len(payload))
	}
}

func TestDirectPipeOfferPerSenderCapAndCapacityRelease(t *testing.T) {
	srv, _, sec := newDirectTestServerWithSec(t)
	bob := dialTestWS(t, srv.URL, "?id=bob&name=Bob")
	initB := bob.waitForType(t, "init")
	bobID, _ := initB["clientId"].(string)

	var pipeIDs []string
	for i := 0; i < directpipe.MaxPipesPerSender; i++ {
		status, offer := postDirectOffer(t, sec, srv.URL, "alice", bobID, fmt.Sprintf("f%d.bin", i), 5, false, "")
		if status != http.StatusCreated || offer.PipeID == "" {
			t.Fatalf("offer %d expected 201, got %d", i, status)
		}
		pipeIDs = append(pipeIDs, offer.PipeID)
	}

	// Next offer from the same sender hits per-sender cap -> 429.
	if status, _ := postDirectOffer(t, sec, srv.URL, "alice", bobID, "overflow.bin", 5, false, ""); status != http.StatusTooManyRequests {
		t.Fatalf("expected 429 when per-sender cap exceeded, got %d", status)
	}

	// Declining one pipe frees capacity for a new offer.
	if status := declineDirectPipe(t, sec, srv.URL, pipeIDs[0], bobID); status != http.StatusOK {
		t.Fatalf("expected 200 on decline, got %d", status)
	}
	status, newOffer := postDirectOffer(t, sec, srv.URL, "alice", bobID, "after-decline.bin", 5, false, "")
	if status != http.StatusCreated || newOffer.PipeID == "" {
		t.Fatalf("expected 201 after decline, got %d", status)
	}

	// Completing a transfer frees capacity for another offer.
	completeDirectPipeTransfer(t, sec, srv.URL, pipeIDs[1], "alice", bobID, []byte("hello"))
	if status, _ := postDirectOffer(t, sec, srv.URL, "alice", bobID, "after-complete.bin", 5, false, ""); status != http.StatusCreated {
		t.Fatalf("expected 201 after completing a pipe, got %d", status)
	}
}

func TestDirectPipeOfferGlobalCap(t *testing.T) {
	srv, _, sec := newDirectTestServerWithSec(t)
	bob := dialTestWS(t, srv.URL, "?id=bob&name=Bob")
	initB := bob.waitForType(t, "init")
	bobID, _ := initB["clientId"].(string)

	var lastPipeID string
	for i := 0; i < directpipe.MaxActivePipes; i++ {
		senderID := fmt.Sprintf("sender-%d", i/directpipe.MaxPipesPerSender)
		status, offer := postDirectOffer(t, sec, srv.URL, senderID, bobID, fmt.Sprintf("g%d.bin", i), 4, false, "")
		if status != http.StatusCreated || offer.PipeID == "" {
			t.Fatalf("global offer %d expected 201, got %d", i, status)
		}
		lastPipeID = offer.PipeID
	}

	// A brand-new sender hits the global cap -> 429.
	if status, _ := postDirectOffer(t, sec, srv.URL, "fresh-sender", bobID, "blocked.bin", 4, false, ""); status != http.StatusTooManyRequests {
		t.Fatalf("expected 429 when global cap exceeded, got %d", status)
	}

	// Declining one pipe frees global capacity.
	if status := declineDirectPipe(t, sec, srv.URL, lastPipeID, bobID); status != http.StatusOK {
		t.Fatalf("expected 200 on decline, got %d", status)
	}
	if status, _ := postDirectOffer(t, sec, srv.URL, "fresh-sender", bobID, "allowed.bin", 4, false, ""); status != http.StatusCreated {
		t.Fatalf("expected 201 after global slot freed, got %d", status)
	}
}

func TestDirectPipeOfferRateLimitPerIP(t *testing.T) {
	srv, _, sec := newDirectTestServerWithSec(t)
	bob := dialTestWS(t, srv.URL, "?id=bob&name=Bob")
	initB := bob.waitForType(t, "init")
	bobID, _ := initB["clientId"].(string)

	// Decline each pipe immediately so active pipe caps are never reached;
	// non-loopback rate limiting must still trigger on offer #31.
	for i := 0; i < directPipeOfferRateLimit; i++ {
		status, offer := postDirectOffer(t, sec, srv.URL, "peer-a", bobID, fmt.Sprintf("r%d.bin", i), 4, true, "")
		if status != http.StatusCreated || offer.PipeID == "" {
			t.Fatalf("rate-limited offer %d expected 201, got %d", i, status)
		}
		if dStatus := declineDirectPipe(t, sec, srv.URL, offer.PipeID, bobID); dStatus != http.StatusOK {
			t.Fatalf("decline %d expected 200, got %d", i, dStatus)
		}
	}

	if status, _ := postDirectOffer(t, sec, srv.URL, "peer-a", bobID, "over-rate.bin", 4, true, ""); status != http.StatusTooManyRequests {
		t.Fatalf("expected 429 when per-IP rate limit exceeded, got %d", status)
	}
}

func TestDirectPipeBatchTransferWithinLimits(t *testing.T) {
	srv, _, sec := newDirectTestServerWithSec(t)
	bob := dialTestWS(t, srv.URL, "?id=bob&name=Bob")
	initB := bob.waitForType(t, "init")
	bobID, _ := initB["clientId"].(string)

	const batchTotal = 3
	for i := 0; i < batchTotal; i++ {
		payload := []byte(fmt.Sprintf("batch-item-%d-payload", i))
		extra := fmt.Sprintf(`,"batchId":"batch-1","batchIndex":%d,"batchTotal":%d`, i+1, batchTotal)
		status, offer := postDirectOffer(t, sec, srv.URL, "alice", bobID, fmt.Sprintf("item-%d.txt", i), len(payload), true, extra)
		if status != http.StatusCreated || offer.PipeID == "" {
			t.Fatalf("batch offer %d expected 201, got %d", i, status)
		}
		if offer.BatchID != "batch-1" || offer.BatchIndex != i+1 || offer.BatchTotal != batchTotal {
			t.Fatalf("unexpected batch metadata: %+v", offer)
		}
		completeDirectPipeTransfer(t, sec, srv.URL, offer.PipeID, "alice", bobID, payload)
	}
}

func TestDirectSignalBatchOfferAndAcceptRelay(t *testing.T) {
	srv, _ := newDirectTestServer(t)

	alice := dialTestWS(t, srv.URL, "?name=Alice")
	bob := dialTestWS(t, srv.URL, "?name=Bob")
	initA := alice.waitForType(t, "init")
	initB := bob.waitForType(t, "init")
	aliceID, _ := initA["clientId"].(string)
	bobID, _ := initB["clientId"].(string)

	// Alice sends batch_offer with full file manifest to Bob.
	alice.writeJSON(t, map[string]any{
		"type": "direct_signal",
		"payload": map[string]any{
			"targetId": bobID,
			"signal": map[string]any{
				"kind":       "batch_offer",
				"batchId":    "batch_demo_1",
				"sessionId":  "sess_demo_1",
				"folderName": "design-kit",
				"totalSize":  1024,
				"files": []map[string]any{
					{
						"fileId":       "f1",
						"name":         "hero.png",
						"relativePath": "design-kit/hero.png",
						"size":         512,
						"mime":         "image/png",
					},
					{
						"fileId":       "f2",
						"name":         "clip.mp4",
						"relativePath": "design-kit/video/clip.mp4",
						"size":         512,
						"mime":         "video/mp4",
					},
				},
			},
		},
	})

	var gotOffer map[string]any
	for i := 0; i < 6; i++ {
		msg := bob.readJSON(t)
		if msg["type"] == "direct_signal" {
			gotOffer = msg
			break
		}
	}
	if gotOffer == nil || gotOffer["fromId"] != aliceID {
		t.Fatalf("expected batch_offer direct_signal from %s, got %v", aliceID, gotOffer)
	}
	offerSig, _ := gotOffer["signal"].(map[string]any)
	if offerSig["kind"] != "batch_offer" || offerSig["batchId"] != "batch_demo_1" {
		t.Fatalf("unexpected batch_offer payload: %v", offerSig)
	}
	files, _ := offerSig["files"].([]any)
	if len(files) != 2 {
		t.Fatalf("expected 2 manifest files, got %d", len(files))
	}

	// Bob replies with batch_accept selecting only f1.
	bob.writeJSON(t, map[string]any{
		"type": "direct_signal",
		"payload": map[string]any{
			"targetId": aliceID,
			"signal": map[string]any{
				"kind":            "batch_accept",
				"batchId":         "batch_demo_1",
				"sessionId":       "sess_demo_1",
				"acceptedFileIds": []string{"f1"},
				"mobile":          false,
			},
		},
	})

	var gotAccept map[string]any
	for i := 0; i < 6; i++ {
		msg := alice.readJSON(t)
		if msg["type"] == "direct_signal" {
			gotAccept = msg
			break
		}
	}
	if gotAccept == nil || gotAccept["fromId"] != bobID {
		t.Fatalf("expected batch_accept direct_signal from %s, got %v", bobID, gotAccept)
	}
	acceptSig, _ := gotAccept["signal"].(map[string]any)
	acceptedIDs, _ := acceptSig["acceptedFileIds"].([]any)
	if acceptSig["kind"] != "batch_accept" || len(acceptedIDs) != 1 || acceptedIDs[0] != "f1" {
		t.Fatalf("unexpected batch_accept payload: %v", acceptSig)
	}
}

func TestDirectPipeBatchExceeding30FilesAndDisplayHeaders(t *testing.T) {
	srv, upDir, sec := newDirectTestServerWithSec(t)
	bob := dialTestWS(t, srv.URL, "?id=bob&name=Bob")
	initB := bob.waitForType(t, "init")
	bobID, _ := initB["clientId"].(string)

	// 35 files in a single batch from a non-loopback simulated peer must not hit the 30/min non-batch limit.
	const batchTotal = 35
	for i := 0; i < batchTotal; i++ {
		payload := []byte(fmt.Sprintf("folder-file-%02d", i))
		fileID := fmt.Sprintf("file-%02d", i)
		rawRelPath := fmt.Sprintf("../design-kit/sub/item-%02d.txt", i)
		extra := fmt.Sprintf(
			`,"batchId":"batch-big-1","fileId":%q,"relativePath":%q,"batchIndex":%d,"batchTotal":%d`,
			fileID, rawRelPath, i+1, batchTotal,
		)
		status, offer := postDirectOffer(t, sec, srv.URL, "alice", bobID, fmt.Sprintf("item-%02d.txt", i), len(payload), true, extra)
		if status != http.StatusCreated || offer.PipeID == "" {
			t.Fatalf("batch offer %d expected 201 (no 429), got %d", i, status)
		}
		wantRelPath := fmt.Sprintf("design-kit/sub/item-%02d.txt", i)
		if offer.RelativePath != wantRelPath || offer.FileID != fileID {
			t.Fatalf("expected sanitized relativePath=%q and fileId=%q, got %+v", wantRelPath, fileID, offer)
		}

		// Verify download headers on first item and stream all items to release active pipe capacity.
		if i == 0 {
			var wg sync.WaitGroup
			var gotRelHdr, gotBatchHdr, gotFileHdr string
			var gotBody []byte
			wg.Add(2)
			go func() {
				defer wg.Done()
				uReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/direct-pipe/"+offer.PipeID+"/upload", bytes.NewReader(payload))
				uReq.AddCookie(&http.Cookie{Name: security.DeviceCookieName, Value: sec.SignDeviceToken("alice")})
				uRes, err := http.DefaultClient.Do(uReq)
				if err == nil {
					uRes.Body.Close()
				}
			}()
			go func() {
				defer wg.Done()
				time.Sleep(15 * time.Millisecond)
				dReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/direct-pipe/"+offer.PipeID+"/download", nil)
				dReq.AddCookie(&http.Cookie{Name: security.DeviceCookieName, Value: sec.SignDeviceToken(bobID)})
				dRes, err := http.DefaultClient.Do(dReq)
				if err == nil {
					defer dRes.Body.Close()
					gotRelHdr = dRes.Header.Get("X-AirBridge-Relative-Path")
					gotBatchHdr = dRes.Header.Get("X-AirBridge-Batch-Id")
					gotFileHdr = dRes.Header.Get("X-AirBridge-File-Id")
					gotBody, _ = io.ReadAll(dRes.Body)
				}
			}()
			wg.Wait()
			if gotRelHdr != wantRelPath || gotBatchHdr != "batch-big-1" || gotFileHdr != fileID || !bytes.Equal(gotBody, payload) {
				t.Fatalf("unexpected download headers/body: rel=%q batch=%q file=%q body=%q", gotRelHdr, gotBatchHdr, gotFileHdr, string(gotBody))
			}
		} else {
			completeDirectPipeTransfer(t, sec, srv.URL, offer.PipeID, "alice", bobID, payload)
		}
	}

	entries, _ := os.ReadDir(upDir)
	if len(entries) != 0 {
		t.Fatalf("expected 0 host disk files written during batch relay, got %d", len(entries))
	}
}

func TestDirectPipeDoneScopedToTargetAndUploadReturnsErrorOnReceiverDisconnect(t *testing.T) {
	srv, _, sec := newDirectTestServerWithSec(t)
	alice := dialTestWS(t, srv.URL, "?name=Alice")
	bob := dialTestWS(t, srv.URL, "?name=Bob")
	initA := alice.waitForType(t, "init")
	initB := bob.waitForType(t, "init")
	aliceID, _ := initA["clientId"].(string)
	bobID, _ := initB["clientId"].(string)

	// 1. Completed transfer sends direct_pipe_done ONLY to Bob (targetId), NOT Alice (senderId).
	payload := bytes.Repeat([]byte("SYNC-TEST-"), 4096)
	status, offer := postDirectOffer(t, sec, srv.URL, aliceID, bobID, "ok.bin", len(payload), false, "")
	if status != http.StatusCreated || offer.PipeID == "" {
		t.Fatalf("expected 201 offer, got %d", status)
	}
	completeDirectPipeTransfer(t, sec, srv.URL, offer.PipeID, aliceID, bobID, payload)

	var bobSawDone bool
	for i := 0; i < 8; i++ {
		msg := bob.readJSON(t)
		if msg["type"] == "direct_pipe_done" && msg["pipeId"] == offer.PipeID {
			bobSawDone = true
			break
		}
	}
	if !bobSawDone {
		t.Fatal("expected bob to receive direct_pipe_done")
	}

	// Send a sentinel direct_signal to Alice so we can drain Alice's WS messages up to the sentinel
	// and prove direct_pipe_done was never sent to Alice.
	bob.writeJSON(t, map[string]any{
		"type": "direct_signal",
		"payload": map[string]any{
			"targetId": aliceID,
			"signal":   map[string]any{"kind": "sentinel"},
		},
	})
	for i := 0; i < 10; i++ {
		msg := alice.readJSON(t)
		if msg["type"] == "direct_pipe_done" && msg["pipeId"] == offer.PipeID {
			t.Fatal("sender alice must not receive direct_pipe_done")
		}
		if msg["type"] == "direct_signal" {
			break
		}
	}

	// 2. Receiver disconnecting mid-transfer causes POST /upload to return 502 instead of 200 OK.
	bigPayload := bytes.Repeat([]byte("DROP-TEST-"), 256*1024) // ~2.5 MiB
	status, dropOffer := postDirectOffer(t, sec, srv.URL, aliceID, bobID, "drop.bin", len(bigPayload), false, "")
	if status != http.StatusCreated || dropOffer.PipeID == "" {
		t.Fatalf("expected 201 offer, got %d", status)
	}

	upStatusCh := make(chan int, 1)
	go func() {
		uReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/direct-pipe/"+dropOffer.PipeID+"/upload", bytes.NewReader(bigPayload))
		uReq.AddCookie(&http.Cookie{Name: security.DeviceCookieName, Value: sec.SignDeviceToken(aliceID)})
		uRes, err := http.DefaultClient.Do(uReq)
		if err != nil {
			upStatusCh <- -1
			return
		}
		defer uRes.Body.Close()
		upStatusCh <- uRes.StatusCode
	}()

	time.Sleep(20 * time.Millisecond)
	dlCtx, cancelDl := context.WithCancel(context.Background())
	dReq, _ := http.NewRequestWithContext(dlCtx, http.MethodGet, srv.URL+"/api/direct-pipe/"+dropOffer.PipeID+"/download", nil)
	dReq.AddCookie(&http.Cookie{Name: security.DeviceCookieName, Value: sec.SignDeviceToken(bobID)})
	dRes, err := http.DefaultClient.Do(dReq)
	if err != nil {
		t.Fatalf("download request failed: %v", err)
	}
	// Read only a small prefix and abruptly close receiver connection
	buf := make([]byte, 4096)
	_, _ = io.ReadFull(dRes.Body, buf)
	cancelDl()
	dRes.Body.Close()

	select {
	case upCode := <-upStatusCh:
		if upCode == http.StatusOK {
			t.Fatal("expected upload to fail when receiver disconnects mid-stream, got 200 OK")
		}
		if upCode != http.StatusBadGateway && upCode != http.StatusInternalServerError && upCode != -1 {
			t.Fatalf("expected 502/error on upload after receiver disconnect, got %d", upCode)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for upload response after receiver disconnect")
	}
}

func TestSanitizeRelativeDisplayPathStripsDriveAndTraversal(t *testing.T) {
	cases := []struct {
		in   string
		want string
	}{
		{`C:\Users\alice\docs\report.pdf`, "Users/alice/docs/report.pdf"},
		{`D:nested/file.txt`, "nested/file.txt"},
		{`../evil.txt`, "evil.txt"},
		{`a/../../b.txt`, "a/b.txt"},
		{"folder/\x00bad\x1f/name.txt", "folder/bad/name.txt"},
		{`/../../`, ""},
	}
	for _, tc := range cases {
		if got := sanitizeRelativeDisplayPath(tc.in); got != tc.want {
			t.Errorf("sanitizeRelativeDisplayPath(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestFormatHeaderSafePath(t *testing.T) {
	cases := []struct {
		name string
		in   string
		want string
	}{
		{
			name: "printable ASCII unchanged",
			in:   "design-kit/sub folder/item-00 (final).txt",
			want: "design-kit/sub folder/item-00 (final).txt",
		},
		{
			name: "accented path percent-encoded preserving slash",
			in:   "café/résumé.pdf",
			want: "caf%C3%A9/r%C3%A9sum%C3%A9.pdf",
		},
		{
			name: "CJK path percent-encoded preserving slash",
			in:   "写真/東京/レポート.pdf",
			want: "%E5%86%99%E7%9C%9F/%E6%9D%B1%E4%BA%AC/%E3%83%AC%E3%83%9D%E3%83%BC%E3%83%88.pdf",
		},
		{
			name: "Cyrillic path percent-encoded preserving slash",
			in:   "документы/отчёт.txt",
			want: "%D0%B4%D0%BE%D0%BA%D1%83%D0%BC%D0%B5%D0%BD%D1%82%D1%8B/%D0%BE%D1%82%D1%87%D1%91%D1%82.txt",
		},
		{
			name: "emoji and space percent-encoded preserving slash",
			in:   "📁/🎉 party.png",
			want: "%F0%9F%93%81/%F0%9F%8E%89%20party.png",
		},
		{
			name: "percent sign with non-ASCII encodes percent as %25",
			in:   "100% café/file.txt",
			want: "100%25%20caf%C3%A9/file.txt",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := formatHeaderSafePath(tc.in)
			if got != tc.want {
				t.Fatalf("formatHeaderSafePath(%q) = %q, want %q", tc.in, got, tc.want)
			}
			for i := 0; i < len(got); i++ {
				if got[i] < 0x20 || got[i] > 0x7e {
					t.Fatalf("header value contains non-ASCII byte 0x%02x in %q", got[i], got)
				}
			}
			if strings.Contains(got, "%") {
				decoded, err := url.PathUnescape(got)
				if err != nil {
					t.Fatalf("url.PathUnescape(%q) failed: %v", got, err)
				}
				if decoded != tc.in {
					t.Fatalf("decoded %q = %q, want %q", got, decoded, tc.in)
				}
			}
		})
	}
}

func TestSanitizeDirectUTF8RuneTruncation(t *testing.T) {
	t.Run("sanitizeDirectToken truncates multi-byte runes cleanly", func(t *testing.T) {
		inputs := []struct {
			name string
			raw  string
		}{
			{"accented", strings.Repeat("é", 150)},
			{"CJK", strings.Repeat("漢", 150)},
			{"emoji", strings.Repeat("🚀", 150)},
		}
		for _, tc := range inputs {
			got := sanitizeDirectToken(tc.raw, 128)
			if !utf8.ValidString(got) {
				t.Fatalf("%s: expected valid UTF-8, got invalid string", tc.name)
			}
			if count := utf8.RuneCountInString(got); count != 128 {
				t.Fatalf("%s: expected 128 runes, got %d", tc.name, count)
			}
		}
	})

	t.Run("sanitizeRelativeDisplayPath truncates segments at 128 runes and full path at 512 runes", func(t *testing.T) {
		// Single segment over 128 multi-byte runes -> truncated to 128 valid runes.
		longSeg := strings.Repeat("あ", 140)
		gotSeg := sanitizeRelativeDisplayPath("folder/" + longSeg)
		if !utf8.ValidString(gotSeg) {
			t.Fatalf("expected valid UTF-8 for long segment, got invalid string")
		}
		parts := strings.Split(gotSeg, "/")
		if len(parts) != 2 || utf8.RuneCountInString(parts[1]) != 128 {
			t.Fatalf("expected segment truncated to 128 runes, got %d parts (seg len=%d)", len(parts), utf8.RuneCountInString(parts[1]))
		}

		// Multi-segment path over 512 multi-byte runes -> truncated to 512 valid runes.
		seg := strings.Repeat("🎉", 120)
		longPath := strings.Join([]string{seg, seg, seg, seg, seg}, "/") // 604 runes, >2400 bytes
		gotPath := sanitizeRelativeDisplayPath(longPath)
		if !utf8.ValidString(gotPath) {
			t.Fatalf("expected valid UTF-8 for long path, got invalid string")
		}
		if count := utf8.RuneCountInString(gotPath); count != 512 {
			t.Fatalf("expected 512 runes for truncated path, got %d", count)
		}
	})
}

func TestDirectPipeDownloadEncodesNonASCIIHeaders(t *testing.T) {
	srv, _, sec := newDirectTestServerWithSec(t)
	bob := dialTestWS(t, srv.URL, "?name=Bob")
	initB := bob.waitForType(t, "init")
	bobID, _ := initB["clientId"].(string)

	cases := []struct {
		name         string
		filename     string
		relativePath string
		wantRelHdr   string
	}{
		{
			name:         "ASCII path stays unencoded",
			filename:     "report.pdf",
			relativePath: "docs/2026/report.pdf",
			wantRelHdr:   "docs/2026/report.pdf",
		},
		{
			name:         "accented filename and path",
			filename:     "résumé.pdf",
			relativePath: "café/résumé.pdf",
			wantRelHdr:   "caf%C3%A9/r%C3%A9sum%C3%A9.pdf",
		},
		{
			name:         "CJK filename and path",
			filename:     "レポート.pdf",
			relativePath: "写真/東京/レポート.pdf",
			wantRelHdr:   "%E5%86%99%E7%9C%9F/%E6%9D%B1%E4%BA%AC/%E3%83%AC%E3%83%9D%E3%83%BC%E3%83%88.pdf",
		},
		{
			name:         "Cyrillic filename and path",
			filename:     "отчёт.txt",
			relativePath: "документы/отчёт.txt",
			wantRelHdr:   "%D0%B4%D0%BE%D0%BA%D1%83%D0%BC%D0%B5%D0%BD%D1%82%D1%8B/%D0%BE%D1%82%D1%87%D1%91%D1%82.txt",
		},
		{
			name:         "emoji filename and path",
			filename:     "🎉 party.png",
			relativePath: "📁/🎉 party.png",
			wantRelHdr:   "%F0%9F%93%81/%F0%9F%8E%89%20party.png",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			payload := []byte("payload-" + tc.name)
			extra := fmt.Sprintf(`,"relativePath":%q`, tc.relativePath)
			status, offer := postDirectOffer(t, sec, srv.URL, "alice", bobID, tc.filename, len(payload), false, extra)
			if status != http.StatusCreated || offer.PipeID == "" {
				t.Fatalf("expected 201 offer, got %d", status)
			}

			var wg sync.WaitGroup
			var gotRelHdr, gotDispHdr string
			var gotBody []byte
			wg.Add(2)
			go func() {
				defer wg.Done()
				uReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/direct-pipe/"+offer.PipeID+"/upload", bytes.NewReader(payload))
				uReq.AddCookie(&http.Cookie{Name: security.DeviceCookieName, Value: sec.SignDeviceToken("alice")})
				uRes, err := http.DefaultClient.Do(uReq)
				if err == nil {
					uRes.Body.Close()
				}
			}()
			go func() {
				defer wg.Done()
				time.Sleep(15 * time.Millisecond)
				dReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/direct-pipe/"+offer.PipeID+"/download", nil)
				dReq.AddCookie(&http.Cookie{Name: security.DeviceCookieName, Value: sec.SignDeviceToken(bobID)})
				dRes, err := http.DefaultClient.Do(dReq)
				if err == nil {
					defer dRes.Body.Close()
					gotRelHdr = dRes.Header.Get("X-AirBridge-Relative-Path")
					gotDispHdr = dRes.Header.Get("Content-Disposition")
					gotBody, _ = io.ReadAll(dRes.Body)
				}
			}()
			wg.Wait()

			if !bytes.Equal(gotBody, payload) {
				t.Fatalf("unexpected body: got %q, want %q", string(gotBody), string(payload))
			}
			if gotRelHdr != tc.wantRelHdr {
				t.Fatalf("X-AirBridge-Relative-Path = %q, want %q", gotRelHdr, tc.wantRelHdr)
			}
			for i := 0; i < len(gotRelHdr); i++ {
				if gotRelHdr[i] < 0x20 || gotRelHdr[i] > 0x7e {
					t.Fatalf("X-AirBridge-Relative-Path contains non-ASCII byte 0x%02x", gotRelHdr[i])
				}
			}
			wantDisp := formatContentDisposition("attachment", tc.filename)
			if gotDispHdr != wantDisp {
				t.Fatalf("Content-Disposition = %q, want %q", gotDispHdr, wantDisp)
			}
			if !strings.Contains(gotDispHdr, `filename="`) || !strings.Contains(gotDispHdr, `filename*=UTF-8''`) {
				t.Fatalf("Content-Disposition missing RFC 5987 fields: %q", gotDispHdr)
			}
		})
	}
}

func TestDirectPipeResumableStartOffsetAndPartialContent(t *testing.T) {
	srv, upDir, sec := newDirectTestServerWithSec(t)

	bob := dialTestWS(t, srv.URL, "?name=Bob")
	initB := bob.waitForType(t, "init")
	bobID, _ := initB["clientId"].(string)

	fullPayload := bytes.Repeat([]byte("RESUMABLE-DIRECT-PIPE-CHUNK-"), 2048)
	totalSize := len(fullPayload)
	resumeOffset := totalSize / 2
	tailPayload := fullPayload[resumeOffset:]

	// Invalid offsets must be rejected with 400 Bad Request
	invalidCases := []struct {
		name  string
		extra string
		size  int
	}{
		{"negative offset", `,"startOffset":-1`, totalSize},
		{"offset equals size", fmt.Sprintf(`,"startOffset":%d`, totalSize), totalSize},
		{"offset exceeds size", fmt.Sprintf(`,"startOffset":%d`, totalSize+10), totalSize},
		{"positive offset on zero size", `,"startOffset":1`, 0},
	}
	for _, tc := range invalidCases {
		t.Run(tc.name, func(t *testing.T) {
			status, _ := postDirectOffer(t, sec, srv.URL, "alice", bobID, "bad.bin", tc.size, false, tc.extra)
			if status != http.StatusBadRequest {
				t.Fatalf("%s: expected 400, got %d", tc.name, status)
			}
		})
	}

	// Valid resumed offer streams only tail bytes with 206 Partial Content
	extra := fmt.Sprintf(`,"startOffset":%d`, resumeOffset)
	status, offer := postDirectOffer(t, sec, srv.URL, "alice", bobID, "video.mp4", totalSize, false, extra)
	if status != http.StatusCreated || offer.PipeID == "" {
		t.Fatalf("expected 201 offer, got %d", status)
	}
	if offer.StartOffset != int64(resumeOffset) {
		t.Fatalf("expected offer.StartOffset=%d, got %d", resumeOffset, offer.StartOffset)
	}

	var wg sync.WaitGroup
	var upStatus int
	var upBody struct {
		Success     bool  `json:"success"`
		Bytes       int64 `json:"bytes"`
		Transferred int64 `json:"transferred"`
		Total       int64 `json:"total"`
	}
	var dlStatus int
	var gotStartHdr, gotRangeHdr, gotLenHdr string
	var gotTail []byte
	wg.Add(2)
	go func() {
		defer wg.Done()
		uReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/direct-pipe/"+offer.PipeID+"/upload", bytes.NewReader(tailPayload))
		uReq.AddCookie(&http.Cookie{Name: security.DeviceCookieName, Value: sec.SignDeviceToken("alice")})
		uRes, err := http.DefaultClient.Do(uReq)
		if err == nil {
			upStatus = uRes.StatusCode
			_ = json.NewDecoder(uRes.Body).Decode(&upBody)
			uRes.Body.Close()
		}
	}()
	go func() {
		defer wg.Done()
		time.Sleep(15 * time.Millisecond)
		dReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/direct-pipe/"+offer.PipeID+"/download", nil)
		dReq.AddCookie(&http.Cookie{Name: security.DeviceCookieName, Value: sec.SignDeviceToken(bobID)})
		dRes, err := http.DefaultClient.Do(dReq)
		if err == nil {
			defer dRes.Body.Close()
			dlStatus = dRes.StatusCode
			gotStartHdr = dRes.Header.Get("X-AirBridge-Start-Offset")
			gotRangeHdr = dRes.Header.Get("Content-Range")
			gotLenHdr = dRes.Header.Get("Content-Length")
			gotTail, _ = io.ReadAll(dRes.Body)
		}
	}()
	wg.Wait()

	if upStatus != http.StatusOK || !upBody.Success {
		t.Fatalf("expected 200 upload success, got %d %+v", upStatus, upBody)
	}
	if upBody.Bytes != int64(len(tailPayload)) {
		t.Fatalf("expected uploaded bytes=%d, got %d", len(tailPayload), upBody.Bytes)
	}
	if upBody.Transferred != int64(totalSize) || upBody.Total != int64(totalSize) {
		t.Fatalf("expected total transferred=%d/%d, got %d/%d", totalSize, totalSize, upBody.Transferred, upBody.Total)
	}
	if dlStatus != http.StatusPartialContent {
		t.Fatalf("expected 206 Partial Content, got %d", dlStatus)
	}
	if gotStartHdr != fmt.Sprintf("%d", resumeOffset) {
		t.Fatalf("expected X-AirBridge-Start-Offset=%d, got %q", resumeOffset, gotStartHdr)
	}
	wantRange := fmt.Sprintf("bytes %d-%d/%d", resumeOffset, totalSize-1, totalSize)
	if gotRangeHdr != wantRange {
		t.Fatalf("expected Content-Range=%q, got %q", wantRange, gotRangeHdr)
	}
	if gotLenHdr != fmt.Sprintf("%d", len(tailPayload)) {
		t.Fatalf("expected Content-Length=%d, got %q", len(tailPayload), gotLenHdr)
	}
	if !bytes.Equal(gotTail, tailPayload) {
		t.Fatalf("downloaded tail mismatch: got %d bytes, want %d bytes", len(gotTail), len(tailPayload))
	}
	// Verify zero-disk invariant: uploads directory remains empty
	entries, _ := os.ReadDir(upDir)
	if len(entries) != 0 {
		t.Fatalf("expected zero disk files in uploads dir, found %d", len(entries))
	}
}
