const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { WebSocket } = require('ws');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-ws-init-test-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');
process.env.NODE_ENV = 'test';

const MAC_CHARGING_OUTPUT = [
  "Now drawing from 'AC Power'",
  ' -InternalBattery-0 (id=1234567)\t84%; charging; 0:42 remaining present: true',
].join('\n');

// Inject a controllable host battery provider before server/index.js instantiates it
const hostBatteryModule = require('../lib/hostBattery');
const originalCreateHostBatteryProvider =
  hostBatteryModule.createHostBatteryProvider;
let batteryDelayMs = 120;
let batteryExecCalls = 0;
let activeBatteryProvider = null;

hostBatteryModule.createHostBatteryProvider = (opts = {}) => {
  activeBatteryProvider = originalCreateHostBatteryProvider({
    ...opts,
    platform: 'darwin',
    ttlMs: 30000,
    errorTtlMs: 5000,
    execFile: (_cmd, _args, _opts, cb) => {
      batteryExecCalls += 1;
      setTimeout(() => cb(null, MAC_CHARGING_OUTPUT), batteryDelayMs);
    },
  });
  return activeBatteryProvider;
};

const auth = require('../middleware/auth');
const { server, stateStore, BOOT_HOST_SECRET } = require('../index');

after(async () => {
  hostBatteryModule.createHostBatteryProvider =
    originalCreateHostBatteryProvider;
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

function closeSocket(ws) {
  return new Promise((resolve) => {
    if (!ws || ws.readyState === WebSocket.CLOSED) return resolve();
    ws.once('close', () => resolve());
    ws.close();
  });
}

function connectSocket(url, options = {}) {
  return new Promise((resolve, reject) => {
    const messages = [];
    const waiters = [];
    let upgradeHeaders = null;

    const ws = new WebSocket(url, options);
    ws.on('upgrade', (res) => {
      upgradeHeaders = res.headers;
    });
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      messages.push(msg);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].predicate(msg)) {
          const waiter = waiters.splice(i, 1)[0];
          clearTimeout(waiter.timer);
          waiter.resolve(msg);
        }
      }
    });

    function waitForMessage(predicate, timeoutMs = 4000) {
      const existingIndex = messages.findIndex(predicate);
      if (existingIndex >= 0) {
        return Promise.resolve(messages[existingIndex]);
      }
      return new Promise((res, rej) => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex((w) => w.resolve === res);
          if (idx >= 0) waiters.splice(idx, 1);
          rej(new Error('Timed out waiting for WebSocket message'));
        }, timeoutMs);
        waiters.push({ predicate, resolve: res, timer });
      });
    }

    function waitForNextMessage(predicate, timeoutMs = 4000) {
      return new Promise((res, rej) => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex((w) => w.resolve === res);
          if (idx >= 0) waiters.splice(idx, 1);
          rej(new Error('Timed out waiting for next WebSocket message'));
        }, timeoutMs);
        waiters.push({ predicate, resolve: res, timer });
      });
    }

    const openTimer = setTimeout(() => {
      ws.terminate();
      reject(new Error('Timed out waiting for WebSocket open'));
    }, 4000);

    ws.once('open', () => {
      clearTimeout(openTimer);
      resolve({
        ws,
        messages,
        waitForMessage,
        waitForNextMessage,
        getUpgradeHeaders: () => upgradeHeaders,
      });
    });
    ws.once('unexpected-response', (_req, res) => {
      clearTimeout(openTimer);
      res.resume();
      reject(
        Object.assign(new Error(`Unexpected HTTP ${res.statusCode}`), {
          statusCode: res.statusCode,
        }),
      );
    });
    ws.once('error', (err) => {
      clearTimeout(openTimer);
      reject(err);
    });
  });
}

describe('Enriched WebSocket init and async battery telemetry', () => {
  it('delivers full serverInfo in init, restricts host fields, mints deviceToken for fresh peers, pushes disk space, and resolves host battery asynchronously', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const state = stateStore.getState();
    const prevSec = { ...state.officeSecurity };
    const prevApproved = [...(state.approvedDevices || [])];
    const prevPending = [...(state.pendingApprovalRequests || [])];

    const sockets = [];
    try {
      state.officeSecurity.enabled = true;
      state.officeSecurity.pin = '4826';
      state.officeSecurity.requireApproval = false;
      state.approvedDevices = ['peer_existing_1'];
      state.pendingApprovalRequests = [
        {
          id: 'peer_req_1',
          name: 'Phone',
          ip: '192.168.1.44',
          requestedAt: Date.now(),
        },
      ];

      // 1. Host connection receives full serverInfo + host-only security metadata + async disk_space_updated
      const hostConn = await connectSocket(
        `ws://127.0.0.1:${port}/ws?id=host_init_1&name=HostMac&hostToken=${encodeURIComponent(BOOT_HOST_SECRET)}`,
      );
      sockets.push(hostConn.ws);

      const hostInit = await hostConn.waitForMessage((m) => m.type === 'init');
      assert.equal(hostInit.isHost, true);
      assert.equal(hostInit.hostToken, BOOT_HOST_SECRET);
      assert.equal(hostInit.deviceToken, undefined);

      const info = hostInit.serverInfo;
      assert.ok(info, 'Expected serverInfo in init');
      assert.equal(typeof info.primaryIp, 'string');
      assert.ok(Array.isArray(info.allIps));
      assert.equal(info.port, port);
      assert.equal(info.url, `http://${info.primaryIp}:${port}`);
      assert.equal(typeof info.localHostname, 'string');
      assert.equal(info.mdnsUrl, `http://${info.localHostname}:${port}`);
      assert.equal(typeof info.mdnsActive, 'boolean');
      assert.equal(typeof info.os, 'string');
      assert.equal(typeof info.connectedCount, 'number');
      assert.equal(info.officeSecurity.enabled, true);
      assert.equal(info.officeSecurity.requiresAuth, false);
      assert.equal(info.officeSecurity.pin, '4826');
      assert.deepEqual(info.approvedDevices, ['peer_existing_1']);
      assert.equal(info.pendingApprovalRequests.length, 1);
      assert.equal(info.pendingApprovalRequests[0].id, 'peer_req_1');
      assert.deepEqual(hostInit.approvedDevices, ['peer_existing_1']);
      assert.equal(hostInit.pendingApprovalRequests.length, 1);

      // Cold disk space should arrive asynchronously via disk_space_updated (or already cached)
      if (!Number.isFinite(info.freeDiskBytes)) {
        const diskMsg = await hostConn.waitForMessage(
          (m) => m.type === 'disk_space_updated',
        );
        assert.equal(Number.isFinite(diskMsg.freeDiskBytes), true);
        assert.equal(Number.isFinite(diskMsg.availableUploadBytes), true);
      }

      // 2. Host identify with cold battery completes in < 50ms (does not await 120ms pmset), then pushes battery asynchronously
      activeBatteryProvider.clearCache();
      batteryExecCalls = 0;

      const firstUpdatePromise = hostConn.waitForNextMessage(
        (m) =>
          m.type === 'devices_update' &&
          m.devices.some(
            (d) => d.id === 'host_init_1' && d.name === 'HostMac-Renamed',
          ),
      );
      const identifyStart = Date.now();
      hostConn.ws.send(
        JSON.stringify({
          type: 'identify',
          payload: {
            id: 'host_init_1',
            name: 'HostMac-Renamed',
            os: 'macOS',
            battery: null,
          },
        }),
      );

      const firstUpdate = await firstUpdatePromise;
      const identifyLatencyMs = Date.now() - identifyStart;
      assert.ok(
        identifyLatencyMs < 80,
        `Expected non-blocking identify to complete well before 120ms cold pmset, took ${identifyLatencyMs}ms`,
      );
      const hostDevInitial = firstUpdate.devices.find(
        (d) => d.id === 'host_init_1',
      );
      assert.equal(hostDevInitial.battery, null);

      const batteryBroadcast = await hostConn.waitForNextMessage(
        (m) =>
          m.type === 'devices_update' &&
          m.devices.some(
            (d) => d.id === 'host_init_1' && d.battery?.level === 84,
          ),
      );
      const hostDevWithBattery = batteryBroadcast.devices.find(
        (d) => d.id === 'host_init_1',
      );
      assert.deepEqual(hostDevWithBattery.battery, {
        level: 84,
        charging: true,
      });
      assert.equal(batteryExecCalls, 1);

      // 3. Fresh remote peer (no device cookie) gets minted deviceId + Set-Cookie + deviceToken in init,
      //    and never receives hostToken, approvedDevices, or pendingApprovalRequests
      const freshPeerConn = await connectSocket(
        `ws://127.0.0.1:${port}/ws?name=FreshPeer`,
        {
          headers: {
            'x-airbridge-simulated-peer': '1',
            'x-airbridge-pin': '4826',
          },
        },
      );
      sockets.push(freshPeerConn.ws);

      const peerInit = await freshPeerConn.waitForMessage(
        (m) => m.type === 'init',
      );
      assert.equal(peerInit.isHost, false);
      assert.equal(peerInit.hostToken, undefined);
      assert.equal(peerInit.approvedDevices, undefined);
      assert.equal(peerInit.pendingApprovalRequests, undefined);
      assert.equal(peerInit.serverInfo.approvedDevices, undefined);
      assert.equal(peerInit.serverInfo.pendingApprovalRequests, undefined);
      assert.equal(peerInit.serverInfo.primaryIp, info.primaryIp);
      assert.equal(peerInit.serverInfo.port, port);
      assert.equal(peerInit.officeSecurity.pin, undefined);
      assert.ok(
        typeof peerInit.deviceToken === 'string' &&
          peerInit.deviceToken.length > 10,
        'Expected minted deviceToken in init',
      );

      const setCookie = freshPeerConn.getUpgradeHeaders()?.['set-cookie'];
      const cookieList = Array.isArray(setCookie)
        ? setCookie
        : setCookie
          ? [setCookie]
          : [];
      const deviceCookie = cookieList.find((c) =>
        c.startsWith('airbridge_device='),
      );
      assert.ok(
        deviceCookie,
        'Expected airbridge_device Set-Cookie on fresh peer WS upgrade',
      );

      // Warm disk space cache should now be included directly in peerInit.serverInfo
      assert.equal(Number.isFinite(peerInit.serverInfo.freeDiskBytes), true);
      assert.equal(
        Number.isFinite(peerInit.serverInfo.availableUploadBytes),
        true,
      );

      // 4. Client pushes battery_update asynchronously and triggers devices_update
      const peerBatteryUpdatePromise = hostConn.waitForNextMessage(
        (m) =>
          m.type === 'devices_update' &&
          m.devices.some(
            (d) => d.id === peerInit.clientId && d.battery?.level === 67,
          ),
      );
      freshPeerConn.ws.send(
        JSON.stringify({
          type: 'battery_update',
          payload: { battery: { level: 67, charging: false } },
        }),
      );
      const peerBatteryUpdate = await peerBatteryUpdatePromise;
      const peerDev = peerBatteryUpdate.devices.find(
        (d) => d.id === peerInit.clientId,
      );
      assert.deepEqual(peerDev.battery, { level: 67, charging: false });

      // 5. Reconnecting with verified device cookie does NOT re-emit deviceToken in init
      const returningPeerConn = await connectSocket(
        `ws://127.0.0.1:${port}/ws?name=ReturningPeer`,
        {
          headers: {
            'x-airbridge-simulated-peer': '1',
            'x-airbridge-pin': '4826',
            cookie: deviceCookie.split(';')[0],
          },
        },
      );
      sockets.push(returningPeerConn.ws);
      const returningInit = await returningPeerConn.waitForMessage(
        (m) => m.type === 'init',
      );
      assert.equal(returningInit.clientId, peerInit.clientId);
      assert.equal(returningInit.deviceToken, undefined);
    } finally {
      for (const s of sockets) {
        await closeSocket(s);
      }
      state.officeSecurity.enabled = prevSec.enabled;
      state.officeSecurity.pin = prevSec.pin;
      state.officeSecurity.requireApproval = prevSec.requireApproval;
      state.approvedDevices = prevApproved;
      state.pendingApprovalRequests = prevPending;
      auth.resetPinAttempts('127.0.0.1');
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
