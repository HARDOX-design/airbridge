'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const { parseArgs } = require('../lib/args');
const { runCli } = require('../airbridge');
const { upsertHostProfile } = require('../lib/hostProfiles');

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
