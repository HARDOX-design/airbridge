'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-remote-input-ws-test-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');
process.env.NODE_ENV = 'test';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { WebSocket } = require('ws');
const { server, stateStore } = require('../index');
const {
  createOsInputController,
  setOsInputControllerForTest,
  MAX_POINTER_DELTA,
} = require('../lib/osInput');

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
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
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

describe('Node WebSocket remote input gating, rate limiting, and dispatch', () => {
  let baseUrl;
  let wsUrl;
  let dispatched;

  before(async () => {
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        baseUrl = `http://127.0.0.1:${addr.port}`;
        wsUrl = `ws://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  after(async () => {
    setOsInputControllerForTest(null);
    await new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(resolve);
    });
    try {
      await stateStore?.writeQueue;
    } catch {}
    try {
      fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
    } catch {}
  });

  beforeEach(() => {
    dispatched = [];
    const ctrl = createOsInputController({
      capabilitiesOverride: {
        pointer: true,
        keyboard: true,
        presenter: true,
        permissionRequired: false,
        platform: 'linux',
        backend: 'xdotool',
      },
      backend: {
        send: (cmd) => {
          dispatched.push(cmd);
          return true;
        },
        close: () => {},
      },
    });
    setOsInputControllerForTest(ctrl);
    stateStore.getState().roomSettings.allowRemoteInput = false;
  });

  it('advertises remoteInputControl capability object in /api/info with allowRemoteInput off by default', async () => {
    const res = await fetch(`${baseUrl}/api/info`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.roomSettings.allowRemoteInput, false);
    assert.deepEqual(data.capabilities.remoteInputControl, {
      pointer: true,
      keyboard: true,
      presenter: true,
      permissionRequired: false,
      platform: 'linux',
      backend: 'xdotool',
    });
  });

  it('blocks input events with PERMISSION_DENIED when allowRemoteInput is false', async () => {
    const peer = await connectSocket(wsUrl);
    try {
      await peer.waitForMessage((m) => m.type === 'init');

      const errPromise = peer.waitForNextMessage(
        (m) => m.type === 'input_error',
      );
      peer.ws.send(
        JSON.stringify({ type: 'input_pointer_delta', dx: 10, dy: 5 }),
      );
      const err = await errPromise;
      assert.equal(err.code, 'PERMISSION_DENIED');
      assert.equal(err.reason, 'disabled_by_host');
      assert.equal(dispatched.length, 0);
    } finally {
      await closeSocket(peer.ws);
    }
  });

  it('dispatches clamped pointer, mouse, keyboard, and presenter events when enabled and notifies host', async () => {
    stateStore.getState().roomSettings.allowRemoteInput = true;
    const host = await connectSocket(wsUrl);
    try {
      await host.waitForMessage((m) => m.type === 'init');

      const activityPromise = host.waitForNextMessage(
        (m) => m.type === 'remote_input_activity' && m.active === true,
      );

      host.ws.send(
        JSON.stringify({ type: 'input_pointer_delta', dx: 999, dy: -999 }),
      );
      host.ws.send(
        JSON.stringify({ type: 'input_mouse_action', action: 'right_click' }),
      );
      host.ws.send(
        JSON.stringify({ type: 'input_keyboard', text: 'Hello 🚀' }),
      );
      host.ws.send(
        JSON.stringify({ type: 'presenter_command', action: 'next' }),
      );

      const activity = await activityPromise;
      assert.equal(activity.active, true);

      // Give event loop a tick for all 4 messages to process
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(dispatched.length, 4);
      assert.deepEqual(dispatched[0], {
        op: 'delta',
        dx: MAX_POINTER_DELTA,
        dy: -MAX_POINTER_DELTA,
        scrollX: 0,
        scrollY: 0,
      });
      assert.deepEqual(dispatched[1], {
        op: 'mouse',
        action: 'right_click',
        button: 'right',
        scrollX: 0,
        scrollY: 0,
      });
      assert.deepEqual(dispatched[2], {
        op: 'key',
        text: 'Hello 🚀',
        modifiers: [],
      });
      assert.deepEqual(dispatched[3], {
        op: 'key',
        key: 'right',
        modifiers: [],
      });
    } finally {
      await closeSocket(host.ws);
    }
  });

  it('enforces 75 fps pointer rate limit separately from discrete events', async () => {
    stateStore.getState().roomSettings.allowRemoteInput = true;
    const client = await connectSocket(wsUrl);
    try {
      await client.waitForMessage((m) => m.type === 'init');

      const rateLimitPromise = client.waitForNextMessage(
        (m) => m.type === 'input_error' && m.code === 'RATE_LIMITED',
      );
      for (let i = 0; i < 80; i += 1) {
        client.ws.send(
          JSON.stringify({ type: 'input_pointer_delta', dx: 1, dy: 0 }),
        );
      }
      const err = await rateLimitPromise;
      assert.equal(err.code, 'RATE_LIMITED');
      assert.equal(dispatched.length, 75);

      // Discrete event still works on its own separate bucket!
      client.ws.send(
        JSON.stringify({ type: 'presenter_command', action: 'blank' }),
      );
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(dispatched.length, 76);
      assert.deepEqual(dispatched[75], { op: 'key', key: 'b', modifiers: [] });
    } finally {
      await closeSocket(client.ws);
    }
  });

  it('returns PERMISSION_REQUIRED when host OS permissions are missing', async () => {
    setOsInputControllerForTest(
      createOsInputController({
        capabilitiesOverride: {
          pointer: false,
          keyboard: false,
          presenter: false,
          permissionRequired: true,
          platform: 'darwin',
          backend: 'quartz',
        },
      }),
    );
    stateStore.getState().roomSettings.allowRemoteInput = true;

    const client = await connectSocket(wsUrl);
    try {
      await client.waitForMessage((m) => m.type === 'init');
      const errPromise = client.waitForNextMessage(
        (m) => m.type === 'input_error',
      );
      client.ws.send(
        JSON.stringify({ type: 'input_pointer_delta', dx: 5, dy: 5 }),
      );
      const err = await errPromise;
      assert.equal(err.code, 'PERMISSION_REQUIRED');
    } finally {
      await closeSocket(client.ws);
    }
  });

  it('dispatches single-character modified key chords and rejects multi-character modified text with INVALID_ARGUMENT', async () => {
    stateStore.getState().roomSettings.allowRemoteInput = true;
    const client = await connectSocket(wsUrl);
    try {
      await client.waitForMessage((m) => m.type === 'init');

      client.ws.send(
        JSON.stringify({
          type: 'input_keyboard',
          text: 'c',
          modifiers: ['meta'],
        }),
      );
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(dispatched.length, 1);
      assert.deepEqual(dispatched[0], {
        op: 'key',
        key: 'c',
        modifiers: ['meta'],
      });

      const errPromise = client.waitForNextMessage(
        (m) => m.type === 'input_error',
      );
      client.ws.send(
        JSON.stringify({
          type: 'input_keyboard',
          text: 'hello',
          modifiers: ['ctrl'],
        }),
      );
      const err = await errPromise;
      assert.equal(err.code, 'INVALID_ARGUMENT');
      assert.equal(err.reason, 'invalid_modified_text');
      assert.equal(dispatched.length, 1);
    } finally {
      await closeSocket(client.ws);
    }
  });
});
