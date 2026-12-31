package hub

import (
	"bufio"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/state"
	"github.com/ursishant/airbridge/server-go/internal/ws"
)

func TestDevicesDeduplicationAndSorting(t *testing.T) {
	h := New(state.New(), nil)

	c1Old := &client{
		info: state.DeviceInfo{
			ID:       "dev_b",
			Name:     "Phone Old",
			OS:       "iOS",
			IP:       "192.168.1.10",
			LastSeen: 1000,
			Battery:  &state.Battery{Level: 40, Charging: false},
		},
	}
	c1New := &client{
		info: state.DeviceInfo{
			ID:       "dev_b",
			Name:     "Phone New",
			OS:       "iOS",
			IP:       "192.168.1.11",
			LastSeen: 2000,
			Battery:  &state.Battery{Level: 85, Charging: true},
		},
	}
	c2 := &client{
		info: state.DeviceInfo{
			ID:       "dev_a",
			Name:     "Laptop",
			OS:       "macOS",
			IP:       "192.168.1.2",
			LastSeen: 1500,
		},
	}
	c3TieA := &client{
		info: state.DeviceInfo{
			ID:       "dev_c",
			Name:     "Tablet",
			OS:       "Android",
			IP:       "192.168.1.30",
			LastSeen: 3000,
		},
	}
	c3TieB := &client{
		info: state.DeviceInfo{
			ID:       "dev_c",
			Name:     "Tablet",
			OS:       "Android",
			IP:       "192.168.1.30",
			LastSeen: 3000,
		},
	}

	h.clients[c1Old] = struct{}{}
	h.clients[c1New] = struct{}{}
	h.clients[c2] = struct{}{}
	h.clients[c3TieA] = struct{}{}
	h.clients[c3TieB] = struct{}{}

	devs := h.Devices()
	if len(devs) != 3 {
		t.Fatalf("expected 3 deduplicated devices, got %d: %+v", len(devs), devs)
	}
	wantIDs := []string{"dev_a", "dev_b", "dev_c"}
	for i, wantID := range wantIDs {
		if devs[i].ID != wantID {
			t.Fatalf("devs[%d].ID = %q, want %q (full order: %+v)", i, devs[i].ID, wantID, devs)
		}
	}
	if devs[1].Name != "Phone New" || devs[1].LastSeen != 2000 || devs[1].IP != "192.168.1.11" {
		t.Fatalf("expected dev_b to keep highest LastSeen client, got %+v", devs[1])
	}
	if devs[1].Battery == nil || devs[1].Battery.Level != 85 || !devs[1].Battery.Charging {
		t.Fatalf("expected dev_b battery from newest connection, got %+v", devs[1].Battery)
	}
}

func TestRoomDirectoryDeduplicatesLiveClients(t *testing.T) {
	h := New(state.New(), nil)

	alias := "Lobby Display"
	h.roomDir["dev_offline"] = RoomDirectoryEntry{
		DeviceID:      "dev_offline",
		RoomAlias:     &alias,
		IsPinned:      true,
		LastKnownName: "TV",
		OS:            "Linux",
		LastSeenAt:    500,
		Battery:       &state.Battery{Level: 99, Charging: true},
	}
	h.roomDir["dev_dup"] = RoomDirectoryEntry{
		DeviceID:      "dev_dup",
		LastKnownName: "Old Name",
		OS:            "macOS",
		LastSeenAt:    900,
	}

	h.clients[&client{
		info: state.DeviceInfo{
			ID:       "dev_dup",
			Name:     "Stale Tab",
			OS:       "macOS",
			IP:       "10.0.0.5",
			LastSeen: 1000,
		},
	}] = struct{}{}
	h.clients[&client{
		info: state.DeviceInfo{
			ID:       "dev_dup",
			Name:     "Fresh Tab",
			OS:       "macOS",
			IP:       "10.0.0.6",
			LastSeen: 2500,
			Battery:  &state.Battery{Level: 72, Charging: false},
		},
	}] = struct{}{}

	dir := h.RoomDirectory()
	if len(dir) != 2 {
		t.Fatalf("expected 2 room directory entries, got %d: %+v", len(dir), dir)
	}
	// Pinned offline entry sorts before unpinned online entry.
	if dir[0].DeviceID != "dev_offline" || dir[0].IsOnline || dir[0].Battery != nil {
		t.Fatalf("unexpected pinned offline entry: %+v", dir[0])
	}
	if dir[1].DeviceID != "dev_dup" || !dir[1].IsOnline || dir[1].LastKnownName != "Fresh Tab" || dir[1].LastSeenAt != 2500 || dir[1].IP != "10.0.0.6" {
		t.Fatalf("expected dev_dup to reflect highest LastSeen live client, got %+v", dir[1])
	}
	if dir[1].Battery == nil || dir[1].Battery.Level != 72 {
		t.Fatalf("expected dev_dup battery from newest live client, got %+v", dir[1].Battery)
	}
}

func TestBroadcastDevicesPayloadParity(t *testing.T) {
	serverConn, clientRaw, cleanup := newTestWSConn(t)
	defer cleanup()

	h := New(state.New(), nil)
	h.roomDir["dev_offline"] = RoomDirectoryEntry{
		DeviceID:      "dev_offline",
		LastKnownName: "Offline Mac",
		OS:            "macOS",
		LastSeenAt:    100,
	}

	h.clients[&client{
		conn: serverConn,
		info: state.DeviceInfo{
			ID:       "dev_z",
			Name:     "Phone Stale",
			OS:       "iOS",
			IP:       "10.0.0.20",
			LastSeen: 1000,
		},
	}] = struct{}{}
	h.clients[&client{
		conn: serverConn,
		info: state.DeviceInfo{
			ID:       "dev_z",
			Name:     "Phone Fresh",
			OS:       "iOS",
			IP:       "10.0.0.21",
			LastSeen: 2000,
			Battery:  &state.Battery{Level: 60, Charging: true},
		},
	}] = struct{}{}
	h.clients[&client{
		conn: serverConn,
		info: state.DeviceInfo{
			ID:       "dev_a",
			Name:     "Alpha Laptop",
			OS:       "Linux",
			IP:       "10.0.0.10",
			LastSeen: 1500,
		},
	}] = struct{}{}

	h.BroadcastDevices()

	br := bufio.NewReader(clientRaw)
	rawFrame := readServerTextFrame(t, clientRaw, br)

	var got struct {
		Type          string               `json:"type"`
		Devices       []state.DeviceInfo   `json:"devices"`
		RoomDirectory []RoomDirectoryEntry `json:"roomDirectory"`
	}
	if err := json.Unmarshal(rawFrame, &got); err != nil {
		t.Fatalf("unmarshal broadcast payload: %v (raw=%s)", err, string(rawFrame))
	}
	if got.Type != "devices_update" {
		t.Fatalf("type = %q, want %q", got.Type, "devices_update")
	}

	wantDevices := h.Devices()
	wantDir := h.RoomDirectory()
	if !reflect.DeepEqual(got.Devices, wantDevices) {
		t.Fatalf("broadcast devices mismatch:\ngot:  %+v\nwant: %+v", got.Devices, wantDevices)
	}
	if !reflect.DeepEqual(got.RoomDirectory, wantDir) {
		t.Fatalf("broadcast roomDirectory mismatch:\ngot:  %+v\nwant: %+v", got.RoomDirectory, wantDir)
	}

	// Because three client pointers share the same underlying test socket,
	// drain the remaining two copies from the first broadcast before asserting
	// that a second identical BroadcastDevices call is suppressed.
	_ = readServerTextFrame(t, clientRaw, br)
	_ = readServerTextFrame(t, clientRaw, br)

	h.BroadcastDevices()
	_ = clientRaw.SetReadDeadline(time.Now().Add(50 * time.Millisecond))
	var peek [1]byte
	if n, err := br.Read(peek[:]); err == nil || n > 0 {
		t.Fatalf("expected duplicate BroadcastDevices call to be suppressed, but read %d bytes", n)
	}
}

func newTestWSConn(t *testing.T) (*ws.Conn, net.Conn, func()) {
	t.Helper()
	wsCh := make(chan *ws.Conn, 1)
	srv := &http.Server{
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			c, err := ws.Upgrade(w, r, ws.DefaultMaxSize)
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
	go func() { _ = srv.Serve(ln) }()

	raw, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		_ = srv.Close()
		_ = ln.Close()
		t.Fatal(err)
	}
	req := "GET / HTTP/1.1\r\n" +
		"Host: " + ln.Addr().String() + "\r\n" +
		"Upgrade: websocket\r\n" +
		"Connection: Upgrade\r\n" +
		"Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
		"Sec-WebSocket-Version: 13\r\n\r\n"
	if _, err := raw.Write([]byte(req)); err != nil {
		_ = raw.Close()
		_ = srv.Close()
		_ = ln.Close()
		t.Fatal(err)
	}
	resp, err := http.ReadResponse(bufio.NewReader(raw), nil)
	if err != nil {
		_ = raw.Close()
		_ = srv.Close()
		_ = ln.Close()
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusSwitchingProtocols {
		_ = raw.Close()
		_ = srv.Close()
		_ = ln.Close()
		t.Fatalf("expected 101 Switching Protocols, got %d", resp.StatusCode)
	}

	var serverConn *ws.Conn
	select {
	case serverConn = <-wsCh:
	case <-time.After(2 * time.Second):
		_ = raw.Close()
		_ = srv.Close()
		_ = ln.Close()
		t.Fatal("timed out waiting for server ws.Conn")
	}

	cleanup := func() {
		_ = serverConn.Close()
		_ = raw.Close()
		_ = srv.Close()
		_ = ln.Close()
	}
	return serverConn, raw, cleanup
}

func readServerTextFrame(t *testing.T, conn net.Conn, br *bufio.Reader) []byte {
	t.Helper()
	_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	var hdr [2]byte
	if _, err := io.ReadFull(br, hdr[:]); err != nil {
		t.Fatalf("read frame header: %v", err)
	}
	if hdr[0]&0x0f != 0x1 {
		t.Fatalf("expected text frame opcode 0x1, got 0x%x", hdr[0]&0x0f)
	}
	if hdr[1]&0x80 != 0 {
		t.Fatalf("expected unmasked server frame")
	}
	length := uint64(hdr[1] & 0x7f)
	switch length {
	case 126:
		var ext [2]byte
		if _, err := io.ReadFull(br, ext[:]); err != nil {
			t.Fatalf("read 16-bit frame length: %v", err)
		}
		length = uint64(binary.BigEndian.Uint16(ext[:]))
	case 127:
		var ext [8]byte
		if _, err := io.ReadFull(br, ext[:]); err != nil {
			t.Fatalf("read 64-bit frame length: %v", err)
		}
		length = binary.BigEndian.Uint64(ext[:])
	}
	payload := make([]byte, length)
	if _, err := io.ReadFull(br, payload); err != nil {
		t.Fatalf("read frame payload: %v", err)
	}
	return payload
}

func readServerFrame(conn net.Conn, br *bufio.Reader, timeout time.Duration) (byte, []byte, error) {
	_ = conn.SetReadDeadline(time.Now().Add(timeout))
	var hdr [2]byte
	if _, err := io.ReadFull(br, hdr[:]); err != nil {
		return 0, nil, err
	}
	opcode := hdr[0] & 0x0f
	length := uint64(hdr[1] & 0x7f)
	switch length {
	case 126:
		var ext [2]byte
		if _, err := io.ReadFull(br, ext[:]); err != nil {
			return 0, nil, err
		}
		length = uint64(binary.BigEndian.Uint16(ext[:]))
	case 127:
		var ext [8]byte
		if _, err := io.ReadFull(br, ext[:]); err != nil {
			return 0, nil, err
		}
		length = binary.BigEndian.Uint64(ext[:])
	}
	payload := make([]byte, length)
	if len(payload) > 0 {
		if _, err := io.ReadFull(br, payload); err != nil {
			return 0, nil, err
		}
	}
	return opcode, payload, nil
}

func writeMaskedClientFrame(conn net.Conn, opcode byte, payload []byte) error {
	mask := [4]byte{0x12, 0x34, 0x56, 0x78}
	var hdr []byte
	hdr = append(hdr, 0x80|opcode)
	l := len(payload)
	switch {
	case l < 126:
		hdr = append(hdr, 0x80|byte(l))
	case l <= 65535:
		hdr = append(hdr, 0x80|126, byte(l>>8), byte(l))
	default:
		var ext [8]byte
		binary.BigEndian.PutUint64(ext[:], uint64(l))
		hdr = append(hdr, 0x80|127)
		hdr = append(hdr, ext[:]...)
	}
	hdr = append(hdr, mask[:]...)
	out := make([]byte, len(hdr)+len(payload))
	copy(out, hdr)
	for i, b := range payload {
		out[len(hdr)+i] = b ^ mask[i%4]
	}
	_, err := conn.Write(out)
	return err
}

func waitForCondition(t *testing.T, timeout time.Duration, cond func() bool, desc string) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", desc)
}

func TestBroadcastStalledClientIsolation(t *testing.T) {
	h := New(state.New(), nil)
	h.sendQueueSize = 4
	h.writeTimeout = 5 * time.Second
	h.pingInterval = 0
	h.pongWait = 0

	healthySrv, healthyRaw, healthyCleanup := newTestWSConn(t)
	defer healthyCleanup()
	stalledSrv, stalledRaw, stalledCleanup := newTestWSConn(t)
	defer stalledCleanup()

	// Shrink stalled peer's TCP receive buffer so its writer blocks quickly when it stops reading.
	if tc, ok := stalledRaw.(*net.TCPConn); ok {
		_ = tc.SetReadBuffer(4096)
	}

	healthyDone := make(chan struct{})
	go func() {
		defer close(healthyDone)
		h.ServeConn(healthySrv, state.DeviceInfo{ID: "healthy", Name: "Healthy", OS: "macOS"}, false, map[string]any{})
	}()

	stalledDone := make(chan struct{})
	go func() {
		defer close(stalledDone)
		h.ServeConn(stalledSrv, state.DeviceInfo{ID: "stalled", Name: "Stalled", OS: "iOS"}, false, map[string]any{})
	}()

	waitForCondition(t, 2*time.Second, func() bool {
		return h.ActiveClientCount() == 2
	}, "both clients registered")

	// Continuously drain healthy peer in background and track received broadcast sequence numbers.
	healthyBR := bufio.NewReader(healthyRaw)
	gotBroadcasts := make(chan int, 256)
	go func() {
		for {
			op, payload, err := readServerFrame(healthyRaw, healthyBR, 3*time.Second)
			if err != nil {
				return
			}
			if op != 0x1 {
				continue
			}
			var msg struct {
				Type string `json:"type"`
				Seq  int    `json:"seq"`
			}
			if json.Unmarshal(payload, &msg) == nil && msg.Type == "perf_test" {
				gotBroadcasts <- msg.Seq
			}
		}
	}()

	// Flood broadcasts with 64KB payloads. The stalled peer never reads, so its TCP send buffer
	// and bounded outbound queue fill up. Every Broadcast call must stay non-blocking (milliseconds),
	// well under the 5s writeTimeout, and the stalled peer must be evicted cleanly.
	blob := strings.Repeat("x", 64*1024)
	evicted := false
	sentCount := 0
	for i := 1; i <= 120; i++ {
		start := time.Now()
		h.Broadcast(map[string]any{
			"type": "perf_test",
			"seq":  i,
			"blob": blob,
		})
		elapsed := time.Since(start)
		if elapsed > 100*time.Millisecond {
			t.Fatalf("Broadcast #%d blocked for %v (want < 100ms)", i, elapsed)
		}
		sentCount = i
		if !h.HasActiveID("stalled") {
			evicted = true
			break
		}
		// Give writePump a tiny slice to advance into the blocked TCP write.
		time.Sleep(time.Millisecond)
	}

	if !evicted {
		waitForCondition(t, 2*time.Second, func() bool {
			return !h.HasActiveID("stalled")
		}, "stalled peer evicted")
	}

	select {
	case <-stalledDone:
	case <-time.After(2 * time.Second):
		t.Fatal("stalled peer ServeConn did not exit cleanly after eviction")
	}

	if !h.HasActiveID("healthy") {
		t.Fatal("healthy peer should remain connected after stalled peer eviction")
	}

	// Send one final broadcast and verify healthy peer receives all broadcasts promptly.
	finalSeq := sentCount + 1
	h.Broadcast(map[string]any{"type": "perf_test", "seq": finalSeq})

	deadline := time.After(2 * time.Second)
	for {
		select {
		case seq := <-gotBroadcasts:
			if seq == finalSeq {
				_ = healthyRaw.Close()
				<-healthyDone
				return
			}
		case <-deadline:
			t.Fatalf("healthy peer did not receive final broadcast seq=%d", finalSeq)
		}
	}
}

func TestWriteTimeoutEvictsStalledClient(t *testing.T) {
	h := New(state.New(), nil)
	h.sendQueueSize = 128
	h.writeTimeout = 60 * time.Millisecond
	h.pingInterval = 0
	h.pongWait = 0

	srvConn, rawConn, cleanup := newTestWSConn(t)
	defer cleanup()
	if tc, ok := rawConn.(*net.TCPConn); ok {
		_ = tc.SetReadBuffer(4096)
	}

	done := make(chan struct{})
	go func() {
		defer close(done)
		h.ServeConn(srvConn, state.DeviceInfo{ID: "slow_write", Name: "Slow", OS: "Android"}, false, map[string]any{})
	}()

	waitForCondition(t, 2*time.Second, func() bool {
		return h.ActiveClientCount() == 1
	}, "slow_write client registered")

	// Push large payloads without reading on rawConn so writePump blocks on socket write and hits writeTimeout.
	blob := strings.Repeat("y", 64*1024)
	for i := 0; i < 64 && h.HasActiveID("slow_write"); i++ {
		h.Broadcast(map[string]any{"type": "fill", "i": i, "blob": blob})
	}

	waitForCondition(t, 2*time.Second, func() bool {
		return h.ActiveClientCount() == 0
	}, "slow_write evicted on write timeout")

	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("ServeConn did not exit cleanly after write timeout")
	}
}

func TestKeepalivePingPongAndZombieReaping(t *testing.T) {
	h := New(state.New(), nil)
	h.pingInterval = 25 * time.Millisecond
	h.pongWait = 80 * time.Millisecond
	h.writeTimeout = 500 * time.Millisecond

	aliveSrv, aliveRaw, aliveCleanup := newTestWSConn(t)
	defer aliveCleanup()
	zombieSrv, zombieRaw, zombieCleanup := newTestWSConn(t)
	defer zombieCleanup()

	aliveDone := make(chan struct{})
	go func() {
		defer close(aliveDone)
		h.ServeConn(aliveSrv, state.DeviceInfo{ID: "alive", Name: "Alive", OS: "macOS"}, false, map[string]any{})
	}()

	zombieDone := make(chan struct{})
	go func() {
		defer close(zombieDone)
		h.ServeConn(zombieSrv, state.DeviceInfo{ID: "zombie", Name: "Zombie", OS: "iOS"}, false, map[string]any{})
	}()

	waitForCondition(t, 2*time.Second, func() bool {
		return h.ActiveClientCount() == 2
	}, "alive and zombie clients registered")

	// Alive client responds to server Ping frames with Pong frames and records text messages.
	aliveBR := bufio.NewReader(aliveRaw)
	aliveTextCh := make(chan string, 32)
	pongsSent := make(chan struct{}, 32)
	go func() {
		for {
			op, payload, err := readServerFrame(aliveRaw, aliveBR, 2*time.Second)
			if err != nil {
				return
			}
			switch op {
			case 0x9: // Ping
				_ = writeMaskedClientFrame(aliveRaw, 0xA, payload)
				select {
				case pongsSent <- struct{}{}:
				default:
				}
			case 0x1: // Text
				aliveTextCh <- string(payload)
			}
		}
	}()

	// Zombie client stops reading/responding completely (simulating half-open TCP).
	_ = zombieRaw

	// Wait for zombie to be reaped automatically after pongWait.
	select {
	case <-zombieDone:
	case <-time.After(2 * time.Second):
		t.Fatal("zombie connection was not reaped by keepalive read deadline")
	}

	if h.HasActiveID("zombie") {
		t.Fatal("zombie client still registered after reaping")
	}

	// Ensure alive client survived multiple pongWait intervals via Ping/Pong.
	time.Sleep(120 * time.Millisecond)
	if len(pongsSent) == 0 {
		t.Fatal("expected alive client to receive at least one server Ping and reply with Pong")
	}
	if !h.HasActiveID("alive") {
		t.Fatal("alive client was unexpectedly disconnected")
	}

	// Verify alive client still receives broadcasts.
	h.Broadcast(map[string]any{"type": "still_alive"})
	deadline := time.After(2 * time.Second)
	for {
		select {
		case msg := <-aliveTextCh:
			if strings.Contains(msg, `"still_alive"`) {
				_ = aliveRaw.Close()
				<-aliveDone
				return
			}
		case <-deadline:
			t.Fatal("alive client did not receive broadcast after keepalive period")
		}
	}
}

func TestBroadcastDevicesDeduplicatesVolatileLastSeen(t *testing.T) {
	h := New(state.New(), nil)
	h.pingInterval = 0
	h.pongWait = 0

	srvConn, rawConn, cleanup := newTestWSConn(t)
	defer cleanup()

	done := make(chan struct{})
	go func() {
		defer close(done)
		h.ServeConn(srvConn, state.DeviceInfo{
			ID:         "dev_1",
			Name:       "Laptop",
			OS:         "macOS",
			DeviceType: "desktop",
			IP:         "10.0.0.1",
			Battery:    &state.Battery{Level: 80, Charging: false},
		}, false, map[string]any{})
	}()

	br := bufio.NewReader(rawConn)
	// Drain initial "init" and "devices_update" frames.
	_ = readServerTextFrame(t, rawConn, br)
	_ = readServerTextFrame(t, rawConn, br)

	// Wait a tick so time.Now().UnixMilli() advances.
	time.Sleep(5 * time.Millisecond)

	// Send identify with identical fields (only LastSeen changes).
	identifySame := `{"type":"identify","payload":{"id":"dev_1","name":"Laptop","os":"macOS","deviceType":"desktop","battery":{"level":80,"charging":false}}}`
	if err := writeMaskedClientFrame(rawConn, 0x1, []byte(identifySame)); err != nil {
		t.Fatalf("write identify: %v", err)
	}

	// Send battery_update with identical level/charging (only LastSeen changes).
	time.Sleep(5 * time.Millisecond)
	batterySame := `{"type":"battery_update","payload":{"battery":{"level":80,"charging":false}}}`
	if err := writeMaskedClientFrame(rawConn, 0x1, []byte(batterySame)); err != nil {
		t.Fatalf("write battery_update: %v", err)
	}

	// Neither message should trigger a devices_update broadcast.
	if op, payload, err := readServerFrame(rawConn, br, 80*time.Millisecond); err == nil {
		t.Fatalf("expected duplicate presence updates with only LastSeen change to be suppressed, got opcode=0x%x payload=%s", op, string(payload))
	}

	// Now change battery level (meaningful field) -> MUST trigger devices_update.
	batteryChanged := `{"type":"battery_update","payload":{"battery":{"level":79,"charging":true}}}`
	if err := writeMaskedClientFrame(rawConn, 0x1, []byte(batteryChanged)); err != nil {
		t.Fatalf("write changed battery_update: %v", err)
	}
	rawFrame := readServerTextFrame(t, rawConn, br)
	var update struct {
		Type    string             `json:"type"`
		Devices []state.DeviceInfo `json:"devices"`
	}
	if err := json.Unmarshal(rawFrame, &update); err != nil {
		t.Fatalf("unmarshal devices_update: %v", err)
	}
	if update.Type != "devices_update" || len(update.Devices) != 1 || update.Devices[0].Battery == nil || update.Devices[0].Battery.Level != 79 || !update.Devices[0].Battery.Charging {
		t.Fatalf("unexpected devices_update after battery change: %+v", update)
	}

	// Change name via identify -> MUST trigger devices_update.
	identifyRenamed := `{"type":"identify","payload":{"id":"dev_1","name":"Work MacBook","os":"macOS","deviceType":"desktop"}}`
	if err := writeMaskedClientFrame(rawConn, 0x1, []byte(identifyRenamed)); err != nil {
		t.Fatalf("write renamed identify: %v", err)
	}
	rawFrame = readServerTextFrame(t, rawConn, br)
	if err := json.Unmarshal(rawFrame, &update); err != nil {
		t.Fatalf("unmarshal renamed devices_update: %v", err)
	}
	if update.Type != "devices_update" || len(update.Devices) != 1 || update.Devices[0].Name != "Work MacBook" {
		t.Fatalf("unexpected devices_update after rename: %+v", update)
	}

	_ = rawConn.Close()
	<-done
}

func TestBroadcastDevicesConcurrentWithReadsAndUpdates(t *testing.T) {
	h := New(state.New(), nil)
	h.pingInterval = 0
	h.pongWait = 0

	const numClients = 8
	var wg sync.WaitGroup
	cleanups := make([]func(), 0, numClients)
	rawConns := make([]net.Conn, 0, numClients)

	for i := 0; i < numClients; i++ {
		srvConn, rawConn, cleanup := newTestWSConn(t)
		cleanups = append(cleanups, cleanup)
		rawConns = append(rawConns, rawConn)

		id := fmt.Sprintf("dev_%02d", i)
		wg.Add(1)
		go func(sc *ws.Conn, devID string) {
			defer wg.Done()
			h.ServeConn(sc, state.DeviceInfo{
				ID:      devID,
				Name:    "Peer " + devID,
				OS:      "Linux",
				Battery: &state.Battery{Level: 50, Charging: false},
			}, i == 0, map[string]any{})
		}(srvConn, id)

		// Drain frames on client side.
		go func(rc net.Conn) {
			br := bufio.NewReader(rc)
			for {
				if _, _, err := readServerFrame(rc, br, 2*time.Second); err != nil {
					return
				}
			}
		}(rawConn)
	}
	defer func() {
		for _, rc := range rawConns {
			_ = rc.Close()
		}
		wg.Wait()
		for _, fn := range cleanups {
			fn()
		}
	}()

	waitForCondition(t, 2*time.Second, func() bool {
		return h.ActiveClientCount() == numClients
	}, "all concurrent clients registered")

	var workers sync.WaitGroup
	for g := 0; g < 8; g++ {
		workers.Add(1)
		go func(id int) {
			defer workers.Done()
			for j := 0; j < 40; j++ {
				h.BroadcastDevices()
				_ = h.Devices()
				_ = h.RoomDirectory()
				_ = h.ConnectedCount()
				if j%5 == 0 {
					msg := fmt.Sprintf(`{"type":"battery_update","payload":{"battery":{"level":%d,"charging":false}}}`, 50+(j%3))
					_ = writeMaskedClientFrame(rawConns[id%numClients], 0x1, []byte(msg))
				}
			}
		}(g)
	}
	workers.Wait()
}

func BenchmarkBroadcastWithStalledPeer(b *testing.B) {
	h := New(state.New(), nil)
	h.sendQueueSize = 16
	h.pingInterval = 0
	h.pongWait = 0

	// Register 20 healthy clients with buffered channels drained in background.
	clients := make([]*client, 0, 21)
	for i := 0; i < 20; i++ {
		c := &client{
			info: state.DeviceInfo{ID: fmt.Sprintf("healthy_%02d", i), Name: "Healthy"},
			send: make(chan outboundMsg, 64),
			done: make(chan struct{}),
		}
		h.clients[c] = struct{}{}
		clients = append(clients, c)
		go func(cl *client) {
			for {
				select {
				case <-cl.done:
					return
				case <-cl.send:
				}
			}
		}(c)
	}
	// Add a stalled client with a full queue (never drained).
	stalled := &client{
		info: state.DeviceInfo{ID: "stalled_peer", Name: "Stalled"},
		send: make(chan outboundMsg, 1),
		done: make(chan struct{}),
	}
	stalled.send <- outboundMsg{kind: outboundText, data: []byte(`{"type":"fill"}`)}
	h.clients[stalled] = struct{}{}
	clients = append(clients, stalled)

	defer func() {
		for _, c := range clients {
			c.close()
		}
	}()

	payload := map[string]any{"type": "chat_message", "text": "benchmark broadcast"}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		h.Broadcast(payload)
	}
}

func BenchmarkBroadcastDevicesDedup(b *testing.B) {
	h := New(state.New(), nil)
	for i := 0; i < 50; i++ {
		info := state.DeviceInfo{
			ID:         fmt.Sprintf("dev_%02d", i),
			Name:       fmt.Sprintf("Device %02d", i),
			OS:         "macOS",
			DeviceType: "desktop",
			IP:         fmt.Sprintf("10.0.0.%d", i+1),
			LastSeen:   1000,
			Battery:    &state.Battery{Level: 80, Charging: false},
		}
		c := &client{
			info: info,
			send: make(chan outboundMsg, 16),
			done: make(chan struct{}),
		}
		h.clients[c] = struct{}{}
		h.recordRoomDirLocked(info)
	}
	// Prime initial broadcast so subsequent LastSeen-only updates hit deduplication.
	h.BroadcastDevices()

	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		h.mu.Lock()
		for c := range h.clients {
			c.info.LastSeen++
			break
		}
		h.presenceGen++
		h.mu.Unlock()
		h.BroadcastDevices()
	}
}

func BenchmarkBroadcastDevicesConcurrentReads(b *testing.B) {
	h := New(state.New(), nil)
	for i := 0; i < 50; i++ {
		info := state.DeviceInfo{
			ID:         fmt.Sprintf("dev_%02d", i),
			Name:       fmt.Sprintf("Device %02d", i),
			OS:         "macOS",
			DeviceType: "desktop",
			IP:         fmt.Sprintf("10.0.0.%d", i+1),
			LastSeen:   1000,
			Battery:    &state.Battery{Level: 80, Charging: false},
		}
		c := &client{
			info: info,
			send: make(chan outboundMsg, 16),
			done: make(chan struct{}),
		}
		h.clients[c] = struct{}{}
		h.recordRoomDirLocked(info)
	}
	h.BroadcastDevices()

	b.ResetTimer()
	b.RunParallel(func(pb *testing.PB) {
		i := 0
		for pb.Next() {
			if i%2 == 0 {
				h.BroadcastDevices()
			} else {
				_ = h.Devices()
			}
			i++
		}
	})
}

func TestOpenURLRequestRoutingValidationAndRateLimit(t *testing.T) {
	h := New(state.New(), nil)

	hostClient := &client{
		isHost: true,
		info:   state.DeviceInfo{ID: "host_1", Name: "HostMac", OS: "macOS"},
		send:   make(chan outboundMsg, 16),
		done:   make(chan struct{}),
	}
	phoneClient := &client{
		isHost: false,
		info:   state.DeviceInfo{ID: "phone_1", Name: "Pixel 9", OS: "Android"},
		send:   make(chan outboundMsg, 16),
		done:   make(chan struct{}),
	}
	bystander := &client{
		isHost: false,
		info:   state.DeviceInfo{ID: "tablet_1", Name: "iPad", OS: "iOS"},
		send:   make(chan outboundMsg, 16),
		done:   make(chan struct{}),
	}
	h.clients[hostClient] = struct{}{}
	h.clients[phoneClient] = struct{}{}
	h.clients[bystander] = struct{}{}

	drainJSON := func(c *client) map[string]any {
		t.Helper()
		select {
		case msg := <-c.send:
			var out map[string]any
			if err := json.Unmarshal(msg.data, &out); err != nil {
				t.Fatalf("failed to unmarshal message: %v", err)
			}
			return out
		case <-time.After(200 * time.Millisecond):
			t.Fatalf("timed out waiting for message on %s", c.info.ID)
			return nil
		}
	}

	// 1. Non-host sends valid HTTPS URL to host (spoofed sender fields ignored)
	h.handleMessage(phoneClient, []byte(`{"type":"open_url_request","targetDeviceId":"host_1","url":"https://example.com/news","from":"Spoofed","fromId":"fake"}`))

	hostMsg := drainJSON(hostClient)
	if hostMsg["type"] != "open_url_request" {
		t.Fatalf("expected open_url_request on host, got %v", hostMsg)
	}
	if hostMsg["url"] != "https://example.com/news" {
		t.Fatalf("unexpected url: %v", hostMsg["url"])
	}
	if hostMsg["fromId"] != "phone_1" || hostMsg["fromName"] != "Pixel 9" {
		t.Fatalf("expected verified sender phone_1 / Pixel 9, got %v / %v", hostMsg["fromId"], hostMsg["fromName"])
	}
	phoneAck := drainJSON(phoneClient)
	if phoneAck["type"] != "open_url_sent" || phoneAck["targetDeviceId"] != "host_1" {
		t.Fatalf("expected open_url_sent ack on phone, got %v", phoneAck)
	}
	if len(bystander.send) != 0 {
		t.Fatalf("bystander should not receive targeted open_url_request")
	}

	// 2. Host sends valid HTTP URL to phone
	h.handleMessage(hostClient, []byte(`{"type":"open_url_request","targetDeviceId":"phone_1","url":"http://example.org/map"}`))
	phoneMsg := drainJSON(phoneClient)
	if phoneMsg["type"] != "open_url_request" || phoneMsg["fromId"] != "host_1" || phoneMsg["url"] != "http://example.org/map" {
		t.Fatalf("unexpected message on phone: %v", phoneMsg)
	}
	hostAck := drainJSON(hostClient)
	if hostAck["type"] != "open_url_sent" {
		t.Fatalf("expected open_url_sent on host, got %v", hostAck)
	}

	// 3. Disallowed schemes, oversized URL, missing target, offline target
	badCases := []struct {
		payload    string
		wantReason string
	}{
		{`{"type":"open_url_request","targetDeviceId":"host_1","url":"javascript:alert(1)"}`, "invalid_url"},
		{`{"type":"open_url_request","targetDeviceId":"host_1","url":"file:///etc/passwd"}`, "invalid_url"},
		{`{"type":"open_url_request","targetDeviceId":"host_1","url":"https://example.com/` + strings.Repeat("a", 2100) + `"}`, "url_too_long"},
		{`{"type":"open_url_request","targetDeviceId":"   ","url":"https://example.com"}`, "invalid_target"},
		{`{"type":"open_url_request","targetDeviceId":"offline_peer","url":"https://example.com"}`, "target_offline"},
	}
	for idx, tc := range badCases {
		tester := &client{
			info: state.DeviceInfo{ID: fmt.Sprintf("tester_%d", idx), Name: "Tester"},
			send: make(chan outboundMsg, 4),
			done: make(chan struct{}),
		}
		h.handleMessage(tester, []byte(tc.payload))
		errMsg := drainJSON(tester)
		if errMsg["type"] != "open_url_error" || errMsg["reason"] != tc.wantReason {
			t.Fatalf("case %d: got %v, want open_url_error reason=%q", idx, errMsg, tc.wantReason)
		}
	}
	if len(hostClient.send) != 0 || len(bystander.send) != 0 {
		t.Fatalf("invalid requests must not notify any peer")
	}

	// 4. Rate limit on fresh client: 5 allowed, 6th returns rate_limited
	spammer := &client{
		info: state.DeviceInfo{ID: "spammer_1", Name: "Spammer"},
		send: make(chan outboundMsg, 16),
		done: make(chan struct{}),
	}
	for i := 0; i < openURLRateLimitMax; i++ {
		h.handleMessage(spammer, []byte(fmt.Sprintf(`{"type":"open_url_request","targetDeviceId":"host_1","url":"https://example.com/%d"}`, i)))
		ack := drainJSON(spammer)
		if ack["type"] != "open_url_sent" {
			t.Fatalf("request %d expected open_url_sent, got %v", i, ack)
		}
		_ = drainJSON(hostClient)
	}
	h.handleMessage(spammer, []byte(`{"type":"open_url_request","targetDeviceId":"host_1","url":"https://example.com/overflow"}`))
	rateErr := drainJSON(spammer)
	if rateErr["type"] != "open_url_error" || rateErr["reason"] != "rate_limited" {
		t.Fatalf("expected rate_limited error, got %v", rateErr)
	}
	if len(hostClient.send) != 0 {
		t.Fatalf("rate-limited request must not reach target")
	}
}

func TestDecodeTargetEnvelope(t *testing.T) {
	tests := []struct {
		name         string
		raw          string
		env          wsEnvelope
		wantEnvelope targetEnvelope
		wantTargetID string
	}{
		{
			name: "outer fields take precedence over nested payload",
			raw:  `{"target":" Outer Phone ","targetDeviceId":" outer_dev ","targetId":"outer_tid","deviceId":"outer_did","url":"https://outer.example"}`,
			env: wsEnvelope{
				DeviceID: "env_dev",
				Payload:  json.RawMessage(`{"target":"Nested Phone","targetDeviceId":"nested_dev","targetId":"nested_tid","deviceId":"nested_did","url":"https://nested.example"}`),
			},
			wantEnvelope: targetEnvelope{
				Target:         " Outer Phone ",
				TargetDeviceID: " outer_dev ",
				TargetID:       "outer_tid",
				DeviceID:       "outer_did",
				URL:            "https://outer.example",
			},
			wantTargetID: "outer_dev",
		},
		{
			name: "empty outer fields merge from nested payload",
			raw:  `{"target":"","url":""}`,
			env: wsEnvelope{
				Payload: json.RawMessage(`{"target":"  Pixel 9  ","targetDeviceId":"  nested_dev  ","targetId":"nested_tid","deviceId":"nested_did","url":"https://nested.example/path"}`),
			},
			wantEnvelope: targetEnvelope{
				Target:         "  Pixel 9  ",
				TargetDeviceID: "  nested_dev  ",
				TargetID:       "nested_tid",
				DeviceID:       "nested_did",
				URL:            "https://nested.example/path",
			},
			wantTargetID: "nested_dev",
		},
		{
			name: "partial outer fields merge missing fields from nested payload",
			raw:  `{"target":"Laptop","targetId":"outer_tid"}`,
			env: wsEnvelope{
				Payload: json.RawMessage(`{"target":"Ignored","targetDeviceId":"nested_dev","url":"https://merged.example"}`),
			},
			wantEnvelope: targetEnvelope{
				Target:         "Laptop",
				TargetDeviceID: "nested_dev",
				TargetID:       "outer_tid",
				URL:            "https://merged.example",
			},
			wantTargetID: "nested_dev",
		},
		{
			name: "fallback level 2: whitespace targetDeviceId falls through to targetId",
			raw:  `{"targetDeviceId":"   ","targetId":"  target_2  ","deviceId":"dev_3"}`,
			env:  wsEnvelope{DeviceID: "env_4"},
			wantEnvelope: targetEnvelope{
				TargetDeviceID: "   ",
				TargetID:       "  target_2  ",
				DeviceID:       "dev_3",
			},
			wantTargetID: "target_2",
		},
		{
			name: "fallback level 3: whitespace targetDeviceId and targetId fall through to deviceId",
			raw:  `{"targetDeviceId":" \t ","targetId":"  \n ","deviceId":"  dev_3  "}`,
			env:  wsEnvelope{DeviceID: "env_4"},
			wantEnvelope: targetEnvelope{
				TargetDeviceID: " \t ",
				TargetID:       "  \n ",
				DeviceID:       "  dev_3  ",
			},
			wantTargetID: "dev_3",
		},
		{
			name: "fallback level 4: whitespace candidates fall through to env.DeviceID",
			raw:  `{"targetDeviceId":"   ","targetId":"  ","deviceId":" \t "}`,
			env:  wsEnvelope{DeviceID: "  env_4  "},
			wantEnvelope: targetEnvelope{
				TargetDeviceID: "   ",
				TargetID:       "  ",
				DeviceID:       " \t ",
			},
			wantTargetID: "env_4",
		},
		{
			name: "malformed outer raw JSON is non-fatal and falls back to env.Payload and env.DeviceID",
			raw:  `{not-valid-json`,
			env: wsEnvelope{
				DeviceID: " env_fallback ",
				Payload:  json.RawMessage(`{"target":"Tablet","url":"https://fallback.example"}`),
			},
			wantEnvelope: targetEnvelope{
				Target: "Tablet",
				URL:    "https://fallback.example",
			},
			wantTargetID: "env_fallback",
		},
		{
			name: "malformed nested payload JSON is non-fatal and preserves outer fields",
			raw:  `{"target":"Phone","targetDeviceId":" outer_ok ","url":"https://outer-ok.example"}`,
			env: wsEnvelope{
				Payload: json.RawMessage(`{broken-payload`),
			},
			wantEnvelope: targetEnvelope{
				Target:         "Phone",
				TargetDeviceID: " outer_ok ",
				URL:            "https://outer-ok.example",
			},
			wantTargetID: "outer_ok",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			gotEnv, gotTargetID := decodeTargetEnvelope([]byte(tc.raw), tc.env)
			if gotEnv != tc.wantEnvelope {
				t.Fatalf("envelope = %+v, want %+v", gotEnv, tc.wantEnvelope)
			}
			if gotTargetID != tc.wantTargetID {
				t.Fatalf("targetID = %q, want %q", gotTargetID, tc.wantTargetID)
			}
		})
	}
}

func TestRingDeviceDualEnvelopeAndTargetFallback(t *testing.T) {
	h := New(state.New(), nil)

	sender := &client{
		info: state.DeviceInfo{ID: "sender_1", Name: "Sender Mac", OS: "macOS"},
		send: make(chan outboundMsg, 16),
		done: make(chan struct{}),
	}
	listener := &client{
		info: state.DeviceInfo{ID: "listener_1", Name: "Listener Phone", OS: "Android"},
		send: make(chan outboundMsg, 16),
		done: make(chan struct{}),
	}
	h.clients[sender] = struct{}{}
	h.clients[listener] = struct{}{}

	drainBroadcast := func() map[string]any {
		t.Helper()
		select {
		case msg := <-listener.send:
			var out map[string]any
			if err := json.Unmarshal(msg.data, &out); err != nil {
				t.Fatalf("unmarshal ring_device broadcast: %v", err)
			}
			// Drain sender's copy too so buffers stay empty between subcases.
			select {
			case <-sender.send:
			case <-time.After(200 * time.Millisecond):
				t.Fatalf("timed out draining sender broadcast copy")
			}
			return out
		case <-time.After(200 * time.Millisecond):
			t.Fatalf("timed out waiting for ring_device broadcast")
			return nil
		}
	}

	tests := []struct {
		name         string
		raw          string
		wantTarget   string
		wantTargetID string
	}{
		{
			name:         "outer precedence over nested payload with whitespace trimming",
			raw:          `{"type":"ring_device","target":"  Outer Phone  ","targetDeviceId":"  dev_outer  ","payload":{"target":"Nested Phone","targetDeviceId":"dev_nested"}}`,
			wantTarget:   "Outer Phone",
			wantTargetID: "dev_outer",
		},
		{
			name:         "nested payload fills empty outer fields",
			raw:          `{"type":"ring_device","payload":{"target":"  Nested Tablet  ","targetDeviceId":"  dev_nested  "}}`,
			wantTarget:   "Nested Tablet",
			wantTargetID: "dev_nested",
		},
		{
			name:         "fallback to targetId when targetDeviceId is whitespace",
			raw:          `{"type":"ring_device","targetDeviceId":"   ","payload":{"target":"Phone","targetId":"  dev_tid  ","deviceId":"dev_did"}}`,
			wantTarget:   "Phone",
			wantTargetID: "dev_tid",
		},
		{
			name:         "fallback to nested deviceId when targetDeviceId and targetId are whitespace",
			raw:          `{"type":"ring_device","targetDeviceId":" ","targetId":"\t","payload":{"target":"Watch","deviceId":"  dev_nested_did  "}}`,
			wantTarget:   "Watch",
			wantTargetID: "dev_nested_did",
		},
		{
			name:         "fallback to outer env deviceId when higher-priority fields are empty or whitespace",
			raw:          `{"type":"ring_device","targetDeviceId":"  ","targetId":" ","deviceId":"  dev_env  ","payload":{"target":"  Desktop  "}}`,
			wantTarget:   "Desktop",
			wantTargetID: "dev_env",
		},
		{
			name:         "malformed nested payload JSON is non-fatal",
			raw:          `{"type":"ring_device","target":"  Safe Target  ","targetDeviceId":"  dev_safe  ","payload":"not-an-object"}`,
			wantTarget:   "Safe Target",
			wantTargetID: "dev_safe",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			h.handleMessage(sender, []byte(tc.raw))
			got := drainBroadcast()
			if got["type"] != "ring_device" {
				t.Fatalf("type = %v, want ring_device", got["type"])
			}
			if got["target"] != tc.wantTarget {
				t.Fatalf("target = %q, want %q", got["target"], tc.wantTarget)
			}
			if got["targetDeviceId"] != tc.wantTargetID {
				t.Fatalf("targetDeviceId = %q, want %q", got["targetDeviceId"], tc.wantTargetID)
			}
			if got["deviceId"] != tc.wantTargetID {
				t.Fatalf("deviceId = %q, want %q", got["deviceId"], tc.wantTargetID)
			}
			if got["from"] != "Sender Mac" || got["fromId"] != "sender_1" || got["fromName"] != "Sender Mac" {
				t.Fatalf("unexpected sender metadata: %v", got)
			}
		})
	}
}

func TestOpenURLRequestDualEnvelopeAndTargetFallback(t *testing.T) {
	h := New(state.New(), nil)

	targets := []string{"dev_outer", "dev_nested", "dev_tid", "dev_did", "dev_env"}
	clientsByID := make(map[string]*client, len(targets))
	for _, id := range targets {
		cl := &client{
			info: state.DeviceInfo{ID: id, Name: "Peer " + id, OS: "Linux"},
			send: make(chan outboundMsg, 8),
			done: make(chan struct{}),
		}
		h.clients[cl] = struct{}{}
		clientsByID[id] = cl
	}

	drainJSON := func(c *client) map[string]any {
		t.Helper()
		select {
		case msg := <-c.send:
			var out map[string]any
			if err := json.Unmarshal(msg.data, &out); err != nil {
				t.Fatalf("unmarshal message: %v", err)
			}
			return out
		case <-time.After(200 * time.Millisecond):
			t.Fatalf("timed out waiting for message on %s", c.info.ID)
			return nil
		}
	}

	tests := []struct {
		name         string
		raw          string
		wantTargetID string
		wantURL      string
	}{
		{
			name:         "outer precedence over nested payload",
			raw:          `{"type":"open_url_request","targetDeviceId":"  dev_outer  ","url":"https://outer.example/a","payload":{"targetDeviceId":"dev_nested","url":"https://nested.example/b"}}`,
			wantTargetID: "dev_outer",
			wantURL:      "https://outer.example/a",
		},
		{
			name:         "nested payload fills empty outer targetDeviceId and url",
			raw:          `{"type":"open_url_request","payload":{"targetDeviceId":"  dev_nested  ","url":"https://nested.example/b"}}`,
			wantTargetID: "dev_nested",
			wantURL:      "https://nested.example/b",
		},
		{
			name:         "fallback to targetId when targetDeviceId is whitespace",
			raw:          `{"type":"open_url_request","targetDeviceId":"   ","payload":{"targetId":"  dev_tid  ","deviceId":"dev_did","url":"https://tid.example/c"}}`,
			wantTargetID: "dev_tid",
			wantURL:      "https://tid.example/c",
		},
		{
			name:         "fallback to nested deviceId when targetDeviceId and targetId are whitespace",
			raw:          `{"type":"open_url_request","targetDeviceId":" ","targetId":"\t","payload":{"deviceId":"  dev_did  ","url":"https://did.example/d"}}`,
			wantTargetID: "dev_did",
			wantURL:      "https://did.example/d",
		},
		{
			name:         "fallback to outer env deviceId",
			raw:          `{"type":"open_url_request","targetDeviceId":"  ","targetId":" ","deviceId":"  dev_env  ","payload":{"url":"https://env.example/e"}}`,
			wantTargetID: "dev_env",
			wantURL:      "https://env.example/e",
		},
	}

	for idx, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			sender := &client{
				info: state.DeviceInfo{ID: fmt.Sprintf("url_sender_%d", idx), Name: "URL Sender"},
				send: make(chan outboundMsg, 8),
				done: make(chan struct{}),
			}
			h.handleMessage(sender, []byte(tc.raw))

			targetClient := clientsByID[tc.wantTargetID]
			delivered := drainJSON(targetClient)
			if delivered["type"] != "open_url_request" || delivered["targetDeviceId"] != tc.wantTargetID || delivered["url"] != tc.wantURL {
				t.Fatalf("unexpected delivered message: %v", delivered)
			}
			ack := drainJSON(sender)
			if ack["type"] != "open_url_sent" || ack["targetDeviceId"] != tc.wantTargetID || ack["url"] != tc.wantURL {
				t.Fatalf("unexpected ack message: %v", ack)
			}
		})
	}

	// Verify targetID truncation to 80 runes is preserved on open_url_request.
	longID := strings.Repeat("x", 95)
	wantTruncated := strings.Repeat("x", 80)
	truncSender := &client{
		info: state.DeviceInfo{ID: "trunc_sender", Name: "Trunc Sender"},
		send: make(chan outboundMsg, 4),
		done: make(chan struct{}),
	}
	h.handleMessage(truncSender, []byte(fmt.Sprintf(`{"type":"open_url_request","payload":{"targetDeviceId":"  %s  ","url":"https://example.com"}}`, longID)))
	errMsg := drainJSON(truncSender)
	if errMsg["type"] != "open_url_error" || errMsg["reason"] != "target_offline" || errMsg["targetDeviceId"] != wantTruncated {
		t.Fatalf("expected truncated targetDeviceId of len 80 in target_offline error, got %v", errMsg)
	}
}

func TestOnClientsChangedFiresOnJoinIdentifyAndLeave(t *testing.T) {
	h := New(state.New(), nil)
	h.pingInterval = 0
	h.pongWait = 0

	changedCh := make(chan struct{}, 16)
	h.SetClipboardHooks(func() {
		select {
		case changedCh <- struct{}{}:
		default:
		}
	}, nil, nil, nil)

	waitChanged := func(label string) {
		t.Helper()
		select {
		case <-changedCh:
		case <-time.After(2 * time.Second):
			t.Fatalf("timed out waiting for onClientsChanged (%s)", label)
		}
	}

	srvConn, rawConn, cleanup := newTestWSConn(t)
	defer cleanup()

	done := make(chan struct{})
	go func() {
		defer close(done)
		h.ServeConn(srvConn, state.DeviceInfo{ID: "peer_1", Name: "LAN Device", OS: "Browser"}, false, map[string]any{})
	}()

	// 1. Join triggers onClientsChanged.
	waitChanged("join")

	// 2. Identify changing Name/OS triggers onClientsChanged.
	if err := writeMaskedClientFrame(rawConn, 0x1, []byte(`{"type":"identify","payload":{"id":"peer_1","name":"Pixel 9","os":"Android"}}`)); err != nil {
		t.Fatalf("write identify: %v", err)
	}
	waitChanged("identify")

	// 3. Disconnect triggers onClientsChanged.
	_ = rawConn.Close()
	waitChanged("leave")
	<-done
}

func TestRemoteDevicesAndRemoteConnectedCountExcludeHostClients(t *testing.T) {
	h := New(state.New(), nil)

	hostTab := &client{
		isHost: true,
		info: state.DeviceInfo{
			ID:       "dev_host",
			Name:     "Host Dashboard",
			OS:       "macOS",
			LastSeen: 3000,
		},
	}
	h.clients[hostTab] = struct{}{}

	// Host-only: Devices/ConnectedCount still include host, Remote* return empty/0.
	if got := h.ConnectedCount(); got != 1 {
		t.Fatalf("expected ConnectedCount() == 1 with host tab, got %d", got)
	}
	if got := len(h.Devices()); got != 1 {
		t.Fatalf("expected len(Devices()) == 1 with host tab, got %d", got)
	}
	if got := h.RemoteConnectedCount(); got != 0 {
		t.Fatalf("expected RemoteConnectedCount() == 0 with only host tab, got %d", got)
	}
	if got := h.RemoteDevices(); len(got) != 0 {
		t.Fatalf("expected RemoteDevices() empty with only host tab, got %+v", got)
	}

	// Add 3 remote peers (including a duplicate connection for dev_p2) alongside the host tab.
	h.clients[&client{
		isHost: false,
		info:   state.DeviceInfo{ID: "dev_p1", Name: "Pixel 9", OS: "Android", LastSeen: 1000},
	}] = struct{}{}
	h.clients[&client{
		isHost: false,
		info:   state.DeviceInfo{ID: "dev_p2", Name: "iPhone Old", OS: "iOS", LastSeen: 1100},
	}] = struct{}{}
	h.clients[&client{
		isHost: false,
		info:   state.DeviceInfo{ID: "dev_p2", Name: "iPhone New", OS: "iOS", LastSeen: 2200},
	}] = struct{}{}
	h.clients[&client{
		isHost: false,
		info:   state.DeviceInfo{ID: "dev_p3", Name: "Studio Laptop", OS: "Linux", LastSeen: 1500},
	}] = struct{}{}

	if got := h.ConnectedCount(); got != 4 {
		t.Fatalf("expected ConnectedCount() == 4 (1 host + 3 remote), got %d", got)
	}
	if got := h.RemoteConnectedCount(); got != 3 {
		t.Fatalf("expected RemoteConnectedCount() == 3, got %d", got)
	}
	remoteDevs := h.RemoteDevices()
	if len(remoteDevs) != 3 {
		t.Fatalf("expected 3 remote devices, got %d: %+v", len(remoteDevs), remoteDevs)
	}
	wantIDs := []string{"dev_p1", "dev_p2", "dev_p3"}
	for i, wantID := range wantIDs {
		if remoteDevs[i].ID != wantID {
			t.Fatalf("remoteDevs[%d].ID = %q, want %q", i, remoteDevs[i].ID, wantID)
		}
	}
	if remoteDevs[1].Name != "iPhone New" {
		t.Fatalf("expected deduplicated newest Name for dev_p2, got %q", remoteDevs[1].Name)
	}
}
