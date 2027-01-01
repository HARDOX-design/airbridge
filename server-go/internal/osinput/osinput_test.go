package osinput

import (
	"math"
	"strings"
	"testing"
)

type recordingBackend struct {
	deltas []DeltaEvent
	mice   []MouseEvent
	keys   []KeyEvent
	closed bool
}

func (r *recordingBackend) SendDelta(ev DeltaEvent) error {
	r.deltas = append(r.deltas, ev)
	return nil
}

func (r *recordingBackend) SendMouse(ev MouseEvent) error {
	r.mice = append(r.mice, ev)
	return nil
}

func (r *recordingBackend) SendKey(ev KeyEvent) error {
	r.keys = append(r.keys, ev)
	return nil
}

func (r *recordingBackend) Close() error {
	r.closed = true
	return nil
}

func TestClampPointerAndScrollDeltas(t *testing.T) {
	dx, dy, ok := ClampPointerDelta(500, -999)
	if !ok || dx != MaxPointerDelta || dy != -MaxPointerDelta {
		t.Fatalf("unexpected clamped pointer delta: (%d, %d, %v)", dx, dy, ok)
	}
	if _, _, ok := ClampPointerDelta(math.NaN(), 1); ok {
		t.Fatal("expected NaN delta to fail")
	}
	if _, _, ok := ClampPointerDelta(math.Inf(1), 0); ok {
		t.Fatal("expected +Inf delta to fail")
	}

	sx, sy, ok := ClampScrollDelta(100, -100)
	if !ok || sx != MaxScrollDelta || sy != -MaxScrollDelta {
		t.Fatalf("unexpected clamped scroll delta: (%d, %d, %v)", sx, sy, ok)
	}
}

func TestSanitizeKeyboardTextUTF8Boundary(t *testing.T) {
	emoji := "🚀" // 4 bytes
	raw := strings.Repeat(emoji, 100)
	got := SanitizeKeyboardText(raw)
	if len(got) > MaxKeyboardTextBytes {
		t.Fatalf("expected <= %d bytes, got %d", MaxKeyboardTextBytes, len(got))
	}
	if got != strings.Repeat(emoji, 64) {
		t.Fatalf("expected 64 intact emojis, got len=%d", len(got))
	}

	cleaned := SanitizeKeyboardText("abc\x00\x07def\t\n")
	if cleaned != "abcdef\t\n" {
		t.Fatalf("unexpected control char stripping: %q", cleaned)
	}
}

func TestControllerDispatchAndPermissions(t *testing.T) {
	rec := &recordingBackend{}
	ctrl := New(Config{
		CapabilitiesOverride: &Capabilities{
			Pointer:   true,
			Keyboard:  true,
			Presenter: true,
			Platform:  "linux",
			Backend:   "xdotool",
		},
		Backend: rec,
	})

	if err := ctrl.MovePointerDelta(999, -999, 0, 50); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(rec.deltas) != 1 || rec.deltas[0].DX != MaxPointerDelta || rec.deltas[0].DY != -MaxPointerDelta || rec.deltas[0].ScrollY != MaxScrollDelta {
		t.Fatalf("unexpected delta event: %+v", rec.deltas)
	}

	if err := ctrl.MouseAction("right_click", "", 0, 0); err != nil {
		t.Fatalf("unexpected mouse error: %v", err)
	}
	if len(rec.mice) != 1 || rec.mice[0].Button != "right" {
		t.Fatalf("unexpected mouse event: %+v", rec.mice)
	}

	if err := ctrl.KeyboardInput("Hello 🚀", "", nil); err != nil {
		t.Fatalf("unexpected keyboard error: %v", err)
	}
	if err := ctrl.PresenterCommand("next"); err != nil {
		t.Fatalf("unexpected presenter error: %v", err)
	}
	if len(rec.keys) != 2 || rec.keys[0].Text != "Hello 🚀" || rec.keys[1].Key != "right" {
		t.Fatalf("unexpected key events: %+v", rec.keys)
	}

	ctrl.Shutdown()
	if !rec.closed {
		t.Fatal("expected backend Close() to be called on Shutdown()")
	}

	// Missing OS permissions return PERMISSION_REQUIRED
	permCtrl := New(Config{
		CapabilitiesOverride: &Capabilities{
			PermissionRequired: true,
			Platform:           "darwin",
			Backend:            "quartz",
		},
	})
	if err := permCtrl.MovePointerDelta(1, 1, 0, 0); err == nil || err.Code != "PERMISSION_REQUIRED" {
		t.Fatalf("expected PERMISSION_REQUIRED, got %+v", err)
	}
}

func TestKeyboardInputModifiedChordsAndValidation(t *testing.T) {
	rec := &recordingBackend{}
	ctrl := New(Config{
		CapabilitiesOverride: &Capabilities{
			Pointer:   true,
			Keyboard:  true,
			Presenter: true,
			Platform:  "darwin",
			Backend:   "quartz",
		},
		Backend: rec,
	})

	// Single-character shortcuts resolve to native key chords
	if err := ctrl.KeyboardInput("c", "", []string{"meta"}); err != nil {
		t.Fatalf("unexpected Cmd+C error: %v", err)
	}
	if err := ctrl.KeyboardInput("Z", "", []string{"ctrl"}); err != nil {
		t.Fatalf("unexpected Ctrl+Z error: %v", err)
	}
	if err := ctrl.KeyboardInput("t", "", []string{"ctrl", "shift"}); err != nil {
		t.Fatalf("unexpected Ctrl+Shift+T error: %v", err)
	}
	if err := ctrl.KeyboardInput("+", "", []string{"ctrl"}); err != nil {
		t.Fatalf("unexpected Ctrl++ error: %v", err)
	}
	if err := ctrl.KeyboardInput(" ", "", []string{"meta"}); err != nil {
		t.Fatalf("unexpected Cmd+Space error: %v", err)
	}
	if err := ctrl.KeyboardInput("a", "", []string{"shift"}); err != nil {
		t.Fatalf("unexpected Shift+a error: %v", err)
	}

	// Shift-only multi-character text types normally
	if err := ctrl.KeyboardInput("Hello", "", []string{"shift"}); err != nil {
		t.Fatalf("unexpected Shift-only text error: %v", err)
	}

	if len(rec.keys) != 7 {
		t.Fatalf("expected 7 dispatched key events, got %d: %+v", len(rec.keys), rec.keys)
	}
	if rec.keys[0].Key != "c" || rec.keys[0].Text != "" || strings.Join(rec.keys[0].Modifiers, ",") != "meta" {
		t.Fatalf("unexpected Cmd+C event: %+v", rec.keys[0])
	}
	if rec.keys[1].Key != "z" || rec.keys[1].Text != "" || strings.Join(rec.keys[1].Modifiers, ",") != "ctrl" {
		t.Fatalf("unexpected Ctrl+Z event: %+v", rec.keys[1])
	}
	if rec.keys[2].Key != "t" || rec.keys[2].Text != "" || strings.Join(rec.keys[2].Modifiers, ",") != "ctrl,shift" {
		t.Fatalf("unexpected Ctrl+Shift+T event: %+v", rec.keys[2])
	}
	if rec.keys[3].Key != "=" || rec.keys[3].Text != "" || strings.Join(rec.keys[3].Modifiers, ",") != "ctrl,shift" {
		t.Fatalf("unexpected Ctrl++ event: %+v", rec.keys[3])
	}
	if rec.keys[4].Key != "space" || rec.keys[4].Text != "" || strings.Join(rec.keys[4].Modifiers, ",") != "meta" {
		t.Fatalf("unexpected Cmd+Space event: %+v", rec.keys[4])
	}
	if rec.keys[5].Key != "a" || rec.keys[5].Text != "" || strings.Join(rec.keys[5].Modifiers, ",") != "shift" {
		t.Fatalf("unexpected Shift+a event: %+v", rec.keys[5])
	}
	if rec.keys[6].Text != "Hello" || rec.keys[6].Key != "" || strings.Join(rec.keys[6].Modifiers, ",") != "shift" {
		t.Fatalf("unexpected Shift-only text event: %+v", rec.keys[6])
	}

	// Multi-character or non-ASCII text with ctrl/alt/meta is rejected with INVALID_ARGUMENT
	beforeRejected := len(rec.keys)
	for _, tc := range []struct {
		text string
		mods []string
	}{
		{text: "hello", mods: []string{"ctrl"}},
		{text: "hello", mods: []string{"meta"}},
		{text: "hello", mods: []string{"alt", "shift"}},
		{text: "é", mods: []string{"ctrl"}},
		{text: "🚀", mods: []string{"meta"}},
		{text: "\n", mods: []string{"ctrl"}},
	} {
		err := ctrl.KeyboardInput(tc.text, "", tc.mods)
		if err == nil || err.Code != "INVALID_ARGUMENT" {
			t.Fatalf("expected INVALID_ARGUMENT for text=%q mods=%v, got %+v", tc.text, tc.mods, err)
		}
	}
	if len(rec.keys) != beforeRejected {
		t.Fatalf("expected no backend dispatch on rejected modified text, got %d new events", len(rec.keys)-beforeRejected)
	}
}
