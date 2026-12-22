const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-session-memo-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { app, stateStore, UPLOADS_DIR } = require('../index');
const {
  issueSession,
  issueDeviceToken,
  extractVerifiedSession,
  extractVerifiedDeviceToken,
  getClientDeviceId,
  isClientPermittedForFile,
  rotateSessions,
  revokeDeviceSessions,
  setDeviceIdentitySecret,
} = require('../middleware/auth');

after(async () => {
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

function createServer() {
  const server = http.createServer(app);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

function withHmacCounter(fn) {
  let count = 0;
  const orig = crypto.createHmac;
  crypto.createHmac = function spyCreateHmac(...args) {
    count++;
    return orig.apply(this, args);
  };
  const finish = () => {
    crypto.createHmac = orig;
    return count;
  };
  try {
    const out = fn(() => count);
    if (out && typeof out.then === 'function') {
      return out.then(
        (val) => ({ value: val, count: finish() }),
        (err) => {
          finish();
          throw err;
        },
      );
    }
    return { value: out, count: finish() };
  } catch (err) {
    finish();
    throw err;
  }
}

describe('Per-request session & device ID memoization', () => {
  it('runs HMAC verification once per request across repeated extractVerifiedSession, getClientDeviceId, and isClientPermittedForFile calls', () => {
    const token = issueSession('10.0.0.50', 'dev_memo_unit_1');
    const req = {
      headers: {
        cookie: `airbridge_session=${token}`,
        'x-airbridge-simulated-peer': '1',
      },
      socket: { remoteAddress: '10.0.0.50' },
    };

    const mockTargeted = new Map();
    for (let i = 0; i < 200; i++) {
      mockTargeted.set(`folder/file_${i}.txt`, {
        recipientIds: i % 2 === 0 ? ['dev_memo_unit_1'] : ['dev_other'],
        maxDownloads: null,
        downloadCount: 0,
        expiresAt: null,
      });
    }
    const mockStateStore = {
      caseInsensitive: false,
      normalizeTargetedKey: (k) => k,
      getTargetedFile: (k) => mockTargeted.get(k) || null,
    };

    const { count } = withHmacCounter(() => {
      // First extractVerifiedSession triggers HMAC once
      const s1 = extractVerifiedSession(req);
      assert.equal(s1?.deviceId, 'dev_memo_unit_1');

      // Repeated extractVerifiedSession and getClientDeviceId calls reuse WeakMap cache
      for (let i = 0; i < 25; i++) {
        assert.equal(extractVerifiedSession(req), s1);
        assert.equal(getClientDeviceId(req), 'dev_memo_unit_1');
      }

      // Evaluating 200 targeted files on the same req executes zero additional HMAC verifications
      let permittedCount = 0;
      for (let i = 0; i < 200; i++) {
        const res = isClientPermittedForFile(
          req,
          mockStateStore,
          `folder/file_${i}.txt`,
        );
        if (res.permitted) permittedCount++;
      }
      assert.equal(permittedCount, 100);
    });

    assert.equal(
      count,
      1,
      `Expected exactly 1 HMAC verification for 200 targeted files on one req, got ${count}`,
    );

    // A separate request object must verify independently
    const req2 = {
      headers: {
        cookie: `airbridge_session=${token}`,
        'x-airbridge-simulated-peer': '1',
      },
      socket: { remoteAddress: '10.0.0.50' },
    };
    const { count: count2 } = withHmacCounter(() => {
      assert.equal(getClientDeviceId(req2), 'dev_memo_unit_1');
      assert.equal(getClientDeviceId(req2), 'dev_memo_unit_1');
    });
    assert.equal(
      count2,
      1,
      `Expected 1 HMAC verification for a distinct req object, got ${count2}`,
    );
  });

  it('memoizes device identity tokens and negative lookups per request', () => {
    const deviceToken = issueDeviceToken('dev_token_memo_1');
    const req = {
      headers: {
        'x-airbridge-device-token': deviceToken,
      },
      socket: { remoteAddress: '10.0.0.51' },
    };

    const { count } = withHmacCounter(() => {
      for (let i = 0; i < 50; i++) {
        assert.equal(
          extractVerifiedDeviceToken(req)?.deviceId,
          'dev_token_memo_1',
        );
        assert.equal(getClientDeviceId(req), 'dev_token_memo_1');
      }
    });
    assert.equal(
      count,
      1,
      `Expected 1 HMAC verification for device token across 50 calls, got ${count}`,
    );

    // Invalid token should also be cached as null per req so repeated checks don't re-hash
    const badReq = {
      headers: {
        cookie: 'airbridge_session=invalid.signature',
      },
      socket: { remoteAddress: '10.0.0.52' },
    };
    const { count: badCount } = withHmacCounter(() => {
      for (let i = 0; i < 20; i++) {
        assert.equal(getClientDeviceId(badReq), null);
      }
    });
    assert.equal(
      badCount,
      1,
      `Expected 1 HMAC verification for invalid session cookie, got ${badCount}`,
    );
  });

  it('invalidates cached device IDs after revokeDeviceSessions, rotateSessions, and setDeviceIdentitySecret', () => {
    const tokenA = issueSession('10.0.0.60', 'dev_revoke_target');
    const reqA = {
      headers: { cookie: `airbridge_session=${tokenA}` },
      socket: { remoteAddress: '10.0.0.60' },
    };
    assert.equal(getClientDeviceId(reqA), 'dev_revoke_target');

    revokeDeviceSessions('dev_revoke_target');
    assert.equal(
      getClientDeviceId(reqA),
      null,
      'Revoked device session must not return cached deviceId',
    );

    const tokenB = issueSession('10.0.0.61', 'dev_rotate_target');
    const reqB = {
      headers: { cookie: `airbridge_session=${tokenB}` },
      socket: { remoteAddress: '10.0.0.61' },
    };
    assert.equal(getClientDeviceId(reqB), 'dev_rotate_target');

    rotateSessions();
    assert.equal(
      getClientDeviceId(reqB),
      null,
      'Rotated session must not return cached deviceId',
    );

    const devToken = issueDeviceToken('dev_secret_rotate');
    const reqC = {
      headers: { 'x-airbridge-device-token': devToken },
      socket: { remoteAddress: '10.0.0.62' },
    };
    assert.equal(getClientDeviceId(reqC), 'dev_secret_rotate');

    const newSecret = crypto.randomBytes(32).toString('hex');
    setDeviceIdentitySecret(newSecret);
    assert.equal(
      getClientDeviceId(reqC),
      null,
      'Device token signed with old secret must not return cached deviceId',
    );
  });

  it('keeps HMAC verification to 1 per HTTP request across /api/files, /api/folder-manifest, and /api/download-folder while preserving 403 and zero sync walks', async () => {
    const { server, baseUrl } = await createServer();
    const targetedFolder = 'memo-targeted-folder';
    const untargetedFolder = 'memo-public-folder';
    const secretOnlyFolder = 'memo-secret-only';

    const origReaddirSync = fs.readdirSync;
    const origLstatSync = fs.lstatSync;
    let syncWalkCalls = 0;

    try {
      const targetedDir = path.join(UPLOADS_DIR, targetedFolder);
      const untargetedDir = path.join(UPLOADS_DIR, untargetedFolder);
      const secretDir = path.join(UPLOADS_DIR, secretOnlyFolder);
      fs.mkdirSync(targetedDir, { recursive: true });
      fs.mkdirSync(untargetedDir, { recursive: true });
      fs.mkdirSync(secretDir, { recursive: true });

      const peerA = 'dev_http_peer_a';
      const peerB = 'dev_http_peer_b';

      for (let i = 0; i < 150; i++) {
        const name = `t_${String(i).padStart(3, '0')}.txt`;
        fs.writeFileSync(path.join(targetedDir, name), `payload-${i}`);
        stateStore.setTargetedFile(`${targetedFolder}/${name}`, {
          recipientIds: i < 100 ? [peerA] : [peerB],
          maxDownloads: null,
          downloadCount: 0,
          expiresAt: null,
        });
      }
      for (let i = 0; i < 50; i++) {
        fs.writeFileSync(path.join(untargetedDir, `p_${i}.txt`), `public-${i}`);
      }
      fs.writeFileSync(path.join(secretDir, 'only-b.txt'), 'secret-for-b');
      stateStore.setTargetedFile(`${secretOnlyFolder}/only-b.txt`, {
        recipientIds: [peerB],
        maxDownloads: null,
        downloadCount: 0,
        expiresAt: null,
      });

      const tokenA = issueSession('127.0.0.1', peerA);
      const peerAHeaders = {
        'X-AirBridge-Simulated-Peer': '1',
        Cookie: `airbridge_session=${tokenA}`,
      };

      const uploadsRoot = path.resolve(UPLOADS_DIR);
      const uploadsPrefix = uploadsRoot + path.sep;
      fs.readdirSync = function spyReaddirSync(target, ...args) {
        const resolved = path.resolve(String(target));
        if (resolved === uploadsRoot || resolved.startsWith(uploadsPrefix))
          syncWalkCalls++;
        return origReaddirSync.call(this, target, ...args);
      };
      fs.lstatSync = function spyLstatSync(target, ...args) {
        if (path.resolve(String(target)).startsWith(uploadsPrefix))
          syncWalkCalls++;
        return origLstatSync.call(this, target, ...args);
      };

      // 1. GET /api/files
      const { value: filesJson, count: filesHmac } = await withHmacCounter(
        async () => {
          const res = await fetch(`${baseUrl}/api/files`, {
            headers: peerAHeaders,
          });
          assert.equal(res.status, 200);
          return res.json();
        },
      );
      assert.equal(
        filesHmac,
        1,
        `GET /api/files should run HMAC once per request, got ${filesHmac}`,
      );
      assert.equal(
        filesJson.files.find((f) => f.name === targetedFolder)?.fileCount,
        100,
      );
      assert.equal(
        filesJson.files.find((f) => f.name === untargetedFolder)?.fileCount,
        50,
      );
      assert.equal(
        filesJson.files.some((f) => f.name === secretOnlyFolder),
        false,
      );

      // 2. GET /api/folder-manifest/:folder
      const { value: manifestJson, count: manifestHmac } =
        await withHmacCounter(async () => {
          const res = await fetch(
            `${baseUrl}/api/folder-manifest/${targetedFolder}`,
            { headers: peerAHeaders },
          );
          assert.equal(res.status, 200);
          return res.json();
        });
      assert.equal(
        manifestHmac,
        1,
        `GET /api/folder-manifest/* should run HMAC once per request, got ${manifestHmac}`,
      );
      assert.equal(manifestJson.files.length, 100);

      // 3. GET /api/folder-manifest (vault root)
      const { value: rootManifestJson, count: rootManifestHmac } =
        await withHmacCounter(async () => {
          const res = await fetch(`${baseUrl}/api/folder-manifest`, {
            headers: peerAHeaders,
          });
          assert.equal(res.status, 200);
          return res.json();
        });
      assert.equal(
        rootManifestHmac,
        1,
        `GET /api/folder-manifest should run HMAC once per request, got ${rootManifestHmac}`,
      );
      assert.equal(rootManifestJson.files.length, 150);

      // 4. GET /api/download-folder/:folder (HEAD)
      const { count: dlFolderHmac } = await withHmacCounter(async () => {
        const res = await fetch(
          `${baseUrl}/api/download-folder/${targetedFolder}?compress=0`,
          {
            method: 'HEAD',
            headers: peerAHeaders,
          },
        );
        assert.equal(res.status, 200);
      });
      assert.equal(
        dlFolderHmac,
        1,
        `GET /api/download-folder/* should run HMAC once per request, got ${dlFolderHmac}`,
      );

      // 5. GET /api/download-zip (HEAD)
      const { count: dlZipHmac } = await withHmacCounter(async () => {
        const res = await fetch(`${baseUrl}/api/download-zip?compress=0`, {
          method: 'HEAD',
          headers: peerAHeaders,
        });
        assert.equal(res.status, 200);
      });
      assert.equal(
        dlZipHmac,
        1,
        `GET /api/download-zip should run HMAC once per request, got ${dlZipHmac}`,
      );

      // 6. HTTP 403 preserved when all folder files are excluded
      const forbiddenManifest = await fetch(
        `${baseUrl}/api/folder-manifest/${secretOnlyFolder}`,
        {
          headers: peerAHeaders,
        },
      );
      assert.equal(forbiddenManifest.status, 403);

      const forbiddenZip = await fetch(
        `${baseUrl}/api/download-folder/${secretOnlyFolder}?compress=0`,
        {
          headers: peerAHeaders,
        },
      );
      assert.equal(forbiddenZip.status, 403);

      assert.equal(
        syncWalkCalls,
        0,
        `Expected 0 sync fs.readdirSync/lstatSync calls across all routes, got ${syncWalkCalls}`,
      );
    } finally {
      fs.readdirSync = origReaddirSync;
      fs.lstatSync = origLstatSync;
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
