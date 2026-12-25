'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { parseArgs, getHelpText } = require('../lib/args');
const { resolveConfiguredPort } = require('../lib/portConfig');
const { installService, uninstallService } = require('../lib/serviceControl');
const { runCli } = require('../airbridge');

const REPO_ROOT = path.resolve(__dirname, '../..');
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-service-'));

after(() => {
  try {
    fs.rmSync(TMP_ROOT, { recursive: true, force: true });
  } catch {}
});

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

describe('service CLI argument parsing', () => {
  it('parses install, uninstall, and port actions (case-insensitively)', () => {
    for (const action of ['install', 'uninstall', 'port']) {
      const parsed = parseArgs(['service', action], {});
      assert.equal(parsed.command, 'service');
      assert.equal(parsed.serviceAction, action);
      assert.equal(parsed.contextMenu, true);
    }

    const upper = parseArgs(
      ['service', 'INSTALL', '--no-context-menu', '--json'],
      {},
    );
    assert.equal(upper.command, 'service');
    assert.equal(upper.serviceAction, 'install');
    assert.equal(upper.contextMenu, false);
    assert.equal(upper.json, true);
  });

  it('allows --help and --version with service without requiring an action', () => {
    const helpParsed = parseArgs(['service', '--help'], {});
    assert.equal(helpParsed.command, 'service');
    assert.equal(helpParsed.help, true);

    const versionParsed = parseArgs(['service', '--version'], {});
    assert.equal(versionParsed.command, 'service');
    assert.equal(versionParsed.version, true);
  });

  it('throws on missing, invalid, or extra arguments', () => {
    assert.throws(
      () => parseArgs(['service'], {}),
      /Missing action for service.*install, uninstall, port/,
    );
    assert.throws(
      () => parseArgs(['service', 'restart'], {}),
      /Invalid service action "restart".*install, uninstall, port/,
    );
    assert.throws(
      () => parseArgs(['service', 'install', 'extra'], {}),
      /Unexpected argument "extra" for service/,
    );
  });

  it('documents service subcommand and --no-context-menu in help text', () => {
    const help = getHelpText();
    assert.match(help, /airbridge service <install\|uninstall\|port>/);
    assert.match(help, /--no-context-menu/);
  });
});

describe('portConfig.resolveConfiguredPort', () => {
  it('returns default 5050, persisted networkSettings.httpPort, and PORT override in precedence order', () => {
    const appDataDir = path.join(TMP_ROOT, 'port-config');
    fs.mkdirSync(appDataDir, { recursive: true });

    assert.equal(resolveConfiguredPort({ appDataDir, env: {} }), 5050);

    fs.writeFileSync(
      path.join(appDataDir, '.airbridge_state.json'),
      JSON.stringify({ networkSettings: { httpPort: 6070 } }),
      'utf8',
    );
    assert.equal(resolveConfiguredPort({ appDataDir, env: {} }), 6070);
    assert.equal(
      resolveConfiguredPort({ appDataDir, env: { PORT: '6123' } }),
      6123,
    );
  });
});

describe('serviceControl orchestrator', () => {
  it('installService composes autostart, context-menu, and startServer with --hidden', async () => {
    const homeDir = path.join(TMP_ROOT, 'install-darwin-home');
    const appDataDir = path.join(TMP_ROOT, 'install-darwin-appdata');
    fs.mkdirSync(appDataDir, { recursive: true });
    fs.writeFileSync(
      path.join(appDataDir, '.airbridge_state.json'),
      JSON.stringify({ networkSettings: { httpPort: 5151 } }),
      'utf8',
    );

    const execCalls = [];
    const execFileImpl = (cmd, args, _opts, cb) => {
      execCalls.push([cmd, ...args]);
      cb(null, '', '');
    };

    const startCalls = [];
    const startServerImpl = async (opts) => {
      startCalls.push(opts);
      return {
        started: true,
        alreadyRunning: false,
        running: true,
        pid: 4242,
        httpPort: opts.port,
        localUrl: `http://localhost:${opts.port}`,
        url: `http://192.168.1.50:${opts.port}`,
        primaryIp: '192.168.1.50',
        downloadsDir: path.join(homeDir, 'Downloads', 'AirBridge'),
      };
    };

    const result = await installService({
      platform: 'darwin',
      homeDir,
      appDataDir,
      projectRoot: '/Users/dev/airbridge',
      nodePath: '/opt/homebrew/bin/node',
      env: {},
      execFileImpl,
      startServerImpl,
    });

    assert.equal(result.action, 'install');
    assert.equal(result.platform, 'darwin');
    assert.equal(result.httpPort, 5151);
    assert.equal(result.localUrl, 'http://localhost:5151');
    assert.equal(result.url, 'http://192.168.1.50:5151');
    assert.equal(result.autostart.enabled, true);
    assert.equal(result.contextMenu.installed, true);
    assert.equal(result.contextMenu.skipped, false);
    assert.equal(result.server.started, true);

    assert.equal(startCalls.length, 1);
    assert.equal(startCalls[0].port, 5151);
    assert.deepEqual(startCalls[0].serverArgs, ['--hidden']);

    const plist = fs.readFileSync(result.autostart.path, 'utf8');
    assert.match(plist, /<string>--hidden<\/string>/);
    assert.ok(execCalls.some((c) => c[0] === 'launchctl' && c[1] === 'load'));
    assert.equal(fs.existsSync(result.contextMenu.path), true);
  });

  it('installService respects installContextMenu: false and survives context-menu failures', async () => {
    const homeDir = path.join(TMP_ROOT, 'install-win-home');
    const appDataDir = path.join(homeDir, 'AppData', 'Roaming');

    const skippedResult = await installService({
      platform: 'win32',
      homeDir,
      appDataDir,
      projectRoot: 'C:\\AirBridge',
      nodePath: 'C:\\Program Files\\nodejs\\node.exe',
      env: {},
      installContextMenu: false,
      startServerImpl: async (opts) => ({
        started: true,
        alreadyRunning: false,
        running: true,
        httpPort: opts.port,
        localUrl: `http://localhost:${opts.port}`,
        url: `http://localhost:${opts.port}`,
      }),
    });

    assert.equal(skippedResult.autostart.enabled, true);
    assert.equal(skippedResult.contextMenu.installed, false);
    assert.equal(skippedResult.contextMenu.skipped, true);
    const vbs = fs.readFileSync(skippedResult.autostart.path, 'utf8');
    assert.match(vbs, /Option Explicit/);
    assert.match(vbs, /--hidden/);

    const failedCmResult = await installService({
      platform: 'linux',
      homeDir: path.join(TMP_ROOT, 'install-linux-home'),
      appDataDir: path.join(TMP_ROOT, 'install-linux-appdata'),
      projectRoot: '/home/dev/airbridge',
      nodePath: '/usr/bin/node',
      env: {},
      linuxMethod: 'xdg-autostart',
      installContextMenuImpl: async () => {
        throw new Error('simulated permission denied');
      },
      startServerImpl: async (opts) => ({
        started: false,
        alreadyRunning: true,
        running: true,
        httpPort: opts.port,
        localUrl: `http://localhost:${opts.port}`,
        url: `http://localhost:${opts.port}`,
      }),
    });

    assert.equal(failedCmResult.autostart.enabled, true);
    assert.equal(failedCmResult.contextMenu.installed, false);
    assert.equal(failedCmResult.contextMenu.skipped, false);
    assert.match(
      failedCmResult.contextMenu.error,
      /simulated permission denied/,
    );
    assert.equal(failedCmResult.server.alreadyRunning, true);
  });

  it('uninstallService composes disableAutostart, uninstallContextMenu, and stopServer', async () => {
    const homeDir = path.join(TMP_ROOT, 'uninstall-darwin-home');
    const appDataDir = path.join(TMP_ROOT, 'uninstall-darwin-appdata');
    fs.mkdirSync(appDataDir, { recursive: true });

    const execCalls = [];
    const execFileImpl = (cmd, args, _opts, cb) => {
      execCalls.push([cmd, ...args]);
      cb(null, '', '');
    };

    await installService({
      platform: 'darwin',
      homeDir,
      appDataDir,
      projectRoot: '/Users/dev/airbridge',
      nodePath: '/opt/homebrew/bin/node',
      env: {},
      execFileImpl,
      start: false,
    });

    const stopCalls = [];
    const result = await uninstallService({
      platform: 'darwin',
      homeDir,
      appDataDir,
      env: {},
      execFileImpl,
      stopServerImpl: async (opts) => {
        stopCalls.push(opts);
        return {
          stopped: true,
          wasRunning: true,
          pid: 9876,
          httpPort: opts.port,
        };
      },
    });

    assert.equal(result.action, 'uninstall');
    assert.equal(result.autostart.removed, true);
    assert.equal(result.contextMenu.removed, true);
    assert.equal(result.contextMenu.skipped, false);
    assert.equal(result.server.stopped, true);
    assert.equal(result.server.pid, 9876);
    assert.equal(stopCalls.length, 1);
    assert.ok(execCalls.some((c) => c[0] === 'launchctl' && c[1] === 'unload'));
  });

  it('uninstallService respects uninstallContextMenu: false and handles stopServer errors gracefully', async () => {
    const result = await uninstallService({
      platform: 'linux',
      homeDir: path.join(TMP_ROOT, 'uninstall-linux-home'),
      appDataDir: path.join(TMP_ROOT, 'uninstall-linux-appdata'),
      env: {},
      uninstallContextMenu: false,
      stopServerImpl: async () => {
        throw new Error('simulated stop failure');
      },
    });

    assert.equal(result.contextMenu.skipped, true);
    assert.equal(result.server.stopped, false);
    assert.match(result.server.error, /simulated stop failure/);
  });
});

describe('runCli service subcommand', () => {
  it('prints configured port in plain and JSON formats', async () => {
    const appDataDir = path.join(TMP_ROOT, 'cli-port-appdata');
    fs.mkdirSync(appDataDir, { recursive: true });
    fs.writeFileSync(
      path.join(appDataDir, '.airbridge_state.json'),
      JSON.stringify({ networkSettings: { httpPort: 5678 } }),
      'utf8',
    );

    const plainIo = createCaptureIo({ appDataDir, env: {} });
    const plainCode = await runCli(['service', 'port'], plainIo);
    assert.equal(plainCode, 0);
    assert.equal(plainIo.getErr(), '');
    assert.equal(plainIo.getOut(), '5678\n');

    const jsonIo = createCaptureIo({ appDataDir, env: { PORT: '5999' } });
    const jsonCode = await runCli(['service', 'port', '--json'], jsonIo);
    assert.equal(jsonCode, 0);
    assert.equal(jsonIo.getErr(), '');
    assert.deepEqual(JSON.parse(jsonIo.getOut()), {
      port: 5999,
      httpPort: 5999,
    });
  });

  it('executes service install and uninstall with --no-context-menu and --json', async () => {
    const homeDir = path.join(TMP_ROOT, 'cli-service-home');
    const appDataDir = path.join(TMP_ROOT, 'cli-service-appdata');
    fs.mkdirSync(appDataDir, { recursive: true });

    const installIo = createCaptureIo({
      homeDir,
      appDataDir,
      env: {},
      startServerImpl: async (opts) => ({
        started: true,
        alreadyRunning: false,
        running: true,
        httpPort: opts.port,
        localUrl: `http://localhost:${opts.port}`,
        url: `http://192.168.1.99:${opts.port}`,
      }),
    });
    const installCode = await runCli(
      [
        'service',
        'install',
        '--platform',
        'win32',
        '--no-context-menu',
        '--json',
      ],
      installIo,
    );
    assert.equal(installCode, 0);
    assert.equal(installIo.getErr(), '');
    const installPayload = JSON.parse(installIo.getOut());
    assert.equal(installPayload.action, 'install');
    assert.equal(installPayload.autostart.enabled, true);
    assert.equal(installPayload.contextMenu.skipped, true);
    assert.equal(installPayload.server.started, true);

    const uninstallIo = createCaptureIo({
      homeDir,
      appDataDir,
      env: {},
      stopServerImpl: async (opts) => ({
        stopped: true,
        wasRunning: true,
        pid: 1357,
        httpPort: opts.port,
      }),
    });
    const uninstallCode = await runCli(
      ['service', 'uninstall', '--platform', 'win32', '--json'],
      uninstallIo,
    );
    assert.equal(uninstallCode, 0);
    assert.equal(uninstallIo.getErr(), '');
    const uninstallPayload = JSON.parse(uninstallIo.getOut());
    assert.equal(uninstallPayload.action, 'uninstall');
    assert.equal(uninstallPayload.autostart.removed, true);
    assert.equal(uninstallPayload.server.stopped, true);
  });

  it('returns exit code 1 on missing or invalid service action', async () => {
    const missingIo = createCaptureIo();
    const missingCode = await runCli(['service'], missingIo);
    assert.equal(missingCode, 1);
    assert.match(missingIo.getErr(), /Missing action for service/);

    const invalidIo = createCaptureIo();
    const invalidCode = await runCli(['service', 'bogus'], invalidIo);
    assert.equal(invalidCode, 1);
    assert.match(invalidIo.getErr(), /Invalid service action "bogus"/);
  });
});

describe('thin script shim invariants', () => {
  const serviceScripts = [
    'install-service.sh',
    'uninstall-service.sh',
    'install-service-windows.bat',
    'uninstall-service-windows.bat',
  ];
  const launcherScripts = [
    'start.sh',
    path.join('AirBridge.app', 'Contents', 'MacOS', 'AirBridge'),
  ];

  it('removes all inline node -e port-resolution blocks across launcher and service scripts', () => {
    for (const relPath of [...serviceScripts, ...launcherScripts]) {
      const content = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
      assert.doesNotMatch(
        content,
        /node\s+-e\b|"\$NODE_BIN"\s+-e\b/,
        `${relPath} must not contain inline node -e blocks`,
      );
      assert.doesNotMatch(
        content,
        /resolveStartupNetworkConfig/,
        `${relPath} must not inline resolveStartupNetworkConfig`,
      );
    }
  });

  it('delegates port lookup in launcher scripts to bin/airbridge.js service port', () => {
    for (const relPath of launcherScripts) {
      const content = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
      assert.match(
        content,
        /bin\/airbridge\.js"?\s+service\s+port/,
        `${relPath} must delegate port resolution to bin/airbridge.js service port`,
      );
    }
  });

  it('removes hand-written plist, VBS templates, and host-token PID scanning from service scripts', () => {
    for (const relPath of serviceScripts) {
      const content = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
      assert.doesNotMatch(
        content,
        /<plist\b/i,
        `${relPath} must not contain hand-written LaunchAgent plist templates`,
      );
      assert.doesNotMatch(
        content,
        /CreateObject\("WScript\.Shell"\)/i,
        `${relPath} must not contain hand-written VBS templates`,
      );
      assert.doesNotMatch(
        content,
        /host-token-/,
        `${relPath} must not contain host-token PID scanning code`,
      );
      assert.match(
        content,
        /bin[\\/]airbridge\.js"?\s+service\s+(install|uninstall)/,
        `${relPath} must delegate to bin/airbridge.js service install|uninstall`,
      );
    }
  });
});
