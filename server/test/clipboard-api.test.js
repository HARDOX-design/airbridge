const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { WebSocket } = require('ws');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-clipboard-api-test-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { server, stateStore } = require('../index');
const { BOOT_HOST_SECRET, issueDeviceToken } = require('../middleware/auth');
const { StateStore } = require('../lib/stateStore');

after(async () => {
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

function waitForWsMessage(ws, predicate, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for WebSocket message'));
    }, timeoutMs);

    const onMessage = (raw) => {
      try {
        const msg = JSON.parse(raw.toString('utf8'));
        if (predicate(msg)) {
          cleanup();
          resolve(msg);
        }
      } catch {}
    };

    const cleanup = () => {
      clearTimeout(timer);
      ws.off('message', onMessage);
    };

    ws.on('message', onMessage);
  });
}

describe('POST /api/clipboard', () => {
  it('records clipboard text, broadcasts clipboard_sync, and enforces size, room policy, and Office Security', async () => {
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });

    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const state = stateStore.getState();
    const prevSec = { ...state.officeSecurity };
    const prevRoom = { ...state.roomSettings };
    let ws = null;

    try {
      // Connect a WebSocket peer to verify clipboard_sync broadcasts
      ws = new WebSocket(
        `ws://127.0.0.1:${port}/ws?id=clip_peer_1&name=Phone&simulatePeer=1`,
      );
      await new Promise((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
      });

      // 1. Host loopback push succeeds, persists, and broadcasts
      const broadcastPromise = waitForWsMessage(
        ws,
        (msg) =>
          msg.type === 'clipboard_sync' &&
          msg.payload?.text === 'https://example.com/demo',
      );

      const okRes = await fetch(`${baseUrl}/api/clipboard`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: 'https://example.com/demo',
          from: 'CLI Host',
        }),
      });
      assert.equal(okRes.status, 201);
      const okData = await okRes.json();
      assert.equal(okData.success, true);
      assert.equal(okData.item.text, 'https://example.com/demo');
      assert.equal(okData.item.from, 'CLI Host');
      assert.equal(okData.item.isUrl, true);
      assert.equal(okData.item.isPhone, false);

      const broadcastMsg = await broadcastPromise;
      assert.equal(broadcastMsg.payload.id, okData.item.id);

      const listRes = await fetch(`${baseUrl}/api/clipboard`);
      assert.equal(listRes.status, 200);
      const listData = await listRes.json();
      assert.ok(listData.items.some((item) => item.id === okData.item.id));

      // 2. Rejects missing or empty text with 400
      const emptyRes = await fetch(`${baseUrl}/api/clipboard`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '' }),
      });
      assert.equal(emptyRes.status, 400);

      // 3. Rejects payloads over 256 KiB with 413
      const oversized = 'a'.repeat(256 * 1024 + 1);
      const bigRes = await fetch(`${baseUrl}/api/clipboard`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: oversized }),
      });
      assert.equal(bigRes.status, 413);

      // 4. Enforces allowClipboard === false for non-host while still allowing host
      state.roomSettings.allowClipboard = false;
      const blockedPeerRes = await fetch(`${baseUrl}/api/clipboard`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AirBridge-Simulated-Peer': '1',
        },
        body: JSON.stringify({ text: 'blocked peer text' }),
      });
      assert.equal(blockedPeerRes.status, 403);

      const allowedHostRes = await fetch(`${baseUrl}/api/clipboard`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'host still allowed' }),
      });
      assert.equal(allowedHostRes.status, 201);
      state.roomSettings.allowClipboard = true;

      // 5. Enforces Office Security for remote/non-host peers (401 without PIN, 201 with valid PIN)
      state.officeSecurity.enabled = true;
      state.officeSecurity.pin = '4829';
      state.officeSecurity.requireApproval = false;

      const unauthPeerRes = await fetch(`${baseUrl}/api/clipboard`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AirBridge-Simulated-Peer': '1',
        },
        body: JSON.stringify({ text: 'unauthenticated peer text' }),
      });
      assert.equal(unauthPeerRes.status, 401);

      const authedPeerRes = await fetch(`${baseUrl}/api/clipboard`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AirBridge-Simulated-Peer': '1',
          'X-AirBridge-Pin': '4829',
        },
        body: JSON.stringify({ text: 'pin authenticated peer text' }),
      });
      assert.equal(authedPeerRes.status, 201);

      // Loopback host still passes without PIN when Office Security is enabled
      const hostWithSecRes = await fetch(`${baseUrl}/api/clipboard`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'host loopback with security enabled' }),
      });
      assert.equal(hostWithSecRes.status, 201);

      // 6. Browser cross-site CSRF protection remains intact
      const csrfRes = await fetch(`${baseUrl}/api/clipboard`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Sec-Fetch-Site': 'cross-site',
        },
        body: JSON.stringify({ text: 'csrf attempt' }),
      });
      assert.equal(csrfRes.status, 403);
    } finally {
      Object.assign(state.officeSecurity, prevSec);
      Object.assign(state.roomSettings, prevRoom);
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.close();
      }
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('DELETE /api/clipboard/:id & WS delete_clipboard_item', () => {
  it('enforces host/sender authorization, returns 404 for unknown IDs, broadcasts clipboard_delete, and replays via WAL', async () => {
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });

    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const state = stateStore.getState();
    const prevSec = { ...state.officeSecurity };
    const prevRoom = { ...state.roomSettings };
    state.officeSecurity.enabled = false;
    state.roomSettings.allowClipboard = true;

    let observerWs = null;
    let ownerWs = null;
    let otherWs = null;
    let hostWs = null;

    try {
      const senderId = 'peer_sender_alpha';
      const otherPeerId = 'peer_other_beta';
      const senderToken = issueDeviceToken(senderId);
      const otherToken = issueDeviceToken(otherPeerId);

      observerWs = new WebSocket(
        `ws://127.0.0.1:${port}/ws?id=clip_obs_1&name=Observer&simulatePeer=1`,
      );
      await new Promise((resolve, reject) => {
        observerWs.once('open', resolve);
        observerWs.once('error', reject);
      });

      // 1. Peer creates an item via POST /api/clipboard -> records fromId
      const createRes = await fetch(`${baseUrl}/api/clipboard`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AirBridge-Simulated-Peer': '1',
          'X-AirBridge-Device-Token': senderToken,
        },
        body: JSON.stringify({ text: 'secret OTP 842916', from: 'Pixel 9' }),
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();
      assert.equal(created.item.fromId, senderId);

      // 2. Different peer cannot delete sender's item (403)
      const otherDeleteRes = await fetch(
        `${baseUrl}/api/clipboard/${encodeURIComponent(created.item.id)}`,
        {
          method: 'DELETE',
          headers: {
            'X-AirBridge-Simulated-Peer': '1',
            'X-AirBridge-Device-Token': otherToken,
          },
        },
      );
      assert.equal(otherDeleteRes.status, 403);

      // Unauthenticated simulated peer also gets 403
      const anonDeleteRes = await fetch(
        `${baseUrl}/api/clipboard/${encodeURIComponent(created.item.id)}`,
        {
          method: 'DELETE',
          headers: {
            'X-AirBridge-Simulated-Peer': '1',
          },
        },
      );
      assert.equal(anonDeleteRes.status, 403);

      // 3. Original sender can delete their own item -> 200 + clipboard_delete broadcast
      const senderDeleteBroadcast = waitForWsMessage(
        observerWs,
        (msg) => msg.type === 'clipboard_delete' && msg.id === created.item.id,
      );
      const senderDeleteRes = await fetch(
        `${baseUrl}/api/clipboard/${encodeURIComponent(created.item.id)}`,
        {
          method: 'DELETE',
          headers: {
            'X-AirBridge-Simulated-Peer': '1',
            'X-AirBridge-Device-Token': senderToken,
          },
        },
      );
      assert.equal(senderDeleteRes.status, 200);
      const senderDeleteData = await senderDeleteRes.json();
      assert.equal(senderDeleteData.success, true);
      assert.equal(senderDeleteData.id, created.item.id);
      await senderDeleteBroadcast;

      // Deleting the same item again returns 404
      const missingRes = await fetch(
        `${baseUrl}/api/clipboard/${encodeURIComponent(created.item.id)}`,
        {
          method: 'DELETE',
          headers: {
            'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
          },
        },
      );
      assert.equal(missingRes.status, 404);

      // 4. Legacy item without fromId: peer gets 403, host succeeds with 200
      const legacyId = 'clip_legacy_no_fromid';
      await stateStore.recordClipboardItem({
        id: legacyId,
        kind: 'text',
        text: 'legacy entry',
        from: 'Old Device',
        timestamp: Date.now(),
        isUrl: false,
        isPhone: false,
      });

      const peerLegacyDel = await fetch(
        `${baseUrl}/api/clipboard/${encodeURIComponent(legacyId)}`,
        {
          method: 'DELETE',
          headers: {
            'X-AirBridge-Simulated-Peer': '1',
            'X-AirBridge-Device-Token': senderToken,
          },
        },
      );
      assert.equal(peerLegacyDel.status, 403);

      const hostLegacyBroadcast = waitForWsMessage(
        observerWs,
        (msg) => msg.type === 'clipboard_delete' && msg.id === legacyId,
      );
      const hostLegacyDel = await fetch(
        `${baseUrl}/api/clipboard/${encodeURIComponent(legacyId)}`,
        {
          method: 'DELETE',
          headers: {
            'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
          },
        },
      );
      assert.equal(hostLegacyDel.status, 200);
      await hostLegacyBroadcast;

      // 5. WebSocket clipboard_sync records fromId, and delete_clipboard_item enforces host/sender auth
      ownerWs = new WebSocket(
        `ws://127.0.0.1:${port}/ws?name=OwnerPhone&simulatePeer=1`,
      );
      otherWs = new WebSocket(
        `ws://127.0.0.1:${port}/ws?name=OtherPhone&simulatePeer=1`,
      );
      hostWs = new WebSocket(
        `ws://127.0.0.1:${port}/ws?name=MacHost&hostToken=${encodeURIComponent(BOOT_HOST_SECRET)}`,
      );
      const ownerInitPromise = waitForWsMessage(
        ownerWs,
        (msg) => msg.type === 'init' && Boolean(msg.clientId),
      );
      await Promise.all([
        new Promise((resolve, reject) => {
          ownerWs.once('open', resolve);
          ownerWs.once('error', reject);
        }),
        new Promise((resolve, reject) => {
          otherWs.once('open', resolve);
          otherWs.once('error', reject);
        }),
        new Promise((resolve, reject) => {
          hostWs.once('open', resolve);
          hostWs.once('error', reject);
        }),
      ]);
      const ownerInit = await ownerInitPromise;

      const wsItemId = 'clip_ws_item_1';
      const wsSyncPromise = waitForWsMessage(
        observerWs,
        (msg) => msg.type === 'clipboard_sync' && msg.payload?.id === wsItemId,
      );
      ownerWs.send(
        JSON.stringify({
          type: 'clipboard_sync',
          payload: { id: wsItemId, text: 'from ws owner', from: 'OwnerPhone' },
        }),
      );
      const wsSynced = await wsSyncPromise;
      assert.equal(wsSynced.payload.fromId, ownerInit.clientId);

      // Other peer WS cannot delete owner's item
      const denyToastPromise = waitForWsMessage(
        otherWs,
        (msg) =>
          msg.type === 'toast' && /host or original sender/i.test(msg.message),
      );
      otherWs.send(
        JSON.stringify({
          type: 'delete_clipboard_item',
          payload: { id: wsItemId },
        }),
      );
      await denyToastPromise;
      assert.ok(
        stateStore.getState().clipboardHistory.some((c) => c.id === wsItemId),
      );

      // Owner WS can delete their own item
      const wsOwnerDelPromise = waitForWsMessage(
        observerWs,
        (msg) => msg.type === 'clipboard_delete' && msg.id === wsItemId,
      );
      ownerWs.send(
        JSON.stringify({
          type: 'delete_clipboard_item',
          payload: { id: wsItemId },
        }),
      );
      await wsOwnerDelPromise;
      assert.equal(
        stateStore.getState().clipboardHistory.some((c) => c.id === wsItemId),
        false,
      );

      // Keep one surviving item to verify WAL replay keeps survivors and omits deleted items
      const survivorId = 'clip_wal_survivor';
      await stateStore.recordClipboardItem({
        id: survivorId,
        kind: 'text',
        text: 'survives replay',
        from: 'MacHost',
        fromId: 'ws_host_1',
        timestamp: Date.now(),
        isUrl: false,
        isPhone: false,
      });

      // Host WS deletes another peer's item
      const wsHostTargetId = 'clip_ws_host_target';
      const wsHostSyncPromise = waitForWsMessage(
        observerWs,
        (msg) =>
          msg.type === 'clipboard_sync' && msg.payload?.id === wsHostTargetId,
      );
      ownerWs.send(
        JSON.stringify({
          type: 'clipboard_sync',
          payload: {
            id: wsHostTargetId,
            text: 'host will delete me',
            from: 'OwnerPhone',
          },
        }),
      );
      await wsHostSyncPromise;

      const wsHostDelPromise = waitForWsMessage(
        observerWs,
        (msg) => msg.type === 'clipboard_delete' && msg.id === wsHostTargetId,
      );
      hostWs.send(
        JSON.stringify({
          type: 'delete_clipboard_item',
          payload: { id: wsHostTargetId },
        }),
      );
      await wsHostDelPromise;

      // 6. WAL replay verification
      await stateStore.writeQueue;
      const replayedStore = new StateStore(process.env.AIRBRIDGE_DATA_DIR);
      const replayedIds = replayedStore
        .getState()
        .clipboardHistory.map((c) => c.id);
      assert.ok(
        replayedIds.includes(survivorId),
        'surviving item should remain after WAL replay',
      );
      assert.equal(
        replayedIds.includes(created.item.id),
        false,
        'REST-deleted item must not reappear after WAL replay',
      );
      assert.equal(
        replayedIds.includes(legacyId),
        false,
        'host-deleted legacy item must not reappear after WAL replay',
      );
      assert.equal(
        replayedIds.includes(wsItemId),
        false,
        'WS-deleted item must not reappear after WAL replay',
      );
      assert.equal(
        replayedIds.includes(wsHostTargetId),
        false,
        'host WS-deleted item must not reappear after WAL replay',
      );
    } finally {
      Object.assign(state.officeSecurity, prevSec);
      Object.assign(state.roomSettings, prevRoom);
      for (const sock of [observerWs, ownerWs, otherWs, hostWs]) {
        if (sock && sock.readyState === WebSocket.OPEN) {
          sock.close();
        }
      }
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
