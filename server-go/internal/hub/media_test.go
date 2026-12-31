package hub

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/osmedia"
	"github.com/ursishant/airbridge/server-go/internal/state"
)

func newTestMediaClient(id string, isHost bool) *client {
	return &client{
		isHost: isHost,
		info: state.DeviceInfo{
			ID:   id,
			Name: "Peer " + id,
			OS:   "iOS",
		},
		send: make(chan outboundMsg, 64),
		done: make(chan struct{}),
	}
}

func readOutboundJSON(t *testing.T, c *client) map[string]any {
	t.Helper()
	select {
	case msg := <-c.send:
		var out map[string]any
		if err := json.Unmarshal(msg.data, &out); err != nil {
			t.Fatalf("failed to unmarshal outbound message: %v", err)
		}
		return out
	default:
		t.Fatal("expected outbound WebSocket message, but queue was empty")
		return nil
	}
}

func TestHubRemoteMediaParity(t *testing.T) {
	st := state.New()
	h := New(st, nil)

	status := "playing"
	title := "Midnight City"
	artist := "M83"
	volume := 60
	muted := false
	execCount := 0

	mockCtrl := osmedia.New(osmedia.Config{
		GOOS: "linux",
		LookPath: func(bin string) (string, error) {
			return "/usr/bin/" + bin, nil
		},
		Runner: func(_ context.Context, file string, args ...string) (string, error) {
			execCount++
			if file == "playerctl" && len(args) > 0 && args[0] == "metadata" {
				return fmt.Sprintf("%s\t%s\t%s\n", status, title, artist), nil
			}
			if file == "playerctl" && len(args) > 0 {
				switch args[0] {
				case "pause":
					status = "paused"
				case "play":
					status = "playing"
				case "play-pause":
					if status == "playing" {
						status = "paused"
					} else {
						status = "playing"
					}
				case "next":
					title = "Next Track"
				case "previous":
					title = "Previous Track"
				}
				return "", nil
			}
			if file == "pactl" && len(args) > 0 {
				switch args[0] {
				case "get-sink-volume":
					return fmt.Sprintf("Volume: front-left: 32768 /  %d%% / -12 dB\n", volume), nil
				case "get-sink-mute":
					if muted {
						return "Mute: yes\n", nil
					}
					return "Mute: no\n", nil
				case "set-sink-volume":
					pct := strings.TrimSuffix(args[2], "%")
					if n, err := strconv.Atoi(pct); err == nil {
						volume = n
					}
					return "", nil
				case "set-sink-mute":
					switch args[2] {
					case "toggle":
						muted = !muted
					case "1":
						muted = true
					case "0":
						muted = false
					}
					return "", nil
				}
			}
			return "", nil
		},
	})
	h.SetMediaHooks(mockCtrl, nil, nil)

	c1 := newTestMediaClient("dev_phone_1", false)
	c2 := newTestMediaClient("dev_phone_2", false)
	h.mu.Lock()
	h.clients[c1] = struct{}{}
	h.clients[c2] = struct{}{}
	h.mu.Unlock()

	// 1. Disabled by default: media_state_request returns enabled=false, mutating commands return PERMISSION_DENIED.
	h.handleMessage(c1, []byte(`{"type":"media_state_request"}`))
	stateMsg := readOutboundJSON(t, c1)
	if stateMsg["type"] != "media_state_update" {
		t.Fatalf("expected media_state_update, got %+v", stateMsg)
	}
	payload := stateMsg["payload"].(map[string]any)
	if payload["enabled"] != false {
		t.Fatalf("expected enabled=false when disabled, got %+v", payload)
	}

	h.handleMessage(c1, []byte(`{"type":"media_command","action":"pause"}`))
	errMsg := readOutboundJSON(t, c1)
	if errMsg["type"] != "media_error" || errMsg["code"] != "PERMISSION_DENIED" || errMsg["reason"] != "disabled_by_host" {
		t.Fatalf("expected PERMISSION_DENIED error, got %+v", errMsg)
	}
	if execCount != 0 {
		t.Fatalf("expected zero OS executions while disabled, got %d", execCount)
	}

	// 2. Enable allowRemoteMediaControl and verify transport, clamped volume, and mute broadcast to all peers.
	rs := st.RoomSettings()
	rs.AllowRemoteMediaControl = true
	st.SetRoomSettings(rs)

	h.handleMessage(c1, []byte(`{"type":"media_command","action":"pause"}`))
	u1 := readOutboundJSON(t, c1)
	u2 := readOutboundJSON(t, c2)
	if u1["type"] != "media_state_update" || u2["type"] != "media_state_update" {
		t.Fatalf("expected broadcast media_state_update to both peers")
	}
	if u2["payload"].(map[string]any)["status"] != "paused" {
		t.Fatalf("expected paused status broadcast, got %+v", u2)
	}

	h.handleMessage(c1, []byte(`{"type":"volume_set","volume":145}`))
	_ = readOutboundJSON(t, c1)
	v2 := readOutboundJSON(t, c2)
	if v2["payload"].(map[string]any)["volume"].(float64) != 100 {
		t.Fatalf("expected clamped volume 100, got %+v", v2)
	}

	h.handleMessage(c1, []byte(`{"type":"volume_mute"}`))
	_ = readOutboundJSON(t, c1)
	m2 := readOutboundJSON(t, c2)
	if m2["payload"].(map[string]any)["muted"] != true {
		t.Fatalf("expected muted=true after toggle, got %+v", m2)
	}

	// 3. Invalid payload validation.
	h.handleMessage(c1, []byte(`{"type":"media_command","action":"stop; whoami"}`))
	bad := readOutboundJSON(t, c1)
	if bad["type"] != "media_error" || bad["code"] != "INVALID_ARGUMENT" {
		t.Fatalf("expected INVALID_ARGUMENT error, got %+v", bad)
	}

	// 4. Rate limiting (20 per 10s; c1 already sent 5 commands above -> send 15 more, then 16th hits RATE_LIMITED).
	for i := 0; i < 15; i++ {
		h.handleMessage(c1, []byte(`{"type":"volume_set","volume":50}`))
		_ = readOutboundJSON(t, c1)
		_ = readOutboundJSON(t, c2)
	}
	h.handleMessage(c1, []byte(`{"type":"volume_set","volume":55}`))
	rl := readOutboundJSON(t, c1)
	if rl["type"] != "media_error" || rl["code"] != "RATE_LIMITED" {
		t.Fatalf("expected RATE_LIMITED error, got %+v", rl)
	}

	// 5. Missing capability returns CAPABILITY_UNAVAILABLE cleanly.
	noCapCtrl := osmedia.New(osmedia.Config{
		GOOS: "linux",
		LookPath: func(string) (string, error) {
			return "", errors.New("not found")
		},
	})
	h.SetMediaHooks(noCapCtrl, nil, nil)
	h.handleMessage(c2, []byte(`{"type":"media_command","action":"play"}`))
	unavail := readOutboundJSON(t, c2)
	if unavail["type"] != "media_error" || unavail["code"] != "CAPABILITY_UNAVAILABLE" {
		t.Fatalf("expected CAPABILITY_UNAVAILABLE error, got %+v", unavail)
	}
}

func TestHubSeekAndPlayerSelection(t *testing.T) {
	st := state.New()
	rs := st.RoomSettings()
	rs.AllowRemoteMediaControl = true
	st.SetRoomSettings(rs)
	h := New(st, nil)

	pngBytes := []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D}
	posUs := int64(25_000_000)
	ctrl := osmedia.New(osmedia.Config{
		GOOS: "linux",
		LookPath: func(bin string) (string, error) {
			return "/usr/bin/" + bin, nil
		},
		ReadArtworkFile: func(string, int) ([]byte, bool) {
			return pngBytes, true
		},
		Runner: func(_ context.Context, file string, args ...string) (string, error) {
			if file == "playerctl" && len(args) > 0 && args[0] == "--list-all" {
				return "spotify\nchromium.instance7\n", nil
			}
			if file == "playerctl" {
				for i, a := range args {
					if a == "position" && i+1 < len(args) {
						if sec, err := strconv.ParseFloat(args[i+1], 64); err == nil {
							posUs = int64(sec * 1_000_000)
						}
						return "", nil
					}
					if a == "metadata" {
						target := "spotify"
						if len(args) >= 2 && args[0] == "-p" {
							target = args[1]
						}
						return fmt.Sprintf("Playing\tTrack %s\tArtist\t%d\t180000000\t%s\tfile:///tmp/art.png\n", target, posUs, target), nil
					}
				}
			}
			return "", nil
		},
	})
	h.SetMediaHooks(ctrl, nil, nil)

	c1 := newTestMediaClient("dev_1", false)
	h.mu.Lock()
	h.clients[c1] = struct{}{}
	h.mu.Unlock()

	h.handleMessage(c1, []byte(`{"type":"media_select_player","player":"chromium.instance7"}`))
	sel := readOutboundJSON(t, c1)
	if sel["type"] != "media_state_update" {
		t.Fatalf("expected media_state_update, got %+v", sel)
	}
	payload := sel["payload"].(map[string]any)
	if payload["activePlayer"] != "chromium.instance7" || payload["title"] != "Track chromium.instance7" {
		t.Fatalf("unexpected selected player payload: %+v", payload)
	}
	if payload["artworkHash"] == nil || payload["artworkHash"] == "" {
		t.Fatalf("expected non-empty artworkHash, got %+v", payload)
	}

	h.handleMessage(c1, []byte(`{"type":"media_seek","positionMs":60000}`))
	sought := readOutboundJSON(t, c1)
	if sought["type"] != "media_state_update" {
		t.Fatalf("expected media_state_update after seek, got %+v", sought)
	}
	soughtPayload := sought["payload"].(map[string]any)
	if soughtPayload["positionMs"].(float64) != 60000 {
		t.Fatalf("expected positionMs=60000, got %+v", soughtPayload)
	}

	h.handleMessage(c1, []byte(`{"type":"media_seek","positionMs":-5}`))
	badSeek := readOutboundJSON(t, c1)
	if badSeek["type"] != "media_error" || badSeek["code"] != "INVALID_ARGUMENT" {
		t.Fatalf("expected INVALID_ARGUMENT for negative seek, got %+v", badSeek)
	}
}

func TestSlidingWindowLimiterAllow(t *testing.T) {
	base := time.Date(2026, 1, 1, 12, 0, 0, 0, time.UTC)
	window := 10 * time.Second

	type step struct {
		offset time.Duration
		want   bool
	}
	tests := []struct {
		name   string
		max    int
		window time.Duration
		steps  []step
	}{
		{
			name:   "enforces cap within window",
			max:    3,
			window: window,
			steps: []step{
				{offset: 0, want: true},
				{offset: 1 * time.Second, want: true},
				{offset: 2 * time.Second, want: true},
				{offset: 3 * time.Second, want: false},
				{offset: 9 * time.Second, want: false},
			},
		},
		{
			name:   "exact window boundary expires oldest entry while 1ns before does not",
			max:    2,
			window: window,
			steps: []step{
				{offset: 0, want: true},
				{offset: 2 * time.Second, want: true},
				{offset: window - time.Nanosecond, want: false},
				{offset: window, want: true},
				{offset: window + time.Second, want: false},
				{offset: window + 2*time.Second, want: true},
			},
		},
		{
			name:   "full window expiry restores full capacity",
			max:    2,
			window: window,
			steps: []step{
				{offset: 0, want: true},
				{offset: 1 * time.Second, want: true},
				{offset: 2 * time.Second, want: false},
				{offset: 11 * time.Second, want: true},
				{offset: 11 * time.Second, want: true},
				{offset: 11 * time.Second, want: false},
			},
		},
		{
			name:   "non-positive max always denies",
			max:    0,
			window: window,
			steps: []step{
				{offset: 0, want: false},
				{offset: window + time.Second, want: false},
			},
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			var limiter slidingWindowLimiter
			for i, st := range tc.steps {
				got := limiter.allow(base.Add(st.offset), tc.max, tc.window)
				if got != st.want {
					t.Fatalf("step %d (offset %v): allow() = %v, want %v", i, st.offset, got, st.want)
				}
			}
		})
	}
}

func TestDecodeMediaEnvelope(t *testing.T) {
	floatPtr := func(v float64) *float64 { return &v }
	boolPtr := func(v bool) *bool { return &v }

	tests := []struct {
		name            string
		raw             string
		env             wsEnvelope
		wantAction      string
		wantVolume      *float64
		wantMuted       *bool
		wantInvalidMute bool
	}{
		{
			name:       "top-level action takes precedence over payload action",
			raw:        `{"type":"media_command","action":"play","payload":{"action":"pause"}}`,
			env:        wsEnvelope{Payload: json.RawMessage(`{"action":"pause"}`)},
			wantAction: "play",
		},
		{
			name:       "empty top-level action falls back to payload action",
			raw:        `{"type":"media_command","action":"","payload":{"action":"next"}}`,
			env:        wsEnvelope{Payload: json.RawMessage(`{"action":"next"}`)},
			wantAction: "next",
		},
		{
			name:       "top-level volume wins over top-level level and payload fields",
			raw:        `{"type":"volume_set","volume":40,"level":50,"payload":{"volume":60,"level":70}}`,
			env:        wsEnvelope{Payload: json.RawMessage(`{"volume":60,"level":70}`)},
			wantVolume: floatPtr(40),
		},
		{
			name:       "top-level level wins over nested payload volume",
			raw:        `{"type":"volume_set","level":35,"payload":{"volume":80,"level":90}}`,
			env:        wsEnvelope{Payload: json.RawMessage(`{"volume":80,"level":90}`)},
			wantVolume: floatPtr(35),
		},
		{
			name:       "nested payload volume wins over nested payload level",
			raw:        `{"type":"volume_set","payload":{"volume":65,"level":75}}`,
			env:        wsEnvelope{Payload: json.RawMessage(`{"volume":65,"level":75}`)},
			wantVolume: floatPtr(65),
		},
		{
			name:       "falls back to nested payload level when other volume fields absent",
			raw:        `{"type":"volume_set","payload":{"level":25}}`,
			env:        wsEnvelope{Payload: json.RawMessage(`{"level":25}`)},
			wantVolume: floatPtr(25),
		},
		{
			name:       "zero top-level volume is preserved and does not fall back",
			raw:        `{"type":"volume_set","volume":0,"level":50,"payload":{"volume":80}}`,
			env:        wsEnvelope{Payload: json.RawMessage(`{"volume":80}`)},
			wantVolume: floatPtr(0),
		},
		{
			name:      "top-level boolean muted takes precedence over payload muted",
			raw:       `{"type":"volume_mute","muted":false,"payload":{"muted":true}}`,
			env:       wsEnvelope{Payload: json.RawMessage(`{"muted":true}`)},
			wantMuted: boolPtr(false),
		},
		{
			name:      "top-level null muted falls back to payload muted",
			raw:       `{"type":"volume_mute","muted":null,"payload":{"muted":true}}`,
			env:       wsEnvelope{Payload: json.RawMessage(`{"muted":true}`)},
			wantMuted: boolPtr(true),
		},
		{
			name: "omitted or null muted in both top-level and payload toggles mute",
			raw:  `{"type":"volume_mute","muted":null,"payload":{"muted":null}}`,
			env:  wsEnvelope{Payload: json.RawMessage(`{"muted":null}`)},
		},
		{
			name:            "non-boolean top-level muted sets InvalidMute without falling back to payload",
			raw:             `{"type":"volume_mute","muted":"yes","payload":{"muted":true}}`,
			env:             wsEnvelope{Payload: json.RawMessage(`{"muted":true}`)},
			wantInvalidMute: true,
		},
		{
			name:            "non-boolean payload muted sets InvalidMute when top-level is null",
			raw:             `{"type":"volume_mute","muted":null,"payload":{"muted":1}}`,
			env:             wsEnvelope{Payload: json.RawMessage(`{"muted":1}`)},
			wantInvalidMute: true,
		},
		{
			name:       "malformed outer JSON falls back to env.Payload",
			raw:        `{not-valid-json`,
			env:        wsEnvelope{Payload: json.RawMessage(`{"action":"previous","level":42,"muted":true}`)},
			wantAction: "previous",
			wantVolume: floatPtr(42),
			wantMuted:  boolPtr(true),
		},
		{
			name:       "malformed payload JSON preserves outer fields",
			raw:        `{"action":"pause","volume":12,"muted":false}`,
			env:        wsEnvelope{Payload: json.RawMessage(`{broken`)},
			wantAction: "pause",
			wantVolume: floatPtr(12),
			wantMuted:  boolPtr(false),
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := decodeMediaEnvelope([]byte(tc.raw), tc.env)
			if got.Action != tc.wantAction {
				t.Fatalf("Action = %q, want %q", got.Action, tc.wantAction)
			}
			if (got.Volume == nil) != (tc.wantVolume == nil) || (got.Volume != nil && *got.Volume != *tc.wantVolume) {
				t.Fatalf("Volume = %v, want %v", got.Volume, tc.wantVolume)
			}
			if (got.Muted == nil) != (tc.wantMuted == nil) || (got.Muted != nil && *got.Muted != *tc.wantMuted) {
				t.Fatalf("Muted = %v, want %v", got.Muted, tc.wantMuted)
			}
			if got.InvalidMute != tc.wantInvalidMute {
				t.Fatalf("InvalidMute = %v, want %v", got.InvalidMute, tc.wantInvalidMute)
			}
		})
	}
}

func TestHubVolumeMuteInvalidArgumentError(t *testing.T) {
	st := state.New()
	rs := st.RoomSettings()
	rs.AllowRemoteMediaControl = true
	st.SetRoomSettings(rs)

	h := New(st, nil)
	c := newTestMediaClient("dev_phone_mute", false)
	h.mu.Lock()
	h.clients[c] = struct{}{}
	h.mu.Unlock()

	h.handleMessage(c, []byte(`{"type":"volume_mute","muted":"yes"}`))
	errMsg := readOutboundJSON(t, c)
	if errMsg["type"] != "media_error" || errMsg["code"] != "INVALID_ARGUMENT" || errMsg["reason"] != "invalid_mute" {
		t.Fatalf("expected INVALID_ARGUMENT/invalid_mute error, got %+v", errMsg)
	}
}
