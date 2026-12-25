'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { openBrowserUrl } = require('../lib/openBrowserUrl');
const { defaultOpenUrl } = require('../lib/trayController');

describe('openBrowserUrl', () => {
  it('dispatches macOS open with -- delimiter and windowsHide', () => {
    const calls = [];
    const label = openBrowserUrl('http://localhost:5050', {
      platform: 'darwin',
      execFile: (cmd, args, opts, cb) => {
        calls.push({ cmd, args, opts, cb });
      },
    });

    assert.equal(label, 'macos');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, 'open');
    assert.deepEqual(calls[0].args, ['--', 'http://localhost:5050']);
    assert.deepEqual(calls[0].opts, { windowsHide: true });
    assert.equal(typeof calls[0].cb, 'function');
  });

  it('dispatches Windows rundll32.exe with FileProtocolHandler and windowsHide', () => {
    const calls = [];
    const label = openBrowserUrl('https://example.com/path?a=1', {
      platform: 'win32',
      execFile: (cmd, args, opts, cb) => {
        calls.push({ cmd, args, opts, cb });
      },
    });

    assert.equal(label, 'windows');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, 'rundll32.exe');
    assert.deepEqual(calls[0].args, [
      'url.dll,FileProtocolHandler',
      'https://example.com/path?a=1',
    ]);
    assert.deepEqual(calls[0].opts, { windowsHide: true });
    assert.equal(typeof calls[0].cb, 'function');
  });

  it('dispatches Linux xdg-open with windowsHide', () => {
    const calls = [];
    const label = openBrowserUrl('http://127.0.0.1:5050', {
      platform: 'linux',
      execFile: (cmd, args, opts, cb) => {
        calls.push({ cmd, args, opts, cb });
      },
    });

    assert.equal(label, 'linux');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, 'xdg-open');
    assert.deepEqual(calls[0].args, ['http://127.0.0.1:5050']);
    assert.deepEqual(calls[0].opts, { windowsHide: true });
    assert.equal(typeof calls[0].cb, 'function');
  });

  it('is a safe no-op returning null on unsupported platforms', () => {
    let called = false;
    let completed = false;
    const label = openBrowserUrl('http://localhost:5050', {
      platform: 'freebsd',
      execFile: () => {
        called = true;
      },
      onComplete: () => {
        completed = true;
      },
    });

    assert.equal(label, null);
    assert.equal(called, false);
    assert.equal(completed, false);
  });

  it('forwards async callback results to onComplete', () => {
    const received = [];
    const mockErr = new Error('spawn ENOENT');
    openBrowserUrl('http://localhost:5050', {
      platform: 'linux',
      execFile: (_cmd, _args, _opts, cb) => {
        cb(null, '', '');
        cb(mockErr);
      },
      onComplete: (err) => {
        received.push(err);
      },
    });

    assert.deepEqual(received, [null, mockErr]);
  });

  it('catches synchronous execFile throws and forwards them to onComplete', () => {
    const syncErr = new Error('EACCES');
    let forwarded = null;

    const label = openBrowserUrl('http://localhost:5050', {
      platform: 'darwin',
      execFile: () => {
        throw syncErr;
      },
      onComplete: (err) => {
        forwarded = err;
      },
    });

    assert.equal(label, 'macos');
    assert.equal(forwarded, syncErr);
  });

  it('swallows synchronous execFile throws safely when onComplete is omitted', () => {
    assert.doesNotThrow(() => {
      const label = openBrowserUrl('http://localhost:5050', {
        platform: 'win32',
        execFile: () => {
          throw new Error('spawn failed');
        },
      });
      assert.equal(label, 'windows');
    });
  });

  it('defaultOpenUrl validates localhost URLs and delegates to openBrowserUrl', () => {
    const calls = [];
    defaultOpenUrl('https://evil.example.com', {
      platform: 'darwin',
      execFile: (cmd, args, opts) => calls.push({ cmd, args, opts }),
    });
    assert.equal(calls.length, 0);

    defaultOpenUrl('http://localhost:5050/dashboard', {
      platform: 'darwin',
      execFile: (cmd, args, opts) => calls.push({ cmd, args, opts }),
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, 'open');
    assert.deepEqual(calls[0].args, ['--', 'http://localhost:5050/dashboard']);
    assert.deepEqual(calls[0].opts, { windowsHide: true });
  });
});
