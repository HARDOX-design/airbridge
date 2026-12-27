const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const { execFileSync, spawnSync } = require('node:child_process');
const {
  buildMacUtf8Env,
  parseMacClipboardImageSignature,
  readOsClipboard,
  runClipboardCommand,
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
    assert.equal(await writeOsClipboard('hello', { platform: 'linux' }), false);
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
