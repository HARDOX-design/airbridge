const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const WebSocket = require('ws');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-room-directory-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');
process.env.NODE_ENV = 'test';

const {
  StateStore,
  sanitizeRoomAlias,
  MAX_ROOM_DIRECTORY_ENTRIES,
} = require('../lib/stateStore');
const { server, stateStore, BOOT_HOST_SECRET } = require('../index');

function httpRequest(port, method, reqPath, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers: {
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
          resolve({ status: res.statusCode, body: json, raw });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function connectWs(port, query = '', headers = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/${query}`, { headers });
    const messages = [];
    let resolved = false;
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      messages.push(msg);
      if (msg.type === 'init' && !resolved) {
        resolved = true;
        resolve({ ws, initMsg: msg, messages });
      }
    });
    ws.on('error', (err) => {
      if (!resolved) reject(err);
    });
  });
}

function closeWs(ws) {
  if (!ws || ws.readyState === WebSocket.CLOSED) return Promise.resolve();
  return new Promise((resolve) => {
    ws.once('close', () => resolve());
    ws.close();
  });
}

async function closeConnectionsAndWaitForServer(sockets, timeoutMs = 2000) {
  const openSockets = sockets.filter(
    (ws) => ws && ws.readyState !== WebSocket.CLOSED,
  );
  if (openSockets.length === 0) return;

  const originalGetRoomDirectory = stateStore.getRoomDirectory;
  let serverCloseReads = 0;
  let resolveServerCloses;
  const serverClosesDone = new Promise((resolve) => {
    resolveServerCloses = resolve;
  });
  const timer = setTimeout(() => resolveServerCloses(), timeoutMs);

  stateStore.getRoomDirectory = function wrappedGetRoomDirectory(...args) {
    serverCloseReads += 1;
    if (serverCloseReads >= openSockets.length) {
      resolveServerCloses();
    }
    return originalGetRoomDirectory.apply(this, args);
  };

  try {
    await Promise.all([
      ...openSockets.map((ws) => closeWs(ws)),
      serverClosesDone,
    ]);
  } finally {
    clearTimeout(timer);
    stateStore.getRoomDirectory = originalGetRoomDirectory;
  }
}

function waitForWsMessage(ws, predicate, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMsg);
      reject(new Error('Timed out waiting for WebSocket message'));
    }, timeoutMs);
    function onMsg(raw) {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (predicate(msg)) {
        clearTimeout(timer);
        ws.off('message', onMsg);
        resolve(msg);
      }
    }
    ws.on('message', onMsg);
  });
}

describe('Room Directory persistence in StateStore', () => {
  it('sanitizes roomAlias by stripping control chars, trimming, and capping to 40 chars', () => {
    assert.equal(sanitizeRoomAlias('  Studio\x00 Mac\r\n\t '), 'Studio Mac');
    assert.equal(sanitizeRoomAlias('   \x1b\x07  '), null);
    assert.equal(sanitizeRoomAlias(''), null);
    assert.equal(sanitizeRoomAlias(null), null);
    const longAlias = 'A'.repeat(55);
    assert.equal(sanitizeRoomAlias(longAlias), 'A'.repeat(40));
  });

  it('persists roomAlias, isPinned, and removal via WAL across restarts', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-roomdir-'));
    try {
      const store1 = new StateStore({
        appDataDir: tmpDir,
        compactDebounceMs: 60000,
      });
      await store1.recordDeviceUpdate({
        id: 'dev_studio_mac',
        name: 'MacBook',
        os: 'macOS',
        ip: '192.168.1.10',
        lastSeen: 1000,
      });
      await store1.updateRoomDirectoryEntry('dev_studio_mac', {
        roomAlias: '  Studio\n Mac\x00 ',
        isPinned: true,
      });
      await store1.recordDeviceUpdate({
        id: 'dev_stale_ipad',
        name: 'iPad',
        os: 'iOS',
        ip: '192.168.1.11',
        lastSeen: 2000,
      });
      await store1.removeRoomDirectoryEntry('dev_stale_ipad');

      // Simulate restart before compaction (WAL replay)
      const store2 = new StateStore({
        appDataDir: tmpDir,
        compactDebounceMs: 60000,
      });
      const dir = store2.getRoomDirectory();
      assert.equal(dir.length, 1);
      assert.deepEqual(dir[0], {
        deviceId: 'dev_studio_mac',
        roomAlias: 'Studio Mac',
        isPinned: true,
        lastKnownName: 'MacBook',
        os: 'macOS',
        lastSeenAt: 1000,
      });

      // Flush snapshot and reload again
      await store2.flush();
      const store3 = new StateStore({
        appDataDir: tmpDir,
        compactDebounceMs: 60000,
      });
      const dirAfterSnapshot = store3.getRoomDirectory();
      assert.equal(dirAfterSnapshot.length, 1);
      assert.equal(dirAfterSnapshot[0].roomAlias, 'Studio Mac');
      assert.equal(dirAfterSnapshot[0].isPinned, true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('hydrates legacy .airbridge_state.json files missing roomAlias and isPinned with safe defaults', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-legacy-'));
    try {
      fs.writeFileSync(
        path.join(tmpDir, '.airbridge_state.json'),
        JSON.stringify({
          chatHistory: [],
          clipboardHistory: [],
          knownDevices: [
            {
              id: 'legacy_1',
              name: 'Old MacBook',
              ip: '192.168.1.50',
              os: 'macOS',
              lastSeen: 12345,
            },
          ],
        }),
      );

      const store = new StateStore({
        appDataDir: tmpDir,
        compactDebounceMs: 60000,
      });
      const dir = store.getRoomDirectory();
      assert.equal(dir.length, 1);
      assert.deepEqual(dir[0], {
        deviceId: 'legacy_1',
        roomAlias: null,
        isPinned: false,
        lastKnownName: 'Old MacBook',
        os: 'macOS',
        lastSeenAt: 12345,
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('caps roomDirectory at 100 entries and evicts oldest unpinned entries before pinned ones', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-cap-'));
    try {
      const store = new StateStore({
        appDataDir: tmpDir,
        compactDebounceMs: 60000,
      });
      await store.recordDeviceUpdate({
        id: 'dev_pinned_oldest',
        name: 'Conference Mac',
        os: 'macOS',
        ip: '192.168.1.2',
        lastSeen: 1,
      });
      await store.updateRoomDirectoryEntry('dev_pinned_oldest', {
        roomAlias: 'Conference Mac',
        isPinned: true,
      });

      for (let i = 1; i <= MAX_ROOM_DIRECTORY_ENTRIES + 5; i++) {
        await store.recordDeviceUpdate({
          id: `dev_guest_${i}`,
          name: `Guest ${i}`,
          os: 'Android',
          ip: `192.168.2.${i}`,
          lastSeen: 100 + i,
        });
      }

      const dir = store.getRoomDirectory();
      assert.equal(dir.length, MAX_ROOM_DIRECTORY_ENTRIES);
      assert.ok(
        dir.some(
          (d) => d.deviceId === 'dev_pinned_oldest' && d.isPinned === true,
        ),
        'Pinned device must survive eviction when directory exceeds 100 entries',
      );
      assert.equal(
        dir.some((d) => d.deviceId === 'dev_guest_1'),
        false,
        'Oldest unpinned device should be evicted first',
      );
      await store.flush();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it('caches getRoomDirectory across repeated reads and invalidates on mutations and knownDevices reassignment', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-cache-'));
    try {
      const store = new StateStore({
        appDataDir: tmpDir,
        compactDebounceMs: 60000,
      });
      await store.recordDeviceUpdate({
        id: 'dev_cache_1',
        name: 'Cache Mac',
        os: 'macOS',
        ip: '192.168.1.20',
        lastSeen: 1000,
      });

      const first = store.getRoomDirectory();
      const second = store.getRoomDirectory();
      assert.strictEqual(
        first,
        second,
        'Repeated reads without mutations must return cached array',
      );
      assert.equal(first.length, 1);
      assert.equal(first[0].lastKnownName, 'Cache Mac');

      await store.updateRoomDirectoryEntry('dev_cache_1', {
        roomAlias: '  Desk\x00 Mac ',
        isPinned: true,
      });
      const afterUpdate = store.getRoomDirectory();
      assert.notStrictEqual(
        afterUpdate,
        first,
        'room_directory_update must invalidate cache',
      );
      assert.equal(afterUpdate[0].roomAlias, 'Desk Mac');
      assert.equal(afterUpdate[0].isPinned, true);
      assert.strictEqual(
        store.getRoomDirectory(),
        afterUpdate,
        'Cache should be warm after rebuild',
      );

      await store.recordDeviceUpdate({
        id: 'dev_cache_1',
        name: 'Cache Mac Pro',
        os: 'macOS',
        ip: '192.168.1.20',
        lastSeen: 2000,
      });
      const afterUpsert = store.getRoomDirectory();
      assert.notStrictEqual(
        afterUpsert,
        afterUpdate,
        'device_upsert must invalidate cache',
      );
      assert.equal(afterUpsert[0].lastKnownName, 'Cache Mac Pro');
      assert.equal(afterUpsert[0].lastSeenAt, 2000);

      await store.removeRoomDirectoryEntry('dev_cache_1');
      const afterRemove = store.getRoomDirectory();
      assert.notStrictEqual(
        afterRemove,
        afterUpsert,
        'room_directory_remove must invalidate cache',
      );
      assert.equal(afterRemove.length, 0);

      // Direct knownDevices reassignment (as used in test suites) must invalidate cache and normalize raw entries
      store.getState().knownDevices = [
        {
          id: 'dev_direct_1',
          name: 'Direct Linux',
          os: 'Linux',
          lastSeen: 5555,
          roomAlias: '  Raw\x00 Alias ',
          isPinned: true,
        },
      ];
      const afterDirect = store.getRoomDirectory();
      assert.notStrictEqual(
        afterDirect,
        afterRemove,
        'Direct knownDevices reassignment must invalidate cache',
      );
      assert.equal(afterDirect.length, 1);
      assert.deepEqual(afterDirect[0], {
        deviceId: 'dev_direct_1',
        roomAlias: 'Raw Alias',
        isPinned: true,
        lastKnownName: 'Direct Linux',
        os: 'Linux',
        lastSeenAt: 5555,
      });
      assert.strictEqual(
        store.getRoomDirectory(),
        afterDirect,
        'Cache should hit again for reassigned array',
      );

      store.getState().knownDevices = null;
      assert.deepEqual(store.getRoomDirectory(), []);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Room Directory API and WebSocket synchronization', () => {
  let port;
  const prevKnownDevices = [...stateStore.getState().knownDevices];

  after(async () => {
    stateStore.getState().knownDevices = prevKnownDevices;
    if (server.listening) {
      await new Promise((resolve) => server.close(resolve));
    }
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  });

  it('enforces host-only mutations (403 for non-host), broadcasts live updates, and serves full directory on init', async () => {
    if (!server.listening) {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    }
    port = server.address().port;
    stateStore.getState().knownDevices = [];

    // Seed an offline device in the directory
    await stateStore.recordDeviceUpdate({
      id: 'dev_offline_ipad',
      name: 'iPad',
      os: 'iOS',
      ip: '192.168.1.77',
      lastSeen: Date.now() - 3600_000,
    });
    await stateStore.updateRoomDirectoryEntry('dev_offline_ipad', {
      roomAlias: 'QA iPad',
      isPinned: true,
    });

    const hostConn = await connectWs(
      port,
      `?hostToken=${encodeURIComponent(BOOT_HOST_SECRET)}&id=dev_host_1&name=HostMac`,
    );
    const peerConn = await connectWs(port, '?simulatePeer=1&name=MacBook', {
      'x-airbridge-simulated-peer': '1',
    });

    try {
      const peerDeviceId = peerConn.initMsg.clientId;
      assert.ok(peerDeviceId, 'Peer should receive a clientId on init');

      // Fresh client receives full roomDirectory including offline QA iPad on init
      assert.ok(
        Array.isArray(peerConn.initMsg.roomDirectory),
        'init payload must include roomDirectory',
      );
      const offlineEntryOnInit = peerConn.initMsg.roomDirectory.find(
        (d) => d.deviceId === 'dev_offline_ipad',
      );
      assert.ok(
        offlineEntryOnInit,
        'Offline pinned device must appear in init roomDirectory',
      );
      assert.equal(offlineEntryOnInit.roomAlias, 'QA iPad');
      assert.equal(offlineEntryOnInit.isPinned, true);
      assert.equal(offlineEntryOnInit.isOnline, false);

      // Non-host PATCH returns 403 and leaves state unchanged
      const nonHostPatch = await httpRequest(
        port,
        'PATCH',
        `/api/office/room-directory/${encodeURIComponent(peerDeviceId)}`,
        { roomAlias: 'Spoofed Name', isPinned: true },
        { 'x-airbridge-simulated-peer': '1' },
      );
      assert.equal(nonHostPatch.status, 403);
      assert.equal(
        stateStore
          .getRoomDirectory()
          .some((d) => d.roomAlias === 'Spoofed Name'),
        false,
      );

      // Missing host token PATCH returns 403
      const missingTokenPatch = await httpRequest(
        port,
        'PATCH',
        `/api/office/room-directory/${encodeURIComponent(peerDeviceId)}`,
        { roomAlias: 'No Token' },
      );
      assert.equal(missingTokenPatch.status, 403);

      // Non-host DELETE returns 403 and leaves state unchanged
      const nonHostDelete = await httpRequest(
        port,
        'DELETE',
        `/api/office/room-directory/${encodeURIComponent('dev_offline_ipad')}`,
        null,
        { 'x-airbridge-simulated-peer': '1' },
      );
      assert.equal(nonHostDelete.status, 403);
      assert.equal(
        stateStore
          .getRoomDirectory()
          .some((d) => d.deviceId === 'dev_offline_ipad'),
        true,
      );

      // Host PATCH sets shared alias + pin and broadcasts to connected peer
      const peerBroadcastPromise = waitForWsMessage(
        peerConn.ws,
        (msg) =>
          msg.type === 'devices_update' &&
          Array.isArray(msg.roomDirectory) &&
          msg.roomDirectory.some(
            (d) =>
              d.deviceId === peerDeviceId &&
              d.roomAlias === 'Studio Mac' &&
              d.isPinned === true,
          ),
      );

      const hostPatch = await httpRequest(
        port,
        'PATCH',
        `/api/office/room-directory/${encodeURIComponent(peerDeviceId)}`,
        { roomAlias: 'Studio\x07 Mac  ', isPinned: true },
        { 'x-airbridge-host-token': BOOT_HOST_SECRET },
      );
      assert.equal(hostPatch.status, 200);
      assert.equal(hostPatch.body.entry.roomAlias, 'Studio Mac');
      assert.equal(hostPatch.body.entry.isPinned, true);
      assert.equal(hostPatch.body.entry.isOnline, true);

      const broadcastMsg = await peerBroadcastPromise;
      const updatedPeerInBroadcast = broadcastMsg.roomDirectory.find(
        (d) => d.deviceId === peerDeviceId,
      );
      assert.equal(updatedPeerInBroadcast.roomAlias, 'Studio Mac');
      assert.equal(updatedPeerInBroadcast.isPinned, true);

      // Host DELETE removes stale offline entry and broadcasts update
      const removeBroadcastPromise = waitForWsMessage(
        peerConn.ws,
        (msg) =>
          msg.type === 'devices_update' &&
          Array.isArray(msg.roomDirectory) &&
          !msg.roomDirectory.some((d) => d.deviceId === 'dev_offline_ipad'),
      );

      const hostDelete = await httpRequest(
        port,
        'DELETE',
        `/api/office/room-directory/${encodeURIComponent('dev_offline_ipad')}`,
        null,
        { 'x-airbridge-host-token': BOOT_HOST_SECRET },
      );
      assert.equal(hostDelete.status, 200);
      await removeBroadcastPromise;
      assert.equal(
        stateStore
          .getRoomDirectory()
          .some((d) => d.deviceId === 'dev_offline_ipad'),
        false,
      );
    } finally {
      await closeConnectionsAndWaitForServer([hostConn.ws, peerConn.ws]);
    }
  });

  it('reads stateStore.getRoomDirectory only once per WebSocket connect, identify, PATCH, and DELETE event', async () => {
    if (!server.listening) {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    }
    port = server.address().port;
    stateStore.getState().knownDevices = [];
    const prevRoomSettings = stateStore.getState().roomSettings;
    const prevMaxParticipants = prevRoomSettings?.maxParticipants;
    if (prevRoomSettings) {
      prevRoomSettings.maxParticipants = 0;
    }

    await stateStore.recordDeviceUpdate({
      id: 'dev_offline_single_pass',
      name: 'Offline Tablet',
      os: 'iOS',
      ip: '192.168.1.88',
      lastSeen: Date.now() - 60_000,
    });

    const originalGetRoomDirectory =
      stateStore.getRoomDirectory.bind(stateStore);
    let readCount = 0;
    stateStore.getRoomDirectory = () => {
      readCount += 1;
      return originalGetRoomDirectory();
    };

    let peerConn = null;
    try {
      // 1. Authenticated WebSocket connect (sendClientInit + broadcastDevicesList) -> 1 read
      readCount = 0;
      peerConn = await connectWs(port, '?simulatePeer=1&name=SinglePassPeer', {
        'x-airbridge-simulated-peer': '1',
      });
      const peerDeviceId = peerConn.initMsg.clientId;
      assert.equal(
        readCount,
        1,
        `Expected 1 getRoomDirectory read on WS connect, got ${readCount}`,
      );

      // 2. WebSocket identify -> 1 read
      readCount = 0;
      const identifyUpdate = waitForWsMessage(
        peerConn.ws,
        (msg) =>
          msg.type === 'devices_update' &&
          msg.devices.some(
            (d) => d.id === peerDeviceId && d.name === 'Renamed Peer',
          ),
      );
      peerConn.ws.send(
        JSON.stringify({
          type: 'identify',
          payload: { name: 'Renamed Peer', os: 'Linux' },
        }),
      );
      await identifyUpdate;
      assert.equal(
        readCount,
        1,
        `Expected 1 getRoomDirectory read on identify, got ${readCount}`,
      );

      // 3. Host PATCH /api/office/room-directory/:deviceId -> 1 read
      readCount = 0;
      const patchRes = await httpRequest(
        port,
        'PATCH',
        `/api/office/room-directory/${encodeURIComponent(peerDeviceId)}`,
        { roomAlias: 'Single Pass Alias', isPinned: true },
        { 'x-airbridge-host-token': BOOT_HOST_SECRET },
      );
      assert.equal(patchRes.status, 200);
      assert.equal(patchRes.body.entry.roomAlias, 'Single Pass Alias');
      assert.equal(patchRes.body.entry.isOnline, true);
      assert.equal(
        readCount,
        1,
        `Expected 1 getRoomDirectory read on PATCH, got ${readCount}`,
      );

      // 4. Host DELETE /api/office/room-directory/:deviceId -> 1 read
      readCount = 0;
      const deleteRes = await httpRequest(
        port,
        'DELETE',
        `/api/office/room-directory/${encodeURIComponent('dev_offline_single_pass')}`,
        null,
        { 'x-airbridge-host-token': BOOT_HOST_SECRET },
      );
      assert.equal(deleteRes.status, 200);
      assert.equal(deleteRes.body.removed, 'dev_offline_single_pass');
      assert.equal(
        readCount,
        1,
        `Expected 1 getRoomDirectory read on DELETE, got ${readCount}`,
      );
    } finally {
      stateStore.getRoomDirectory = originalGetRoomDirectory;
      if (prevRoomSettings) {
        prevRoomSettings.maxParticipants = prevMaxParticipants;
      }
      if (peerConn) {
        await closeWs(peerConn.ws);
      }
    }
  });
});
