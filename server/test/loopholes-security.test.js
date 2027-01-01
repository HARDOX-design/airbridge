const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { WebSocket } = require('ws');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-sec-test-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');
after(async () => {
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

const {
  app,
  server,
  stateStore,
  UPLOADS_DIR,
  BOOT_HOST_SECRET,
} = require('../index');
const {
  DEVICE_TOKEN_COOKIE,
  isAllowedBrowserOrigin,
  isDeviceIdBoundToOtherIp,
  registerActiveDeviceIp,
  unregisterActiveDeviceIp,
  getClientDeviceId,
  resetPinAttempts,
  issueSession,
  issueDeviceToken,
  verifySessionToken,
  setSessionApproval,
} = require('../middleware/auth');

describe('Security Loophole Regression Tests', () => {
  it('requires the approved session on WebSocket even when the PIN and device ID are known', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const state = stateStore.getState();
    const previous = { ...state.officeSecurity };
    const previousApproved = state.approvedDevices;
    state.officeSecurity = {
      enabled: true,
      pin: '2468',
      requireApproval: true,
    };
    state.approvedDevices = ['approved_ws'];
    const token = issueSession('127.0.0.1', 'approved_ws');
    setSessionApproval(
      'approved_ws',
      verifySessionToken(token).sessionId,
      true,
    );
    const sockets = [];
    const connect = (cookie) =>
      new Promise((resolve, reject) => {
        const ws = new WebSocket(
          `ws://127.0.0.1:${server.address().port}/ws?id=approved_ws`,
          {
            headers: {
              'x-airbridge-simulated-peer': 'true',
              'x-airbridge-pin': '2468',
              ...(cookie ? { cookie } : {}),
            },
          },
        );
        sockets.push(ws);
        ws.once('message', (raw) => resolve(JSON.parse(raw.toString()).type));
        ws.once('error', reject);
      });
    try {
      assert.equal(await connect(), 'auth_required');
      assert.equal(await connect(`airbridge_session=${token}`), 'init');
    } finally {
      sockets.forEach((ws) => ws.terminate());
      setSessionApproval('approved_ws', null, false);
      state.officeSecurity = previous;
      state.approvedDevices = previousApproved;
      await new Promise((resolve) => server.close(resolve));
    }
  });
  it('blocks non-host peers from calling /api/office/configure, /api/open-in-finder, and /api/open-url', async () => {
    const testServer = http.createServer(app);
    await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${testServer.address().port}`;

    const state = stateStore.getState();
    const prevEnabled = state.officeSecurity.enabled;
    const prevReqApproval = state.officeSecurity.requireApproval;
    const prevPin = state.officeSecurity.pin;

    try {
      state.officeSecurity.enabled = false;
      state.officeSecurity.requireApproval = false;

      const peerOpenUrlUnauthRes = await fetch(`${baseUrl}/api/open-url`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': 'true',
        },
        body: JSON.stringify({
          url: `${baseUrl}/api/info?marker=airbridge-open-url-canary`,
        }),
      });
      assert.equal(peerOpenUrlUnauthRes.status, 403);

      state.officeSecurity.enabled = true;
      state.officeSecurity.requireApproval = false;
      state.officeSecurity.pin = '7777';

      const peerConfigureRes = await fetch(`${baseUrl}/api/office/configure`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': 'true',
          'x-airbridge-pin': '7777',
        },
        body: JSON.stringify({ enabled: false }),
      });
      assert.equal(peerConfigureRes.status, 403);
      assert.equal(state.officeSecurity.enabled, true);

      const peerFinderRes = await fetch(`${baseUrl}/api/open-in-finder`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': 'true',
          'x-airbridge-pin': '7777',
        },
        body: JSON.stringify({}),
      });
      assert.equal(peerFinderRes.status, 403);

      const peerOpenUrlPinRes = await fetch(`${baseUrl}/api/open-url`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': 'true',
          'x-airbridge-pin': '7777',
        },
        body: JSON.stringify({
          url: `${baseUrl}/api/info?marker=airbridge-open-url-canary`,
        }),
      });
      assert.equal(peerOpenUrlPinRes.status, 403);
    } finally {
      state.officeSecurity.enabled = prevEnabled;
      state.officeSecurity.requireApproval = prevReqApproval;
      state.officeSecurity.pin = prevPin;
      await new Promise((resolve) => testServer.close(resolve));
    }
  });

  it('rejects arbitrary .local LAN origins in CORS validator', () => {
    assert.equal(
      isAllowedBrowserOrigin({
        headers: { origin: 'http://attacker-laptop.local:8080' },
      }),
      false,
    );
  });

  it('prevents device-id header spoofing when held by another active IP', () => {
    registerActiveDeviceIp('dev_alice_bound', '192.168.1.25');
    try {
      const spoofReq = {
        socket: { remoteAddress: '192.168.1.99' },
        headers: { 'x-airbridge-device-id': 'dev_alice_bound' },
        query: {},
      };
      assert.equal(getClientDeviceId(spoofReq), null);

      // Unsigned x-airbridge-device-id header is never trusted even from the same IP
      const unsignedSameIpReq = {
        socket: { remoteAddress: '192.168.1.25' },
        headers: { 'x-airbridge-device-id': 'dev_alice_bound' },
        query: {},
      };
      assert.equal(getClientDeviceId(unsignedSameIpReq), null);

      // Verified signed device token resolves the bound deviceId
      const aliceToken = issueDeviceToken('dev_alice_bound');
      const legitReq = {
        socket: { remoteAddress: '192.168.1.25' },
        headers: {
          cookie: `airbridge_device=${encodeURIComponent(aliceToken)}`,
        },
        query: {},
      };
      assert.equal(getClientDeviceId(legitReq), 'dev_alice_bound');
    } finally {
      unregisterActiveDeviceIp('dev_alice_bound', '192.168.1.25');
    }
  });

  it('enforces WebSocket upgrade PIN lockout and withholds broadcasts/PIN from pending peers', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    const state = stateStore.getState();
    const prevEnabled = state.officeSecurity.enabled;
    const prevReqApproval = state.officeSecurity.requireApproval;
    const prevPin = state.officeSecurity.pin;
    const prevApproved = [...(state.approvedDevices || [])];

    let pendingWs = null;
    try {
      resetPinAttempts('127.0.0.1');
      state.officeSecurity.enabled = true;
      state.officeSecurity.pin = '2468';
      state.officeSecurity.requireApproval = true;
      state.approvedDevices = [];

      // 5 failed WebSocket upgrade attempts using wrong query PIN must lock out with 429
      for (let i = 0; i < 5; i++) {
        await new Promise((resolve) => {
          const wsFail = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
            headers: {
              'x-airbridge-simulated-peer': 'true',
              'x-airbridge-pin': '0000',
            },
          });
          wsFail.on('unexpected-response', (_req, res) => {
            assert.equal(res.statusCode, 401);
            res.resume();
            resolve();
          });
          wsFail.on('error', () => resolve());
        });
      }

      await new Promise((resolve) => {
        const wsLocked = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
          headers: {
            'x-airbridge-simulated-peer': 'true',
            'x-airbridge-pin': '2468',
          },
        });
        wsLocked.on('unexpected-response', (_req, res) => {
          assert.equal(res.statusCode, 429);
          res.resume();
          resolve();
        });
        wsLocked.on('error', () => resolve());
      });

      resetPinAttempts('127.0.0.1');

      // Connect with valid PIN while pending host approval -> must not receive clipboard_sync or PIN
      const receivedTypes = [];
      let leakedPin = false;
      pendingWs = new WebSocket(`ws://127.0.0.1:${port}/ws?id=dev_pending_ws`, {
        headers: {
          'x-airbridge-simulated-peer': 'true',
          'x-airbridge-pin': '2468',
        },
      });

      await new Promise((resolve, reject) => {
        const t = setTimeout(
          () => reject(new Error('Timed out waiting for auth_required')),
          3000,
        );
        pendingWs.on('message', (raw) => {
          const msg = JSON.parse(raw.toString());
          receivedTypes.push(msg.type);
          if (msg.officeSecurity && msg.officeSecurity.pin) leakedPin = true;
          if (msg.type === 'auth_required') {
            clearTimeout(t);
            resolve();
          }
        });
        pendingWs.on('unexpected-response', (_req, res) => {
          clearTimeout(t);
          reject(new Error(`Unexpected HTTP status ${res.statusCode}`));
        });
        pendingWs.on('error', (err) => {
          clearTimeout(t);
          reject(err);
        });
      });

      // Trigger clipboard and security update via host -> pending socket must not see clipboard or PIN
      const { broadcast } = require('../index');
      broadcast({
        type: 'clipboard_sync',
        payload: { id: 'c1', text: 'secret-token' },
      });
      broadcast({
        type: 'office_security_updated',
        officeSecurity: { enabled: true, pin: '2468', requireApproval: true },
      });

      await new Promise((r) => setTimeout(r, 150));
      assert.equal(receivedTypes.includes('clipboard_sync'), false);
      assert.equal(leakedPin, false);
    } finally {
      if (pendingWs) {
        try {
          pendingWs.terminate();
        } catch {}
      }
      state.officeSecurity.enabled = prevEnabled;
      state.officeSecurity.requireApproval = prevReqApproval;
      state.officeSecurity.pin = prevPin;
      state.approvedDevices = prevApproved;
      state.pendingApprovalRequests = [];
      resetPinAttempts('127.0.0.1');
      if (typeof server.closeAllConnections === 'function')
        server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('enforces download quotas cleanly, blocks ZIP/delete bypasses on targeted files, and sandboxes raw HTML/SVG', async () => {
    const testServer = http.createServer(app);
    await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${testServer.address().port}`;

    const state = stateStore.getState();
    const prevEnabled = state.officeSecurity.enabled;
    const prevReqApproval = state.officeSecurity.requireApproval;
    state.officeSecurity.enabled = false;
    state.officeSecurity.requireApproval = false;

    const secretFile = path.join(UPLOADS_DIR, 'private_contract_test.txt');
    const svgFile = path.join(UPLOADS_DIR, 'malicious_preview_test.svg');
    fs.writeFileSync(secretFile, '0123456789ABCDEF');
    fs.writeFileSync(svgFile, '<svg onload="alert(1)"></svg>');

    try {
      stateStore.setTargetedFile('private_contract_test.txt', {
        recipientIds: ['dev_alice'],
        maxDownloads: 1,
        downloadCount: 0,
        expiresAt: Date.now() + 60000,
      });

      // Unauthorized peer cannot download via /files-ranged, /download-zip, or delete it
      const eveRanged = await fetch(
        `${baseUrl}/api/files-ranged/private_contract_test.txt`,
        {
          headers: {
            'x-airbridge-device-id': 'dev_eve',
            'x-airbridge-simulated-peer': 'true',
            Range: 'bytes=0-3',
          },
        },
      );
      assert.equal(eveRanged.status, 403);

      const eveDelete = await fetch(`${baseUrl}/api/files/delete`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-device-id': 'dev_eve',
          'x-airbridge-simulated-peer': 'true',
        },
        body: JSON.stringify({ filename: 'private_contract_test.txt' }),
      });
      assert.equal(eveDelete.status, 403);
      assert.equal(fs.existsSync(secretFile), true);

      const eveZip = await fetch(`${baseUrl}/api/download-zip`, {
        headers: {
          'x-airbridge-device-id': 'dev_eve',
          'x-airbridge-simulated-peer': 'true',
        },
      });
      assert.equal(eveZip.status, 200);
      const zipBuf = Buffer.from(await eveZip.arrayBuffer());
      assert.equal(
        zipBuf.includes(Buffer.from('private_contract_test.txt')),
        false,
      );

      // Authorized recipient dev_alice can download multiple byte ranges under 1 credit lease
      const aliceToken = issueDeviceToken('dev_alice');
      const aliceRange1 = await fetch(
        `${baseUrl}/api/files-ranged/private_contract_test.txt`,
        {
          headers: {
            'x-airbridge-device-token': aliceToken,
            'x-airbridge-simulated-peer': 'true',
            Range: 'bytes=0-3',
          },
        },
      );
      assert.equal(aliceRange1.status, 206);
      assert.equal(await aliceRange1.text(), '0123');

      const aliceRange2 = await fetch(
        `${baseUrl}/api/files-ranged/private_contract_test.txt`,
        {
          headers: {
            'x-airbridge-device-token': aliceToken,
            'x-airbridge-simulated-peer': 'true',
            Range: 'bytes=4-7',
          },
        },
      );
      assert.equal(aliceRange2.status, 206);
      assert.equal(await aliceRange2.text(), '4567');

      const metaAfterRanges = stateStore.getTargetedFile(
        'private_contract_test.txt',
      );
      assert.equal(metaAfterRanges.downloadCount, 1);

      const repeatedRange = await fetch(
        `${baseUrl}/api/files-ranged/private_contract_test.txt`,
        {
          headers: {
            'x-airbridge-device-token': aliceToken,
            'x-airbridge-simulated-peer': 'true',
            Range: 'bytes=0-3',
          },
        },
      );
      assert.equal(repeatedRange.status, 403);

      const exhaustedZip = await fetch(`${baseUrl}/api/download-zip`, {
        headers: {
          'x-airbridge-device-token': aliceToken,
          'x-airbridge-simulated-peer': 'true',
        },
      });
      assert.equal(
        Buffer.from(await exhaustedZip.arrayBuffer()).includes(
          Buffer.from('private_contract_test.txt'),
        ),
        false,
      );

      stateStore.setTargetedFile('private_contract_test.txt', {
        recipientIds: ['dev_alice'],
        maxDownloads: 1,
        downloadCount: 0,
      });
      const firstZip = await fetch(`${baseUrl}/api/download-zip`, {
        headers: {
          'x-airbridge-device-token': aliceToken,
          'x-airbridge-simulated-peer': 'true',
        },
      });
      assert.equal(
        Buffer.from(await firstZip.arrayBuffer()).includes(
          Buffer.from('private_contract_test.txt'),
        ),
        true,
      );
      assert.equal(
        stateStore.getTargetedFile('private_contract_test.txt').downloadCount,
        1,
      );

      // Untargeted raw SVG preview must force sandbox CSP & attachment disposition
      const rawSvgRes = await fetch(
        `${baseUrl}/api/files-raw/malicious_preview_test.svg`,
      );
      assert.equal(rawSvgRes.status, 200);
      assert.ok(
        (rawSvgRes.headers.get('content-security-policy') || '').includes(
          'sandbox',
        ),
      );
      assert.ok(
        (rawSvgRes.headers.get('content-disposition') || '').includes(
          'attachment',
        ),
      );
    } finally {
      state.officeSecurity.enabled = prevEnabled;
      state.officeSecurity.requireApproval = prevReqApproval;
      stateStore.removeTargetedFile('private_contract_test.txt');
      try {
        fs.unlinkSync(secretFile);
      } catch {}
      try {
        fs.unlinkSync(svgFile);
      } catch {}
      await new Promise((resolve) => testServer.close(resolve));
    }
  });

  it('rejects malformed fileId and out-of-bounds chunk parameters on parallel/chunk uploads', async () => {
    const testServer = http.createServer(app);
    await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${testServer.address().port}`;

    try {
      const form1 = new FormData();
      form1.append('fileId', '!!!'); // strips down to empty
      form1.append('chunkIndex', '0');
      form1.append('totalChunks', '1');
      form1.append('filename', 'bad.bin');
      form1.append('chunk', new Blob(['hello']), 'bad.bin');

      const badIdRes = await fetch(`${baseUrl}/api/upload-parallel`, {
        method: 'POST',
        body: form1,
      });
      assert.equal(badIdRes.status, 400);

      const form2 = new FormData();
      form2.append('fileId', 'valid_file_1234');
      form2.append('chunkIndex', '-1');
      form2.append('totalChunks', '2');
      form2.append('filename', 'bad.bin');
      form2.append('chunk', new Blob(['hello']), 'bad.bin');

      const badIdxRes = await fetch(`${baseUrl}/api/upload-parallel`, {
        method: 'POST',
        body: form2,
      });
      assert.equal(badIdxRes.status, 400);
    } finally {
      await new Promise((resolve) => testServer.close(resolve));
    }
  });

  it('blocks Cross-Site WebSocket Hijacking (untrusted Origin) and blocks system event spoofing / peer history wipe', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const state = stateStore.getState();
    const prevEnabled = state.officeSecurity.enabled;
    const prevChat = [...state.chatHistory];
    state.officeSecurity.enabled = false;
    state.chatHistory = [
      {
        id: 'msg_keep',
        text: 'important',
        from: 'Host',
        timestamp: Date.now(),
      },
    ];

    let hostWs = null;
    let peerWs = null;
    let evilWs = null;

    try {
      // 1. Untrusted browser Origin on WebSocket upgrade must be rejected with 403
      const evilRejected = await new Promise((resolve) => {
        evilWs = new WebSocket(`ws://127.0.0.1:${port}/ws?id=dev_evil`, {
          headers: { Origin: 'https://evil.example.com' },
        });
        evilWs.on('unexpected-response', (_req, res) => {
          resolve(res.statusCode);
        });
        evilWs.on('error', () => {});
      });
      assert.equal(evilRejected, 403);

      // 2. Connect host and peer WebSockets
      hostWs = await new Promise((resolve, reject) => {
        const sock = new WebSocket(
          `ws://127.0.0.1:${port}/ws?id=dev_host_check`,
        );
        sock.on('message', (raw) => {
          const msg = JSON.parse(raw.toString());
          if (msg.type === 'init') resolve(sock);
        });
        sock.on('error', reject);
      });

      peerWs = await new Promise((resolve, reject) => {
        const sock = new WebSocket(
          `ws://127.0.0.1:${port}/ws?id=dev_peer_check`,
          {
            headers: { 'x-airbridge-simulated-peer': 'true' },
          },
        );
        sock.on('message', (raw) => {
          const msg = JSON.parse(raw.toString());
          if (msg.type === 'init') resolve(sock);
        });
        sock.on('error', reject);
      });

      const hostReceivedTypes = [];
      hostWs.on('message', (raw) => {
        try {
          hostReceivedTypes.push(JSON.parse(raw.toString()).type);
        } catch {}
      });

      // 3. Peer attempts to spoof system events and wipe chat history
      peerWs.send(
        JSON.stringify({
          type: 'office_security_updated',
          officeSecurity: { enabled: false },
        }),
      );
      peerWs.send(
        JSON.stringify({
          type: 'device_approval_resolved',
          deviceId: 'dev_peer_check',
          approved: true,
        }),
      );
      peerWs.send(JSON.stringify({ type: 'clear_chat' }));

      await new Promise((r) => setTimeout(r, 150));

      assert.equal(
        hostReceivedTypes.includes('office_security_updated'),
        false,
      );
      assert.equal(
        hostReceivedTypes.includes('device_approval_resolved'),
        false,
      );
      assert.equal(hostReceivedTypes.includes('chat_cleared'), false);
      assert.equal(state.chatHistory.length, 1);
      assert.equal(state.chatHistory[0].id, 'msg_keep');
    } finally {
      try {
        evilWs?.terminate();
      } catch {}
      try {
        hostWs?.close();
      } catch {}
      try {
        peerWs?.close();
      } catch {}
      state.officeSecurity.enabled = prevEnabled;
      state.chatHistory = prevChat;
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('blocks non-host /api/chat/clear and /api/clipboard/clear and sends security headers', async () => {
    const testServer = http.createServer(app);
    await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${testServer.address().port}`;

    const state = stateStore.getState();
    const prevEnabled = state.officeSecurity.enabled;
    const prevChat = [...state.chatHistory];
    const prevClip = [...state.clipboardHistory];
    state.officeSecurity.enabled = false;
    state.chatHistory = [
      {
        id: 'msg_keep_http',
        text: 'important chat',
        from: 'Host',
        timestamp: Date.now(),
      },
    ];
    state.clipboardHistory = [
      {
        id: 'clip_keep_http',
        text: 'important clip',
        from: 'Host',
        timestamp: Date.now(),
      },
    ];

    try {
      const peerClearChat = await fetch(`${baseUrl}/api/chat/clear`, {
        method: 'POST',
        headers: { 'x-airbridge-simulated-peer': 'true' },
      });
      assert.equal(peerClearChat.status, 403);
      assert.equal(state.chatHistory.length, 1);

      const peerClearClip = await fetch(`${baseUrl}/api/clipboard/clear`, {
        method: 'POST',
        headers: { 'x-airbridge-simulated-peer': 'true' },
      });
      assert.equal(peerClearClip.status, 403);
      assert.equal(state.clipboardHistory.length, 1);

      const infoRes = await fetch(`${baseUrl}/api/info`);
      assert.equal(infoRes.status, 200);
      assert.equal(infoRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(infoRes.headers.get('x-frame-options'), 'SAMEORIGIN');
      assert.equal(infoRes.headers.get('referrer-policy'), 'no-referrer');
    } finally {
      state.officeSecurity.enabled = prevEnabled;
      state.chatHistory = prevChat;
      state.clipboardHistory = prevClip;
      await new Promise((resolve) => testServer.close(resolve));
    }
  });

  it('rejects body deviceId spoofing on /api/office/verify-pin when deviceId is bound to another IP', async () => {
    const {
      registerActiveDeviceIp,
      unregisterActiveDeviceIp,
    } = require('../middleware/auth');
    const testServer = http.createServer(app);
    await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${testServer.address().port}`;

    const state = stateStore.getState();
    const prevSec = { ...state.officeSecurity };
    const prevApproved = Array.isArray(state.approvedDevices)
      ? [...state.approvedDevices]
      : [];
    const victimId = 'dev_victim_verify_pin_test';
    state.officeSecurity.enabled = true;
    state.officeSecurity.pin = '7788';
    state.officeSecurity.requireApproval = true;
    state.approvedDevices = [...prevApproved, victimId];
    registerActiveDeviceIp(victimId, '10.9.9.42');

    try {
      const spoofRes = await fetch(`${baseUrl}/api/office/verify-pin`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': 'true',
        },
        body: JSON.stringify({
          pin: '7788',
          deviceId: victimId,
          deviceName: 'Spoofing Peer',
        }),
      });
      assert.equal(spoofRes.status, 403);
    } finally {
      unregisterActiveDeviceIp(victimId, '10.9.9.42');
      state.officeSecurity = prevSec;
      state.approvedDevices = prevApproved;
      await new Promise((resolve) => testServer.close(resolve));
    }
  });

  it('prevents zip option injection on /api/download-folder when folder name starts with a dash', async () => {
    const testServer = http.createServer(app);
    await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${testServer.address().port}`;

    const dashDir = path.join(UPLOADS_DIR, '-Tziptest');
    const innerFile = path.join(dashDir, 'sample.txt');
    fs.mkdirSync(dashDir, { recursive: true });
    fs.writeFileSync(innerFile, 'safe archive content');

    const state = stateStore.getState();
    const prevEnabled = state.officeSecurity.enabled;
    state.officeSecurity.enabled = false;

    try {
      const res = await fetch(`${baseUrl}/api/download-folder/-Tziptest`);
      assert.equal(res.status, 200);
      const buf = Buffer.from(await res.arrayBuffer());
      assert.ok(buf.length > 20);
      assert.equal(buf[0], 0x50); // 'P'
      assert.equal(buf[1], 0x4b); // 'K'
    } finally {
      state.officeSecurity.enabled = prevEnabled;
      try {
        fs.rmSync(dashDir, { recursive: true, force: true });
      } catch {}
      await new Promise((resolve) => testServer.close(resolve));
    }
  });

  it('allows parallel upload offsets beyond 100GB while still rejecting excessive totalChunks', async () => {
    const testServer = http.createServer(app);
    await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${testServer.address().port}`;
    const testFileId = 'large_limit_test_100gb';
    const partGlobPrefix = `.large_100gb.bin.${testFileId}.part`;

    try {
      const hundredGb = 100 * 1024 * 1024 * 1024;
      const chunkSize = 64 * 1024 * 1024;
      const chunkIndex = Math.floor(hundredGb / chunkSize);
      const form100Gb = new FormData();
      form100Gb.append('fileId', testFileId);
      form100Gb.append('chunkIndex', String(chunkIndex));
      form100Gb.append('totalChunks', String(chunkIndex + 1));
      form100Gb.append('chunkSize', String(chunkSize));
      form100Gb.append('filename', 'large_100gb.bin');
      form100Gb.append('fileSize', String(hundredGb + 5));
      form100Gb.append('chunk', new Blob(['hello']), 'large_100gb.bin');

      const res100Gb = await fetch(`${baseUrl}/api/upload-parallel`, {
        method: 'POST',
        body: form100Gb,
      });
      const body100Gb = await res100Gb.json().catch(() => ({}));
      assert.notEqual(
        res100Gb.status,
        400,
        `100GB fileSize must be accepted as a valid size, got ${res100Gb.status} ${JSON.stringify(body100Gb)}`,
      );
      assert.ok(
        res100Gb.status === 200 || res100Gb.status === 507,
        `Expected 200 or disk-capacity 507 for a 100GB declaration, got ${res100Gb.status}`,
      );

      const formTooManyChunks = new FormData();
      formTooManyChunks.append('fileId', 'too_many_chunks_test');
      formTooManyChunks.append('chunkIndex', '0');
      formTooManyChunks.append('totalChunks', '1000001');
      formTooManyChunks.append('filename', 'bad.bin');
      formTooManyChunks.append('chunk', new Blob(['hello']), 'bad.bin');

      const resTooMany = await fetch(`${baseUrl}/api/upload-parallel`, {
        method: 'POST',
        body: formTooManyChunks,
      });
      assert.equal(resTooMany.status, 400);
    } finally {
      try {
        fs.unlinkSync(path.join(UPLOADS_DIR, partGlobPrefix));
      } catch {}
      await new Promise((resolve) => testServer.close(resolve));
    }
  });

  it('supports lossless compressed HTTP ranges on compressible files while leaving media uncompressed', async () => {
    const testServer = http.createServer(app);
    await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${testServer.address().port}`;

    const jsonData = Buffer.from(
      '{"id":1,"name":"airbridge","payload":"lossless"}\n'.repeat(4000),
    ); // ~196KB
    const mediaData = Buffer.alloc(128 * 1024, 0xaa);
    const jsonPath = path.join(UPLOADS_DIR, 'range_compress_test.json');
    const jpgPath = path.join(UPLOADS_DIR, 'range_media_test.jpg');
    fs.writeFileSync(jsonPath, jsonData);
    fs.writeFileSync(jpgPath, mediaData);

    const state = stateStore.getState();
    const prevEnabled = state.officeSecurity.enabled;
    state.officeSecurity.enabled = false;

    try {
      const compRes = await fetch(
        `${baseUrl}/api/files-ranged/range_compress_test.json?compress=1`,
        {
          headers: {
            Range: 'bytes=0-131071',
            'Accept-Encoding': 'gzip',
          },
        },
      );
      assert.equal(compRes.status, 206);
      assert.equal(compRes.headers.get('content-encoding'), 'gzip');
      const decoded = Buffer.from(await compRes.arrayBuffer());
      assert.equal(decoded.equals(jsonData.subarray(0, 131072)), true);

      const jpgRes = await fetch(
        `${baseUrl}/api/files-ranged/range_media_test.jpg?compress=1`,
        {
          headers: {
            Range: 'bytes=0-65535',
            'Accept-Encoding': 'gzip',
          },
        },
      );
      assert.equal(jpgRes.status, 206);
      assert.equal(jpgRes.headers.get('content-encoding'), null);
      const rawJpg = Buffer.from(await jpgRes.arrayBuffer());
      assert.equal(rawJpg.equals(mediaData.subarray(0, 65536)), true);
    } finally {
      state.officeSecurity.enabled = prevEnabled;
      try {
        fs.unlinkSync(jsonPath);
      } catch {}
      try {
        fs.unlinkSync(jpgPath);
      } catch {}
      await new Promise((resolve) => testServer.close(resolve));
    }
  });

  it('refuses cross-IP device ID binding in registerActiveDeviceIp while preserving same-IP normalization', () => {
    const devId = 'dev_exclusive_bind_unit';
    assert.equal(registerActiveDeviceIp(devId, '192.168.50.10'), true);
    // Same IP (including IPv4-mapped IPv6 form) is allowed
    assert.equal(registerActiveDeviceIp(devId, '::ffff:192.168.50.10'), true);
    assert.equal(isDeviceIdBoundToOtherIp(devId, '192.168.50.10'), false);

    // Distinct IP is refused and does not mutate activeDeviceIps or knownDeviceIps
    assert.equal(isDeviceIdBoundToOtherIp(devId, '192.168.50.20'), true);
    assert.equal(registerActiveDeviceIp(devId, '192.168.50.20'), false);
    assert.equal(
      getClientDeviceId({
        socket: { remoteAddress: '192.168.50.20' },
        headers: { 'x-airbridge-device-id': devId },
        query: {},
      }),
      null,
    );

    // Offline protection remains enforced via knownDeviceIps after unregistering active socket
    unregisterActiveDeviceIp(devId, '192.168.50.10');
    assert.equal(isDeviceIdBoundToOtherIp(devId, '192.168.50.20'), true);
    assert.equal(registerActiveDeviceIp(devId, '192.168.50.20'), false);
    assert.equal(registerActiveDeviceIp(devId, '192.168.50.10'), true);
    unregisterActiveDeviceIp(devId, '192.168.50.10');
  });

  it('blocks WebSocket device ID spoofing from a second IP and preserves targeted file isolation', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    const state = stateStore.getState();
    const prevSec = { ...state.officeSecurity };
    state.officeSecurity.enabled = false;
    state.officeSecurity.requireApproval = false;

    const markerName = 'ws_ip_bind_marker.txt';
    const markerPath = path.join(UPLOADS_DIR, markerName);
    fs.writeFileSync(markerPath, 'targeted-secret-marker');

    const httpRequestFromIp = (localAddress, reqPath, options = {}) =>
      new Promise((resolve, reject) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port,
            localAddress,
            path: reqPath,
            method: options.method || 'GET',
            headers: options.headers || {},
          },
          (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () =>
              resolve({
                status: res.statusCode,
                body: Buffer.concat(chunks).toString('utf8'),
              }),
            );
          },
        );
        req.on('error', reject);
        if (options.body) req.write(options.body);
        req.end();
      });

    let peerAWs1 = null;
    let peerAWs2 = null;
    let peerBWs = null;

    try {
      // 1. Peer A (127.0.0.1) connects via WebSocket as dev_peer_a_iso with its signed device token
      const peerAId = 'dev_peer_a_iso';
      const peerAToken = issueDeviceToken(peerAId);
      const peerACookie = `airbridge_device=${encodeURIComponent(peerAToken)}`;
      peerAWs1 = await new Promise((resolve, reject) => {
        const sock = new WebSocket(
          `ws://127.0.0.1:${port}/?id=${peerAId}&name=PeerA`,
          {
            localAddress: '127.0.0.1',
            headers: { 'x-airbridge-simulated-peer': '1', cookie: peerACookie },
          },
        );
        sock.on('message', (raw) => {
          const msg = JSON.parse(raw.toString());
          if (msg.type === 'init') {
            assert.equal(msg.clientId, peerAId);
            resolve(sock);
          }
        });
        sock.on('error', reject);
      });

      // Same-IP second tab for Peer A succeeds
      peerAWs2 = await new Promise((resolve, reject) => {
        const sock = new WebSocket(
          `ws://127.0.0.1:${port}/?id=${peerAId}&name=PeerA-Tab2`,
          {
            localAddress: '127.0.0.1',
            headers: { 'x-airbridge-simulated-peer': '1', cookie: peerACookie },
          },
        );
        sock.on('message', (raw) => {
          const msg = JSON.parse(raw.toString());
          if (msg.type === 'init') {
            assert.equal(msg.clientId, peerAId);
            resolve(sock);
          }
        });
        sock.on('error', reject);
      });

      stateStore.setTargetedFile(markerName, {
        recipientIds: [peerAId],
        maxDownloads: 5,
        downloadCount: 0,
        expiresAt: Date.now() + 60000,
      });

      // Probe if 127.0.0.2 loopback alias is available (present on Linux, requires lo0 alias on macOS)
      const netMod = require('net');
      const canUseAltLoopback = await new Promise((resolve) => {
        const probe = netMod.connect({
          host: '127.0.0.1',
          port,
          localAddress: '127.0.0.2',
        });
        probe.once('connect', () => {
          probe.destroy();
          resolve(true);
        });
        probe.once('error', () => {
          probe.destroy();
          resolve(false);
        });
      });

      if (canUseAltLoopback) {
        // 2. Peer B (127.0.0.2) is blocked from downloading targeted file before WS attempt
        const beforeRes = await httpRequestFromIp(
          '127.0.0.2',
          `/api/files/${markerName}`,
          {
            headers: {
              'x-airbridge-simulated-peer': '1',
              'x-airbridge-device-id': peerAId,
            },
          },
        );
        assert.equal(beforeRes.status, 403);

        // 3. Peer B (127.0.0.2) attempts WebSocket connection with Peer A's device ID -> rejected
        const peerBOutcome = await new Promise((resolve) => {
          let gotInit = false;
          let upgradeStatus = null;
          peerBWs = new WebSocket(
            `ws://127.0.0.1:${port}/?id=${peerAId}&name=PeerB`,
            {
              localAddress: '127.0.0.2',
              headers: { 'x-airbridge-simulated-peer': '1' },
            },
          );
          peerBWs.on('unexpected-response', (_req, res) => {
            upgradeStatus = res.statusCode;
            res.resume();
            resolve({ gotInit, upgradeStatus });
          });
          peerBWs.on('message', (raw) => {
            const msg = JSON.parse(raw.toString());
            if (msg.type === 'init' && msg.clientId === peerAId) gotInit = true;
          });
          peerBWs.on('close', (code) => {
            resolve({ gotInit, upgradeStatus, code });
          });
          peerBWs.on('error', () => {});
        });
        assert.equal(peerBOutcome.gotInit, false);
        assert.equal(peerBOutcome.upgradeStatus, 403);
        assert.equal(isDeviceIdBoundToOtherIp(peerAId, '127.0.0.2'), true);

        // 4. Peer B (127.0.0.2) still gets HTTP 403 on targeted file download and /api/office/verify-pin
        const afterFileRes = await httpRequestFromIp(
          '127.0.0.2',
          `/api/files/${markerName}`,
          {
            headers: {
              'x-airbridge-simulated-peer': '1',
              'x-airbridge-device-id': peerAId,
            },
          },
        );
        assert.equal(afterFileRes.status, 403);

        const verifyPinRes = await httpRequestFromIp(
          '127.0.0.2',
          '/api/office/verify-pin',
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-airbridge-simulated-peer': '1',
              'x-airbridge-device-id': peerAId,
            },
            body: JSON.stringify({
              pin: '',
              deviceId: peerAId,
              deviceName: 'PeerB',
            }),
          },
        );
        assert.equal(verifyPinRes.status, 403);
      } else {
        assert.equal(isDeviceIdBoundToOtherIp(peerAId, '127.0.0.2'), true);
        assert.equal(registerActiveDeviceIp(peerAId, '127.0.0.2'), false);
        assert.equal(
          getClientDeviceId({
            socket: { remoteAddress: '127.0.0.2' },
            headers: { 'x-airbridge-device-id': peerAId },
            query: {},
          }),
          null,
        );
      }

      // Peer A (127.0.0.1) can still download its targeted file using its signed device cookie
      const peerAFileRes = await httpRequestFromIp(
        '127.0.0.1',
        `/api/files/${markerName}`,
        {
          headers: {
            'x-airbridge-simulated-peer': '1',
            cookie: peerACookie,
          },
        },
      );
      assert.equal(peerAFileRes.status, 200);
      assert.equal(peerAFileRes.body, 'targeted-secret-marker');
    } finally {
      try {
        peerAWs1?.terminate();
      } catch {}
      try {
        peerAWs2?.terminate();
      } catch {}
      try {
        peerBWs?.terminate();
      } catch {}
      stateStore.removeTargetedFile(markerName);
      try {
        fs.unlinkSync(markerPath);
      } catch {}
      state.officeSecurity = prevSec;
      if (typeof server.closeAllConnections === 'function')
        server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('rejects foreign localhost port origins on HTTP routes and WebSocket upgrades while allowing the active port', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const foreignPort = port === 65535 ? port - 1 : port + 1;
    const baseUrl = `http://127.0.0.1:${port}`;
    const state = stateStore.getState();
    const prevEnabled = state.officeSecurity.enabled;
    state.officeSecurity.enabled = false;

    let validWs = null;
    let foreignWs = null;

    try {
      // 1. Foreign localhost port Origin on GET /api/info returns 403 with no ACAO header
      const foreignInfoRes = await fetch(`${baseUrl}/api/info`, {
        headers: { Origin: `http://localhost:${foreignPort}` },
      });
      assert.equal(foreignInfoRes.status, 403);
      assert.equal(
        foreignInfoRes.headers.get('access-control-allow-origin'),
        null,
      );

      // 2. Foreign HTTPS port Origin (HTTPS disabled) returns 403 with no ACAO header
      const foreignHttpsRes = await fetch(`${baseUrl}/api/info`, {
        headers: { Origin: `https://127.0.0.1:${foreignPort}` },
      });
      assert.equal(foreignHttpsRes.status, 403);
      assert.equal(
        foreignHttpsRes.headers.get('access-control-allow-origin'),
        null,
      );

      // 3. Active HTTP port Origin on GET /api/info succeeds and reflects ACAO
      const allowedInfoRes = await fetch(`${baseUrl}/api/info`, {
        headers: { Origin: `http://localhost:${port}` },
      });
      assert.equal(allowedInfoRes.status, 200);
      assert.equal(
        allowedInfoRes.headers.get('access-control-allow-origin'),
        `http://localhost:${port}`,
      );
      const infoData = await allowedInfoRes.json();
      assert.equal(infoData.hostToken, BOOT_HOST_SECRET);

      // 4. Foreign localhost port Origin on WebSocket upgrade is rejected with 403
      const wsForeignStatus = await new Promise((resolve) => {
        foreignWs = new WebSocket(
          `ws://127.0.0.1:${port}/ws?id=dev_foreign_port`,
          {
            headers: { Origin: `http://localhost:${foreignPort}` },
          },
        );
        foreignWs.on('unexpected-response', (_req, res) => {
          res.resume();
          resolve(res.statusCode);
        });
        foreignWs.on('error', () => {});
      });
      assert.equal(wsForeignStatus, 403);

      // 5. Active localhost port Origin on WebSocket upgrade succeeds
      validWs = await new Promise((resolve, reject) => {
        const sock = new WebSocket(
          `ws://127.0.0.1:${port}/ws?id=dev_valid_port`,
          {
            headers: { Origin: `http://localhost:${port}` },
          },
        );
        sock.on('message', (raw) => {
          const msg = JSON.parse(raw.toString());
          if (msg.type === 'init') resolve(sock);
        });
        sock.on('unexpected-response', (_req, res) => {
          res.resume();
          reject(new Error(`Unexpected HTTP status ${res.statusCode}`));
        });
        sock.on('error', reject);
      });
      assert.ok(validWs);
    } finally {
      try {
        foreignWs?.terminate();
      } catch {}
      try {
        validWs?.close();
      } catch {}
      state.officeSecurity.enabled = prevEnabled;
      if (typeof server.closeAllConnections === 'function')
        server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('requires valid X-AirBridge-Host-Token on all mutating host-only routes even from loopback', async () => {
    const testServer = http.createServer(app);
    await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${testServer.address().port}`;

    const state = stateStore.getState();
    const prevSec = { ...state.officeSecurity };
    const prevSettings = { ...state.roomSettings };
    const prevApproved = [...(state.approvedDevices || [])];
    const prevPending = [...(state.pendingApprovalRequests || [])];
    const prevChat = [...(state.chatHistory || [])];
    const prevClip = [...(state.clipboardHistory || [])];

    try {
      state.officeSecurity.enabled = false;
      state.chatHistory = [
        {
          id: 'msg_token_test',
          text: 'keep',
          from: 'Host',
          timestamp: Date.now(),
        },
      ];
      state.clipboardHistory = [
        {
          id: 'clip_token_test',
          text: 'keep',
          from: 'Host',
          timestamp: Date.now(),
        },
      ];
      state.approvedDevices = ['dev_kick_target'];
      state.pendingApprovalRequests = [
        {
          id: 'dev_approve_target',
          name: 'Peer',
          ip: '10.0.0.9',
          requestedAt: Date.now(),
          sessionId: 'sess_test_1',
        },
      ];

      const routes = [
        {
          path: '/api/office/room-settings',
          body: { roomName: 'Token-Checked Room' },
        },
        {
          path: '/api/office/approve-device',
          body: { deviceId: 'dev_approve_target', approved: true },
        },
        { path: '/api/office/configure', body: { enabled: false } },
        {
          path: '/api/office/kick-device',
          body: { deviceId: 'dev_kick_target' },
        },
        { path: '/api/chat/clear', body: {} },
        { path: '/api/clipboard/clear', body: {} },
        {
          path: '/api/open-in-finder',
          body: { filename: 'nonexistent_host_token_check.txt' },
        },
        { path: '/api/open-url', body: { url: 'invalid-url-for-token-check' } },
      ];

      // 1. Omitted or invalid X-AirBridge-Host-Token must return 403 for every route
      for (const route of routes) {
        const noTokenRes = await fetch(`${baseUrl}${route.path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(route.body),
        });
        assert.equal(
          noTokenRes.status,
          403,
          `Expected 403 without token on ${route.path}`,
        );

        const badTokenRes = await fetch(`${baseUrl}${route.path}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': 'invalid-host-token',
          },
          body: JSON.stringify(route.body),
        });
        assert.equal(
          badTokenRes.status,
          403,
          `Expected 403 with invalid token on ${route.path}`,
        );
      }

      // Verify none of the rejected requests mutated state
      assert.equal(state.chatHistory.length, 1);
      assert.equal(state.clipboardHistory.length, 1);
      assert.ok(state.approvedDevices.includes('dev_kick_target'));

      // 2. Valid X-AirBridge-Host-Token passes host authorization on every route
      for (const route of routes) {
        const validRes = await fetch(`${baseUrl}${route.path}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify(route.body),
        });
        const expectedStatus =
          route.path === '/api/open-in-finder'
            ? 404
            : route.path === '/api/open-url'
              ? 400
              : 200;
        assert.equal(
          validRes.status,
          expectedStatus,
          `Expected ${expectedStatus} with valid token on ${route.path}`,
        );
      }

      assert.equal(state.roomSettings.roomName, 'Token-Checked Room');
      assert.equal(state.chatHistory.length, 0);
      assert.equal(state.clipboardHistory.length, 0);
    } finally {
      state.officeSecurity = prevSec;
      state.roomSettings = prevSettings;
      state.approvedDevices = prevApproved;
      state.pendingApprovalRequests = prevPending;
      state.chatHistory = prevChat;
      state.clipboardHistory = prevClip;
      await new Promise((resolve) => testServer.close(resolve));
    }
  });

  it('immediately revokes kicked device sessions across HTTP and WebSocket when requireApproval is false without affecting other peers', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const state = stateStore.getState();
    const prevSec = { ...state.officeSecurity };
    const prevApproved = [...(state.approvedDevices || [])];
    const prevPending = [...(state.pendingApprovalRequests || [])];

    const kickedDeviceId = 'dev_kicked_peer_1';
    const otherDeviceId = 'dev_unkicked_peer_2';
    const sockets = [];

    const extractSessionCookie = (res) => {
      const setCookie = res.headers.get('set-cookie') || '';
      const match = setCookie.match(/airbridge_session=([^;]+)/);
      return match ? match[1] : null;
    };

    const connectWs = (deviceId, cookieToken) =>
      new Promise((resolve, reject) => {
        const ws = new WebSocket(
          `ws://127.0.0.1:${port}/ws?id=${encodeURIComponent(deviceId)}`,
          {
            headers: {
              'x-airbridge-simulated-peer': '1',
              cookie: `airbridge_session=${cookieToken}`,
            },
          },
        );
        sockets.push(ws);
        const timer = setTimeout(
          () => reject(new Error('Timed out waiting for WS response')),
          3000,
        );
        ws.once('message', (raw) => {
          clearTimeout(timer);
          resolve({ status: 101, type: JSON.parse(raw.toString()).type, ws });
        });
        ws.once('unexpected-response', (_req, res) => {
          clearTimeout(timer);
          res.resume();
          resolve({ status: res.statusCode, type: null, ws });
        });
        ws.once('error', () => {
          // Handled via unexpected-response or close
        });
      });

    try {
      resetPinAttempts('127.0.0.1');

      // 1. Host enables Office Mode with requireApproval: false and PIN "4321"
      const cfgRes = await fetch(`${baseUrl}/api/office/configure`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          enabled: true,
          requireApproval: false,
          pin: '4321',
        }),
      });
      assert.equal(cfgRes.status, 200);

      // 2. Two simulated peers authenticate with PIN
      const peer1AuthRes = await fetch(`${baseUrl}/api/office/verify-pin`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': '1',
          'x-airbridge-device-id': kickedDeviceId,
          'x-airbridge-device-token': issueDeviceToken(kickedDeviceId),
        },
        body: JSON.stringify({
          pin: '4321',
          deviceId: kickedDeviceId,
          deviceName: 'Kicked Peer',
        }),
      });
      assert.equal(peer1AuthRes.status, 200);
      const peer1Cookie = extractSessionCookie(peer1AuthRes);
      const peer1Body = await peer1AuthRes.json();
      assert.ok(peer1Cookie);
      assert.ok(peer1Body.token);
      assert.ok(peer1Body.downloadToken);

      const peer2AuthRes = await fetch(`${baseUrl}/api/office/verify-pin`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': '1',
          'x-airbridge-device-id': otherDeviceId,
          'x-airbridge-device-token': issueDeviceToken(otherDeviceId),
        },
        body: JSON.stringify({
          pin: '4321',
          deviceId: otherDeviceId,
          deviceName: 'Remaining Peer',
        }),
      });
      assert.equal(peer2AuthRes.status, 200);
      const peer2Cookie = extractSessionCookie(peer2AuthRes);
      const peer2Body = await peer2AuthRes.json();
      assert.ok(peer2Cookie);
      assert.ok(peer2Body.token);

      // Verify both peers have access before kick
      const preKickFiles = await fetch(`${baseUrl}/api/files`, {
        headers: {
          'x-airbridge-simulated-peer': '1',
          'x-airbridge-device-id': kickedDeviceId,
          cookie: `airbridge_session=${peer1Cookie}`,
        },
      });
      assert.equal(preKickFiles.status, 200);

      const preKickDlTokenRes = await fetch(
        `${baseUrl}/api/download-zip?dlToken=${encodeURIComponent(peer1Body.downloadToken)}`,
        {
          headers: {
            'x-airbridge-simulated-peer': '1',
            'x-airbridge-device-id': kickedDeviceId,
          },
        },
      );
      assert.equal(preKickDlTokenRes.status, 200);
      await preKickDlTokenRes.arrayBuffer();

      const preKickWs = await connectWs(kickedDeviceId, peer1Cookie);
      assert.equal(preKickWs.status, 101);
      assert.equal(preKickWs.type, 'init');

      // 3. Host kicks peer 1
      const kickRes = await fetch(`${baseUrl}/api/office/kick-device`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ deviceId: kickedDeviceId }),
      });
      assert.equal(kickRes.status, 200);

      // 4. Kicked peer's cookie, bearer token, download token, and WS reconnect must all fail with 401
      const postKickCookieRes = await fetch(`${baseUrl}/api/files`, {
        headers: {
          'x-airbridge-simulated-peer': '1',
          'x-airbridge-device-id': kickedDeviceId,
          cookie: `airbridge_session=${peer1Cookie}`,
        },
      });
      assert.equal(postKickCookieRes.status, 401);

      const postKickBearerRes = await fetch(`${baseUrl}/api/files`, {
        headers: {
          'x-airbridge-simulated-peer': '1',
          'x-airbridge-device-id': kickedDeviceId,
          authorization: `Bearer ${peer1Body.token}`,
        },
      });
      assert.equal(postKickBearerRes.status, 401);

      const postKickDlTokenRes = await fetch(
        `${baseUrl}/api/download-zip?dlToken=${encodeURIComponent(peer1Body.downloadToken)}`,
        {
          headers: {
            'x-airbridge-simulated-peer': '1',
            'x-airbridge-device-id': kickedDeviceId,
          },
        },
      );
      assert.equal(postKickDlTokenRes.status, 401);

      const postKickWs = await connectWs(kickedDeviceId, peer1Cookie);
      assert.equal(postKickWs.status, 401);

      // 5. Un-kicked second peer retains HTTP (cookie & bearer) and WebSocket access
      const peer2CookieRes = await fetch(`${baseUrl}/api/files`, {
        headers: {
          'x-airbridge-simulated-peer': '1',
          'x-airbridge-device-id': otherDeviceId,
          cookie: `airbridge_session=${peer2Cookie}`,
        },
      });
      assert.equal(peer2CookieRes.status, 200);

      const peer2BearerRes = await fetch(`${baseUrl}/api/files`, {
        headers: {
          'x-airbridge-simulated-peer': '1',
          'x-airbridge-device-id': otherDeviceId,
          authorization: `Bearer ${peer2Body.token}`,
        },
      });
      assert.equal(peer2BearerRes.status, 200);

      const peer2Ws = await connectWs(otherDeviceId, peer2Cookie);
      assert.equal(peer2Ws.status, 101);
      assert.equal(peer2Ws.type, 'init');

      // 6. Kicked peer legitimately re-authenticating with the PIN receives a valid new session,
      //    while its old pre-kick token remains revoked.
      const reauthRes = await fetch(`${baseUrl}/api/office/verify-pin`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': '1',
          'x-airbridge-device-id': kickedDeviceId,
        },
        body: JSON.stringify({
          pin: '4321',
          deviceId: kickedDeviceId,
          deviceName: 'Kicked Peer',
        }),
      });
      assert.equal(reauthRes.status, 200);
      const newCookie = extractSessionCookie(reauthRes);
      assert.ok(newCookie);

      const reauthFilesRes = await fetch(`${baseUrl}/api/files`, {
        headers: {
          'x-airbridge-simulated-peer': '1',
          'x-airbridge-device-id': kickedDeviceId,
          cookie: `airbridge_session=${newCookie}`,
        },
      });
      assert.equal(reauthFilesRes.status, 200);

      const oldCookieStillRevoked = await fetch(`${baseUrl}/api/files`, {
        headers: {
          'x-airbridge-simulated-peer': '1',
          'x-airbridge-device-id': kickedDeviceId,
          cookie: `airbridge_session=${peer1Cookie}`,
        },
      });
      assert.equal(oldCookieStillRevoked.status, 401);
    } finally {
      sockets.forEach((ws) => {
        try {
          ws.terminate();
        } catch {}
      });
      state.officeSecurity = prevSec;
      state.approvedDevices = prevApproved;
      state.pendingApprovalRequests = prevPending;
      resetPinAttempts('127.0.0.1');
      if (typeof server.closeAllConnections === 'function')
        server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('restricts dlToken authorization to download and preview routes and prevents PIN or deviceId leaks', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const state = stateStore.getState();
    const prevSec = { ...state.officeSecurity };
    const testPin = '7391';
    state.officeSecurity = {
      enabled: true,
      pin: testPin,
      requireApproval: false,
    };
    resetPinAttempts('127.0.0.1');

    const testFileName = 'dltoken_scope_test.txt';
    const testFilePath = path.join(UPLOADS_DIR, testFileName);
    const targetedFileName = 'dltoken_scope_targeted.txt';
    const targetedFilePath = path.join(UPLOADS_DIR, targetedFileName);
    const testFolderName = 'dltoken_scope_dir';
    const testFolderPath = path.join(UPLOADS_DIR, testFolderName);
    const testNestedPath = path.join(testFolderPath, 'nested.txt');

    fs.mkdirSync(testFolderPath, { recursive: true });
    fs.writeFileSync(testFilePath, 'download-token-ok');
    fs.writeFileSync(targetedFilePath, 'targeted-download-ok');
    fs.writeFileSync(testNestedPath, 'folder-download-ok');

    try {
      // 1. Mint a dlToken as an authenticated simulated peer with a signed device identity
      const peerDeviceId = 'dev_dltoken_owner_1';
      const peerDeviceToken = issueDeviceToken(peerDeviceId);
      stateStore.setTargetedFile(targetedFileName, {
        recipientIds: [peerDeviceId],
        maxDownloads: null,
        downloadCount: 0,
        expiresAt: null,
      });

      const dlTokenRes = await fetch(`${baseUrl}/api/office/download-token`, {
        method: 'POST',
        headers: {
          'x-airbridge-simulated-peer': '1',
          'x-airbridge-pin': testPin,
          cookie: `${DEVICE_TOKEN_COOKIE}=${peerDeviceToken}`,
        },
      });
      assert.equal(dlTokenRes.status, 200);
      const { token: dlToken } = await dlTokenRes.json();
      assert.ok(dlToken);

      const qs = `?dlToken=${encodeURIComponent(dlToken)}`;

      // 2. GET /api/info with ONLY dlToken must NOT authenticate, leak Room PIN, or impersonate peerDeviceId
      const infoRes = await fetch(`${baseUrl}/api/info${qs}`, {
        headers: { 'x-airbridge-simulated-peer': '1' },
      });
      assert.equal(infoRes.status, 200);
      const infoBody = await infoRes.json();
      assert.equal(infoBody.officeSecurity?.requiresAuth, true);
      assert.equal(infoBody.officeSecurity?.pin, undefined);
      assert.notEqual(infoBody.deviceId, peerDeviceId);

      // 3. Non-download GET endpoints must reject dlToken-only requests with HTTP 401
      const rejectedEndpoints = [
        '/api/chat',
        '/api/clipboard',
        '/api/diagnostics',
        '/api/share-links',
        '/api/share-links/nonexistent-link',
        '/api/files',
        '/api/files/',
        '/api/upload-preflight/nonexistent-session/status',
        '/api/upload-parallel/nonexistent-file/status',
        '/api/folder-manifest',
        `/api/folder-manifest/${testFolderName}`,
      ];
      for (const ep of rejectedEndpoints) {
        const res = await fetch(`${baseUrl}${ep}${qs}`, {
          headers: { 'x-airbridge-simulated-peer': '1' },
        });
        assert.equal(
          res.status,
          401,
          `Expected 401 for ${ep} with dlToken only, got ${res.status}`,
        );
      }

      // 4. Legitimate browser download and preview routes must still succeed with dlToken
      const fileRes = await fetch(`${baseUrl}/api/files/${testFileName}${qs}`, {
        headers: { 'x-airbridge-simulated-peer': '1' },
      });
      assert.equal(fileRes.status, 200);
      assert.equal(await fileRes.text(), 'download-token-ok');

      const headFileRes = await fetch(
        `${baseUrl}/api/files/${testFileName}${qs}`,
        {
          method: 'HEAD',
          headers: { 'x-airbridge-simulated-peer': '1' },
        },
      );
      assert.equal(headFileRes.status, 200);

      const rawRes = await fetch(
        `${baseUrl}/api/files-raw/${testFileName}${qs}`,
        {
          headers: { 'x-airbridge-simulated-peer': '1' },
        },
      );
      assert.equal(rawRes.status, 200);
      assert.equal(await rawRes.text(), 'download-token-ok');

      const rangedRes = await fetch(
        `${baseUrl}/api/files-ranged/${testFileName}${qs}`,
        {
          headers: {
            'x-airbridge-simulated-peer': '1',
            range: 'bytes=0-7',
          },
        },
      );
      assert.equal(rangedRes.status, 206);
      assert.equal(await rangedRes.text(), 'download');

      // Thumbnail route passes office auth (returns 404 for non-image text file, not 401)
      const thumbRes = await fetch(
        `${baseUrl}/api/thumbnails/${testFileName}${qs}`,
        {
          headers: { 'x-airbridge-simulated-peer': '1' },
        },
      );
      assert.notEqual(thumbRes.status, 401);
      assert.equal(thumbRes.status, 404);

      const folderZipRes = await fetch(
        `${baseUrl}/api/download-folder/${testFolderName}${qs}`,
        {
          headers: { 'x-airbridge-simulated-peer': '1' },
        },
      );
      assert.equal(folderZipRes.status, 200);
      await folderZipRes.arrayBuffer();

      const allZipRes = await fetch(`${baseUrl}/api/download-zip${qs}`, {
        headers: { 'x-airbridge-simulated-peer': '1' },
      });
      assert.equal(allZipRes.status, 200);
      await allZipRes.arrayBuffer();

      // Targeted file download still resolves deviceId from dlToken on allowed download routes
      const targetedRes = await fetch(
        `${baseUrl}/api/files/${targetedFileName}${qs}`,
        {
          headers: { 'x-airbridge-simulated-peer': '1' },
        },
      );
      assert.equal(targetedRes.status, 200);
      assert.equal(await targetedRes.text(), 'targeted-download-ok');
    } finally {
      stateStore.removeTargetedFile(targetedFileName);
      try {
        fs.unlinkSync(testFilePath);
      } catch {}
      try {
        fs.unlinkSync(targetedFilePath);
      } catch {}
      try {
        fs.rmSync(testFolderPath, { recursive: true, force: true });
      } catch {}
      state.officeSecurity = prevSec;
      resetPinAttempts('127.0.0.1');
      if (typeof server.closeAllConnections === 'function')
        server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('redacts Room PIN from disabled office_security_updated WebSocket broadcasts to non-host peers', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const state = stateStore.getState();
    const prevSec = { ...state.officeSecurity };
    const prevApproved = [...(state.approvedDevices || [])];

    let peerWs = null;
    let hostWs = null;

    const createMessageWaiter = (ws) => {
      const queue = [];
      const waiters = [];
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        const idx = waiters.findIndex((w) => w.predicate(msg));
        if (idx !== -1) {
          const [waiter] = waiters.splice(idx, 1);
          clearTimeout(waiter.timer);
          waiter.resolve(msg);
        } else {
          queue.push(msg);
        }
      });
      return (predicate, label) =>
        new Promise((resolve, reject) => {
          const idx = queue.findIndex(predicate);
          if (idx !== -1) {
            resolve(queue.splice(idx, 1)[0]);
            return;
          }
          const timer = setTimeout(() => {
            const wIdx = waiters.indexOf(waiter);
            if (wIdx !== -1) waiters.splice(wIdx, 1);
            reject(new Error(`Timed out waiting for WS frame: ${label}`));
          }, 3000);
          const waiter = { predicate, resolve, timer };
          waiters.push(waiter);
        });
    };

    try {
      state.officeSecurity = {
        enabled: false,
        pin: '1234',
        requireApproval: false,
      };
      state.approvedDevices = [];

      peerWs = new WebSocket(`ws://127.0.0.1:${port}/ws?simulatePeer=1`, {
        headers: { 'x-airbridge-simulated-peer': 'true' },
      });
      const waitForPeer = createMessageWaiter(peerWs);
      await waitForPeer((m) => m.type === 'init', 'peer init');

      hostWs = new WebSocket(
        `ws://127.0.0.1:${port}/ws?id=dev_host_pin_redaction`,
      );
      const waitForHost = createMessageWaiter(hostWs);
      await waitForHost((m) => m.type === 'init', 'host init');

      // 1. Host enables Office Security with PIN "4826"
      const enableRes = await fetch(`${baseUrl}/api/office/configure`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ enabled: true, pin: '4826' }),
      });
      assert.equal(enableRes.status, 200);

      const peerEnableMsg = await waitForPeer(
        (m) =>
          m.type === 'office_security_updated' &&
          m.officeSecurity?.enabled === true,
        'peer enable office_security_updated',
      );
      assert.equal(peerEnableMsg.officeSecurity?.pin, undefined);

      const peerAuthReq = await waitForPeer(
        (m) => m.type === 'auth_required',
        'peer auth_required',
      );
      assert.equal(peerAuthReq.officeSecurity, true);

      const hostEnableMsg = await waitForHost(
        (m) =>
          m.type === 'office_security_updated' &&
          m.officeSecurity?.enabled === true,
        'host enable office_security_updated',
      );
      assert.equal(hostEnableMsg.officeSecurity?.pin, '4826');

      // 2. Host disables Office Security -> peer must NOT receive the retained PIN
      const disableRes = await fetch(`${baseUrl}/api/office/configure`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ enabled: false }),
      });
      assert.equal(disableRes.status, 200);
      const disableBody = await disableRes.json();
      assert.equal(disableBody.officeSecurity?.enabled, false);
      assert.equal(disableBody.officeSecurity?.pin, '4826');

      const peerDisableMsg = await waitForPeer(
        (m) =>
          m.type === 'office_security_updated' &&
          m.officeSecurity?.enabled === false,
        'peer disable office_security_updated',
      );
      assert.equal(peerDisableMsg.officeSecurity?.pin, undefined);
      assert.equal(Object.hasOwn(peerDisableMsg.officeSecurity, 'pin'), false);
      assert.equal(peerDisableMsg.reauthenticate, true);
      assert.equal(peerDisableMsg.approvedCount, 0);

      const hostDisableMsg = await waitForHost(
        (m) =>
          m.type === 'office_security_updated' &&
          m.officeSecurity?.enabled === false,
        'host disable office_security_updated',
      );
      assert.equal(hostDisableMsg.officeSecurity?.enabled, false);

      // 3. Defense-in-depth: direct broadcast() with a PIN while disabled still redacts for peers
      const { broadcast } = require('../index');
      broadcast({
        type: 'office_security_updated',
        reauthenticate: true,
        officeSecurity: {
          enabled: false,
          pin: '4826',
          requireApproval: false,
        },
        approvedCount: 2,
      });

      const peerDirectMsg = await waitForPeer(
        (m) => m.type === 'office_security_updated' && m.approvedCount === 2,
        'peer direct broadcast office_security_updated',
      );
      assert.equal(peerDirectMsg.officeSecurity?.enabled, false);
      assert.equal(peerDirectMsg.officeSecurity?.requireApproval, false);
      assert.equal(peerDirectMsg.officeSecurity?.pin, undefined);
      assert.equal(Object.hasOwn(peerDirectMsg.officeSecurity, 'pin'), false);
      assert.equal(peerDirectMsg.reauthenticate, true);
      assert.equal(peerDirectMsg.approvedCount, 2);
    } finally {
      try {
        peerWs?.terminate();
      } catch {}
      try {
        hostWs?.terminate();
      } catch {}
      state.officeSecurity = prevSec;
      state.approvedDevices = prevApproved;
      resetPinAttempts('127.0.0.1');
      if (typeof server.closeAllConnections === 'function')
        server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
