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
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
