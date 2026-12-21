const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const WebSocket = require('ws');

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
      hostConn.ws.close();
      peerConn.ws.close();
    }
  });
});
