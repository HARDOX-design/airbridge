package hub

import (
	"bufio"
	"encoding/binary"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"reflect"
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
