const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const { execFileSync, spawnSync } = require('node:child_process');
const {
  buildMacUtf8Env,
  parseMacClipboardImageSignature,
  readOsClipboard,
  writeOsClipboard,
  readOsClipboardImage,
  createOsClipboardWatcher,
} = require('../lib/osClipboard');

// Valid 1x1 PNG bytes
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cf000000040001f61738550000000049454e44ae426082',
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
  it('returns null on linux for zero-spawn no-op behavior', () => {
    let spawnCalled = false;
    const watcher = createOsClipboardWatcher({
      platform: 'linux',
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
});
