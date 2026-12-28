package httpapi

import (
	"bytes"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/config"
	"github.com/ursishant/airbridge/server-go/internal/netinfo"
	"github.com/ursishant/airbridge/server-go/internal/preflight"
	"github.com/ursishant/airbridge/server-go/internal/security"
	"github.com/ursishant/airbridge/server-go/internal/share"
	"github.com/ursishant/airbridge/server-go/internal/state"
	"github.com/ursishant/airbridge/server-go/internal/uploads"
	"github.com/ursishant/airbridge/server-go/internal/vault"
)

func newReceiveReviewTestEnv(t *testing.T, pfOpts preflight.Options) (*httptest.Server, *Server, *security.Manager, string) {
	t.Helper()
	upDir := t.TempDir()
	dataDir := t.TempDir()
	store, err := vault.Open(upDir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })

	upMgr, err := uploads.Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = upMgr.Close() })

	sec := security.New()
	st := state.New()
	sh := share.New()
	pf := preflight.New(pfOpts)

	srv := New(
		config.Config{Port: 3000, UploadsDir: upDir, DataDir: dataDir, Version: "test"},
		store,
		netinfo.Info{PrimaryIP: "127.0.0.1", Hostname: "TestHost"},
		Options{
			State:     st,
			Security:  sec,
			Shares:    sh,
			Uploads:   upMgr,
			Preflight: pf,
		},
	)
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)
	return ts, srv, sec, upDir
}

func waitForWSEvent(t *testing.T, ws *testWSClient, wantType string) map[string]any {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		msg := ws.readJSON(t)
		if typ, _ := msg["type"].(string); typ == wantType {
			return msg
		}
	}
	t.Fatalf("timed out waiting for WebSocket event %q", wantType)
	return nil
}

func TestReceiveReviewEndToEndFlow(t *testing.T) {
	ts, _, sec, upDir := newReceiveReviewTestEnv(t, preflight.Options{
		PendingTimeout: 10 * time.Second,
		ApprovedTTL:    5 * time.Minute,
	})
	altDir := t.TempDir()
	hostTok := sec.HostSecret()
	peerATok := sec.SignDeviceToken("peer-a")
	peerBTok := sec.SignDeviceToken("peer-b")

	// Seed an existing file to exercise collision preview and rename.
	if err := os.WriteFile(filepath.Join(upDir, "notes.txt"), []byte("existing"), 0o644); err != nil {
		t.Fatal(err)
	}

	// Connect host WebSocket so we can verify incoming_transfer_review and incoming_transfer_review_resolved.
	hostWS := dialTestWS(t, ts.URL, "?name=HostMac")
	_ = hostWS.readJSON(t) // init

	// Enable requireReceiveReview via room settings endpoint.
	toggleRes := doHostJSON(t, http.MethodPost, ts.URL+"/api/office/room-settings", hostTok, `{"requireReceiveReview":true}`)
	if toggleRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 toggling requireReceiveReview, got %d", toggleRes.StatusCode)
	}
	toggleRes.Body.Close()
	_ = waitForWSEvent(t, hostWS, "room_settings_updated")

	// 1. Loopback host upload-preflight fast-paths to approved even with requireReceiveReview enabled.
	hostPFReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/upload-preflight", strings.NewReader(`{"sender":"HostMac","files":[{"relativePath":"notes.txt","name":"notes.txt","size":8}]}`))
	hostPFReq.Header.Set("Content-Type", "application/json")
	hostPFRes, err := http.DefaultClient.Do(hostPFReq)
	if err != nil {
		t.Fatal(err)
	}
	var hostPFBody map[string]any
	_ = json.NewDecoder(hostPFRes.Body).Decode(&hostPFBody)
	hostPFRes.Body.Close()
	if hostPFRes.StatusCode != http.StatusOK || hostPFBody["status"] != "approved" {
		t.Fatalf("expected host preflight fast-path approved, got %d %v", hostPFRes.StatusCode, hostPFBody)
	}

	// 2. Non-host peer upload-preflight pauses in pending and broadcasts incoming_transfer_review to host WS.
	peerPFReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/upload-preflight", strings.NewReader(`{"sender":"PeerA","files":[{"relativePath":"notes.txt","name":"notes.txt","size":12}]}`))
	peerPFReq.Header.Set("Content-Type", "application/json")
	peerPFReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
	peerPFReq.Header.Set("x-airbridge-device-token", peerATok)
	peerPFRes, err := http.DefaultClient.Do(peerPFReq)
	if err != nil {
		t.Fatal(err)
	}
	var peerPFBody struct {
		Success        bool   `json:"success"`
		Status         string `json:"status"`
		SessionID      string `json:"sessionId"`
		CollisionCount int    `json:"collisionCount"`
	}
	_ = json.NewDecoder(peerPFRes.Body).Decode(&peerPFBody)
	peerPFRes.Body.Close()
	if peerPFRes.StatusCode != http.StatusOK || peerPFBody.Status != "pending" || peerPFBody.SessionID == "" || peerPFBody.CollisionCount != 1 {
		t.Fatalf("expected pending peer preflight with collisionCount=1, got %d %+v", peerPFRes.StatusCode, peerPFBody)
	}

	reviewEvt := waitForWSEvent(t, hostWS, "incoming_transfer_review")
	sessionMap, _ := reviewEvt["session"].(map[string]any)
	if sessionMap == nil || sessionMap["sessionId"] != peerPFBody.SessionID {
		t.Fatalf("unexpected incoming_transfer_review WS payload: %#v", reviewEvt)
	}

	// 3. Another peer device polling status is rejected with HTTP 403.
	otherPollReq, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/upload-preflight/"+peerPFBody.SessionID+"/status", nil)
	otherPollReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
	otherPollReq.Header.Set("x-airbridge-device-token", peerBTok)
	otherPollRes, err := http.DefaultClient.Do(otherPollReq)
	if err != nil {
		t.Fatal(err)
	}
	otherPollRes.Body.Close()
	if otherPollRes.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for other device polling status, got %d", otherPollRes.StatusCode)
	}

	// 4. Non-host callers are rejected with HTTP 403 on preview and decision endpoints.
	for _, ep := range []string{"preview", "decision"} {
		badReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/upload-preflight/"+peerPFBody.SessionID+"/"+ep, strings.NewReader(`{"approved":true}`))
		badReq.Header.Set("Content-Type", "application/json")
		badReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
		badReq.Header.Set("x-airbridge-device-token", peerATok)
		badRes, err := http.DefaultClient.Do(badReq)
		if err != nil {
			t.Fatal(err)
		}
		badRes.Body.Close()
		if badRes.StatusCode != http.StatusForbidden {
			t.Fatalf("expected 403 for non-host %s, got %d", ep, badRes.StatusCode)
		}
	}

	// 5. Verified host previews rename and destination override.
	prevBodyBytes, _ := json.Marshal(map[string]any{
		"destinationOverride": altDir,
		"renames":             map[string]string{"notes.txt": "notes-renamed.txt"},
	})
	prevRes := doHostJSON(t, http.MethodPost, ts.URL+"/api/upload-preflight/"+peerPFBody.SessionID+"/preview", hostTok, string(prevBodyBytes))
	var prevOut struct {
		Success        bool `json:"success"`
		CollisionCount int  `json:"collisionCount"`
	}
	_ = json.NewDecoder(prevRes.Body).Decode(&prevOut)
	prevRes.Body.Close()
	if prevRes.StatusCode != http.StatusOK || !prevOut.Success || prevOut.CollisionCount != 0 {
		t.Fatalf("expected 200 preview with 0 collisions, got %d %+v", prevRes.StatusCode, prevOut)
	}

	// 6. PeerA starts long-poll status?waitMs=5000 while host approves.
	type pollOutcome struct {
		code  int
		token string
		stat  string
	}
	pollCh := make(chan pollOutcome, 1)
	go func() {
		pReq, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/upload-preflight/"+peerPFBody.SessionID+"/status?waitMs=5000", nil)
		pReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
		pReq.Header.Set("x-airbridge-device-token", peerATok)
		pRes, pErr := http.DefaultClient.Do(pReq)
		if pErr != nil {
			pollCh <- pollOutcome{code: 0}
			return
		}
		defer pRes.Body.Close()
		var out struct {
			Status        string `json:"status"`
			TransferToken string `json:"transferToken"`
		}
		_ = json.NewDecoder(pRes.Body).Decode(&out)
		pollCh <- pollOutcome{code: pRes.StatusCode, token: out.TransferToken, stat: out.Status}
	}()

	time.Sleep(40 * time.Millisecond)

	decPayload, _ := json.Marshal(map[string]any{
		"approved":            true,
		"destinationOverride": altDir,
		"renames":             map[string]string{"notes.txt": "notes-renamed.txt"},
	})
	decRes := doHostJSON(t, http.MethodPost, ts.URL+"/api/upload-preflight/"+peerPFBody.SessionID+"/decision", hostTok, string(decPayload))
	var decOut struct {
		Success       bool   `json:"success"`
		Status        string `json:"status"`
		TransferToken string `json:"transferToken"`
	}
	_ = json.NewDecoder(decRes.Body).Decode(&decOut)
	decRes.Body.Close()
	if decRes.StatusCode != http.StatusOK || !decOut.Success || decOut.Status != "approved" || decOut.TransferToken == "" {
		t.Fatalf("expected approved decision with transferToken, got %d %+v", decRes.StatusCode, decOut)
	}

	resolvedEvt := waitForWSEvent(t, hostWS, "incoming_transfer_review_resolved")
	if resolvedEvt["sessionId"] != peerPFBody.SessionID || resolvedEvt["status"] != "approved" {
		t.Fatalf("unexpected incoming_transfer_review_resolved event: %#v", resolvedEvt)
	}

	select {
	case po := <-pollCh:
		if po.code != http.StatusOK || po.stat != "approved" || po.token != decOut.TransferToken {
			t.Fatalf("long-poll returned unexpected result: %+v", po)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("long-poll status did not complete promptly after host decision")
	}

	// 7. Direct non-host uploads without approval token fail with 403 on /api/upload, /api/upload-parallel, /api/upload-snap.
	postMultipart := func(urlPath, token string, fields map[string]string, fileField, fileName, content string) *http.Response {
		var buf bytes.Buffer
		mw := multipart.NewWriter(&buf)
		for k, v := range fields {
			_ = mw.WriteField(k, v)
		}
		fw, _ := mw.CreateFormFile(fileField, fileName)
		_, _ = io.WriteString(fw, content)
		_ = mw.Close()

		req, _ := http.NewRequest(http.MethodPost, ts.URL+urlPath, &buf)
		req.Header.Set("Content-Type", mw.FormDataContentType())
		req.Header.Set("X-Airbridge-Simulated-Peer", "1")
		req.Header.Set("x-airbridge-device-token", peerATok)
		if token != "" {
			req.Header.Set("X-Airbridge-Preflight-Token", token)
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		return res
	}

	noTokUpload := postMultipart("/api/upload", "", nil, "files", "notes.txt", "blocked")
	noTokUpload.Body.Close()
	if noTokUpload.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 on /api/upload without preflight token, got %d", noTokUpload.StatusCode)
	}

	noTokParallel := postMultipart("/api/upload-parallel", "", map[string]string{
		"fileId":      "file_no_tok_1",
		"filename":    "notes.txt",
		"chunkIndex":  "0",
		"totalChunks": "1",
	}, "chunk", "notes.txt", "blocked")
	noTokParallel.Body.Close()
	if noTokParallel.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 on /api/upload-parallel without preflight token, got %d", noTokParallel.StatusCode)
	}

	noTokSnap := postMultipart("/api/upload-snap", "", nil, "file", "snap.jpg", "blocked")
	noTokSnap.Body.Close()
	if noTokSnap.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 on /api/upload-snap without preflight token, got %d", noTokSnap.StatusCode)
	}

	// 8. Non-host uploads WITH valid approval token succeed and apply rename + destination override.
	okUpload := postMultipart("/api/upload", decOut.TransferToken, nil, "files", "notes.txt", "approved-body")
	okUpload.Body.Close()
	if okUpload.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on /api/upload with valid token, got %d", okUpload.StatusCode)
	}
	savedBytes, err := os.ReadFile(filepath.Join(altDir, "notes-renamed.txt"))
	if err != nil || string(savedBytes) != "approved-body" {
		t.Fatalf("expected approved file in altDir/notes-renamed.txt, got %q (err=%v)", savedBytes, err)
	}

	okParallel := postMultipart("/api/upload-parallel", decOut.TransferToken, map[string]string{
		"fileId":      "file_with_tok_1",
		"filename":    "chunked.txt",
		"chunkIndex":  "0",
		"totalChunks": "1",
	}, "chunk", "chunked.txt", "parallel-ok")
	okParallel.Body.Close()
	if okParallel.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on /api/upload-parallel with valid token, got %d", okParallel.StatusCode)
	}

	okSnap := postMultipart("/api/upload-snap", decOut.TransferToken, nil, "file", "snap.jpg", "snap-ok")
	okSnap.Body.Close()
	if okSnap.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on /api/upload-snap with valid token, got %d", okSnap.StatusCode)
	}
}

func TestReceiveReviewDeclineAndExpiry(t *testing.T) {
	ts, srv, sec, _ := newReceiveReviewTestEnv(t, preflight.Options{
		PendingTimeout: 120 * time.Millisecond,
		ApprovedTTL:    5 * time.Minute,
	})
	hostTok := sec.HostSecret()
	peerTok := sec.SignDeviceToken("peer-decline")

	cur := srv.state.RoomSettings()
	cur.RequireReceiveReview = true
	srv.state.SetRoomSettings(cur)

	createPending := func(name string) string {
		req, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/upload-preflight", strings.NewReader(`{"sender":"Peer","files":[{"relativePath":"`+name+`","name":"`+name+`","size":5}]}`))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Airbridge-Simulated-Peer", "1")
		req.Header.Set("x-airbridge-device-token", peerTok)
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		var out struct {
			Status    string `json:"status"`
			SessionID string `json:"sessionId"`
		}
		_ = json.NewDecoder(res.Body).Decode(&out)
		if res.StatusCode != http.StatusOK || out.Status != "pending" {
			t.Fatalf("expected pending preflight, got %d %+v", res.StatusCode, out)
		}
		return out.SessionID
	}

	// 1. Decline flow.
	decID := createPending("declined.txt")
	decRes := doHostJSON(t, http.MethodPost, ts.URL+"/api/upload-preflight/"+decID+"/decision", hostTok, `{"approved":false}`)
	decRes.Body.Close()
	if decRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 declining session, got %d", decRes.StatusCode)
	}
	stReq, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/upload-preflight/"+decID+"/status", nil)
	stReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
	stReq.Header.Set("x-airbridge-device-token", peerTok)
	stRes, err := http.DefaultClient.Do(stReq)
	if err != nil {
		t.Fatal(err)
	}
	var stOut struct {
		Status    string `json:"status"`
		ErrorCode string `json:"errorCode"`
	}
	_ = json.NewDecoder(stRes.Body).Decode(&stOut)
	stRes.Body.Close()
	if stOut.Status != "declined" || stOut.ErrorCode != preflight.ErrCodeTransferDeclined {
		t.Fatalf("expected declined status, got %+v", stOut)
	}

	// 2. Expiry flow via long-poll.
	expID := createPending("expiring.txt")
	expReq, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/upload-preflight/"+expID+"/status?waitMs=1000", nil)
	expReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
	expReq.Header.Set("x-airbridge-device-token", peerTok)
	expRes, err := http.DefaultClient.Do(expReq)
	if err != nil {
		t.Fatal(err)
	}
	var expOut struct {
		Status    string `json:"status"`
		ErrorCode string `json:"errorCode"`
	}
	_ = json.NewDecoder(expRes.Body).Decode(&expOut)
	expRes.Body.Close()
	if expRes.StatusCode != http.StatusOK || expOut.Status != "expired" || expOut.ErrorCode != preflight.ErrCodeTransferTimedOut {
		t.Fatalf("expected expired status after timeout, got %d %+v", expRes.StatusCode, expOut)
	}
}

func TestReceiveShareLinkEnforcesRequireReceiveReview(t *testing.T) {
	ts, srv, sec, _ := newReceiveReviewTestEnv(t, preflight.Options{})
	hostTok := sec.HostSecret()

	// Create receive link with autoAccept: true while requireReceiveReview is false.
	cr := doHostJSON(t, http.MethodPost, ts.URL+"/api/share-links", hostTok, `{"mode":"receive","name":"Drop","autoAccept":true}`)
	if cr.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 creating receive share link, got %d", cr.StatusCode)
	}
	var created struct {
		Token      string `json:"token"`
		AutoAccept bool   `json:"autoAccept"`
	}
	_ = json.NewDecoder(cr.Body).Decode(&created)
	cr.Body.Close()
	if created.Token == "" || !created.AutoAccept {
		t.Fatalf("expected receive link with autoAccept=true, got %+v", created)
	}

	// Meta reports autoAccept=true while requireReceiveReview is off.
	metaOffRes, err := http.Get(ts.URL + "/api/share/" + created.Token + "/meta")
	if err != nil {
		t.Fatal(err)
	}
	var metaOff struct {
		AutoAccept bool `json:"autoAccept"`
	}
	_ = json.NewDecoder(metaOffRes.Body).Decode(&metaOff)
	metaOffRes.Body.Close()
	if !metaOff.AutoAccept {
		t.Fatalf("expected autoAccept=true before requireReceiveReview enabled")
	}

	// Enable requireReceiveReview.
	cur := srv.state.RoomSettings()
	cur.RequireReceiveReview = true
	srv.state.SetRoomSettings(cur)

	// Meta now reports autoAccept=false.
	metaOnRes, err := http.Get(ts.URL + "/api/share/" + created.Token + "/meta")
	if err != nil {
		t.Fatal(err)
	}
	var metaOn struct {
		Mode       string `json:"mode"`
		AutoAccept bool   `json:"autoAccept"`
	}
	_ = json.NewDecoder(metaOnRes.Body).Decode(&metaOn)
	metaOnRes.Body.Close()
	if metaOnRes.StatusCode != http.StatusOK || metaOn.Mode != "receive" || metaOn.AutoAccept {
		t.Fatalf("expected receive meta with autoAccept=false when requireReceiveReview=true, got %d %+v", metaOnRes.StatusCode, metaOn)
	}

	// Access request stays pending instead of auto-approving.
	reqAccess, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/share/"+created.Token+"/request-access", strings.NewReader(`{"action":"upload","fileNames":["a.txt"],"totalSize":4}`))
	reqAccess.Header.Set("Content-Type", "application/json")
	accRes, err := http.DefaultClient.Do(reqAccess)
	if err != nil {
		t.Fatal(err)
	}
	var accBody struct {
		Status string `json:"status"`
	}
	_ = json.NewDecoder(accRes.Body).Decode(&accBody)
	accRes.Body.Close()
	if accRes.StatusCode != http.StatusAccepted || accBody.Status != "pending" {
		t.Fatalf("expected 202 pending access request when requireReceiveReview=true, got %d %+v", accRes.StatusCode, accBody)
	}

	// Unapproved direct upload to the receive link is blocked with HTTP 403.
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	fw, _ := mw.CreateFormFile("files", "unapproved.txt")
	_, _ = io.WriteString(fw, "nope")
	_ = mw.Close()
	upReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/share/"+created.Token+"/upload", &buf)
	upReq.Header.Set("Content-Type", mw.FormDataContentType())
	upRes, err := http.DefaultClient.Do(upReq)
	if err != nil {
		t.Fatal(err)
	}
	upRes.Body.Close()
	if upRes.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 blocking unapproved receive-link upload, got %d", upRes.StatusCode)
	}
}
