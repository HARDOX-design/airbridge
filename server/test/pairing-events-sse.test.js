const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const {
  createOfficeRouter,
  PENDING_APPROVAL_TTL_MS,
} = require('../routes/office');
const {
  BOOT_HOST_SECRET,
  issueDeviceToken,
  rotateSessions,
} = require('../middleware/auth');

function createMockStateStore(initialState = {}) {
  const state = {
    officeSecurity: {
      enabled: true,
      pin: '4321',
      requireApproval: true,
    },
    approvedDevices: [],
    pendingApprovalRequests: [],
    ...initialState,
  };
  return {
    getState: () => state,
    save: async () => {},
  };
}

function openSseStream(baseUrl, pathWithQuery, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(`${baseUrl}${pathWithQuery}`, { headers }, (res) => {
      const events = [];
      const comments = [];
      let buffer = '';
      const waiters = [];

      function notifyWaiters() {
        for (let i = waiters.length - 1; i >= 0; i--) {
          const waiter = waiters[i];
          if (waiter.predicate()) {
            clearTimeout(waiter.timer);
            waiters.splice(i, 1);
            waiter.resolve();
          }
        }
      }

      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buffer += chunk;
        const frames = buffer.split('\n\n');
        buffer = frames.pop() || '';
        for (const frame of frames) {
          const lines = frame.split('\n');
          let eventName = 'message';
          const dataLines = [];
          for (const line of lines) {
            if (line.startsWith(':')) {
              comments.push(line.slice(1).trim());
            } else if (line.startsWith('event:')) {
              eventName = line.slice('event:'.length).trim();
            } else if (line.startsWith('data:')) {
              dataLines.push(line.slice('data:'.length).trim());
            }
          }
          if (dataLines.length > 0) {
            let parsed = null;
            try {
              parsed = JSON.parse(dataLines.join('\n'));
            } catch {
              parsed = dataLines.join('\n');
            }
            events.push({ event: eventName, data: parsed });
          }
        }
        notifyWaiters();
      });

      const close = () => {
        req.destroy();
      };

      const waitFor = (predicate, timeoutMs = 2000) => {
        if (predicate()) return Promise.resolve();
        return new Promise((resWait, rejWait) => {
          const timer = setTimeout(() => {
            const idx = waiters.findIndex((w) => w.resolve === resWait);
            if (idx !== -1) waiters.splice(idx, 1);
            rejWait(
              new Error(
                `Timed out waiting for SSE condition after ${timeoutMs}ms`,
              ),
            );
          }, timeoutMs);
          waiters.push({ predicate, resolve: resWait, timer });
        });
      };

      resolve({
        statusCode: res.statusCode,
        headers: res.headers,
        events,
        comments,
        waitFor,
        close,
      });
    });

    req.on('error', reject);
  });
}

describe('Pairing events SSE stream and explicit approval status', () => {
  it('enforces auth, streams scoped approval_resolved and credential_consumed events, and returns explicit approval-status states', async () => {
    rotateSessions();
    const stateStore = createMockStateStore();
    const app = express();
    app.use(express.json());
    app.use(
      '/api/office',
      createOfficeRouter({
        stateStore,
        broadcast: () => {},
        sseHeartbeatIntervalMs: 60_000,
      }),
    );

    const srv = http.createServer(app);
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const { port } = srv.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    let hostStream = null;
    let peerAStream = null;
    let peerBStream = null;

    try {
      // Unverified client without host token or device identity is rejected with 401
      const unauthRes = await fetch(`${baseUrl}/api/office/pairing-events`, {
        headers: { 'x-airbridge-simulated-peer': '1' },
      });
      assert.equal(unauthRes.status, 401);

      // Host opens SSE stream with verified hostToken query parameter
      hostStream = await openSseStream(
        baseUrl,
        `/api/office/pairing-events?hostToken=${encodeURIComponent(BOOT_HOST_SECRET)}`,
      );
      assert.equal(hostStream.statusCode, 200);
      assert.match(
        String(hostStream.headers['content-type'] || ''),
        /^text\/event-stream/i,
      );
      await hostStream.waitFor(() => hostStream.comments.includes('connected'));

      // Host mints a 6-digit pairing code and a QR join ticket
      const codeMintRes = await fetch(`${baseUrl}/api/office/pairing-code`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ force: true }),
      });
      assert.equal(codeMintRes.status, 200);
      const { code } = await codeMintRes.json();

      const ticketMintRes = await fetch(`${baseUrl}/api/office/join-ticket`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
      });
      assert.equal(ticketMintRes.status, 200);
      const { ticket } = await ticketMintRes.json();

      // Peer A redeems the 6-digit code -> pendingApproval + host gets credential_consumed('code')
      const peerAToken = issueDeviceToken('dev_sse_peer_a');
      const redeemCodeRes = await fetch(`${baseUrl}/api/office/redeem-code`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': '1',
          'x-airbridge-device-token': peerAToken,
        },
        body: JSON.stringify({
          code,
          deviceName: 'iPhone',
        }),
      });
      assert.equal(redeemCodeRes.status, 200);
      const redeemCodeData = await redeemCodeRes.json();
      assert.equal(redeemCodeData.pendingApproval, true);
      const peerACookie = (redeemCodeRes.headers.get('set-cookie') || '').split(
        ';',
      )[0];

      await hostStream.waitFor(() =>
        hostStream.events.some(
          (e) =>
            e.event === 'credential_consumed' &&
            e.data?.credentialType === 'code',
        ),
      );

      // Peer A and Peer B open SSE streams
      peerAStream = await openSseStream(baseUrl, '/api/office/pairing-events', {
        'x-airbridge-simulated-peer': '1',
        'x-airbridge-device-token': peerAToken,
        cookie: peerACookie,
      });
      assert.equal(peerAStream.statusCode, 200);
      await peerAStream.waitFor(() =>
        peerAStream.comments.includes('connected'),
      );

      const peerBToken = issueDeviceToken('dev_sse_peer_b');
      const redeemTicketRes = await fetch(
        `${baseUrl}/api/office/redeem-ticket`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-simulated-peer': '1',
            'x-airbridge-device-token': peerBToken,
          },
          body: JSON.stringify({
            ticket,
            deviceName: 'Android Device',
          }),
        },
      );
      assert.equal(redeemTicketRes.status, 200);
      const peerBCookie = (
        redeemTicketRes.headers.get('set-cookie') || ''
      ).split(';')[0];

      // Host receives credential_consumed('ticket'), peer A must NOT receive credential_consumed
      await hostStream.waitFor(() =>
        hostStream.events.some(
          (e) =>
            e.event === 'credential_consumed' &&
            e.data?.credentialType === 'ticket',
        ),
      );
      assert.equal(
        peerAStream.events.some((e) => e.event === 'credential_consumed'),
        false,
        'Peer SSE streams must never receive credential_consumed events',
      );

      peerBStream = await openSseStream(baseUrl, '/api/office/pairing-events', {
        'x-airbridge-simulated-peer': '1',
        'x-airbridge-device-token': peerBToken,
        cookie: peerBCookie,
      });
      assert.equal(peerBStream.statusCode, 200);
      await peerBStream.waitFor(() =>
        peerBStream.comments.includes('connected'),
      );

      // Explicit approval-status: pending before decision
      const pendingStatusRes = await fetch(
        `${baseUrl}/api/office/approval-status`,
        {
          headers: {
            'x-airbridge-simulated-peer': '1',
            'x-airbridge-device-token': peerAToken,
            cookie: peerACookie,
          },
        },
      );
      const pendingStatus = await pendingStatusRes.json();
      assert.equal(pendingStatus.status, 'pending');
      assert.equal(pendingStatus.pending, true);
      assert.equal(pendingStatus.approved, false);
      assert.equal(pendingStatus.denied, false);

      // Host denies Peer A -> Peer A gets approval_resolved(denied), Peer B gets nothing
      const denyRes = await fetch(`${baseUrl}/api/office/approve-device`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ deviceId: 'dev_sse_peer_a', approved: false }),
      });
      assert.equal(denyRes.status, 200);

      await peerAStream.waitFor(() =>
        peerAStream.events.some(
          (e) =>
            e.event === 'approval_resolved' &&
            e.data?.status === 'denied' &&
            e.data?.approved === false,
        ),
      );
      assert.equal(
        peerBStream.events.some((e) => e.event === 'approval_resolved'),
        false,
        'Unrelated peer must not receive another device approval_resolved event',
      );

      // Explicit approval-status fallback returns denied for Peer A
      const deniedStatusRes = await fetch(
        `${baseUrl}/api/office/approval-status`,
        {
          headers: {
            'x-airbridge-simulated-peer': '1',
            'x-airbridge-device-token': peerAToken,
            cookie: peerACookie,
          },
        },
      );
      const deniedStatus = await deniedStatusRes.json();
      assert.equal(deniedStatus.status, 'denied');
      assert.equal(deniedStatus.denied, true);
      assert.equal(deniedStatus.pending, false);
      assert.equal(deniedStatus.approved, false);

      // Host approves Peer B -> Peer B gets approval_resolved(approved)
      const approveRes = await fetch(`${baseUrl}/api/office/approve-device`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({ deviceId: 'dev_sse_peer_b', approved: true }),
      });
      assert.equal(approveRes.status, 200);

      await peerBStream.waitFor(() =>
        peerBStream.events.some(
          (e) =>
            e.event === 'approval_resolved' &&
            e.data?.status === 'approved' &&
            e.data?.approved === true,
        ),
      );

      // Explicit approval-status returns approved for Peer B
      const approvedStatusRes = await fetch(
        `${baseUrl}/api/office/approval-status`,
        {
          headers: {
            'x-airbridge-simulated-peer': '1',
            'x-airbridge-device-token': peerBToken,
            cookie: peerBCookie,
          },
        },
      );
      const approvedStatus = await approvedStatusRes.json();
      assert.equal(approvedStatus.status, 'approved');
      assert.equal(approvedStatus.approved, true);
      assert.equal(approvedStatus.pending, false);

      // Explicit approval-status returns expired when pending request ages out
      const peerCToken = issueDeviceToken('dev_sse_peer_expired');
      stateStore.getState().pendingApprovalRequests.push({
        id: 'dev_sse_peer_expired',
        name: 'Old Device',
        ip: '127.0.0.1',
        requestedAt: Date.now() - PENDING_APPROVAL_TTL_MS - 1000,
        sessionId: 'sess_old',
      });
      const expiredStatusRes = await fetch(
        `${baseUrl}/api/office/approval-status`,
        {
          headers: {
            'x-airbridge-simulated-peer': '1',
            'x-airbridge-device-token': peerCToken,
          },
        },
      );
      const expiredStatus = await expiredStatusRes.json();
      assert.equal(expiredStatus.status, 'expired');
      assert.equal(expiredStatus.expired, true);
      assert.equal(expiredStatus.pending, false);
      assert.equal(expiredStatus.approved, false);
    } finally {
      hostStream?.close();
      peerAStream?.close();
      peerBStream?.close();
      srv.closeAllConnections?.();
      await new Promise((resolve) => srv.close(resolve));
    }
  });

  it('sends periodic heartbeats, enforces per-IP and total SSE connection limits, and cleans up on close', async () => {
    rotateSessions();
    const stateStore = createMockStateStore();
    const app = express();
    app.use(express.json());
    app.use(
      '/api/office',
      createOfficeRouter({
        stateStore,
        broadcast: () => {},
        maxSseClientsTotal: 2,
        maxSseClientsPerIp: 2,
        sseHeartbeatIntervalMs: 60,
      }),
    );

    const srv = http.createServer(app);
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const { port } = srv.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    let s1 = null;
    let s2 = null;
    let s3 = null;

    try {
      const token1 = issueDeviceToken('dev_sse_limit_1');
      const token2 = issueDeviceToken('dev_sse_limit_2');

      s1 = await openSseStream(baseUrl, '/api/office/pairing-events', {
        'x-airbridge-simulated-peer': '1',
        'x-airbridge-device-token': token1,
      });
      assert.equal(s1.statusCode, 200);
      await s1.waitFor(() => s1.comments.includes('heartbeat'), 1000);

      s2 = await openSseStream(baseUrl, '/api/office/pairing-events', {
        'x-airbridge-simulated-peer': '1',
        'x-airbridge-device-token': token2,
      });
      assert.equal(s2.statusCode, 200);

      // 3rd connection exceeds limit -> 429
      const limitedRes = await fetch(`${baseUrl}/api/office/pairing-events`, {
        headers: {
          'x-airbridge-simulated-peer': '1',
          'x-airbridge-device-token': token1,
        },
      });
      assert.equal(limitedRes.status, 429);

      // Closing one stream frees a slot
      s1.close();
      await new Promise((resolve) => setTimeout(resolve, 60));

      s3 = await openSseStream(baseUrl, '/api/office/pairing-events', {
        'x-airbridge-simulated-peer': '1',
        'x-airbridge-device-token': token1,
      });
      assert.equal(s3.statusCode, 200);
    } finally {
      s1?.close();
      s2?.close();
      s3?.close();
      srv.closeAllConnections?.();
      await new Promise((resolve) => srv.close(resolve));
    }
  });
});
