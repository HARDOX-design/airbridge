const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { WebSocket } = require('ws');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-ws-live-names-test-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');
process.env.NODE_ENV = 'test';

const { server, stateStore } = require('../index');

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
      resolve({ ws, waitForMessage, waitForNextMessage });
    });

    ws.once('error', (err) => {
      clearTimeout(openTimer);
      reject(err);
    });
  });
}

describe('WebSocket live device name resolution', () => {
  it('resolves custom names after identify, falls back to initial name, and preserves explicit payload.from overrides', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    let sender;
    let peer;

    try {
      sender = await connectSocket(
        `ws://127.0.0.1:${port}/ws?name=DefaultPhone&os=Android`,
      );
      const senderInit = await sender.waitForMessage((m) => m.type === 'init');
      const initialName = senderInit.deviceInfo.name;
      assert.equal(initialName, 'DefaultPhone');

      peer = await connectSocket(
        `ws://127.0.0.1:${port}/ws?name=PeerLaptop&os=macOS`,
      );
      const peerInit = await peer.waitForMessage((m) => m.type === 'init');

      // 1. Before identify: handlers fall back to initialDeviceInfo.name
      const preIdentifyRing = peer.waitForNextMessage(
        (m) => m.type === 'ring_device',
      );
      sender.ws.send(JSON.stringify({ type: 'ring_device', target: 'all' }));
      assert.equal((await preIdentifyRing).from, initialName);

      // Blank/whitespace identify name also keeps fallback to initialDeviceInfo.name
      sender.ws.send(
        JSON.stringify({
          type: 'identify',
          payload: { name: '   ' },
        }),
      );

      const afterBlankPing = peer.waitForNextMessage(
        (m) =>
          m.type === 'toast' &&
          typeof m.message === 'string' &&
          m.message.startsWith('Ping received from '),
      );
      sender.ws.send(JSON.stringify({ type: 'ping_host' }));
      assert.equal(
        (await afterBlankPing).message,
        `Ping received from ${initialName}`,
      );

      // 2. Identify with custom name
      const customName = 'Studio Pixel 9';
      const devicesUpdated = peer.waitForNextMessage(
        (m) =>
          m.type === 'devices_update' &&
          Array.isArray(m.devices) &&
          m.devices.some(
            (d) => d.id === senderInit.clientId && d.name === customName,
          ),
      );
      sender.ws.send(
        JSON.stringify({
          type: 'identify',
          payload: { name: `  ${customName}  ` },
        }),
      );
      await devicesUpdated;

      // ring_device uses live custom name
      const ringAfterIdentify = peer.waitForNextMessage(
        (m) => m.type === 'ring_device',
      );
      sender.ws.send(JSON.stringify({ type: 'ring_device', target: 'all' }));
      assert.equal((await ringAfterIdentify).from, customName);

      // ping_host uses live custom name
      const pingHostAfterIdentify = peer.waitForNextMessage(
        (m) =>
          m.type === 'toast' &&
          typeof m.message === 'string' &&
          m.message.startsWith('Ping received from '),
      );
      sender.ws.send(JSON.stringify({ type: 'ping_host' }));
      assert.equal(
        (await pingHostAfterIdentify).message,
        `Ping received from ${customName}`,
      );

      // ping_mac uses live custom name
      const pingMacAfterIdentify = peer.waitForNextMessage(
        (m) =>
          m.type === 'toast' &&
          typeof m.message === 'string' &&
          m.message.startsWith('Ping received from '),
      );
      sender.ws.send(JSON.stringify({ type: 'ping_mac' }));
      assert.equal(
        (await pingMacAfterIdentify).message,
        `Ping received from ${customName}`,
      );

      // clipboard_sync without payload.from uses live custom name
      const clipFallback = peer.waitForNextMessage(
        (m) => m.type === 'clipboard_sync',
      );
      sender.ws.send(
        JSON.stringify({
          type: 'clipboard_sync',
          payload: { text: 'hello clipboard' },
        }),
      );
      assert.equal((await clipFallback).payload.from, customName);

      // clipboard_sync with explicit payload.from keeps override
      const clipExplicit = peer.waitForNextMessage(
        (m) => m.type === 'clipboard_sync',
      );
      sender.ws.send(
        JSON.stringify({
          type: 'clipboard_sync',
          payload: { text: 'hello override', from: 'Explicit Clip Alias' },
        }),
      );
      assert.equal((await clipExplicit).payload.from, 'Explicit Clip Alias');

      // send_message (broadcast) without payload.from uses live custom name
      const broadcastChatFallback = peer.waitForNextMessage(
        (m) => m.type === 'chat_message' && !m.payload.targetId,
      );
      sender.ws.send(
        JSON.stringify({
          type: 'send_message',
          payload: { text: 'hello room' },
        }),
      );
      assert.equal((await broadcastChatFallback).payload.from, customName);

      // send_message (broadcast) with explicit payload.from keeps override
      const broadcastChatExplicit = peer.waitForNextMessage(
        (m) => m.type === 'chat_message' && !m.payload.targetId,
      );
      sender.ws.send(
        JSON.stringify({
          type: 'send_message',
          payload: { text: 'hello room explicit', from: 'Explicit Room Alias' },
        }),
      );
      assert.equal(
        (await broadcastChatExplicit).payload.from,
        'Explicit Room Alias',
      );

      // send_message (private) without payload.from uses live custom name
      const privateChatFallback = peer.waitForNextMessage(
        (m) =>
          m.type === 'chat_message' && m.payload.targetId === peerInit.clientId,
      );
      sender.ws.send(
        JSON.stringify({
          type: 'send_message',
          payload: { text: 'hello dm', targetId: peerInit.clientId },
        }),
      );
      assert.equal((await privateChatFallback).payload.from, customName);

      // send_message (private) with explicit payload.from keeps override
      const privateChatExplicit = peer.waitForNextMessage(
        (m) =>
          m.type === 'chat_message' && m.payload.targetId === peerInit.clientId,
      );
      sender.ws.send(
        JSON.stringify({
          type: 'send_message',
          payload: {
            text: 'hello dm explicit',
            targetId: peerInit.clientId,
            from: 'Explicit DM Alias',
          },
        }),
      );
      assert.equal(
        (await privateChatExplicit).payload.from,
        'Explicit DM Alias',
      );
    } finally {
      await Promise.all([closeSocket(sender?.ws), closeSocket(peer?.ws)]);
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
