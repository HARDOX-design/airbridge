'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { spawn, spawnSync } = require('node:child_process');

const {
  parseServerCliFlags,
  shouldEnableTray,
  buildTrayMenuModel,
  createTrayController,
} = require('../lib/trayController');
const {
  writeHostRuntimeToken,
  readHostRuntimeToken,
  removeHostRuntimeToken,
} = require('../security/hostRuntimeToken');

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-tray-test-'));

after(() => {
  try {
    fs.rmSync(TMP_ROOT, { recursive: true, force: true });
  } catch {}
});

function createFakeTrayProcess() {
  const proc = new EventEmitter();
  proc.stdin = new PassThrough();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.killed = false;
  proc.killSignals = [];
  proc.receivedCommands = [];

  let stdinBuf = '';
  proc.stdin.on('data', (chunk) => {
    stdinBuf += chunk.toString('utf8');
    let idx = stdinBuf.indexOf('\n');
    while (idx !== -1) {
      const line = stdinBuf.slice(0, idx).trim();
      stdinBuf = stdinBuf.slice(idx + 1);
      idx = stdinBuf.indexOf('\n');
      if (line) {
        try {
          proc.receivedCommands.push(JSON.parse(line));
        } catch {}
      }
    }
  });

  proc.kill = (signal = 'SIGTERM') => {
    proc.killed = true;
    proc.killSignals.push(signal);
    return true;
  };

  proc.emitEvent = (obj) => {
    proc.stdout.write(`${JSON.stringify(obj)}\n`);
  };

  return proc;
}

describe('trayController CLI flags and headless detection', () => {
  it('parses --hidden, --no-tray, and env overrides accurately', () => {
    assert.deepEqual(parseServerCliFlags([], {}), {
      hidden: false,
      noTray: false,
      autoOpenDisabled: false,
    });
    assert.deepEqual(parseServerCliFlags(['--hidden'], {}), {
      hidden: true,
      noTray: false,
      autoOpenDisabled: true,
    });
    assert.deepEqual(parseServerCliFlags(['--no-tray'], {}), {
      hidden: false,
      noTray: true,
      autoOpenDisabled: false,
    });
    assert.deepEqual(
      parseServerCliFlags([], {
        AIRBRIDGE_HIDDEN: '1',
        AIRBRIDGE_NO_TRAY: '1',
      }),
      {
        hidden: true,
        noTray: true,
        autoOpenDisabled: true,
      },
    );
    assert.deepEqual(parseServerCliFlags([], { AUTO_OPEN: 'false' }), {
      hidden: false,
      noTray: false,
      autoOpenDisabled: true,
    });
  });

  it('skips tray cleanly on --no-tray, AIRBRIDGE_NO_TRAY=1, and headless Linux', () => {
    assert.deepEqual(
      shouldEnableTray({ platform: 'darwin', env: {}, argv: ['--no-tray'] }),
      { enabled: false, reason: 'disabled_by_flag' },
    );
    assert.deepEqual(
      shouldEnableTray({
        platform: 'win32',
        env: { AIRBRIDGE_NO_TRAY: '1' },
        argv: [],
      }),
      { enabled: false, reason: 'disabled_by_env' },
    );
    assert.deepEqual(
      shouldEnableTray({ platform: 'linux', env: {}, argv: [] }),
      { enabled: false, reason: 'headless_linux' },
    );
    assert.deepEqual(
      shouldEnableTray({
        platform: 'linux',
        env: { DISPLAY: ':0' },
        argv: [],
      }),
      { enabled: true, reason: null },
    );
    assert.deepEqual(
      shouldEnableTray({
        platform: 'linux',
        env: { WAYLAND_DISPLAY: 'wayland-0' },
        argv: [],
      }),
      { enabled: true, reason: null },
    );
    assert.deepEqual(
      shouldEnableTray({ platform: 'darwin', env: {}, argv: [] }),
      { enabled: true, reason: null },
    );
    assert.deepEqual(
      shouldEnableTray({ platform: 'win32', env: {}, argv: [] }),
      { enabled: true, reason: null },
    );
  });
});

describe('buildTrayMenuModel', () => {
  it('displays status, LAN URL, HTTPS URL, peer count, and hides room PIN from tooltip and labels', () => {
    const model = buildTrayMenuModel({
      info: {
        port: 5050,
        url: 'http://192.168.1.42:5050',
        httpsUrl: 'https://192.168.1.42:5443',
        connectedCount: 3,
        officeSecurity: {
          enabled: true,
          pin: '847291',
        },
      },
      autostartEnabled: true,
      restarting: false,
    });

    assert.match(model.tooltip, /Running/);
    assert.match(model.tooltip, /http:\/\/192\.168\.1\.42:5050/);
    assert.match(model.tooltip, /3 peers/);
    assert.equal(model.tooltip.includes('847291'), false);

    const labels = model.items.map((item) => item.label || '');
    for (const label of labels) {
      assert.equal(label.includes('847291'), false);
    }

    assert.ok(labels.includes('AirBridge Running'));
    assert.ok(labels.includes('LAN: http://192.168.1.42:5050'));
    assert.ok(labels.includes('HTTPS: https://192.168.1.42:5443'));
    assert.ok(labels.includes('Connected Peers: 3'));
    assert.ok(labels.includes('Open AirBridge'));
    assert.ok(labels.includes('Copy LAN URL'));
    assert.ok(labels.includes('Copy Room PIN'));

    const autostartItem = model.items.find((i) => i.id === 'toggle_autostart');
    assert.equal(autostartItem.type, 'checkbox');
    assert.equal(autostartItem.checked, true);
  });

  it('omits HTTPS URL and Copy Room PIN when disabled', () => {
    const model = buildTrayMenuModel({
      info: {
        port: 5050,
        url: 'http://192.168.1.42:5050',
        connectedCount: 0,
        officeSecurity: { enabled: false },
      },
      autostartEnabled: false,
    });

    const ids = model.items.map((i) => i.id).filter(Boolean);
    assert.equal(ids.includes('https_url_info'), false);
    assert.equal(ids.includes('copy_room_pin'), false);
  });
});

describe('hostRuntimeToken readHostRuntimeToken', () => {
  it('writes, reads, and removes the per-port runtime token file', () => {
    const dataDir = path.join(TMP_ROOT, 'token-roundtrip');
    writeHostRuntimeToken({
      appDataDir: dataDir,
      port: 5123,
      token: 'secret-host-token-abc',
      pid: process.pid,
    });

    const loaded = readHostRuntimeToken({ appDataDir: dataDir, port: 5123 });
    assert.ok(loaded);
    assert.equal(loaded.token, 'secret-host-token-abc');
    assert.equal(loaded.port, 5123);

    removeHostRuntimeToken({
      appDataDir: dataDir,
      port: 5123,
      pid: process.pid,
    });
    assert.equal(
      readHostRuntimeToken({ appDataDir: dataDir, port: 5123 }),
      null,
    );
  });

  it('returns null on missing files or malformed JSON and preserves defaults in readHostRuntimeToken', () => {
    const dataDir = path.join(TMP_ROOT, 'token-edge-cases');
    fs.mkdirSync(dataDir, { recursive: true });

    // Missing file
    assert.equal(
      readHostRuntimeToken({ appDataDir: dataDir, port: 5124 }),
      null,
    );

    // Malformed JSON
    const malformedPath = path.join(dataDir, 'host-token-5125.json');
    fs.writeFileSync(malformedPath, '{not valid json', 'utf8');
    assert.equal(
      readHostRuntimeToken({ appDataDir: dataDir, port: 5125 }),
      null,
    );

    // Empty token
    const emptyTokenPath = path.join(dataDir, 'host-token-5126.json');
    fs.writeFileSync(
      emptyTokenPath,
      JSON.stringify({ token: '', port: 5126, pid: process.pid }),
      'utf8',
    );
    assert.equal(
      readHostRuntimeToken({ appDataDir: dataDir, port: 5126 }),
      null,
    );

    // Missing port and updatedAt fall back to input port and null
    const minimalPath = path.join(dataDir, 'host-token-5127.json');
    fs.writeFileSync(
      minimalPath,
      JSON.stringify({ token: 'non-hex-token-ok' }),
      'utf8',
    );
    assert.deepEqual(
      readHostRuntimeToken({ appDataDir: dataDir, port: 5127 }),
      {
        token: 'non-hex-token-ok',
        port: 5127,
        pid: null,
        updatedAt: null,
        filePath: minimalPath,
      },
    );
  });

  it('handles missing files, PID mismatch, and malformed JSON in removeHostRuntimeToken', () => {
    const dataDir = path.join(TMP_ROOT, 'token-remove-edge-cases');
    fs.mkdirSync(dataDir, { recursive: true });

    // Missing file returns false (ENOENT)
    assert.equal(
      removeHostRuntimeToken({
        appDataDir: dataDir,
        port: 5128,
        pid: process.pid,
      }),
      false,
    );

    // Mismatched PID returns false and keeps the file
    const pidPath = writeHostRuntimeToken({
      appDataDir: dataDir,
      port: 5129,
      token: 'secret-host-token-pid',
      pid: process.pid + 1,
    });
    assert.equal(
      removeHostRuntimeToken({
        appDataDir: dataDir,
        port: 5129,
        pid: process.pid,
      }),
      false,
    );
    assert.equal(fs.existsSync(pidPath), true);

    // Malformed JSON still unlinks the file and returns true
    const malformedPath = path.join(dataDir, 'host-token-5130.json');
    fs.writeFileSync(malformedPath, '{corrupted', 'utf8');
    assert.equal(
      removeHostRuntimeToken({
        appDataDir: dataDir,
        port: 5130,
        pid: process.pid,
      }),
      true,
    );
    assert.equal(fs.existsSync(malformedPath), false);
  });
});

describe('createTrayController IPC and authenticated local API actions', () => {
  it('polls /api/info and executes all tray actions using host-token-<port>.json', async () => {
    const dataDir = path.join(TMP_ROOT, 'controller-api');
    const hostToken = 'host-token-xyz-999';
    let autostartState = false;
    let restartCalls = 0;
    let stopCalls = 0;

    const server = http.createServer((req, res) => {
      const providedToken = req.headers['x-airbridge-host-token'];
      if (req.url === '/api/info' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            port: server.address().port,
            url: `http://192.168.1.77:${server.address().port}`,
            httpsUrl: 'https://192.168.1.77:5443',
            connectedCount: 2,
            officeSecurity: {
              enabled: true,
              pin: providedToken === hostToken ? '654321' : undefined,
            },
          }),
        );
        return;
      }

      if (providedToken !== hostToken) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Forbidden' }));
        return;
      }

      if (
        req.url === '/api/network-settings/autostart' &&
        req.method === 'GET'
      ) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ enabled: autostartState, supported: true }));
        return;
      }

      if (
        req.url === '/api/network-settings/autostart' &&
        req.method === 'POST'
      ) {
        let raw = '';
        req.on('data', (c) => {
          raw += c;
        });
        req.on('end', () => {
          const parsed = JSON.parse(raw || '{}');
          autostartState = Boolean(parsed.enabled);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, enabled: autostartState }));
        });
        return;
      }

      if (
        req.url === '/api/network-settings/restart' &&
        req.method === 'POST'
      ) {
        restartCalls += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            success: true,
            restarting: true,
            targetRuntime: { httpPort: server.address().port },
          }),
        );
        return;
      }

      if (req.url === '/api/network-settings/stop' && req.method === 'POST') {
        stopCalls += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, stopping: true }));
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    writeHostRuntimeToken({
      appDataDir: dataDir,
      port,
      token: hostToken,
      pid: process.pid,
    });

    const fakeProc = createFakeTrayProcess();
    const openedUrls = [];
    const copiedTexts = [];
    const warnings = [];

    const controller = createTrayController({
      getPort: () => port,
      appDataDir: dataDir,
      platform: 'darwin',
      env: {},
      argv: [],
      pollIntervalMs: 0,
      helperPath: '/fake/airbridge-tray',
      spawnImpl: () => fakeProc,
      openUrlImpl: (url) => openedUrls.push(url),
      writeClipboardImpl: (text) => {
        copiedTexts.push(text);
        return true;
      },
      logger: { warn: (msg) => warnings.push(msg) },
    });

    try {
      const startResult = controller.start();
      assert.equal(startResult.started, true);

      fakeProc.emitEvent({ type: 'ready', backend: 'nsstatusbar' });
      await controller.refresh();

      assert.equal(controller.isReady(), true);
      assert.ok(fakeProc.receivedCommands.length >= 1);
      const lastUpdate =
        fakeProc.receivedCommands[fakeProc.receivedCommands.length - 1];
      assert.equal(lastUpdate.type, 'update');
      assert.match(lastUpdate.tooltip, /192\.168\.1\.77/);
      assert.equal(lastUpdate.tooltip.includes('654321'), false);

      await controller.handleAction('open_dashboard');
      assert.deepEqual(openedUrls, [`http://localhost:${port}`]);

      await controller.handleAction('copy_lan_url');
      assert.equal(copiedTexts[0], `http://192.168.1.77:${port}`);

      await controller.handleAction('copy_room_pin');
      assert.equal(copiedTexts[1], '654321');

      await controller.handleAction('toggle_autostart');
      assert.equal(autostartState, true);

      await controller.handleAction('restart_server');
      assert.equal(restartCalls, 1);

      await controller.handleAction('quit_airbridge');
      assert.equal(stopCalls, 1);

      controller.stop();
      assert.equal(controller.isRunning(), false);
      assert.ok(
        fakeProc.receivedCommands.some((cmd) => cmd.type === 'quit'),
        'Expected quit command sent to tray helper',
      );
      assert.deepEqual(fakeProc.killSignals, ['SIGTERM']);
      assert.equal(warnings.length, 0);
    } finally {
      controller.stop();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('logs at most one warning on missing helper, unavailable protocol, or crash without failing', () => {
    const warnings1 = [];
    const missingCtrl = createTrayController({
      platform: 'darwin',
      env: {},
      argv: [],
      projectRoot: path.join(TMP_ROOT, 'empty-root'),
      logger: { warn: (msg) => warnings1.push(msg) },
    });
    const res1 = missingCtrl.start();
    assert.equal(res1.started, false);
    assert.equal(res1.reason, 'helper_not_found');
    assert.equal(warnings1.length, 1);

    const warnings2 = [];
    const fakeProc = createFakeTrayProcess();
    const crashCtrl = createTrayController({
      platform: 'linux',
      env: { DISPLAY: ':0' },
      argv: [],
      pollIntervalMs: 0,
      helperPath: '/fake/airbridge-tray',
      spawnImpl: () => fakeProc,
      logger: { warn: (msg) => warnings2.push(msg) },
    });
    assert.equal(crashCtrl.start().started, true);
    fakeProc.emitEvent({ type: 'unavailable', reason: 'No tray daemon' });
    fakeProc.emit('exit', 1, null);
    assert.equal(warnings2.length, 1);
    assert.equal(crashCtrl.isRunning(), false);
  });
});

describe('native Linux tray helper build and headless smoke test', () => {
  it(
    'compiles a lightweight binary and exits cleanly without DISPLAY/WAYLAND_DISPLAY',
    { skip: process.platform !== 'linux' },
    () => {
      const repoRoot = path.resolve(__dirname, '../..');
      const buildScript = path.join(
        repoRoot,
        'tools',
        'tray-helper',
        'build.mjs',
      );
      const outBin = path.join(TMP_ROOT, 'airbridge-tray-linux-smoke');

      const buildRes = spawnSync(
        process.execPath,
        [buildScript, '--target', 'linux-x64', '--out', outBin],
        { encoding: 'utf8' },
      );
      assert.equal(buildRes.status, 0, buildRes.stderr || buildRes.stdout);

      const sizeBytes = fs.statSync(outBin).size;
      assert.ok(
        sizeBytes > 0 && sizeBytes < 256 * 1024,
        `Expected lightweight tray helper (<256 KB), got ${sizeBytes} bytes`,
      );

      const headlessEnv = { ...process.env };
      delete headlessEnv.DISPLAY;
      delete headlessEnv.WAYLAND_DISPLAY;
      const runRes = spawnSync(outBin, [], {
        env: headlessEnv,
        encoding: 'utf8',
        timeout: 5000,
      });
      assert.equal(runRes.status, 0, runRes.stderr);
      const parsed = JSON.parse(runRes.stdout.trim());
      assert.equal(parsed.type, 'unavailable');
    },
  );
});

describe('duplicate instance detection with --hidden', () => {
  it('exits 0 cleanly when an existing AirBridge instance is already running on the target port', async () => {
    const fakeExisting = http.createServer((req, res) => {
      if (req.url === '/api/info') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            primaryIp: '127.0.0.1',
            url: `http://127.0.0.1:${fakeExisting.address().port}`,
            downloadsDir: TMP_ROOT,
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise((resolve) => fakeExisting.listen(0, '0.0.0.0', resolve));
    const port = fakeExisting.address().port;

    try {
      const serverEntry = path.resolve(__dirname, '../index.js');
      const childRes = await new Promise((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [serverEntry, '--hidden', '--no-tray'],
          {
            env: {
              ...process.env,
              PORT: String(port),
              DISABLE_HTTPS: '1',
              AIRBRIDGE_DATA_DIR: path.join(TMP_ROOT, 'dup-data'),
              AIRBRIDGE_UPLOADS_DIR: path.join(TMP_ROOT, 'dup-uploads'),
              AIRBRIDGE_DISABLE_CLIPBOARD_POLL: '1',
            },
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );
        let stdout = '';
        let stderr = '';
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          reject(new Error('Timed out waiting for duplicate server process'));
        }, 10000);
        child.stdout.on('data', (chunk) => {
          stdout += chunk.toString('utf8');
        });
        child.stderr.on('data', (chunk) => {
          stderr += chunk.toString('utf8');
        });
        child.on('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
        child.on('close', (status) => {
          clearTimeout(timer);
          resolve({ status, stdout, stderr });
        });
      });
      assert.equal(childRes.status, 0, childRes.stderr || childRes.stdout);
      assert.match(childRes.stdout, /ALREADY running/i);
      assert.doesNotMatch(
        childRes.stdout,
        /Opening AirBridge in your browser/i,
      );
    } finally {
      fakeExisting.closeAllConnections?.();
      await new Promise((resolve) => fakeExisting.close(resolve));
    }
  });
});

describe('createTrayController event-driven in-process updates and coalescing', () => {
  it('uses in-process snapshot without HTTP polling or disk token reads and updates immediately on state changes', async () => {
    let httpCalls = 0;
    let tokenReads = 0;
    let autostartChecks = 0;
    let snapshotCalls = 0;

    const state = {
      port: 5050,
      url: 'http://192.168.1.42:5050',
      httpsUrl: 'https://192.168.1.42:5443',
      connectedCount: 0,
      officeSecurity: { enabled: false, pin: '774411' },
    };

    const fakeProc = createFakeTrayProcess();
    const copiedTexts = [];

    const controller = createTrayController({
      getPort: () => state.port,
      appDataDir: path.join(TMP_ROOT, 'inproc-unused'),
      platform: 'darwin',
      env: {},
      argv: [],
      refreshDebounceMs: 15,
      fallbackPollIntervalMs: 60000,
      helperPath: '/fake/airbridge-tray',
      spawnImpl: () => fakeProc,
      getStateSnapshot: () => {
        snapshotCalls += 1;
        return {
          port: state.port,
          url: state.url,
          httpsUrl: state.httpsUrl,
          connectedCount: state.connectedCount,
          officeSecurity: { ...state.officeSecurity },
        };
      },
      getAutostartStatus: async () => {
        autostartChecks += 1;
        return { enabled: false, supported: true };
      },
      getHostToken: () => 'in-memory-host-token',
      requestLocalApi: async () => {
        httpCalls += 1;
        throw new Error('Unexpected HTTP poll in in-process mode');
      },
      readHostTokenImpl: () => {
        tokenReads += 1;
        throw new Error('Unexpected sync disk token read in in-process mode');
      },
      writeClipboardImpl: (text) => {
        copiedTexts.push(text);
        return true;
      },
    });

    try {
      const startRes = controller.start();
      assert.equal(startRes.started, true);
      await new Promise((resolve) => setTimeout(resolve, 30));

      assert.equal(httpCalls, 0);
      assert.equal(tokenReads, 0);
      assert.equal(autostartChecks, 1);
      assert.equal(snapshotCalls, 1);
      assert.equal(fakeProc.receivedCommands.length, 1);
      assert.match(fakeProc.receivedCommands[0].tooltip, /0 peers/);

      // Peer connects
      const peerStart = Date.now();
      state.connectedCount = 2;
      controller.scheduleRefresh();
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.ok(Date.now() - peerStart < 250);
      let latest =
        fakeProc.receivedCommands[fakeProc.receivedCommands.length - 1];
      assert.match(latest.tooltip, /2 peers/);
      assert.equal(autostartChecks, 1, 'Autostart should not be re-polled');

      // Office security enabled
      state.officeSecurity = { enabled: true, pin: '774411' };
      controller.scheduleRefresh();
      await new Promise((resolve) => setTimeout(resolve, 40));
      latest = fakeProc.receivedCommands[fakeProc.receivedCommands.length - 1];
      assert.ok(
        latest.items.some((item) => item.id === 'copy_room_pin'),
        'Expected Copy Room PIN menu item after enabling office security',
      );
      assert.equal(latest.tooltip.includes('774411'), false);
      for (const item of latest.items) {
        assert.equal(String(item.label || '').includes('774411'), false);
      }

      // Copy room PIN in-process without HTTP or disk token read
      await controller.handleAction('copy_room_pin');
      assert.equal(copiedTexts[0], '774411');

      // Autostart toggled via server notification (no filesystem check)
      controller.setAutostartEnabled(true);
      await new Promise((resolve) => setTimeout(resolve, 40));
      latest = fakeProc.receivedCommands[fakeProc.receivedCommands.length - 1];
      const autostartItem = latest.items.find(
        (item) => item.id === 'toggle_autostart',
      );
      assert.equal(autostartItem.checked, true);
      assert.equal(autostartChecks, 1);

      // Port rebind updates menu immediately
      state.port = 5060;
      state.url = 'http://192.168.1.42:5060';
      controller.updatePort(5060);
      await new Promise((resolve) => setTimeout(resolve, 30));
      latest = fakeProc.receivedCommands[fakeProc.receivedCommands.length - 1];
      assert.match(latest.tooltip, /192\.168\.1\.42:5060/);

      // Idle check: zero HTTP requests and zero disk token reads
      assert.equal(httpCalls, 0);
      assert.equal(tokenReads, 0);
    } finally {
      controller.stop();
    }
  });

  it('coalesces 50 rapid state notifications with at most 1 refresh in flight at a time', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    let totalExecutions = 0;
    let peerCount = 0;

    const fakeProc = createFakeTrayProcess();

    const controller = createTrayController({
      getPort: () => 5050,
      platform: 'darwin',
      env: {},
      argv: [],
      fallbackPollIntervalMs: 0,
      refreshDebounceMs: 20,
      helperPath: '/fake/airbridge-tray',
      spawnImpl: () => fakeProc,
      getStateSnapshot: async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        totalExecutions += 1;
        await new Promise((resolve) => setTimeout(resolve, 25));
        const currentPeers = peerCount;
        inFlight -= 1;
        return {
          port: 5050,
          url: 'http://192.168.1.50:5050',
          connectedCount: currentPeers,
          officeSecurity: { enabled: false },
        };
      },
    });

    try {
      assert.equal(controller.start().started, true);
      await new Promise((resolve) => setTimeout(resolve, 40));

      const executionsBeforeBurst = totalExecutions;
      for (let i = 1; i <= 50; i += 1) {
        peerCount = i;
        controller.scheduleRefresh();
      }

      // Wait for debounce + single async refresh pass
      await new Promise((resolve) => setTimeout(resolve, 100));

      assert.equal(maxInFlight, 1, 'Expected at most 1 refresh in flight');
      assert.equal(
        totalExecutions - executionsBeforeBurst,
        1,
        'Expected 50 rapid notifications to coalesce into 1 refresh pass',
      );
      const latest =
        fakeProc.receivedCommands[fakeProc.receivedCommands.length - 1];
      assert.match(latest.tooltip, /50 peers/);

      // Also verify concurrent direct refresh() calls never overlap
      peerCount = 51;
      const p1 = controller.refresh();
      peerCount = 52;
      const p2 = controller.refresh();
      peerCount = 53;
      const p3 = controller.refresh();
      await Promise.all([p1, p2, p3]);

      assert.equal(maxInFlight, 1);
      const afterDirect =
        fakeProc.receivedCommands[fakeProc.receivedCommands.length - 1];
      assert.match(afterDirect.tooltip, /53 peers/);
    } finally {
      controller.stop();
    }
  });

  it('reflects external LAN IP changes on low-frequency fallback timer and immediately on copy_lan_url', async () => {
    let currentIp = '192.168.1.10';
    const copiedTexts = [];
    const fakeProc = createFakeTrayProcess();

    const controller = createTrayController({
      getPort: () => 5050,
      platform: 'darwin',
      env: {},
      argv: [],
      fallbackPollIntervalMs: 60,
      refreshDebounceMs: 10,
      helperPath: '/fake/airbridge-tray',
      spawnImpl: () => fakeProc,
      getStateSnapshot: () => ({
        port: 5050,
        url: `http://${currentIp}:5050`,
        connectedCount: 1,
        officeSecurity: { enabled: false },
      }),
      writeClipboardImpl: (text) => {
        copiedTexts.push(text);
        return true;
      },
    });

    try {
      assert.equal(controller.start().started, true);
      await new Promise((resolve) => setTimeout(resolve, 25));
      assert.match(
        fakeProc.receivedCommands[fakeProc.receivedCommands.length - 1].tooltip,
        /192\.168\.1\.10:5050/,
      );

      // External DHCP IP change picked up by fallback timer
      currentIp = '10.0.0.88';
      await new Promise((resolve) => setTimeout(resolve, 90));
      assert.match(
        fakeProc.receivedCommands[fakeProc.receivedCommands.length - 1].tooltip,
        /10\.0\.0\.88:5050/,
      );

      // Immediate pickup on copy_lan_url without waiting for timer
      currentIp = '172.16.4.20';
      await controller.handleAction('copy_lan_url');
      assert.equal(copiedTexts[0], 'http://172.16.4.20:5050');
      assert.match(
        fakeProc.receivedCommands[fakeProc.receivedCommands.length - 1].tooltip,
        /172\.16\.4\.20:5050/,
      );
    } finally {
      controller.stop();
    }
  });

  it('notifies callbacks from networkSettings autostart and office configure routes', async () => {
    const express = require('express');
    const {
      createNetworkSettingsRouter,
    } = require('../routes/networkSettings');
    const { createOfficeRouter } = require('../routes/office');
    const { BOOT_HOST_SECRET } = require('../middleware/auth');

    const autostartEvents = [];
    const officeSecurityEvents = [];
    const mockState = {
      networkSettings: {},
      officeSecurity: { enabled: false, pin: '123456', requireApproval: false },
      approvedDevices: [],
      pendingApprovalRequests: [],
    };
    const mockStateStore = {
      getState: () => mockState,
      save: async () => {},
    };

    const app = express();
    app.use(express.json());
    app.use(
      '/api',
      createNetworkSettingsRouter({
        stateStore: mockStateStore,
        getNetworkIps: () => ({
          primaryIp: '192.168.1.42',
          allIps: ['192.168.1.42'],
          allIgnored: false,
        }),
        getHttpPort: () => 5050,
        getHttpsPort: () => null,
        broadcast: () => {},
        serverLifecycle: {},
        autostart: {
          getAutostartStatus: async () => ({
            enabled: false,
            supported: true,
            platform: 'darwin',
            method: 'launchd',
          }),
          enableAutostart: async () => ({
            enabled: true,
            supported: true,
            platform: 'darwin',
            method: 'launchd',
          }),
          disableAutostart: async () => ({
            enabled: false,
            supported: true,
            platform: 'darwin',
            method: 'launchd',
          }),
        },
        onAutostartUpdated: (enabled) => autostartEvents.push(enabled),
      }),
    );
    app.use(
      '/api/office',
      createOfficeRouter({
        stateStore: mockStateStore,
        broadcast: () => {},
        isRoomFullForDevice: () => ({ full: false }),
        kickDeviceById: () => {},
        getCertInfo: () => null,
        getUniqueDevices: () => [],
        getLiveDeviceById: () => null,
        getRoomDirectoryWithStatus: () => [],
        broadcastDevicesList: () => {},
        onOfficeSecurityUpdated: (sec) =>
          officeSecurityEvents.push({ enabled: sec.enabled }),
      }),
    );

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    try {
      const autoRes = await fetch(
        `http://127.0.0.1:${port}/api/network-settings/autostart`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({ enabled: true }),
        },
      );
      assert.equal(autoRes.status, 200);
      assert.deepEqual(autostartEvents, [true]);

      const secRes = await fetch(
        `http://127.0.0.1:${port}/api/office/configure`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({ enabled: true }),
        },
      );
      assert.equal(secRes.status, 200);
      assert.deepEqual(officeSecurityEvents, [{ enabled: true }]);
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
