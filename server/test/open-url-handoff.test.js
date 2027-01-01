const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { WebSocket } = require('ws');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-open-url-handoff-test-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');
process.env.NODE_ENV = 'test';

const { server, stateStore, BOOT_HOST_SECRET } = require('../index');

after(async () => {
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
    const ws = new WebSocket(url, options);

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
      const idx = messages.findIndex(predicate);
      if (idx >= 0) return Promise.resolve(messages[idx]);
      return new Promise((res, rej) => {
        const timer = setTimeout(() => {
          const i = waiters.findIndex((w) => w.resolve === res);
          if (i >= 0) waiters.splice(i, 1);
          rej(new Error('Timed out waiting for WebSocket message'));
        }, timeoutMs);
        waiters.push({ predicate, resolve: res, timer });
      });
    }

    function waitForNextMessage(predicate, timeoutMs = 4000) {
      return new Promise((res, rej) => {
        const timer = setTimeout(() => {
          const i = waiters.findIndex((w) => w.resolve === res);
          if (i >= 0) waiters.splice(i, 1);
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
      resolve({ ws, messages, waitForMessage, waitForNextMessage });
    });

    ws.once('error', (err) => {
      clearTimeout(openTimer);
      reject(err);
    });
  });
}

describe('WebSocket open_url_request bidirectional handoff', () => {
  it('routes validated http/https URLs strictly to the targeted device with verified sender identity', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const hostHeaders = { 'x-airbridge-host-token': BOOT_HOST_SECRET };

    let hostClient;
    let phoneClient;
    let bystanderClient;

    try {
      hostClient = await connectSocket(
        `ws://127.0.0.1:${port}/ws?id=host-mac&name=HostMac&os=macOS`,
        { headers: hostHeaders },
      );
      const hostInit = await hostClient.waitForMessage(
        (m) => m.type === 'init',
      );

      phoneClient = await connectSocket(
        `ws://127.0.0.1:${port}/ws?name=Pixel9&os=Android`,
        { headers: { 'x-airbridge-simulated-peer': 'true' } },
      );
      const phoneInit = await phoneClient.waitForMessage(
        (m) => m.type === 'init',
      );

      bystanderClient = await connectSocket(
        `ws://127.0.0.1:${port}/ws?name=IPadPro&os=iOS`,
        { headers: { 'x-airbridge-simulated-peer': 'true' } },
      );
      await bystanderClient.waitForMessage((m) => m.type === 'init');

      // 1. Non-host phone sends URL to host (spoofed from/fromId must be ignored)
      const hostReceivePromise = hostClient.waitForNextMessage(
        (m) => m.type === 'open_url_request',
      );
      const phoneSentPromise = phoneClient.waitForNextMessage(
        (m) => m.type === 'open_url_sent',
      );

      phoneClient.ws.send(
        JSON.stringify({
          type: 'open_url_request',
          targetDeviceId: hostInit.clientId,
          url: 'https://example.com/article?ref=phone',
          from: 'SpoofedSender',
          fromId: 'spoofed-id',
        }),
      );

      const [hostMsg, phoneAck] = await Promise.all([
        hostReceivePromise,
        phoneSentPromise,
      ]);

      assert.equal(hostMsg.url, 'https://example.com/article?ref=phone');
      assert.equal(hostMsg.targetDeviceId, hostInit.clientId);
      assert.equal(hostMsg.fromId, phoneInit.clientId);
      assert.equal(hostMsg.fromName, 'Pixel9');
      assert.equal(hostMsg.from, 'Pixel9');
      assert.equal(phoneAck.targetDeviceId, hostInit.clientId);
      assert.equal(phoneAck.url, 'https://example.com/article?ref=phone');

      // 2. Host sends URL to phone
      const phoneReceivePromise = phoneClient.waitForNextMessage(
        (m) => m.type === 'open_url_request',
      );
      const hostSentPromise = hostClient.waitForNextMessage(
        (m) => m.type === 'open_url_sent',
      );

      hostClient.ws.send(
        JSON.stringify({
          type: 'open_url_request',
          targetDeviceId: phoneInit.clientId,
          url: 'http://docs.example.org/guide',
        }),
      );

      const [phoneMsg, hostAck] = await Promise.all([
        phoneReceivePromise,
        hostSentPromise,
      ]);

      assert.equal(phoneMsg.url, 'http://docs.example.org/guide');
      assert.equal(phoneMsg.targetDeviceId, phoneInit.clientId);
      assert.equal(phoneMsg.fromId, hostInit.clientId);
      assert.equal(phoneMsg.fromName, 'HostMac');
      assert.equal(hostAck.targetDeviceId, phoneInit.clientId);

      // Wait briefly to confirm bystander never received any open_url_request
      await new Promise((r) => setTimeout(r, 80));
      const bystanderUrls = bystanderClient.messages.filter(
        (m) => m.type === 'open_url_request',
      );
      assert.equal(bystanderUrls.length, 0);
    } finally {
      await Promise.all([
        closeSocket(hostClient?.ws),
        closeSocket(phoneClient?.ws),
        closeSocket(bystanderClient?.ws),
      ]);
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('rejects disallowed schemes, malformed/oversized URLs, offline targets, and enforces per-socket rate limits', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const hostHeaders = { 'x-airbridge-host-token': BOOT_HOST_SECRET };

    let hostClient;
    let peerClient;
    let rateClient;

    try {
      hostClient = await connectSocket(
        `ws://127.0.0.1:${port}/ws?id=host-mac-2&name=HostMac&os=macOS`,
        { headers: hostHeaders },
      );
      const hostInit = await hostClient.waitForMessage(
        (m) => m.type === 'init',
      );

      peerClient = await connectSocket(
        `ws://127.0.0.1:${port}/ws?name=PhoneVal&os=iOS`,
      );
      await peerClient.waitForMessage((m) => m.type === 'init');

      // Disallowed javascript: scheme
      const jsErrPromise = peerClient.waitForNextMessage(
        (m) => m.type === 'open_url_error',
      );
      peerClient.ws.send(
        JSON.stringify({
          type: 'open_url_request',
          targetDeviceId: hostInit.clientId,
          url: 'javascript:alert(1)',
        }),
      );
      const jsErr = await jsErrPromise;
      assert.equal(jsErr.reason, 'invalid_url');

      // Disallowed file: scheme
      const fileErrPromise = peerClient.waitForNextMessage(
        (m) => m.type === 'open_url_error',
      );
      peerClient.ws.send(
        JSON.stringify({
          type: 'open_url_request',
          targetDeviceId: hostInit.clientId,
          url: 'file:///etc/passwd',
        }),
      );
      const fileErr = await fileErrPromise;
      assert.equal(fileErr.reason, 'invalid_url');

      // Oversized URL (>2048 chars)
      const longErrPromise = peerClient.waitForNextMessage(
        (m) => m.type === 'open_url_error',
      );
      peerClient.ws.send(
        JSON.stringify({
          type: 'open_url_request',
          targetDeviceId: hostInit.clientId,
          url: `https://example.com/${'a'.repeat(2100)}`,
        }),
      );
      const longErr = await longErrPromise;
      assert.equal(longErr.reason, 'url_too_long');

      // Offline target device
      const offlineErrPromise = peerClient.waitForNextMessage(
        (m) => m.type === 'open_url_error',
      );
      peerClient.ws.send(
        JSON.stringify({
          type: 'open_url_request',
          targetDeviceId: 'offline-device-xyz',
          url: 'https://example.com/offline',
        }),
      );
      const offlineErr = await offlineErrPromise;
      assert.equal(offlineErr.reason, 'target_offline');

      // Missing target device
      const missingTargetPromise = peerClient.waitForNextMessage(
        (m) => m.type === 'open_url_error',
      );
      peerClient.ws.send(
        JSON.stringify({
          type: 'open_url_request',
          targetDeviceId: '   ',
          url: 'https://example.com',
        }),
      );
      const missingTargetErr = await missingTargetPromise;
      assert.equal(missingTargetErr.reason, 'invalid_target');

      // Verify host received ZERO open_url_request events from all invalid attempts
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(
        hostClient.messages.filter((m) => m.type === 'open_url_request').length,
        0,
      );

      // Rate limit: 6th request within window from a fresh socket is rejected with rate_limited
      rateClient = await connectSocket(
        `ws://127.0.0.1:${port}/ws?name=RatePeer&os=Android`,
      );
      await rateClient.waitForMessage((m) => m.type === 'init');

      for (let i = 0; i < 5; i++) {
        const sentPromise = rateClient.waitForNextMessage(
          (m) => m.type === 'open_url_sent',
        );
        rateClient.ws.send(
          JSON.stringify({
            type: 'open_url_request',
            targetDeviceId: hostInit.clientId,
            url: `https://example.com/item-${i}`,
          }),
        );
        await sentPromise;
      }

      const rateErrPromise = rateClient.waitForNextMessage(
        (m) => m.type === 'open_url_error',
      );
      rateClient.ws.send(
        JSON.stringify({
          type: 'open_url_request',
          targetDeviceId: hostInit.clientId,
          url: 'https://example.com/item-overflow',
        }),
      );
      const rateErr = await rateErrPromise;
      assert.equal(rateErr.reason, 'rate_limited');
    } finally {
      await Promise.all([
        closeSocket(hostClient?.ws),
        closeSocket(peerClient?.ws),
        closeSocket(rateClient?.ws),
      ]);
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('blocks unauthenticated and pending-approval Office Mode sockets from sending open_url_request', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const hostHeaders = { 'x-airbridge-host-token': BOOT_HOST_SECRET };
    const state = stateStore.getState();
    const prevOffice = { ...state.officeSecurity };
    const prevApproved = Array.isArray(state.approvedDevices)
      ? [...state.approvedDevices]
      : [];

    let hostClient;
    let pendingPeer;

    try {
      state.officeSecurity = {
        ...prevOffice,
        enabled: true,
        pin: '4321',
        requireApproval: true,
      };
      state.approvedDevices = [];

      hostClient = await connectSocket(
        `ws://127.0.0.1:${port}/ws?id=host-office&name=OfficeHost&os=macOS`,
        { headers: hostHeaders },
      );
      const hostInit = await hostClient.waitForMessage(
        (m) => m.type === 'init',
      );

      // 1. Unauthenticated peer without PIN is rejected at WS upgrade (HTTP 401)
      await assert.rejects(
        connectSocket(`ws://127.0.0.1:${port}/ws?name=GuestPhone&os=Android`, {
          headers: { 'x-airbridge-simulated-peer': 'true' },
        }),
        /401/,
      );

      // 2. Peer with PIN but pending host approval cannot send open_url_request
      pendingPeer = await connectSocket(
        `ws://127.0.0.1:${port}/ws?name=PendingPhone&os=Android`,
        {
          headers: {
            'x-airbridge-simulated-peer': 'true',
            'x-airbridge-pin': '4321',
          },
        },
      );
      await pendingPeer.waitForMessage((m) => m.type === 'auth_required');

      const authReqPromise = pendingPeer.waitForNextMessage(
        (m) => m.type === 'auth_required',
      );
      pendingPeer.ws.send(
        JSON.stringify({
          type: 'open_url_request',
          targetDeviceId: hostInit.clientId,
          url: 'https://example.com/secret',
        }),
      );
      await authReqPromise;

      await new Promise((r) => setTimeout(r, 80));
      assert.equal(
        hostClient.messages.filter((m) => m.type === 'open_url_request').length,
        0,
      );
    } finally {
      state.officeSecurity = prevOffice;
      state.approvedDevices = prevApproved;
      await Promise.all([
        closeSocket(hostClient?.ws),
        closeSocket(pendingPeer?.ws),
      ]);
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
