const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

const tmpDir = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-pairing-code-'),
);
process.env.AIRBRIDGE_DATA_DIR = path.join(tmpDir, 'data');
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(tmpDir, 'uploads');
process.env.DISABLE_HTTPS = '1';
process.env.AUTO_OPEN = 'false';

const {
  issuePairingCode,
  getActivePairingCode,
  consumePairingCode,
  rotateSessions,
  issueDeviceToken,
} = require('../middleware/auth');
const { server, stateStore, BOOT_HOST_SECRET } = require('../index');
const {
  createOfficeRouter,
  MAX_DENIED_APPROVAL_ENTRIES,
} = require('../routes/office');
const express = require('express');
const http = require('node:http');
const WebSocket = require('ws');

describe('6-Digit Pairing Code primitives', () => {
  it('mints 6-digit numeric codes, reuses active unexpired code, and enforces single-use consumption', () => {
    rotateSessions();
    assert.equal(getActivePairingCode(), null);

    const issued = issuePairingCode(60_000);
    assert.match(issued.code, /^\d{6}$/);
    assert.equal(issued.expiresInMs, 60_000);
    assert.ok(issued.expiresAt > Date.now());

    const active = getActivePairingCode(10_000);
    assert.ok(active);
    assert.equal(active.code, issued.code);

    // Accepts whitespace/hyphen formatting when redeeming
    const spaced = `${issued.code.slice(0, 3)} ${issued.code.slice(3)}`;
    const consumed = consumePairingCode(spaced);
    assert.ok(consumed);
    assert.equal(consumed.code, issued.code);

    // Second redemption must fail (single-use)
    assert.equal(consumePairingCode(issued.code), null);
    assert.equal(getActivePairingCode(), null);
  });

  it('rejects malformed codes, expired codes, and codes invalidated by session/PIN rotation', async () => {
    rotateSessions();
    assert.equal(consumePairingCode(''), null);
    assert.equal(consumePairingCode('12345'), null);
    assert.equal(consumePairingCode('abcdef'), null);
    assert.equal(consumePairingCode(null), null);

    const beforeRotation = issuePairingCode(60_000);
    rotateSessions();
    assert.equal(consumePairingCode(beforeRotation.code), null);

    const shortLived = issuePairingCode(1000);
    // Simulate expiration by advancing time check via waiting slightly over 1s
    await new Promise((resolve) => setTimeout(resolve, 1050));
    assert.equal(consumePairingCode(shortLived.code), null);
  });
});

describe('6-Digit Pairing Code HTTP routes and /join page', () => {
  it('enforces host-only minting, single-use redemption, PIN rotation, rate limiting, and serves /join', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // Enable Office Security via host endpoint
      const enableRes = await fetch(`${baseUrl}/api/office/configure`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ enabled: true, pin: '4321' }),
      });
      assert.equal(enableRes.status, 200);

      // Non-host peer cannot mint pairing codes (403)
      const peerMint = await fetch(`${baseUrl}/api/office/pairing-code`, {
        method: 'POST',
        headers: { 'x-airbridge-simulated-peer': '1' },
      });
      assert.equal(peerMint.status, 403);

      // Host mints a 6-digit code
      const hostMint1 = await fetch(`${baseUrl}/api/office/pairing-code`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({}),
      });
      assert.equal(hostMint1.status, 200);
      const mintData1 = await hostMint1.json();
      assert.equal(mintData1.success, true);
      assert.match(mintData1.code, /^\d{6}$/);
      assert.ok(mintData1.expiresAt > Date.now());
      assert.ok(mintData1.expiresInMs > 0);

      // Second host call without force returns the same active code
      const hostMintReuse = await fetch(`${baseUrl}/api/office/pairing-code`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({}),
      });
      assert.equal(hostMintReuse.status, 200);
      const reuseData = await hostMintReuse.json();
      assert.equal(reuseData.code, mintData1.code);

      // Malformed code returns HTTP 400
      const malformedRes = await fetch(`${baseUrl}/api/office/redeem-code`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': '1',
        },
        body: JSON.stringify({ code: '123' }),
      });
      assert.equal(malformedRes.status, 400);

      // Peer redeems valid 6-digit code and receives session + cookie
      const redeem1 = await fetch(`${baseUrl}/api/office/redeem-code`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': '1',
          'x-airbridge-device-id': 'dev_code_peer_1',
        },
        body: JSON.stringify({
          code: `${mintData1.code.slice(0, 3)} ${mintData1.code.slice(3)}`,
          deviceId: 'dev_code_peer_1',
          deviceName: 'Desktop Browser',
        }),
      });
      assert.equal(redeem1.status, 200);
      const redeem1Data = await redeem1.json();
      assert.equal(redeem1Data.success, true);
      assert.equal(redeem1Data.approved, true);
      assert.ok(redeem1Data.token);
      const setCookie = redeem1.headers.get('set-cookie') || '';
      assert.match(setCookie, /airbridge_session=/);

      // Replaying the same code fails with HTTP 401
      const redeemReplay = await fetch(`${baseUrl}/api/office/redeem-code`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': '1',
          'x-airbridge-device-id': 'dev_code_peer_2',
        },
        body: JSON.stringify({
          code: mintData1.code,
          deviceId: 'dev_code_peer_2',
          deviceName: 'Replay Peer',
        }),
      });
      assert.equal(redeemReplay.status, 401);

      // Rotating office PIN invalidates previously minted pairing codes
      const hostMint2 = await fetch(`${baseUrl}/api/office/pairing-code`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ force: true }),
      });
      assert.equal(hostMint2.status, 200);
      const mintData2 = await hostMint2.json();
      assert.match(mintData2.code, /^\d{6}$/);

      const rotateRes = await fetch(`${baseUrl}/api/office/configure`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ enabled: true, pin: '8765' }),
      });
      assert.equal(rotateRes.status, 200);

      const redeemAfterRotate = await fetch(
        `${baseUrl}/api/office/redeem-code`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-simulated-peer': '1',
          },
          body: JSON.stringify({ code: mintData2.code }),
        },
      );
      assert.equal(redeemAfterRotate.status, 401);

      // GET /join issues signed device identity cookie, disables caching, and serves built SPA or accessible fallback
      const joinHtmlRes = await fetch(`${baseUrl}/join`);
      assert.equal(joinHtmlRes.status, 200);
      assert.match(joinHtmlRes.headers.get('cache-control') || '', /no-store/);
      assert.match(
        joinHtmlRes.headers.get('set-cookie') || '',
        /airbridge_device=/,
      );
      const joinHtml = await joinHtmlRes.text();
      const builtIndexPath = path.join(__dirname, '..', 'public', 'index.html');
      if (fs.existsSync(builtIndexPath)) {
        assert.match(joinHtml, /<div id="root"><\/div>/);
      } else {
        assert.match(joinHtml, /Enter 6-digit pairing code/);
        assert.match(joinHtml, /src="\/join\.js"/);
        assert.match(joinHtml, /id="join-cancel"/);
        assert.equal((joinHtml.match(/class="digit-input"/g) || []).length, 6);
      }

      const joinJsRes = await fetch(`${baseUrl}/join.js`);
      assert.equal(joinJsRes.status, 200);
      const joinJs = await joinJsRes.text();
      assert.match(joinJs, /\/api\/office\/redeem-code/);
      assert.equal(
        (joinJs.match(/\bredeemCode\(code\);/g) || []).length,
        1,
        'Expected fallback /join.js to call redeemCode(code) only on explicit form submit',
      );
      assert.match(joinJs, /data\.status === 'denied'/);
      assert.match(joinJs, /data\.status === 'expired'/);

      // Host-only WebSocket pairing_credential_consumed broadcast on redeem-code and redeem-ticket
      const hostWsMessages = [];
      const peerWsMessages = [];

      // Mint a fresh code to authenticate a peer first
      const wsPeerCodeRes = await fetch(`${baseUrl}/api/office/pairing-code`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ force: true }),
      });
      const wsPeerCodeData = await wsPeerCodeRes.json();
      const wsPeerRedeemRes = await fetch(`${baseUrl}/api/office/redeem-code`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': '1',
          'x-airbridge-device-id': 'dev_ws_peer_listener',
        },
        body: JSON.stringify({
          code: wsPeerCodeData.code,
          deviceId: 'dev_ws_peer_listener',
          deviceName: 'Peer Listener',
        }),
      });
      assert.equal(wsPeerRedeemRes.status, 200);
      const wsPeerRedeemData = await wsPeerRedeemRes.json();
      const wsPeerCookies = (
        typeof wsPeerRedeemRes.headers.getSetCookie === 'function'
          ? wsPeerRedeemRes.headers.getSetCookie()
          : [wsPeerRedeemRes.headers.get('set-cookie') || '']
      )
        .map((c) => c.split(';')[0])
        .filter(Boolean)
        .join('; ');

      const openSocket = (url, options = {}) =>
        new Promise((resolve, reject) => {
          const ws = new WebSocket(url, options);
          const timer = setTimeout(() => {
            ws.terminate();
            reject(new Error(`Timed out opening WebSocket ${url}`));
          }, 4000);
          ws.once('open', () => {
            clearTimeout(timer);
            resolve(ws);
          });
          ws.once('unexpected-response', (_req, res) => {
            clearTimeout(timer);
            res.resume();
            reject(new Error(`Unexpected HTTP ${res.statusCode} for ${url}`));
          });
          ws.once('error', (err) => {
            clearTimeout(timer);
            reject(err);
          });
        });

      const closeSocket = (ws) =>
        new Promise((resolve) => {
          if (!ws || ws.readyState === WebSocket.CLOSED) return resolve();
          ws.once('close', resolve);
          ws.terminate();
        });

      const hostWs = await openSocket(
        `ws://127.0.0.1:${port}/ws?id=dev_host_listener&name=Host&hostToken=${encodeURIComponent(BOOT_HOST_SECRET)}`,
      );
      const peerWs = await openSocket(
        `ws://127.0.0.1:${port}/ws?id=${encodeURIComponent(wsPeerRedeemData.deviceId)}&name=Peer&simulatePeer=1`,
        {
          headers: {
            cookie: wsPeerCookies,
            'x-airbridge-simulated-peer': '1',
          },
        },
      );

      hostWs.on('message', (raw) => {
        try {
          hostWsMessages.push(JSON.parse(String(raw)));
        } catch {}
      });
      peerWs.on('message', (raw) => {
        try {
          peerWsMessages.push(JSON.parse(String(raw)));
        } catch {}
      });

      // Redeem a 6-digit code -> host WS gets pairing_credential_consumed (kind: 'code'), peer WS does NOT
      const codeForWsRes = await fetch(`${baseUrl}/api/office/pairing-code`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ force: true }),
      });
      const codeForWs = (await codeForWsRes.json()).code;
      const redeemCodeForWs = await fetch(`${baseUrl}/api/office/redeem-code`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': '1',
          'x-airbridge-device-id': 'dev_ws_code_consumer',
        },
        body: JSON.stringify({
          code: codeForWs,
          deviceId: 'dev_ws_code_consumer',
          deviceName: 'Code Consumer',
        }),
      });
      assert.equal(redeemCodeForWs.status, 200);

      // Redeem a QR join ticket -> host WS gets pairing_credential_consumed (kind: 'ticket'), peer WS does NOT
      const ticketForWsRes = await fetch(`${baseUrl}/api/office/join-ticket`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
      });
      const ticketForWs = (await ticketForWsRes.json()).ticket;
      const redeemTicketForWs = await fetch(
        `${baseUrl}/api/office/redeem-ticket`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-simulated-peer': '1',
            'x-airbridge-device-id': 'dev_ws_ticket_consumer',
          },
          body: JSON.stringify({
            ticket: ticketForWs,
            deviceId: 'dev_ws_ticket_consumer',
            deviceName: 'Ticket Consumer',
          }),
        },
      );
      assert.equal(redeemTicketForWs.status, 200);

      await new Promise((resolve) => setTimeout(resolve, 100));

      const hostConsumedEvents = hostWsMessages.filter(
        (m) => m && m.type === 'pairing_credential_consumed',
      );
      const peerConsumedEvents = peerWsMessages.filter(
        (m) => m && m.type === 'pairing_credential_consumed',
      );
      assert.ok(
        hostConsumedEvents.some((e) => e.kind === 'code'),
        'Expected host WebSocket to receive pairing_credential_consumed for code',
      );
      assert.ok(
        hostConsumedEvents.some((e) => e.kind === 'ticket'),
        'Expected host WebSocket to receive pairing_credential_consumed for ticket',
      );
      assert.equal(
        peerConsumedEvents.length,
        0,
        'Peer WebSocket must never receive pairing_credential_consumed events',
      );

      await Promise.all([closeSocket(hostWs), closeSocket(peerWs)]);

      // Approval lifecycle states via GET /api/office/approval-status: pending -> denied -> expired
      const enableApprovalRes = await fetch(`${baseUrl}/api/office/configure`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          enabled: true,
          pin: '8765',
          requireApproval: true,
        }),
      });
      assert.equal(enableApprovalRes.status, 200);

      const approvalCodeRes = await fetch(
        `${baseUrl}/api/office/pairing-code`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({ force: true }),
        },
      );
      const approvalCode = (await approvalCodeRes.json()).code;

      const pendingPeerRes = await fetch(`${baseUrl}/api/office/redeem-code`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': '1',
          'x-airbridge-device-id': 'dev_denied_peer_1',
        },
        body: JSON.stringify({
          code: approvalCode,
          deviceId: 'dev_denied_peer_1',
          deviceName: 'Waiting Peer',
        }),
      });
      assert.equal(pendingPeerRes.status, 200);
      const pendingPeerBody = await pendingPeerRes.json();
      assert.equal(pendingPeerBody.pendingApproval, true);
      const pendingPeerCookie = (
        typeof pendingPeerRes.headers.getSetCookie === 'function'
          ? pendingPeerRes.headers.getSetCookie()
          : [pendingPeerRes.headers.get('set-cookie') || '']
      )
        .map((c) => c.split(';')[0])
        .filter(Boolean)
        .join('; ');

      // 1) While pending -> status: 'pending', approved: false, pending: true
      const statusPendingRes = await fetch(
        `${baseUrl}/api/office/approval-status`,
        {
          headers: {
            'x-airbridge-simulated-peer': '1',
            'x-airbridge-device-id': 'dev_denied_peer_1',
            cookie: pendingPeerCookie,
          },
        },
      );
      assert.equal(statusPendingRes.status, 200);
      const statusPendingData = await statusPendingRes.json();
      assert.equal(statusPendingData.status, 'pending');
      assert.equal(statusPendingData.approved, false);
      assert.equal(statusPendingData.pending, true);

      // 2) Host denies waiting peer -> status: 'denied', approved: false, pending: false
      const denyRes = await fetch(`${baseUrl}/api/office/approve-device`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          deviceId: pendingPeerBody.deviceId,
          approved: false,
        }),
      });
      assert.equal(denyRes.status, 200);

      const statusDeniedRes = await fetch(
        `${baseUrl}/api/office/approval-status`,
        {
          headers: {
            'x-airbridge-simulated-peer': '1',
            'x-airbridge-device-id': pendingPeerBody.deviceId,
            cookie: pendingPeerCookie,
          },
        },
      );
      assert.equal(statusDeniedRes.status, 200);
      const statusDeniedData = await statusDeniedRes.json();
      assert.equal(statusDeniedData.status, 'denied');
      assert.equal(statusDeniedData.approved, false);
      assert.equal(statusDeniedData.pending, false);

      // 3) Unknown / expired device -> status: 'expired', approved: false, pending: false
      const statusExpiredRes = await fetch(
        `${baseUrl}/api/office/approval-status`,
        {
          headers: {
            'x-airbridge-simulated-peer': '1',
            'x-airbridge-device-id': 'dev_never_pending_expired',
          },
        },
      );
      assert.equal(statusExpiredRes.status, 200);
      const statusExpiredData = await statusExpiredRes.json();
      assert.equal(statusExpiredData.status, 'expired');
      assert.equal(statusExpiredData.approved, false);
      assert.equal(statusExpiredData.pending, false);

      // Rate limiting on /api/office/redeem-code triggers HTTP 429 for peer brute-force attempts
      let hitRateLimit = false;
      for (let i = 0; i < 25; i++) {
        const res = await fetch(`${baseUrl}/api/office/redeem-code`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-simulated-peer': '1',
          },
          body: JSON.stringify({ code: '000000' }),
        });
        if (res.status === 429) {
          hitRateLimit = true;
          break;
        }
      }
      assert.equal(
        hitRateLimit,
        true,
        'Expected redeemTicketLimiter to return HTTP 429 after repeated peer attempts',
      );
    } finally {
      stateStore.getState().officeSecurity.enabled = false;
      stateStore.getState().officeSecurity.requireApproval = false;
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('bounds the in-memory denied approval map by MAX_DENIED_APPROVAL_ENTRIES', async () => {
    const mockState = {
      officeSecurity: { enabled: true, pin: '1234', requireApproval: true },
      approvedDevices: [],
      pendingApprovalRequests: [],
    };
    const mockStore = {
      getState: () => mockState,
      save: async () => {},
    };
    const testApp = express();
    testApp.use(express.json());
    testApp.use(
      '/api/office',
      createOfficeRouter({
        stateStore: mockStore,
        broadcast: () => {},
      }),
    );
    const testServer = http.createServer(testApp);
    await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));
    const { port } = testServer.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const total = MAX_DENIED_APPROVAL_ENTRIES + 5;
      for (let i = 0; i < total; i++) {
        const res = await fetch(`${baseUrl}/api/office/approve-device`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({
            deviceId: `dev_bound_${i}`,
            approved: false,
          }),
        });
        assert.equal(res.status, 200);
      }

      // Oldest denied entry was evicted -> reports expired
      const oldestRes = await fetch(`${baseUrl}/api/office/approval-status`, {
        headers: {
          'x-airbridge-simulated-peer': '1',
          'x-airbridge-device-token': issueDeviceToken('dev_bound_0'),
        },
      });
      const oldestData = await oldestRes.json();
      assert.equal(oldestData.status, 'expired');

      // Most recent denied entry is still retained -> reports denied
      const newestRes = await fetch(`${baseUrl}/api/office/approval-status`, {
        headers: {
          'x-airbridge-simulated-peer': '1',
          'x-airbridge-device-token': issueDeviceToken(
            `dev_bound_${total - 1}`,
          ),
        },
      });
      const newestData = await newestRes.json();
      assert.equal(newestData.status, 'denied');
    } finally {
      testServer.closeAllConnections?.();
      await new Promise((resolve) => testServer.close(resolve));
    }
  });
});
