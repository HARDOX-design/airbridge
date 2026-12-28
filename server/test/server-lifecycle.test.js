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

const { WebSocketServer, WebSocket } = require('ws');
const {
  createConfiguredHttpServer,
  createConfiguredHttpsServer,
  createServerLifecycleManager,
  WS_CLOSE_SERVER_RESTARTING,
  WS_CLOSE_SERVER_STOPPING,
} = require('../lib/serverLifecycle');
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
    let wsCloseCode = null;
    let wsCloseReason = null;
    const fakeWsClient = {
      close: (code, reason) => {
        wsClosed = true;
        wsCloseCode = code;
        wsCloseReason = reason;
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
      assert.equal(result.staged, true);
      assert.equal(result.bound, true);
      assert.equal(result.activeRuntime.httpPort, portB);
      assert.equal(activeHttpPort, portB);
      assert.equal(wsClosed, true);
      assert.equal(wsCloseCode, WS_CLOSE_SERVER_RESTARTING);
      assert.equal(wsCloseReason, 'Server restarting');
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
      await closeServer(lifecycle.getHttpServer());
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

      // Host restart to free portB succeeds synchronously via staged bind
      state.networkSettings.httpPort = portB;
      state.networkSettings.httpsPort = portB + 1;
      const restartRes = await fetch(
        `http://127.0.0.1:${portA}/api/network-settings/restart`,
        { method: 'POST', headers: hostHeaders, body: '{}' },
      );
      assert.equal(restartRes.status, 200);
      const restartBody = await restartRes.json();
      assert.equal(restartBody.restarting, true);
      assert.equal(restartBody.staged, true);
      assert.equal(restartBody.bound, true);
      assert.equal(restartBody.activeRuntime.httpPort, portB);
      assert.equal(restartBody.targetRuntime.httpPort, portB);

      // New listener is ALREADY accepting requests immediately after HTTP 200
      const immediateCheck = await fetch(
        `http://127.0.0.1:${portB}/api/network-settings/autostart`,
        { headers: hostHeaders },
      );
      assert.equal(immediateCheck.status, 200);

      // Wait for deferred teardown of old listener to release rebinding guard
      for (let i = 0; i < 30 && lifecycle.isRebinding(); i += 1) {
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.equal(lifecycle.isRebinding(), false);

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
      assert.equal(lifecycle.getHttpServer().listening, false);
    } finally {
      await closeServer(blocker);
      await closeServer(lifecycle.getHttpServer());
      await closeServer(httpServer);
    }
  });

  it('keeps existing listener and WebSockets open on staged bind failure without leaking temp ports', async () => {
    const appDataDir = path.join(TEST_ROOT_DIR, 'staged-fail-data');
    fs.mkdirSync(appDataDir, { recursive: true });

    const portA = await getFreePort();
    const portB = await getFreePort();
    const occupiedHttpsPort = await getFreePort();
    const blocker = await occupyPort(occupiedHttpsPort);

    const app = express();
    app.get('/ping', (_req, res) => res.json({ alive: true }));
    const httpServer = http.createServer(app);
    await new Promise((resolve) =>
      httpServer.listen(portA, '0.0.0.0', resolve),
    );

    let activeHttpPort = portA;
    let activeHttpsPort = null;
    let httpsServer = null;
    let wsClosed = false;
    const fakeWsClient = {
      close: () => {
        wsClosed = true;
      },
      terminate: () => {
        wsClosed = true;
      },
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
      wss: { clients: new Set([fakeWsClient]) },
      broadcast: () => {},
      mdnsResponder: { refresh: () => {}, stop: async () => {} },
      setAllowedOriginPorts: () => {},
      writeHostRuntimeToken,
      removeHostRuntimeToken,
      stateStore: { appDataDir, flush: async () => {} },
      BOOT_HOST_SECRET,
      getNetworkIps: () => ({ primaryIp: '127.0.0.1', allIps: [] }),
      ensureSelfSignedCert: () => ({ key: 'dummy', cert: 'dummy' }),
      httpsModule: {
        createServer: (_opts, handler) => http.createServer(handler),
      },
      wsDrainDelayMs: 5,
    });

    try {
      const result = await lifecycle.rebind({
        httpPort: portB,
        httpsEnabled: true,
        httpsPort: occupiedHttpsPort,
      });

      assert.equal(result.ok, false);
      assert.equal(result.staged, true);
      assert.equal(result.statusCode, 409);
      assert.equal(result.code, 'EADDRINUSE');
      assert.equal(activeHttpPort, portA);
      assert.equal(
        wsClosed,
        false,
        'Active WS clients must not be disconnected on staged bind failure',
      );
      assert.equal(
        httpServer.listening,
        true,
        'Old HTTP listener must remain open',
      );

      // Verify portB (temp HTTP listener) was cleaned up and is free again
      const tempProbe = await new Promise((resolve) => {
        const probe = net.createServer();
        probe.once('error', () => resolve(false));
        probe.listen(portB, '0.0.0.0', () => probe.close(() => resolve(true)));
      });
      assert.equal(
        tempProbe,
        true,
        'Temporary HTTP port must be released after HTTPS bind failure',
      );
    } finally {
      await closeServer(blocker);
      await closeServer(httpsServer);
      await closeServer(lifecycle.getHttpServer());
      await closeServer(httpServer);
    }
  });

  it('uses close-then-bind fallback when reusing an unchanged port and blocks concurrent stop during staged teardown', async () => {
    const appDataDir = path.join(TEST_ROOT_DIR, 'fallback-data');
    fs.mkdirSync(appDataDir, { recursive: true });

    const portA = await getFreePort();
    const httpsPortA = await getFreePort();
    const portB = await getFreePort();

    const app = express();
    app.get('/ping', (_req, res) => res.json({ ok: true }));
    const httpServer = http.createServer(app);
    await new Promise((resolve) =>
      httpServer.listen(portA, '0.0.0.0', resolve),
    );

    let activeHttpPort = portA;
    let activeHttpsPort = null;
    let httpsServer = null;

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
      wss: { clients: new Set() },
      broadcast: () => {},
      mdnsResponder: { refresh: () => {}, stop: async () => {} },
      setAllowedOriginPorts: () => {},
      writeHostRuntimeToken,
      removeHostRuntimeToken,
      stateStore: { appDataDir, flush: async () => {} },
      BOOT_HOST_SECRET,
      getNetworkIps: () => ({ primaryIp: '127.0.0.1', allIps: [] }),
      ensureSelfSignedCert: () => ({ key: 'dummy', cert: 'dummy' }),
      httpsModule: {
        createServer: (_opts, handler) => http.createServer(handler),
      },
      wsDrainDelayMs: 5,
    });

    try {
      // Same HTTP port + enabling HTTPS must use close-then-bind fallback
      assert.equal(
        lifecycle.canStageRebind({
          httpPort: portA,
          httpsEnabled: true,
          httpsPort: httpsPortA,
        }),
        false,
      );

      const fallbackRes = await lifecycle.rebind({
        httpPort: portA,
        httpsEnabled: true,
        httpsPort: httpsPortA,
      });
      assert.equal(fallbackRes.ok, true);
      assert.equal(fallbackRes.staged, false);
      assert.equal(activeHttpPort, portA);
      assert.equal(activeHttpsPort, httpsPortA);

      // Deferred staged rebind holds rebinding guard until teardown completes
      const stagedRes = await lifecycle.rebind(
        { httpPort: portB, httpsEnabled: false, httpsPort: portB + 1 },
        { deferTeardown: true },
      );
      assert.equal(stagedRes.ok, true);
      assert.equal(stagedRes.staged, true);
      assert.equal(lifecycle.isRebinding(), true);

      // Concurrent rebind and stop must both be rejected with 409 BUSY
      const busyRebind = await lifecycle.rebind({
        httpPort: portA,
        httpsEnabled: false,
        httpsPort: portA + 1,
      });
      assert.equal(busyRebind.ok, false);
      assert.equal(busyRebind.statusCode, 409);
      assert.equal(busyRebind.code, 'BUSY');

      const busyStop = await lifecycle.stop();
      assert.equal(busyStop.ok, false);
      assert.equal(busyStop.statusCode, 409);
      assert.equal(busyStop.code, 'BUSY');

      await stagedRes.teardown();
      assert.equal(lifecycle.isRebinding(), false);
    } finally {
      await closeServer(httpsServer);
      await closeServer(lifecycle.getHttpServer());
      await closeServer(httpServer);
    }
  });

  it('delivers explicit WebSocket close codes 4005 on rebind and 4006 on stop over real sockets', async () => {
    const appDataDir = path.join(TEST_ROOT_DIR, 'ws-codes-data');
    fs.mkdirSync(appDataDir, { recursive: true });

    const portA = await getFreePort();
    const portB = await getFreePort();

    const app = express();
    const wss = new WebSocketServer({ noServer: true });
    const handleUpgradeRequest = (req, socket, head) => {
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req);
      });
    };

    let currentHttpServer = http.createServer(app);
    currentHttpServer.on('upgrade', handleUpgradeRequest);
    await new Promise((resolve) =>
      currentHttpServer.listen(portA, '0.0.0.0', resolve),
    );

    let activeHttpPort = portA;
    let activeHttpsPort = null;
    let httpsServer = null;

    const broadcast = (payload) => {
      const encoded = JSON.stringify(payload);
      for (const client of wss.clients) {
        if (client.readyState === WebSocket.OPEN) {
          client.send(encoded);
        }
      }
    };

    const lifecycle = createServerLifecycleManager({
      app,
      server: currentHttpServer,
      getHttpServer: () => currentHttpServer,
      setHttpServer: (next) => {
        currentHttpServer = next;
      },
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
      wss,
      broadcast,
      mdnsResponder: { refresh: () => {}, stop: async () => {} },
      setAllowedOriginPorts: () => {},
      writeHostRuntimeToken,
      removeHostRuntimeToken,
      stateStore: { appDataDir, flush: async () => {} },
      BOOT_HOST_SECRET,
      getNetworkIps: () => ({ primaryIp: '127.0.0.1', allIps: [] }),
      ensureSelfSignedCert: () => null,
      handleUpgradeRequest,
      wsDrainDelayMs: 25,
    });

    try {
      // Connect peer to portA and observe 4005 on staged rebind to portB
      const ws1 = new WebSocket(`ws://127.0.0.1:${portA}/ws`);
      const ws1Messages = [];
      ws1.on('message', (raw) => ws1Messages.push(JSON.parse(raw.toString())));
      await new Promise((resolve, reject) => {
        ws1.once('open', resolve);
        ws1.once('error', reject);
      });
      const ws1ClosePromise = new Promise((resolve) => {
        ws1.once('close', (code, reason) =>
          resolve({ code, reason: reason.toString() }),
        );
      });

      const rebindRes = await lifecycle.rebind({
        httpPort: portB,
        httpsEnabled: false,
        httpsPort: portB + 1,
      });
      assert.equal(rebindRes.ok, true);

      const ws1Close = await ws1ClosePromise;
      assert.equal(ws1Close.code, WS_CLOSE_SERVER_RESTARTING);
      assert.ok(
        ws1Messages.some(
          (m) => m.type === 'server_restarting' && m.httpPort === portB,
        ),
      );

      // Connect peer to portB and observe 4006 on server stop
      const ws2 = new WebSocket(`ws://127.0.0.1:${portB}/ws`);
      const ws2Messages = [];
      ws2.on('message', (raw) => ws2Messages.push(JSON.parse(raw.toString())));
      await new Promise((resolve, reject) => {
        ws2.once('open', resolve);
        ws2.once('error', reject);
      });
      const ws2ClosePromise = new Promise((resolve) => {
        ws2.once('close', (code, reason) =>
          resolve({ code, reason: reason.toString() }),
        );
      });

      const stopRes = await lifecycle.stop();
      assert.equal(stopRes.ok, true);

      const ws2Close = await ws2ClosePromise;
      assert.equal(ws2Close.code, WS_CLOSE_SERVER_STOPPING);
      assert.ok(ws2Messages.some((m) => m.type === 'server_stopping'));
    } finally {
      wss.close();
      await closeServer(httpsServer);
      await closeServer(currentHttpServer);
    }
  });

  it('formats fallback HTTPS bind failure and restores rollback metadata without firing onRebind', async () => {
    const appDataDir = path.join(TEST_ROOT_DIR, 'fallback-rollback-data');
    fs.mkdirSync(appDataDir, { recursive: true });

    const portA = await getFreePort();
    const occupiedHttpsPort = await getFreePort();
    const blocker = await occupyPort(occupiedHttpsPort);

    const app = express();
    app.get('/ping', (_req, res) => res.json({ restored: true }));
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

    const allowedPortUpdates = [];
    let mdnsRefreshed = 0;
    let onRebindCalls = 0;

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
      ensureSelfSignedCert: () => ({ key: 'dummy', cert: 'dummy' }),
      httpsModule: {
        createServer: (_opts, handler) => http.createServer(handler),
      },
      onRebind: () => {
        onRebindCalls += 1;
      },
      wsDrainDelayMs: 5,
    });

    try {
      const result = await lifecycle.rebind({
        httpPort: portA,
        httpsEnabled: true,
        httpsPort: occupiedHttpsPort,
      });

      assert.equal(result.ok, false);
      assert.equal(result.staged, false);
      assert.equal(result.statusCode, 409);
      assert.equal(result.code, 'EADDRINUSE');
      assert.equal(result.rolledBack, true);
      assert.equal(
        result.error,
        `HTTPS port ${occupiedHttpsPort} is already in use by another application. Rolled back to HTTP port ${portA}.`,
      );
      assert.equal(activeHttpPort, portA);
      assert.equal(activeHttpsPort, null);
      assert.equal(httpsServer, null);
      assert.equal(onRebindCalls, 0);
      assert.equal(mdnsRefreshed, 1);
      assert.deepEqual(allowedPortUpdates, [
        { httpPort: portA, httpsPort: null },
      ]);
      assert.equal(writtenTokenPort, portA);
      assert.equal(
        fs.existsSync(getHostTokenFilePath(appDataDir, portA)),
        true,
      );

      const pingRes = await fetch(`http://127.0.0.1:${portA}/ping`);
      assert.equal(pingRes.status, 200);
      assert.deepEqual(await pingRes.json(), { restored: true });
    } finally {
      await closeServer(blocker);
      await closeServer(httpsServer);
      await closeServer(lifecycle.getHttpServer());
      await closeServer(httpServer);
    }
  });

  it('prefers ensureSelfSignedCertAsync during HTTPS rebind without calling sync ensureSelfSignedCert', async () => {
    const appDataDir = path.join(TEST_ROOT_DIR, 'async-tls-rebind-data');
    fs.mkdirSync(appDataDir, { recursive: true });

    const portA = await getFreePort();
    const portB = await getFreePort();
    const httpsPortB = await getFreePort();

    const app = express();
    app.get('/ping', (_req, res) => res.json({ ok: true }));
    const httpServer = http.createServer(app);
    await new Promise((resolve) =>
      httpServer.listen(portA, '0.0.0.0', resolve),
    );

    let activeHttpPort = portA;
    let activeHttpsPort = null;
    let httpsServer = null;
    let syncCalls = 0;
    let asyncCalls = 0;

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
      wss: { clients: new Set() },
      broadcast: () => {},
      mdnsResponder: { refresh: () => {}, stop: async () => {} },
      setAllowedOriginPorts: () => {},
      writeHostRuntimeToken,
      removeHostRuntimeToken,
      stateStore: { appDataDir, flush: async () => {} },
      BOOT_HOST_SECRET,
      getNetworkIps: () => ({ primaryIp: '127.0.0.1', allIps: [] }),
      ensureSelfSignedCert: () => {
        syncCalls += 1;
        return { key: 'sync-key', cert: 'sync-cert' };
      },
      ensureSelfSignedCertAsync: async () => {
        asyncCalls += 1;
        await new Promise((r) => setTimeout(r, 10));
        return { key: 'async-key', cert: 'async-cert' };
      },
      httpsModule: {
        createServer: (_opts, handler) => http.createServer(handler),
      },
      wsDrainDelayMs: 5,
    });

    try {
      const res = await lifecycle.rebind({
        httpPort: portB,
        httpsEnabled: true,
        httpsPort: httpsPortB,
      });
      assert.equal(res.ok, true);
      assert.equal(res.staged, true);
      assert.equal(asyncCalls, 1);
      assert.equal(syncCalls, 0);
      assert.equal(activeHttpsPort, httpsPortB);
    } finally {
      await closeServer(httpsServer);
      await closeServer(lifecycle.getHttpServer());
      await closeServer(httpServer);
    }
  });
});

describe('configured server factory helpers', () => {
  it('configures HTTP socket options, timeouts, and optional upgrade listener', () => {
    const app = (_req, _res) => {};
    const handleUpgradeRequest = () => {};
    const calls = [];
    const fakeHttpModule = {
      createServer(options, handler) {
        const listeners = [];
        const srv = {
          on(event, fn) {
            listeners.push({ event, fn });
          },
          _listeners: listeners,
        };
        calls.push({ options, handler, srv });
        return srv;
      },
    };

    const withUpgrade = createConfiguredHttpServer({
      app,
      handleUpgradeRequest,
      httpModule: fakeHttpModule,
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].handler, app);
    assert.deepEqual(calls[0].options, {
      highWaterMark: 2 * 1024 * 1024,
      noDelay: true,
      keepAlive: true,
      keepAliveInitialDelay: 60000,
    });
    assert.equal(withUpgrade.requestTimeout, 0);
    assert.equal(withUpgrade.headersTimeout, 0);
    assert.equal(withUpgrade.keepAliveTimeout, 300000);
    assert.equal(withUpgrade.maxRequestsPerSocket, 0);
    assert.equal(withUpgrade.timeout, 0);
    assert.deepEqual(withUpgrade._listeners, [
      { event: 'upgrade', fn: handleUpgradeRequest },
    ]);

    const withoutUpgrade = createConfiguredHttpServer({
      app,
      httpModule: fakeHttpModule,
    });
    assert.equal(calls.length, 2);
    assert.equal(withoutUpgrade.requestTimeout, 0);
    assert.equal(withoutUpgrade.headersTimeout, 0);
    assert.equal(withoutUpgrade.keepAliveTimeout, 300000);
    assert.equal(withoutUpgrade.maxRequestsPerSocket, 0);
    assert.equal(withoutUpgrade.timeout, 0);
    assert.deepEqual(withoutUpgrade._listeners, []);
  });

  it('configures HTTPS TLS defaults, socket options, timeouts, and optional upgrade listener without mutating creds', () => {
    const app = (_req, _res) => {};
    const handleUpgradeRequest = () => {};
    const creds = { key: 'test-key', cert: 'test-cert', ca: 'test-ca' };
    const credsSnapshot = { ...creds };
    const calls = [];
    const fakeHttpsModule = {
      createServer(options, handler) {
        const listeners = [];
        const srv = {
          on(event, fn) {
            listeners.push({ event, fn });
          },
          _listeners: listeners,
        };
        calls.push({ options, handler, srv });
        return srv;
      },
    };

    const withUpgrade = createConfiguredHttpsServer({
      app,
      creds,
      handleUpgradeRequest,
      httpsModule: fakeHttpsModule,
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].handler, app);
    assert.deepEqual(calls[0].options, {
      key: 'test-key',
      cert: 'test-cert',
      ca: 'test-ca',
      minVersion: 'TLSv1.2',
      maxVersion: 'TLSv1.3',
      sessionTimeout: 300,
      highWaterMark: 2 * 1024 * 1024,
      noDelay: true,
      keepAlive: true,
      keepAliveInitialDelay: 60000,
    });
    assert.deepEqual(creds, credsSnapshot);
    assert.equal(withUpgrade.requestTimeout, 0);
    assert.equal(withUpgrade.headersTimeout, 0);
    assert.equal(withUpgrade.keepAliveTimeout, 300000);
    assert.equal(withUpgrade.maxRequestsPerSocket, 0);
    assert.equal(withUpgrade.timeout, 0);
    assert.deepEqual(withUpgrade._listeners, [
      { event: 'upgrade', fn: handleUpgradeRequest },
    ]);

    const withoutUpgrade = createConfiguredHttpsServer({
      app,
      creds,
      httpsModule: fakeHttpsModule,
    });
    assert.equal(calls.length, 2);
    assert.deepEqual(creds, credsSnapshot);
    assert.equal(withoutUpgrade.requestTimeout, 0);
    assert.equal(withoutUpgrade.headersTimeout, 0);
    assert.equal(withoutUpgrade.keepAliveTimeout, 300000);
    assert.equal(withoutUpgrade.maxRequestsPerSocket, 0);
    assert.equal(withoutUpgrade.timeout, 0);
    assert.deepEqual(withoutUpgrade._listeners, []);
  });
});
