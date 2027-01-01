const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { WebSocket } = require('ws');
const { StateStore } = require('../lib/stateStore');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-dev-token-test-'),
);

after(() => {
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function canBindAltLoopback(port) {
  return new Promise((resolve) => {
    const probe = net.connect({
      host: '127.0.0.1',
      port,
      localAddress: '127.0.0.2',
    });
    probe.once('connect', () => {
      probe.destroy();
      resolve(true);
    });
    probe.once('error', () => {
      probe.destroy();
      resolve(false);
    });
  });
}

function httpRequest({
  port,
  localAddress = '127.0.0.1',
  reqPath,
  method = 'GET',
  headers = {},
  body = null,
}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        localAddress,
        path: reqPath,
        method,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function startChildServer({ dataDir, uploadsDir, port }) {
  const serverEntry = path.resolve(__dirname, '..', 'index.js');
  const child = spawn(process.execPath, [serverEntry], {
    env: {
      ...process.env,
      PORT: String(port),
      AIRBRIDGE_DATA_DIR: dataDir,
      AIRBRIDGE_UPLOADS_DIR: uploadsDir,
      AUTO_OPEN: 'false',
      DISABLE_HTTPS: '1',
      NODE_ENV: 'test',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const startDeadline = Date.now() + 10000;
  while (Date.now() < startDeadline) {
    if (child.exitCode !== null) {
      throw new Error(`Child server exited early with code ${child.exitCode}`);
    }
    try {
      const res = await httpRequest({ port, reqPath: '/api/info' });
      if (res.status === 200) {
        return child;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  child.kill('SIGKILL');
  throw new Error('Timed out waiting for child AirBridge server to start');
}

async function stopChildServer(child) {
  if (!child || child.exitCode !== null) return;
  await new Promise((resolve) => {
    const killTimer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {}
      resolve();
    }, 4000);
    child.once('exit', () => {
      clearTimeout(killTimer);
      resolve();
    });
    try {
      child.kill('SIGTERM');
    } catch {
      clearTimeout(killTimer);
      resolve();
    }
  });
}

function extractDeviceCookie(setCookieHeader) {
  const list = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : setCookieHeader
      ? [setCookieHeader]
      : [];
  const match = list.find((c) => c.startsWith('airbridge_device='));
  return match || null;
}

describe('Cryptographic Device Identity Tokens for Targeted Access', () => {
  it('persists a 32-byte deviceIdentitySecret in StateStore with 0o600 permissions and never exposes it on getState()', () => {
    const dir = path.join(TEST_ROOT_DIR, 'state-secret');
    const store1 = new StateStore({ appDataDir: dir });
    const secret1 = store1.getDeviceIdentitySecret();

    assert.equal(typeof secret1, 'string');
    assert.match(secret1, /^[0-9a-f]{64}$/i);
    assert.equal('deviceIdentitySecret' in store1.getState(), false);
    assert.equal(fs.existsSync(store1.stateFilePath), true);

    if (process.platform !== 'win32') {
      const mode = fs.statSync(store1.stateFilePath).mode & 0o777;
      assert.equal(mode, 0o600);
    }

    // Reloading StateStore from the same directory preserves the exact HMAC key
    const store2 = new StateStore({ appDataDir: dir });
    assert.equal(store2.getDeviceIdentitySecret(), secret1);
  });

  it('blocks targeted file spoofing after 1,005 WebSocket registrations and across server restarts while preserving legitimate access', async () => {
    const dataDir = path.join(TEST_ROOT_DIR, 'e2e-data');
    const uploadsDir = path.join(TEST_ROOT_DIR, 'e2e-uploads');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(uploadsDir, { recursive: true });

    const port1 = await getFreePort();
    let child = await startChildServer({ dataDir, uploadsDir, port: port1 });

    try {
      const altLoopback = await canBindAltLoopback(port1);
      const peerBIp = altLoopback ? '127.0.0.2' : '127.0.0.1';

      // 1. Peer A connects to /api/info and receives a signed HttpOnly, SameSite=Strict device cookie
      const infoRes = await httpRequest({
        port: port1,
        localAddress: '127.0.0.1',
        reqPath: '/api/info',
        headers: { 'x-airbridge-simulated-peer': '1' },
      });
      assert.equal(infoRes.status, 200);
      const infoData = JSON.parse(infoRes.body);
      const rawDeviceCookie = extractDeviceCookie(
        infoRes.headers['set-cookie'],
      );
      assert.ok(rawDeviceCookie, 'Expected airbridge_device Set-Cookie header');
      assert.match(rawDeviceCookie, /HttpOnly/i);
      assert.match(rawDeviceCookie, /SameSite=Strict/i);
      assert.ok(infoData.deviceId && infoData.deviceId.startsWith('dev_'));
      assert.ok(infoData.deviceToken);

      // Verify persisted HMAC key is never exposed in /api/info
      const persistedState = JSON.parse(
        fs.readFileSync(path.join(dataDir, '.airbridge_state.json'), 'utf8'),
      );
      assert.match(persistedState.deviceIdentitySecret, /^[0-9a-f]{64}$/i);
      assert.equal(
        infoRes.body.includes(persistedState.deviceIdentitySecret),
        false,
      );

      const peerACookiePair = rawDeviceCookie.split(';')[0];
      const peerAId = infoData.deviceId;

      // 2. Peer A connects via WebSocket with its signed cookie (even if ?id= tries to claim another ID, server binds to verified deviceId)
      const peerAWs = await new Promise((resolve, reject) => {
        const sock = new WebSocket(
          `ws://127.0.0.1:${port1}/ws?id=spoofed_query_id&name=PeerA`,
          {
            localAddress: '127.0.0.1',
            headers: {
              'x-airbridge-simulated-peer': '1',
              cookie: peerACookiePair,
            },
          },
        );
        sock.on('message', (raw) => {
          const text = raw.toString();
          assert.equal(
            text.includes(persistedState.deviceIdentitySecret),
            false,
          );
          assert.equal(text.includes(infoData.deviceToken), false);
          const msg = JSON.parse(text);
          if (msg.type === 'init') {
            assert.equal(msg.clientId, peerAId);
            resolve(sock);
          }
        });
        sock.on('error', reject);
      });

      // Upload canary_evict.txt targeted to Peer A and canary_restart.txt targeted to Peer A
      const uploadTargeted = async (port, filename, content, recipients) => {
        const form = new FormData();
        form.append('recipients', JSON.stringify(recipients));
        form.append('files', new Blob([content]), filename);
        const res = await fetch(`http://127.0.0.1:${port}/api/upload`, {
          method: 'POST',
          headers: {
            'x-airbridge-simulated-peer': '1',
            cookie: peerACookiePair,
          },
          body: form,
        });
        assert.equal(res.status, 200);
      };

      await uploadTargeted(port1, 'canary_evict.txt', 'secret-evict-payload', [
        peerAId,
      ]);
      await uploadTargeted(
        port1,
        'canary_restart.txt',
        'secret-restart-payload',
        [peerAId],
      );

      // Disconnect Peer A
      await new Promise((resolve) => {
        peerAWs.once('close', resolve);
        peerAWs.close();
      });

      // 3. Peer B opens and closes 1,005 WebSocket connections with ?id=evict_0..evict_1004
      //    (batched concurrently in small chunks for speed while staying under MAX_WS_PER_IP=25).
      //    Per-IP registration rate limiting may throttle excess distinct deviceId registrations with HTTP 429.
      const BATCH_SIZE = 15;
      let rateLimitedCount = 0;
      for (let start = 0; start < 1005; start += BATCH_SIZE) {
        const end = Math.min(1005, start + BATCH_SIZE);
        const batch = [];
        for (let i = start; i < end; i++) {
          batch.push(
            new Promise((resolve, reject) => {
              const ws = new WebSocket(
                `ws://127.0.0.1:${port1}/ws?id=evict_${i}`,
                {
                  localAddress: peerBIp,
                  headers: { 'x-airbridge-simulated-peer': '1' },
                },
              );
              ws.once('unexpected-response', (_req, res) => {
                res.resume();
                if (res.statusCode === 429) {
                  rateLimitedCount++;
                  resolve();
                } else {
                  reject(
                    new Error(
                      `Unexpected WebSocket upgrade status: ${res.statusCode}`,
                    ),
                  );
                }
              });
              ws.once('open', () => ws.close());
              ws.once('close', () => resolve());
              ws.once('error', reject);
            }),
          );
        }
        await Promise.all(batch);
      }
      assert.ok(
        rateLimitedCount > 0,
        'Expected per-IP WebSocket deviceId registration rate limit (HTTP 429) to throttle churn',
      );

      // 4. After 1,005 WS registrations, Peer B sending unsigned x-airbridge-device-id MUST receive HTTP 403
      const evictSpoofGet = await httpRequest({
        port: port1,
        localAddress: peerBIp,
        reqPath: '/api/files/canary_evict.txt',
        headers: {
          'x-airbridge-simulated-peer': '1',
          'x-airbridge-device-id': peerAId,
        },
      });
      assert.equal(evictSpoofGet.status, 403);

      const evictSpoofDel = await httpRequest({
        port: port1,
        localAddress: peerBIp,
        reqPath: '/api/files/canary_evict.txt',
        method: 'DELETE',
        headers: {
          'x-airbridge-simulated-peer': '1',
          'x-airbridge-device-id': peerAId,
        },
      });
      assert.equal(evictSpoofDel.status, 403);

      // Legitimate Peer A can still download canary_evict.txt using its signed cookie
      const peerAEvictGet = await httpRequest({
        port: port1,
        localAddress: '127.0.0.1',
        reqPath: '/api/files/canary_evict.txt',
        headers: {
          'x-airbridge-simulated-peer': '1',
          cookie: peerACookiePair,
        },
      });
      assert.equal(peerAEvictGet.status, 200);
      assert.equal(peerAEvictGet.body, 'secret-evict-payload');

      // 5. Restart the server preserving .airbridge_state.json and uploads
      await stopChildServer(child);
      const port2 = await getFreePort();
      child = await startChildServer({ dataDir, uploadsDir, port: port2 });

      // After restart, Peer B sending unsigned x-airbridge-device-id MUST receive HTTP 403
      const restartSpoofGet = await httpRequest({
        port: port2,
        localAddress: peerBIp,
        reqPath: '/api/files/canary_restart.txt',
        headers: {
          'x-airbridge-simulated-peer': '1',
          'x-airbridge-device-id': peerAId,
        },
      });
      assert.equal(restartSpoofGet.status, 403);

      // Peer B also cannot mint a session for Peer A's deviceId via /api/office/verify-pin
      const hijackVerify = await httpRequest({
        port: port2,
        localAddress: peerBIp,
        reqPath: '/api/office/verify-pin',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': '1',
          'x-airbridge-device-id': peerAId,
        },
        body: JSON.stringify({
          pin: '',
          deviceId: peerAId,
          deviceName: 'Attacker',
        }),
      });
      if (hijackVerify.status === 200) {
        const hijackData = JSON.parse(hijackVerify.body);
        assert.notEqual(hijackData.deviceId, peerAId);
        const hijackGet = await httpRequest({
          port: port2,
          localAddress: peerBIp,
          reqPath: '/api/files/canary_restart.txt',
          headers: {
            'x-airbridge-simulated-peer': '1',
            authorization: `Bearer ${hijackData.token}`,
          },
        });
        assert.equal(hijackGet.status, 403);
      } else {
        assert.equal(hijackVerify.status, 403);
      }

      // 6. Legitimate Peer A retains list, download, and delete access after server restart with its signed cookie (no PIN needed)
      const peerAList = await httpRequest({
        port: port2,
        localAddress: '127.0.0.1',
        reqPath: '/api/files',
        headers: {
          'x-airbridge-simulated-peer': '1',
          cookie: peerACookiePair,
        },
      });
      assert.equal(peerAList.status, 200);
      const listData = JSON.parse(peerAList.body);
      assert.equal(
        listData.files.some((f) => f.name === 'canary_restart.txt'),
        true,
      );

      const peerARestartGet = await httpRequest({
        port: port2,
        localAddress: '127.0.0.1',
        reqPath: '/api/files/canary_restart.txt',
        headers: {
          'x-airbridge-simulated-peer': '1',
          cookie: peerACookiePair,
        },
      });
      assert.equal(peerARestartGet.status, 200);
      assert.equal(peerARestartGet.body, 'secret-restart-payload');

      const peerARestartDel = await httpRequest({
        port: port2,
        localAddress: '127.0.0.1',
        reqPath: '/api/files/canary_restart.txt',
        method: 'DELETE',
        headers: {
          'x-airbridge-simulated-peer': '1',
          cookie: peerACookiePair,
        },
      });
      assert.equal(peerARestartDel.status, 200);
    } finally {
      await stopChildServer(child);
    }
  });
});
