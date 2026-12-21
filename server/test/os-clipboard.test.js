const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const { execFileSync, spawnSync } = require('node:child_process');
const {
  buildMacUtf8Env,
  readOsClipboard,
  writeOsClipboard,
} = require('../lib/osClipboard');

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
