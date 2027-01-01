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

func TestDecodeInputEnvelope(t *testing.T) {
	floatPtr := func(v float64) *float64 { return &v }
	equalFloatPtr := func(a, b *float64) bool {
		if (a == nil) != (b == nil) {
			return false
		}
		return a == nil || *a == *b
	}
	equalStrings := func(a, b []string) bool {
		if len(a) != len(b) {
			return false
		}
		for i := range a {
			if a[i] != b[i] {
				return false
			}
		}
		return true
	}

	tests := []struct {
		name string
		raw  string
		env  wsEnvelope
		want inputEnvelope
	}{
		{
			name: "flat top-level pointer delta without payload",
			raw:  `{"type":"input_pointer_delta","dx":12.5,"dy":-4.25,"scrollX":1,"scrollY":-2}`,
			want: inputEnvelope{
				DX:      floatPtr(12.5),
				DY:      floatPtr(-4.25),
				ScrollX: floatPtr(1),
				ScrollY: floatPtr(-2),
			},
		},
		{
			name: "nested payload populates all fields when omitted at top level",
			raw:  `{"type":"input_mouse_action","payload":{"dx":3,"dy":4,"scrollX":5,"scrollY":6,"action":"click","button":"right","text":"hello","key":"enter","modifiers":["ctrl","shift"]}}`,
			env:  wsEnvelope{Payload: json.RawMessage(`{"dx":3,"dy":4,"scrollX":5,"scrollY":6,"action":"click","button":"right","text":"hello","key":"enter","modifiers":["ctrl","shift"]}`)},
			want: inputEnvelope{
				DX:        floatPtr(3),
				DY:        floatPtr(4),
				ScrollX:   floatPtr(5),
				ScrollY:   floatPtr(6),
				Action:    "click",
				Button:    "right",
				Text:      "hello",
				Key:       "enter",
				Modifiers: []string{"ctrl", "shift"},
			},
		},
		{
			name: "mixed envelope gives top-level precedence and fills missing fields from payload",
			raw:  `{"type":"input_mouse_action","action":"scroll","dx":7,"modifiers":["alt"],"payload":{"action":"click","button":"middle","dx":99,"dy":-8,"scrollY":3,"text":"ignored-or-filled","key":"tab","modifiers":["ctrl"]}}`,
			env:  wsEnvelope{Payload: json.RawMessage(`{"action":"click","button":"middle","dx":99,"dy":-8,"scrollY":3,"text":"ignored-or-filled","key":"tab","modifiers":["ctrl"]}`)},
			want: inputEnvelope{
				DX:        floatPtr(7),
				DY:        floatPtr(-8),
				ScrollY:   floatPtr(3),
				Action:    "scroll",
				Button:    "middle",
				Text:      "ignored-or-filled",
				Key:       "tab",
				Modifiers: []string{"alt"},
			},
		},
		{
			name: "explicit zero numeric top-level values do not fall back to payload",
			raw:  `{"type":"input_pointer_delta","dx":0,"dy":0,"scrollX":0,"scrollY":0,"payload":{"dx":10,"dy":20,"scrollX":30,"scrollY":40}}`,
			env:  wsEnvelope{Payload: json.RawMessage(`{"dx":10,"dy":20,"scrollX":30,"scrollY":40}`)},
			want: inputEnvelope{
				DX:      floatPtr(0),
				DY:      floatPtr(0),
				ScrollX: floatPtr(0),
				ScrollY: floatPtr(0),
			},
		},
		{
			name: "malformed outer JSON falls back to payload",
			raw:  `{broken`,
			env:  wsEnvelope{Payload: json.RawMessage(`{"action":"next","dx":2,"dy":0}`)},
			want: inputEnvelope{
				DX:     floatPtr(2),
				DY:     floatPtr(0),
				Action: "next",
			},
		},
		{
			name: "malformed payload JSON preserves outer fields",
			raw:  `{"type":"input_keyboard","text":"abc","key":"a","modifiers":["meta"]}`,
			env:  wsEnvelope{Payload: json.RawMessage(`{broken`)},
			want: inputEnvelope{
				Text:      "abc",
				Key:       "a",
				Modifiers: []string{"meta"},
			},
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := decodeInputEnvelope([]byte(tc.raw), tc.env)
			if !equalFloatPtr(got.DX, tc.want.DX) {
				t.Fatalf("DX = %v, want %v", got.DX, tc.want.DX)
			}
			if !equalFloatPtr(got.DY, tc.want.DY) {
				t.Fatalf("DY = %v, want %v", got.DY, tc.want.DY)
			}
			if !equalFloatPtr(got.ScrollX, tc.want.ScrollX) {
				t.Fatalf("ScrollX = %v, want %v", got.ScrollX, tc.want.ScrollX)
			}
			if !equalFloatPtr(got.ScrollY, tc.want.ScrollY) {
				t.Fatalf("ScrollY = %v, want %v", got.ScrollY, tc.want.ScrollY)
			}
			if got.Action != tc.want.Action {
				t.Fatalf("Action = %q, want %q", got.Action, tc.want.Action)
			}
			if got.Button != tc.want.Button {
				t.Fatalf("Button = %q, want %q", got.Button, tc.want.Button)
			}
			if got.Text != tc.want.Text {
				t.Fatalf("Text = %q, want %q", got.Text, tc.want.Text)
			}
			if got.Key != tc.want.Key {
				t.Fatalf("Key = %q, want %q", got.Key, tc.want.Key)
			}
			if !equalStrings(got.Modifiers, tc.want.Modifiers) {
				t.Fatalf("Modifiers = %v, want %v", got.Modifiers, tc.want.Modifiers)
			}
		})
	}
}

func TestHubRemoteInputEnvelopesAndErrors(t *testing.T) {
	st := state.New()
	rs := st.RoomSettings()
	rs.AllowRemoteInput = true
	st.SetRoomSettings(rs)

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

	peerClient := &client{
		isHost: false,
		info:   state.DeviceInfo{ID: "phone-2", Name: "Pixel Phone 2"},
		send:   make(chan outboundMsg, defaultSendQueueSize),
		done:   make(chan struct{}),
	}
	h.mu.Lock()
	h.clients[peerClient] = struct{}{}
	h.mu.Unlock()

	// 1. Nested payload envelopes and explicit zero dx/dy values.
	h.handleMessage(peerClient, []byte(`{"type":"input_pointer_delta","dx":0,"dy":0,"payload":{"dx":25,"dy":30,"scrollX":2,"scrollY":-3}}`))
	h.handleMessage(peerClient, []byte(`{"type":"input_mouse_action","action":"scroll","payload":{"scrollX":1,"scrollY":-4}}`))
	h.handleMessage(peerClient, []byte(`{"type":"input_keyboard","payload":{"key":"enter","modifiers":["ctrl"]}}`))
	h.handleMessage(peerClient, []byte(`{"type":"presenter_command","payload":{"action":"previous"}}`))

	mock.mu.Lock()
	if len(mock.deltas) != 1 || mock.deltas[0].DX != 0 || mock.deltas[0].DY != 0 || mock.deltas[0].ScrollX != 2 || mock.deltas[0].ScrollY != -3 {
		t.Fatalf("unexpected pointer delta: %+v", mock.deltas)
	}
	if len(mock.mice) != 1 || mock.mice[0].Action != "scroll" || mock.mice[0].ScrollX != 1 || mock.mice[0].ScrollY != -4 {
		t.Fatalf("unexpected mouse action: %+v", mock.mice)
	}
	if len(mock.keys) != 2 || mock.keys[0].Key != "enter" || len(mock.keys[0].Modifiers) != 1 || mock.keys[0].Modifiers[0] != "ctrl" || mock.keys[1].Key != "left" {
		t.Fatalf("unexpected keyboard/presenter events: %+v", mock.keys)
	}
	mock.mu.Unlock()

	// 2. Missing dx/dy returns structured input_error via sendInputError.
	h.handleMessage(peerClient, []byte(`{"type":"input_pointer_delta","dx":5}`))
	errMsg := readOutboundJSON(t, peerClient)
	if errMsg["type"] != "input_error" || errMsg["code"] != "INVALID_ARGUMENT" || errMsg["reason"] != "invalid_delta" || errMsg["message"] == "" {
		t.Fatalf("expected INVALID_ARGUMENT/invalid_delta input_error, got %#v", errMsg)
	}

	// 3. Invalid presenter command returns structured input_error via sendInputError.
	h.handleMessage(peerClient, []byte(`{"type":"presenter_command","payload":{"action":"unsupported_action"}}`))
	cmdErrMsg := readOutboundJSON(t, peerClient)
	if cmdErrMsg["type"] != "input_error" || cmdErrMsg["code"] != "INVALID_ARGUMENT" || cmdErrMsg["reason"] == "" || cmdErrMsg["message"] == "" {
		t.Fatalf("expected INVALID_ARGUMENT input_error for presenter command, got %#v", cmdErrMsg)
	}

	// 4. Disabling remote input returns PERMISSION_DENIED/disabled_by_host with full schema.
	rs.AllowRemoteInput = false
	st.SetRoomSettings(rs)
	h.handleMessage(peerClient, []byte(`{"type":"presenter_command","action":"next"}`))
	permErrMsg := readOutboundJSON(t, peerClient)
	if permErrMsg["type"] != "input_error" || permErrMsg["code"] != "PERMISSION_DENIED" || permErrMsg["reason"] != "disabled_by_host" || permErrMsg["message"] != "Remote input is disabled by the room host" {
		t.Fatalf("expected PERMISSION_DENIED/disabled_by_host input_error, got %#v", permErrMsg)
	}
}
