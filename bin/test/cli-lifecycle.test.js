'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const { parseArgs } = require('../lib/args');
const { runCli } = require('../airbridge');
const { upsertHostProfile } = require('../lib/hostProfiles');
const {
  probeAirBridge,
  ensureServerRunning,
  getServerStatus,
  stopServer,
  restartServer,
} = require('../lib/serverControl');

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-cli-life-'));

function createCaptureIo(extra = {}) {
  let out = '';
  let err = '';
  return {
    stdout: {
      write: (chunk) => {
        out += String(chunk);
      },
    },
    stderr: {
      write: (chunk) => {
        err += String(chunk);
      },
    },
    getOut: () => out,
    getErr: () => err,
    ...extra,
  };
}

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

after(() => {
  try {
    fs.rmSync(TMP_ROOT, { recursive: true, force: true });
  } catch {}
});

describe('CLI lifecycle argument parsing', () => {
  it('parses start, stop, restart, status, and autostart commands with portExplicit tracking', () => {
    assert.equal(parseArgs(['start'], {}).command, 'start');
    assert.equal(parseArgs(['start'], {}).portExplicit, false);
    assert.equal(parseArgs(['stop', '--port', '5055'], {}).portExplicit, true);
    assert.equal(parseArgs(['restart', '--json'], {}).json, true);
    assert.equal(parseArgs(['status'], {}).command, 'status');

    const autoOn = parseArgs(['autostart', 'on', '--platform', 'linux'], {});
    assert.equal(autoOn.command, 'autostart');
    assert.equal(autoOn.autostartAction, 'on');
    assert.equal(autoOn.platform, 'linux');

    assert.throws(
      () => parseArgs(['autostart', 'bogus'], {}),
      /Invalid autostart action/,
    );
  });
});

describe('CLI autostart command', () => {
  it('supports autostart on, status, and off with --json', async () => {
    const homeDir = path.join(TMP_ROOT, 'cli-auto-home');
    const execFileImpl = (_cmd, _args, _opts, cb) => cb(null, '', '');

    const onIo = createCaptureIo({ homeDir, execFileImpl });
    const onCode = await runCli(
      ['autostart', 'on', '--platform', 'linux', '--json'],
      onIo,
    );
    assert.equal(onCode, 0);
    const onJson = JSON.parse(onIo.getOut());
    assert.equal(onJson.enabled, true);

    const statusIo = createCaptureIo({ homeDir, execFileImpl });
    const statusCode = await runCli(
      ['autostart', 'status', '--platform', 'linux', '--json'],
      statusIo,
    );
    assert.equal(statusCode, 0);
    assert.equal(JSON.parse(statusIo.getOut()).enabled, true);

    const offIo = createCaptureIo({ homeDir, execFileImpl });
    const offCode = await runCli(
      ['autostart', 'off', '--platform', 'linux', '--json'],
      offIo,
    );
    assert.equal(offCode, 0);
    assert.equal(JSON.parse(offIo.getOut()).enabled, false);
  });
});

describe('CLI start, status, restart, and stop against custom persisted port', () => {
  it('controls a background server running on a custom persisted httpPort', async () => {
    const dataDir = path.join(TMP_ROOT, 'custom-port-data');
    const uploadsDir = path.join(TMP_ROOT, 'custom-port-uploads');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(uploadsDir, { recursive: true });

    const customPort = await getFreePort();
    fs.writeFileSync(
      path.join(dataDir, '.airbridge_state.json'),
      JSON.stringify({
        networkSettings: {
          httpPort: customPort,
          httpsEnabled: false,
          httpsPort: customPort + 1,
          interfaceFilterMode: 'none',
          interfacePatterns: [],
        },
      }),
      'utf8',
    );

    const env = {
      ...process.env,
      AIRBRIDGE_DATA_DIR: dataDir,
      AIRBRIDGE_UPLOADS_DIR: uploadsDir,
      DISABLE_HTTPS: '1',
      AUTO_OPEN: 'false',
    };
    delete env.PORT;

    let startedPid = null;
    try {
      // Initial status: stopped on customPort
      const preStatusIo = createCaptureIo({ env, appDataDir: dataDir });
      assert.equal(await runCli(['status', '--json'], preStatusIo), 0);
      const preStatus = JSON.parse(preStatusIo.getOut());
      assert.equal(preStatus.running, false);
      assert.equal(preStatus.httpPort, customPort);

      // Start background server without passing --port (must use persisted customPort)
      const startIo = createCaptureIo({ env, appDataDir: dataDir });
      assert.equal(await runCli(['start', '--json'], startIo), 0);
      const started = JSON.parse(startIo.getOut());
      assert.equal(started.running, true);
      assert.equal(started.httpPort, customPort);
      startedPid = started.pid;
      assert.ok(Number.isInteger(startedPid) && startedPid > 1);

      // Status reports running with PID, custom port, version, and updateStatus
      const statusIo = createCaptureIo({ env, appDataDir: dataDir });
      assert.equal(await runCli(['status', '--json'], statusIo), 0);
      const status = JSON.parse(statusIo.getOut());
      assert.equal(status.running, true);
      assert.equal(status.httpPort, customPort);
      assert.equal(status.pid, startedPid);
      assert.equal(typeof status.version, 'string');
      assert.ok(status.version.length > 0);
      assert.ok(status.updateStatus && typeof status.updateStatus === 'object');
      assert.equal(status.updateStatus.currentVersion, status.version);

      // Human-readable status prints Version and Update lines
      const humanStatusIo = createCaptureIo({ env, appDataDir: dataDir });
      assert.equal(await runCli(['status'], humanStatusIo), 0);
      const humanOut = humanStatusIo.getOut();
      assert.match(humanOut, /AirBridge server: running/);
      const versionMatch = humanOut.match(/Version:\s+v(\S+)/);
      assert.ok(versionMatch);
      assert.equal(versionMatch[1], status.version);
      assert.match(humanOut, /Update:\s+\S+/);

      // Restart server in-process via CLI
      const restartIo = createCaptureIo({ env, appDataDir: dataDir });
      assert.equal(await runCli(['restart', '--json'], restartIo), 0);
      const restarted = JSON.parse(restartIo.getOut());
      assert.equal(restarted.restarted, true);
      assert.equal(restarted.running, true);
      assert.equal(restarted.httpPort, customPort);

      // Stop server cleanly via CLI
      const stopIo = createCaptureIo({ env, appDataDir: dataDir });
      assert.equal(await runCli(['stop', '--json'], stopIo), 0);
      const stopped = JSON.parse(stopIo.getOut());
      assert.equal(stopped.stopped, true);
      assert.equal(stopped.httpPort, customPort);
      startedPid = null;

      // Post-stop status reports stopped
      const postStatusIo = createCaptureIo({ env, appDataDir: dataDir });
      assert.equal(await runCli(['status', '--json'], postStatusIo), 0);
      assert.equal(JSON.parse(postStatusIo.getOut()).running, false);
    } finally {
      if (startedPid) {
        try {
          process.kill(startedPid, 'SIGKILL');
        } catch {}
      }
    }
  });
});

describe('CLI lifecycle --host-alias remote guard and remote status output', () => {
  it('rejects start, stop, and restart for remote --host-alias with alias and URL without touching loopback', async () => {
    const cfgPath = path.join(TMP_ROOT, 'remote-lifecycle', 'hosts.json');
    upsertHostProfile(
      {
        alias: 'studio',
        baseUrl: 'http://192.168.1.20:5050',
        hostname: 'studio-mac.local',
      },
      { configPath: cfgPath },
    );

    for (const cmd of ['start', 'stop', 'restart']) {
      const io = createCaptureIo({ hostsConfigPath: cfgPath, env: {} });
      const code = await runCli([cmd, '--host-alias', 'studio'], io);
      assert.equal(code, 1);
      assert.match(io.getErr(), /studio/);
      assert.match(io.getErr(), /http:\/\/192\.168\.1\.20:5050/);
      assert.match(io.getErr(), /only supported from the host machine/i);
    }
  });

  it('hides Local URL and local stopped wording for remote status targets', async () => {
    const cfgPath = path.join(TMP_ROOT, 'remote-status', 'hosts.json');
    upsertHostProfile(
      {
        alias: 'studio',
        baseUrl: 'http://192.168.1.20:5050',
        hostname: 'studio-mac.local',
      },
      { configPath: cfgPath },
    );

    const runningIo = createCaptureIo({
      hostsConfigPath: cfgPath,
      env: {},
      probeImpl: async () => ({
        status: 'ready',
        info: {
          hostname: 'studio-mac.local',
          primaryIp: '192.168.1.20',
          allIps: ['192.168.1.20'],
          platform: 'darwin',
          port: 5050,
          url: 'http://192.168.1.20:5050',
          officeSecurity: { enabled: false },
          roomSettings: { roomName: 'Studio' },
        },
      }),
    });
    assert.equal(
      await runCli(['status', '--host-alias', 'studio'], runningIo),
      0,
    );
    assert.match(runningIo.getOut(), /Host Alias:\s+studio/);
    assert.match(
      runningIo.getOut(),
      /Target URL:\s+http:\/\/192\.168\.1\.20:5050/,
    );
    assert.match(
      runningIo.getOut(),
      /LAN URL:\s+http:\/\/192\.168\.1\.20:5050/,
    );
    assert.ok(!runningIo.getOut().includes('Local URL:'));

    const runningJsonIo = createCaptureIo({
      hostsConfigPath: cfgPath,
      env: {},
      probeImpl: async () => ({
        status: 'ready',
        info: {
          hostname: 'studio-mac.local',
          primaryIp: '192.168.1.20',
          allIps: ['192.168.1.20'],
          platform: 'darwin',
          port: 5050,
          url: 'http://192.168.1.20:5050',
          officeSecurity: { enabled: false },
          roomSettings: { roomName: 'Studio' },
        },
      }),
    });
    assert.equal(
      await runCli(
        ['status', '--host-alias', 'studio', '--json'],
        runningJsonIo,
      ),
      0,
    );
    const statusJson = JSON.parse(runningJsonIo.getOut());
    assert.equal(statusJson.isRemote, true);
    assert.equal(statusJson.localUrl, null);
    assert.equal(statusJson.hostAlias, 'studio');

    const unreachableIo = createCaptureIo({
      hostsConfigPath: cfgPath,
      env: {},
      probeImpl: async () => ({ status: 'timeout' }),
    });
    assert.equal(
      await runCli(['status', '--host-alias', 'studio'], unreachableIo),
      0,
    );
    assert.match(unreachableIo.getOut(), /timed out/);
    assert.match(unreachableIo.getOut(), /studio/);
    assert.ok(
      !unreachableIo.getOut().includes('stopped (configured HTTP port'),
    );
  });
});

function createValidAirBridgeInfo(port) {
  return {
    hostname: 'test-host.local',
    primaryIp: '127.0.0.1',
    allIps: ['127.0.0.1'],
    platform: 'linux',
    port,
    officeSecurity: { enabled: false },
    roomSettings: { roomName: 'Studio' },
  };
}

async function withMockHttpServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    return await fn({ baseUrl, port, server });
  } finally {
    await new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(resolve);
    });
  }
}

describe('serverControl HTTP probing', () => {
  it('returns ready when /api/info returns a valid AirBridge payload', async () => {
    await withMockHttpServer(
      (req, res) => {
        assert.equal(req.url, '/api/info');
        assert.equal(req.headers.accept, 'application/json');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(createValidAirBridgeInfo(req.socket.localPort)));
      },
      async ({ baseUrl }) => {
        const result = await probeAirBridge(baseUrl, 500);
        assert.equal(result.status, 'ready');
        assert.equal(result.info.hostname, 'test-host.local');
      },
    );
  });

  it('returns occupied for non-AirBridge JSON, non-200 status, invalid JSON, and oversized bodies', async () => {
    await withMockHttpServer(
      (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ service: 'not-airbridge' }));
      },
      async ({ baseUrl }) => {
        const result = await probeAirBridge(baseUrl, 500);
        assert.deepEqual(result, { status: 'occupied', statusCode: 200 });
      },
    );

    await withMockHttpServer(
      (_req, res) => {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(createValidAirBridgeInfo(5050)));
      },
      async ({ baseUrl }) => {
        const result = await probeAirBridge(baseUrl, 500);
        assert.deepEqual(result, { status: 'occupied', statusCode: 503 });
      },
    );

    await withMockHttpServer(
      (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{not-json');
      },
      async ({ baseUrl }) => {
        const result = await probeAirBridge(baseUrl, 500);
        assert.deepEqual(result, { status: 'occupied', statusCode: 200 });
      },
    );

    await withMockHttpServer(
      (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('x'.repeat(1024 * 1024 + 64));
      },
      async ({ baseUrl }) => {
        const result = await probeAirBridge(baseUrl, 500);
        assert.deepEqual(result, { status: 'occupied', statusCode: 200 });
      },
    );
  });

  it('returns error on invalid URL, unreachable on closed port, and timeout on stalling server', async () => {
    const invalid = await probeAirBridge('not a url', 500);
    assert.equal(invalid.status, 'error');
    assert.match(invalid.error, /Invalid server URL/);

    const closedPort = await getFreePort();
    const unreachable = await probeAirBridge(
      `http://127.0.0.1:${closedPort}`,
      500,
    );
    assert.equal(unreachable.status, 'unreachable');
    assert.ok(unreachable.error);
    assert.equal(unreachable.error.code, 'ECONNREFUSED');

    await withMockHttpServer(
      () => {
        // Intentionally stall without responding
      },
      async ({ baseUrl }) => {
        const timedOut = await probeAirBridge(baseUrl, 100);
        assert.equal(timedOut.status, 'timeout');
        assert.ok(timedOut.error instanceof Error);
        assert.match(timedOut.error.message, /timed out/i);
      },
    );
  });

  it('populates updateStatus and version in getServerStatus and falls back to null on update probe failures', async () => {
    // 1. Valid /api/update/status payload
    await withMockHttpServer(
      (req, res) => {
        if (req.url === '/api/info') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify(createValidAirBridgeInfo(req.socket.localPort)),
          );
          return;
        }
        if (req.url === '/api/update/status') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              currentVersion: ' 1.2.3 ',
              updateAvailable: false,
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      },
      async ({ port }) => {
        const status = await getServerStatus({
          host: '127.0.0.1',
          port,
          portExplicit: true,
          appDataDir: path.join(TMP_ROOT, 'probe-status-ok'),
        });
        assert.equal(status.running, true);
        assert.equal(status.status, 'ready');
        assert.equal(status.version, '1.2.3');
        assert.deepEqual(status.updateStatus, {
          currentVersion: ' 1.2.3 ',
          updateAvailable: false,
        });
      },
    );

    // 2. Non-200, invalid JSON, non-object JSON, and oversized /api/update/status all yield null
    const failureResponders = [
      (res) => {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ currentVersion: '1.2.3' }));
      },
      (res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{invalid');
      },
      (res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify('not-an-object'));
      },
      (res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('y'.repeat(1024 * 1024 + 64));
      },
    ];

    for (const respondUpdate of failureResponders) {
      await withMockHttpServer(
        (req, res) => {
          if (req.url === '/api/info') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify(createValidAirBridgeInfo(req.socket.localPort)),
            );
            return;
          }
          if (req.url === '/api/update/status') {
            respondUpdate(res);
            return;
          }
          res.writeHead(404);
          res.end();
        },
        async ({ port }) => {
          const status = await getServerStatus({
            host: '127.0.0.1',
            port,
            portExplicit: true,
            appDataDir: path.join(TMP_ROOT, 'probe-status-fail'),
          });
          assert.equal(status.running, true);
          assert.equal(status.status, 'ready');
          assert.equal(status.updateStatus, null);
          assert.equal(status.version, null);
        },
      );
    }

    // 3. Stalling /api/update/status times out and yields null without failing getServerStatus
    await withMockHttpServer(
      (req, res) => {
        if (req.url === '/api/info') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify(createValidAirBridgeInfo(req.socket.localPort)),
          );
          return;
        }
        if (req.url === '/api/update/status') {
          // Intentionally stall until timeout
          return;
        }
        res.writeHead(404);
        res.end();
      },
      async ({ port }) => {
        const status = await getServerStatus({
          host: '127.0.0.1',
          port,
          portExplicit: true,
          appDataDir: path.join(TMP_ROOT, 'probe-status-timeout'),
        });
        assert.equal(status.running, true);
        assert.equal(status.status, 'ready');
        assert.equal(status.updateStatus, null);
        assert.equal(status.version, null);
      },
    );
  });
});

describe('serverControl loopback probe hostToken fallback', () => {
  const VALID_TOKEN = '0123456789abcdef0123456789abcdef0123456789abcdef';

  it('stops a loopback server using probe.info.hostToken when host-token-<port>.json is missing', async () => {
    const emptyDataDir = path.join(TMP_ROOT, 'probe-fallback-stop');
    fs.mkdirSync(emptyDataDir, { recursive: true });

    let running = true;
    let receivedStopToken = null;
    const stopCalls = [];

    await withMockHttpServer(
      (req, res) => {
        if (req.url === '/api/info') {
          if (!running) {
            res.writeHead(503);
            res.end();
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              ...createValidAirBridgeInfo(req.socket.localPort),
              hostToken: VALID_TOKEN,
            }),
          );
          return;
        }
        if (req.url === '/api/network-settings/stop' && req.method === 'POST') {
          receivedStopToken = req.headers['x-airbridge-host-token'];
          stopCalls.push(receivedStopToken);
          if (receivedStopToken !== VALID_TOKEN) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Forbidden' }));
            return;
          }
          running = false;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, stopping: true }));
          return;
        }
        res.writeHead(404);
        res.end();
      },
      async ({ port, server }) => {
        const result = await stopServer({
          host: '127.0.0.1',
          port,
          portExplicit: true,
          appDataDir: emptyDataDir,
          probeImpl: async (baseUrl, timeoutMs, opts) => {
            if (!running) {
              server.close();
              return { status: 'unreachable' };
            }
            return probeAirBridge(baseUrl, timeoutMs, opts);
          },
        });
        assert.equal(result.stopped, true);
        assert.equal(result.wasRunning, true);
        assert.equal(result.httpPort, port);
        assert.equal(receivedStopToken, VALID_TOKEN);
        assert.equal(stopCalls.length, 1);
      },
    );
  });

  it('restarts a loopback server in-process using probe.info.hostToken when host-token-<port>.json is missing', async () => {
    const emptyDataDir = path.join(TMP_ROOT, 'probe-fallback-restart');
    fs.mkdirSync(emptyDataDir, { recursive: true });

    let receivedRestartToken = null;
    let restarted = false;

    await withMockHttpServer(
      (req, res) => {
        if (req.url === '/api/info') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              ...createValidAirBridgeInfo(req.socket.localPort),
              hostToken: VALID_TOKEN,
            }),
          );
          return;
        }
        if (
          req.url === '/api/network-settings/restart' &&
          req.method === 'POST'
        ) {
          receivedRestartToken = req.headers['x-airbridge-host-token'];
          if (receivedRestartToken !== VALID_TOKEN) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Forbidden' }));
            return;
          }
          restarted = true;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              success: true,
              restarting: true,
              targetRuntime: { httpPort: req.socket.localPort },
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      },
      async ({ port }) => {
        const result = await restartServer({
          host: '127.0.0.1',
          port,
          portExplicit: true,
          appDataDir: emptyDataDir,
        });
        assert.equal(restarted, true);
        assert.equal(receivedRestartToken, VALID_TOKEN);
        assert.equal(result.restarted, true);
        assert.equal(result.inProcess, true);
        assert.equal(result.running, true);
        assert.equal(result.httpPort, port);
      },
    );
  });

  it('ignores malformed probe hostToken and throws an actionable error when no valid token or PID is available', async () => {
    const emptyDataDir = path.join(TMP_ROOT, 'probe-fallback-invalid');
    fs.mkdirSync(emptyDataDir, { recursive: true });

    let stopEndpointCalled = false;

    await withMockHttpServer(
      (req, res) => {
        if (req.url === '/api/info') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              ...createValidAirBridgeInfo(req.socket.localPort),
              hostToken: 'not-a-valid-hex-token!',
            }),
          );
          return;
        }
        if (req.url === '/api/network-settings/stop') {
          stopEndpointCalled = true;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true }));
          return;
        }
        res.writeHead(404);
        res.end();
      },
      async ({ port }) => {
        await assert.rejects(
          () =>
            stopServer({
              host: '127.0.0.1',
              port,
              portExplicit: true,
              appDataDir: emptyDataDir,
            }),
          (err) => {
            assert.match(err.message, /Unable to stop AirBridge server/);
            assert.match(err.message, /verify the target port/i);
            assert.match(err.message, /stop the AirBridge process manually/i);
            return true;
          },
        );
        assert.equal(stopEndpointCalled, false);
      },
    );
  });
});

describe('ensureServerRunning standalone SEA auto-start', () => {
  function createMockChild(pid = 42424) {
    return {
      pid,
      on() {},
      unref() {},
    };
  }

  it('spawns process.execPath with --hidden in standalone mode without requiring server/index.js on disk', async () => {
    const missingProjectRoot = path.join(TMP_ROOT, 'no-server-dir-here');
    const spawnCalls = [];
    let probeCount = 0;

    const result = await ensureServerRunning({
      baseUrl: 'http://127.0.0.1:5055',
      host: '127.0.0.1',
      port: 5055,
      autoStart: true,
      projectRoot: missingProjectRoot,
      isStandalone: true,
      env: { PATH: process.env.PATH || '' },
      probeImpl: async () => {
        probeCount += 1;
        if (probeCount === 1) {
          return { status: 'unreachable' };
        }
        return { status: 'ready', info: { port: 5055 } };
      },
      spawnImpl: (cmd, args, opts) => {
        spawnCalls.push({ cmd, args, opts });
        return createMockChild(42424);
      },
    });

    assert.equal(result.started, true);
    assert.equal(result.pid, 42424);
    assert.equal(spawnCalls.length, 1);
    assert.equal(spawnCalls[0].cmd, process.execPath);
    assert.deepEqual(spawnCalls[0].args, ['--hidden']);
    assert.equal(spawnCalls[0].opts.detached, true);
    assert.equal(spawnCalls[0].opts.stdio, 'ignore');
    assert.equal(spawnCalls[0].opts.windowsHide, true);
    assert.equal(spawnCalls[0].opts.cwd, undefined);
    assert.equal(spawnCalls[0].opts.env.AUTO_OPEN, 'false');
    assert.equal(spawnCalls[0].opts.env.PORT, '5055');
  });

  it('preserves extra serverArgs without duplicating --hidden in standalone mode', async () => {
    const spawnCalls = [];

    for (const serverArgs of [['--no-tray'], ['--hidden', '--no-tray']]) {
      let probeCount = 0;
      await ensureServerRunning({
        baseUrl: 'http://127.0.0.1:5056',
        host: '127.0.0.1',
        port: 5056,
        autoStart: true,
        projectRoot: path.join(TMP_ROOT, 'nonexistent-root'),
        nodePath: '/usr/local/bin/airbridge',
        serverArgs,
        isStandalone: true,
        probeImpl: async () => {
          probeCount += 1;
          return probeCount === 1
            ? { status: 'unreachable' }
            : { status: 'ready', info: { port: 5056 } };
        },
        spawnImpl: (cmd, args, opts) => {
          spawnCalls.push({ cmd, args, opts });
          return createMockChild(52525);
        },
      });
    }

    assert.equal(spawnCalls.length, 2);
    assert.equal(spawnCalls[0].cmd, '/usr/local/bin/airbridge');
    assert.deepEqual(spawnCalls[0].args, ['--hidden', '--no-tray']);
    assert.deepEqual(spawnCalls[1].args, ['--hidden', '--no-tray']);
  });

  it('still requires server/index.js on disk when not running in standalone SEA mode', async () => {
    const missingProjectRoot = path.join(TMP_ROOT, 'missing-server-entry');
    await assert.rejects(
      () =>
        ensureServerRunning({
          baseUrl: 'http://127.0.0.1:5057',
          host: '127.0.0.1',
          port: 5057,
          autoStart: true,
          projectRoot: missingProjectRoot,
          isStandalone: false,
          probeImpl: async () => ({ status: 'unreachable' }),
        }),
      /Unable to locate AirBridge server entrypoint/,
    );
  });
});
