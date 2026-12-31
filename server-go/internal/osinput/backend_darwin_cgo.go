//go:build darwin && cgo

package osinput

/*
#cgo LDFLAGS: -framework CoreGraphics -framework ApplicationServices
#include <CoreGraphics/CoreGraphics.h>
#include <ApplicationServices/ApplicationServices.h>

static int ab_is_trusted(void) {
  return AXIsProcessTrusted() ? 1 : 0;
}

static void ab_move_delta(int dx, int dy) {
  CGEventRef cur = CGEventCreate(NULL);
  CGPoint pt = CGEventGetLocation(cur);
  CFRelease(cur);
  CGPoint next = CGPointMake(pt.x + dx, pt.y + dy);
  CGEventRef ev = CGEventCreateMouseEvent(NULL, kCGEventMouseMoved, next, kCGMouseButtonLeft);
  CGEventPost(kCGHIDEventTap, ev);
  CFRelease(ev);
}

static void ab_scroll(int sx, int sy) {
  CGEventRef ev = CGEventCreateScrollWheelEvent(NULL, kCGScrollEventUnitLine, 2, -sy, -sx);
  CGEventPost(kCGHIDEventTap, ev);
  CFRelease(ev);
}

static void ab_mouse_button(int button, int down) {
  CGEventRef cur = CGEventCreate(NULL);
  CGPoint pt = CGEventGetLocation(cur);
  CFRelease(cur);
  CGMouseButton btn = kCGMouseButtonLeft;
  CGEventType et = down ? kCGEventLeftMouseDown : kCGEventLeftMouseUp;
  if (button == 1) {
    btn = kCGMouseButtonRight;
    et = down ? kCGEventRightMouseDown : kCGEventRightMouseUp;
  } else if (button == 2) {
    btn = kCGMouseButtonCenter;
    et = down ? kCGEventOtherMouseDown : kCGEventOtherMouseUp;
  }
  CGEventRef ev = CGEventCreateMouseEvent(NULL, et, pt, btn);
  CGEventPost(kCGHIDEventTap, ev);
  CFRelease(ev);
}

static void ab_key_code(int keyCode, uint64_t flags) {
  CGEventRef down = CGEventCreateKeyboardEvent(NULL, (CGKeyCode)keyCode, true);
  if (flags != 0) CGEventSetFlags(down, (CGEventFlags)flags);
  CGEventPost(kCGHIDEventTap, down);
  CFRelease(down);
  CGEventRef up = CGEventCreateKeyboardEvent(NULL, (CGKeyCode)keyCode, false);
  if (flags != 0) CGEventSetFlags(up, (CGEventFlags)flags);
  CGEventPost(kCGHIDEventTap, up);
  CFRelease(up);
}

static void ab_unicode_char(uint16_t ch) {
  UniChar c = (UniChar)ch;
  CGEventRef down = CGEventCreateKeyboardEvent(NULL, 0, true);
  CGEventKeyboardSetUnicodeString(down, 1, &c);
  CGEventPost(kCGHIDEventTap, down);
  CFRelease(down);
  CGEventRef up = CGEventCreateKeyboardEvent(NULL, 0, false);
  CGEventKeyboardSetUnicodeString(up, 1, &c);
  CGEventPost(kCGHIDEventTap, up);
  CFRelease(up);
}
*/
import "C"
import "unicode/utf16"

var darwinKeyCodes = map[string]int{
	"enter":     36,
	"backspace": 51,
	"tab":       48,
	"escape":    53,
	"space":     49,
	"delete":    117,
	"left":      123,
	"right":     124,
	"down":      125,
	"up":        126,
	"home":      115,
	"end":       119,
	"pageup":    116,
	"pagedown":  121,
	"f5":        96,
	"b":         11,
}

type darwinCgoBackend struct{}

func probeAndCreateNativeBackend() (Capabilities, Backend) {
	if C.ab_is_trusted() == 0 {
		return Capabilities{
			PermissionRequired: true,
			Platform:           "darwin",
			Backend:            "quartz",
		}, nil
	}
	return Capabilities{
		Pointer:   true,
		Keyboard:  true,
		Presenter: true,
		Platform:  "darwin",
		Backend:   "quartz",
	}, &darwinCgoBackend{}
}

func (b *darwinCgoBackend) SendDelta(ev DeltaEvent) error {
	if ev.DX != 0 || ev.DY != 0 {
		C.ab_move_delta(C.int(ev.DX), C.int(ev.DY))
	}
	if ev.ScrollX != 0 || ev.ScrollY != 0 {
		C.ab_scroll(C.int(ev.ScrollX), C.int(ev.ScrollY))
	}
	return nil
}

func (b *darwinCgoBackend) SendMouse(ev MouseEvent) error {
	if ev.Action == "scroll" {
		C.ab_scroll(C.int(ev.ScrollX), C.int(ev.ScrollY))
		return nil
	}
	btn := 0
	if ev.Button == "right" {
		btn = 1
	} else if ev.Button == "middle" {
		btn = 2
	}
	switch ev.Action {
	case "down":
		C.ab_mouse_button(C.int(btn), 1)
	case "up":
		C.ab_mouse_button(C.int(btn), 0)
	case "double_click":
		C.ab_mouse_button(C.int(btn), 1)
		C.ab_mouse_button(C.int(btn), 0)
		C.ab_mouse_button(C.int(btn), 1)
		C.ab_mouse_button(C.int(btn), 0)
	default:
		C.ab_mouse_button(C.int(btn), 1)
		C.ab_mouse_button(C.int(btn), 0)
	}
	return nil
}

func (b *darwinCgoBackend) SendKey(ev KeyEvent) error {
	var flags uint64
	for _, m := range ev.Modifiers {
		switch m {
		case "shift":
			flags |= uint64(C.kCGEventFlagMaskShift)
		case "ctrl":
			flags |= uint64(C.kCGEventFlagMaskControl)
		case "alt":
			flags |= uint64(C.kCGEventFlagMaskAlternate)
		case "meta":
			flags |= uint64(C.kCGEventFlagMaskCommand)
		}
	}
	if ev.Key != "" {
		if kc, ok := darwinKeyCodes[ev.Key]; ok {
			C.ab_key_code(C.int(kc), C.uint64_t(flags))
		}
		return nil
	}
	if ev.Text != "" {
		for _, u := range utf16.Encode([]rune(ev.Text)) {
			C.ab_unicode_char(C.uint16_t(u))
		}
	}
	return nil
}

func (b *darwinCgoBackend) Close() error {
	return nil
}
