const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
const {
  MAX_CLIPBOARD_TEXT_BYTES,
  buildMacUtf8Env,
  probeLinuxClipboardTools,
  probeOsClipboardCapabilities,
  formatHostClipboardStatus,
  parseLinuxClipboardTargets,
  parseLinuxImageSignature,
  parseMacClipboardImageSignature,
  readOsClipboard,
  runClipboardCommand,
  writeOsClipboard,
  getOsClipboardImageSignature,
  readOsClipboardImage,
  writeOsClipboardImage,
  createOsClipboardWatcher,
} = require('../lib/osClipboard');

// Valid 1x1 PNG bytes
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cf000000040001f61738550000000049454e44ae426082',
  'hex',
);
// Distinct valid 1x1 PNG bytes (different pixel/CRC payload)
const TINY_PNG_2 = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c63606060000000050001a5f645400000000049454e44ae426082',
  'hex',
);
// Minimal valid JPEG header bytes (>= 12 bytes)
const TINY_JPEG = Buffer.from(
  'ffd8ffe000104a46494600010100000100010000ffd9',
  'hex',
);

function createFakeChildProcess() {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.killedWith = [];
  proc.kill = (sig) => {
    proc.killedWith.push(sig);
    return true;
  };
  return proc;
}

describe('osClipboard UTF-8 handling', () => {
  it('forces UTF-8 locale env vars on macOS even when caller env has none', () => {
    const env = buildMacUtf8Env({ PATH: '/usr/bin:/bin' });
    assert.equal(env.PATH, '/usr/bin:/bin');
    assert.equal(env.LANG, 'en_US.UTF-8');
    assert.equal(env.LC_CTYPE, 'UTF-8');
  });

  it('passes UTF-8 env and utf8 encoding to pbpaste and pbcopy on darwin', async () => {
    let capturedRead = null;
    const text = await readOsClipboard({
      platform: 'darwin',
      env: { PATH: '/usr/bin:/bin' },
      execFile: (cmd, args, opts, cb) => {
        capturedRead = { cmd, args, opts };
        cb(null, 'You\u2019re welcome! Glad it helped \uD83D\uDE0A');
      },
    });
    assert.equal(text, 'You\u2019re welcome! Glad it helped \uD83D\uDE0A');
    assert.equal(capturedRead.cmd, 'pbpaste');
    assert.equal(capturedRead.opts.encoding, 'utf8');
    assert.equal(capturedRead.opts.env.LANG, 'en_US.UTF-8');
    assert.equal(capturedRead.opts.env.LC_CTYPE, 'UTF-8');

    let capturedWrite = null;
    writeOsClipboard('You\u2019re welcome! Glad it helped \uD83D\uDE0A', {
      platform: 'darwin',
      env: { PATH: '/usr/bin:/bin' },
      spawn: (cmd, args, opts) => {
        capturedWrite = { cmd, args, opts, endArgs: null };
        return {
          on() {},
          stdin: {
            on() {},
            end: (...endArgs) => {
              capturedWrite.endArgs = endArgs;
            },
          },
        };
      },
    });
    assert.equal(capturedWrite.cmd, 'pbcopy');
    assert.equal(capturedWrite.opts.env.LANG, 'en_US.UTF-8');
    assert.equal(capturedWrite.opts.env.LC_CTYPE, 'UTF-8');
    assert.deepEqual(capturedWrite.endArgs, [
      'You\u2019re welcome! Glad it helped \uD83D\uDE0A',
      'utf8',
    ]);
  });

  it('returns accurate write outcomes from writeOsClipboard on success, non-zero exit, and spawn error', async () => {
    const okResult = await writeOsClipboard('hello', {
      platform: 'darwin',
      spawn: () => {
        const proc = createFakeChildProcess();
        proc.stdin = Object.assign(new EventEmitter(), {
          end: () => {
            setImmediate(() => proc.emit('close', 0, null));
          },
        });
        return proc;
      },
    });
    assert.equal(okResult, true);

    const nonZeroResult = await writeOsClipboard('hello', {
      platform: 'win32',
      spawn: () => {
        const proc = createFakeChildProcess();
        proc.stdin = Object.assign(new EventEmitter(), {
          end: () => {
            setImmediate(() => proc.emit('close', 1, null));
          },
        });
        return proc;
      },
    });
    assert.equal(nonZeroResult, false);

    const spawnErrResult = await writeOsClipboard('hello', {
      platform: 'darwin',
      spawn: () => {
        throw new Error('ENOENT');
      },
    });
    assert.equal(spawnErrResult, false);

    assert.equal(await writeOsClipboard('', { platform: 'darwin' }), false);
    assert.equal(
      await writeOsClipboard('hello', { platform: 'linux', env: {} }),
      false,
    );
  });

  it('runClipboardCommand kills child with SIGTERM and resolves false on timeout', async () => {
    const proc = createFakeChildProcess();
    proc.stdin = Object.assign(new EventEmitter(), {
      end: () => {},
    });

    // Keep the event loop active while waiting on the unref'd timeout timer.
    const keepAlive = setInterval(() => {}, 100);
    let result;
    try {
      result = await runClipboardCommand(
        () => proc,
        'pbcopy',
        [],
        'hello',
        {},
        20,
      );
    } finally {
      clearInterval(keepAlive);
    }

    assert.equal(result, false);
    assert.deepEqual(proc.killedWith, ['SIGTERM']);
  });

  it('runClipboardCommand resolves false on stdin error event and settles once', async () => {
    const proc = createFakeChildProcess();
    proc.stdin = Object.assign(new EventEmitter(), {
      end: () => {
        setImmediate(() => {
          proc.stdin.emit('error', new Error('EPIPE'));
          proc.emit('close', 0, null);
        });
      },
    });

    const result = await runClipboardCommand(
      () => proc,
      'pbcopy',
      [],
      'hello',
      {},
      1000,
    );

    assert.equal(result, false);
  });

  it('runClipboardCommand resolves false when stdin or stdin.end is missing', async () => {
    const noStdin = await runClipboardCommand(
      () => createFakeChildProcess(),
      'pbcopy',
      [],
      'hello',
      {},
      1000,
    );
    assert.equal(noStdin, false);

    const noStdinEnd = await runClipboardCommand(
      () => Object.assign(createFakeChildProcess(), { stdin: {} }),
      'pbcopy',
      [],
      'hello',
      {},
      1000,
    );
    assert.equal(noStdinEnd, false);
  });

  it('runClipboardCommand calls proc.unref only when unref is true', async () => {
    let unrefFalseCount = 0;
    const okUnrefFalse = await runClipboardCommand(
      () => {
        const proc = createFakeChildProcess();
        proc.unref = () => {
          unrefFalseCount++;
        };
        proc.stdin = Object.assign(new EventEmitter(), {
          end: () => {
            setImmediate(() => proc.emit('close', 0, null));
          },
        });
        return proc;
      },
      'pbcopy',
      [],
      'hello',
      {},
      1000,
      { unref: false },
    );
    assert.equal(okUnrefFalse, true);
    assert.equal(unrefFalseCount, 0);

    let unrefTrueCount = 0;
    const okUnrefTrue = await runClipboardCommand(
      () => {
        const proc = createFakeChildProcess();
        proc.unref = () => {
          unrefTrueCount++;
        };
        proc.stdin = Object.assign(new EventEmitter(), {
          end: () => {
            setImmediate(() => proc.emit('close', 0, null));
          },
        });
        return proc;
      },
      'wl-copy',
      [],
      'hello',
      {},
      1000,
      { unref: true },
    );
    assert.equal(okUnrefTrue, true);
    assert.equal(unrefTrueCount, 1);
  });

  it(
    'round-trips smart quotes, emojis, and non-ASCII text on macOS find pasteboard when env lacks LANG',
    { skip: process.platform !== 'darwin' },
    () => {
      const existing = execFileSync('pbpaste', ['-pboard', 'find']);
      if (existing.length > 0) return;

      const sample =
        'You\u2019re welcome! Glad it helped \uD83D\uDE0A \u0928\u092E\u0938\u094D\u0924\u0947';
      const utf8Env = buildMacUtf8Env({ PATH: process.env.PATH });
      try {
        spawnSync('pbcopy', ['-pboard', 'find'], {
          input: Buffer.from(sample, 'utf8'),
          env: utf8Env,
        });
        const readBack = execFileSync('pbpaste', ['-pboard', 'find'], {
          encoding: 'utf8',
          env: utf8Env,
        });
        assert.equal(readBack, sample);
      } finally {
        spawnSync('pbcopy', ['-pboard', 'find'], { input: Buffer.alloc(0) });
      }
    },
  );
});

describe('osClipboard macOS image descriptor reuse', () => {
  it('parses valid macOS image signatures and rejects invalid classes', () => {
    assert.deepEqual(parseMacClipboardImageSignature('PNGf:14230'), {
      appleClass: 'PNGf',
      ext: 'png',
      mimeType: 'image/png',
      size: 14230,
      signature: 'PNGf:14230',
    });
    assert.deepEqual(parseMacClipboardImageSignature('TIFF:99000'), {
      appleClass: 'TIFF',
      ext: 'tiff',
      mimeType: 'image/tiff',
      size: 99000,
      signature: 'TIFF:99000',
    });
    assert.equal(parseMacClipboardImageSignature('WIN:100x100:guid'), null);
    assert.equal(parseMacClipboardImageSignature('PNGf:0'), null);
    assert.equal(parseMacClipboardImageSignature('INVALID:123'), null);
  });

  it('skips duplicate osascript clipboard info spawn on darwin when signature is provided for PNG', async () => {
    const calls = [];
    const result = await readOsClipboardImage({
      platform: 'darwin',
      signature: `PNGf:${TINY_PNG.length}`,
      execFile: (cmd, args, opts, cb) => {
        calls.push({ cmd, args });
        const outPath = args[args.length - 1];
        fs.writeFileSync(outPath, TINY_PNG);
        cb(null, '', '');
      },
    });

    assert.ok(result);
    assert.equal(result.mimeType, 'image/png');
    assert.equal(result.signature, `PNGf:${TINY_PNG.length}`);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, 'osascript');
    assert.notEqual(calls[0].args[1], 'clipboard info');
  });

  it('skips duplicate osascript clipboard info spawn on darwin when signature is provided for TIFF', async () => {
    const calls = [];
    const result = await readOsClipboardImage({
      platform: 'darwin',
      signature: 'TIFF:2048',
      execFile: (cmd, args, opts, cb) => {
        calls.push({ cmd, args });
        if (cmd === 'osascript') {
          const outPath = args[args.length - 1];
          fs.writeFileSync(outPath, Buffer.from('fake-tiff'));
        } else if (cmd === '/usr/bin/sips') {
          const outPath = args[args.length - 1];
          fs.writeFileSync(outPath, TINY_PNG);
        }
        cb(null, '', '');
      },
    });

    assert.ok(result);
    assert.equal(result.mimeType, 'image/png');
    assert.equal(result.signature, 'TIFF:2048');
    assert.equal(calls.length, 2);
    assert.equal(calls[0].cmd, 'osascript');
    assert.equal(calls[1].cmd, '/usr/bin/sips');
  });

  it('falls back to osascript clipboard info when signature and descriptor are omitted', async () => {
    const calls = [];
    const result = await readOsClipboardImage({
      platform: 'darwin',
      execFile: (cmd, args, opts, cb) => {
        calls.push({ cmd, args });
        if (args[1] === 'clipboard info') {
          cb(null, `«class PNGf», ${TINY_PNG.length}`, '');
          return;
        }
        const outPath = args[args.length - 1];
        fs.writeFileSync(outPath, TINY_PNG);
        cb(null, '', '');
      },
    });

    assert.ok(result);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].args[1], 'clipboard info');
  });
});

describe('createOsClipboardWatcher', () => {
  it('returns null on headless linux for zero-spawn no-op behavior', () => {
    let spawnCalled = false;
    const watcher = createOsClipboardWatcher({
      platform: 'linux',
      env: {},
      spawn: () => {
        spawnCalled = true;
        return createFakeChildProcess();
      },
    });
    assert.equal(watcher, null);
    assert.equal(spawnCalled, false);
  });

  it('spawns a single persistent osascript JXA watcher on darwin, parses chunked lines, and stops cleanly', () => {
    const spawned = [];
    const proc = createFakeChildProcess();
    const watcher = createOsClipboardWatcher({
      platform: 'darwin',
      env: { PATH: '/usr/bin:/bin' },
      pollIntervalMs: 900,
      spawn: (cmd, args, opts) => {
        spawned.push({ cmd, args, opts });
        return proc;
      },
    });

    const changes = [];
    let exitCalls = 0;
    assert.equal(
      watcher.start({
        onChange: (seq) => changes.push(seq),
        onExit: () => {
          exitCalls++;
        },
      }),
      true,
    );

    assert.equal(watcher.isRunning(), true);
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].cmd, 'osascript');
    assert.equal(spawned[0].args[0], '-l');
    assert.equal(spawned[0].args[1], 'JavaScript');
    assert.match(spawned[0].args[3], /NSPasteboard\.generalPasteboard/);
    assert.match(spawned[0].args[3], /changeCount/);
    assert.equal(spawned[0].opts.env.LANG, 'en_US.UTF-8');

    // Chunked and multi-line stdout
    proc.stdout.emit('data', Buffer.from('10'));
    assert.deepEqual(changes, []);
    proc.stdout.emit('data', Buffer.from('1\n102\n'));
    assert.deepEqual(changes, ['101', '102']);

    // Intentional stop kills child and does not invoke onExit
    watcher.stop();
    assert.equal(watcher.isRunning(), false);
    assert.deepEqual(proc.killedWith, ['SIGTERM']);
    proc.emit('exit', 0, 'SIGTERM');
    assert.equal(exitCalls, 0);
  });

  it('spawns a single persistent powershell STA watcher on win32 and reports unexpected exit once', () => {
    const spawned = [];
    const proc = createFakeChildProcess();
    const watcher = createOsClipboardWatcher({
      platform: 'win32',
      pollIntervalMs: 900,
      spawn: (cmd, args, opts) => {
        spawned.push({ cmd, args, opts });
        return proc;
      },
    });

    const changes = [];
    const exits = [];
    assert.equal(
      watcher.start({
        onChange: (seq) => changes.push(seq),
        onExit: (info) => exits.push(info),
      }),
      true,
    );

    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].cmd, 'powershell');
    assert.equal(spawned[0].args[0], '-STA');
    assert.equal(spawned[0].args[1], '-NoProfile');
    assert.match(spawned[0].args[3], /GetClipboardSequenceNumber/);
    assert.equal(spawned[0].opts.windowsHide, true);

    proc.stdout.emit('data', Buffer.from('55\r\n56\r\n'));
    assert.deepEqual(changes, ['55', '56']);

    // Unexpected crash invokes onExit once even if both error and exit fire
    proc.emit('error', new Error('spawn ENOENT'));
    proc.emit('exit', 1, null);
    assert.equal(watcher.isRunning(), false);
    assert.equal(exits.length, 1);
    assert.ok(exits[0].error instanceof Error);
  });

  it('spawns wl-paste --watch on Wayland, emits monotonic sequence tokens on identical lines, and terminates cleanly on stop()', () => {
    const spawned = [];
    const proc = createFakeChildProcess();
    const watcher = createOsClipboardWatcher({
      platform: 'linux',
      env: { WAYLAND_DISPLAY: 'wayland-0' },
      lookPath: (bin) => (bin === 'wl-paste' ? '/usr/bin/wl-paste' : ''),
      spawn: (cmd, args, opts) => {
        spawned.push({ cmd, args, opts });
        return proc;
      },
    });

    assert.ok(watcher);
    const changes = [];
    let exitCalls = 0;
    assert.equal(
      watcher.start({
        onChange: (seq) => changes.push(seq),
        onExit: () => {
          exitCalls++;
        },
      }),
      true,
    );

    assert.equal(watcher.isRunning(), true);
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].cmd, '/usr/bin/wl-paste');
    assert.equal(spawned[0].args[0], '--watch');

    // Consecutive identical output lines must emit distinct monotonic tokens
    proc.stdout.emit('data', Buffer.from('changed\nchanged\n'));
    proc.stdout.emit('data', Buffer.from('changed\n'));
    assert.deepEqual(changes, ['1', '2', '3']);

    // Intentional stop terminates child cleanly and does not invoke onExit
    watcher.stop();
    assert.equal(watcher.isRunning(), false);
    assert.deepEqual(proc.killedWith, ['SIGTERM']);
    proc.emit('exit', 0, 'SIGTERM');
    assert.equal(exitCalls, 0);
  });

  it('returns null on X11 (xclip/xsel) so poller uses serialized fallback polling', () => {
    let spawnCalled = false;
    const watcher = createOsClipboardWatcher({
      platform: 'linux',
      env: { DISPLAY: ':0' },
      lookPath: (bin) => (bin === 'xclip' ? '/usr/bin/xclip' : ''),
      spawn: () => {
        spawnCalled = true;
        return createFakeChildProcess();
      },
    });
    assert.equal(watcher, null);
    assert.equal(spawnCalled, false);
  });
});

describe('osClipboard Linux Wayland, X11, and headless support', () => {
  const makeLookPath = (bins) => (name) => bins[name] || '';

  it('probes Wayland, X11 (xclip and xsel), and headless Linux capabilities accurately', () => {
    const wayland = probeOsClipboardCapabilities({
      platform: 'linux',
      env: { WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' },
      lookPath: makeLookPath({
        'wl-paste': '/usr/bin/wl-paste',
        'wl-copy': '/usr/bin/wl-copy',
        xclip: '/usr/bin/xclip',
      }),
    });
    assert.equal(wayland.readTool, 'wl-paste');
    assert.equal(wayland.writeTool, 'wl-copy');
    assert.equal(wayland.canRead, true);
    assert.equal(wayland.canWrite, true);
    assert.equal(wayland.canReadImage, true);
    assert.equal(wayland.canWriteImage, true);
    assert.equal(wayland.canWatch, true);

    const waylandFallbackXclip = probeLinuxClipboardTools({
      env: { WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' },
      lookPath: makeLookPath({ xclip: '/usr/bin/xclip' }),
    });
    assert.equal(waylandFallbackXclip.readTool, 'xclip');
    assert.equal(waylandFallbackXclip.writeTool, 'xclip');
    assert.equal(waylandFallbackXclip.canWatch, false);
    assert.equal(waylandFallbackXclip.canReadImage, true);
    assert.equal(waylandFallbackXclip.canWriteImage, true);

    const x11Xsel = probeLinuxClipboardTools({
      env: { DISPLAY: ':0' },
      lookPath: makeLookPath({ xsel: '/usr/bin/xsel' }),
    });
    assert.equal(x11Xsel.readTool, 'xsel');
    assert.equal(x11Xsel.writeTool, 'xsel');
    assert.equal(x11Xsel.canRead, true);
    assert.equal(x11Xsel.canWrite, true);
    assert.equal(x11Xsel.canReadImage, false);
    assert.equal(x11Xsel.canWriteImage, false);
    assert.equal(x11Xsel.canWatch, false);

    const headless = probeOsClipboardCapabilities({
      platform: 'linux',
      env: {},
      lookPath: makeLookPath({
        'wl-paste': '/usr/bin/wl-paste',
        'wl-copy': '/usr/bin/wl-copy',
        xclip: '/usr/bin/xclip',
      }),
    });
    assert.equal(headless.canRead, false);
    assert.equal(headless.canWrite, false);
    assert.equal(headless.canWatch, false);
    assert.equal(headless.readTool, '');
    assert.equal(headless.writeTool, '');
  });

  it('reads and writes Linux text with wl-paste/wl-copy, xclip, and xsel and enforces 256 KiB cap', async () => {
    const cases = [
      {
        name: 'wayland',
        env: { WAYLAND_DISPLAY: 'wayland-0' },
        bins: {
          'wl-paste': '/usr/bin/wl-paste',
          'wl-copy': '/usr/bin/wl-copy',
        },
        readCmd: '/usr/bin/wl-paste',
        readArgs: ['--no-newline'],
        writeCmd: '/usr/bin/wl-copy',
        writeArgs: [],
      },
      {
        name: 'x11-xclip',
        env: { DISPLAY: ':0' },
        bins: { xclip: '/usr/bin/xclip' },
        readCmd: '/usr/bin/xclip',
        readArgs: ['-selection', 'clipboard', '-o'],
        writeCmd: '/usr/bin/xclip',
        writeArgs: ['-selection', 'clipboard', '-i'],
      },
      {
        name: 'x11-xsel',
        env: { DISPLAY: ':0' },
        bins: { xsel: '/usr/bin/xsel' },
        readCmd: '/usr/bin/xsel',
        readArgs: ['--clipboard', '--output'],
        writeCmd: '/usr/bin/xsel',
        writeArgs: ['--clipboard', '--input'],
      },
    ];

    for (const tc of cases) {
      let readCall = null;
      const text = await readOsClipboard({
        platform: 'linux',
        env: tc.env,
        lookPath: makeLookPath(tc.bins),
        execFile: (cmd, args, opts, cb) => {
          readCall = { cmd, args, opts };
          cb(null, `hello-${tc.name}`);
        },
      });
      assert.equal(text, `hello-${tc.name}`);
      assert.equal(readCall.cmd, tc.readCmd);
      assert.deepEqual(readCall.args, tc.readArgs);
      assert.equal(readCall.opts.maxBuffer, MAX_CLIPBOARD_TEXT_BYTES);

      let writeCall = null;
      const writeOk = await writeOsClipboard(`write-${tc.name}`, {
        platform: 'linux',
        env: tc.env,
        lookPath: makeLookPath(tc.bins),
        spawn: (cmd, args, opts) => {
          writeCall = { cmd, args, opts, payload: null };
          const proc = createFakeChildProcess();
          proc.stdin = Object.assign(new EventEmitter(), {
            end: (val) => {
              writeCall.payload = val;
              setImmediate(() => proc.emit('close', 0, null));
            },
          });
          return proc;
        },
      });
      assert.equal(writeOk, true);
      assert.equal(writeCall.cmd, tc.writeCmd);
      assert.deepEqual(writeCall.args, tc.writeArgs);
      assert.deepEqual(writeCall.opts.stdio, ['pipe', 'ignore', 'ignore']);
      assert.equal(writeCall.payload, `write-${tc.name}`);
    }

    // Reject oversized text > 256 KiB without spawning
    let spawnCalled = false;
    const oversized = 'a'.repeat(MAX_CLIPBOARD_TEXT_BYTES + 1);
    const writeOversized = await writeOsClipboard(oversized, {
      platform: 'linux',
      env: { WAYLAND_DISPLAY: 'wayland-0' },
      lookPath: makeLookPath({ 'wl-copy': '/usr/bin/wl-copy' }),
      spawn: () => {
        spawnCalled = true;
        return createFakeChildProcess();
      },
    });
    assert.equal(writeOversized, false);
    assert.equal(spawnCalled, false);

    // Headless Linux spawns zero read subprocesses
    let readSpawned = false;
    const headlessRead = await readOsClipboard({
      platform: 'linux',
      env: {},
      lookPath: makeLookPath({ 'wl-paste': '/usr/bin/wl-paste' }),
      execFile: () => {
        readSpawned = true;
      },
    });
    assert.equal(headlessRead, '');
    assert.equal(readSpawned, false);
  });

  it('parses Linux MIME targets and signatures and produces distinct SHA-256 signatures for two PNGs', async () => {
    assert.deepEqual(
      parseLinuxClipboardTargets('text/plain\nimage/jpeg\nimage/png\n'),
      { mimeType: 'image/png', ext: 'png' },
    );
    assert.deepEqual(parseLinuxClipboardTargets('image/webp;charset=binary'), {
      mimeType: 'image/webp',
      ext: 'webp',
    });
    assert.equal(parseLinuxClipboardTargets('text/plain\nUTF8_STRING\n'), null);

    const sha1 = crypto.createHash('sha256').update(TINY_PNG).digest('hex');
    const sha2 = crypto.createHash('sha256').update(TINY_PNG_2).digest('hex');
    assert.notEqual(sha1, sha2);
    assert.deepEqual(parseLinuxImageSignature(`LINUX:image/png:${sha1}`), {
      mimeType: 'image/png',
      ext: 'png',
      sha256: sha1,
      signature: `LINUX:image/png:${sha1}`,
    });

    let currentImg = TINY_PNG;
    const spawnImg = (cmd, args) => {
      assert.equal(cmd, '/usr/bin/wl-paste');
      assert.deepEqual(args, ['--type', 'image/png']);
      const proc = createFakeChildProcess();
      setImmediate(() => {
        proc.stdout.emit('data', currentImg);
        proc.emit('close', 0, null);
      });
      return proc;
    };
    const execTargets = (cmd, args, opts, cb) => {
      assert.equal(cmd, '/usr/bin/wl-paste');
      assert.deepEqual(args, ['--list-types']);
      cb(null, 'image/png\n', '');
    };

    const sig1 = await getOsClipboardImageSignature({
      platform: 'linux',
      env: { WAYLAND_DISPLAY: 'wayland-0' },
      lookPath: makeLookPath({ 'wl-paste': '/usr/bin/wl-paste' }),
      execFile: execTargets,
      spawn: spawnImg,
    });
    assert.equal(sig1, `LINUX:image/png:${sha1}`);

    currentImg = TINY_PNG_2;
    const sig2 = await getOsClipboardImageSignature({
      platform: 'linux',
      env: { WAYLAND_DISPLAY: 'wayland-0' },
      lookPath: makeLookPath({ 'wl-paste': '/usr/bin/wl-paste' }),
      execFile: execTargets,
      spawn: spawnImg,
    });
    assert.equal(sig2, `LINUX:image/png:${sha2}`);
    assert.notEqual(sig1, sig2);
  });

  it('reads and writes PNG and JPEG payloads on Linux, rejects oversized images, and skips xsel image writes', async () => {
    // Read JPEG via xclip
    const jpegRead = await readOsClipboardImage({
      platform: 'linux',
      env: { DISPLAY: ':0' },
      lookPath: makeLookPath({ xclip: '/usr/bin/xclip' }),
      execFile: (cmd, args, opts, cb) => {
        assert.equal(cmd, '/usr/bin/xclip');
        assert.deepEqual(args, [
          '-selection',
          'clipboard',
          '-o',
          '-t',
          'TARGETS',
        ]);
        cb(null, 'TARGETS\nimage/jpeg\n', '');
      },
      spawn: (cmd, args) => {
        assert.equal(cmd, '/usr/bin/xclip');
        assert.deepEqual(args, [
          '-selection',
          'clipboard',
          '-o',
          '-t',
          'image/jpeg',
        ]);
        const proc = createFakeChildProcess();
        setImmediate(() => {
          proc.stdout.emit('data', TINY_JPEG);
          proc.emit('close', 0, null);
        });
        return proc;
      },
    });
    assert.ok(jpegRead);
    assert.equal(jpegRead.mimeType, 'image/jpeg');
    assert.equal(jpegRead.ext, 'jpg');
    assert.deepEqual(jpegRead.buffer, TINY_JPEG);

    // Reject oversized image read (> maxBytes) and kill child with SIGTERM
    let oversizedProc = null;
    const rejectedRead = await readOsClipboardImage({
      platform: 'linux',
      env: { WAYLAND_DISPLAY: 'wayland-0' },
      lookPath: makeLookPath({ 'wl-paste': '/usr/bin/wl-paste' }),
      maxBytes: 32,
      signature: `LINUX:image/png:${'a'.repeat(64)}`,
      spawn: () => {
        oversizedProc = createFakeChildProcess();
        setImmediate(() => {
          oversizedProc.stdout.emit(
            'data',
            Buffer.concat([TINY_PNG, TINY_PNG]),
          );
          oversizedProc.emit('close', 0, null);
        });
        return oversizedProc;
      },
    });
    assert.equal(rejectedRead, null);
    assert.deepEqual(oversizedProc.killedWith, ['SIGTERM']);

    // Write PNG via wl-copy and JPEG via xclip with closed stdout/stderr
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-linux-img-'));
    try {
      const pngPath = path.join(tmpDir, 'shot.png');
      const jpgPath = path.join(tmpDir, 'photo.jpg');
      fs.writeFileSync(pngPath, TINY_PNG);
      fs.writeFileSync(jpgPath, TINY_JPEG);

      let wlWrite = null;
      const wlOk = await writeOsClipboardImage(pngPath, 'image/png', {
        platform: 'linux',
        env: { WAYLAND_DISPLAY: 'wayland-0' },
        lookPath: makeLookPath({ 'wl-copy': '/usr/bin/wl-copy' }),
        spawn: (cmd, args, opts) => {
          wlWrite = { cmd, args, opts, buf: null };
          const proc = createFakeChildProcess();
          proc.stdin = Object.assign(new EventEmitter(), {
            end: (buf) => {
              wlWrite.buf = buf;
              setImmediate(() => proc.emit('close', 0, null));
            },
          });
          return proc;
        },
      });
      assert.equal(wlOk, true);
      assert.equal(wlWrite.cmd, '/usr/bin/wl-copy');
      assert.deepEqual(wlWrite.args, ['--type', 'image/png']);
      assert.deepEqual(wlWrite.opts.stdio, ['pipe', 'ignore', 'ignore']);
      assert.deepEqual(wlWrite.buf, TINY_PNG);

      let xclipWrite = null;
      const xclipOk = await writeOsClipboardImage(jpgPath, 'image/jpeg', {
        platform: 'linux',
        env: { DISPLAY: ':0' },
        lookPath: makeLookPath({ xclip: '/usr/bin/xclip' }),
        spawn: (cmd, args, opts) => {
          xclipWrite = { cmd, args, opts, buf: null };
          const proc = createFakeChildProcess();
          proc.stdin = Object.assign(new EventEmitter(), {
            end: (buf) => {
              xclipWrite.buf = buf;
              setImmediate(() => proc.emit('close', 0, null));
            },
          });
          return proc;
        },
      });
      assert.equal(xclipOk, true);
      assert.equal(xclipWrite.cmd, '/usr/bin/xclip');
      assert.deepEqual(xclipWrite.args, [
        '-selection',
        'clipboard',
        '-t',
        'image/jpeg',
        '-i',
      ]);
      assert.deepEqual(xclipWrite.opts.stdio, ['pipe', 'ignore', 'ignore']);
      assert.deepEqual(xclipWrite.buf, TINY_JPEG);

      // Oversized image write is rejected before spawning
      let spawnOversizedWrite = false;
      const rejectedWrite = await writeOsClipboardImage(pngPath, 'image/png', {
        platform: 'linux',
        env: { WAYLAND_DISPLAY: 'wayland-0' },
        lookPath: makeLookPath({ 'wl-copy': '/usr/bin/wl-copy' }),
        maxBytes: 16,
        spawn: () => {
          spawnOversizedWrite = true;
          return createFakeChildProcess();
        },
      });
      assert.equal(rejectedWrite, false);
      assert.equal(spawnOversizedWrite, false);

      // xsel is text-only and returns false for images without spawning
      let xselSpawned = false;
      const xselImgOk = await writeOsClipboardImage(pngPath, 'image/png', {
        platform: 'linux',
        env: { DISPLAY: ':0' },
        lookPath: makeLookPath({ xsel: '/usr/bin/xsel' }),
        spawn: () => {
          xselSpawned = true;
          return createFakeChildProcess();
        },
      });
      assert.equal(xselImgOk, false);
      assert.equal(xselSpawned, false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('reports displayServer, status, and actionable install hints for Linux, headless, macOS, and Windows', () => {
    const makeLookPath = (bins) => (name) => bins[name] || '';

    const waylandReady = probeOsClipboardCapabilities({
      platform: 'linux',
      env: { WAYLAND_DISPLAY: 'wayland-0' },
      lookPath: makeLookPath({
        'wl-paste': '/usr/bin/wl-paste',
        'wl-copy': '/usr/bin/wl-copy',
      }),
    });
    assert.equal(waylandReady.displayServer, 'wayland');
    assert.equal(waylandReady.status, 'ready');
    assert.equal(waylandReady.hint, '');
    assert.equal(waylandReady.canReadImage, true);
    assert.equal(waylandReady.canWriteImage, true);

    const waylandMissing = probeOsClipboardCapabilities({
      platform: 'linux',
      env: { WAYLAND_DISPLAY: 'wayland-0' },
      lookPath: makeLookPath({}),
    });
    assert.equal(waylandMissing.displayServer, 'wayland');
    assert.equal(waylandMissing.status, 'unavailable');
    assert.match(waylandMissing.hint, /wl-clipboard/);

    const x11XselOnly = probeOsClipboardCapabilities({
      platform: 'linux',
      env: { DISPLAY: ':0' },
      lookPath: makeLookPath({ xsel: '/usr/bin/xsel' }),
    });
    assert.equal(x11XselOnly.displayServer, 'x11');
    assert.equal(x11XselOnly.status, 'partial');
    assert.equal(x11XselOnly.canRead, true);
    assert.equal(x11XselOnly.canWrite, true);
    assert.equal(x11XselOnly.canReadImage, false);
    assert.equal(x11XselOnly.canWriteImage, false);
    assert.match(x11XselOnly.hint, /xclip/);

    const x11Missing = probeOsClipboardCapabilities({
      platform: 'linux',
      env: { DISPLAY: ':0' },
      lookPath: makeLookPath({}),
    });
    assert.equal(x11Missing.displayServer, 'x11');
    assert.equal(x11Missing.status, 'unavailable');
    assert.match(x11Missing.hint, /xclip/);

    const headless = probeOsClipboardCapabilities({
      platform: 'linux',
      env: {},
      lookPath: makeLookPath({ 'wl-paste': '/usr/bin/wl-paste' }),
    });
    assert.equal(headless.displayServer, 'none');
    assert.equal(headless.status, 'unavailable');
    assert.equal(headless.hint, '');

    const formatted = formatHostClipboardStatus(waylandReady);
    assert.equal(formatted.displayServer, 'wayland');
    assert.equal(formatted.status, 'ready');
    assert.equal(formatted.readTool, 'wl-paste');
    assert.equal(formatted.writeTool, 'wl-copy');
    assert.equal('readPath' in formatted, false);
    assert.equal('writePath' in formatted, false);

    const macCaps = probeOsClipboardCapabilities({ platform: 'darwin' });
    assert.equal(macCaps.displayServer, 'native');
    assert.equal(macCaps.status, 'ready');
    assert.equal(macCaps.hint, '');

    const winCaps = probeOsClipboardCapabilities({ platform: 'win32' });
    assert.equal(winCaps.displayServer, 'native');
    assert.equal(winCaps.status, 'ready');
    assert.equal(winCaps.hint, '');
  });
});

describe('osClipboard secret/password-manager marker filtering', () => {
  it('embeds macOS concealed, transient, and auto-generated markers in JXA watcher script', () => {
    const spawned = [];
    const proc = createFakeChildProcess();
    const watcher = createOsClipboardWatcher({
      platform: 'darwin',
      pollIntervalMs: 500,
      spawn: (cmd, args) => {
        spawned.push({ cmd, args });
        return proc;
      },
    });
    watcher.start({ onChange: () => {}, excludePasswords: true });
    const script = spawned[0].args[3];
    assert.match(script, /org\.nspasteboard\.ConcealedType/);
    assert.match(script, /org\.nspasteboard\.TransientType/);
    assert.match(script, /org\.nspasteboard\.AutoGeneratedType/);
    assert.match(script, /const excludePasswords = true;/);
    watcher.stop();

    watcher.start({ onChange: () => {}, excludePasswords: false });
    assert.match(spawned[1].args[3], /const excludePasswords = false;/);
    watcher.stop();
  });

  it('embeds Windows ExcludeClipboardContentFromMonitorProcessing and CanIncludeInClipboardHistory checks in PowerShell watcher script', () => {
    const spawned = [];
    const proc = createFakeChildProcess();
    const watcher = createOsClipboardWatcher({
      platform: 'win32',
      pollIntervalMs: 500,
      spawn: (cmd, args) => {
        spawned.push({ cmd, args });
        return proc;
      },
    });
    watcher.start({ onChange: () => {}, excludePasswords: true });
    const script = spawned[0].args[3];
    assert.match(script, /RegisterClipboardFormat/);
    assert.match(script, /IsClipboardFormatAvailable/);
    assert.match(script, /ExcludeClipboardContentFromMonitorProcessing/);
    assert.match(script, /CanIncludeInClipboardHistory/);
    assert.match(script, /\$excludePasswords = \$true/);
    watcher.stop();

    watcher.start({ onChange: () => {}, excludePasswords: false });
    assert.match(spawned[1].args[3], /\$excludePasswords = \$false/);
    watcher.stop();
  });

  it('skips pbpaste and returns empty string on darwin when concealed or transient marker is present or check fails', async () => {
    for (const markerOut of [
      'CONCEALED\n',
      'org.nspasteboard.ConcealedType\n',
      'org.nspasteboard.TransientType\n',
      'org.nspasteboard.AutoGeneratedType\n',
    ]) {
      const calls = [];
      const text = await readOsClipboard({
        platform: 'darwin',
        execFile: (cmd, args, opts, cb) => {
          calls.push(cmd);
          if (cmd === 'osascript') {
            cb(null, markerOut, '');
            return;
          }
          cb(null, 'super-secret-password', '');
        },
      });
      assert.equal(text, '');
      assert.deepEqual(calls, ['osascript']);
    }

    // Fail closed when osascript marker check errors
    const errCalls = [];
    const failClosedText = await readOsClipboard({
      platform: 'darwin',
      execFile: (cmd, args, opts, cb) => {
        errCalls.push(cmd);
        if (cmd === 'osascript') {
          cb(new Error('osascript failed'));
          return;
        }
        cb(null, 'super-secret-password', '');
      },
    });
    assert.equal(failClosedText, '');
    assert.deepEqual(errCalls, ['osascript']);

    // Reads pbpaste when marker check returns OK
    const okCalls = [];
    const okText = await readOsClipboard({
      platform: 'darwin',
      execFile: (cmd, args, opts, cb) => {
        okCalls.push(cmd);
        if (cmd === 'osascript') {
          cb(null, 'OK\n', '');
          return;
        }
        cb(null, 'normal clipboard text', '');
      },
    });
    assert.equal(okText, 'normal clipboard text');
    assert.deepEqual(okCalls, ['osascript', 'pbpaste']);

    // Skips marker check when excludePasswords is false
    const bypassCalls = [];
    const bypassText = await readOsClipboard({
      platform: 'darwin',
      excludePasswords: false,
      execFile: (cmd, args, opts, cb) => {
        bypassCalls.push(cmd);
        cb(null, 'allowed-password', '');
      },
    });
    assert.equal(bypassText, 'allowed-password');
    assert.deepEqual(bypassCalls, ['pbpaste']);
  });

  it('checks Windows monitor-exclusion formats in readOsClipboard when excludePasswords is true', async () => {
    const captured = [];
    const excluded = await readOsClipboard({
      platform: 'win32',
      excludePasswords: true,
      execFile: (cmd, args, opts, cb) => {
        captured.push({ cmd, args });
        cb(null, '', '');
      },
    });
    assert.equal(excluded, '');
    assert.equal(captured[0].cmd, 'powershell');
    assert.match(
      captured[0].args[2],
      /ExcludeClipboardContentFromMonitorProcessing/,
    );
    assert.match(captured[0].args[2], /CanIncludeInClipboardHistory/);
    assert.match(captured[0].args[2], /IsClipboardFormatAvailable/);

    const allowed = await readOsClipboard({
      platform: 'win32',
      excludePasswords: false,
      execFile: (cmd, args, opts, cb) => {
        captured.push({ cmd, args });
        cb(null, 'win-secret', '');
      },
    });
    assert.equal(allowed, 'win-secret');
    assert.doesNotMatch(
      captured[1].args[2],
      /ExcludeClipboardContentFromMonitorProcessing/,
    );
  });
});
