package httpapi

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"image"
	"image/color"
	"image/jpeg"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/security"
)

type sseFrame struct {
	Event string
	Data  map[string]any
}

func readNextSSEEvent(t *testing.T, reader *bufio.Reader, timeout time.Duration) sseFrame {
	t.Helper()
	ch := make(chan sseFrame, 1)
	errCh := make(chan error, 1)
	go func() {
		var eventName string
		var dataLines []string
		for {
			line, err := reader.ReadString('\n')
			if err != nil {
				errCh <- err
				return
			}
			line = strings.TrimRight(line, "\r\n")
			if line == "" {
				if len(dataLines) > 0 {
					var payload map[string]any
					_ = json.Unmarshal([]byte(strings.Join(dataLines, "\n")), &payload)
					ch <- sseFrame{Event: eventName, Data: payload}
					return
				}
				eventName = ""
				continue
			}
			if strings.HasPrefix(line, ":") {
				continue
			}
			if strings.HasPrefix(line, "event:") {
				eventName = strings.TrimSpace(strings.TrimPrefix(line, "event:"))
			} else if strings.HasPrefix(line, "data:") {
				dataLines = append(dataLines, strings.TrimSpace(strings.TrimPrefix(line, "data:")))
			}
		}
	}()
	select {
	case ev := <-ch:
		return ev
	case err := <-errCh:
		t.Fatalf("SSE stream read error: %v", err)
		return sseFrame{}
	case <-time.After(timeout):
		t.Fatalf("timed out waiting for SSE event after %v", timeout)
		return sseFrame{}
	}
}

func TestQRJoinTicketMintRedeemExpiryAndRateLimit(t *testing.T) {
	srv, _, _, sec := newPhase4TestServer(t)

	// Enable Office Security (PIN only, no approval).
	cfgReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/office/configure", strings.NewReader(`{"enabled":true,"requireApproval":false,"pin":"4829"}`))
	cfgReq.Header.Set("Content-Type", "application/json")
	cfgReq.Header.Set("X-AirBridge-Host-Token", sec.HostSecret())
	cfgRes, err := http.DefaultClient.Do(cfgReq)
	if err != nil {
		t.Fatal(err)
	}
	cfgRes.Body.Close()

	// Simulated peer cannot mint a join ticket.
	peerMintReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/office/join-ticket", nil)
	peerMintReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
	peerMintRes, err := http.DefaultClient.Do(peerMintReq)
	if err != nil {
		t.Fatal(err)
	}
	peerMintRes.Body.Close()
	if peerMintRes.StatusCode != http.StatusUnauthorized && peerMintRes.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 401/403 for peer join-ticket mint, got %d", peerMintRes.StatusCode)
	}

	// Loopback requests without a valid host token header cannot mint a join ticket.
	for _, tc := range []struct {
		name   string
		url    string
		header string
	}{
		{name: "missing token", url: srv.URL + "/api/office/join-ticket"},
		{name: "invalid token", url: srv.URL + "/api/office/join-ticket", header: "invalid-token"},
		{name: "query token only", url: srv.URL + "/api/office/join-ticket?hostToken=" + sec.HostSecret()},
	} {
		req, _ := http.NewRequest(http.MethodPost, tc.url, nil)
		req.Header.Set("Content-Type", "application/json")
		if tc.header != "" {
			req.Header.Set("X-AirBridge-Host-Token", tc.header)
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode != http.StatusForbidden {
			t.Fatalf("%s: expected 403 for loopback join-ticket mint, got %d", tc.name, res.StatusCode)
		}
	}

	// Host mints a join ticket via loopback with a valid host token header.
	mintReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/office/join-ticket", nil)
	mintReq.Header.Set("Content-Type", "application/json")
	mintReq.Header.Set("X-AirBridge-Host-Token", sec.HostSecret())
	mintRes, err := http.DefaultClient.Do(mintReq)
	if err != nil {
		t.Fatal(err)
	}
	var mintBody struct {
		Success     bool   `json:"success"`
		Ticket      string `json:"ticket"`
		ExpiresInMs int64  `json:"expiresInMs"`
		ExpiresAt   int64  `json:"expiresAt"`
	}
	_ = json.NewDecoder(mintRes.Body).Decode(&mintBody)
	mintRes.Body.Close()
	if mintRes.StatusCode != http.StatusOK || !mintBody.Success || len(mintBody.Ticket) < 32 || mintBody.ExpiresInMs != (5*time.Minute).Milliseconds() {
		t.Fatalf("unexpected join-ticket response: status=%d body=%+v", mintRes.StatusCode, mintBody)
	}

	// Peer redeems the single-use ticket and gets signed session + device cookies.
	redeemReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/office/redeem-ticket", strings.NewReader(`{"ticket":"`+mintBody.Ticket+`","deviceName":"Pixel"}`))
	redeemReq.Header.Set("Content-Type", "application/json")
	redeemReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
	redeemRes, err := http.DefaultClient.Do(redeemReq)
	if err != nil {
		t.Fatal(err)
	}
	cookies := redeemRes.Cookies()
	var redeemBody struct {
		Success  bool   `json:"success"`
		Approved bool   `json:"approved"`
		DeviceID string `json:"deviceId"`
		Token    string `json:"token"`
	}
	_ = json.NewDecoder(redeemRes.Body).Decode(&redeemBody)
	redeemRes.Body.Close()
	if redeemRes.StatusCode != http.StatusOK || !redeemBody.Success || !redeemBody.Approved || redeemBody.DeviceID == "" || redeemBody.Token == "" || len(cookies) < 2 {
		t.Fatalf("unexpected redeem-ticket response: status=%d cookies=%d body=%+v", redeemRes.StatusCode, len(cookies), redeemBody)
	}

	// Redeemed cookies authorize /api/files.
	filesReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/files", nil)
	filesReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
	for _, c := range cookies {
		filesReq.AddCookie(c)
	}
	filesRes, err := http.DefaultClient.Do(filesReq)
	if err != nil {
		t.Fatal(err)
	}
	filesRes.Body.Close()
	if filesRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on /api/files after ticket redemption, got %d", filesRes.StatusCode)
	}

	// Reusing the same ticket fails with 401.
	reuseReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/office/redeem-ticket", strings.NewReader(`{"ticket":"`+mintBody.Ticket+`"}`))
	reuseReq.Header.Set("Content-Type", "application/json")
	reuseReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
	reuseRes, err := http.DefaultClient.Do(reuseReq)
	if err != nil {
		t.Fatal(err)
	}
	reuseRes.Body.Close()
	if reuseRes.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 on ticket reuse, got %d", reuseRes.StatusCode)
	}

	// Expired ticket is rejected and pruned.
	expiredTicket, _ := sec.IssueJoinTicket(10 * time.Millisecond)
	time.Sleep(25 * time.Millisecond)
	sec.PruneExpired()
	if sec.RedeemJoinTicket(expiredTicket) {
		t.Fatal("expected expired ticket redemption to fail")
	}

	// Rate limit kicks in after 20 non-loopback attempts per minute.
	hit429 := false
	for i := 0; i < 25; i++ {
		req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/office/redeem-ticket", strings.NewReader(`{"ticket":"invalid"}`))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Airbridge-Simulated-Peer", "1")
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode == http.StatusTooManyRequests {
			hit429 = true
			break
		}
	}
	if !hit429 {
		t.Fatal("expected 429 Too Many Requests from /api/office/redeem-ticket rate limiter")
	}
}

func TestPairingEventsSSECredentialConsumedApprovalAndCaps(t *testing.T) {
	srv, _, _, sec := newPhase4TestServer(t)

	// Enable Office Security with host approval required.
	cfgReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/office/configure", strings.NewReader(`{"enabled":true,"requireApproval":true,"pin":"4829"}`))
	cfgReq.Header.Set("Content-Type", "application/json")
	cfgReq.Header.Set("X-AirBridge-Host-Token", sec.HostSecret())
	cfgRes, _ := http.DefaultClient.Do(cfgReq)
	cfgRes.Body.Close()

	// Unauthenticated peer without device identity gets 401.
	unauthReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/office/pairing-events", nil)
	unauthReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
	unauthRes, err := http.DefaultClient.Do(unauthReq)
	if err != nil {
		t.Fatal(err)
	}
	unauthRes.Body.Close()
	if unauthRes.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 for unauthenticated pairing-events, got %d", unauthRes.StatusCode)
	}

	// Loopback requests without a valid host token or device identity get 401.
	for _, tc := range []struct {
		name          string
		url           string
		simulatedPeer bool
	}{
		{name: "loopback missing token", url: srv.URL + "/api/office/pairing-events"},
		{name: "loopback invalid token", url: srv.URL + "/api/office/pairing-events?hostToken=invalid-token"},
		{name: "off-loopback valid token", url: srv.URL + "/api/office/pairing-events?hostToken=" + sec.HostSecret(), simulatedPeer: true},
	} {
		req, _ := http.NewRequest(http.MethodGet, tc.url, nil)
		if tc.simulatedPeer {
			req.Header.Set("X-Airbridge-Simulated-Peer", "1")
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode != http.StatusUnauthorized {
			t.Fatalf("%s: expected 401 for pairing-events, got %d", tc.name, res.StatusCode)
		}
	}

	// Host connects to pairing-events on loopback using hostToken query param.
	hostCtx, hostCancel := context.WithCancel(context.Background())
	defer hostCancel()
	hostReq, _ := http.NewRequestWithContext(hostCtx, http.MethodGet, srv.URL+"/api/office/pairing-events?hostToken="+sec.HostSecret(), nil)
	hostRes, err := http.DefaultClient.Do(hostReq)
	if err != nil {
		t.Fatal(err)
	}
	defer hostRes.Body.Close()
	if hostRes.StatusCode != http.StatusOK || !strings.Contains(hostRes.Header.Get("Content-Type"), "text/event-stream") {
		t.Fatalf("expected 200 text/event-stream for host, got %d ct=%q", hostRes.StatusCode, hostRes.Header.Get("Content-Type"))
	}
	hostReader := bufio.NewReader(hostRes.Body)

	// Mint and redeem a QR join ticket -> host gets credential_consumed("ticket") and peer enters pending approval.
	mintReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/office/join-ticket", nil)
	mintReq.Header.Set("Content-Type", "application/json")
	mintReq.Header.Set("X-AirBridge-Host-Token", sec.HostSecret())
	mintRes, err := http.DefaultClient.Do(mintReq)
	if err != nil {
		t.Fatal(err)
	}
	var mintBody struct {
		Ticket string `json:"ticket"`
	}
	_ = json.NewDecoder(mintRes.Body).Decode(&mintBody)
	mintRes.Body.Close()
	if mintRes.StatusCode != http.StatusOK || mintBody.Ticket == "" {
		t.Fatalf("expected 200 with ticket from join-ticket, got %d body=%+v", mintRes.StatusCode, mintBody)
	}

	redeemReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/office/redeem-ticket", strings.NewReader(`{"ticket":"`+mintBody.Ticket+`","deviceName":"iPhone"}`))
	redeemReq.Header.Set("Content-Type", "application/json")
	redeemReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
	redeemRes, err := http.DefaultClient.Do(redeemReq)
	if err != nil {
		t.Fatal(err)
	}
	peerCookies := redeemRes.Cookies()
	var redeemBody struct {
		DeviceID        string `json:"deviceId"`
		PendingApproval bool   `json:"pendingApproval"`
	}
	_ = json.NewDecoder(redeemRes.Body).Decode(&redeemBody)
	redeemRes.Body.Close()
	if redeemRes.StatusCode != http.StatusAccepted || !redeemBody.PendingApproval || redeemBody.DeviceID == "" {
		t.Fatalf("expected 202 pendingApproval, got %d body=%+v", redeemRes.StatusCode, redeemBody)
	}

	ev1 := readNextSSEEvent(t, hostReader, 3*time.Second)
	if ev1.Event != "credential_consumed" || ev1.Data["credentialType"] != "ticket" {
		t.Fatalf("expected credential_consumed ticket event, got %+v", ev1)
	}

	// Pending peer connects to pairing-events with its cookies.
	peerCtx, peerCancel := context.WithCancel(context.Background())
	defer peerCancel()
	peerSSEReq, _ := http.NewRequestWithContext(peerCtx, http.MethodGet, srv.URL+"/api/office/pairing-events", nil)
	peerSSEReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
	for _, c := range peerCookies {
		peerSSEReq.AddCookie(c)
	}
	peerSSERes, err := http.DefaultClient.Do(peerSSEReq)
	if err != nil {
		t.Fatal(err)
	}
	defer peerSSERes.Body.Close()
	if peerSSERes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for pending peer pairing-events, got %d", peerSSERes.StatusCode)
	}
	peerReader := bufio.NewReader(peerSSERes.Body)
	// Read initial ": connected" comment to ensure subscription is registered before host approves.
	if line, err := peerReader.ReadString('\n'); err != nil || !strings.HasPrefix(line, ":") {
		t.Fatalf("expected initial SSE comment, got %q err=%v", line, err)
	}

	// Host approves the peer -> peer receives approval_resolved event.
	appReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/office/approve-device", strings.NewReader(`{"deviceId":"`+redeemBody.DeviceID+`","approved":true}`))
	appReq.Header.Set("Content-Type", "application/json")
	appReq.Header.Set("X-AirBridge-Host-Token", sec.HostSecret())
	appRes, err := http.DefaultClient.Do(appReq)
	if err != nil {
		t.Fatal(err)
	}
	appRes.Body.Close()
	if appRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 approve-device, got %d", appRes.StatusCode)
	}

	ev2 := readNextSSEEvent(t, peerReader, 3*time.Second)
	if ev2.Event != "approval_resolved" || ev2.Data["approved"] != true || ev2.Data["status"] != "approved" || ev2.Data["deviceId"] != redeemBody.DeviceID {
		t.Fatalf("expected approval_resolved approved event, got %+v", ev2)
	}

	// Already-approved peer reconnecting to pairing-events gets immediate approval_resolved flush.
	peerCancel()
	peerSSERes.Body.Close()
	immCtx, immCancel := context.WithCancel(context.Background())
	defer immCancel()
	immReq, _ := http.NewRequestWithContext(immCtx, http.MethodGet, srv.URL+"/api/office/pairing-events", nil)
	immReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
	for _, c := range peerCookies {
		immReq.AddCookie(c)
	}
	immRes, err := http.DefaultClient.Do(immReq)
	if err != nil {
		t.Fatal(err)
	}
	defer immRes.Body.Close()
	immReader := bufio.NewReader(immRes.Body)
	evImm := readNextSSEEvent(t, immReader, 3*time.Second)
	if evImm.Event != "approval_resolved" || evImm.Data["approved"] != true {
		t.Fatalf("expected immediate approval_resolved on reconnect, got %+v", evImm)
	}
	immCancel()
	immRes.Body.Close()

	// Redeeming a 6-digit pairing code also emits credential_consumed("code") to host.
	codeReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/office/pairing-code", nil)
	codeReq.Header.Set("Content-Type", "application/json")
	codeReq.Header.Set("X-AirBridge-Host-Token", sec.HostSecret())
	codeRes, _ := http.DefaultClient.Do(codeReq)
	var codeOut struct {
		Code string `json:"code"`
	}
	_ = json.NewDecoder(codeRes.Body).Decode(&codeOut)
	codeRes.Body.Close()
	rcRes, _ := http.Post(srv.URL+"/api/office/redeem-code", "application/json", strings.NewReader(`{"code":"`+codeOut.Code+`","deviceName":"Laptop"}`))
	rcRes.Body.Close()

	ev3 := readNextSSEEvent(t, hostReader, 3*time.Second)
	if ev3.Event != "credential_consumed" || ev3.Data["credentialType"] != "code" {
		t.Fatalf("expected credential_consumed code event, got %+v", ev3)
	}

	// Per-IP SSE cap (6 total from 127.0.0.1; 1 already open by host -> 5 more succeed, 6th gets 429).
	var extraCancels []context.CancelFunc
	var extraBodies []io.ReadCloser
	defer func() {
		for _, c := range extraCancels {
			c()
		}
		for _, b := range extraBodies {
			_ = b.Close()
		}
	}()
	for i := 0; i < maxPairingSSEClientsPerIP-1; i++ {
		c, cancel := context.WithCancel(context.Background())
		req, _ := http.NewRequestWithContext(c, http.MethodGet, srv.URL+"/api/office/pairing-events?hostToken="+sec.HostSecret(), nil)
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			cancel()
			t.Fatal(err)
		}
		if res.StatusCode != http.StatusOK {
			cancel()
			res.Body.Close()
			t.Fatalf("stream %d: expected 200, got %d", i, res.StatusCode)
		}
		extraCancels = append(extraCancels, cancel)
		extraBodies = append(extraBodies, res.Body)
	}

	capRes, err := http.Get(srv.URL + "/api/office/pairing-events?hostToken=" + sec.HostSecret())
	if err != nil {
		t.Fatal(err)
	}
	capRes.Body.Close()
	if capRes.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("expected 429 when exceeding per-IP SSE cap, got %d", capRes.StatusCode)
	}
}

func TestThumbnailRouteHeadersFormatsAndTargetedPermissions(t *testing.T) {
	srv, upDir, _, sec := newPhase4TestServer(t)

	// Create a valid JPEG (> 256 KB or normal size) and an unsupported HEIC file.
	img := image.NewRGBA(image.Rect(0, 0, 640, 320))
	for y := 0; y < 320; y++ {
		for x := 0; x < 640; x++ {
			img.SetRGBA(x, y, color.RGBA{R: uint8(x % 256), G: uint8(y % 256), B: 90, A: 255})
		}
	}
	var jpgBuf bytes.Buffer
	if err := jpeg.Encode(&jpgBuf, img, &jpeg.Options{Quality: 90}); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(upDir, "photo.jpg"), jpgBuf.Bytes(), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(upDir, "unsupported.heic"), []byte("not supported"), 0o644); err != nil {
		t.Fatal(err)
	}

	// Valid thumbnail request with width query parameter.
	res, err := http.Get(srv.URL + "/api/thumbnails/photo.jpg?w=160")
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(res.Body)
	res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for photo.jpg thumbnail, got %d", res.StatusCode)
	}
	if ct := res.Header.Get("Content-Type"); ct != "image/jpeg" {
		t.Fatalf("expected Content-Type image/jpeg, got %q", ct)
	}
	if cc := res.Header.Get("Cache-Control"); cc != "private, max-age=86400" {
		t.Fatalf("expected Cache-Control private, max-age=86400, got %q", cc)
	}
	if nosniff := res.Header.Get("X-Content-Type-Options"); nosniff != "nosniff" {
		t.Fatalf("expected X-Content-Type-Options nosniff, got %q", nosniff)
	}
	if csp := res.Header.Get("Content-Security-Policy"); csp != "sandbox; default-src 'none'; img-src 'self' data:;" {
		t.Fatalf("unexpected CSP header: %q", csp)
	}
	cfg, format, err := image.DecodeConfig(bytes.NewReader(body))
	if err != nil || format != "jpeg" || cfg.Width != 160 || cfg.Height != 80 {
		t.Fatalf("unexpected decoded thumbnail: err=%v format=%q dims=%dx%d", err, format, cfg.Width, cfg.Height)
	}

	// Unsupported format returns 404 so frontend falls back cleanly.
	heicRes, err := http.Get(srv.URL + "/api/thumbnails/unsupported.heic")
	if err != nil {
		t.Fatal(err)
	}
	heicRes.Body.Close()
	if heicRes.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 for unsupported .heic, got %d", heicRes.StatusCode)
	}

	// Targeted-file permissions: non-recipient gets 403, recipient gets 200 WITHOUT consuming download quota.
	maxDL := 1
	sec.SetTargetedFile("photo.jpg", security.TargetedMeta{
		RecipientIDs:  []string{"dev_alice"},
		MaxDownloads:  &maxDL,
		DownloadCount: 0,
	})
	bobTok := sec.SignDeviceToken("dev_bob")
	aliceTok := sec.SignDeviceToken("dev_alice")

	bobReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/thumbnails/photo.jpg?w=160", nil)
	bobReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
	bobReq.Header.Set("x-airbridge-device-token", bobTok)
	bobRes, err := http.DefaultClient.Do(bobReq)
	if err != nil {
		t.Fatal(err)
	}
	bobRes.Body.Close()
	if bobRes.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for non-recipient thumbnail, got %d", bobRes.StatusCode)
	}

	// Alice fetches thumbnail twice -> must NOT consume her 1 download credit.
	for i := 0; i < 2; i++ {
		aliceThumbReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/thumbnails/photo.jpg?w=160", nil)
		aliceThumbReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
		aliceThumbReq.Header.Set("x-airbridge-device-token", aliceTok)
		aliceThumbRes, err := http.DefaultClient.Do(aliceThumbReq)
		if err != nil {
			t.Fatal(err)
		}
		aliceThumbRes.Body.Close()
		if aliceThumbRes.StatusCode != http.StatusOK {
			t.Fatalf("attempt %d: expected 200 for recipient thumbnail, got %d", i, aliceThumbRes.StatusCode)
		}
	}

	// Alice's actual file download still succeeds once (credit intact), then 403 on second download.
	dl1Req, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/files/photo.jpg", nil)
	dl1Req.Header.Set("X-Airbridge-Simulated-Peer", "1")
	dl1Req.Header.Set("x-airbridge-device-token", aliceTok)
	dl1Res, err := http.DefaultClient.Do(dl1Req)
	if err != nil {
		t.Fatal(err)
	}
	dl1Res.Body.Close()
	if dl1Res.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for recipient first file download after thumbnails, got %d", dl1Res.StatusCode)
	}

	dl2Req, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/files/photo.jpg", nil)
	dl2Req.Header.Set("X-Airbridge-Simulated-Peer", "1")
	dl2Req.Header.Set("x-airbridge-device-token", aliceTok)
	dl2Res, err := http.DefaultClient.Do(dl2Req)
	if err != nil {
		t.Fatal(err)
	}
	dl2Res.Body.Close()
	if dl2Res.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 after single download credit exhausted, got %d", dl2Res.StatusCode)
	}
}
