package ws

import (
	"bufio"
	"io"
	"net"
	"net/http"
	"testing"
	"time"
)

func TestUpgradeRFC6455Vector(t *testing.T) {
	srv := &http.Server{
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			c, err := Upgrade(w, r, DefaultMaxSize)
			if err != nil {
				return
			}
			_ = c.Close()
		}),
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() { _ = srv.Serve(ln) }()
	defer srv.Close()

	conn, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()

	req := "GET / HTTP/1.1\r\n" +
		"Host: " + ln.Addr().String() + "\r\n" +
		"Upgrade: websocket\r\n" +
		"Connection: Upgrade\r\n" +
		"Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
		"Sec-WebSocket-Version: 13\r\n\r\n"
	if _, err := conn.Write([]byte(req)); err != nil {
		t.Fatal(err)
	}
	resp, err := http.ReadResponse(bufio.NewReader(conn), nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusSwitchingProtocols {
		t.Fatalf("expected 101, got %d", resp.StatusCode)
	}
	const want = "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
	if got := resp.Header.Get("Sec-WebSocket-Accept"); got != want {
		t.Fatalf("RFC 6455 vector mismatch: got %q want %q", got, want)
	}
}

func TestPingPongAndReadDeadline(t *testing.T) {
	wsCh := make(chan *Conn, 1)
	srv := &http.Server{
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			c, err := Upgrade(w, r, DefaultMaxSize)
			if err != nil {
				return
			}
			wsCh <- c
		}),
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() { _ = srv.Serve(ln) }()
	defer srv.Close()

	raw, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer raw.Close()

	req := "GET / HTTP/1.1\r\n" +
		"Host: " + ln.Addr().String() + "\r\n" +
		"Upgrade: websocket\r\n" +
		"Connection: Upgrade\r\n" +
		"Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
		"Sec-WebSocket-Version: 13\r\n\r\n"
	if _, err := raw.Write([]byte(req)); err != nil {
		t.Fatal(err)
	}
	br := bufio.NewReader(raw)
	resp, err := http.ReadResponse(br, nil)
	if err != nil || resp.StatusCode != http.StatusSwitchingProtocols {
		t.Fatalf("upgrade failed: resp=%v err=%v", resp, err)
	}

	serverConn := <-wsCh
	defer serverConn.Close()

	pongCh := make(chan string, 1)
	serverConn.SetPongHandler(func(payload []byte) {
		pongCh <- string(payload)
	})
	_ = serverConn.SetReadDeadline(time.Now().Add(2 * time.Second))

	readDone := make(chan error, 1)
	go func() {
		_, err := serverConn.ReadText()
		readDone <- err
	}()

	if err := serverConn.WritePing([]byte("ka")); err != nil {
		t.Fatalf("WritePing: %v", err)
	}

	_ = raw.SetReadDeadline(time.Now().Add(2 * time.Second))
	var hdr [2]byte
	if _, err := io.ReadFull(br, hdr[:]); err != nil {
		t.Fatalf("read ping header: %v", err)
	}
	if hdr[0]&0x0f != opcodePing {
		t.Fatalf("expected ping opcode 0x9, got 0x%x", hdr[0]&0x0f)
	}
	plen := int(hdr[1] & 0x7f)
	pingPayload := make([]byte, plen)
	if _, err := io.ReadFull(br, pingPayload); err != nil {
		t.Fatalf("read ping payload: %v", err)
	}
	if string(pingPayload) != "ka" {
		t.Fatalf("ping payload = %q, want %q", string(pingPayload), "ka")
	}

	// Reply with masked Pong frame.
	mask := [4]byte{1, 2, 3, 4}
	frame := []byte{0x80 | opcodePong, 0x80 | byte(len(pingPayload)), mask[0], mask[1], mask[2], mask[3]}
	for i, b := range pingPayload {
		frame = append(frame, b^mask[i%4])
	}
	if _, err := raw.Write(frame); err != nil {
		t.Fatalf("write pong: %v", err)
	}

	select {
	case got := <-pongCh:
		if got != "ka" {
			t.Fatalf("pong handler payload = %q, want %q", got, "ka")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for pong handler")
	}

	// Verify SetReadDeadline triggers timeout when client goes silent.
	_ = serverConn.SetReadDeadline(time.Now().Add(30 * time.Millisecond))
	select {
	case err := <-readDone:
		if err == nil {
			t.Fatal("expected read deadline error, got nil")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for read deadline error")
	}
}
