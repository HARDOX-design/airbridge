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
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/clipimg"
	"github.com/ursishant/airbridge/server-go/internal/config"
	"github.com/ursishant/airbridge/server-go/internal/hub"
	"github.com/ursishant/airbridge/server-go/internal/netinfo"
	"github.com/ursishant/airbridge/server-go/internal/state"
	"github.com/ursishant/airbridge/server-go/internal/vault"
)

type testWSClient struct {
	conn    net.Conn
	br      *bufio.Reader
	cookies []*http.Cookie
}

func dialTestWS(t *testing.T, serverURL, query string) *testWSClient {
	return dialTestWSWithCookies(t, serverURL, query, nil)
}

func dialTestWSWithCookies(t *testing.T, serverURL, query string, cookies []*http.Cookie) *testWSClient {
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

	cookieHdr := ""
	if len(cookies) > 0 {
		parts := make([]string, 0, len(cookies))
		for _, c := range cookies {
			parts = append(parts, c.Name+"="+c.Value)
		}
		cookieHdr = "Cookie: " + strings.Join(parts, "; ") + "\r\n"
	}

	req := fmt.Sprintf("GET /%s HTTP/1.1\r\nHost: %s\r\n%sUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n\r\n", query, u.Host, cookieHdr, key)
	if _, err := conn.Write([]byte(req)); err != nil {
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
	return &testWSClient{conn: conn, br: br, cookies: resp.Cookies()}
}

func (c *testWSClient) writeJSON(t *testing.T, v any) {
	t.Helper()
	payload, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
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
		t.Fatal(err)
	}
	if _, err := c.conn.Write(mask[:]); err != nil {
		t.Fatal(err)
	}
	if _, err := c.conn.Write(masked); err != nil {
		t.Fatal(err)
	}
}

func (c *testWSClient) readJSON(t *testing.T) map[string]any {
	t.Helper()
	_ = c.conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	var hdr [2]byte
	if _, err := io.ReadFull(c.br, hdr[:]); err != nil {
		t.Fatalf("read ws header: %v", err)
	}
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
	payload := make([]byte, int(l))
	if _, err := io.ReadFull(c.br, payload); err != nil {
		t.Fatal(err)
	}
	var out map[string]any
	if err := json.Unmarshal(payload, &out); err != nil {
		t.Fatalf("unmarshal ws json %q: %v", string(payload), err)
	}
	return out
}

func (c *testWSClient) waitForType(t *testing.T, want string) map[string]any {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		msg := c.readJSON(t)
		if msg["type"] == want {
			return msg
		}
	}
	t.Fatalf("timed out waiting for ws message type %q", want)
	return nil
}

func newPhase2TestServer(t *testing.T) *httptest.Server {
	t.Helper()
	base := t.TempDir()
	store, err := vault.Open(base + "/uploads")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	cs, err := clipimg.Open(base + "/data")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cs.Close() })
	st := state.New()
	hb := hub.New(st, cs)
	cfg := config.Config{Host: "127.0.0.1", Port: 5050, UploadsDir: base + "/uploads", DataDir: base + "/data", Version: "1.2.0"}
	info := netinfo.Info{PrimaryIP: "192.168.1.10", AllIPs: []string{"192.168.1.10"}, Hostname: "host-mac", LocalHostname: "host-mac.local", OSDisplay: "macOS", IsMac: true}
	srv := httptest.NewServer(New(cfg, store, info, Options{State: st, Clips: cs, Hub: hb}).Handler())
	t.Cleanup(srv.Close)
	return srv
}

func TestWebSocketPresencePrivateChatAndRing(t *testing.T) {
	srv := newPhase2TestServer(t)

	alice := dialTestWS(t, srv.URL, "?deviceId=dev_alice&name=Alice")
	initA := alice.waitForType(t, "init")
	aliceID, _ := initA["clientId"].(string)
	if aliceID == "" || aliceID == "dev_alice" {
		t.Fatalf("expected fresh server-assigned clientId (ignoring unsigned query param), got %#v", initA["clientId"])
	}
	if len(alice.cookies) == 0 {
		t.Fatalf("expected signed airbridge_device cookie on WS upgrade")
	}

	bob := dialTestWS(t, srv.URL, "?name=Bob")
	initB := bob.waitForType(t, "init")
	bobID, _ := initB["clientId"].(string)
	if bobID == "" {
		t.Fatalf("expected bob clientId, got %#v", initB["clientId"])
	}
	alice.waitForType(t, "devices_update")

	carol := dialTestWS(t, srv.URL, "?name=Carol")
	carol.waitForType(t, "init")

	// Alice updates name via identify.
	alice.writeJSON(t, map[string]any{"type": "identify", "payload": map[string]any{"name": "Alice Pro"}})
	foundRename := false
	for i := 0; i < 4; i++ {
		upd := bob.waitForType(t, "devices_update")
		rawUpd, _ := json.Marshal(upd)
		if strings.Contains(string(rawUpd), "Alice Pro") {
			foundRename = true
			break
		}
	}
	if !foundRename {
		t.Fatal("did not receive devices_update containing Alice Pro")
	}

	// Private 1:1 message from Alice to Bob (Carol must NOT see it in /api/chat).
	alice.writeJSON(t, map[string]any{
		"type":    "send_message",
		"payload": map[string]any{"id": "pm1", "text": "secret hi", "targetId": bobID},
	})
	pm := bob.waitForType(t, "chat_message")
	pMap := pm["payload"].(map[string]any)
	if pMap["text"] != "secret hi" || pMap["targetId"] != bobID {
		t.Fatalf("unexpected private message: %#v", pm)
	}

	// Verify /api/chat isolates private messages per verified device cookie.
	getChat := func(cookies []*http.Cookie) string {
		req, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/chat", nil)
		for _, c := range cookies {
			req.AddCookie(c)
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		b, _ := io.ReadAll(res.Body)
		return string(b)
	}
	if !strings.Contains(getChat(bob.cookies), "secret hi") {
		t.Fatal("bob should see private message with verified cookie")
	}
	if strings.Contains(getChat(carol.cookies), "secret hi") {
		t.Fatal("carol must NOT see alice->bob private message")
	}

	// Offline private message sends chat_message_rejected.
	alice.writeJSON(t, map[string]any{
		"type":    "send_message",
		"payload": map[string]any{"id": "pm-off", "text": "hello", "targetId": "dev_offline"},
	})
	rej := alice.waitForType(t, "chat_message_rejected")
	if rej["reason"] != "peer_offline" {
		t.Fatalf("expected peer_offline rejection, got %#v", rej)
	}

	// Ring device broadcast.
	alice.writeJSON(t, map[string]any{"type": "ring_device", "deviceId": bobID})
	ring := bob.waitForType(t, "ring_device")
	if ring["deviceId"] != bobID {
		t.Fatalf("unexpected ring payload: %#v", ring)
	}

	// Broadcast message + host-only clear preserves private message.
	alice.writeJSON(t, map[string]any{
		"type":    "send_message",
		"payload": map[string]any{"text": "public hello"},
	})
	bob.waitForType(t, "chat_message")

	peerClearReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/chat/clear", nil)
	peerClearReq.Header.Set("X-Airbridge-Simulated-Peer", "1")
	peerClearRes, _ := http.DefaultClient.Do(peerClearReq)
	peerClearRes.Body.Close()
	if peerClearRes.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for peer chat clear, got %d", peerClearRes.StatusCode)
	}

	hostTok := fetchHostToken(t, srv.URL)
	hostClearRes := doHostJSON(t, http.MethodPost, srv.URL+"/api/chat/clear", hostTok, "")
	hostClearRes.Body.Close()
	if hostClearRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for host chat clear, got %d", hostClearRes.StatusCode)
	}
	bobChat := getChat(bob.cookies)
	if strings.Contains(bobChat, "public hello") || !strings.Contains(bobChat, "secret hi") {
		t.Fatalf("expected broadcast cleared and private kept, got %s", bobChat)
	}
}

func TestClipboardTextPinLimitImageAndCleanup(t *testing.T) {
	srv := newPhase2TestServer(t)

	// Text clip add + list.
	res, err := http.Post(srv.URL+"/api/clipboard", "application/json", strings.NewReader(`{"text":"https://example.com","from":"Alice"}`))
	if err != nil {
		t.Fatal(err)
	}
	var added struct {
		Item state.ClipboardItem `json:"item"`
	}
	_ = json.NewDecoder(res.Body).Decode(&added)
	res.Body.Close()
	if res.StatusCode != http.StatusCreated || !added.Item.IsURL {
		t.Fatalf("unexpected clip add: %d %#v", res.StatusCode, added)
	}

	// Pin clip, then clear unpinned preserves pinned.
	pinReq, _ := http.NewRequest(http.MethodPatch, srv.URL+"/api/clipboard/"+added.Item.ID+"/pin", strings.NewReader(`{"pinned":true}`))
	pinReq.Header.Set("Content-Type", "application/json")
	pinRes, _ := http.DefaultClient.Do(pinReq)
	pinRes.Body.Close()
	if pinRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 pin, got %d", pinRes.StatusCode)
	}

	_, _ = http.Post(srv.URL+"/api/clipboard", "application/json", strings.NewReader(`{"text":"temp snippet"}`))
	hostTok := fetchHostToken(t, srv.URL)
	clearRes := doHostJSON(t, http.MethodPost, srv.URL+"/api/clipboard/clear", hostTok, `{"includePinned":false}`)
	var cleared struct {
		PreservedPinned int `json:"preservedPinned"`
	}
	_ = json.NewDecoder(clearRes.Body).Decode(&cleared)
	clearRes.Body.Close()
	if cleared.PreservedPinned != 1 {
		t.Fatalf("expected 1 preserved pinned clip, got %d", cleared.PreservedPinned)
	}

	// Reject non-image HTML payload.
	badRes, _ := http.Post(srv.URL+"/api/clipboard/image", "image/png", strings.NewReader("<script>alert(1)</script>"))
	badRes.Body.Close()
	if badRes.StatusCode != http.StatusUnsupportedMediaType {
		t.Fatalf("expected 415 for spoofed image bytes, got %d", badRes.StatusCode)
	}

	// Accept valid PNG magic bytes and serve back with nosniff + download header.
	pngBytes := []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 'I', 'H', 'D', 'R'}
	imgReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/clipboard/image", bytes.NewReader(pngBytes))
	imgReq.Header.Set("Content-Type", "image/png")
	imgReq.Header.Set("X-Clipboard-Filename", "shot.png")
	imgRes, err := http.DefaultClient.Do(imgReq)
	if err != nil {
		t.Fatal(err)
	}
	var imgOut struct {
		Item state.ClipboardItem `json:"item"`
	}
	_ = json.NewDecoder(imgRes.Body).Decode(&imgOut)
	imgRes.Body.Close()
	if imgRes.StatusCode != http.StatusCreated || imgOut.Item.MimeType != "image/png" {
		t.Fatalf("unexpected image upload: %d %#v", imgRes.StatusCode, imgOut)
	}

	getImg, _ := http.Get(srv.URL + imgOut.Item.ImageURL + "?download=1")
	gotBytes, _ := io.ReadAll(getImg.Body)
	getImg.Body.Close()
	if getImg.StatusCode != http.StatusOK || !bytes.Equal(gotBytes, pngBytes) {
		t.Fatalf("unexpected image fetch: %d len=%d", getImg.StatusCode, len(gotBytes))
	}
	if getImg.Header.Get("X-Content-Type-Options") != "nosniff" || !strings.Contains(getImg.Header.Get("Content-Disposition"), "shot.png") {
		t.Fatalf("missing security/download headers: %v", getImg.Header)
	}

	// Deleting image clip removes backing image file.
	delReq, _ := http.NewRequest(http.MethodDelete, srv.URL+"/api/clipboard/"+imgOut.Item.ID, nil)
	delRes, _ := http.DefaultClient.Do(delReq)
	delRes.Body.Close()
	if delRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 delete, got %d", delRes.StatusCode)
	}
	afterDel, _ := http.Get(srv.URL + imgOut.Item.ImageURL)
	afterDel.Body.Close()
	if afterDel.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 after deleting clip image, got %d", afterDel.StatusCode)
	}

	// Enforce 20 pinned clip limit (HTTP 409).
	for i := 1; i < state.MaxPinnedClips; i++ {
		r, _ := http.Post(srv.URL+"/api/clipboard", "application/json", strings.NewReader(fmt.Sprintf(`{"text":"pin %d"}`, i)))
		var out struct {
			Item state.ClipboardItem `json:"item"`
		}
		_ = json.NewDecoder(r.Body).Decode(&out)
		r.Body.Close()
		pr, _ := http.NewRequest(http.MethodPatch, srv.URL+"/api/clipboard/"+out.Item.ID+"/pin", strings.NewReader(`{"pinned":true}`))
		pr.Header.Set("Content-Type", "application/json")
		pres, _ := http.DefaultClient.Do(pr)
		pres.Body.Close()
		if pres.StatusCode != http.StatusOK {
			t.Fatalf("pin #%d failed: %d", i, pres.StatusCode)
		}
	}
	extraRes, _ := http.Post(srv.URL+"/api/clipboard", "application/json", strings.NewReader(`{"text":"pin 21"}`))
	var extraOut struct {
		Item state.ClipboardItem `json:"item"`
	}
	_ = json.NewDecoder(extraRes.Body).Decode(&extraOut)
	extraRes.Body.Close()
	overReq, _ := http.NewRequest(http.MethodPatch, srv.URL+"/api/clipboard/"+extraOut.Item.ID+"/pin", strings.NewReader(`{"pinned":true}`))
	overReq.Header.Set("Content-Type", "application/json")
	overRes, _ := http.DefaultClient.Do(overReq)
	overRes.Body.Close()
	if overRes.StatusCode != http.StatusConflict {
		t.Fatalf("expected 409 at pin limit, got %d", overRes.StatusCode)
	}
}
