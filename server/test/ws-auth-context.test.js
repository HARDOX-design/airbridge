const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { WebSocket } = require('ws');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-ws-auth-ctx-test-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

// Spy on auth helpers before server/index.js destructures them
const auth = require('../middleware/auth');
const counts = {
  isHostRequest: 0,
  verifySessionToken: 0,
  verifyPinTimingSafe: 0,
  isDeviceIdBoundToOtherIp: 0,
};

const originals = {
  isHostRequest: auth.isHostRequest,
  verifySessionToken: auth.verifySessionToken,
  verifyPinTimingSafe: auth.verifyPinTimingSafe,
  isDeviceIdBoundToOtherIp: auth.isDeviceIdBoundToOtherIp,
};

auth.isHostRequest = (...args) => {
  counts.isHostRequest++;
  return originals.isHostRequest(...args);
};
auth.verifySessionToken = (...args) => {
  counts.verifySessionToken++;
  return originals.verifySessionToken(...args);
};
auth.verifyPinTimingSafe = (...args) => {
  counts.verifyPinTimingSafe++;
  return originals.verifyPinTimingSafe(...args);
};
auth.isDeviceIdBoundToOtherIp = (...args) => {
  counts.isDeviceIdBoundToOtherIp++;
  return originals.isDeviceIdBoundToOtherIp(...args);
};

function resetCounts() {
  counts.isHostRequest = 0;
  counts.verifySessionToken = 0;
  counts.verifyPinTimingSafe = 0;
  counts.isDeviceIdBoundToOtherIp = 0;
}

const serverModule = require('../index');
const { server, stateStore, BOOT_HOST_SECRET } = serverModule;

after(async () => {
  Object.assign(auth, originals);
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

function connectAndWaitFirstMessage(url, options = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, options);
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error('Timed out waiting for first WebSocket message'));
    }, 4000);

    ws.once('message', (raw) => {
      clearTimeout(timer);
      resolve({ ws, msg: JSON.parse(raw.toString()) });
    });
    ws.once('unexpected-response', (_req, res) => {
      clearTimeout(timer);
      res.resume();
      reject(
        Object.assign(new Error(`Unexpected HTTP ${res.statusCode}`), {
          statusCode: res.statusCode,
        }),
      );
    });
    ws.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

describe('WebSocket wsAuthContext single-pass authentication', () => {
  it('keeps wss module-private and preserves module.exports shape', () => {
    assert.equal('wss' in serverModule, false);
    assert.deepEqual(Object.keys(serverModule).sort(), [
      'BOOT_HOST_SECRET',
      'UPLOADS_DIR',
      'app',
      'broadcast',
      'broadcastFilesUploaded',
      'createOsClipboardPoller',
      'ensureSelfSignedCert',
      'server',
      'stateStore',
    ]);
  });

  it('verifies host, cookie, PIN, and IP binding once per upgrade and preserves connection flags', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const state = stateStore.getState();
    const prevSec = { ...state.officeSecurity };
    const prevApproved = [...state.approvedDevices];

    const sockets = [];
    try {
      auth.resetPinAttempts('127.0.0.1');

      // 1. Host connection with officeSecurity enabled -> single verifySessionToken, isHost=true, hostToken present
      state.officeSecurity.enabled = true;
      state.officeSecurity.pin = '7391';
      state.officeSecurity.requireApproval = false;
      state.approvedDevices = [];
      resetCounts();

      const hostConn = await connectAndWaitFirstMessage(
        `ws://127.0.0.1:${port}/ws?id=host_dev_1&name=MyHost`,
        { headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET } },
      );
      sockets.push(hostConn.ws);

      assert.equal(hostConn.msg.type, 'init');
      assert.equal(hostConn.msg.clientId, 'host_dev_1');
      assert.equal(hostConn.msg.deviceInfo.name, 'MyHost');
      assert.equal(hostConn.msg.isHost, true);
      assert.equal(hostConn.msg.hostToken, BOOT_HOST_SECRET);
      assert.equal(hostConn.msg.officeSecurity.pin, '7391');
      assert.equal(
        counts.verifySessionToken,
        1,
        'verifySessionToken should be called once during upgrade',
      );
      assert.equal(
        counts.verifyPinTimingSafe,
        0,
        'host token auth should not use the PIN comparator',
      );
      assert.equal(
        counts.isDeviceIdBoundToOtherIp,
        0,
        'host should bypass isDeviceIdBoundToOtherIp',
      );

      // 2. Peer connection via query PIN -> single verifySessionToken, single verifyPinTimingSafe, verified device token
      resetCounts();
      const pinPeer = await connectAndWaitFirstMessage(
        `ws://127.0.0.1:${port}/ws?id=peer_pin_1&name=PinPeer`,
        {
          headers: {
            'x-airbridge-simulated-peer': '1',
            'x-airbridge-pin': '7391',
            'x-airbridge-device-token': auth.issueDeviceToken('peer_pin_1'),
          },
        },
      );
      sockets.push(pinPeer.ws);

      assert.equal(pinPeer.msg.type, 'init');
      assert.equal(pinPeer.msg.clientId, 'peer_pin_1');
      assert.equal(pinPeer.msg.deviceInfo.name, 'PinPeer');
      assert.equal(pinPeer.msg.isHost, false);
      assert.equal(pinPeer.msg.hostToken, undefined);
      assert.equal(pinPeer.msg.officeSecurity.pin, undefined);
      assert.equal(
        counts.verifySessionToken,
        1,
        'verifySessionToken should be called once',
      );
      assert.equal(
        counts.verifyPinTimingSafe,
        1,
        'verifyPinTimingSafe should be called once for query PIN',
      );
      assert.equal(
        counts.isHostRequest,
        0,
        'simulated peer should not call isHostRequest',
      );

      // 3. Peer connection via signed airbridge_session cookie with requireApproval=true
      state.officeSecurity.requireApproval = true;
      state.approvedDevices = ['peer_cookie_1'];
      const approvedToken = auth.issueSession('127.0.0.1', 'peer_cookie_1');
      auth.setSessionApproval(
        'peer_cookie_1',
        originals.verifySessionToken(approvedToken).sessionId,
        true,
      );

      resetCounts();
      const cookiePeer = await connectAndWaitFirstMessage(
        `ws://127.0.0.1:${port}/ws?id=peer_cookie_1&name=CookiePeer`,
        {
          headers: {
            'x-airbridge-simulated-peer': '1',
            Cookie: `airbridge_session=${approvedToken}`,
          },
        },
      );
      sockets.push(cookiePeer.ws);

      assert.equal(cookiePeer.msg.type, 'init');
      assert.equal(cookiePeer.msg.clientId, 'peer_cookie_1');
      assert.equal(cookiePeer.msg.deviceInfo.name, 'CookiePeer');
      assert.equal(cookiePeer.msg.isHost, false);
      assert.equal(
        counts.verifySessionToken,
        1,
        'verifySessionToken should be called once for cookie auth',
      );
      assert.equal(
        counts.verifyPinTimingSafe,
        0,
        'cookie-authenticated peer should not check query PIN',
      );

      // 4. Pending-approval peer with valid PIN and verified device token -> receives auth_required without PIN leak
      resetCounts();
      const pendingPeer = await connectAndWaitFirstMessage(
        `ws://127.0.0.1:${port}/ws?id=%20peer_pending_ctx%20`,
        {
          headers: {
            'x-airbridge-simulated-peer': '1',
            'x-airbridge-pin': '7391',
            'x-airbridge-device-token':
              auth.issueDeviceToken('peer_pending_ctx'),
          },
        },
      );
      sockets.push(pendingPeer.ws);

      assert.equal(pendingPeer.msg.type, 'auth_required');
      assert.equal(pendingPeer.msg.requiresApproval, true);
      assert.equal(pendingPeer.msg.clientId, 'peer_pending_ctx');
      assert.equal(pendingPeer.msg.officeSecurity, true);
      assert.equal(counts.verifySessionToken, 1);
      assert.equal(counts.verifyPinTimingSafe, 1);

      const pendingReply = await new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error('Timed out waiting for pending_approval')),
          3000,
        );
        pendingPeer.ws.once('message', (raw) => {
          clearTimeout(timer);
          resolve(JSON.parse(raw.toString()));
        });
        pendingPeer.ws.send(
          JSON.stringify({ type: 'authenticate', pin: '7391' }),
        );
      });
      assert.equal(pendingReply.type, 'pending_approval');
      assert.equal(pendingReply.deviceId, 'peer_pending_ctx');

      // 5. Unauthenticated peer rejected with HTTP 401
      await assert.rejects(
        () =>
          connectAndWaitFirstMessage(
            `ws://127.0.0.1:${port}/ws?id=peer_unauthed`,
            {
              headers: { 'x-airbridge-simulated-peer': '1' },
            },
          ),
        (err) => err.statusCode === 401,
      );
    } finally {
      for (const s of sockets) {
        await closeSocket(s);
      }
      auth.setSessionApproval('peer_cookie_1', null, false);
      state.officeSecurity.enabled = prevSec.enabled;
      state.officeSecurity.pin = prevSec.pin;
      state.officeSecurity.requireApproval = prevSec.requireApproval;
      state.approvedDevices = prevApproved;
      auth.resetPinAttempts('127.0.0.1');
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
