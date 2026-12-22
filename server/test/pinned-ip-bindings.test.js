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
const {
  bindDeviceRegistryStateStore,
  registerActiveDeviceIp,
  unregisterActiveDeviceIp,
  isDeviceIdBoundToOtherIp,
  getClientDeviceId,
  isClientPermittedForFile,
  issueDeviceToken,
  checkAndRecordDeviceRegistrationRate,
  resetDeviceRegistrationRateLimit,
} = require('../middleware/auth');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-pinned-ip-test-'),
);

after(() => {
  bindDeviceRegistryStateStore(null);
  resetDeviceRegistrationRateLimit();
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

async function startChildServer({ dataDir, uploadsDir, port, extraEnv = {} }) {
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
      ...extraEnv,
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
  return match ? match.split(';')[0] : null;
}

describe('Persist and Pin IP Bindings for Targeted Recipients', () => {
  it('persists knownDeviceIps in StateStore with 0o600 permissions, bounds entries, and hydrates on init', async () => {
    const dir = path.join(TEST_ROOT_DIR, 'state-persist');
    const store1 = new StateStore({ appDataDir: dir });

    store1.setTargetedFile('pinned_doc.txt', {
      recipientIds: ['dev_pinned_alpha'],
      maxDownloads: 3,
      downloadCount: 0,
      expiresAt: Date.now() + 60000,
    });
    store1.setKnownDeviceIp('dev_pinned_alpha', '::ffff:192.168.10.5');

    // Fill beyond the 1,000-entry persistence cap; pinned recipient must survive
    for (let i = 0; i < 1010; i++) {
      store1.setKnownDeviceIp(
        `dev_churn_${i}`,
        `10.1.${Math.floor(i / 250)}.${(i % 250) + 1}`,
      );
    }

    await store1.save();

    if (process.platform !== 'win32') {
      const mode = fs.statSync(store1.stateFilePath).mode & 0o777;
      assert.equal(mode, 0o600);
    }

    const raw = JSON.parse(fs.readFileSync(store1.stateFilePath, 'utf8'));
    assert.ok(Array.isArray(raw.knownDeviceIps));
    assert.ok(raw.knownDeviceIps.length <= 1000);
    const pinnedEntry = raw.knownDeviceIps.find(
      ([id]) => id === 'dev_pinned_alpha',
    );
    assert.deepEqual(pinnedEntry, ['dev_pinned_alpha', ['192.168.10.5']]);

    // Hydrate into a fresh StateStore instance
    const store2 = new StateStore({ appDataDir: dir });
    const hydratedIps = store2.getKnownDeviceIps().get('dev_pinned_alpha');
    assert.ok(hydratedIps instanceof Set);
    assert.equal(hydratedIps.has('192.168.10.5'), true);
  });

  it('skips pinned targeted recipients during registerActiveDeviceIp FIFO eviction across 1,005+ registrations', () => {
    const dir = path.join(TEST_ROOT_DIR, 'pin-eviction');
    const store = new StateStore({ appDataDir: dir });
    bindDeviceRegistryStateStore(store);

    const pinnedId = 'dev_pinned_recipient_fifo';
    const unpinnedId = 'dev_unpinned_fifo_victim';

    store.setTargetedFile('secret_fifo.txt', {
      recipientIds: [pinnedId],
      maxDownloads: 5,
      downloadCount: 0,
      expiresAt: Date.now() + 60000,
    });

    assert.equal(registerActiveDeviceIp(pinnedId, '192.168.77.10'), true);
    unregisterActiveDeviceIp(pinnedId, '192.168.77.10');

    assert.equal(registerActiveDeviceIp(unpinnedId, '192.168.77.11'), true);
    unregisterActiveDeviceIp(unpinnedId, '192.168.77.11');

    // Churn 1,005 distinct device registrations
    for (let i = 0; i < 1005; i++) {
      const churnId = `dev_fifo_churn_${i}`;
      assert.equal(registerActiveDeviceIp(churnId, '192.168.77.99'), true);
      unregisterActiveDeviceIp(churnId, '192.168.77.99');
    }

    // Pinned targeted recipient must NEVER be evicted
    assert.equal(isDeviceIdBoundToOtherIp(pinnedId, '192.168.77.20'), true);
    assert.equal(registerActiveDeviceIp(pinnedId, '192.168.77.20'), false);
    assert.equal(isDeviceIdBoundToOtherIp(pinnedId, '192.168.77.10'), false);

    // Unpinned offline device was evicted by FIFO
    assert.equal(isDeviceIdBoundToOtherIp(unpinnedId, '192.168.77.20'), false);

    // Deleting the targeted file prunes the offline recipient's stale unreferenced binding
    assert.equal(store.removeTargetedFile('secret_fifo.txt'), true);
    assert.equal(isDeviceIdBoundToOtherIp(pinnedId, '192.168.77.20'), false);
    assert.equal(store.getKnownDeviceIps().has(pinnedId), false);
  });

  it('prunes stale unreferenced bindings on expiry while preserving bindings referenced by another file or active socket', () => {
    const dir = path.join(TEST_ROOT_DIR, 'prune-expiry');
    const store = new StateStore({ appDataDir: dir });
    bindDeviceRegistryStateStore(store);

    const expiredOnlyId = 'dev_expired_only';
    const sharedRecipientId = 'dev_shared_recipient';
    const onlineRecipientId = 'dev_online_recipient';

    store.setTargetedFile('expired.txt', {
      recipientIds: [expiredOnlyId, sharedRecipientId],
      expiresAt: Date.now() - 1000,
    });
    store.setTargetedFile('still_active.txt', {
      recipientIds: [sharedRecipientId],
      expiresAt: Date.now() + 60000,
    });
    store.setTargetedFile('online_deleted.txt', {
      recipientIds: [onlineRecipientId],
      expiresAt: Date.now() + 60000,
    });

    registerActiveDeviceIp(expiredOnlyId, '10.20.0.1');
    unregisterActiveDeviceIp(expiredOnlyId, '10.20.0.1');
    registerActiveDeviceIp(sharedRecipientId, '10.20.0.2');
    unregisterActiveDeviceIp(sharedRecipientId, '10.20.0.2');
    registerActiveDeviceIp(onlineRecipientId, '10.20.0.3');

    const prunedCount = store.pruneExpiredTargetedFiles();
    assert.equal(prunedCount, 1);

    // expiredOnlyId was unreferenced & offline -> pruned
    assert.equal(isDeviceIdBoundToOtherIp(expiredOnlyId, '10.20.0.99'), false);
    assert.equal(store.getKnownDeviceIps().has(expiredOnlyId), false);

    // sharedRecipientId is still referenced by still_active.txt -> kept
    assert.equal(
      isDeviceIdBoundToOtherIp(sharedRecipientId, '10.20.0.99'),
      true,
    );
    assert.equal(store.getKnownDeviceIps().has(sharedRecipientId), true);

    // onlineRecipientId is still online in activeDeviceIps -> stays bound in memory even after file removal
    store.removeTargetedFile('online_deleted.txt');
    assert.equal(
      isDeviceIdBoundToOtherIp(onlineRecipientId, '10.20.0.99'),
      true,
    );
    unregisterActiveDeviceIp(onlineRecipientId, '10.20.0.3');
  });

  it('fails closed in getClientDeviceId and isClientPermittedForFile when a non-host peer claims a deviceId bound to another IP', () => {
    const dir = path.join(TEST_ROOT_DIR, 'fail-closed');
    const store = new StateStore({ appDataDir: dir });
    bindDeviceRegistryStateStore(store);

    const recipientId = 'dev_bound_fail_closed';
    store.setTargetedFile('confidential.txt', {
      recipientIds: [recipientId],
      expiresAt: Date.now() + 60000,
    });

    registerActiveDeviceIp(recipientId, '10.30.0.10');
    unregisterActiveDeviceIp(recipientId, '10.30.0.10');

    const recipientToken = issueDeviceToken(recipientId);

    // Same IP with signed token is permitted
    const legitReq = {
      socket: { remoteAddress: '10.30.0.10' },
      headers: {
        'x-airbridge-simulated-peer': '1',
        'x-airbridge-device-token': recipientToken,
      },
      query: {},
    };
    assert.equal(getClientDeviceId(legitReq), recipientId);
    assert.equal(
      isClientPermittedForFile(legitReq, store, 'confidential.txt').permitted,
      true,
    );

    // Different IP even WITH the signed token fails closed
    const stolenTokenReq = {
      socket: { remoteAddress: '10.30.0.20' },
      headers: {
        'x-airbridge-simulated-peer': '1',
        'x-airbridge-device-token': recipientToken,
      },
      query: {},
    };
    assert.equal(getClientDeviceId(stolenTokenReq), null);
    assert.equal(
      isClientPermittedForFile(stolenTokenReq, store, 'confidential.txt')
        .permitted,
      false,
    );

    // Unsigned header from an unbound IP also fails closed
    const unsignedReq = {
      socket: { remoteAddress: '10.30.0.30' },
      headers: {
        'x-airbridge-simulated-peer': '1',
        'x-airbridge-device-id': recipientId,
      },
      query: {},
    };
    assert.equal(getClientDeviceId(unsignedReq), null);
    assert.equal(
      isClientPermittedForFile(unsignedReq, store, 'confidential.txt')
        .permitted,
      false,
    );

    store.removeTargetedFile('confidential.txt');
  });

  it('enforces per-IP sliding-window rate limit on new deviceId registrations while allowing bound reconnects', () => {
    const prevMax = process.env.AIRBRIDGE_MAX_WS_NEW_DEVICES_PER_IP;
    const prevWin = process.env.AIRBRIDGE_WS_DEVICE_REG_WINDOW_MS;
    process.env.AIRBRIDGE_MAX_WS_NEW_DEVICES_PER_IP = '3';
    process.env.AIRBRIDGE_WS_DEVICE_REG_WINDOW_MS = '10000';
    resetDeviceRegistrationRateLimit('10.40.0.5');

    try {
      const now = 1_000_000;
      assert.equal(
        checkAndRecordDeviceRegistrationRate('10.40.0.5', null, now).allowed,
        true,
      );
      assert.equal(
        checkAndRecordDeviceRegistrationRate('10.40.0.5', null, now + 100)
          .allowed,
        true,
      );
      assert.equal(
        checkAndRecordDeviceRegistrationRate('10.40.0.5', null, now + 200)
          .allowed,
        true,
      );

      // 4th new registration in the same window is throttled
      const blocked = checkAndRecordDeviceRegistrationRate(
        '10.40.0.5',
        null,
        now + 300,
      );
      assert.equal(blocked.allowed, false);
      assert.ok(blocked.retryAfterSeconds >= 1);

      // Existing bound (ip, deviceId) reconnect is still allowed without consuming budget
      registerActiveDeviceIp('dev_existing_reconnect', '10.40.0.5');
      assert.equal(
        checkAndRecordDeviceRegistrationRate(
          '10.40.0.5',
          'dev_existing_reconnect',
          now + 400,
        ).allowed,
        true,
      );
      unregisterActiveDeviceIp('dev_existing_reconnect', '10.40.0.5');

      // Once the sliding window expires, new registrations are allowed again
      assert.equal(
        checkAndRecordDeviceRegistrationRate('10.40.0.5', null, now + 10_500)
          .allowed,
        true,
      );
    } finally {
      if (prevMax === undefined)
        delete process.env.AIRBRIDGE_MAX_WS_NEW_DEVICES_PER_IP;
      else process.env.AIRBRIDGE_MAX_WS_NEW_DEVICES_PER_IP = prevMax;
      if (prevWin === undefined)
        delete process.env.AIRBRIDGE_WS_DEVICE_REG_WINDOW_MS;
      else process.env.AIRBRIDGE_WS_DEVICE_REG_WINDOW_MS = prevWin;
      resetDeviceRegistrationRateLimit('10.40.0.5');
    }
  });

  it('blocks targeted file spoofing after 1,005 WS registrations (with eviction pressure) and across server restarts', async () => {
    const dataDir = path.join(TEST_ROOT_DIR, 'e2e-pin-data');
    const uploadsDir = path.join(TEST_ROOT_DIR, 'e2e-pin-uploads');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(uploadsDir, { recursive: true });

    const port1 = await getFreePort();
    // Raise WS registration rate limit in this child server to specifically exercise 1,005 full WS registrations + FIFO pinning
    let child = await startChildServer({
      dataDir,
      uploadsDir,
      port: port1,
      extraEnv: { AIRBRIDGE_MAX_WS_NEW_DEVICES_PER_IP: '2000' },
    });

    try {
      const altLoopback = await canBindAltLoopback(port1);
      const peerBIp = altLoopback ? '127.0.0.2' : '127.0.0.1';

      // 1. Peer A obtains device identity and connects via WS
      const infoRes = await httpRequest({
        port: port1,
        localAddress: '127.0.0.1',
        reqPath: '/api/info',
        headers: { 'x-airbridge-simulated-peer': '1' },
      });
      assert.equal(infoRes.status, 200);
      const infoData = JSON.parse(infoRes.body);
      const peerACookie = extractDeviceCookie(infoRes.headers['set-cookie']);
      const peerAId = infoData.deviceId;
      assert.ok(peerACookie && peerAId);

      const peerAWs = await new Promise((resolve, reject) => {
        const sock = new WebSocket(
          `ws://127.0.0.1:${port1}/ws?id=${peerAId}&name=PeerA`,
          {
            localAddress: '127.0.0.1',
            headers: { 'x-airbridge-simulated-peer': '1', cookie: peerACookie },
          },
        );
        sock.on('message', (raw) => {
          const msg = JSON.parse(raw.toString());
          if (msg.type === 'init') resolve(sock);
        });
        sock.on('error', reject);
      });

      const uploadTargeted = async (port, filename, content, recipients) => {
        const form = new FormData();
        form.append('recipients', JSON.stringify(recipients));
        form.append('files', new Blob([content]), filename);
        const res = await fetch(`http://127.0.0.1:${port}/api/upload`, {
          method: 'POST',
          headers: { 'x-airbridge-simulated-peer': '1', cookie: peerACookie },
          body: form,
        });
        assert.equal(res.status, 200);
      };

      await uploadTargeted(port1, 'canary_evict.txt', 'evict-secret', [
        peerAId,
      ]);
      await uploadTargeted(port1, 'canary_restart.txt', 'restart-secret', [
        peerAId,
      ]);

      // Disconnect Peer A
      await new Promise((resolve) => {
        peerAWs.once('close', resolve);
        peerAWs.close();
      });

      // 2. Peer B opens and closes 1,005 WS connections with ?id=evict_0..evict_1004
      const BATCH_SIZE = 15;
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
              ws.once('open', () => ws.close());
              ws.once('close', () => resolve());
              ws.once('error', reject);
            }),
          );
        }
        await Promise.all(batch);
      }

      // 3. Peer B claiming Peer A's deviceId (unsigned header AND even stolen cookie from second IP) gets HTTP 403
      const evictHeaderSpoof = await httpRequest({
        port: port1,
        localAddress: peerBIp,
        reqPath: '/api/files/canary_evict.txt',
        headers: {
          'x-airbridge-simulated-peer': '1',
          'x-airbridge-device-id': peerAId,
        },
      });
      assert.equal(evictHeaderSpoof.status, 403);

      if (altLoopback) {
        const evictCookieCrossIp = await httpRequest({
          port: port1,
          localAddress: '127.0.0.2',
          reqPath: '/api/files/canary_evict.txt',
          headers: {
            'x-airbridge-simulated-peer': '1',
            cookie: peerACookie,
          },
        });
        assert.equal(evictCookieCrossIp.status, 403);
      }

      // Peer A on its bound IP still gets HTTP 200
      const peerAEvictRes = await httpRequest({
        port: port1,
        localAddress: '127.0.0.1',
        reqPath: '/api/files/canary_evict.txt',
        headers: { 'x-airbridge-simulated-peer': '1', cookie: peerACookie },
      });
      assert.equal(peerAEvictRes.status, 200);
      assert.equal(peerAEvictRes.body, 'evict-secret');

      // 4. Restart server preserving .airbridge_state.json
      await stopChildServer(child);

      // Verify .airbridge_state.json persisted Peer A's IP binding
      const persisted = JSON.parse(
        fs.readFileSync(path.join(dataDir, '.airbridge_state.json'), 'utf8'),
      );
      assert.ok(Array.isArray(persisted.knownDeviceIps));
      const persistedPeerA = persisted.knownDeviceIps.find(
        ([id]) => id === peerAId,
      );
      assert.ok(persistedPeerA && persistedPeerA[1].includes('127.0.0.1'));

      const port2 = await getFreePort();
      child = await startChildServer({ dataDir, uploadsDir, port: port2 });

      // After restart, Peer B gets HTTP 403 both with unsigned header and with cross-IP cookie
      const restartHeaderSpoof = await httpRequest({
        port: port2,
        localAddress: peerBIp,
        reqPath: '/api/files/canary_restart.txt',
        headers: {
          'x-airbridge-simulated-peer': '1',
          'x-airbridge-device-id': peerAId,
        },
      });
      assert.equal(restartHeaderSpoof.status, 403);

      if (altLoopback) {
        const restartCookieCrossIp = await httpRequest({
          port: port2,
          localAddress: '127.0.0.2',
          reqPath: '/api/files/canary_restart.txt',
          headers: {
            'x-airbridge-simulated-peer': '1',
            cookie: peerACookie,
          },
        });
        assert.equal(restartCookieCrossIp.status, 403);
      }

      // Peer A on its bound IP still gets HTTP 200 after restart
      const peerARestartRes = await httpRequest({
        port: port2,
        localAddress: '127.0.0.1',
        reqPath: '/api/files/canary_restart.txt',
        headers: { 'x-airbridge-simulated-peer': '1', cookie: peerACookie },
      });
      assert.equal(peerARestartRes.status, 200);
      assert.equal(peerARestartRes.body, 'restart-secret');
    } finally {
      await stopChildServer(child);
    }
  });
});
