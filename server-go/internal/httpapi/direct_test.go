package httpapi

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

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
	cfg := config.Config{Host: "127.0.0.1", Port: 5050, UploadsDir: upDir, DataDir: dataDir, Version: "2.0.0-beta.2"}
	info := netinfo.Info{PrimaryIP: "192.168.1.41", Hostname: "Mac"}
	srv := httptest.NewServer(New(cfg, store, info, Options{
		State:      st,
		Clips:      cs,
		Hub:        hb,
		Security:   security.New(),
		Shares:     share.New(),
		DirectPipe: dp,
	}).Handler())
	t.Cleanup(srv.Close)
	return srv, upDir
}

func TestDirectSignalPrivateRelayAndOfflineError(t *testing.T) {
	srv, _ := newDirectTestServer(t)

	alice := dialTestWS(t, srv.URL, "?name=Alice")
	bob := dialTestWS(t, srv.URL, "?name=Bob")
	initA := alice.readJSON(t) // init
	initB := bob.readJSON(t)   // init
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
	initB := bob.readJSON(t) // init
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
