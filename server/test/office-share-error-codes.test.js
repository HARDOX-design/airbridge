const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-errcodes-'),
);
const UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_UPLOADS_DIR = UPLOADS_DIR;
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');
process.env.DISABLE_HTTPS = '1';
process.env.AUTO_OPEN = 'false';

const { app, stateStore, BOOT_HOST_SECRET } = require('../index');
const { issuePairingCode } = require('../middleware/auth');
const { resetShareLinkRateLimiters } = require('../routes/shareLinks');

function requestJson(baseUrl, method, urlPath, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : null;
    const req = http.request(
      `${baseUrl}${urlPath}`,
      {
        method,
        headers: {
          Accept: 'application/json',
          ...(payload
            ? {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload),
              }
            : {}),
          ...headers,
        },
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => {
          raw += chunk;
        });
        res.on('end', () => {
          let json = null;
          try {
            json = JSON.parse(raw);
          } catch {}
          resolve({ status: res.statusCode, json, raw });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe('office and shareLinks machine-readable errorCode and statusCode responses', () => {
  let server;
  let baseUrl;

  before(async () => {
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
    fs.writeFileSync(path.join(UPLOADS_DIR, 'sample.txt'), 'hello world');
    resetShareLinkRateLimiters();

    await new Promise((resolve) => {
      server = http.createServer((req, res) => {
        if (req.headers['x-test-peer'] === '1') {
          Object.defineProperty(req.socket, 'remoteAddress', {
            value: '192.168.1.99',
            configurable: true,
          });
        }
        app(req, res);
      });
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    try {
      await stateStore?.writeQueue;
    } catch {}
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  });

  it('returns errorCode alongside error for invalid pairing code format and unknown pairing code', async () => {
    const badFormat = await requestJson(
      baseUrl,
      'POST',
      '/api/office/redeem-code',
      {
        code: '12',
      },
    );
    assert.equal(badFormat.status, 400);
    assert.equal(
      badFormat.json.errorCode,
      'OFFICE_PAIRING_CODE_INVALID_FORMAT',
    );
    assert.equal(typeof badFormat.json.error, 'string');
    assert.ok(badFormat.json.error.length > 0);

    const invalidCode = await requestJson(
      baseUrl,
      'POST',
      '/api/office/redeem-code',
      {
        code: '999999',
      },
    );
    assert.equal(invalidCode.status, 401);
    assert.equal(invalidCode.json.errorCode, 'OFFICE_PAIRING_CODE_INVALID');
    assert.equal(typeof invalidCode.json.error, 'string');
    assert.ok(invalidCode.json.error.length > 0);
  });

  it('returns errorCode alongside error for invalid QR ticket', async () => {
    const res = await requestJson(
      baseUrl,
      'POST',
      '/api/office/redeem-ticket',
      {
        ticket: 'nonexistent-ticket',
      },
    );
    assert.equal(res.status, 401);
    assert.equal(res.json.errorCode, 'OFFICE_QR_TICKET_INVALID');
    assert.equal(typeof res.json.error, 'string');
  });

  it('returns statusCode alongside message for pending approval on pairing code', async () => {
    const state = stateStore.getState();
    const prevEnabled = state.officeSecurity.enabled;
    const prevRequireApproval = state.officeSecurity.requireApproval;
    state.officeSecurity.enabled = true;
    state.officeSecurity.requireApproval = true;
    try {
      const pairing = issuePairingCode(60_000);
      const res = await requestJson(
        baseUrl,
        'POST',
        '/api/office/redeem-code',
        {
          code: pairing.code,
          deviceId: 'test-device-errcodes-1',
          deviceName: 'Test Phone',
        },
        { 'x-test-peer': '1' },
      );
      assert.equal(res.status, 200);
      assert.equal(res.json.pendingApproval, true);
      assert.equal(res.json.statusCode, 'OFFICE_PAIRING_CODE_PENDING_APPROVAL');
      assert.equal(typeof res.json.message, 'string');
      assert.ok(res.json.message.length > 0);
    } finally {
      state.officeSecurity.enabled = prevEnabled;
      state.officeSecurity.requireApproval = prevRequireApproval;
    }
  });

  it('returns errorCode alongside error for share link validation and not-found responses', async () => {
    const hostHeaders = { 'X-AirBridge-Host-Secret': BOOT_HOST_SECRET };

    const missingPath = await requestJson(
      baseUrl,
      'POST',
      '/api/share-links',
      {
        mode: 'send',
      },
      hostHeaders,
    );
    assert.equal(missingPath.status, 400);
    assert.equal(missingPath.json.errorCode, 'SHARE_TARGET_PATH_REQUIRED');
    assert.equal(typeof missingPath.json.error, 'string');

    const badPin = await requestJson(
      baseUrl,
      'POST',
      '/api/share-links',
      {
        mode: 'send',
        path: 'sample.txt',
        requirePin: true,
        pin: '12',
      },
      hostHeaders,
    );
    assert.equal(badPin.status, 400);
    assert.equal(badPin.json.errorCode, 'SHARE_INVALID_PIN_FORMAT');
    assert.equal(typeof badPin.json.error, 'string');

    const notFound = await requestJson(
      baseUrl,
      'GET',
      '/api/share/does-not-exist-token/meta',
    );
    assert.equal(notFound.status, 404);
    assert.equal(notFound.json.errorCode, 'SHARE_NOT_FOUND');
    assert.equal(typeof notFound.json.error, 'string');
  });
});
