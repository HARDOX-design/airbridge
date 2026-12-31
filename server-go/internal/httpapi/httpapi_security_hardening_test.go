package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime/multipart"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/share"
)

type countingReader struct {
	r io.Reader
	n atomic.Int64
}

func (c *countingReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	c.n.Add(int64(n))
	return n, err
}

func requestAndApproveReceiveManifest(
	t *testing.T,
	baseURL, hostTok, linkID, shareTok string,
	fileNames []string,
	totalSize int64,
) string {
	t.Helper()
	payload, err := json.Marshal(map[string]any{
		"action":      "upload",
		"deviceLabel": "Guest Phone",
		"fileNames":   fileNames,
		"fileCount":   len(fileNames),
		"totalSize":   totalSize,
	})
	if err != nil {
		t.Fatal(err)
	}
	reqRes, err := http.Post(baseURL+"/api/share/"+shareTok+"/request-access", "application/json", bytes.NewReader(payload))
	if err != nil {
		t.Fatal(err)
	}
	var reqOut map[string]any
	_ = json.NewDecoder(reqRes.Body).Decode(&reqOut)
	reqRes.Body.Close()
	if reqRes.StatusCode != http.StatusAccepted {
		t.Fatalf("expected 202 pending for request-access, got %d %v", reqRes.StatusCode, reqOut)
	}
	reqID, _ := reqOut["requestId"].(string)
	if reqID == "" {
		t.Fatalf("expected non-empty requestId, got %v", reqOut)
	}

	decRes := doHostJSON(t, http.MethodPost, baseURL+"/api/share-links/"+linkID+"/requests/"+reqID+"/decision", hostTok, `{"decision":"accept"}`)
	decRes.Body.Close()
	if decRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for approval decision, got %d", decRes.StatusCode)
	}

	stRes, err := http.Get(baseURL + "/api/share/" + shareTok + "/request-status/" + reqID)
	if err != nil {
		t.Fatal(err)
	}
	var stOut map[string]any
	_ = json.NewDecoder(stRes.Body).Decode(&stOut)
	stRes.Body.Close()
	approvalTok, _ := stOut["approvalToken"].(string)
	if stRes.StatusCode != http.StatusOK || approvalTok == "" {
		t.Fatalf("expected approved status with token, got %d %v", stRes.StatusCode, stOut)
	}
	return approvalTok
}

func buildMultipartUploadBody(t *testing.T, files []struct {
	name string
	data []byte
}) ([]byte, string) {
	t.Helper()
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	for _, f := range files {
		pw, err := mw.CreateFormFile("files", f.name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := pw.Write(f.data); err != nil {
			t.Fatal(err)
		}
	}
	if err := mw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes(), mw.FormDataContentType()
}

func countFilesInDir(t *testing.T, dir string) int {
	t.Helper()
	count := 0
	_ = filepath.WalkDir(dir, func(p string, d os.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if !d.IsDir() {
			count++
		}
		return nil
	})
	return count
}

func TestShareUploadManifestStreamingCap(t *testing.T) {
	env := newDesktopTestEnv(t)
	hostTok := env.hostToken
	handler := env.api.Handler()

	// Create a receive link requiring manual approval (autoAccept: false).
	cr := doHostJSON(t, http.MethodPost, env.srv.URL+"/api/share-links", hostTok, `{"mode":"receive","label":"Manual Drop","autoAccept":false}`)
	var created map[string]any
	_ = json.NewDecoder(cr.Body).Decode(&created)
	cr.Body.Close()
	if cr.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 creating receive link, got %d %v", cr.StatusCode, created)
	}
	linkID, _ := created["id"].(string)
	shareTok, _ := created["token"].(string)
	dropFolder, _ := created["dropFolder"].(string)
	dropAbs := filepath.Join(env.uploads, filepath.FromSlash(dropFolder))

	t.Run("aborts oversized stream immediately without writing full payload to disk", func(t *testing.T) {
		approvalTok := requestAndApproveReceiveManifest(t, env.srv.URL, hostTok, linkID, shareTok, []string{"tiny.bin"}, 16)

		oversized := bytes.Repeat([]byte("A"), 512*1024)
		bodyBytes, ct := buildMultipartUploadBody(t, []struct {
			name string
			data []byte
		}{{name: "tiny.bin", data: oversized}})

		crReader := &countingReader{r: bytes.NewReader(bodyBytes)}
		req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:5050/api/share/"+shareTok+"/upload?approval="+approvalTok, crReader)
		req.RemoteAddr = "127.0.0.1:43210"
		req.Header.Set("Content-Type", ct)
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)

		if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), share.ErrManifestMismatch.Error()) {
			t.Fatalf("expected 403 ErrManifestMismatch for oversized manifest upload, got %d body=%s", rec.Code, rec.Body.String())
		}
		// Streaming cap must stop reading far short of the 512 KB payload (only multipart header + 16 bytes + buffer).
		if readBytes := crReader.n.Load(); readBytes >= 64*1024 {
			t.Fatalf("expected streaming cap to abort early, but read %d bytes of %d", readBytes, len(bodyBytes))
		}
		if gotFiles := countFilesInDir(t, dropAbs); gotFiles != 0 {
			t.Fatalf("expected 0 files remaining on disk after overflow abort, found %d", gotFiles)
		}

		// Approval claim must be consumed after overflow (cannot replay with a valid 16-byte upload).
		validBody, validCT := buildMultipartUploadBody(t, []struct {
			name string
			data []byte
		}{{name: "tiny.bin", data: bytes.Repeat([]byte("B"), 16)}})
		replayReq := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:5050/api/share/"+shareTok+"/upload?approval="+approvalTok, bytes.NewReader(validBody))
		replayReq.RemoteAddr = "127.0.0.1:43210"
		replayReq.Header.Set("Content-Type", validCT)
		replayRec := httptest.NewRecorder()
		handler.ServeHTTP(replayRec, replayReq)
		if replayRec.Code != http.StatusForbidden {
			t.Fatalf("expected 403 when replaying consumed approval token, got %d", replayRec.Code)
		}
	})

	t.Run("cleans up prior files in multi-file batch on second-file overflow", func(t *testing.T) {
		approvalTok := requestAndApproveReceiveManifest(t, env.srv.URL, hostTok, linkID, shareTok, []string{"one.bin", "two.bin"}, 16)

		bodyBytes, ct := buildMultipartUploadBody(t, []struct {
			name string
			data []byte
		}{
			{name: "one.bin", data: bytes.Repeat([]byte("1"), 10)},
			{name: "two.bin", data: bytes.Repeat([]byte("2"), 64*1024)},
		})
		req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:5050/api/share/"+shareTok+"/upload?approval="+approvalTok, bytes.NewReader(bodyBytes))
		req.RemoteAddr = "127.0.0.1:43211"
		req.Header.Set("Content-Type", ct)
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)

		if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), share.ErrManifestMismatch.Error()) {
			t.Fatalf("expected 403 ErrManifestMismatch for multi-file overflow, got %d body=%s", rec.Code, rec.Body.String())
		}
		if gotFiles := countFilesInDir(t, dropAbs); gotFiles != 0 {
			t.Fatalf("expected 0 files remaining on disk after multi-file overflow, found %d", gotFiles)
		}
	})

	t.Run("rejects extra files beyond approved FileCount before saving", func(t *testing.T) {
		approvalTok := requestAndApproveReceiveManifest(t, env.srv.URL, hostTok, linkID, shareTok, []string{"only.bin"}, 8)

		bodyBytes, ct := buildMultipartUploadBody(t, []struct {
			name string
			data []byte
		}{
			{name: "only.bin", data: []byte("12345678")},
			{name: "extra.bin", data: []byte("x")},
		})
		req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:5050/api/share/"+shareTok+"/upload?approval="+approvalTok, bytes.NewReader(bodyBytes))
		req.RemoteAddr = "127.0.0.1:43212"
		req.Header.Set("Content-Type", ct)
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)

		if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), share.ErrManifestMismatch.Error()) {
			t.Fatalf("expected 403 ErrManifestMismatch when file count exceeds manifest, got %d body=%s", rec.Code, rec.Body.String())
		}
		if gotFiles := countFilesInDir(t, dropAbs); gotFiles != 0 {
			t.Fatalf("expected 0 files remaining on disk after file count mismatch, found %d", gotFiles)
		}
	})

	t.Run("allows exact-size approved upload", func(t *testing.T) {
		approvalTok := requestAndApproveReceiveManifest(t, env.srv.URL, hostTok, linkID, shareTok, []string{"exact.bin"}, 16)

		bodyBytes, ct := buildMultipartUploadBody(t, []struct {
			name string
			data []byte
		}{{name: "exact.bin", data: bytes.Repeat([]byte("Z"), 16)}})
		req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:5050/api/share/"+shareTok+"/upload?approval="+approvalTok, bytes.NewReader(bodyBytes))
		req.RemoteAddr = "127.0.0.1:43213"
		req.Header.Set("Content-Type", ct)
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)

		if rec.Code != http.StatusCreated {
			t.Fatalf("expected 201 for exact-size approved upload, got %d body=%s", rec.Code, rec.Body.String())
		}
		if gotFiles := countFilesInDir(t, dropAbs); gotFiles != 1 {
			t.Fatalf("expected 1 saved file on disk, found %d", gotFiles)
		}
	})
}

func TestOfficePairingWSBroadcastsHostOnly(t *testing.T) {
	srv, _, _, sec := newPhase4TestServer(t)
	hostTok := sec.HostSecret()

	// Enable Office Mode with RequireApproval.
	cfgRes := doHostJSON(t, http.MethodPost, srv.URL+"/api/office/configure", hostTok, `{"enabled":true,"requireApproval":true,"pin":"4821"}`)
	cfgRes.Body.Close()
	if cfgRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 configuring office mode, got %d", cfgRes.StatusCode)
	}

	// Mint a 6-digit pairing code and redeem it as Peer A so Peer A is an authenticated non-host peer.
	codeRes := doHostJSON(t, http.MethodPost, srv.URL+"/api/office/pairing-code", hostTok, `{}`)
	var codeOut struct {
		Code string `json:"code"`
	}
	_ = json.NewDecoder(codeRes.Body).Decode(&codeOut)
	codeRes.Body.Close()
	if codeRes.StatusCode != http.StatusOK || codeOut.Code == "" {
		t.Fatalf("expected 200 with pairing code, got %d %+v", codeRes.StatusCode, codeOut)
	}

	redeemCodeReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/office/redeem-code", strings.NewReader(`{"code":"`+codeOut.Code+`","deviceName":"Peer A"}`))
	redeemCodeReq.Header.Set("Content-Type", "application/json")
	redeemCodeReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
	redeemCodeRes, err := http.DefaultClient.Do(redeemCodeReq)
	if err != nil {
		t.Fatal(err)
	}
	peerACookies := redeemCodeRes.Cookies()
	redeemCodeRes.Body.Close()
	if redeemCodeRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 redeeming pairing code for Peer A, got %d", redeemCodeRes.StatusCode)
	}

	var cookiePairs []string
	for _, c := range peerACookies {
		cookiePairs = append(cookiePairs, c.Name+"="+c.Value)
	}
	peerCookieHeader := strings.Join(cookiePairs, "; ")

	// Connect Host WS and Peer A WS.
	hostWS, hostStatus := dialWSWithHeaders(t, srv.URL, "ws?name=HostMac", nil)
	if hostStatus != http.StatusSwitchingProtocols {
		t.Fatalf("expected 101 for host WS, got %d", hostStatus)
	}
	waitForWSType(t, hostWS, "init")

	peerWS, peerStatus := dialWSWithHeaders(t, srv.URL, "ws?name=PeerA", map[string]string{
		"X-Airbridge-Simulated-Peer": "1",
		"Cookie":                     peerCookieHeader,
	})
	if peerStatus != http.StatusSwitchingProtocols {
		t.Fatalf("expected 101 for authenticated Peer A WS, got %d", peerStatus)
	}
	waitForWSType(t, peerWS, "init")

	// Mint a QR join ticket and have Peer B redeem it -> triggers pairing_credential_consumed + device_approval_requested.
	ticketRes := doHostJSON(t, http.MethodPost, srv.URL+"/api/office/join-ticket", hostTok, `{}`)
	var ticketOut struct {
		Ticket string `json:"ticket"`
	}
	_ = json.NewDecoder(ticketRes.Body).Decode(&ticketOut)
	ticketRes.Body.Close()
	if ticketRes.StatusCode != http.StatusOK || ticketOut.Ticket == "" {
		t.Fatalf("expected 200 with join ticket, got %d %+v", ticketRes.StatusCode, ticketOut)
	}

	redeemTicketReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/office/redeem-ticket", strings.NewReader(`{"ticket":"`+ticketOut.Ticket+`","deviceName":"Peer B","os":"iOS"}`))
	redeemTicketReq.Header.Set("Content-Type", "application/json")
	redeemTicketReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
	redeemTicketRes, err := http.DefaultClient.Do(redeemTicketReq)
	if err != nil {
		t.Fatal(err)
	}
	var peerBOut struct {
		DeviceID string `json:"deviceId"`
	}
	_ = json.NewDecoder(redeemTicketRes.Body).Decode(&peerBOut)
	redeemTicketRes.Body.Close()
	if redeemTicketRes.StatusCode != http.StatusAccepted || peerBOut.DeviceID == "" {
		t.Fatalf("expected 202 pending approval for Peer B, got %d %+v", redeemTicketRes.StatusCode, peerBOut)
	}

	// Host approves Peer B -> triggers device_approval_resolved.
	approveRes := doHostJSON(t, http.MethodPost, srv.URL+"/api/office/approve-device", hostTok, `{"deviceId":"`+peerBOut.DeviceID+`","approved":true}`)
	approveRes.Body.Close()
	if approveRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 approving Peer B, got %d", approveRes.StatusCode)
	}

	// Host WS must receive all three host-only office pairing events.
	wantTypes := map[string]bool{
		"pairing_credential_consumed": false,
		"device_approval_requested":   false,
		"device_approval_resolved":    false,
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		allSeen := true
		for _, seen := range wantTypes {
			if !seen {
				allSeen = false
				break
			}
		}
		if allSeen {
			break
		}
		op, payload := readWSFrame(t, hostWS)
		if op != 1 {
			continue
		}
		var msg map[string]any
		if err := json.Unmarshal(payload, &msg); err != nil {
			continue
		}
		if typ, ok := msg["type"].(string); ok {
			if _, tracked := wantTypes[typ]; tracked {
				wantTypes[typ] = true
			}
		}
	}
	for typ, seen := range wantTypes {
		if !seen {
			t.Fatalf("expected host WS to receive %q, but it did not", typ)
		}
	}

	// Non-host Peer A WS must NOT receive any of the three host-only events.
	forbiddenTypes := map[string]bool{
		"pairing_credential_consumed": true,
		"device_approval_requested":   true,
		"device_approval_resolved":    true,
	}
	_ = peerWS.conn.SetReadDeadline(time.Now().Add(250 * time.Millisecond))
	for {
		var hdr [2]byte
		_, err := io.ReadFull(peerWS.br, hdr[:])
		if err != nil {
			var ne net.Error
			if errors.As(err, &ne) && ne.Timeout() {
				break
			}
			break
		}
		opcode := hdr[0] & 0x0F
		l := uint64(hdr[1] & 0x7F)
		switch l {
		case 126:
			var ext [2]byte
			if _, err := io.ReadFull(peerWS.br, ext[:]); err != nil {
				break
			}
			l = uint64(ext[0])<<8 | uint64(ext[1])
		case 127:
			var ext [8]byte
			if _, err := io.ReadFull(peerWS.br, ext[:]); err != nil {
				break
			}
			l = 0
			for _, b := range ext {
				l = (l << 8) | uint64(b)
			}
		}
		payload := make([]byte, l)
		if l > 0 {
			if _, err := io.ReadFull(peerWS.br, payload); err != nil {
				break
			}
		}
		if opcode != 1 {
			continue
		}
		var msg map[string]any
		if err := json.Unmarshal(payload, &msg); err != nil {
			continue
		}
		if typ, ok := msg["type"].(string); ok && forbiddenTypes[typ] {
			t.Fatalf("non-host peer WS must not receive %q, got payload=%s", typ, string(payload))
		}
	}
}

func TestHostTokenQueryRestrictedToSSE(t *testing.T) {
	env := newDesktopTestEnv(t)
	hostTok := env.hostToken

	nonSSEEndpoints := []struct {
		name   string
		method string
		path   string
		body   string
	}{
		{name: "room-settings", method: http.MethodPost, path: "/api/office/room-settings", body: `{"roomName":"Query Reject"}`},
		{name: "get-network-settings", method: http.MethodGet, path: "/api/network-settings"},
		{name: "get-autostart", method: http.MethodGet, path: "/api/network-settings/autostart"},
		{name: "open-firewall", method: http.MethodPost, path: "/api/diagnostics/open-firewall"},
		{name: "apply-firewall-rule", method: http.MethodPost, path: "/api/diagnostics/apply-firewall-rule"},
		{name: "get-host-clipboard-sync", method: http.MethodGet, path: "/api/clipboard/host-sync"},
		{name: "patch-host-clipboard-sync", method: http.MethodPatch, path: "/api/clipboard/host-sync", body: `{"paused":true}`},
	}

	for _, tc := range nonSSEEndpoints {
		t.Run(tc.name, func(t *testing.T) {
			// Query-string ?hostToken= without header must be rejected with 403.
			var bodyReader io.Reader
			if tc.body != "" {
				bodyReader = strings.NewReader(tc.body)
			}
			qReq, _ := http.NewRequest(tc.method, env.srv.URL+tc.path+"?hostToken="+hostTok, bodyReader)
			if tc.body != "" {
				qReq.Header.Set("Content-Type", "application/json")
			}
			qRes, err := http.DefaultClient.Do(qReq)
			if err != nil {
				t.Fatal(err)
			}
			qRes.Body.Close()
			if qRes.StatusCode != http.StatusForbidden {
				t.Fatalf("%s: expected 403 for ?hostToken= query param, got %d", tc.name, qRes.StatusCode)
			}

			// X-Airbridge-Host-Token header must still succeed with 200.
			var hdrBody io.Reader
			if tc.body != "" {
				hdrBody = strings.NewReader(tc.body)
			}
			hReq, _ := http.NewRequest(tc.method, env.srv.URL+tc.path, hdrBody)
			if tc.body != "" {
				hReq.Header.Set("Content-Type", "application/json")
			}
			hReq.Header.Set("X-Airbridge-Host-Token", hostTok)
			hRes, err := http.DefaultClient.Do(hReq)
			if err != nil {
				t.Fatal(err)
			}
			hRes.Body.Close()
			if hRes.StatusCode != http.StatusOK {
				t.Fatalf("%s: expected 200 with X-Airbridge-Host-Token header, got %d", tc.name, hRes.StatusCode)
			}
		})
	}

	// SSE endpoint GET /api/office/pairing-events must still accept ?hostToken= on loopback.
	sseCtx, sseCancel := context.WithCancel(context.Background())
	defer sseCancel()
	sseReq, _ := http.NewRequestWithContext(sseCtx, http.MethodGet, env.srv.URL+"/api/office/pairing-events?hostToken="+hostTok, nil)
	sseRes, err := http.DefaultClient.Do(sseReq)
	if err != nil {
		t.Fatal(err)
	}
	defer sseRes.Body.Close()
	if sseRes.StatusCode != http.StatusOK || !strings.Contains(sseRes.Header.Get("Content-Type"), "text/event-stream") {
		t.Fatalf("expected 200 text/event-stream for SSE with ?hostToken=, got %d ct=%q", sseRes.StatusCode, sseRes.Header.Get("Content-Type"))
	}
}
