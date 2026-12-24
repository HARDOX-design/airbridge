const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('http');

const { createInfoRouter } = require('../routes/info');
const { BOOT_HOST_SECRET } = require('../middleware/auth');

function createTestServer(router) {
  const app = express();
  app.use(express.json());
  app.use('/api', router);
  const srv = http.createServer(app);
  return srv;
}

function makeBaseRouterOptions(overrides = {}) {
  return {
    getNetworkIps: () => ({ primaryIp: '127.0.0.1', allIps: [] }),
    PORT: 5050,
    getHttpPort: () => 5050,
    getHttpsPort: () => null,
    getSanitizedHostname: () => 'test-host',
    isWindows: false,
    isMac: false,
    isLinux: true,
    getSanitizedDownloadsDir: () => '/tmp/downloads',
    getUniqueDevices: () => [],
    getWsClientCount: () => 0,
    maxWsClients: 100,
    stateStore: {
      getState: () => ({
        officeSecurity: { enabled: false },
        roomSettings: { roomName: 'Test Room', maxParticipants: 0 },
      }),
    },
    getHostBattery: async () => null,
    ...overrides,
  };
}

describe('Update status and manual check API', () => {
  it('returns status on GET /api/update/status and enforces host-only 403 on POST /api/update/check', async () => {
    let checkCalls = 0;
    const currentStatus = {
      currentVersion: '1.1.0',
      latestVersion: '1.2.0',
      downloadedVersion: null,
      status: 'available',
      enabled: false,
      isStandalone: false,
      releaseUrl: 'https://github.com/ursishant/airbridge/releases/tag/v1.2.0',
      checkedAt: '2026-12-23T10:00:00.000Z',
    };

    const router = createInfoRouter(
      makeBaseRouterOptions({
        getUpdateStatus: () => ({ ...currentStatus }),
        checkForUpdates: async () => {
          checkCalls += 1;
          return { ...currentStatus };
        },
      }),
    );

    const srv = createTestServer(router);
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = srv.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // GET /api/update/status works for any peer
      const statusRes = await fetch(`${baseUrl}/api/update/status`, {
        headers: { 'x-airbridge-simulated-peer': 'true' },
      });
      assert.equal(statusRes.status, 200);
      const statusData = await statusRes.json();
      assert.equal(statusData.currentVersion, '1.1.0');
      assert.equal(statusData.status, 'available');
      assert.equal(statusData.isStandalone, false);
      assert.equal(
        statusData.releaseUrl,
        'https://github.com/ursishant/airbridge/releases/tag/v1.2.0',
      );

      // POST /api/update/check rejected with 403 for non-host peer
      const peerRes = await fetch(`${baseUrl}/api/update/check`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-simulated-peer': 'true',
        },
        body: '{}',
      });
      assert.equal(peerRes.status, 403);
      assert.equal(checkCalls, 0);

      // POST /api/update/check rejected with 403 when missing host token
      const unauthHostRes = await fetch(`${baseUrl}/api/update/check`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(unauthHostRes.status, 403);
      assert.equal(checkCalls, 0);

      // POST /api/update/check succeeds for verified host
      const hostRes = await fetch(`${baseUrl}/api/update/check`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
        },
        body: '{}',
      });
      assert.equal(hostRes.status, 200);
      const hostData = await hostRes.json();
      assert.equal(hostData.latestVersion, '1.2.0');
      assert.equal(checkCalls, 1);
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }
  });

  it('deduplicates in-flight checks and enforces 60-second cooldown', async () => {
    let checkCalls = 0;
    let fakeNow = 1_000_000;
    let releaseCheck;
    let state = {
      currentVersion: '1.1.0',
      latestVersion: null,
      downloadedVersion: null,
      status: 'idle',
      enabled: false,
      isStandalone: false,
      releaseUrl: 'https://github.com/ursishant/airbridge/releases',
      checkedAt: null,
    };

    const router = createInfoRouter(
      makeBaseRouterOptions({
        updateCheckCooldownMs: 60000,
        now: () => fakeNow,
        getUpdateStatus: () => ({ ...state }),
        checkForUpdates: async () => {
          checkCalls += 1;
          await new Promise((resolve) => {
            releaseCheck = resolve;
          });
          state = {
            ...state,
            latestVersion: '1.1.0',
            status: 'up_to_date',
            checkedAt: new Date(fakeNow).toISOString(),
          };
          return { ...state };
        },
      }),
    );

    const srv = createTestServer(router);
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = srv.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const hostHeaders = {
      'Content-Type': 'application/json',
      'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
    };

    try {
      // Launch two concurrent checks -> must deduplicate to a single upstream call
      const p1 = fetch(`${baseUrl}/api/update/check`, {
        method: 'POST',
        headers: hostHeaders,
        body: '{}',
      });
      const p2 = fetch(`${baseUrl}/api/update/check`, {
        method: 'POST',
        headers: hostHeaders,
        body: '{}',
      });

      while (!releaseCheck) {
        await new Promise((r) => setTimeout(r, 10));
      }
      releaseCheck();

      const [r1, r2] = await Promise.all([p1, p2]);
      assert.equal(r1.status, 200);
      assert.equal(r2.status, 200);
      assert.equal(checkCalls, 1);

      // Immediate retry within 60s cooldown returns cached status without calling checkForUpdates
      fakeNow += 30_000;
      const r3 = await fetch(`${baseUrl}/api/update/check`, {
        method: 'POST',
        headers: hostHeaders,
        body: '{}',
      });
      assert.equal(r3.status, 200);
      const d3 = await r3.json();
      assert.equal(d3.status, 'up_to_date');
      assert.equal(checkCalls, 1);

      // After 60s cooldown expires, triggers a new check
      fakeNow += 31_000;
      releaseCheck = null;
      const p4 = fetch(`${baseUrl}/api/update/check`, {
        method: 'POST',
        headers: hostHeaders,
        body: '{}',
      });
      while (!releaseCheck) {
        await new Promise((r) => setTimeout(r, 10));
      }
      releaseCheck();
      const r4 = await p4;
      assert.equal(r4.status, 200);
      assert.equal(checkCalls, 2);
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }
  });

  it('includes cooldownRemainingMs on cached cooldown responses after a successful check', async () => {
    let checkCalls = 0;
    let fakeNow = 2_000_000;
    let state = {
      currentVersion: '1.1.0',
      latestVersion: '1.1.0',
      downloadedVersion: null,
      status: 'up_to_date',
      enabled: false,
      isStandalone: false,
      releaseUrl: 'https://github.com/ursishant/airbridge/releases',
      checkedAt: new Date(fakeNow).toISOString(),
    };

    const router = createInfoRouter(
      makeBaseRouterOptions({
        updateCheckCooldownMs: 60000,
        now: () => fakeNow,
        getUpdateStatus: () => ({ ...state }),
        checkForUpdates: async () => {
          checkCalls += 1;
          state = {
            ...state,
            status: 'up_to_date',
            checkedAt: new Date(fakeNow).toISOString(),
          };
          return { ...state };
        },
      }),
    );

    const srv = createTestServer(router);
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = srv.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const hostHeaders = {
      'Content-Type': 'application/json',
      'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
    };

    try {
      const first = await fetch(`${baseUrl}/api/update/check`, {
        method: 'POST',
        headers: hostHeaders,
        body: '{}',
      });
      assert.equal(first.status, 200);
      const firstData = await first.json();
      assert.equal(firstData.status, 'up_to_date');
      assert.equal(firstData.cooldownRemainingMs, undefined);
      assert.equal(checkCalls, 1);

      fakeNow += 15_000;
      const cached = await fetch(`${baseUrl}/api/update/check`, {
        method: 'POST',
        headers: hostHeaders,
        body: '{}',
      });
      assert.equal(cached.status, 200);
      const cachedData = await cached.json();
      assert.equal(cachedData.status, 'up_to_date');
      assert.equal(cachedData.cooldownRemainingMs, 45_000);
      assert.equal(checkCalls, 1);
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }
  });

  it('bypasses cooldown and allows immediate retry after an error status or rejected check', async () => {
    let checkCalls = 0;
    let fakeNow = 3_000_000;
    let state = {
      currentVersion: '1.1.0',
      latestVersion: null,
      downloadedVersion: null,
      status: 'idle',
      enabled: false,
      isStandalone: false,
      releaseUrl: 'https://github.com/ursishant/airbridge/releases',
      checkedAt: null,
    };

    const router = createInfoRouter(
      makeBaseRouterOptions({
        updateCheckCooldownMs: 60000,
        now: () => fakeNow,
        getUpdateStatus: () => ({ ...state }),
        checkForUpdates: async () => {
          checkCalls += 1;
          if (checkCalls === 1) {
            state = { ...state, status: 'error' };
            return { ...state };
          }
          if (checkCalls === 2) {
            throw new Error('network failure');
          }
          state = {
            ...state,
            latestVersion: '1.2.0',
            status: 'available',
            checkedAt: new Date(fakeNow).toISOString(),
          };
          return { ...state };
        },
      }),
    );

    const srv = createTestServer(router);
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = srv.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const hostHeaders = {
      'Content-Type': 'application/json',
      'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
    };

    try {
      // First check returns status: 'error' -> must not start cooldown
      const r1 = await fetch(`${baseUrl}/api/update/check`, {
        method: 'POST',
        headers: hostHeaders,
        body: '{}',
      });
      assert.equal(r1.status, 200);
      const d1 = await r1.json();
      assert.equal(d1.status, 'error');
      assert.equal(checkCalls, 1);

      // Immediate retry 1s later rejects with 500 -> must still not start cooldown
      fakeNow += 1_000;
      const r2 = await fetch(`${baseUrl}/api/update/check`, {
        method: 'POST',
        headers: hostHeaders,
        body: '{}',
      });
      assert.equal(r2.status, 500);
      assert.equal(checkCalls, 2);

      // Immediate retry 1s later succeeds -> starts cooldown
      fakeNow += 1_000;
      const r3 = await fetch(`${baseUrl}/api/update/check`, {
        method: 'POST',
        headers: hostHeaders,
        body: '{}',
      });
      assert.equal(r3.status, 200);
      const d3 = await r3.json();
      assert.equal(d3.status, 'available');
      assert.equal(d3.latestVersion, '1.2.0');
      assert.equal(checkCalls, 3);

      // Subsequent check 10s later hits cooldown with cooldownRemainingMs
      fakeNow += 10_000;
      const r4 = await fetch(`${baseUrl}/api/update/check`, {
        method: 'POST',
        headers: hostHeaders,
        body: '{}',
      });
      assert.equal(r4.status, 200);
      const d4 = await r4.json();
      assert.equal(d4.status, 'available');
      assert.equal(d4.cooldownRemainingMs, 50_000);
      assert.equal(checkCalls, 3);
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }
  });
});
