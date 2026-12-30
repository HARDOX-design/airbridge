'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-remote-media-ws-test-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');
process.env.NODE_ENV = 'test';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { WebSocket } = require('ws');
const { server, stateStore } = require('../index');
const {
  createOsMediaController,
  setOsMediaControllerForTest,
} = require('../lib/osMedia');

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

describe('Node WebSocket remote media and volume parity', () => {
  let baseUrl;
  let wsUrl;
  let mockState;
  let executedCalls;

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
    setOsMediaControllerForTest(null);
    await new Promise((resolve) => server.close(resolve));
    try {
      await stateStore?.writeQueue;
    } catch {}
    try {
      fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
    } catch {}
  });

  beforeEach(() => {
    executedCalls = [];
    mockState = {
      status: 'playing',
      title: 'Midnight City',
      artist: 'M83',
      volume: 60,
      muted: false,
    };
    const fakeController = createOsMediaController({
      platform: 'linux',
      whichSync: () => '/usr/bin/mock',
      execFileAsync: async (file, args) => {
        executedCalls.push({ file, args });
        if (file === 'playerctl' && args[0] === 'metadata') {
          return `${mockState.status}\t${mockState.title}\t${mockState.artist}\n`;
        }
        if (file === 'playerctl') {
          if (args[0] === 'pause') mockState.status = 'paused';
          if (args[0] === 'play') mockState.status = 'playing';
          if (args[0] === 'play-pause') {
            mockState.status =
              mockState.status === 'playing' ? 'paused' : 'playing';
          }
          if (args[0] === 'next') mockState.title = 'Next Track';
          if (args[0] === 'previous') mockState.title = 'Previous Track';
          return '';
        }
        if (file === 'pactl' && args[0] === 'get-sink-volume') {
          return `Volume: front-left: 32768 /  ${mockState.volume}% / -12.00 dB\n`;
        }
        if (file === 'pactl' && args[0] === 'get-sink-mute') {
          return `Mute: ${mockState.muted ? 'yes' : 'no'}\n`;
        }
        if (file === 'pactl' && args[0] === 'set-sink-volume') {
          mockState.volume = parseInt(args[2], 10);
          return '';
        }
        if (file === 'pactl' && args[0] === 'set-sink-mute') {
          if (args[2] === 'toggle') mockState.muted = !mockState.muted;
          else mockState.muted = args[2] === '1';
          return '';
        }
        return '';
      },
    });
    setOsMediaControllerForTest(fakeController);
    stateStore.getState().roomSettings.allowRemoteMediaControl = false;
  });

  async function openClient() {
    const client = await connectSocket(wsUrl, {
      headers: { Origin: baseUrl },
    });
    await client.waitForMessage((m) => m.type === 'init');
    return client;
  }

  it('rejects commands with PERMISSION_DENIED when allowRemoteMediaControl is false', async () => {
    const client = await openClient();
    try {
      const statePromise = client.waitForNextMessage(
        (m) => m.type === 'media_state_update',
      );
      client.ws.send(JSON.stringify({ type: 'media_state_request' }));
      const stateMsg = await statePromise;
      assert.equal(stateMsg.payload.enabled, false);

      const errPromise = client.waitForNextMessage(
        (m) => m.type === 'media_error',
      );
      client.ws.send(
        JSON.stringify({ type: 'media_command', action: 'pause' }),
      );
      const errMsg = await errPromise;
      assert.equal(errMsg.code, 'PERMISSION_DENIED');
      assert.equal(errMsg.reason, 'disabled_by_host');
      assert.equal(executedCalls.length, 0);
    } finally {
      await closeSocket(client.ws);
    }
  });

  it('executes transport, volume, and mute commands and broadcasts updates when enabled', async () => {
    stateStore.getState().roomSettings.allowRemoteMediaControl = true;
    const c1 = await openClient();
    const c2 = await openClient();
    try {
      const p1 = c1.waitForNextMessage((m) => m.type === 'media_state_update');
      const p2 = c2.waitForNextMessage((m) => m.type === 'media_state_update');
      c1.ws.send(JSON.stringify({ type: 'media_command', action: 'pause' }));
      const [u1, u2] = await Promise.all([p1, p2]);
      assert.equal(u1.payload.status, 'paused');
      assert.equal(u2.payload.status, 'paused');

      const v1 = c2.waitForNextMessage((m) => m.type === 'media_state_update');
      c1.ws.send(JSON.stringify({ type: 'volume_set', volume: 135 }));
      const volUpdate = await v1;
      assert.equal(volUpdate.payload.volume, 100);

      const m1 = c2.waitForNextMessage((m) => m.type === 'media_state_update');
      c1.ws.send(JSON.stringify({ type: 'volume_mute' }));
      const muteUpdate = await m1;
      assert.equal(muteUpdate.payload.muted, true);
    } finally {
      await closeSocket(c1.ws);
      await closeSocket(c2.ws);
    }
  });

  it('validates payloads and rate-limits excessive media requests per connection', async () => {
    stateStore.getState().roomSettings.allowRemoteMediaControl = true;
    const client = await openClient();
    try {
      const badActionPromise = client.waitForNextMessage(
        (m) => m.type === 'media_error',
      );
      client.ws.send(
        JSON.stringify({ type: 'media_command', action: 'rm -rf' }),
      );
      const badAction = await badActionPromise;
      assert.equal(badAction.code, 'INVALID_ARGUMENT');

      // Exhaust the 20/10s rate limit window (1 already used above -> 19 more allowed, 20th rate-limited)
      for (let i = 0; i < 19; i += 1) {
        const ack = client.waitForNextMessage(
          (m) => m.type === 'media_state_update',
        );
        client.ws.send(JSON.stringify({ type: 'volume_set', volume: 50 }));
        await ack;
      }
      const rateLimitPromise = client.waitForNextMessage(
        (m) => m.type === 'media_error',
      );
      client.ws.send(JSON.stringify({ type: 'volume_set', volume: 55 }));
      const rl = await rateLimitPromise;
      assert.equal(rl.code, 'RATE_LIMITED');
      assert.equal(rl.reason, 'rate_limited');
    } finally {
      await closeSocket(client.ws);
    }
  });
});
