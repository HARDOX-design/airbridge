package hub

import (
	"encoding/json"
	"sync"
	"testing"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/osinput"
	"github.com/ursishant/airbridge/server-go/internal/state"
)

type mockInputBackend struct {
	mu     sync.Mutex
	deltas []osinput.DeltaEvent
	mice   []osinput.MouseEvent
	keys   []osinput.KeyEvent
}

func (m *mockInputBackend) SendDelta(ev osinput.DeltaEvent) error {
	m.mu.Lock()
	m.deltas = append(m.deltas, ev)
	m.mu.Unlock()
	return nil
}

func (m *mockInputBackend) SendMouse(ev osinput.MouseEvent) error {
	m.mu.Lock()
	m.mice = append(m.mice, ev)
	m.mu.Unlock()
	return nil
}

func (m *mockInputBackend) SendKey(ev osinput.KeyEvent) error {
	m.mu.Lock()
	m.keys = append(m.keys, ev)
	m.mu.Unlock()
	return nil
}

func (m *mockInputBackend) Close() error { return nil }

func TestHubRemoteInputGatingRateLimitingAndNoQueueEviction(t *testing.T) {
	st := state.New()
	h := New(st, nil)
	mock := &mockInputBackend{}
	h.SetInputController(osinput.New(osinput.Config{
		CapabilitiesOverride: &osinput.Capabilities{
			Pointer:   true,
			Keyboard:  true,
			Presenter: true,
			Platform:  "linux",
			Backend:   "xdotool",
		},
		Backend: mock,
	}))

	hostClient := &client{
		isHost: true,
		info:   state.DeviceInfo{ID: "host-1", Name: "Host PC"},
		send:   make(chan outboundMsg, defaultSendQueueSize),
		done:   make(chan struct{}),
	}
	peerClient := &client{
		isHost: false,
		info:   state.DeviceInfo{ID: "phone-1", Name: "Pixel Phone"},
		send:   make(chan outboundMsg, defaultSendQueueSize),
		done:   make(chan struct{}),
	}
	h.mu.Lock()
	h.clients[hostClient] = struct{}{}
	h.clients[peerClient] = struct{}{}
	h.mu.Unlock()

	// 1. Default allowRemoteInput is false -> PERMISSION_DENIED
	h.handleMessage(peerClient, []byte(`{"type":"input_pointer_delta","dx":10,"dy":5}`))
	select {
	case msg := <-peerClient.send:
		var parsed map[string]any
		if err := json.Unmarshal(msg.data, &parsed); err != nil {
			t.Fatal(err)
		}
		if parsed["type"] != "input_error" || parsed["code"] != "PERMISSION_DENIED" {
			t.Fatalf("expected PERMISSION_DENIED, got %#v", parsed)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for PERMISSION_DENIED")
	}

	// 2. Enable allowRemoteInput and stream 70 pointer frames (60 Hz burst):
	//    - No outbound messages to peer
	//    - At most 1 throttled remote_input_activity to host (never overflows defaultSendQueueSize=64!)
	rs := st.RoomSettings()
	rs.AllowRemoteInput = true
	st.SetRoomSettings(rs)

	for i := 0; i < 70; i++ {
		h.handleMessage(peerClient, []byte(`{"type":"input_pointer_delta","dx":500,"dy":-500}`))
	}
	mock.mu.Lock()
	deltaCount := len(mock.deltas)
	firstDelta := mock.deltas[0]
	mock.mu.Unlock()
	if deltaCount != 70 {
		t.Fatalf("expected 70 pointer deltas dispatched, got %d", deltaCount)
	}
	if firstDelta.DX != osinput.MaxPointerDelta || firstDelta.DY != -osinput.MaxPointerDelta {
		t.Fatalf("expected clamped delta +/-%d, got %+v", osinput.MaxPointerDelta, firstDelta)
	}
	if len(peerClient.send) != 0 {
		t.Fatalf("expected 0 outbound frames queued to peer during 60Hz stream, got %d", len(peerClient.send))
	}
	if len(hostClient.send) != 1 {
		t.Fatalf("expected 1 throttled remote_input_activity frame on host, got %d", len(hostClient.send))
	}

	// 3. Exceed 75 fps pointer rate limit -> RATE_LIMITED, while discrete bucket still works.
	for i := 0; i < 10; i++ {
		h.handleMessage(peerClient, []byte(`{"type":"input_pointer_delta","dx":1,"dy":0}`))
	}
	select {
	case msg := <-peerClient.send:
		var parsed map[string]any
		_ = json.Unmarshal(msg.data, &parsed)
		if parsed["code"] != "RATE_LIMITED" {
			t.Fatalf("expected RATE_LIMITED, got %#v", parsed)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for RATE_LIMITED")
	}

	// Discrete events use separate bucket and still succeed.
	h.handleMessage(peerClient, []byte(`{"type":"input_mouse_action","action":"right_click"}`))
	h.handleMessage(peerClient, []byte(`{"type":"input_keyboard","text":"Hi 🚀"}`))
	h.handleMessage(peerClient, []byte(`{"type":"presenter_command","action":"next"}`))

	mock.mu.Lock()
	if len(mock.mice) != 1 || mock.mice[0].Button != "right" {
		t.Fatalf("expected right_click dispatched, got %+v", mock.mice)
	}
	if len(mock.keys) != 2 || mock.keys[0].Text != "Hi 🚀" || mock.keys[1].Key != "right" {
		t.Fatalf("expected keyboard and presenter dispatched, got %+v", mock.keys)
	}
	mock.mu.Unlock()
}
