//go:build darwin && !cgo

package osinput

import (
	"encoding/json"
	"io"
	"os/exec"
	"strings"
	"sync"
)

const macQuartzWorkerScript = `
ObjC.import('CoreGraphics');
ObjC.import('ApplicationServices');
ObjC.import('Foundation');
var KEY_CODES = {
  enter: 36, backspace: 51, tab: 48, escape: 53, space: 49, delete: 117,
  left: 123, right: 124, down: 125, up: 126,
  home: 115, end: 119, pageup: 116, pagedown: 121, f5: 96,
  a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9, b: 11,
  q: 12, w: 13, e: 14, r: 15, y: 16, t: 17,
  '1': 18, '2': 19, '3': 20, '4': 21, '6': 22, '5': 23, '=': 24,
  '9': 25, '7': 26, '-': 27, '8': 28, '0': 29, ']': 30,
  o: 31, u: 32, '[': 33, i: 34, p: 35, l: 37, j: 38, "'": 39, k: 40,
  ';': 41, '\\': 42, ',': 43, '/': 44, n: 45, m: 46, '.': 47, '\x60': 50
};
function currentLoc() {
  var ev = $.CGEventCreate(null);
  var pt = $.CGEventGetLocation(ev);
  $.CFRelease(ev);
  return pt;
}
function postMouse(type, pt, btn) {
  var ev = $.CGEventCreateMouseEvent(null, type, pt, btn);
  $.CGEventPost($.kCGHIDEventTap, ev);
  $.CFRelease(ev);
}
function handle(cmd) {
  if (cmd.op === 'delta') {
    if (cmd.dx || cmd.dy) {
      var pt = currentLoc();
      postMouse($.kCGEventMouseMoved, $.CGPointMake(pt.x + (cmd.dx || 0), pt.y + (cmd.dy || 0)), $.kCGMouseButtonLeft);
    }
    if (cmd.scrollX || cmd.scrollY) {
      var sev = $.CGEventCreateScrollWheelEvent(null, $.kCGScrollEventUnitLine, 2, -(cmd.scrollY || 0), -(cmd.scrollX || 0));
      $.CGEventPost($.kCGHIDEventTap, sev);
      $.CFRelease(sev);
    }
  } else if (cmd.op === 'mouse') {
    var pt = currentLoc();
    var btn = cmd.button === 'right' ? $.kCGMouseButtonRight : cmd.button === 'middle' ? $.kCGMouseButtonCenter : $.kCGMouseButtonLeft;
    var downT = cmd.button === 'right' ? $.kCGEventRightMouseDown : cmd.button === 'middle' ? $.kCGEventOtherMouseDown : $.kCGEventLeftMouseDown;
    var upT = cmd.button === 'right' ? $.kCGEventRightMouseUp : cmd.button === 'middle' ? $.kCGEventOtherMouseUp : $.kCGEventLeftMouseUp;
    if (cmd.action === 'down') postMouse(downT, pt, btn);
    else if (cmd.action === 'up') postMouse(upT, pt, btn);
    else if (cmd.action === 'double_click') { postMouse(downT, pt, btn); postMouse(upT, pt, btn); postMouse(downT, pt, btn); postMouse(upT, pt, btn); }
    else if (cmd.action === 'scroll') {
      var sev = $.CGEventCreateScrollWheelEvent(null, $.kCGScrollEventUnitLine, 2, -(cmd.scrollY || 0), -(cmd.scrollX || 0));
      $.CGEventPost($.kCGHIDEventTap, sev);
      $.CFRelease(sev);
    } else { postMouse(downT, pt, btn); postMouse(upT, pt, btn); }
  } else if (cmd.op === 'key') {
    var flags = 0;
    var mods = cmd.modifiers || [];
    for (var i = 0; i < mods.length; i++) {
      if (mods[i] === 'shift') flags |= $.kCGEventFlagMaskShift;
      if (mods[i] === 'ctrl') flags |= $.kCGEventFlagMaskControl;
      if (mods[i] === 'alt') flags |= $.kCGEventFlagMaskAlternate;
      if (mods[i] === 'meta') flags |= $.kCGEventFlagMaskCommand;
    }
    if (cmd.key && KEY_CODES[cmd.key] !== undefined) {
      var kc = KEY_CODES[cmd.key];
      var kd = $.CGEventCreateKeyboardEvent(null, kc, true);
      if (flags) $.CGEventSetFlags(kd, flags);
      $.CGEventPost($.kCGHIDEventTap, kd); $.CFRelease(kd);
      var ku = $.CGEventCreateKeyboardEvent(null, kc, false);
      if (flags) $.CGEventSetFlags(ku, flags);
      $.CGEventPost($.kCGHIDEventTap, ku); $.CFRelease(ku);
    } else if (cmd.text) {
      var shortcutMask = $.kCGEventFlagMaskControl | $.kCGEventFlagMaskAlternate | $.kCGEventFlagMaskCommand;
      if (flags & shortcutMask) return;
      var s = String(cmd.text);
      for (var j = 0; j < s.length; j++) {
        var ch = s.charCodeAt(j);
        var ud = $.CGEventCreateKeyboardEvent(null, 0, true);
        $.CGEventKeyboardSetUnicodeString(ud, 1, Ref().assign(ch));
        $.CGEventPost($.kCGHIDEventTap, ud); $.CFRelease(ud);
        var uu = $.CGEventCreateKeyboardEvent(null, 0, false);
        $.CGEventKeyboardSetUnicodeString(uu, 1, Ref().assign(ch));
        $.CGEventPost($.kCGHIDEventTap, uu); $.CFRelease(uu);
      }
    }
  }
}
var stdin = $.NSFileHandle.fileHandleWithStandardInput;
var buf = '';
while (true) {
  var data = stdin.availableData;
  if (!data || data.length === 0) break;
  var chunk = ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding));
  if (!chunk) continue;
  buf += chunk;
  var idx;
  while ((idx = buf.indexOf('\n')) !== -1) {
    var line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    try { handle(JSON.parse(line)); } catch (e) {}
  }
}
`

type darwinPipeBackend struct {
	mu    sync.Mutex
	cmd   *exec.Cmd
	stdin io.WriteCloser
}

func (b *darwinPipeBackend) ensureStartedLocked() error {
	if b.cmd != nil && b.stdin != nil && b.cmd.ProcessState == nil {
		return nil
	}
	cmd := exec.Command("osascript", "-l", "JavaScript", "-e", macQuartzWorkerScript)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	if err := cmd.Start(); err != nil {
		_ = stdin.Close()
		return err
	}
	b.cmd = cmd
	b.stdin = stdin
	go func(c *exec.Cmd) {
		_ = c.Wait()
	}(cmd)
	return nil
}

func (b *darwinPipeBackend) sendJSON(v any) error {
	raw, err := json.Marshal(v)
	if err != nil {
		return err
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if err := b.ensureStartedLocked(); err != nil {
		return err
	}
	if _, err := b.stdin.Write(append(raw, '\n')); err != nil {
		b.closeLocked()
		return err
	}
	return nil
}

func (b *darwinPipeBackend) closeLocked() {
	if b.stdin != nil {
		_ = b.stdin.Close()
		b.stdin = nil
	}
	if b.cmd != nil && b.cmd.Process != nil {
		_ = b.cmd.Process.Kill()
	}
	b.cmd = nil
}

func (b *darwinPipeBackend) SendDelta(ev DeltaEvent) error {
	return b.sendJSON(map[string]any{
		"op":      "delta",
		"dx":      ev.DX,
		"dy":      ev.DY,
		"scrollX": ev.ScrollX,
		"scrollY": ev.ScrollY,
	})
}

func (b *darwinPipeBackend) SendMouse(ev MouseEvent) error {
	return b.sendJSON(map[string]any{
		"op":      "mouse",
		"action":  ev.Action,
		"button":  ev.Button,
		"scrollX": ev.ScrollX,
		"scrollY": ev.ScrollY,
	})
}

func (b *darwinPipeBackend) SendKey(ev KeyEvent) error {
	if ev.Key == "" && ev.Text != "" && len(ev.Modifiers) > 0 {
		chordKey, chordMods, isChord, cmdErr := ResolveModifiedTextChord(ev.Text, ev.Modifiers)
		if cmdErr != nil {
			return cmdErr
		}
		if isChord {
			ev.Key = chordKey
			ev.Modifiers = chordMods
			ev.Text = ""
		}
	}
	return b.sendJSON(map[string]any{
		"op":        "key",
		"text":      ev.Text,
		"key":       ev.Key,
		"modifiers": ev.Modifiers,
	})
}

func (b *darwinPipeBackend) Close() error {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.closeLocked()
	return nil
}

func probeAndCreateNativeBackend() (Capabilities, Backend) {
	if _, err := exec.LookPath("osascript"); err != nil {
		return Capabilities{Platform: "darwin", Backend: "none"}, nil
	}
	out, err := exec.Command(
		"osascript", "-l", "JavaScript", "-e",
		`ObjC.import("ApplicationServices"); String($.AXIsProcessTrusted());`,
	).Output()
	if err != nil || strings.TrimSpace(string(out)) != "true" {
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
	}, &darwinPipeBackend{}
}
