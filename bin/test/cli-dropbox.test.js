'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Writable } = require('node:stream');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-cli-dropbox-test-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { parseArgs, getHelpText } = require('../lib/args');
const { createReceiveShareLink } = require('../lib/qr');
const { runCli } = require('../airbridge');
const { server, stateStore } = require('../../server/index');
const { clearShareLinks } = require('../../server/security/shareLinks');

after(async () => {
  try {
    clearShareLinks();
  } catch {}
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

function createCaptureStream() {
  const chunks = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.from(chunk));
      callback();
    },
  });
  stream.getText = () => Buffer.concat(chunks).toString('utf8');
  return stream;
}

describe('CLI dropbox argument parsing and help', () => {
  it('parses bare dropbox command and supported flags', () => {
    const bare = parseArgs(['dropbox'], {});
    assert.equal(bare.command, 'dropbox');
    assert.deepEqual(bare.paths, []);
    assert.equal(bare.qrPin, null);
    assert.equal(bare.qrExpire, '1h');
    assert.equal(bare.qrSingleUse, false);
    assert.equal(bare.qrMaxDownloads, null);
    assert.equal(bare.name, null);
    assert.equal(bare.json, false);

    const full = parseArgs(
      [
        'dropbox',
        '--name',
        'Phone Uploads',
        '--qr-pin',
        '4821',
        '--qr-expire',
        '15m',
        '--qr-single-use',
        '--json',
        '--url',
        'http://127.0.0.1:5050',
        '--no-autostart',
      ],
      {},
    );
    assert.equal(full.command, 'dropbox');
    assert.equal(full.name, 'Phone Uploads');
    assert.equal(full.qrPin, '4821');
    assert.equal(full.qrExpire, '15m');
    assert.equal(full.qrSingleUse, true);
    assert.equal(full.qrMaxDownloads, null);
    assert.equal(full.json, true);
    assert.equal(full.autoStart, false);

    const capped = parseArgs(
      ['dropbox', '--qr-max-downloads', '5', '--qr-expire=24h'],
      {},
    );
    assert.equal(capped.command, 'dropbox');
    assert.equal(capped.qrMaxDownloads, 5);
    assert.equal(capped.qrExpire, '24h');
    assert.equal(capped.qrSingleUse, false);

    const singleWithOne = parseArgs(
      ['dropbox', '--qr-single-use', '--qr-max-downloads', '1'],
      {},
    );
    assert.equal(singleWithOne.command, 'dropbox');
    assert.equal(singleWithOne.qrSingleUse, true);
    assert.equal(singleWithOne.qrMaxDownloads, 1);
  });

  it('rejects positional arguments, unsupported flags, and conflicting QR limits', () => {
    assert.throws(
      () => parseArgs(['dropbox', 'extra-arg'], {}),
      /Unexpected positional argument\(s\) for "dropbox"/i,
    );
    assert.throws(
      () =>
        parseArgs(['dropbox', '--qr-single-use', '--qr-max-downloads', '3']),
      /Cannot combine --qr-single-use with --qr-max-downloads 3/i,
    );
    assert.throws(
      () =>
        parseArgs(['dropbox', '--qr-max-downloads', '4', '--qr-single-use']),
      /Cannot combine --qr-single-use with --qr-max-downloads 4/i,
    );
    assert.throws(() => parseArgs(['dropbox', '--qr-pin', '12']), /4 digits/i);
    assert.throws(
      () => parseArgs(['dropbox', '--qr-expire', '30m']),
      /15m, 1h, 24h, 3d, 7d/i,
    );
    assert.throws(
      () => parseArgs(['dropbox', '--qr-max-downloads', '0']),
      /Invalid download limit for --qr-max-downloads/i,
    );
    assert.throws(
      () => parseArgs(['dropbox', '--out', './incoming']),
      /Cannot use --out with "dropbox"/i,
    );
    assert.throws(
      () => parseArgs(['dropbox', '--wait']),
      /Cannot use --wait with "dropbox"/i,
    );
    assert.throws(
      () => parseArgs(['dropbox', '--ephemeral']),
      /Cannot use --ephemeral with "dropbox"/i,
    );
  });

  it('renders focused help for airbridge dropbox', async () => {
    const help = getHelpText('dropbox');
    assert.match(help, /^airbridge dropbox - /);
    assert.match(help, /airbridge dropbox \[options\]/);
    assert.match(help, /--qr-pin/);
    assert.match(help, /--qr-expire/);
    assert.match(help, /--qr-single-use/);
    assert.match(help, /--qr-max-downloads/);
    assert.match(help, /--name/);
    assert.match(help, /--json/);

    const stdout = createCaptureStream();
    const stderr = createCaptureStream();
    const code = await runCli(['dropbox', '--help'], { stdout, stderr });
    assert.equal(code, 0);
    assert.equal(stderr.getText(), '');
    assert.equal(stdout.getText(), `${help}\n`);
  });
});

describe('createReceiveShareLink unit tests', () => {
  it('posts mode: receive, resolves LAN origin, and renders QR code', async () => {
    const calls = [];
    const mockFetch = async (url, init = {}) => {
      calls.push({ url, method: init.method, body: init.body });
      if (url.endsWith('/api/share-links')) {
        const parsedBody = JSON.parse(init.body);
        return new Response(
          JSON.stringify({
            id: 'lnk_rx_1',
            token: 'tok_rx_abc',
            sharePath: '/s/tok_rx_abc',
            mode: 'receive',
            name: parsedBody.name || 'Guest Dropbox',
            dropFolder: 'Guest_Drop_lnk_rx_1',
            expiresIn: parsedBody.expiresIn,
            expiresAt: '2027-01-01T06:00:00.000Z',
            requirePin: Boolean(parsedBody.requirePin),
            pin: parsedBody.pin || null,
            maxDownloads: parsedBody.singleUse
              ? 1
              : (parsedBody.maxDownloads ?? null),
            singleUse: Boolean(parsedBody.singleUse),
            autoAccept: true,
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ url: 'http://192.168.1.42:5050' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const fakeQrModule = {
      generate(text, opts, cb) {
        assert.equal(opts.small, true);
        cb(`[QR:${text}]`);
      },
    };

    const result = await createReceiveShareLink({
      baseUrl: 'http://127.0.0.1:5050/',
      name: 'Phone Uploads',
      qrPin: '4821',
      qrExpire: '15m',
      qrSingleUse: true,
      fetchImpl: mockFetch,
      qrModule: fakeQrModule,
    });

    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, 'http://127.0.0.1:5050/api/share-links');
    assert.equal(calls[0].method, 'POST');
    assert.deepEqual(JSON.parse(calls[0].body), {
      mode: 'receive',
      name: 'Phone Uploads',
      expiresIn: '15m',
      requirePin: true,
      pin: '4821',
      singleUse: true,
    });

    assert.equal(result.id, 'lnk_rx_1');
    assert.equal(result.token, 'tok_rx_abc');
    assert.equal(result.mode, 'receive');
    assert.equal(result.name, 'Phone Uploads');
    assert.equal(result.dropFolder, 'Guest_Drop_lnk_rx_1');
    assert.equal(result.sharePath, '/s/tok_rx_abc');
    assert.equal(result.shareUrl, 'http://192.168.1.42:5050/s/tok_rx_abc');
    assert.equal(result.expiresIn, '15m');
    assert.equal(result.requirePin, true);
    assert.equal(result.pin, '4821');
    assert.equal(result.maxDownloads, 1);
    assert.equal(result.singleUse, true);
    assert.equal(result.autoAccept, true);
    assert.equal(result.qrText, '[QR:http://192.168.1.42:5050/s/tok_rx_abc]');
  });

  it('falls back cleanly when qrcode-terminal is unavailable and supports Go server response shape', async () => {
    const mockFetch = async (url) => {
      if (url.endsWith('/api/share-links')) {
        return new Response(
          JSON.stringify({
            success: true,
            id: 'go_1',
            token: 'go_tok',
            sharePath: '/s/go_tok',
            mode: 'receive',
            name: 'Guest Dropbox',
            dropFolder: 'Guest_Drop_go_1',
            expiresIn: '1h',
            expiresAt: '2027-01-01T07:00:00Z',
            requiresPin: true,
            pin: '9999',
            maxDownloads: 3,
            singleUse: false,
            autoAccept: false,
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ url: 'http://10.0.0.12:5050' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const result = await createReceiveShareLink({
      baseUrl: 'http://127.0.0.1:5050',
      qrPin: '9999',
      qrMaxDownloads: 3,
      fetchImpl: mockFetch,
      requireFn: () => {
        throw new Error('Cannot find module qrcode-terminal');
      },
    });

    assert.equal(result.shareUrl, 'http://10.0.0.12:5050/s/go_tok');
    assert.equal(result.dropFolder, 'Guest_Drop_go_1');
    assert.equal(result.requirePin, true);
    assert.equal(result.pin, '9999');
    assert.equal(result.maxDownloads, 3);
    assert.equal(result.singleUse, false);
    assert.equal(result.autoAccept, false);
    assert.equal(result.qrText, null);
  });

  it('surfaces server permission errors clearly', async () => {
    const disabledFetch = async () =>
      new Response(
        JSON.stringify({
          error: 'File uploads are disabled by the room host',
          errorCode: 'SHARE_UPLOADS_DISABLED',
        }),
        { status: 403, headers: { 'Content-Type': 'application/json' } },
      );

    await assert.rejects(
      () =>
        createReceiveShareLink({
          baseUrl: 'http://127.0.0.1:5050',
          fetchImpl: disabledFetch,
          qrModule: null,
        }),
      (err) => {
        assert.equal(err.statusCode, 403);
        assert.match(
          err.message,
          /File uploads are disabled by the room host/i,
        );
        return true;
      },
    );

    const reviewFetch = async () =>
      new Response(
        JSON.stringify({
          error:
            'Host review is required for incoming uploads; auto-accept cannot be enabled',
          errorCode: 'SHARE_HOST_REVIEW_REQUIRED',
        }),
        { status: 403, headers: { 'Content-Type': 'application/json' } },
      );

    await assert.rejects(
      () =>
        createReceiveShareLink({
          baseUrl: 'http://127.0.0.1:5050',
          fetchImpl: reviewFetch,
          qrModule: null,
        }),
      (err) => {
        assert.equal(err.statusCode, 403);
        assert.match(err.message, /Host review is required/i);
        return true;
      },
    );
  });
});

describe('CLI dropbox end-to-end against live server', () => {
  it('creates receive share links in human, JSON, fallback, and permission-denied modes', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // 1. Human-readable mode with QR output and retrieve hint
      const humanOut = createCaptureStream();
      const humanErr = createCaptureStream();
      const fakeQr = {
        generate(url, _opts, cb) {
          cb(`MOCK-QR-ART(${url})`);
        },
      };
      const humanCode = await runCli(
        ['dropbox', '--url', baseUrl, '--no-autostart'],
        { stdout: humanOut, stderr: humanErr, qrModule: fakeQr },
      );
      assert.equal(humanCode, 0);
      assert.equal(humanErr.getText(), '');
      const humanText = humanOut.getText();
      assert.match(humanText, /Dropbox link: http:\/\/.*\/s\/[A-Za-z0-9._-]+/);
      assert.match(humanText, /Drop folder:\s+Guest_Drop_/);
      assert.match(humanText, /Expires in:\s+1h/);
      assert.match(humanText, /MOCK-QR-ART\(http:\/\/.*\/s\/[A-Za-z0-9._-]+\)/);
      assert.match(
        humanText,
        /Retrieve uploads later with "airbridge get Guest_Drop_[^"]+" or "airbridge watch"\./,
      );

      // 2. JSON mode with PIN, expiry, single-use, and custom name (zero ANSI/QR art)
      const jsonOut = createCaptureStream();
      const jsonErr = createCaptureStream();
      const jsonCode = await runCli(
        [
          'dropbox',
          '--url',
          baseUrl,
          '--no-autostart',
          '--name',
          'Phone Uploads',
          '--qr-pin',
          '4821',
          '--qr-expire',
          '15m',
          '--qr-single-use',
          '--json',
        ],
        { stdout: jsonOut, stderr: jsonErr, qrModule: fakeQr },
      );
      assert.equal(jsonCode, 0);
      assert.equal(jsonErr.getText(), '');
      const rawJson = jsonOut.getText();
      assert.equal(rawJson.includes('\u001b['), false);
      assert.doesNotMatch(rawJson, /MOCK-QR-ART/);
      const parsedJson = JSON.parse(rawJson);
      assert.equal(parsedJson.mode, 'receive');
      assert.equal(parsedJson.name, 'Phone Uploads');
      assert.ok(parsedJson.id);
      assert.ok(parsedJson.token);
      assert.match(parsedJson.url, /\/s\//);
      assert.match(parsedJson.dropFolder, /^Guest_Drop_/);
      assert.equal(parsedJson.expiresIn, '15m');
      assert.ok(parsedJson.expiresAt);
      assert.equal(parsedJson.requirePin, true);
      assert.equal(parsedJson.pin, '4821');
      assert.equal(parsedJson.maxDownloads, 1);
      assert.equal(parsedJson.singleUse, true);
      assert.equal(parsedJson.serverStarted, false);

      // 3. Fallback when qrcode-terminal is unavailable prints plain LAN URL cleanly
      const fallbackOut = createCaptureStream();
      const fallbackErr = createCaptureStream();
      const fallbackCode = await runCli(
        [
          'dropbox',
          '--url',
          baseUrl,
          '--no-autostart',
          '--qr-max-downloads',
          '5',
        ],
        { stdout: fallbackOut, stderr: fallbackErr, qrModule: null },
      );
      assert.equal(fallbackCode, 0);
      assert.equal(fallbackErr.getText(), '');
      const fallbackText = fallbackOut.getText();
      assert.match(fallbackText, /Dropbox link: http:\/\/.*\/s\//);
      assert.match(fallbackText, /Uploads:\s+max 5/);
      assert.match(fallbackText, /airbridge watch/);

      // 4. Server permission error when uploads are disabled for a non-host peer
      const state = stateStore.getState();
      const prevAllowUploads = state.roomSettings.allowUploads;
      state.roomSettings.allowUploads = false;
      try {
        const deniedOut = createCaptureStream();
        const deniedErr = createCaptureStream();
        const simulatedPeerFetch = (url, init = {}) =>
          fetch(url, {
            ...init,
            headers: {
              ...init.headers,
              'X-AirBridge-Simulated-Peer': '1',
            },
          });
        const deniedCode = await runCli(
          ['dropbox', '--url', baseUrl, '--no-autostart'],
          {
            stdout: deniedOut,
            stderr: deniedErr,
            fetchImpl: simulatedPeerFetch,
            qrModule: null,
          },
        );
        assert.equal(deniedCode, 1);
        assert.equal(deniedOut.getText(), '');
        assert.match(
          deniedErr.getText(),
          /Error: File uploads are disabled by the room host/i,
        );
      } finally {
        state.roomSettings.allowUploads = prevAllowUploads;
      }
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
