const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-resume-lease-test-'),
);
const UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_UPLOADS_DIR = UPLOADS_DIR;
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');
// Short 80ms active grant TTL so tests can deterministically verify >5min pause renewal
process.env.AIRBRIDGE_DOWNLOAD_GRANT_TTL_MS = '80';
process.env.AIRBRIDGE_DOWNLOAD_RESUME_LEASE_TTL_MS = '60000';

const { app, stateStore } = require('../index');
const { issueDeviceToken } = require('../middleware/auth');

after(async () => {
  try {
    await stateStore?.flush?.();
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

async function withServer(fn) {
  const testServer = http.createServer(app);
  await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));
  const { port } = testServer.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await fn(baseUrl);
  } finally {
    testServer.closeAllConnections?.();
    await new Promise((resolve) => testServer.close(resolve));
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('Targeted download resume lease token renewal', () => {
  it('renews a maxDownloads: 1 grant past DOWNLOAD_GRANT_TTL_MS when X-AirBridge-Resume-Token and SHA-256 match', async () => {
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
    const filename = 'quota-resume-movie.bin';
    const filePath = path.join(UPLOADS_DIR, filename);
    fs.writeFileSync(filePath, 'AAAABBBBCCCCDDDD', 'utf8');

    stateStore.setTargetedFile(filename, {
      recipientIds: ['dev_alice'],
      maxDownloads: 1,
      downloadCount: 0,
      expiresAt: Date.now() + 60_000,
    });

    const aliceToken = issueDeviceToken('dev_alice');

    await withServer(async (baseUrl) => {
      // 1. First range consumes 1 credit and returns X-AirBridge-Resume-Token
      const r1 = await fetch(`${baseUrl}/api/files-ranged/${filename}`, {
        headers: {
          'x-airbridge-device-token': aliceToken,
          'x-airbridge-simulated-peer': 'true',
          'x-request-content-sha256': '1',
          Range: 'bytes=0-3',
        },
      });
      assert.equal(r1.status, 206);
      assert.equal(await r1.text(), 'AAAA');
      const resumeToken = r1.headers.get('x-airbridge-resume-token');
      assert.ok(resumeToken && resumeToken.length >= 16);
      assert.equal(stateStore.getTargetedFile(filename).downloadCount, 1);

      // 2. Wait past the active grant TTL (simulating >5 minute pause)
      await sleep(120);

      // 3. Without the resume token, an expired grant returns 403
      const rNoToken = await fetch(`${baseUrl}/api/files-ranged/${filename}`, {
        headers: {
          'x-airbridge-device-token': aliceToken,
          'x-airbridge-simulated-peer': 'true',
          'x-request-content-sha256': '1',
          Range: 'bytes=4-7',
        },
      });
      assert.equal(rNoToken.status, 403);

      // 4. With the valid resume token and unchanged file SHA-256, resume succeeds with 206 and still uses 1 credit
      const r2 = await fetch(`${baseUrl}/api/files-ranged/${filename}`, {
        headers: {
          'x-airbridge-device-token': aliceToken,
          'x-airbridge-simulated-peer': 'true',
          'x-request-content-sha256': '1',
          'x-airbridge-resume-token': resumeToken,
          Range: 'bytes=4-7',
        },
      });
      assert.equal(r2.status, 206);
      assert.equal(await r2.text(), 'BBBB');
      assert.equal(stateStore.getTargetedFile(filename).downloadCount, 1);

      // 5. Repeating an already-served range still returns 403
      const rDup = await fetch(`${baseUrl}/api/files-ranged/${filename}`, {
        headers: {
          'x-airbridge-device-token': aliceToken,
          'x-airbridge-simulated-peer': 'true',
          'x-request-content-sha256': '1',
          'x-airbridge-resume-token': resumeToken,
          Range: 'bytes=0-3',
        },
      });
      assert.equal(rDup.status, 403);

      // 6. Wait past active TTL again and modify the source file on disk -> resume token must be rejected
      await sleep(120);
      fs.writeFileSync(filePath, 'XXXXYYYYZZZZWWWW', 'utf8');
      const rChanged = await fetch(`${baseUrl}/api/files-ranged/${filename}`, {
        headers: {
          'x-airbridge-device-token': aliceToken,
          'x-airbridge-simulated-peer': 'true',
          'x-request-content-sha256': '1',
          'x-airbridge-resume-token': resumeToken,
          Range: 'bytes=8-11',
        },
      });
      assert.equal(rChanged.status, 403);
    });
  });

  it('allows and exposes X-AirBridge-Resume-Token via CORS headers', async () => {
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
    const filename = 'cors-resume-check.txt';
    fs.writeFileSync(path.join(UPLOADS_DIR, filename), '0123456789', 'utf8');

    await withServer(async (baseUrl) => {
      const preflight = await fetch(`${baseUrl}/api/files-ranged/${filename}`, {
        method: 'OPTIONS',
        headers: {
          Origin: baseUrl,
          'Access-Control-Request-Method': 'GET',
          'Access-Control-Request-Headers': 'Range, X-AirBridge-Resume-Token',
        },
      });
      const allowed = (
        preflight.headers.get('access-control-allow-headers') || ''
      ).toLowerCase();
      assert.ok(
        allowed.includes('x-airbridge-resume-token'),
        `Expected x-airbridge-resume-token in ${allowed}`,
      );

      const res = await fetch(`${baseUrl}/api/files-ranged/${filename}`, {
        headers: {
          Origin: baseUrl,
          Range: 'bytes=0-3',
        },
      });
      const exposed = (
        res.headers.get('access-control-expose-headers') || ''
      ).toLowerCase();
      assert.ok(
        exposed.includes('x-airbridge-resume-token'),
        `Expected x-airbridge-resume-token in ${exposed}`,
      );
    });
  });

  it('rejects concurrent overlapping ranges while in-flight, rolls back aborted streams without touching committed ranges, and coalesces completed streams', async () => {
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
    const filename = 'inflight-rollback-coalesce.bin';
    const filePath = path.join(UPLOADS_DIR, filename);
    // 16 MiB file ensures TCP backpressure holds the server read stream open when client pauses
    const totalSize = 16 * 1024 * 1024;
    fs.writeFileSync(filePath, Buffer.alloc(totalSize, 0x41));

    stateStore.setTargetedFile(filename, {
      recipientIds: ['dev_bob'],
      maxDownloads: 1,
      downloadCount: 0,
      expiresAt: Date.now() + 60_000,
    });

    const bobToken = issueDeviceToken('dev_bob');

    await withServer(async (baseUrl) => {
      // 1. Complete an initial committed range [0, 3]
      const r1 = await fetch(`${baseUrl}/api/files-ranged/${filename}`, {
        headers: {
          'x-airbridge-device-token': bobToken,
          'x-airbridge-simulated-peer': 'true',
          'x-request-content-sha256': '1',
          Range: 'bytes=0-3',
        },
      });
      assert.equal(r1.status, 206);
      assert.equal((await r1.arrayBuffer()).byteLength, 4);
      const resumeToken = r1.headers.get('x-airbridge-resume-token');
      assert.ok(resumeToken);
      assert.equal(stateStore.getTargetedFile(filename).downloadCount, 1);

      // 2. Start a large adjacent range [4, totalSize - 1] and pause reading so it stays in-flight
      const { req: inFlightReq, res: inFlightRes } = await new Promise(
        (resolve, reject) => {
          const req = http.get(
            `${baseUrl}/api/files-ranged/${filename}`,
            {
              headers: {
                'x-airbridge-device-token': bobToken,
                'x-airbridge-simulated-peer': 'true',
                'x-airbridge-resume-token': resumeToken,
                Range: `bytes=4-${totalSize - 1}`,
              },
            },
            (res) => {
              res.pause();
              resolve({ req, res });
            },
          );
          req.on('error', reject);
        },
      );
      assert.equal(inFlightRes.statusCode, 206);

      // 3. While [4, totalSize - 1] is in-flight, an overlapping request must be rejected with 403
      const rOverlap = await fetch(`${baseUrl}/api/files-ranged/${filename}`, {
        headers: {
          'x-airbridge-device-token': bobToken,
          'x-airbridge-simulated-peer': 'true',
          'x-airbridge-resume-token': resumeToken,
          Range: 'bytes=4-1023',
        },
      });
      assert.equal(rOverlap.status, 403);

      // 4. Abort the in-flight stream mid-transfer
      const closedPromise = new Promise((resolve) => {
        inFlightRes.once('close', resolve);
        inFlightReq.once('close', resolve);
      });
      inFlightReq.destroy();
      await closedPromise;
      // Allow server-side res 'close' handler to release the in-flight reservation
      await sleep(50);

      // 5. Previously committed range [0, 3] must remain committed (403 on retry)
      const rCommittedDup = await fetch(
        `${baseUrl}/api/files-ranged/${filename}`,
        {
          headers: {
            'x-airbridge-device-token': bobToken,
            'x-airbridge-simulated-peer': 'true',
            'x-airbridge-resume-token': resumeToken,
            Range: 'bytes=0-3',
          },
        },
      );
      assert.equal(rCommittedDup.status, 403);

      // 6. Retrying a subrange of the aborted stream [4, 7] succeeds with 206 using the same 1 credit
      const rRetry = await fetch(`${baseUrl}/api/files-ranged/${filename}`, {
        headers: {
          'x-airbridge-device-token': bobToken,
          'x-airbridge-simulated-peer': 'true',
          'x-airbridge-resume-token': resumeToken,
          Range: 'bytes=4-7',
        },
      });
      assert.equal(rRetry.status, 206);
      assert.equal((await rRetry.arrayBuffer()).byteLength, 4);
      assert.equal(stateStore.getTargetedFile(filename).downloadCount, 1);

      // 7. [0, 3] and [4, 7] have committed and coalesced -> cross-boundary overlap [2, 5] returns 403
      const rCrossBoundary = await fetch(
        `${baseUrl}/api/files-ranged/${filename}`,
        {
          headers: {
            'x-airbridge-device-token': bobToken,
            'x-airbridge-simulated-peer': 'true',
            'x-airbridge-resume-token': resumeToken,
            Range: 'bytes=2-5',
          },
        },
      );
      assert.equal(rCrossBoundary.status, 403);
    });
  });
});
