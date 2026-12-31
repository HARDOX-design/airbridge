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
