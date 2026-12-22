const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { WebSocket } = require('ws');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-ring-device-test-'),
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
      resolve({ ws, waitForMessage, waitForNextMessage });
    });

    ws.once('error', (err) => {
      clearTimeout(openTimer);
      reject(err);
    });
  });
}

describe('WebSocket ring_device targetDeviceId forwarding', () => {
  it('forwards target and optional targetDeviceId to connected peers and omits blank targetDeviceId', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const hostHeaders = { 'x-airbridge-host-token': BOOT_HOST_SECRET };

    let hostClient;
    let iphoneClient;
    let androidClient;

    try {
      hostClient = await connectSocket(
        `ws://127.0.0.1:${port}/ws?id=host-mac&name=HostMac&os=macOS`,
        { headers: hostHeaders },
      );
      await hostClient.waitForMessage((m) => m.type === 'init');

      iphoneClient = await connectSocket(
        `ws://127.0.0.1:${port}/ws?name=MyIPhone&os=iOS`,
      );
      const iphoneInit = await iphoneClient.waitForMessage(
        (m) => m.type === 'init',
      );

      androidClient = await connectSocket(
        `ws://127.0.0.1:${port}/ws?name=Pixel9&os=Android`,
      );
      await androidClient.waitForMessage((m) => m.type === 'init');

      const targetedIphonePromise = iphoneClient.waitForNextMessage(
        (m) => m.type === 'ring_device',
      );
      const targetedAndroidPromise = androidClient.waitForNextMessage(
        (m) => m.type === 'ring_device',
      );

      hostClient.ws.send(
        JSON.stringify({
          type: 'ring_device',
          target: 'ios',
          targetDeviceId: `  ${iphoneInit.clientId}  `,
        }),
      );

      const [iphoneMsg, androidMsg] = await Promise.all([
        targetedIphonePromise,
        targetedAndroidPromise,
      ]);

      assert.equal(iphoneMsg.target, 'ios');
      assert.equal(iphoneMsg.targetDeviceId, iphoneInit.clientId);
      assert.equal(androidMsg.target, 'ios');
      assert.equal(androidMsg.targetDeviceId, iphoneInit.clientId);

      // Broadcast ring without targetDeviceId (or whitespace) omits targetDeviceId
      const broadcastIphonePromise = iphoneClient.waitForNextMessage(
        (m) => m.type === 'ring_device',
      );
      hostClient.ws.send(
        JSON.stringify({
          type: 'ring_device',
          target: 'mobile',
          targetDeviceId: '   ',
        }),
      );

      const broadcastMsg = await broadcastIphonePromise;
      assert.equal(broadcastMsg.target, 'mobile');
      assert.equal('targetDeviceId' in broadcastMsg, false);
    } finally {
      await Promise.all([
        closeSocket(hostClient?.ws),
        closeSocket(iphoneClient?.ws),
        closeSocket(androidClient?.ws),
      ]);
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
