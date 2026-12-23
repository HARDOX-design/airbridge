const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { WebSocket } = require('ws');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-heartbeat-gating-'),
);
const UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
const DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

fs.mkdirSync(UPLOADS_DIR, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });

process.env.AIRBRIDGE_UPLOADS_DIR = UPLOADS_DIR;
process.env.AIRBRIDGE_DATA_DIR = DATA_DIR;

const { server, stateStore, broadcast } = require('../index');
const { broadcastDevicesList, resetDevicesBroadcastCache, runHeartbeatSweep } =
  broadcast;

after(async () => {
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

function makeMockSocket({
  id,
  ip = '192.168.1.10',
  isAlive = true,
  readyState = WebSocket.OPEN,
  isAuthenticated = true,
  isHost = false,
} = {}) {
  const sent = [];
  let pingCount = 0;
  let terminated = false;
  return {
    id,
    remoteIp: ip,
    isAlive,
    readyState,
    isAuthenticated,
    isHost,
    sent,
    get pingCount() {
      return pingCount;
    },
    get terminated() {
      return terminated;
    },
    ping() {
      pingCount += 1;
    },
    terminate() {
      terminated = true;
      this.readyState = WebSocket.CLOSED;
    },
    send(payload) {
      sent.push(payload);
    },
  };
}

function makeSnapshot(count, overrides = {}) {
  const devices = [];
  const roomDirectory = [];
  for (let i = 0; i < count; i++) {
    const id = `dev_${i}`;
    const name = overrides[i]?.name ?? `Peer ${i}`;
    const battery =
      overrides[i]?.battery !== undefined
        ? overrides[i].battery
        : { level: 80, charging: false };
    const roomAlias = overrides[i]?.roomAlias ?? null;
    const isPinned = Boolean(overrides[i]?.isPinned);
    devices.push({
      id,
      name,
      os: 'macOS',
      ip: `192.168.1.${10 + (i % 200)}`,
      connectedAt: 1700000000000 + i,
      roomAlias,
      isPinned,
      battery,
    });
    roomDirectory.push({
      deviceId: id,
      roomAlias,
      isPinned,
      lastKnownName: name,
      os: 'macOS',
      lastSeenAt: 1700000000000 + i,
      isOnline: true,
      battery,
      ip: `192.168.1.${10 + (i % 200)}`,
    });
  }
  return { devices, roomDirectory };
}

function closeSocket(ws) {
  return new Promise((resolve) => {
    if (!ws || ws.readyState === WebSocket.CLOSED) return resolve();
    ws.once('close', () => resolve());
    ws.close();
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('Server heartbeat gating and devices_update deduplication', () => {
  it('emits 0 devices_update frames and 0 bytes during idle heartbeat ticks across 10, 50, and 100 peers', () => {
    for (const peerCount of [10, 50, 100]) {
      const clientMap = new Map();
      const sockets = [];
      for (let i = 0; i < peerCount; i++) {
        const ws = makeMockSocket({
          id: `peer_${i}`,
          ip: `10.0.0.${(i % 250) + 1}`,
          isAlive: true,
        });
        sockets.push(ws);
        clientMap.set(ws, { id: `peer_${i}`, ip: ws.remoteIp });
      }

      let broadcastCalls = 0;
      let clipboardRefreshes = 0;
      const unregistered = [];

      // Simulate 3 consecutive 20s heartbeat ticks with healthy pong responses
      for (let tick = 0; tick < 3; tick++) {
        const result = runHeartbeatSweep({
          connectedClients: clientMap,
          unregisterActiveDeviceIp: (id, ip) => unregistered.push([id, ip]),
          broadcastDevicesList: () => {
            broadcastCalls += 1;
          },
          osClipboardPoller: {
            refresh: () => {
              clipboardRefreshes += 1;
            },
          },
        });

        assert.equal(result.prunedCount, 0);
        for (const ws of sockets) {
          assert.equal(ws.pingCount, tick + 1);
          assert.equal(ws.isAlive, false);
          assert.equal(ws.sent.length, 0);
          // Simulate pong received before next heartbeat tick
          ws.isAlive = true;
        }
      }

      assert.equal(broadcastCalls, 0);
      assert.equal(unregistered.length, 0);
      assert.equal(clipboardRefreshes, 3);
      assert.equal(clientMap.size, peerCount);
    }
  });

  it('prunes dead or closed sockets and triggers exactly one broadcastDevicesList call', () => {
    const aliveWs = makeMockSocket({ id: 'peer_alive', isAlive: true });
    const deadWs = makeMockSocket({
      id: 'peer_dead',
      ip: '10.0.0.2',
      isAlive: false,
    });
    const closedWs = makeMockSocket({
      id: 'peer_closed',
      ip: '10.0.0.3',
      isAlive: true,
      readyState: WebSocket.CLOSED,
    });

    const clientMap = new Map([
      [aliveWs, { id: 'peer_alive', ip: aliveWs.remoteIp }],
      [deadWs, { id: 'peer_dead', ip: deadWs.remoteIp }],
      [closedWs, { id: 'peer_closed', ip: closedWs.remoteIp }],
    ]);

    const unregistered = [];
    let broadcastCalls = 0;

    const result = runHeartbeatSweep({
      connectedClients: clientMap,
      unregisterActiveDeviceIp: (id, ip) => unregistered.push([id, ip]),
      broadcastDevicesList: () => {
        broadcastCalls += 1;
      },
      osClipboardPoller: null,
    });

    assert.equal(result.prunedCount, 2);
    assert.equal(broadcastCalls, 1);
    assert.equal(deadWs.terminated, true);
    assert.equal(closedWs.terminated, true);
    assert.equal(aliveWs.terminated, false);
    assert.equal(aliveWs.pingCount, 1);
    assert.equal(clientMap.size, 1);
    assert.equal(clientMap.has(aliveWs), true);
    assert.deepEqual(unregistered, [
      ['peer_dead', '10.0.0.2'],
      ['peer_closed', '10.0.0.3'],
    ]);

    // Next tick with surviving socket alive should emit 0 broadcasts
    aliveWs.isAlive = true;
    const nextResult = runHeartbeatSweep({
      connectedClients: clientMap,
      unregisterActiveDeviceIp: (id, ip) => unregistered.push([id, ip]),
      broadcastDevicesList: () => {
        broadcastCalls += 1;
      },
      osClipboardPoller: null,
    });
    assert.equal(nextResult.prunedCount, 0);
    assert.equal(broadcastCalls, 1);
  });

  it('deduplicates identical devices_update payloads and resets cache on zero clients or officeSecurity toggle', () => {
    const cache = { payload: null, officeSecurityEnabled: null };
    const securityState = { officeSecurity: { enabled: false } };
    const mockStore = { getState: () => securityState };

    const clientA = makeMockSocket({ id: 'dev_0', isAuthenticated: true });
    const clientB = makeMockSocket({ id: 'dev_1', isAuthenticated: true });
    const clients = new Set([clientA, clientB]);

    const snapshot1 = makeSnapshot(2);
    const res1 = broadcastDevicesList(snapshot1, {
      clients,
      stateStore: mockStore,
      cache,
    });
    assert.equal(res1, snapshot1);
    assert.equal(clientA.sent.length, 1);
    assert.equal(clientB.sent.length, 1);

    // Identical second call is deduplicated -> 0 additional frames
    const snapshot1Clone = makeSnapshot(2);
    broadcastDevicesList(snapshot1Clone, {
      clients,
      stateStore: mockStore,
      cache,
    });
    assert.equal(clientA.sent.length, 1);
    assert.equal(clientB.sent.length, 1);

    // Changed peer battery -> broadcasts immediately
    const snapshotChanged = makeSnapshot(2, {
      0: { battery: { level: 75, charging: true } },
    });
    broadcastDevicesList(snapshotChanged, {
      clients,
      stateStore: mockStore,
      cache,
    });
    assert.equal(clientA.sent.length, 2);
    assert.equal(clientB.sent.length, 2);

    // Office security mode changes -> resets cache and broadcasts even for same snapshot
    securityState.officeSecurity.enabled = true;
    broadcastDevicesList(snapshotChanged, {
      clients,
      stateStore: mockStore,
      cache,
    });
    assert.equal(clientA.sent.length, 3);
    assert.equal(clientB.sent.length, 3);

    // Zero eligible clients -> resets cache and sends nothing
    const emptyClients = new Set();
    broadcastDevicesList(snapshotChanged, {
      clients: emptyClients,
      stateStore: mockStore,
      cache,
    });
    assert.equal(cache.payload, null);

    // Rejoining client receives the snapshot even though it matches the pre-empty payload
    const clientC = makeMockSocket({ id: 'dev_0', isAuthenticated: true });
    broadcastDevicesList(snapshotChanged, {
      clients: new Set([clientC]),
      stateStore: mockStore,
      cache,
    });
    assert.equal(clientC.sent.length, 1);

    resetDevicesBroadcastCache(cache);
    assert.equal(cache.payload, null);
    assert.equal(cache.officeSecurityEnabled, null);
  });

  it('emits 0 frames on live idle heartbeat sweeps and 1 frame when a dead socket is terminated', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const state = stateStore.getState();
    const prevSecEnabled = state.officeSecurity.enabled;
    state.officeSecurity.enabled = false;
    resetDevicesBroadcastCache();

    const sockets = [];
    try {
      const connectPeer = (id, options = {}) =>
        new Promise((resolve, reject) => {
          const ws = new WebSocket(
            `ws://127.0.0.1:${port}/ws?id=${encodeURIComponent(id)}`,
            {
              headers: { 'x-airbridge-simulated-peer': '1' },
              ...options,
            },
          );
          const messages = [];
          let resolved = false;
          const timer = setTimeout(() => {
            if (!resolved) {
              ws.terminate();
              reject(new Error(`Timed out waiting for init for ${id}`));
            }
          }, 4000);

          ws.on('message', (raw) => {
            const parsed = JSON.parse(raw.toString());
            messages.push(parsed);
            if (!resolved && parsed.type === 'init') {
              resolved = true;
              clearTimeout(timer);
              resolve({ ws, messages });
            }
          });
          ws.once('error', (err) => {
            if (!resolved) {
              clearTimeout(timer);
              reject(err);
            }
          });
        });

      const peer1 = await connectPeer('hb_peer_1');
      sockets.push(peer1.ws);
      const peer2 = await connectPeer('hb_peer_2', { autoPong: false });
      sockets.push(peer2.ws);

      // Let initial connect devices_update settle
      await delay(60);
      const countUpdates = (msgs) =>
        msgs.filter((m) => m.type === 'devices_update').length;
      const beforeIdleCount = countUpdates(peer1.messages);

      // First sweep: both sockets start with isAlive === true -> 0 pruned, 0 frames
      const sweep1 = runHeartbeatSweep();
      assert.equal(sweep1.prunedCount, 0);
      await delay(60);
      assert.equal(countUpdates(peer1.messages), beforeIdleCount);

      // Second sweep: peer1 responded to ping (autoPong: true), peer2 did not (autoPong: false)
      const peer2Closed = new Promise((resolve) =>
        peer2.ws.once('close', resolve),
      );
      const sweep2 = runHeartbeatSweep();
      assert.equal(sweep2.prunedCount, 1);
      await peer2Closed;
      await delay(60);

      // Surviving peer1 receives exactly 1 devices_update (deduplicated even after close event fires)
      assert.equal(countUpdates(peer1.messages), beforeIdleCount + 1);
      const latestUpdate = peer1.messages
        .filter((m) => m.type === 'devices_update')
        .at(-1);
      assert.equal(latestUpdate.devices.length, 1);

      // Third sweep: peer1 is alive -> 0 pruned, 0 frames
      const sweep3 = runHeartbeatSweep();
      assert.equal(sweep3.prunedCount, 0);
      await delay(60);
      assert.equal(countUpdates(peer1.messages), beforeIdleCount + 1);
    } finally {
      for (const ws of sockets) {
        await closeSocket(ws);
      }
      state.officeSecurity.enabled = prevSecEnabled;
      resetDevicesBroadcastCache();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
