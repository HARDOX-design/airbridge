'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  MAX_POINTER_DELTA,
  MAX_SCROLL_DELTA,
  MAX_KEYBOARD_TEXT_BYTES,
  clampPointerDelta,
  clampScrollDelta,
  normalizeMouseAction,
  normalizeSpecialKey,
  normalizeModifiers,
  sanitizeKeyboardText,
  resolveShortcutTextKey,
  normalizePresenterAction,
  probeOsInputCapabilities,
  formatXdotoolCommand,
  MAC_QUARTZ_WORKER_SCRIPT,
  WIN_SENDINPUT_WORKER_SCRIPT,
  createOsInputController,
} = require('../lib/osInput');

describe('osInput validation, clamping, and capability probing', () => {
  it('clamps pointer deltas to [-MAX_POINTER_DELTA, MAX_POINTER_DELTA]', () => {
    assert.deepEqual(clampPointerDelta(500, -999), {
      dx: MAX_POINTER_DELTA,
      dy: -MAX_POINTER_DELTA,
    });
    assert.deepEqual(clampPointerDelta(12.6, -4.4), { dx: 13, dy: -4 });
    assert.equal(clampPointerDelta(NaN, 5), null);
    assert.equal(clampPointerDelta(Infinity, 0), null);
    assert.equal(clampPointerDelta('10', 0), null);
  });

  it('clamps scroll deltas to [-MAX_SCROLL_DELTA, MAX_SCROLL_DELTA]', () => {
    assert.deepEqual(clampScrollDelta(100, -100), {
      scrollX: MAX_SCROLL_DELTA,
      scrollY: -MAX_SCROLL_DELTA,
    });
    assert.deepEqual(clampScrollDelta(undefined, 3.2), {
      scrollX: 0,
      scrollY: 3,
    });
    assert.equal(clampScrollDelta(NaN, 1), null);
  });

  it('normalizes mouse actions and buttons', () => {
    assert.deepEqual(normalizeMouseAction('click'), {
      action: 'click',
      button: 'left',
    });
    assert.deepEqual(normalizeMouseAction('right_click'), {
      action: 'right_click',
      button: 'right',
    });
    assert.deepEqual(normalizeMouseAction('down', 'middle'), {
      action: 'down',
      button: 'middle',
    });
    assert.equal(normalizeMouseAction('click', 'invalid'), null);
    assert.equal(normalizeMouseAction('teleport'), null);
  });

  it('sanitizes and caps keyboard UTF-8 text to MAX_KEYBOARD_TEXT_BYTES on codepoint boundaries', () => {
    const emoji = '🚀'; // 4 bytes each
    const longEmoji = emoji.repeat(100); // 400 bytes
    const capped = sanitizeKeyboardText(longEmoji);
    assert.ok(Buffer.byteLength(capped, 'utf8') <= MAX_KEYBOARD_TEXT_BYTES);
    assert.equal(Buffer.byteLength(capped, 'utf8'), 256);
    assert.equal(capped, emoji.repeat(64));

    const withControls = 'hello\u0000\u0007world\t\n';
    assert.equal(sanitizeKeyboardText(withControls), 'helloworld\t\n');
  });

  it('validates special keys, modifiers, and presenter actions', () => {
    assert.equal(normalizeSpecialKey('Enter'), 'enter');
    assert.equal(normalizeSpecialKey('Escape'), 'escape');
    assert.equal(normalizeSpecialKey('invalid_key'), null);

    assert.deepEqual(normalizeModifiers(['Ctrl', 'shift', 'ctrl']), [
      'ctrl',
      'shift',
    ]);
    assert.equal(normalizeModifiers(['unknown']), null);
    assert.equal(normalizeModifiers('ctrl'), null);

    assert.equal(normalizePresenterAction('Next'), 'next');
    assert.equal(normalizePresenterAction('blank'), 'blank');
    assert.equal(normalizePresenterAction('explode'), null);
  });

  it('reports permissionRequired on macOS when Accessibility is not granted', () => {
    const caps = probeOsInputCapabilities({
      platform: 'darwin',
      whichSync: () => '/usr/bin/osascript',
      checkMacAccessibility: () => ({ available: true, trusted: false }),
    });
    assert.deepEqual(caps, {
      pointer: false,
      keyboard: false,
      presenter: false,
      permissionRequired: true,
      platform: 'darwin',
      backend: 'quartz',
    });

    const ctrl = createOsInputController({
      platform: 'darwin',
      whichSync: () => '/usr/bin/osascript',
      checkMacAccessibility: () => ({ available: true, trusted: false }),
    });
    const res = ctrl.movePointerDelta({ dx: 5, dy: 5 });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'PERMISSION_REQUIRED');
  });

  it('reports permissionRequired on Linux when /dev/uinput access is denied and no xdotool is available', () => {
    const caps = probeOsInputCapabilities({
      platform: 'linux',
      env: { WAYLAND_DISPLAY: 'wayland-0' },
      whichSync: () => null,
      checkUinputAccess: () => ({
        exists: true,
        writable: false,
        permissionDenied: true,
      }),
    });
    assert.deepEqual(caps, {
      pointer: false,
      keyboard: false,
      presenter: false,
      permissionRequired: true,
      platform: 'linux',
      backend: 'uinput',
    });
  });

  it('formats xdotool commands safely and dispatches through a persistent backend', () => {
    const sent = [];
    let closed = false;
    const ctrl = createOsInputController({
      capabilitiesOverride: {
        pointer: true,
        keyboard: true,
        presenter: true,
        permissionRequired: false,
        platform: 'linux',
        backend: 'xdotool',
      },
      backend: {
        send: (cmd) => {
          sent.push(cmd);
          return true;
        },
        close: () => {
          closed = true;
        },
      },
    });

    const moveRes = ctrl.movePointerDelta({ dx: 250, dy: -250, scrollY: 99 });
    assert.equal(moveRes.ok, true);
    assert.deepEqual(sent[0], {
      op: 'delta',
      dx: MAX_POINTER_DELTA,
      dy: -MAX_POINTER_DELTA,
      scrollX: 0,
      scrollY: MAX_SCROLL_DELTA,
    });

    const presRes = ctrl.presenterCommand({ action: 'next' });
    assert.equal(presRes.ok, true);
    assert.deepEqual(sent[1], { op: 'key', key: 'right', modifiers: [] });

    assert.equal(
      formatXdotoolCommand({
        op: 'delta',
        dx: 10,
        dy: -5,
        scrollX: 0,
        scrollY: 0,
      }),
      'mousemove_relative -- 10 -5',
    );
    assert.equal(
      formatXdotoolCommand({ op: 'key', key: 'enter', modifiers: ['ctrl'] }),
      'key --clearmodifiers ctrl+Return',
    );
    assert.equal(
      formatXdotoolCommand({ op: 'key', text: "it's a\\b\\'c\nd" }),
      [
        "type --delay 1 -- 'it'",
        'type --delay 1 -- "\'"',
        "type --delay 1 -- 's a\\b\\'",
        'type --delay 1 -- "\'"',
        "type --delay 1 -- 'c d'",
      ].join('\n'),
    );
    assert.equal(
      formatXdotoolCommand({ op: 'key', text: "'" }),
      'type --delay 1 -- "\'"',
    );

    ctrl.shutdown();
    assert.equal(closed, true);
  });

  it('resolves single-character modified shortcuts to native key chords and rejects unsupported modified text', () => {
    assert.deepEqual(resolveShortcutTextKey('c'), {
      key: 'c',
      impliedShift: false,
    });
    assert.deepEqual(resolveShortcutTextKey('Z'), {
      key: 'z',
      impliedShift: false,
    });
    assert.deepEqual(resolveShortcutTextKey('+'), {
      key: '=',
      impliedShift: true,
    });
    assert.deepEqual(resolveShortcutTextKey(' '), {
      key: 'space',
      impliedShift: false,
    });
    assert.equal(resolveShortcutTextKey('hello'), null);
    assert.equal(resolveShortcutTextKey('🚀'), null);

    const sent = [];
    const ctrl = createOsInputController({
      capabilitiesOverride: {
        pointer: true,
        keyboard: true,
        presenter: true,
        permissionRequired: false,
        platform: 'darwin',
        backend: 'quartz',
      },
      backend: {
        send: (cmd) => {
          sent.push(cmd);
          return true;
        },
        close: () => {},
      },
    });

    assert.equal(
      ctrl.keyboardInput({ text: 'c', modifiers: ['meta'] }).ok,
      true,
    );
    assert.equal(
      ctrl.keyboardInput({ text: 'z', modifiers: ['ctrl'] }).ok,
      true,
    );
    assert.equal(
      ctrl.keyboardInput({ text: 'T', modifiers: ['ctrl', 'shift'] }).ok,
      true,
    );
    assert.equal(
      ctrl.keyboardInput({ text: '+', modifiers: ['ctrl'] }).ok,
      true,
    );
    assert.equal(
      ctrl.keyboardInput({ text: 'Hello', modifiers: ['shift'] }).ok,
      true,
    );

    assert.deepEqual(sent, [
      { op: 'key', key: 'c', modifiers: ['meta'] },
      { op: 'key', key: 'z', modifiers: ['ctrl'] },
      { op: 'key', key: 't', modifiers: ['ctrl', 'shift'] },
      { op: 'key', key: '=', modifiers: ['ctrl', 'shift'] },
      { op: 'key', text: 'Hello', modifiers: ['shift'] },
    ]);

    const rejectedMulti = ctrl.keyboardInput({
      text: 'hello',
      modifiers: ['ctrl'],
    });
    assert.equal(rejectedMulti.ok, false);
    assert.equal(rejectedMulti.code, 'INVALID_ARGUMENT');
    assert.equal(rejectedMulti.reason, 'invalid_modified_text');

    const rejectedEmoji = ctrl.keyboardInput({
      text: '🚀',
      modifiers: ['meta'],
    });
    assert.equal(rejectedEmoji.ok, false);
    assert.equal(rejectedEmoji.code, 'INVALID_ARGUMENT');

    const rejectedNonAscii = ctrl.keyboardInput({
      text: 'é',
      modifiers: ['alt'],
    });
    assert.equal(rejectedNonAscii.ok, false);
    assert.equal(rejectedNonAscii.code, 'INVALID_ARGUMENT');

    // No extra events were dispatched for rejected inputs
    assert.equal(sent.length, 5);

    // xdotool formatting handles both normalized key chords and direct modified text chords
    assert.equal(
      formatXdotoolCommand({ op: 'key', key: 'z', modifiers: ['ctrl'] }),
      'key --clearmodifiers ctrl+z',
    );
    assert.equal(
      formatXdotoolCommand({ op: 'key', text: 'c', modifiers: ['meta'] }),
      'key --clearmodifiers super+c',
    );
    assert.equal(
      formatXdotoolCommand({
        op: 'key',
        text: 't',
        modifiers: ['ctrl', 'shift'],
      }),
      'key --clearmodifiers ctrl+shift+t',
    );
    assert.equal(
      formatXdotoolCommand({ op: 'key', text: '+', modifiers: ['ctrl'] }),
      'key --clearmodifiers ctrl+shift+equal',
    );
    assert.equal(
      formatXdotoolCommand({ op: 'key', text: 'hello', modifiers: ['ctrl'] }),
      '',
    );

    // macOS and Windows worker scripts include native letter/punctuation keycodes and safe guards
    assert.match(MAC_QUARTZ_WORKER_SCRIPT, /\bc:\s*8\b/);
    assert.match(MAC_QUARTZ_WORKER_SCRIPT, /\bz:\s*6\b/);
    assert.match(MAC_QUARTZ_WORKER_SCRIPT, /shortcutMask/);
    assert.match(WIN_SENDINPUT_WORKER_SCRIPT, /\bc\s*=\s*0x43\b/);
    assert.match(WIN_SENDINPUT_WORKER_SCRIPT, /\bz\s*=\s*0x5A\b/);
    assert.match(WIN_SENDINPUT_WORKER_SCRIPT, /\bfinally\s*\{/);
  });
});
