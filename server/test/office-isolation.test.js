const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-office-test-'),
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

const { app, stateStore, BOOT_HOST_SECRET } = require('../index');
const express = require('express');
const {
  createOfficeRouter,
  MAX_DEVICE_ID_LENGTH,
  MAX_DEVICE_NAME_LENGTH,
  MAX_PENDING_APPROVAL_REQUESTS,
  MAX_PENDING_APPROVAL_REQUESTS_PER_IP,
  PENDING_APPROVAL_TTL_MS,
} = require('../routes/office');
const { issueDeviceToken } = require('../middleware/auth');

const net = require('net');
let loopbackAliasSupported = null;
function supportsLoopbackAliases() {
  if (loopbackAliasSupported !== null)
    return Promise.resolve(loopbackAliasSupported);
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => {
      loopbackAliasSupported = false;
      resolve(false);
    });
    probe.listen(0, '127.0.0.2', () => {
      loopbackAliasSupported = true;
      probe.close(() => resolve(true));
    });
  });
}

function createLoopbackAwareServer(handler) {
  return http.createServer((req, res) => {
    const aliasIp = req.headers['x-test-local-ip'];
    if (typeof aliasIp === 'string' && aliasIp) {
      delete req.headers['x-test-local-ip'];
      Object.defineProperty(req.socket, 'remoteAddress', {
        value: aliasIp,
        configurable: true,
      });
    }
    handler(req, res);
  });
}

function requestJsonFromIp(
  port,
  { method = 'GET', path: reqPath, localAddress, headers = {}, body },
) {
  return supportsLoopbackAliases().then(
    (canBindAlias) =>
      new Promise((resolve, reject) => {
        const payload = body !== undefined ? JSON.stringify(body) : null;
        const reqHeaders = { ...headers };
        if (payload !== null) {
          reqHeaders['Content-Type'] = 'application/json';
          reqHeaders['Content-Length'] = Buffer.byteLength(payload);
        }
        const useNativeLocal =
          !localAddress || localAddress === '127.0.0.1' || canBindAlias;
        if (!useNativeLocal) {
          reqHeaders['x-test-local-ip'] = localAddress;
        }
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port,
            path: reqPath,
            method,
            localAddress: useNativeLocal ? localAddress : undefined,
            agent: useNativeLocal ? undefined : false,
            headers: reqHeaders,
          },
          (res) => {
            let raw = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => {
              raw += chunk;
            });
            res.on('end', () => {
              let json = null;
              try {
                json = raw ? JSON.parse(raw) : null;
              } catch {}
              resolve({
                status: res.statusCode,
                headers: res.headers,
                body: json,
                raw,
              });
            });
          },
        );
        req.on('error', reject);
        if (payload !== null) req.write(payload);
        req.end();
      }),
  );
}

describe('Office Isolation & Targeted Group Sharing Security Tests', () => {
  let testServer;
  let baseUrl = '';

  it('verifies strict host approval gate, targeted peer isolation, and expiration', async () => {
    testServer = http.createServer(app);
    await new Promise((resolve) => {
      testServer.listen(0, '127.0.0.1', resolve);
    });

    const port = testServer.address().port;
    baseUrl = `http://127.0.0.1:${port}`;

    try {
      const state = stateStore.getState();
      state.officeSecurity.enabled = true;
      state.officeSecurity.pin = '4545';
      state.officeSecurity.requireApproval = true;
      state.approvedDevices = ['dev_colleague_1', 'dev_colleague_2'];
      state.targetedFiles = {};

      // 1. Unapproved colleague device with valid PIN gets pendingApproval response
      const strangerDeviceToken = issueDeviceToken('dev_stranger_on_wifi');
      const unapprovedRes = await fetch(`${baseUrl}/api/office/verify-pin`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': 'true',
          'x-airbridge-device-token': strangerDeviceToken,
        },
        body: JSON.stringify({
          pin: '4545',
          deviceId: 'dev_stranger_on_wifi',
          deviceName: 'Unknown Office Laptop',
        }),
      });
      assert.equal(unapprovedRes.status, 200);
      const unapprovedData = await unapprovedRes.json();
      assert.equal(unapprovedData.pendingApproval, true);
      const sessionCookie = unapprovedRes.headers
        .get('set-cookie')
        .split(';')[0];

      // Verify pending request was registered on host
      assert.ok(
        state.pendingApprovalRequests.some(
          (r) => r.id === 'dev_stranger_on_wifi',
        ),
      );

      // Check /api/office/approval-status before approval
      const statusPendingRes = await fetch(
        `${baseUrl}/api/office/approval-status`,
        {
          headers: {
            'x-airbridge-device-id': 'dev_stranger_on_wifi',
            'x-airbridge-simulated-peer': 'true',
            cookie: sessionCookie,
          },
        },
      );
      const statusPending = await statusPendingRes.json();
      assert.equal(statusPending.approved, false);
      assert.equal(statusPending.pending, true);

      // Verify peer cannot approve devices
      const rogueApproveRes = await fetch(
        `${baseUrl}/api/office/approve-device`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-simulated-peer': 'true',
          },
          body: JSON.stringify({
            deviceId: 'dev_stranger_on_wifi',
            approved: true,
          }),
        },
      );
      assert.equal(rogueApproveRes.status, 403);

      // 2. Host approves the device
      const approveRes = await fetch(`${baseUrl}/api/office/approve-device`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          deviceId: 'dev_stranger_on_wifi',
          approved: true,
        }),
      });
      assert.equal(approveRes.status, 200);
      assert.ok(state.approvedDevices.includes('dev_stranger_on_wifi'));

      // Check /api/office/approval-status after approval
      const statusApprovedRes = await fetch(
        `${baseUrl}/api/office/approval-status`,
        {
          headers: {
            'x-airbridge-device-id': 'dev_stranger_on_wifi',
            'x-airbridge-simulated-peer': 'true',
            cookie: sessionCookie,
          },
        },
      );
      const statusApproved = await statusApprovedRes.json();
      assert.equal(statusApproved.approved, true);
      assert.equal(statusApproved.pending, false);

      const spoofedStatus = await fetch(
        `${baseUrl}/api/office/approval-status`,
        {
          headers: {
            'x-airbridge-device-id': 'dev_stranger_on_wifi',
            'x-airbridge-simulated-peer': 'true',
          },
        },
      );
      assert.equal((await spoofedStatus.json()).approved, false);
      const spoofedFiles = await fetch(`${baseUrl}/api/files`, {
        headers: {
          'x-airbridge-device-id': 'dev_stranger_on_wifi',
          'x-airbridge-pin': '4545',
          'x-airbridge-simulated-peer': 'true',
        },
      });
      assert.equal(spoofedFiles.status, 401);

      // 3. Re-verifying PIN keeps the existing approved session authorized
      const approvedRes = await fetch(`${baseUrl}/api/office/verify-pin`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': 'true',
          cookie: sessionCookie,
        },
        body: JSON.stringify({
          pin: '4545',
          deviceId: 'dev_stranger_on_wifi',
        }),
      });
      const approvedData = await approvedRes.json();
      assert.equal(approvedData.approved, true);

      // 4. Targeted file security: upload file targeted only to dev_colleague_1
      stateStore.setTargetedFile('secret-report.pdf', {
        recipientIds: ['dev_colleague_1'],
        maxDownloads: 2,
        downloadCount: 0,
        expiresAt: Date.now() + 60000,
      });

      // Query files from unapproved recipient (dev_stranger_on_wifi)
      const listStrangerRes = await fetch(`${baseUrl}/api/files`, {
        headers: {
          'x-airbridge-device-id': 'dev_stranger_on_wifi',
          'x-airbridge-pin': '4545',
          'x-airbridge-simulated-peer': 'true',
          cookie: sessionCookie,
        },
      });
      assert.equal(listStrangerRes.status, 200);
      const strangerFiles = await listStrangerRes.json();
      // Targeted file should NOT appear in unauthorized peer's list
      assert.equal(
        strangerFiles.files.some((f) => f.name === 'secret-report.pdf'),
        false,
      );

      // Query files from host: host can always see all files
      const listHostRes = await fetch(`${baseUrl}/api/files`);
      assert.equal(listHostRes.status, 200);

      // Clean up state
      state.officeSecurity.enabled = false;
      state.officeSecurity.requireApproval = false;
      state.approvedDevices = [];
      state.pendingApprovalRequests = [];
      stateStore.removeTargetedFile('secret-report.pdf');
    } finally {
      await new Promise((resolve) => testServer.close(resolve));
    }
  });

  it('enforces deviceId and deviceName length bounds on /api/office/verify-pin', async () => {
    const server = createLoopbackAwareServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    const state = stateStore.getState();
    const prevSec = { ...state.officeSecurity };
    const prevApproved = [...(state.approvedDevices || [])];
    const prevPending = [...(state.pendingApprovalRequests || [])];

    try {
      state.officeSecurity.enabled = true;
      state.officeSecurity.pin = '1234';
      state.officeSecurity.requireApproval = true;
      state.approvedDevices = [];
      state.pendingApprovalRequests = [];

      // Oversized deviceId must be rejected with HTTP 400
      const oversizedIdRes = await requestJsonFromIp(port, {
        method: 'POST',
        path: '/api/office/verify-pin',
        localAddress: '127.0.0.3',
        body: {
          pin: '1234',
          deviceId: 'd'.repeat(MAX_DEVICE_ID_LENGTH + 1),
          deviceName: 'Normal Peer',
        },
      });
      assert.equal(oversizedIdRes.status, 400);
      assert.equal(state.pendingApprovalRequests.length, 0);

      // Oversized deviceName must be truncated to MAX_DEVICE_NAME_LENGTH
      const longName = 'N'.repeat(MAX_DEVICE_NAME_LENGTH + 50);
      const validId = 'dev_bound_name_check';
      const longNameRes = await requestJsonFromIp(port, {
        method: 'POST',
        path: '/api/office/verify-pin',
        localAddress: '127.0.0.3',
        headers: { 'x-airbridge-device-token': issueDeviceToken(validId) },
        body: {
          pin: '1234',
          deviceId: validId,
          deviceName: `   ${longName}   `,
        },
      });
      assert.equal(longNameRes.status, 200);
      assert.equal(longNameRes.body.pendingApproval, true);
      const entry = state.pendingApprovalRequests.find((r) => r.id === validId);
      assert.ok(entry);
      assert.equal(entry.name.length, MAX_DEVICE_NAME_LENGTH);
      assert.equal(entry.name, 'N'.repeat(MAX_DEVICE_NAME_LENGTH));
    } finally {
      state.officeSecurity = prevSec;
      state.approvedDevices = prevApproved;
      state.pendingApprovalRequests = prevPending;
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('enforces per-IP cap, in-place refresh, TTL pruning, and global queue cap', async () => {
    const server = createLoopbackAwareServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    const state = stateStore.getState();
    const prevSec = { ...state.officeSecurity };
    const prevApproved = [...(state.approvedDevices || [])];
    const prevPending = [...(state.pendingApprovalRequests || [])];

    try {
      state.officeSecurity.enabled = true;
      state.officeSecurity.pin = '1234';
      state.officeSecurity.requireApproval = true;
      state.approvedDevices = [];
      state.pendingApprovalRequests = [];

      // Fill per-IP cap from 127.0.0.4
      for (let i = 0; i < MAX_PENDING_APPROVAL_REQUESTS_PER_IP; i++) {
        const res = await requestJsonFromIp(port, {
          method: 'POST',
          path: '/api/office/verify-pin',
          localAddress: '127.0.0.4',
          headers: {
            'x-airbridge-device-token': issueDeviceToken(`dev_ip4_${i}`),
          },
          body: {
            pin: '1234',
            deviceId: `dev_ip4_${i}`,
            deviceName: `Peer ${i}`,
          },
        });
        assert.equal(res.status, 200);
        assert.equal(res.body.pendingApproval, true);
      }
      assert.equal(
        state.pendingApprovalRequests.length,
        MAX_PENDING_APPROVAL_REQUESTS_PER_IP,
      );

      // Next distinct deviceId from same IP must return HTTP 429
      const overPerIpRes = await requestJsonFromIp(port, {
        method: 'POST',
        path: '/api/office/verify-pin',
        localAddress: '127.0.0.4',
        headers: {
          'x-airbridge-device-token': issueDeviceToken('dev_ip4_overflow'),
        },
        body: {
          pin: '1234',
          deviceId: 'dev_ip4_overflow',
          deviceName: 'Overflow Peer',
        },
      });
      assert.equal(overPerIpRes.status, 429);
      assert.equal(
        state.pendingApprovalRequests.length,
        MAX_PENDING_APPROVAL_REQUESTS_PER_IP,
      );

      // Re-submitting an existing deviceId updates in place without counting against the cap
      const refreshRes = await requestJsonFromIp(port, {
        method: 'POST',
        path: '/api/office/verify-pin',
        localAddress: '127.0.0.4',
        headers: { 'x-airbridge-device-token': issueDeviceToken('dev_ip4_0') },
        body: {
          pin: '1234',
          deviceId: 'dev_ip4_0',
          deviceName: 'Peer 0 Renamed',
        },
      });
      assert.equal(refreshRes.status, 200);
      assert.equal(
        state.pendingApprovalRequests.length,
        MAX_PENDING_APPROVAL_REQUESTS_PER_IP,
      );
      assert.equal(
        state.pendingApprovalRequests.find((r) => r.id === 'dev_ip4_0')?.name,
        'Peer 0 Renamed',
      );

      // TTL pruning: mark one entry as expired and verify a new deviceId from 127.0.0.4 is now accepted
      const staleEntry = state.pendingApprovalRequests.find(
        (r) => r.id === 'dev_ip4_1',
      );
      staleEntry.requestedAt = Date.now() - PENDING_APPROVAL_TTL_MS - 1000;

      const afterPruneRes = await requestJsonFromIp(port, {
        method: 'POST',
        path: '/api/office/verify-pin',
        localAddress: '127.0.0.4',
        headers: {
          'x-airbridge-device-token': issueDeviceToken('dev_ip4_after_ttl'),
        },
        body: {
          pin: '1234',
          deviceId: 'dev_ip4_after_ttl',
          deviceName: 'Fresh Peer',
        },
      });
      assert.equal(afterPruneRes.status, 200);
      assert.equal(
        state.pendingApprovalRequests.some((r) => r.id === 'dev_ip4_1'),
        false,
      );
      assert.equal(
        state.pendingApprovalRequests.some((r) => r.id === 'dev_ip4_after_ttl'),
        true,
      );

      // Global queue cap: fill queue to MAX_PENDING_APPROVAL_REQUESTS across other IPs
      const now = Date.now();
      state.pendingApprovalRequests = Array.from(
        { length: MAX_PENDING_APPROVAL_REQUESTS },
        (_, idx) => ({
          id: `dev_global_${idx}`,
          name: `Global Peer ${idx}`,
          ip: `10.0.1.${idx + 1}`,
          requestedAt: now,
          sessionId: `sess_global_${idx}`,
        }),
      );

      const overGlobalRes = await requestJsonFromIp(port, {
        method: 'POST',
        path: '/api/office/verify-pin',
        localAddress: '127.0.0.5',
        headers: {
          'x-airbridge-device-token': issueDeviceToken('dev_global_overflow'),
        },
        body: {
          pin: '1234',
          deviceId: 'dev_global_overflow',
          deviceName: 'Global Overflow',
        },
      });
      assert.equal(overGlobalRes.status, 429);
      assert.equal(
        state.pendingApprovalRequests.length,
        MAX_PENDING_APPROVAL_REQUESTS,
      );
    } finally {
      state.officeSecurity = prevSec;
      state.approvedDevices = prevApproved;
      state.pendingApprovalRequests = prevPending;
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('bounds pendingApprovalRequests in host /api/info under a 200-request flood from 127.0.0.2', async () => {
    const server = createLoopbackAwareServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    const state = stateStore.getState();
    const prevSec = { ...state.officeSecurity };
    const prevApproved = [...(state.approvedDevices || [])];
    const prevPending = [...(state.pendingApprovalRequests || [])];

    try {
      state.officeSecurity.enabled = true;
      state.officeSecurity.pin = '1234';
      state.officeSecurity.requireApproval = true;
      state.approvedDevices = [];
      state.pendingApprovalRequests = [];

      let okCount = 0;
      let tooManyCount = 0;
      for (let i = 0; i < 200; i++) {
        const res = await requestJsonFromIp(port, {
          method: 'POST',
          path: '/api/office/verify-pin',
          localAddress: '127.0.0.2',
          body: {
            pin: '1234',
            deviceId: `dev_pending_${i}`,
            deviceName: `Pending Peer ${i}`,
          },
        });
        if (res.status === 200) okCount += 1;
        if (res.status === 429) tooManyCount += 1;
      }

      assert.equal(okCount, MAX_PENDING_APPROVAL_REQUESTS_PER_IP);
      assert.equal(tooManyCount, 200 - MAX_PENDING_APPROVAL_REQUESTS_PER_IP);

      const infoAfter = await requestJsonFromIp(port, {
        method: 'GET',
        path: '/api/info',
      });
      assert.equal(infoAfter.status, 200);
      assert.ok(Array.isArray(infoAfter.body.pendingApprovalRequests));
      assert.ok(
        infoAfter.body.pendingApprovalRequests.length <=
          MAX_PENDING_APPROVAL_REQUESTS_PER_IP,
      );
      assert.ok(infoAfter.body.pendingApprovalRequests.length < 200);
    } finally {
      state.officeSecurity = prevSec;
      state.approvedDevices = prevApproved;
      state.pendingApprovalRequests = prevPending;
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('skips stateStore.save() on pending approval creation and suppresses redundant broadcasts within cooldown', async () => {
    let saveCalls = 0;
    const broadcasts = [];
    const mockState = {
      officeSecurity: { enabled: true, pin: '7777', requireApproval: true },
      approvedDevices: [],
      pendingApprovalRequests: [],
    };
    const mockStateStore = {
      getState: () => mockState,
      save: async () => {
        saveCalls += 1;
      },
    };

    const isolatedApp = express();
    isolatedApp.use(express.json());
    isolatedApp.use(
      '/api/office',
      createOfficeRouter({
        stateStore: mockStateStore,
        broadcast: (msg) => broadcasts.push(msg),
      }),
    );

    const server = createLoopbackAwareServer(isolatedApp);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    try {
      const firstRes = await requestJsonFromIp(port, {
        method: 'POST',
        path: '/api/office/verify-pin',
        localAddress: '127.0.0.6',
        headers: {
          'x-airbridge-device-token': issueDeviceToken('dev_cooldown_1'),
        },
        body: {
          pin: '7777',
          deviceId: 'dev_cooldown_1',
          deviceName: 'Cooldown Peer',
        },
      });
      assert.equal(firstRes.status, 200);
      assert.equal(saveCalls, 0);
      assert.equal(
        broadcasts.filter((m) => m.type === 'device_approval_requested').length,
        1,
      );

      // Immediate refresh of same deviceId must not trigger another save or broadcast
      const secondRes = await requestJsonFromIp(port, {
        method: 'POST',
        path: '/api/office/verify-pin',
        localAddress: '127.0.0.6',
        headers: {
          'x-airbridge-device-token': issueDeviceToken('dev_cooldown_1'),
        },
        body: {
          pin: '7777',
          deviceId: 'dev_cooldown_1',
          deviceName: 'Cooldown Peer Refreshed',
        },
      });
      assert.equal(secondRes.status, 200);
      assert.equal(saveCalls, 0);
      assert.equal(
        broadcasts.filter((m) => m.type === 'device_approval_requested').length,
        1,
      );
      assert.equal(mockState.pendingApprovalRequests.length, 1);
      assert.equal(
        mockState.pendingApprovalRequests[0].name,
        'Cooldown Peer Refreshed',
      );
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
