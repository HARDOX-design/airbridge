'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-lifecycle-test-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');
process.env.DISABLE_HTTPS = '1';

const { createServerLifecycleManager } = require('../lib/serverLifecycle');
const { createNetworkSettingsRouter } = require('../routes/networkSettings');
const {
  getHostTokenFilePath,
  writeHostRuntimeToken,
  removeHostRuntimeToken,
} = require('../security/hostRuntimeToken');
const { BOOT_HOST_SECRET } = require('../middleware/auth');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function occupyPort(port) {
  return new Promise((resolve, reject) => {
    const blocker = net.createServer();
    blocker.once('error', reject);
    blocker.listen(port, '0.0.0.0', () => resolve(blocker));
  });
}

function closeServer(srv) {
  return new Promise((resolve) => {
    if (!srv || !srv.listening) return resolve();
    srv.close(() => resolve());
    srv.closeAllConnections?.();
  });
}

after(() => {
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

describe('serverLifecycle manager', () => {
  it('rebinds HTTP port in-process, notifies WS clients, rotates runtime token, and refreshes mDNS', async () => {
    const appDataDir = path.join(TEST_ROOT_DIR, 'rebind-data');
    fs.mkdirSync(appDataDir, { recursive: true });

    const portA = await getFreePort();
    const portB = await getFreePort();
    assert.notEqual(portA, portB);

    const app = express();
    app.get('/ping', (_req, res) => res.json({ ok: true }));
    const httpServer = http.createServer(app);
    await new Promise((resolve) =>
      httpServer.listen(portA, '0.0.0.0', resolve),
    );

    let activeHttpPort = portA;
    let activeHttpsPort = null;
    let httpsServer = null;
    let writtenTokenPort = portA;
    writeHostRuntimeToken({
      appDataDir,
      port: portA,
      token: BOOT_HOST_SECRET,
      pid: process.pid,
    });

    const broadcasts = [];
    const allowedPortUpdates = [];
    let mdnsRefreshed = 0;
    let wsClosed = false;
    const fakeWsClient = {
      close: () => {
        wsClosed = true;
      },
      terminate: () => {},
    };

    const lifecycle = createServerLifecycleManager({
      app,
      server: httpServer,
      getHttpsServer: () => httpsServer,
      setHttpsServer: (next) => {
        httpsServer = next;
      },
      getActiveHttpPort: () => activeHttpPort,
      setActiveHttpPort: (next) => {
        activeHttpPort = next;
      },
      getActiveHttpsPort: () => activeHttpsPort,
      setActiveHttpsPort: (next) => {
        activeHttpsPort = next;
      },
      getWrittenRuntimeTokenPort: () => writtenTokenPort,
      setWrittenRuntimeTokenPort: (next) => {
        writtenTokenPort = next;
      },
      wss: { clients: new Set([fakeWsClient]) },
      broadcast: (msg) => broadcasts.push(msg),
      mdnsResponder: {
        refresh: () => {
          mdnsRefreshed += 1;
        },
        stop: async () => {},
      },
      setAllowedOriginPorts: (ports) => allowedPortUpdates.push(ports),
      writeHostRuntimeToken,
      removeHostRuntimeToken,
      stateStore: { appDataDir, flush: async () => {} },
      BOOT_HOST_SECRET,
      getNetworkIps: () => ({ primaryIp: '127.0.0.1', allIps: [] }),
      ensureSelfSignedCert: () => null,
      wsDrainDelayMs: 5,
    });

    try {
      const result = await lifecycle.rebind({
        httpPort: portB,
        httpsEnabled: false,
        httpsPort: portB + 1,
      });

      assert.equal(result.ok, true);
      assert.equal(result.activeRuntime.httpPort, portB);
      assert.equal(activeHttpPort, portB);
      assert.equal(wsClosed, true);
      assert.equal(mdnsRefreshed, 1);
      assert.ok(
        broadcasts.some(
          (m) => m.type === 'server_restarting' && m.httpPort === portB,
        ),
      );
      assert.ok(allowedPortUpdates.some((p) => p.httpPort === portB));

      // Verify old runtime token was removed and new port token was written
      assert.equal(
        fs.existsSync(getHostTokenFilePath(appDataDir, portA)),
        false,
      );
      assert.equal(
        fs.existsSync(getHostTokenFilePath(appDataDir, portB)),
        true,
      );

      // Verify HTTP server actually answers on new port
      const pingRes = await fetch(`http://127.0.0.1:${portB}/ping`);
      assert.equal(pingRes.status, 200);
      assert.deepEqual(await pingRes.json(), { ok: true });
    } finally {
      await closeServer(httpServer);
    }
  });

  it('rolls back to previous port when target port is occupied (EADDRINUSE)', async () => {
    const appDataDir = path.join(TEST_ROOT_DIR, 'rollback-data');
    fs.mkdirSync(appDataDir, { recursive: true });

    const portA = await getFreePort();
    const occupiedPort = await getFreePort();
    const blocker = await occupyPort(occupiedPort);

    const app = express();
    app.get('/ping', (_req, res) => res.json({ port: 'A' }));
    const httpServer = http.createServer(app);
    await new Promise((resolve) =>
      httpServer.listen(portA, '0.0.0.0', resolve),
    );

    let activeHttpPort = portA;
    let activeHttpsPort = null;
    let httpsServer = null;
    let writtenTokenPort = portA;

    const lifecycle = createServerLifecycleManager({
      app,
      server: httpServer,
      getHttpsServer: () => httpsServer,
      setHttpsServer: (next) => {
        httpsServer = next;
      },
      getActiveHttpPort: () => activeHttpPort,
      setActiveHttpPort: (next) => {
        activeHttpPort = next;
      },
      getActiveHttpsPort: () => activeHttpsPort,
      setActiveHttpsPort: (next) => {
        activeHttpsPort = next;
      },
      getWrittenRuntimeTokenPort: () => writtenTokenPort,
      setWrittenRuntimeTokenPort: (next) => {
        writtenTokenPort = next;
      },
      wss: { clients: new Set() },
      broadcast: () => {},
      mdnsResponder: { refresh: () => {}, stop: async () => {} },
      setAllowedOriginPorts: () => {},
      writeHostRuntimeToken,
      removeHostRuntimeToken,
      stateStore: { appDataDir, flush: async () => {} },
      BOOT_HOST_SECRET,
      getNetworkIps: () => ({ primaryIp: '127.0.0.1', allIps: [] }),
      ensureSelfSignedCert: () => null,
      wsDrainDelayMs: 5,
    });

    try {
      const result = await lifecycle.rebind({
        httpPort: occupiedPort,
        httpsEnabled: false,
        httpsPort: occupiedPort + 1,
      });

      assert.equal(result.ok, false);
      assert.equal(result.code, 'EADDRINUSE');
      assert.equal(result.rolledBack, true);
      assert.equal(activeHttpPort, portA);
      assert.match(result.error, /already in use/i);

      // Server is still serving on portA after rollback
      const pingRes = await fetch(`http://127.0.0.1:${portA}/ping`);
      assert.equal(pingRes.status, 200);
      assert.deepEqual(await pingRes.json(), { port: 'A' });
    } finally {
      await closeServer(blocker);
      await closeServer(httpServer);
    }
  });

  it('stops cleanly and removes host-token-<port>.json', async () => {
    const appDataDir = path.join(TEST_ROOT_DIR, 'stop-data');
    fs.mkdirSync(appDataDir, { recursive: true });

    const port = await getFreePort();
    const app = express();
    const httpServer = http.createServer(app);
    await new Promise((resolve) => httpServer.listen(port, '0.0.0.0', resolve));

    writeHostRuntimeToken({
      appDataDir,
      port,
      token: BOOT_HOST_SECRET,
      pid: process.pid,
    });
    assert.equal(fs.existsSync(getHostTokenFilePath(appDataDir, port)), true);

    let activeHttpPort = port;
    let activeHttpsPort = null;
    let httpsServer = null;
    let writtenTokenPort = port;
    let onStopCalled = false;
    let mdnsStopped = false;

    const lifecycle = createServerLifecycleManager({
      app,
      server: httpServer,
      getHttpsServer: () => httpsServer,
      setHttpsServer: (next) => {
        httpsServer = next;
      },
      getActiveHttpPort: () => activeHttpPort,
      setActiveHttpPort: (next) => {
        activeHttpPort = next;
      },
      getActiveHttpsPort: () => activeHttpsPort,
      setActiveHttpsPort: (next) => {
        activeHttpsPort = next;
      },
      getWrittenRuntimeTokenPort: () => writtenTokenPort,
      setWrittenRuntimeTokenPort: (next) => {
        writtenTokenPort = next;
      },
      wss: { clients: new Set() },
      broadcast: () => {},
      mdnsResponder: {
        refresh: () => {},
        stop: async () => {
          mdnsStopped = true;
        },
      },
      setAllowedOriginPorts: () => {},
      writeHostRuntimeToken,
      removeHostRuntimeToken,
      stateStore: { appDataDir, flush: async () => {} },
      BOOT_HOST_SECRET,
      getNetworkIps: () => ({ primaryIp: '127.0.0.1', allIps: [] }),
      ensureSelfSignedCert: () => null,
      onStop: () => {
        onStopCalled = true;
      },
      wsDrainDelayMs: 5,
    });

    const result = await lifecycle.stop();
    assert.equal(result.ok, true);
    assert.equal(httpServer.listening, false);
    assert.equal(mdnsStopped, true);
    assert.equal(onStopCalled, true);
    assert.equal(fs.existsSync(getHostTokenFilePath(appDataDir, port)), false);
  });
});

describe('Host-only lifecycle and autostart API endpoints', () => {
  it('enforces 403 for non-host requests and handles restart, stop, and autostart for host requests', async () => {
    const appDataDir = path.join(TEST_ROOT_DIR, 'routes-data');
    fs.mkdirSync(appDataDir, { recursive: true });

    const portA = await getFreePort();
    const portB = await getFreePort();
    const occupiedPort = await getFreePort();
    const blocker = await occupyPort(occupiedPort);

    const state = {
      networkSettings: {
        httpPort: occupiedPort,
        httpsEnabled: false,
        httpsPort: occupiedPort + 1,
        interfaceFilterMode: 'none',
        interfacePatterns: [],
      },
    };
    const stateStore = {
      appDataDir,
      getState: () => state,
      save: async () => {},
      flush: async () => {},
    };

    let autostartEnabled = false;
    const mockAutostart = {
      getAutostartStatus: async () => ({
        enabled: autostartEnabled,
        supported: true,
        platform: 'linux',
        method: 'systemd',
        path: '/tmp/airbridge.service',
      }),
      enableAutostart: async () => {
        autostartEnabled = true;
        return {
          enabled: true,
          supported: true,
          platform: 'linux',
          method: 'systemd',
          path: '/tmp/airbridge.service',
        };
      },
      disableAutostart: async () => {
        autostartEnabled = false;
        return {
          enabled: false,
          removed: true,
          supported: true,
          platform: 'linux',
          method: 'systemd',
          path: '/tmp/airbridge.service',
        };
      },
    };

    const app = express();
    app.use(express.json());
    const httpServer = http.createServer(app);

    let activeHttpPort = portA;
    let activeHttpsPort = null;
    let httpsServer = null;
    let writtenTokenPort = portA;
    let stopTriggered = false;

    const lifecycle = createServerLifecycleManager({
      app,
      server: httpServer,
      getHttpsServer: () => httpsServer,
      setHttpsServer: (next) => {
        httpsServer = next;
      },
      getActiveHttpPort: () => activeHttpPort,
      setActiveHttpPort: (next) => {
        activeHttpPort = next;
      },
      getActiveHttpsPort: () => activeHttpsPort,
      setActiveHttpsPort: (next) => {
        activeHttpsPort = next;
      },
      getWrittenRuntimeTokenPort: () => writtenTokenPort,
      setWrittenRuntimeTokenPort: (next) => {
        writtenTokenPort = next;
      },
      wss: { clients: new Set() },
      broadcast: () => {},
      mdnsResponder: { refresh: () => {}, stop: async () => {} },
      setAllowedOriginPorts: () => {},
      writeHostRuntimeToken,
      removeHostRuntimeToken,
      stateStore,
      BOOT_HOST_SECRET,
      getNetworkIps: () => ({ primaryIp: '127.0.0.1', allIps: [] }),
      ensureSelfSignedCert: () => null,
      onStop: () => {
        stopTriggered = true;
      },
      wsDrainDelayMs: 5,
    });

    app.use(
      '/api',
      createNetworkSettingsRouter({
        stateStore,
        getNetworkIps: () => ({ primaryIp: '127.0.0.1', allIps: [] }),
        getHttpPort: () => activeHttpPort,
        getHttpsPort: () => activeHttpsPort,
        broadcast: () => {},
        serverLifecycle: lifecycle,
        autostart: mockAutostart,
      }),
    );

    await new Promise((resolve) =>
      httpServer.listen(portA, '0.0.0.0', resolve),
    );

    const hostHeaders = {
      'Content-Type': 'application/json',
      'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
    };
    const peerHeaders = {
      'Content-Type': 'application/json',
      'x-airbridge-simulated-peer': '1',
    };

    try {
      // Non-host requests must be rejected with 403 on all 4 endpoints
      for (const [method, route] of [
        ['POST', '/api/network-settings/restart'],
        ['POST', '/api/network-settings/stop'],
        ['GET', '/api/network-settings/autostart'],
        ['POST', '/api/network-settings/autostart'],
      ]) {
        const res = await fetch(`http://127.0.0.1:${portA}${route}`, {
          method,
          headers: peerHeaders,
          ...(method === 'POST'
            ? { body: JSON.stringify({ enabled: true }) }
            : {}),
        });
        assert.equal(
          res.status,
          403,
          `Expected 403 for non-host ${method} ${route}`,
        );
      }

      // Host autostart GET / POST validation & toggle
      const getAuto = await fetch(
        `http://127.0.0.1:${portA}/api/network-settings/autostart`,
        { headers: hostHeaders },
      );
      assert.equal(getAuto.status, 200);
      assert.equal((await getAuto.json()).enabled, false);

      const badAuto = await fetch(
        `http://127.0.0.1:${portA}/api/network-settings/autostart`,
        {
          method: 'POST',
          headers: hostHeaders,
          body: JSON.stringify({ enabled: 'yes' }),
        },
      );
      assert.equal(badAuto.status, 400);

      const enableAuto = await fetch(
        `http://127.0.0.1:${portA}/api/network-settings/autostart`,
        {
          method: 'POST',
          headers: hostHeaders,
          body: JSON.stringify({ enabled: true }),
        },
      );
      assert.equal(enableAuto.status, 200);
      assert.equal((await enableAuto.json()).enabled, true);

      // Host restart to occupied port returns 409 conflict without crashing server
      const conflictRes = await fetch(
        `http://127.0.0.1:${portA}/api/network-settings/restart`,
        { method: 'POST', headers: hostHeaders, body: '{}' },
      );
      assert.equal(conflictRes.status, 409);
      const conflictBody = await conflictRes.json();
      assert.equal(conflictBody.code, 'EADDRINUSE');
      assert.equal(conflictBody.rolledBack, true);

      // Host restart to free portB succeeds and rebinds server
      state.networkSettings.httpPort = portB;
      state.networkSettings.httpsPort = portB + 1;
      const restartRes = await fetch(
        `http://127.0.0.1:${portA}/api/network-settings/restart`,
        { method: 'POST', headers: hostHeaders, body: '{}' },
      );
      assert.equal(restartRes.status, 200);
      const restartBody = await restartRes.json();
      assert.equal(restartBody.restarting, true);
      assert.equal(restartBody.targetRuntime.httpPort, portB);

      // Wait for in-process rebind to complete on portB
      let rebound = false;
      for (let i = 0; i < 30; i += 1) {
        try {
          const check = await fetch(
            `http://127.0.0.1:${portB}/api/network-settings/autostart`,
            { headers: hostHeaders },
          );
          if (check.status === 200) {
            rebound = true;
            break;
          }
        } catch {}
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(rebound, true, 'Expected server to rebind to portB');

      // Host stop shuts down the server cleanly
      const stopRes = await fetch(
        `http://127.0.0.1:${portB}/api/network-settings/stop`,
        { method: 'POST', headers: hostHeaders, body: '{}' },
      );
      assert.equal(stopRes.status, 200);

      for (let i = 0; i < 30 && !stopTriggered; i += 1) {
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.equal(stopTriggered, true);
      assert.equal(httpServer.listening, false);
    } finally {
      await closeServer(blocker);
      await closeServer(httpServer);
    }
  });
});
