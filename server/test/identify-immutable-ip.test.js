const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { WebSocket } = require('ws');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-identify-ip-test-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

// Spy on unregisterActiveDeviceIp before server/index.js destructures it
const auth = require('../middleware/auth');
const unregisteredCalls = [];
const originalUnregister = auth.unregisterActiveDeviceIp;
auth.unregisterActiveDeviceIp = (deviceId, ip) => {
  unregisteredCalls.push({ deviceId, ip });
  return originalUnregister(deviceId, ip);
};

const { server, stateStore } = require('../index');

after(async () => {
  auth.unregisterActiveDeviceIp = originalUnregister;
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

function waitForMessage(ws, predicate, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMessage);
      reject(new Error('Timed out waiting for WebSocket message'));
    }, timeoutMs);
    const onMessage = (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (predicate(msg)) {
          clearTimeout(timer);
          ws.off('message', onMessage);
          resolve(msg);
        }
      } catch {}
    };
    ws.on('message', onMessage);
  });
}

function connectSocket(port, deviceId) {
  return new Promise((resolve, reject) => {
    const token = auth.issueDeviceToken(deviceId);
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/ws?id=${encodeURIComponent(deviceId)}`,
      {
        headers: {
          'x-airbridge-simulated-peer': 'true',
          cookie: `airbridge_device=${encodeURIComponent(token)}`,
        },
      },
    );
    const onInit = (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'init') {
          ws.off('message', onInit);
          resolve({ ws, initMsg: msg });
        }
      } catch {}
    };
    ws.on('message', onInit);
    ws.once('unexpected-response', (_req, res) => {
      reject(
        Object.assign(new Error(`Unexpected HTTP ${res.statusCode}`), {
          statusCode: res.statusCode,
        }),
      );
    });
    ws.once('error', reject);
  });
}

function closeSocket(ws) {
  return new Promise((resolve) => {
    if (ws.readyState === WebSocket.CLOSED) return resolve();
    ws.once('close', () => resolve());
    ws.close();
  });
}

describe('WebSocket identify allowlist and immutable socket IP', () => {
  it('blocks forged IP/metadata overwrite, enforces MAX_WS_PER_IP (25), and unregisters the real IP on disconnect', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const state = stateStore.getState();
    const prevKnownDevices = [...state.knownDevices];
    state.knownDevices = [];
    unregisteredCalls.length = 0;

    const sockets = [];
    try {
      // 1. Single peer sends identify with forged ip, connectedAt, and unknown fields
      const { ws: peer1, initMsg } = await connectSocket(port, 'peer_forge_1');
      sockets.push(peer1);
      const originalConnectedAt = initMsg.deviceInfo.connectedAt;

      const updatePromise = waitForMessage(
        peer1,
        (msg) =>
          msg.type === 'devices_update' &&
          msg.devices.some(
            (d) => d.id === 'peer_forge_1' && d.name === 'Legit Name',
          ),
      );

      peer1.send(
        JSON.stringify({
          type: 'identify',
          payload: {
            name: 'Legit Name',
            os: 'Linux',
            deviceType: 'desktop',
            battery: { level: 82.4, charging: true, injected: 'bad' },
            ip: '198.51.100.1',
            connectedAt: 1,
            isHost: true,
            unknownField: 'should-be-dropped',
          },
        }),
      );

      const updateMsg = await updatePromise;
      const reported = updateMsg.devices.find((d) => d.id === 'peer_forge_1');
      assert.ok(reported, 'peer_forge_1 should appear in devices_update');
      assert.equal(reported.ip, '127.0.0.1');
      assert.equal(reported.connectedAt, originalConnectedAt);
      assert.equal(reported.name, 'Legit Name');
      assert.equal(reported.os, 'Linux');
      assert.equal(reported.deviceType, 'desktop');
      assert.deepEqual(reported.battery, { level: 82, charging: true });
      assert.equal('isHost' in reported, false);
      assert.equal('unknownField' in reported, false);

      const knownEntry = state.knownDevices.find(
        (d) => d.id === 'peer_forge_1',
      );
      assert.ok(knownEntry, 'peer_forge_1 should be saved in knownDevices');
      assert.equal(knownEntry.ip, '127.0.0.1');
      assert.equal(knownEntry.connectedAt, originalConnectedAt);
      assert.equal('isHost' in knownEntry, false);
      assert.equal('unknownField' in knownEntry, false);

      // 2. Open 24 more concurrent sockets from 127.0.0.1 (total 25) and send identify with forged IPs
      for (let i = 2; i <= 25; i++) {
        const id = `peer_forge_${i}`;
        const { ws } = await connectSocket(port, id);
        sockets.push(ws);
        const ack = waitForMessage(
          ws,
          (msg) =>
            msg.type === 'devices_update' &&
            msg.devices.some(
              (d) => d.id === id && d.name === `VerifyPeer-${i}`,
            ),
        );
        ws.send(
          JSON.stringify({
            type: 'identify',
            payload: {
              name: `VerifyPeer-${i}`,
              os: 'Linux',
              ip: `198.51.100.${i}`,
            },
          }),
        );
        const msg = await ack;
        const dev = msg.devices.find((d) => d.id === id);
        assert.equal(dev.ip, '127.0.0.1');
      }

      // 3. The 26th concurrent socket from 127.0.0.1 must be rejected with HTTP 429
      await assert.rejects(
        () => connectSocket(port, 'peer_forge_26'),
        (err) => err && err.statusCode === 429,
      );

      // 4. Disconnecting sockets unregisters the real IP (127.0.0.1), never the forged IP
      await Promise.all(sockets.map(closeSocket));
      sockets.length = 0;
      await new Promise((resolve) => setTimeout(resolve, 50));

      const peer1Unreg = unregisteredCalls.find(
        (c) => c.deviceId === 'peer_forge_1',
      );
      assert.ok(
        peer1Unreg,
        'unregisterActiveDeviceIp should be called for peer_forge_1 on close',
      );
      assert.equal(peer1Unreg.ip, '127.0.0.1');
      assert.equal(
        unregisteredCalls.some((c) => String(c.ip).startsWith('198.51.100.')),
        false,
        'forged IP must never be passed to unregisterActiveDeviceIp',
      );

      // After closing, a new connection from 127.0.0.1 succeeds again
      const { ws: postCloseWs } = await connectSocket(port, 'peer_after_close');
      sockets.push(postCloseWs);
      assert.equal(postCloseWs.readyState, WebSocket.OPEN);
    } finally {
      sockets.forEach((ws) => ws.terminate());
      state.knownDevices = prevKnownDevices;
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('handles null/non-object identify payloads and preserves existing name/os when omitted or empty', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const state = stateStore.getState();
    const prevKnownDevices = [...state.knownDevices];
    state.knownDevices = [];

    const sockets = [];
    try {
      const { ws } = await connectSocket(port, 'peer_edge_1');
      sockets.push(ws);

      // Set valid initial name and os
      const initialUpdate = waitForMessage(
        ws,
        (msg) =>
          msg.type === 'devices_update' &&
          msg.devices.some(
            (d) => d.id === 'peer_edge_1' && d.name === 'Alice Laptop',
          ),
      );
      ws.send(
        JSON.stringify({
          type: 'identify',
          payload: {
            name: 'Alice Laptop',
            os: 'macOS',
            battery: { level: 55, charging: false },
          },
        }),
      );
      await initialUpdate;

      // Send null payload - must not crash and must preserve existing name, os, ip, battery
      const nullUpdate = waitForMessage(
        ws,
        (msg) => msg.type === 'devices_update',
      );
      ws.send(JSON.stringify({ type: 'identify', payload: null }));
      const afterNull = (await nullUpdate).devices.find(
        (d) => d.id === 'peer_edge_1',
      );
      assert.equal(afterNull.name, 'Alice Laptop');
      assert.equal(afterNull.os, 'macOS');
      assert.equal(afterNull.ip, '127.0.0.1');
      assert.deepEqual(afterNull.battery, { level: 55, charging: false });

      // Send empty strings, invalid battery, and oversized name/os
      const emptyUpdate = waitForMessage(
        ws,
        (msg) => msg.type === 'devices_update',
      );
      ws.send(
        JSON.stringify({
          type: 'identify',
          payload: {
            name: '   ',
            os: '',
            battery: { level: 999, charging: 'yes' },
          },
        }),
      );
      const afterEmpty = (await emptyUpdate).devices.find(
        (d) => d.id === 'peer_edge_1',
      );
      assert.equal(afterEmpty.name, 'Alice Laptop');
      assert.equal(afterEmpty.os, 'macOS');
      assert.deepEqual(afterEmpty.battery, { level: 55, charging: false });

      // Send oversized name and os - must be bounded
      const longName = 'A'.repeat(200);
      const longOs = 'B'.repeat(100);
      const longUpdate = waitForMessage(
        ws,
        (msg) =>
          msg.type === 'devices_update' &&
          msg.devices.some(
            (d) => d.id === 'peer_edge_1' && d.name.startsWith('AAAA'),
          ),
      );
      ws.send(
        JSON.stringify({
          type: 'identify',
          payload: { name: longName, os: longOs },
        }),
      );
      const afterLong = (await longUpdate).devices.find(
        (d) => d.id === 'peer_edge_1',
      );
      assert.equal(afterLong.name.length, 80);
      assert.equal(afterLong.os.length, 40);
    } finally {
      sockets.forEach((ws) => ws.terminate());
      state.knownDevices = prevKnownDevices;
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('ignores mismatched payload.id without calling unregisterActiveDeviceIp or altering device metadata', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const state = stateStore.getState();
    const prevKnownDevices = [...state.knownDevices];
    state.knownDevices = [];
    unregisteredCalls.length = 0;

    const sockets = [];
    try {
      const { ws } = await connectSocket(port, 'peer_immutable_id');
      sockets.push(ws);

      const initialUpdate = waitForMessage(
        ws,
        (msg) =>
          msg.type === 'devices_update' &&
          msg.devices.some(
            (d) => d.id === 'peer_immutable_id' && d.name === 'Original Name',
          ),
      );
      ws.send(
        JSON.stringify({
          type: 'identify',
          payload: { name: 'Original Name', os: 'Linux' },
        }),
      );
      await initialUpdate;

      unregisteredCalls.length = 0;

      // Send identify with a mismatched payload.id; handler must ignore it early
      ws.send(
        JSON.stringify({
          type: 'identify',
          payload: {
            id: 'spoofed_other_id',
            name: 'Spoofed Name',
            os: 'Windows',
          },
        }),
      );

      // Send a subsequent valid identify to confirm the mismatched message was already processed
      const followUpUpdate = waitForMessage(
        ws,
        (msg) =>
          msg.type === 'devices_update' &&
          msg.devices.some(
            (d) => d.id === 'peer_immutable_id' && d.battery?.level === 77,
          ),
      );
      ws.send(
        JSON.stringify({
          type: 'identify',
          payload: { battery: { level: 77, charging: true } },
        }),
      );

      const afterFollowUp = await followUpUpdate;
      const reported = afterFollowUp.devices.find(
        (d) => d.id === 'peer_immutable_id',
      );
      assert.ok(reported, 'peer_immutable_id should remain registered');
      assert.equal(reported.name, 'Original Name');
      assert.equal(reported.os, 'Linux');
      assert.equal(reported.ip, '127.0.0.1');
      assert.deepEqual(reported.battery, { level: 77, charging: true });
      assert.equal(
        afterFollowUp.devices.some((d) => d.id === 'spoofed_other_id'),
        false,
        'spoofed_other_id must not appear in devices_update',
      );
      assert.equal(
        state.knownDevices.some((d) => d.id === 'spoofed_other_id'),
        false,
        'spoofed_other_id must not be recorded in knownDevices',
      );
      assert.equal(
        unregisteredCalls.length,
        0,
        'unregisterActiveDeviceIp must not be called for mismatched payload.id',
      );
    } finally {
      sockets.forEach((ws) => ws.terminate());
      state.knownDevices = prevKnownDevices;
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
