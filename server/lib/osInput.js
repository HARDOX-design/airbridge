'use strict';

const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const MAX_POINTER_DELTA = 120;
const MAX_SCROLL_DELTA = 40;
const MAX_KEYBOARD_TEXT_BYTES = 256;

const VALID_MOUSE_ACTIONS = new Set([
  'click',
  'double_click',
  'right_click',
  'middle_click',
  'down',
  'up',
  'scroll',
]);

const VALID_MOUSE_BUTTONS = new Set(['left', 'right', 'middle']);

const VALID_SPECIAL_KEYS = new Set([
  'enter',
  'backspace',
  'tab',
  'escape',
  'space',
  'delete',
  'up',
  'down',
  'left',
  'right',
  'home',
  'end',
  'pageup',
  'pagedown',
  'f5',
  'b',
]);

const VALID_MODIFIERS = new Set(['ctrl', 'alt', 'shift', 'meta']);

const VALID_PRESENTER_ACTIONS = new Set([
  'next',
  'previous',
  'start',
  'stop',
  'blank',
]);

const PRESENTER_KEY_MAP = {
  next: { key: 'right', modifiers: [] },
  previous: { key: 'left', modifiers: [] },
  start: { key: 'f5', modifiers: [] },
  stop: { key: 'escape', modifiers: [] },
  blank: { key: 'b', modifiers: [] },
};

function clampFiniteInt(value, maxAbs) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return null;
  }
  const rounded = Math.round(value);
  if (rounded > maxAbs) return maxAbs;
  if (rounded < -maxAbs) return -maxAbs;
  return rounded;
}

function clampPointerDelta(dx, dy) {
  const clampedDx = clampFiniteInt(dx, MAX_POINTER_DELTA);
  const clampedDy = clampFiniteInt(dy, MAX_POINTER_DELTA);
  if (clampedDx === null || clampedDy === null) {
    return null;
  }
  return { dx: clampedDx, dy: clampedDy };
}

function clampScrollDelta(scrollX, scrollY) {
  const clampedX =
    scrollX === undefined || scrollX === null
      ? 0
      : clampFiniteInt(scrollX, MAX_SCROLL_DELTA);
  const clampedY =
    scrollY === undefined || scrollY === null
      ? 0
      : clampFiniteInt(scrollY, MAX_SCROLL_DELTA);
  if (clampedX === null || clampedY === null) {
    return null;
  }
  return { scrollX: clampedX, scrollY: clampedY };
}

function normalizeMouseAction(rawAction, rawButton) {
  if (typeof rawAction !== 'string') return null;
  const action = rawAction.trim().toLowerCase();
  if (!VALID_MOUSE_ACTIONS.has(action)) return null;

  let button = 'left';
  if (action === 'right_click') {
    button = 'right';
  } else if (action === 'middle_click') {
    button = 'middle';
  } else if (typeof rawButton === 'string' && rawButton.trim()) {
    const cleaned = rawButton.trim().toLowerCase();
    if (!VALID_MOUSE_BUTTONS.has(cleaned)) return null;
    button = cleaned;
  }
  return { action, button };
}

function normalizeSpecialKey(rawKey) {
  if (typeof rawKey !== 'string') return null;
  const cleaned = rawKey.trim().toLowerCase();
  return VALID_SPECIAL_KEYS.has(cleaned) ? cleaned : null;
}

function normalizeModifiers(rawModifiers) {
  if (rawModifiers === undefined || rawModifiers === null) {
    return [];
  }
  if (!Array.isArray(rawModifiers)) {
    return null;
  }
  const seen = new Set();
  const out = [];
  for (const item of rawModifiers) {
    if (typeof item !== 'string') return null;
    const cleaned = item.trim().toLowerCase();
    if (!VALID_MODIFIERS.has(cleaned)) return null;
    if (!seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  }
  return out;
}

function sanitizeKeyboardText(rawText) {
  if (typeof rawText !== 'string') return null;
  // Reject NUL bytes and strip disallowed ASCII control characters (except tab/newline)
  let cleaned = '';
  for (let i = 0; i < rawText.length; i++) {
    const code = rawText.charCodeAt(i);
    if (code === 0) continue;
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) {
      continue;
    }
    cleaned += rawText[i];
  }
  if (!cleaned) return '';
  if (Buffer.byteLength(cleaned, 'utf8') <= MAX_KEYBOARD_TEXT_BYTES) {
    return cleaned;
  }
  // Truncate cleanly on UTF-8 code-point boundaries without exceeding MAX_KEYBOARD_TEXT_BYTES.
  let out = '';
  let byteCount = 0;
  for (const ch of cleaned) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (byteCount + chBytes > MAX_KEYBOARD_TEXT_BYTES) break;
    out += ch;
    byteCount += chBytes;
  }
  return out;
}

const SHIFTED_SHORTCUT_BASE_KEYS = {
  '!': '1',
  '@': '2',
  '#': '3',
  $: '4',
  '%': '5',
  '^': '6',
  '&': '7',
  '*': '8',
  '(': '9',
  ')': '0',
  _: '-',
  '+': '=',
  '{': '[',
  '}': ']',
  '|': '\\',
  ':': ';',
  '"': "'",
  '~': '`',
  '<': ',',
  '>': '.',
  '?': '/',
};

const UNSHIFTED_PUNCTUATION_KEYS = new Set([
  '-',
  '=',
  '[',
  ']',
  '\\',
  ';',
  "'",
  '`',
  ',',
  '.',
  '/',
]);

function hasShortcutModifier(mods) {
  if (!Array.isArray(mods)) return false;
  return mods.some((m) => m === 'ctrl' || m === 'alt' || m === 'meta');
}

function resolveShortcutTextKey(text) {
  if (typeof text !== 'string' || text.length !== 1) {
    return null;
  }
  const code = text.charCodeAt(0);
  if (code === 0x20) {
    return { key: 'space', impliedShift: false };
  }
  if (code >= 0x61 && code <= 0x7a) {
    return { key: text, impliedShift: false };
  }
  if (code >= 0x41 && code <= 0x5a) {
    return { key: text.toLowerCase(), impliedShift: false };
  }
  if (code >= 0x30 && code <= 0x39) {
    return { key: text, impliedShift: false };
  }
  if (UNSHIFTED_PUNCTUATION_KEYS.has(text)) {
    return { key: text, impliedShift: false };
  }
  if (Object.prototype.hasOwnProperty.call(SHIFTED_SHORTCUT_BASE_KEYS, text)) {
    return { key: SHIFTED_SHORTCUT_BASE_KEYS[text], impliedShift: true };
  }
  return null;
}

function resolveModifiedTextChord(text, mods) {
  if (!Array.isArray(mods) || mods.length === 0) {
    return { isChord: false, modifiers: [] };
  }
  const resolved = resolveShortcutTextKey(text);
  if (resolved) {
    const effectiveMods =
      resolved.impliedShift && !mods.includes('shift')
        ? [...mods, 'shift']
        : mods;
    return {
      isChord: true,
      key: resolved.key,
      modifiers: effectiveMods,
    };
  }
  if (hasShortcutModifier(mods)) {
    return {
      isChord: false,
      error: {
        ok: false,
        code: 'INVALID_ARGUMENT',
        reason: 'invalid_modified_text',
        message:
          'Modifiers ctrl, alt, and meta require a single printable ASCII character or special key',
      },
    };
  }
  return { isChord: false, modifiers: mods };
}

function normalizePresenterAction(rawAction) {
  if (typeof rawAction !== 'string') return null;
  const cleaned = rawAction.trim().toLowerCase();
  return VALID_PRESENTER_ACTIONS.has(cleaned) ? cleaned : null;
}

function defaultWhichSync(binary) {
  if (!binary || typeof binary !== 'string') return null;
  const pathEnv = process.env.PATH || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts =
    process.platform === 'win32'
      ? (process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';').filter(Boolean)
      : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, binary + ext);
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        // continue searching PATH
      }
    }
  }
  return null;
}

function defaultCheckUinputAccess() {
  const uinputPath = '/dev/uinput';
  try {
    fs.accessSync(uinputPath, fs.constants.W_OK);
    return { exists: true, writable: true, permissionDenied: false };
  } catch (err) {
    if (err && (err.code === 'EACCES' || err.code === 'EPERM')) {
      return { exists: true, writable: false, permissionDenied: true };
    }
    return { exists: false, writable: false, permissionDenied: false };
  }
}

function defaultCheckMacAccessibility(whichSync = defaultWhichSync) {
  if (!whichSync('osascript')) {
    return { available: false, trusted: false };
  }
  try {
    const out = execFileSync(
      'osascript',
      [
        '-l',
        'JavaScript',
        '-e',
        'ObjC.import("ApplicationServices"); String($.AXIsProcessTrusted());',
      ],
      { timeout: 1500, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    );
    return { available: true, trusted: String(out).trim() === 'true' };
  } catch {
    return { available: true, trusted: false };
  }
}

function probeOsInputCapabilities({
  platform = process.platform,
  env = process.env,
  whichSync = defaultWhichSync,
  checkUinputAccess = defaultCheckUinputAccess,
  checkMacAccessibility = defaultCheckMacAccessibility,
} = {}) {
  if (platform === 'darwin') {
    const mac = checkMacAccessibility(whichSync);
    if (!mac.available) {
      return {
        pointer: false,
        keyboard: false,
        presenter: false,
        permissionRequired: false,
        platform: 'darwin',
        backend: 'none',
      };
    }
    if (!mac.trusted) {
      return {
        pointer: false,
        keyboard: false,
        presenter: false,
        permissionRequired: true,
        platform: 'darwin',
        backend: 'quartz',
      };
    }
    return {
      pointer: true,
      keyboard: true,
      presenter: true,
      permissionRequired: false,
      platform: 'darwin',
      backend: 'quartz',
    };
  }

  if (platform === 'win32') {
    const hasPs = Boolean(
      whichSync('powershell.exe') || whichSync('powershell'),
    );
    return {
      pointer: hasPs,
      keyboard: hasPs,
      presenter: hasPs,
      permissionRequired: false,
      platform: 'win32',
      backend: hasPs ? 'sendinput' : 'none',
    };
  }

  if (platform === 'linux') {
    const hasDisplay = Boolean(env && env.DISPLAY);
    const hasWayland = Boolean(env && env.WAYLAND_DISPLAY);
    const hasXdotool = Boolean(whichSync('xdotool'));
    const hasYdotool = Boolean(whichSync('ydotool'));
    const uinput = checkUinputAccess();

    if (hasDisplay && hasXdotool && !hasWayland) {
      return {
        pointer: true,
        keyboard: true,
        presenter: true,
        permissionRequired: false,
        platform: 'linux',
        backend: 'xdotool',
      };
    }
    if (hasYdotool && uinput.writable) {
      return {
        pointer: true,
        keyboard: true,
        presenter: true,
        permissionRequired: false,
        platform: 'linux',
        backend: 'ydotool',
      };
    }
    if (hasDisplay && hasXdotool) {
      return {
        pointer: true,
        keyboard: true,
        presenter: true,
        permissionRequired: false,
        platform: 'linux',
        backend: 'xdotool',
      };
    }
    if (uinput.permissionDenied) {
      return {
        pointer: false,
        keyboard: false,
        presenter: false,
        permissionRequired: true,
        platform: 'linux',
        backend: 'uinput',
      };
    }
    return {
      pointer: false,
      keyboard: false,
      presenter: false,
      permissionRequired: false,
      platform: 'linux',
      backend: 'none',
    };
  }

  return {
    pointer: false,
    keyboard: false,
    presenter: false,
    permissionRequired: false,
    platform: String(platform || 'unknown'),
    backend: 'none',
  };
}

// Persistent macOS Quartz CGEvent worker script (JXA) reading NDJSON lines from stdin.
const MAC_QUARTZ_WORKER_SCRIPT = `
ObjC.import('CoreGraphics');
ObjC.import('ApplicationServices');
ObjC.import('Foundation');

var KEY_CODES = {
  enter: 36, backspace: 51, tab: 48, escape: 53, space: 49, delete: 117,
  left: 123, right: 124, down: 125, up: 126,
  home: 115, end: 119, pageup: 116, pagedown: 121,
  f5: 96,
  a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9, b: 11,
  q: 12, w: 13, e: 14, r: 15, y: 16, t: 17,
  '1': 18, '2': 19, '3': 20, '4': 21, '6': 22, '5': 23, '=': 24,
  '9': 25, '7': 26, '-': 27, '8': 28, '0': 29, ']': 30,
  o: 31, u: 32, '[': 33, i: 34, p: 35, l: 37, j: 38, "'": 39, k: 40,
  ';': 41, '\\\\': 42, ',': 43, '/': 44, n: 45, m: 46, '.': 47, '\\x60': 50
};

function currentMouseLoc() {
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

function handleCommand(cmd) {
  if (!cmd || typeof cmd !== 'object') return;
  if (cmd.op === 'delta') {
    if (cmd.dx || cmd.dy) {
      var pt = currentMouseLoc();
      var next = $.CGPointMake(pt.x + (cmd.dx || 0), pt.y + (cmd.dy || 0));
      postMouse($.kCGEventMouseMoved, next, $.kCGMouseButtonLeft);
    }
    if (cmd.scrollX || cmd.scrollY) {
      var sev = $.CGEventCreateScrollWheelEvent(null, $.kCGScrollEventUnitLine, 2, -(cmd.scrollY || 0), -(cmd.scrollX || 0));
      $.CGEventPost($.kCGHIDEventTap, sev);
      $.CFRelease(sev);
    }
    return;
  }
  if (cmd.op === 'mouse') {
    var pt = currentMouseLoc();
    var btn = cmd.button === 'right' ? $.kCGMouseButtonRight : cmd.button === 'middle' ? $.kCGMouseButtonCenter : $.kCGMouseButtonLeft;
    var downType = cmd.button === 'right' ? $.kCGEventRightMouseDown : cmd.button === 'middle' ? $.kCGEventOtherMouseDown : $.kCGEventLeftMouseDown;
    var upType = cmd.button === 'right' ? $.kCGEventRightMouseUp : cmd.button === 'middle' ? $.kCGEventOtherMouseUp : $.kCGEventLeftMouseUp;
    if (cmd.action === 'down') {
      postMouse(downType, pt, btn);
    } else if (cmd.action === 'up') {
      postMouse(upType, pt, btn);
    } else if (cmd.action === 'double_click') {
      postMouse(downType, pt, btn); postMouse(upType, pt, btn);
      postMouse(downType, pt, btn); postMouse(upType, pt, btn);
    } else if (cmd.action === 'scroll') {
      var sev = $.CGEventCreateScrollWheelEvent(null, $.kCGScrollEventUnitLine, 2, -(cmd.scrollY || 0), -(cmd.scrollX || 0));
      $.CGEventPost($.kCGHIDEventTap, sev);
      $.CFRelease(sev);
    } else {
      postMouse(downType, pt, btn);
      postMouse(upType, pt, btn);
    }
    return;
  }
  if (cmd.op === 'key') {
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
      $.CGEventPost($.kCGHIDEventTap, kd);
      $.CFRelease(kd);
      var ku = $.CGEventCreateKeyboardEvent(null, kc, false);
      if (flags) $.CGEventSetFlags(ku, flags);
      $.CGEventPost($.kCGHIDEventTap, ku);
      $.CFRelease(ku);
    } else if (cmd.text) {
      var shortcutMask = $.kCGEventFlagMaskControl | $.kCGEventFlagMaskAlternate | $.kCGEventFlagMaskCommand;
      if (flags & shortcutMask) return;
      var str = String(cmd.text);
      for (var j = 0; j < str.length; j++) {
        var ch = str.charCodeAt(j);
        var ud = $.CGEventCreateKeyboardEvent(null, 0, true);
        $.CGEventKeyboardSetUnicodeString(ud, 1, Ref().assign(ch));
        $.CGEventPost($.kCGHIDEventTap, ud);
        $.CFRelease(ud);
        var uu = $.CGEventCreateKeyboardEvent(null, 0, false);
        $.CGEventKeyboardSetUnicodeString(uu, 1, Ref().assign(ch));
        $.CGEventPost($.kCGHIDEventTap, uu);
        $.CFRelease(uu);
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
  while ((idx = buf.indexOf('\\n')) !== -1) {
    var line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    try { handleCommand(JSON.parse(line)); } catch (e) {}
  }
}
`.trim();

// Persistent Windows Win32 SendInput worker script (PowerShell + C# P/Invoke) reading NDJSON from stdin.
const WIN_SENDINPUT_WORKER_SCRIPT = `
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public class AbInput {
  [StructLayout(LayoutKind.Sequential)]
  public struct INPUT {
    public uint type;
    public InputUnion u;
  }
  [StructLayout(LayoutKind.Explicit)]
  public struct InputUnion {
    [FieldOffset(0)] public MOUSEINPUT mi;
    [FieldOffset(0)] public KEYBDINPUT ki;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct MOUSEINPUT {
    public int dx;
    public int dy;
    public uint mouseData;
    public uint dwFlags;
    public uint time;
    public IntPtr dwExtraInfo;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct KEYBDINPUT {
    public ushort wVk;
    public ushort wScan;
    public uint dwFlags;
    public uint time;
    public IntPtr dwExtraInfo;
  }
  [DllImport("user32.dll", SetLastError = true)]
  static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

  const uint INPUT_MOUSE = 0;
  const uint INPUT_KEYBOARD = 1;
  const uint MOUSEEVENTF_MOVE = 0x0001;
  const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
  const uint MOUSEEVENTF_LEFTUP = 0x0004;
  const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
  const uint MOUSEEVENTF_RIGHTUP = 0x0010;
  const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
  const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
  const uint MOUSEEVENTF_WHEEL = 0x0800;
  const uint MOUSEEVENTF_HWHEEL = 0x01000;
  const uint KEYEVENTF_KEYUP = 0x0002;
  const uint KEYEVENTF_UNICODE = 0x0004;

  static void SendMouse(int dx, int dy, uint data, uint flags) {
    var inp = new INPUT[1];
    inp[0].type = INPUT_MOUSE;
    inp[0].u.mi = new MOUSEINPUT { dx = dx, dy = dy, mouseData = data, dwFlags = flags };
    SendInput(1, inp, Marshal.SizeOf(typeof(INPUT)));
  }

  public static void Move(int dx, int dy) {
    if (dx != 0 || dy != 0) SendMouse(dx, dy, 0, MOUSEEVENTF_MOVE);
  }
  public static void Scroll(int sx, int sy) {
    if (sy != 0) SendMouse(0, 0, unchecked((uint)(-sy * 120)), MOUSEEVENTF_WHEEL);
    if (sx != 0) SendMouse(0, 0, unchecked((uint)(sx * 120)), MOUSEEVENTF_HWHEEL);
  }
  public static void Button(string action, string button) {
    uint down = button == "right" ? MOUSEEVENTF_RIGHTDOWN : button == "middle" ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_LEFTDOWN;
    uint up = button == "right" ? MOUSEEVENTF_RIGHTUP : button == "middle" ? MOUSEEVENTF_MIDDLEUP : MOUSEEVENTF_LEFTUP;
    if (action == "down") SendMouse(0, 0, 0, down);
    else if (action == "up") SendMouse(0, 0, 0, up);
    else if (action == "double_click") {
      SendMouse(0, 0, 0, down); SendMouse(0, 0, 0, up);
      SendMouse(0, 0, 0, down); SendMouse(0, 0, 0, up);
    } else {
      SendMouse(0, 0, 0, down); SendMouse(0, 0, 0, up);
    }
  }
  public static void SendVk(ushort vk, ushort[] mods) {
    int pressed = 0;
    try {
      for (int i = 0; i < mods.Length; i++) {
        var d = new INPUT[1]; d[0].type = INPUT_KEYBOARD; d[0].u.ki = new KEYBDINPUT { wVk = mods[i] };
        if (SendInput(1, d, Marshal.SizeOf(typeof(INPUT))) == 0) break;
        pressed++;
      }
      if (pressed == mods.Length) {
        var kd = new INPUT[1]; kd[0].type = INPUT_KEYBOARD; kd[0].u.ki = new KEYBDINPUT { wVk = vk };
        var ku = new INPUT[1]; ku[0].type = INPUT_KEYBOARD; ku[0].u.ki = new KEYBDINPUT { wVk = vk, dwFlags = KEYEVENTF_KEYUP };
        SendInput(1, kd, Marshal.SizeOf(typeof(INPUT)));
        SendInput(1, ku, Marshal.SizeOf(typeof(INPUT)));
      }
    } finally {
      for (int i = pressed - 1; i >= 0; i--) {
        var u = new INPUT[1]; u[0].type = INPUT_KEYBOARD; u[0].u.ki = new KEYBDINPUT { wVk = mods[i], dwFlags = KEYEVENTF_KEYUP };
        SendInput(1, u, Marshal.SizeOf(typeof(INPUT)));
      }
    }
  }
  public static void SendText(string text) {
    foreach (char ch in text) {
      var pair = new INPUT[2];
      pair[0].type = INPUT_KEYBOARD;
      pair[0].u.ki = new KEYBDINPUT { wScan = ch, dwFlags = KEYEVENTF_UNICODE };
      pair[1].type = INPUT_KEYBOARD;
      pair[1].u.ki = new KEYBDINPUT { wScan = ch, dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP };
      SendInput(2, pair, Marshal.SizeOf(typeof(INPUT)));
    }
  }
}
'@
$vkMap = @{
  enter = 0x0D; backspace = 0x08; tab = 0x09; escape = 0x1B; space = 0x20; delete = 0x2E;
  left = 0x25; up = 0x26; right = 0x27; down = 0x28;
  home = 0x24; end = 0x23; pageup = 0x21; pagedown = 0x22; f5 = 0x74;
  '0' = 0x30; '1' = 0x31; '2' = 0x32; '3' = 0x33; '4' = 0x34;
  '5' = 0x35; '6' = 0x36; '7' = 0x37; '8' = 0x38; '9' = 0x39;
  a = 0x41; b = 0x42; c = 0x43; d = 0x44; e = 0x45; f = 0x46; g = 0x47; h = 0x48; i = 0x49;
  j = 0x4A; k = 0x4B; l = 0x4C; m = 0x4D; n = 0x4E; o = 0x4F; p = 0x50; q = 0x51; r = 0x52;
  s = 0x53; t = 0x54; u = 0x55; v = 0x56; w = 0x57; x = 0x58; y = 0x59; z = 0x5A;
  ';' = 0xBA; '=' = 0xBB; ',' = 0xBC; '-' = 0xBD; '.' = 0xBE; '/' = 0xBF;
  '\`' = 0xC0; '[' = 0xDB; '\\' = 0xDC; ']' = 0xDD; '''' = 0xDE
}
$modMap = @{ ctrl = 0x11; alt = 0x12; shift = 0x10; meta = 0x5B }
while ($null -ne ($line = [Console]::In.ReadLine())) {
  if ([string]::IsNullOrWhiteSpace($line)) { continue }
  try {
    $cmd = $line | ConvertFrom-Json
    if ($cmd.op -eq 'delta') {
      [AbInput]::Move([int]$cmd.dx, [int]$cmd.dy)
      if ($cmd.scrollX -or $cmd.scrollY) { [AbInput]::Scroll([int]$cmd.scrollX, [int]$cmd.scrollY) }
    } elseif ($cmd.op -eq 'mouse') {
      if ($cmd.action -eq 'scroll') { [AbInput]::Scroll([int]$cmd.scrollX, [int]$cmd.scrollY) }
      else { [AbInput]::Button([string]$cmd.action, [string]$cmd.button) }
    } elseif ($cmd.op -eq 'key') {
      if ($cmd.key -and $vkMap.ContainsKey([string]$cmd.key)) {
        $mods = @()
        if ($cmd.modifiers) { foreach ($m in $cmd.modifiers) { if ($modMap.ContainsKey([string]$m)) { $mods += [uint16]$modMap[[string]$m] } } }
        [AbInput]::SendVk([uint16]$vkMap[[string]$cmd.key], [uint16[]]$mods)
      } elseif ($cmd.text) {
        $hasShortcutMod = $false
        if ($cmd.modifiers) { foreach ($m in $cmd.modifiers) { if ($m -eq 'ctrl' -or $m -eq 'alt' -or $m -eq 'meta') { $hasShortcutMod = $true } } }
        if (-not $hasShortcutMod) {
          [AbInput]::SendText([string]$cmd.text)
        }
      }
    }
  } catch {}
}
`.trim();

const XDOTOOL_KEY_MAP = {
  enter: 'Return',
  backspace: 'BackSpace',
  tab: 'Tab',
  escape: 'Escape',
  space: 'space',
  delete: 'Delete',
  up: 'Up',
  down: 'Down',
  left: 'Left',
  right: 'Right',
  home: 'Home',
  end: 'End',
  pageup: 'Prior',
  pagedown: 'Next',
  f5: 'F5',
  0: '0',
  1: '1',
  2: '2',
  3: '3',
  4: '4',
  5: '5',
  6: '6',
  7: '7',
  8: '8',
  9: '9',
  a: 'a',
  b: 'b',
  c: 'c',
  d: 'd',
  e: 'e',
  f: 'f',
  g: 'g',
  h: 'h',
  i: 'i',
  j: 'j',
  k: 'k',
  l: 'l',
  m: 'm',
  n: 'n',
  o: 'o',
  p: 'p',
  q: 'q',
  r: 'r',
  s: 's',
  t: 't',
  u: 'u',
  v: 'v',
  w: 'w',
  x: 'x',
  y: 'y',
  z: 'z',
  '-': 'minus',
  '=': 'equal',
  '[': 'bracketleft',
  ']': 'bracketright',
  '\\': 'backslash',
  ';': 'semicolon',
  "'": 'apostrophe',
  '`': 'grave',
  ',': 'comma',
  '.': 'period',
  '/': 'slash',
};

const XDOTOOL_MOD_MAP = {
  ctrl: 'ctrl',
  alt: 'alt',
  shift: 'shift',
  meta: 'super',
};

const XDOTOOL_BUTTON_MAP = {
  left: '1',
  middle: '2',
  right: '3',
};

function formatXdotoolCommand(cmd) {
  if (!cmd || typeof cmd !== 'object') return '';
  const lines = [];
  if (cmd.op === 'delta') {
    if (cmd.dx || cmd.dy) {
      lines.push(`mousemove_relative -- ${cmd.dx || 0} ${cmd.dy || 0}`);
    }
    if (cmd.scrollY) {
      const btn = cmd.scrollY > 0 ? '5' : '4';
      const steps = Math.min(Math.abs(cmd.scrollY), MAX_SCROLL_DELTA);
      lines.push(`click --repeat ${steps} --delay 1 ${btn}`);
    }
    if (cmd.scrollX) {
      const btn = cmd.scrollX > 0 ? '7' : '6';
      const steps = Math.min(Math.abs(cmd.scrollX), MAX_SCROLL_DELTA);
      lines.push(`click --repeat ${steps} --delay 1 ${btn}`);
    }
    return lines.join('\n');
  }
  if (cmd.op === 'mouse') {
    const btn = XDOTOOL_BUTTON_MAP[cmd.button] || '1';
    if (cmd.action === 'down') {
      lines.push(`mousedown ${btn}`);
    } else if (cmd.action === 'up') {
      lines.push(`mouseup ${btn}`);
    } else if (cmd.action === 'double_click') {
      lines.push(`click --repeat 2 --delay 40 ${btn}`);
    } else if (cmd.action === 'scroll') {
      if (cmd.scrollY) {
        const sBtn = cmd.scrollY > 0 ? '5' : '4';
        const steps = Math.min(Math.abs(cmd.scrollY), MAX_SCROLL_DELTA);
        lines.push(`click --repeat ${steps} --delay 1 ${sBtn}`);
      }
      if (cmd.scrollX) {
        const sBtn = cmd.scrollX > 0 ? '7' : '6';
        const steps = Math.min(Math.abs(cmd.scrollX), MAX_SCROLL_DELTA);
        lines.push(`click --repeat ${steps} --delay 1 ${sBtn}`);
      }
    } else {
      lines.push(`click ${btn}`);
    }
    return lines.join('\n');
  }
  if (cmd.op === 'key') {
    let keyName = cmd.key;
    let keyMods = cmd.modifiers || [];
    let textValue = cmd.text;
    if (!keyName && textValue && keyMods.length > 0) {
      const chord = resolveModifiedTextChord(String(textValue), keyMods);
      if (chord.error) {
        return '';
      }
      if (chord.isChord) {
        keyName = chord.key;
        keyMods = chord.modifiers;
        textValue = '';
      }
    }
    if (keyName && XDOTOOL_KEY_MAP[keyName]) {
      const parts = [];
      for (const m of keyMods) {
        if (XDOTOOL_MOD_MAP[m]) parts.push(XDOTOOL_MOD_MAP[m]);
      }
      parts.push(XDOTOOL_KEY_MAP[keyName]);
      lines.push(`key --clearmodifiers ${parts.join('+')}`);
    } else if (textValue) {
      // xdotool's stdin parser does not interpret backslash escapes inside quotes,
      // so split on single quotes and emit each apostrophe inside double quotes.
      const normalized = String(textValue).replace(/[\r\n]/g, ' ');
      const segments = normalized.split("'");
      for (let i = 0; i < segments.length; i++) {
        if (segments[i]) {
          lines.push(`type --delay 1 -- '${segments[i]}'`);
        }
        if (i < segments.length - 1) {
          lines.push('type --delay 1 -- "\'"');
        }
      }
    }
    return lines.join('\n');
  }
  return '';
}

function createPersistentLineBackend({
  file,
  args,
  formatLine,
  spawnFn = spawn,
}) {
  let child = null;

  function ensureStarted() {
    if (child && !child.killed && child.exitCode === null && child.stdin) {
      return true;
    }
    try {
      child = spawnFn(file, args, {
        stdio: ['pipe', 'ignore', 'ignore'],
        windowsHide: true,
        shell: false,
      });
      child.unref?.();
      child.on('error', () => {
        child = null;
      });
      child.on('exit', () => {
        child = null;
      });
      child.stdin?.on('error', () => {
        child = null;
      });
      return Boolean(child && child.stdin);
    } catch {
      child = null;
      return false;
    }
  }

  function send(cmd) {
    if (!ensureStarted()) {
      return false;
    }
    const line = formatLine(cmd);
    if (!line) return true;
    try {
      child.stdin.write(line + '\n');
      return true;
    } catch {
      close();
      return false;
    }
  }

  function close() {
    if (!child) return;
    const proc = child;
    child = null;
    try {
      proc.stdin?.end();
    } catch {
      // ignore
    }
    try {
      proc.kill();
    } catch {
      // ignore
    }
  }

  return { send, close };
}

function createDefaultBackend(caps, spawnFn = spawn) {
  if (!caps || caps.backend === 'none' || caps.permissionRequired) {
    return null;
  }
  if (caps.backend === 'quartz') {
    return createPersistentLineBackend({
      file: 'osascript',
      args: ['-l', 'JavaScript', '-e', MAC_QUARTZ_WORKER_SCRIPT],
      formatLine: (cmd) => JSON.stringify(cmd),
      spawnFn,
    });
  }
  if (caps.backend === 'sendinput') {
    return createPersistentLineBackend({
      file: 'powershell.exe',
      args: [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        WIN_SENDINPUT_WORKER_SCRIPT,
      ],
      formatLine: (cmd) => JSON.stringify(cmd),
      spawnFn,
    });
  }
  if (caps.backend === 'xdotool') {
    return createPersistentLineBackend({
      file: 'xdotool',
      args: ['-'],
      formatLine: formatXdotoolCommand,
      spawnFn,
    });
  }
  return null;
}

function createOsInputController({
  platform = process.platform,
  env = process.env,
  whichSync = defaultWhichSync,
  checkUinputAccess = defaultCheckUinputAccess,
  checkMacAccessibility = defaultCheckMacAccessibility,
  spawnFn = spawn,
  backend = null,
  capabilitiesOverride = null,
} = {}) {
  let capabilities = capabilitiesOverride
    ? { ...capabilitiesOverride }
    : probeOsInputCapabilities({
        platform,
        env,
        whichSync,
        checkUinputAccess,
        checkMacAccessibility,
      });

  let activeBackend = backend || createDefaultBackend(capabilities, spawnFn);

  function getCapabilities() {
    return { ...capabilities };
  }

  function refreshCapabilities() {
    if (capabilitiesOverride) {
      return getCapabilities();
    }
    capabilities = probeOsInputCapabilities({
      platform,
      env,
      whichSync,
      checkUinputAccess,
      checkMacAccessibility,
    });
    if (!backend) {
      activeBackend?.close?.();
      activeBackend = createDefaultBackend(capabilities, spawnFn);
    }
    return getCapabilities();
  }

  function checkReady(feature) {
    if (capabilities.permissionRequired) {
      return {
        ok: false,
        code: 'PERMISSION_REQUIRED',
        reason: 'permission_required',
        message:
          capabilities.platform === 'darwin'
            ? 'macOS Accessibility permission is required for remote input'
            : 'Host input device permission is required for remote input',
      };
    }
    if (!capabilities[feature] || !activeBackend) {
      return {
        ok: false,
        code: 'CAPABILITY_UNAVAILABLE',
        reason: 'capability_unavailable',
        message: 'Remote input is unavailable on this host',
      };
    }
    return null;
  }

  function movePointerDelta({ dx, dy, scrollX, scrollY } = {}) {
    const err = checkReady('pointer');
    if (err) return err;

    const delta = clampPointerDelta(dx, dy);
    if (!delta) {
      return {
        ok: false,
        code: 'INVALID_ARGUMENT',
        reason: 'invalid_delta',
        message: 'Pointer deltas dx and dy must be finite numbers',
      };
    }
    const scroll = clampScrollDelta(scrollX, scrollY);
    if (!scroll) {
      return {
        ok: false,
        code: 'INVALID_ARGUMENT',
        reason: 'invalid_scroll',
        message: 'Scroll deltas must be finite numbers',
      };
    }
    if (
      delta.dx === 0 &&
      delta.dy === 0 &&
      scroll.scrollX === 0 &&
      scroll.scrollY === 0
    ) {
      return { ok: true, applied: { ...delta, ...scroll } };
    }
    const sent = activeBackend.send({
      op: 'delta',
      dx: delta.dx,
      dy: delta.dy,
      scrollX: scroll.scrollX,
      scrollY: scroll.scrollY,
    });
    if (!sent) {
      return {
        ok: false,
        code: 'EXECUTION_FAILED',
        reason: 'execution_failed',
        message: 'Failed to dispatch pointer movement on host',
      };
    }
    return { ok: true, applied: { ...delta, ...scroll } };
  }

  function mouseAction({ action, button, scrollX, scrollY } = {}) {
    const err = checkReady('pointer');
    if (err) return err;

    const norm = normalizeMouseAction(action, button);
    if (!norm) {
      return {
        ok: false,
        code: 'INVALID_ARGUMENT',
        reason: 'invalid_mouse_action',
        message: 'Unsupported mouse action or button',
      };
    }
    let scroll = { scrollX: 0, scrollY: 0 };
    if (norm.action === 'scroll') {
      const parsed = clampScrollDelta(scrollX, scrollY);
      if (!parsed) {
        return {
          ok: false,
          code: 'INVALID_ARGUMENT',
          reason: 'invalid_scroll',
          message: 'Scroll deltas must be finite numbers',
        };
      }
      scroll = parsed;
    }
    const sent = activeBackend.send({
      op: 'mouse',
      action: norm.action,
      button: norm.button,
      scrollX: scroll.scrollX,
      scrollY: scroll.scrollY,
    });
    if (!sent) {
      return {
        ok: false,
        code: 'EXECUTION_FAILED',
        reason: 'execution_failed',
        message: 'Failed to dispatch mouse action on host',
      };
    }
    return { ok: true, applied: { ...norm, ...scroll } };
  }

  function keyboardInput({ text, key, modifiers } = {}) {
    const err = checkReady('keyboard');
    if (err) return err;

    const normMods = normalizeModifiers(modifiers);
    if (normMods === null) {
      return {
        ok: false,
        code: 'INVALID_ARGUMENT',
        reason: 'invalid_modifiers',
        message: 'Unsupported keyboard modifiers',
      };
    }

    if (key !== undefined && key !== null && key !== '') {
      const normKey = normalizeSpecialKey(key);
      if (!normKey) {
        return {
          ok: false,
          code: 'INVALID_ARGUMENT',
          reason: 'invalid_key',
          message: 'Unsupported special key',
        };
      }
      const sent = activeBackend.send({
        op: 'key',
        key: normKey,
        modifiers: normMods,
      });
      if (!sent) {
        return {
          ok: false,
          code: 'EXECUTION_FAILED',
          reason: 'execution_failed',
          message: 'Failed to dispatch key press on host',
        };
      }
      return { ok: true, applied: { key: normKey, modifiers: normMods } };
    }

    if (typeof text !== 'string' || text.length === 0) {
      return {
        ok: false,
        code: 'INVALID_ARGUMENT',
        reason: 'empty_keyboard_input',
        message: 'Keyboard input requires non-empty text or a valid key',
      };
    }
    const safeText = sanitizeKeyboardText(text);
    if (!safeText) {
      return {
        ok: false,
        code: 'INVALID_ARGUMENT',
        reason: 'empty_keyboard_input',
        message: 'Keyboard input contains no printable characters',
      };
    }
    const chord = resolveModifiedTextChord(safeText, normMods);
    if (chord.error) {
      return chord.error;
    }
    if (chord.isChord) {
      const sent = activeBackend.send({
        op: 'key',
        key: chord.key,
        modifiers: chord.modifiers,
      });
      if (!sent) {
        return {
          ok: false,
          code: 'EXECUTION_FAILED',
          reason: 'execution_failed',
          message: 'Failed to dispatch key press on host',
        };
      }
      return {
        ok: true,
        applied: { key: chord.key, modifiers: chord.modifiers },
      };
    }
    const sent = activeBackend.send({
      op: 'key',
      text: safeText,
      modifiers: normMods,
    });
    if (!sent) {
      return {
        ok: false,
        code: 'EXECUTION_FAILED',
        reason: 'execution_failed',
        message: 'Failed to type text on host',
      };
    }
    return { ok: true, applied: { text: safeText, modifiers: normMods } };
  }

  function presenterCommand({ action } = {}) {
    const err = checkReady('presenter');
    if (err) return err;

    const norm = normalizePresenterAction(action);
    if (!norm) {
      return {
        ok: false,
        code: 'INVALID_ARGUMENT',
        reason: 'invalid_presenter_action',
        message: 'Unsupported presenter command',
      };
    }
    const mapping = PRESENTER_KEY_MAP[norm];
    const sent = activeBackend.send({
      op: 'key',
      key: mapping.key,
      modifiers: mapping.modifiers,
    });
    if (!sent) {
      return {
        ok: false,
        code: 'EXECUTION_FAILED',
        reason: 'execution_failed',
        message: 'Failed to execute presenter command on host',
      };
    }
    return {
      ok: true,
      applied: { action: norm, key: mapping.key, modifiers: mapping.modifiers },
    };
  }

  function shutdown() {
    activeBackend?.close?.();
  }

  return {
    getCapabilities,
    refreshCapabilities,
    movePointerDelta,
    mouseAction,
    keyboardInput,
    presenterCommand,
    shutdown,
  };
}

let defaultInputController = null;
let testInputControllerOverride = null;

function getOsInputController() {
  if (testInputControllerOverride) return testInputControllerOverride;
  if (!defaultInputController) {
    defaultInputController = createOsInputController();
  }
  return defaultInputController;
}

function setOsInputControllerForTest(nextController) {
  testInputControllerOverride = nextController || null;
}

module.exports = {
  MAX_POINTER_DELTA,
  MAX_SCROLL_DELTA,
  MAX_KEYBOARD_TEXT_BYTES,
  VALID_MOUSE_ACTIONS,
  VALID_MOUSE_BUTTONS,
  VALID_SPECIAL_KEYS,
  VALID_MODIFIERS,
  VALID_PRESENTER_ACTIONS,
  PRESENTER_KEY_MAP,
  clampPointerDelta,
  clampScrollDelta,
  normalizeMouseAction,
  normalizeSpecialKey,
  normalizeModifiers,
  sanitizeKeyboardText,
  hasShortcutModifier,
  resolveShortcutTextKey,
  resolveModifiedTextChord,
  normalizePresenterAction,
  probeOsInputCapabilities,
  formatXdotoolCommand,
  MAC_QUARTZ_WORKER_SCRIPT,
  WIN_SENDINPUT_WORKER_SCRIPT,
  createOsInputController,
  getOsInputController,
  setOsInputControllerForTest,
};
