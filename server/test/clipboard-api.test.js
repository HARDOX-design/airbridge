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

      const clientSuppliedWsId = 'clip_ws_item_1';
      const wsSyncPromise = waitForWsMessage(
        observerWs,
        (msg) =>
          msg.type === 'clipboard_sync' &&
          msg.payload?.text === 'from ws owner',
      );
      ownerWs.send(
        JSON.stringify({
          type: 'clipboard_sync',
          payload: {
            id: clientSuppliedWsId,
            text: 'from ws owner',
            from: 'OwnerPhone',
          },
        }),
      );
      const wsSynced = await wsSyncPromise;
      const wsItemId = wsSynced.payload.id;
      assert.ok(typeof wsItemId === 'string' && wsItemId.startsWith('clip_'));
      assert.notEqual(wsItemId, clientSuppliedWsId);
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
      const clientSuppliedHostTargetId = 'clip_ws_host_target';
      const wsHostSyncPromise = waitForWsMessage(
        observerWs,
        (msg) =>
          msg.type === 'clipboard_sync' &&
          msg.payload?.text === 'host will delete me',
      );
      ownerWs.send(
        JSON.stringify({
          type: 'clipboard_sync',
          payload: {
            id: clientSuppliedHostTargetId,
            text: 'host will delete me',
            from: 'OwnerPhone',
          },
        }),
      );
      const wsHostSynced = await wsHostSyncPromise;
      const wsHostTargetId = wsHostSynced.payload.id;
      assert.ok(
        typeof wsHostTargetId === 'string' &&
          wsHostTargetId.startsWith('clip_'),
      );
      assert.notEqual(wsHostTargetId, clientSuppliedHostTargetId);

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

describe('PATCH /api/clipboard/:id/pin & pinned clip retention', () => {
  it('toggles pin with WS broadcast, enforces 20-pin cap and room policy, survives 101 unpinned clips and default clear, and replays via WAL', async () => {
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

    try {
      await stateStore.recordClipboardClear({ includePinned: true });

      observerWs = new WebSocket(
        `ws://127.0.0.1:${port}/ws?id=clip_pin_obs&name=Observer&simulatePeer=1`,
      );
      await new Promise((resolve, reject) => {
        observerWs.once('open', resolve);
        observerWs.once('error', reject);
      });

      // 1. Unknown ID returns 404
      const missingRes = await fetch(
        `${baseUrl}/api/clipboard/nonexistent_pin_id/pin`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pinned: true }),
        },
      );
      assert.equal(missingRes.status, 404);

      // 2. Create a clip and pin it -> broadcasts clipboard_pin
      const createRes = await fetch(`${baseUrl}/api/clipboard`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: 'docker compose up --build -d',
          from: 'MacBook Pro',
        }),
      });
      assert.equal(createRes.status, 201);
      const { item: pinnedTarget } = await createRes.json();

      const pinBroadcastPromise = waitForWsMessage(
        observerWs,
        (msg) =>
          msg.type === 'clipboard_pin' &&
          msg.id === pinnedTarget.id &&
          msg.pinned === true,
      );

      const pinRes = await fetch(
        `${baseUrl}/api/clipboard/${encodeURIComponent(pinnedTarget.id)}/pin`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pinned: true }),
        },
      );
      assert.equal(pinRes.status, 200);
      const pinData = await pinRes.json();
      assert.equal(pinData.success, true);
      assert.equal(pinData.item.pinned, true);
      assert.equal(typeof pinData.item.pinnedAt, 'number');

      const pinBroadcast = await pinBroadcastPromise;
      assert.equal(pinBroadcast.item.pinned, true);

      // 3. Non-host peer blocked when allowClipboard === false
      state.roomSettings.allowClipboard = false;
      const blockedRes = await fetch(
        `${baseUrl}/api/clipboard/${encodeURIComponent(pinnedTarget.id)}/pin`,
        {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            'X-AirBridge-Simulated-Peer': '1',
          },
          body: JSON.stringify({ pinned: false }),
        },
      );
      assert.equal(blockedRes.status, 403);
      state.roomSettings.allowClipboard = true;

      // 4. Add 101 new unpinned clips -> pinned clip must NOT be evicted
      for (let i = 0; i < 101; i += 1) {
        await stateStore.recordClipboardItem({
          id: `unpinned_flood_${i}`,
          kind: 'text',
          text: `flood clip ${i}`,
          from: 'FloodPeer',
          timestamp: Date.now() + i,
          isUrl: false,
          isPhone: false,
        });
      }

      const afterFlood = stateStore.getState().clipboardHistory;
      assert.ok(
        afterFlood.some((c) => c.id === pinnedTarget.id && c.pinned === true),
        'pinned clip must survive 101 new unpinned clips',
      );
      const unpinnedAfterFlood = afterFlood.filter((c) => c.pinned !== true);
      assert.equal(
        unpinnedAfterFlood.length,
        100,
        'unpinned clips must remain capped at 100',
      );

      // 5. Default POST /api/clipboard/clear preserves pinned clips and clears unpinned
      const clearBroadcastPromise = waitForWsMessage(
        observerWs,
        (msg) => msg.type === 'clipboard_cleared',
      );
      const clearRes = await fetch(`${baseUrl}/api/clipboard/clear`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
        },
      });
      assert.equal(clearRes.status, 200);
      const clearData = await clearRes.json();
      assert.equal(clearData.preservedPinned, true);
      const clearBroadcast = await clearBroadcastPromise;
      assert.equal(clearBroadcast.preservedPinned, true);

      const afterClear = stateStore.getState().clipboardHistory;
      assert.equal(afterClear.length, 1);
      assert.equal(afterClear[0].id, pinnedTarget.id);
      assert.equal(afterClear[0].pinned, true);

      // 6. Enforce 20-pin cap per room (1 already pinned, pin 19 more, 21st returns 409)
      for (let i = 0; i < 19; i += 1) {
        const extraId = `pin_cap_item_${i}`;
        await stateStore.recordClipboardItem({
          id: extraId,
          kind: 'text',
          text: `pinned item ${i}`,
          from: 'Host',
          timestamp: Date.now() + 200 + i,
          isUrl: false,
          isPhone: false,
        });
        const r = await fetch(
          `${baseUrl}/api/clipboard/${encodeURIComponent(extraId)}/pin`,
          {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ pinned: true }),
          },
        );
        assert.equal(r.status, 200);
      }

      const overflowId = 'pin_cap_overflow';
      await stateStore.recordClipboardItem({
        id: overflowId,
        kind: 'text',
        text: '21st clip',
        from: 'Host',
        timestamp: Date.now() + 500,
        isUrl: false,
        isPhone: false,
      });
      const overflowRes = await fetch(
        `${baseUrl}/api/clipboard/${encodeURIComponent(overflowId)}/pin`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pinned: true }),
        },
      );
      assert.equal(overflowRes.status, 409);
      const overflowData = await overflowRes.json();
      assert.equal(overflowData.code, 'CLIPBOARD_PIN_LIMIT');

      // 7. Unpinning frees a slot and replays cleanly via WAL
      const unpinRes = await fetch(
        `${baseUrl}/api/clipboard/${encodeURIComponent(pinnedTarget.id)}/pin`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pinned: false }),
        },
      );
      assert.equal(unpinRes.status, 200);
      const unpinData = await unpinRes.json();
      assert.equal(unpinData.item.pinned, false);

      await stateStore.writeQueue;
      const replayed = new StateStore(process.env.AIRBRIDGE_DATA_DIR);
      const replayedClips = replayed.getState().clipboardHistory;
      const replayedPinned = replayedClips.filter((c) => c.pinned === true);
      assert.equal(replayedPinned.length, 19);
      const replayedTarget = replayedClips.find(
        (c) => c.id === pinnedTarget.id,
      );
      assert.ok(replayedTarget);
      assert.equal(replayedTarget.pinned, false);
    } finally {
      Object.assign(state.officeSecurity, prevSec);
      Object.assign(state.roomSettings, prevRoom);
      if (observerWs && observerWs.readyState === WebSocket.OPEN) {
        observerWs.close();
      }
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('Server-side clipboard ID generation & overwrite protection', () => {
  it('ignores client-supplied IDs on HTTP POST and WS clipboard_sync, preserves host pinned clips, and blocks StateStore ID overwrites', async () => {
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
    let peerWs = null;

    try {
      await stateStore.recordClipboardClear({ includePinned: true });

      const hostDeviceId = 'host_device_owner';
      const peerDeviceId = 'peer_attacker_beta';
      const hostToken = issueDeviceToken(hostDeviceId);
      const peerToken = issueDeviceToken(peerDeviceId);

      observerWs = new WebSocket(
        `ws://127.0.0.1:${port}/ws?id=clip_overwrite_obs&name=Observer&simulatePeer=1`,
      );
      peerWs = new WebSocket(
        `ws://127.0.0.1:${port}/ws?id=${encodeURIComponent(peerDeviceId)}&name=PeerB&simulatePeer=1`,
      );
      await Promise.all([
        new Promise((resolve, reject) => {
          observerWs.once('open', resolve);
          observerWs.once('error', reject);
        }),
        new Promise((resolve, reject) => {
          peerWs.once('open', resolve);
          peerWs.once('error', reject);
        }),
      ]);

      // 1. Host creates and pins a clip for the HTTP overwrite attempt
      const hostHttpCreateRes = await fetch(`${baseUrl}/api/clipboard`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
          'X-AirBridge-Device-Token': hostToken,
        },
        body: JSON.stringify({
          id: 'client_ignored_host_http_id',
          text: 'host-pinned-http-secret',
          from: 'MacHost',
        }),
      });
      assert.equal(hostHttpCreateRes.status, 201);
      const { item: hostHttpItem } = await hostHttpCreateRes.json();
      assert.notEqual(hostHttpItem.id, 'client_ignored_host_http_id');
      assert.equal(hostHttpItem.fromId, hostDeviceId);

      const hostHttpPinRes = await fetch(
        `${baseUrl}/api/clipboard/${encodeURIComponent(hostHttpItem.id)}/pin`,
        {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({ pinned: true }),
        },
      );
      assert.equal(hostHttpPinRes.status, 200);

      // Non-host peer attempts to overwrite hostHttpItem.id via POST /api/clipboard
      const peerHttpRes = await fetch(`${baseUrl}/api/clipboard`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AirBridge-Simulated-Peer': '1',
          'X-AirBridge-Device-Token': peerToken,
        },
        body: JSON.stringify({
          id: hostHttpItem.id,
          text: 'peer-http-overwrite-marker',
          from: 'PeerB',
        }),
      });
      assert.equal(peerHttpRes.status, 201);
      const { item: peerHttpItem } = await peerHttpRes.json();
      assert.notEqual(peerHttpItem.id, hostHttpItem.id);
      assert.equal(peerHttpItem.fromId, peerDeviceId);

      const storedHostHttp = stateStore
        .getState()
        .clipboardHistory.find((c) => c.id === hostHttpItem.id);
      assert.ok(storedHostHttp);
      assert.equal(storedHostHttp.text, 'host-pinned-http-secret');
      assert.equal(storedHostHttp.fromId, hostDeviceId);
      assert.equal(storedHostHttp.pinned, true);

      const peerDeleteHttpRes = await fetch(
        `${baseUrl}/api/clipboard/${encodeURIComponent(hostHttpItem.id)}`,
        {
          method: 'DELETE',
          headers: {
            'X-AirBridge-Simulated-Peer': '1',
            'X-AirBridge-Device-Token': peerToken,
          },
        },
      );
      assert.equal(peerDeleteHttpRes.status, 403);

      // 2. Host creates and pins a clip for the WebSocket overwrite attempt
      const hostWsCreateRes = await fetch(`${baseUrl}/api/clipboard`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
          'X-AirBridge-Device-Token': hostToken,
        },
        body: JSON.stringify({
          text: 'host-pinned-ws-secret',
          from: 'MacHost',
        }),
      });
      assert.equal(hostWsCreateRes.status, 201);
      const { item: hostWsItem } = await hostWsCreateRes.json();

      const hostWsPinRes = await fetch(
        `${baseUrl}/api/clipboard/${encodeURIComponent(hostWsItem.id)}/pin`,
        {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({ pinned: true }),
        },
      );
      assert.equal(hostWsPinRes.status, 200);

      const peerWsBroadcastPromise = waitForWsMessage(
        observerWs,
        (msg) =>
          msg.type === 'clipboard_sync' &&
          msg.payload?.text === 'peer-ws-overwrite-marker',
      );
      peerWs.send(
        JSON.stringify({
          type: 'clipboard_sync',
          payload: {
            id: hostWsItem.id,
            text: 'peer-ws-overwrite-marker',
            from: 'PeerB',
          },
        }),
      );
      const peerWsBroadcast = await peerWsBroadcastPromise;
      assert.notEqual(peerWsBroadcast.payload.id, hostWsItem.id);

      const storedHostWs = stateStore
        .getState()
        .clipboardHistory.find((c) => c.id === hostWsItem.id);
      assert.ok(storedHostWs);
      assert.equal(storedHostWs.text, 'host-pinned-ws-secret');
      assert.equal(storedHostWs.fromId, hostDeviceId);
      assert.equal(storedHostWs.pinned, true);

      const peerDeleteWsRes = await fetch(
        `${baseUrl}/api/clipboard/${encodeURIComponent(hostWsItem.id)}`,
        {
          method: 'DELETE',
          headers: {
            'X-AirBridge-Simulated-Peer': '1',
            'X-AirBridge-Device-Token': peerToken,
          },
        },
      );
      assert.equal(peerDeleteWsRes.status, 403);

      // 3. Defense-in-depth: StateStore.recordClipboardItem rejects colliding IDs
      await stateStore.recordClipboardItem({
        id: hostHttpItem.id,
        kind: 'text',
        text: 'direct-store-overwrite-attempt',
        from: 'PeerB',
        fromId: peerDeviceId,
        pinned: false,
        timestamp: Date.now(),
        isUrl: false,
        isPhone: false,
      });

      const afterDirectCollision = stateStore
        .getState()
        .clipboardHistory.find((c) => c.id === hostHttpItem.id);
      assert.ok(afterDirectCollision);
      assert.equal(afterDirectCollision.text, 'host-pinned-http-secret');
      assert.equal(afterDirectCollision.fromId, hostDeviceId);
      assert.equal(afterDirectCollision.pinned, true);

      await stateStore.writeQueue;
      const replayed = new StateStore(process.env.AIRBRIDGE_DATA_DIR);
      const replayedHostHttp = replayed
        .getState()
        .clipboardHistory.find((c) => c.id === hostHttpItem.id);
      assert.ok(replayedHostHttp);
      assert.equal(replayedHostHttp.text, 'host-pinned-http-secret');
      assert.equal(replayedHostHttp.fromId, hostDeviceId);
      assert.equal(replayedHostHttp.pinned, true);
    } finally {
      Object.assign(state.officeSecurity, prevSec);
      Object.assign(state.roomSettings, prevRoom);
      for (const sock of [observerWs, peerWs]) {
        if (sock && sock.readyState === WebSocket.OPEN) {
          sock.close();
        }
      }
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('returns HTTP 501 with CLIPBOARD_TOOL_MISSING and install hint when Linux image tools are absent or xsel-only', async () => {
    const express = require('express');
    const http = require('http');
    const { createClipboardRouter } = require('../routes/clipboard');
    const { probeOsClipboardCapabilities } = require('../lib/osClipboard');

    let currentCaps = probeOsClipboardCapabilities({
      platform: 'linux',
      env: { DISPLAY: ':0' },
      lookPath: (name) => (name === 'xsel' ? '/usr/bin/xsel' : ''),
    });

    const app = express();
    app.use(express.json());
    app.use(
      '/api/clipboard',
      createClipboardRouter({
        stateStore,
        broadcast: () => {},
        getDefaultSenderName: () => 'Host',
        writeOsClipboard: async () => true,
        writeOsClipboardImage: async () => true,
        getHostClipboardCapabilities: () => currentCaps,
        clipboardImageStore: {
          resolveImageFile: async () => ({
            filePath: '/tmp/nonexistent.png',
            mimeType: 'image/png',
          }),
        },
      }),
    );

    const testServer = http.createServer(app);
    await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));
    const port = testServer.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // 1. xsel-only X11 host returns 501 with CLIPBOARD_TOOL_MISSING and xclip hint
      const xselRes = await fetch(
        `${baseUrl}/api/clipboard/image/img_1/copy-host`,
        {
          method: 'POST',
          headers: { 'X-AirBridge-Host-Token': BOOT_HOST_SECRET },
        },
      );
      assert.equal(xselRes.status, 501);
      const xselBody = await xselRes.json();
      assert.equal(xselBody.code, 'CLIPBOARD_TOOL_MISSING');
      assert.equal(xselBody.displayServer, 'x11');
      assert.match(xselBody.hint, /xclip/);
      assert.equal(xselBody.hostClipboard.status, 'partial');
      assert.equal(xselBody.hostClipboard.canWriteImage, false);

      // 2. Wayland missing tools returns 501 with wl-clipboard hint
      currentCaps = probeOsClipboardCapabilities({
        platform: 'linux',
        env: { WAYLAND_DISPLAY: 'wayland-0' },
        lookPath: () => '',
      });
      const waylandRes = await fetch(
        `${baseUrl}/api/clipboard/image/img_1/copy-host`,
        {
          method: 'POST',
          headers: { 'X-AirBridge-Host-Token': BOOT_HOST_SECRET },
        },
      );
      assert.equal(waylandRes.status, 501);
      const waylandBody = await waylandRes.json();
      assert.equal(waylandBody.code, 'CLIPBOARD_TOOL_MISSING');
      assert.equal(waylandBody.displayServer, 'wayland');
      assert.match(waylandBody.hint, /wl-clipboard/);

      // 3. Headless Linux returns 501 with CLIPBOARD_UNAVAILABLE and empty hint
      currentCaps = probeOsClipboardCapabilities({
        platform: 'linux',
        env: {},
        lookPath: () => '',
      });
      const headlessRes = await fetch(
        `${baseUrl}/api/clipboard/image/img_1/copy-host`,
        {
          method: 'POST',
          headers: { 'X-AirBridge-Host-Token': BOOT_HOST_SECRET },
        },
      );
      assert.equal(headlessRes.status, 501);
      const headlessBody = await headlessRes.json();
      assert.equal(headlessBody.code, 'CLIPBOARD_UNAVAILABLE');
      assert.equal(headlessBody.displayServer, 'none');
      assert.equal(headlessBody.hint, '');
    } finally {
      testServer.closeAllConnections?.();
      await new Promise((resolve) => testServer.close(resolve));
    }
  });

  it('exposes hostClipboard status on GET /api/info and GET /api/diagnostics', async () => {
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const infoRes = await fetch(`${baseUrl}/api/info`);
      assert.equal(infoRes.status, 200);
      const infoBody = await infoRes.json();
      assert.ok(infoBody.hostClipboard);
      assert.equal(typeof infoBody.hostClipboard.displayServer, 'string');
      assert.ok(
        ['ready', 'partial', 'unavailable'].includes(
          infoBody.hostClipboard.status,
        ),
      );
      assert.equal(typeof infoBody.hostClipboard.canWriteImage, 'boolean');

      const diagRes = await fetch(`${baseUrl}/api/diagnostics`);
      assert.equal(diagRes.status, 200);
      const diagBody = await diagRes.json();
      assert.ok(diagBody.hostClipboard);
      assert.deepEqual(diagBody.hostClipboard, infoBody.hostClipboard);
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('POST /api/clipboard/delete-batch', () => {
  it('enforces auth/validation, deletes multiple clips in one broadcast, and replays via WAL', async () => {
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

    try {
      const senderId = 'peer_batch_alpha';
      const otherPeerId = 'peer_batch_beta';
      const senderToken = issueDeviceToken(senderId);
      const otherToken = issueDeviceToken(otherPeerId);

      observerWs = new WebSocket(
        `ws://127.0.0.1:${port}/ws?id=clip_batch_obs&name=Observer&simulatePeer=1`,
      );
      await new Promise((resolve, reject) => {
        observerWs.once('open', resolve);
        observerWs.once('error', reject);
      });

      const receivedBatchEvents = [];
      observerWs.on('message', (raw) => {
        try {
          const msg = JSON.parse(raw.toString());
          if (msg.type === 'clipboard_delete_batch') {
            receivedBatchEvents.push(msg);
          }
        } catch {
          // ignore non-JSON
        }
      });

      const createClip = async (text, token) => {
        const res = await fetch(`${baseUrl}/api/clipboard`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-AirBridge-Simulated-Peer': '1',
            'X-AirBridge-Device-Token': token,
          },
          body: JSON.stringify({ text, from: 'Test Device' }),
        });
        assert.equal(res.status, 201);
        const body = await res.json();
        return body.item;
      };

      const itemA1 = await createClip('batch-alpha-1', senderToken);
      const itemA2 = await createClip('batch-alpha-2', senderToken);
      const itemB1 = await createClip('batch-beta-1', otherToken);
      const itemKeep = await createClip('batch-keep', otherToken);

      // 1. Validation: empty array returns 400
      const emptyRes = await fetch(`${baseUrl}/api/clipboard/delete-batch`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ ids: [] }),
      });
      assert.equal(emptyRes.status, 400);

      // 2. Fail-closed 403 when non-host peer includes another peer's item
      const mixedRes = await fetch(`${baseUrl}/api/clipboard/delete-batch`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AirBridge-Simulated-Peer': '1',
          'X-AirBridge-Device-Token': senderToken,
        },
        body: JSON.stringify({ ids: [itemA1.id, itemB1.id] }),
      });
      assert.equal(mixedRes.status, 403);
      const mixedBody = await mixedRes.json();
      assert.deepEqual(mixedBody.forbiddenIds, [itemB1.id]);
      assert.ok(
        stateStore.getState().clipboardHistory.some((c) => c.id === itemA1.id),
      );

      // 3. Peer can batch-delete their own items in a single broadcast
      const peerBatchBroadcast = waitForWsMessage(
        observerWs,
        (msg) => msg.type === 'clipboard_delete_batch',
      );
      const peerBatchRes = await fetch(
        `${baseUrl}/api/clipboard/delete-batch`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-AirBridge-Simulated-Peer': '1',
            'X-AirBridge-Device-Token': senderToken,
          },
          body: JSON.stringify({ ids: [itemA1.id, itemA2.id, 'clip_missing'] }),
        },
      );
      assert.equal(peerBatchRes.status, 200);
      const peerBatchBody = await peerBatchRes.json();
      assert.equal(peerBatchBody.success, true);
      assert.deepEqual(peerBatchBody.deletedIds, [itemA1.id, itemA2.id]);
      assert.deepEqual(peerBatchBody.notFoundIds, ['clip_missing']);
      const broadcastMsg = await peerBatchBroadcast;
      assert.deepEqual(broadcastMsg.ids, [itemA1.id, itemA2.id]);

      // 4. Host with host token can batch-delete any peer's item
      const hostBatchBroadcast = waitForWsMessage(
        observerWs,
        (msg) => msg.type === 'clipboard_delete_batch',
      );
      const hostBatchRes = await fetch(
        `${baseUrl}/api/clipboard/delete-batch`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({ ids: [itemB1.id] }),
        },
      );
      assert.equal(hostBatchRes.status, 200);
      await hostBatchBroadcast;

      // Exactly 2 batch broadcasts total (1 for peer batch, 1 for host batch)
      assert.equal(receivedBatchEvents.length, 2);

      // 5. All-missing batch returns 404
      const missingRes = await fetch(`${baseUrl}/api/clipboard/delete-batch`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ ids: [itemA1.id, itemB1.id] }),
      });
      assert.equal(missingRes.status, 404);

      // 6. Verify remaining state and WAL replay consistency
      await stateStore.flush();
      const remainingIds = stateStore
        .getState()
        .clipboardHistory.map((c) => c.id);
      assert.ok(!remainingIds.includes(itemA1.id));
      assert.ok(!remainingIds.includes(itemA2.id));
      assert.ok(!remainingIds.includes(itemB1.id));
      assert.ok(remainingIds.includes(itemKeep.id));
    } finally {
      Object.assign(state.officeSecurity, prevSec);
      Object.assign(state.roomSettings, prevRoom);
      if (observerWs && observerWs.readyState === WebSocket.OPEN) {
        observerWs.close();
      }
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
