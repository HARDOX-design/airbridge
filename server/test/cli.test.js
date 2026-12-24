const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable, Writable } = require('stream');
const { WebSocket } = require('ws');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-cli-test-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { parseArgs } = require('../../bin/lib/args');
const { walkUploadItems } = require('../../bin/lib/upload');
const {
  installContextMenu,
  uninstallContextMenu,
} = require('../../bin/lib/contextMenu');
const {
  ensureServerRunning,
  findRuntimeTokenMetadata,
  isLoopbackHost,
} = require('../../bin/lib/serverControl');
const {
  getAppDataDir: cliGetAppDataDir,
  readHostRuntimeToken,
} = require('../../bin/lib/stage');
const { runCli } = require('../../bin/airbridge');
const { getAppDataDir: serverGetAppDataDir } = require('../lib/stateStore');
const {
  isValidHostRuntimeToken,
  readHostRuntimeTokenRecord,
  writeHostRuntimeToken,
} = require('../security/hostRuntimeToken');
const { server, stateStore } = require('../index');

after(async () => {
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

function createCaptureStream() {
  const chunks = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.from(chunk));
      callback();
    },
  });
  stream.getText = () => Buffer.concat(chunks).toString('utf8');
  return stream;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

function waitForWsMessage(ws, predicate, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for WebSocket message'));
    }, timeoutMs);

    const onMessage = (raw) => {
      try {
        const msg = JSON.parse(raw.toString('utf8'));
        if (predicate(msg)) {
          cleanup();
          resolve(msg);
        }
      } catch {}
    };

    const cleanup = () => {
      clearTimeout(timer);
      ws.off('message', onMessage);
    };

    ws.on('message', onMessage);
  });
}

describe('CLI argument parser', () => {
  it('parses shorthand file/folder sends, flags, and recipients', () => {
    const parsed = parseArgs(
      [
        'report.pdf',
        './slides',
        '--to',
        'dev_a,dev_b',
        '--device',
        'dev_c',
        '--host',
        '192.168.1.42',
        '-p',
        '6060',
        '--notify',
        '--no-autostart',
      ],
      {},
    );

    assert.equal(parsed.command, 'send');
    assert.deepEqual(parsed.paths, ['report.pdf', './slides']);
    assert.deepEqual(parsed.recipients, ['dev_a', 'dev_b', 'dev_c']);
    assert.equal(parsed.host, '192.168.1.42');
    assert.equal(parsed.port, 6060);
    assert.equal(parsed.baseUrl, 'http://192.168.1.42:6060');
    assert.equal(parsed.notify, true);
    assert.equal(parsed.autoStart, false);
  });

  it('parses inline clipboard text and stdin clipboard mode', () => {
    const inline = parseArgs(['-t', 'https://example.com'], {});
    assert.equal(inline.command, 'clipboard');
    assert.equal(inline.text, 'https://example.com');
    assert.equal(inline.readStdin, false);

    const fromStdin = parseArgs(['-t', '-'], {});
    assert.equal(fromStdin.command, 'clipboard');
    assert.equal(fromStdin.text, null);
    assert.equal(fromStdin.readStdin, true);
  });

  it('parses context-menu subcommands and rejects invalid flags or ports', () => {
    const install = parseArgs(
      ['install-context-menu', '--platform', 'darwin'],
      {},
    );
    assert.equal(install.command, 'install-context-menu');
    assert.equal(install.platform, 'darwin');

    const uninstall = parseArgs(
      ['uninstall-context-menu', '--platform=linux'],
      {},
    );
    assert.equal(uninstall.command, 'uninstall-context-menu');
    assert.equal(uninstall.platform, 'linux');

    assert.throws(
      () => parseArgs(['--port', 'not-a-port'], {}),
      /Invalid port/,
    );
    assert.throws(() => parseArgs(['--unknown-flag'], {}), /Unknown option/);
  });
});

describe('CLI file/folder collector', () => {
  it('collects files and recursive directories while skipping hidden dot-prefixed entries inside folders', async () => {
    const sampleDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'sample-'));
    const singleFile = path.join(sampleDir, 'notes.txt');
    const folder = path.join(sampleDir, 'slides');
    const nested = path.join(folder, 'assets');
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(singleFile, 'hello notes');
    fs.writeFileSync(path.join(folder, 'deck.txt'), 'deck content');
    fs.writeFileSync(path.join(folder, '.DS_Store'), 'ignored');
    fs.writeFileSync(path.join(nested, 'diagram.txt'), 'diagram content');

    const items = [];
    const walkState = {};
    for await (const item of walkUploadItems([singleFile, folder], sampleDir, {
      state: walkState,
    })) {
      items.push(item);
    }
    assert.deepEqual(items.map((item) => item.relativePath).sort(), [
      'notes.txt',
      'slides/assets/diagram.txt',
      'slides/deck.txt',
    ]);
    assert.deepEqual(walkState.skippedHidden, ['slides/.DS_Store']);

    await assert.rejects(async () => {
      const missingItems = [];
      for await (const item of walkUploadItems(
        [path.join(sampleDir, 'missing.txt')],
        sampleDir,
      )) {
        missingItems.push(item);
      }
      return missingItems;
    }, /Path not found/);
  });
});

describe('Per-user OS context-menu installers', () => {
  it('installs and removes macOS Finder Quick Action cleanly', async () => {
    const fakeHome = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'mac-home-'));
    const installed = await installContextMenu({
      platform: 'darwin',
      homeDir: fakeHome,
      nodePath: '/opt/homebrew/bin/node',
      cliPath: '/Users/demo/airbridge/bin/airbridge.js',
    });

    assert.equal(installed.installed, true);
    assert.equal(
      installed.path,
      path.join(
        fakeHome,
        'Library',
        'Services',
        'Send with AirBridge.workflow',
      ),
    );

    const plist = fs.readFileSync(
      path.join(installed.path, 'Contents', 'Info.plist'),
      'utf8',
    );
    const wflow = fs.readFileSync(
      path.join(installed.path, 'Contents', 'document.wflow'),
      'utf8',
    );
    assert.ok(plist.includes('Send with AirBridge'));
    assert.ok(plist.includes('public.item'));
    assert.ok(wflow.includes('send --notify -- &quot;$@&quot;'));
    assert.ok(wflow.includes('/Users/demo/airbridge/bin/airbridge.js'));

    const removed = await uninstallContextMenu({
      platform: 'darwin',
      homeDir: fakeHome,
    });
    assert.equal(removed.removed, true);
    assert.equal(fs.existsSync(installed.path), false);
  });

  it('installs and removes Windows SendTo launcher cleanly', async () => {
    const fakeAppData = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'win-appdata-'),
    );
    const installed = await installContextMenu({
      platform: 'win32',
      appDataDir: fakeAppData,
      nodePath: 'C:\\Program Files\\nodejs\\node.exe',
      cliPath: 'C:\\Users\\demo\\airbridge\\bin\\airbridge.js',
    });

    assert.equal(installed.installed, true);
    assert.equal(
      installed.path,
      path.join(
        fakeAppData,
        'Microsoft',
        'Windows',
        'SendTo',
        'Send with AirBridge.vbs',
      ),
    );

    const vbs = fs.readFileSync(installed.path, 'utf8');
    assert.ok(vbs.includes('WshShell.Run cmd, 0, False'));
    assert.ok(vbs.includes('send --notify --'));

    const removed = await uninstallContextMenu({
      platform: 'win32',
      appDataDir: fakeAppData,
    });
    assert.equal(removed.removed, true);
    assert.equal(fs.existsSync(installed.path), false);
  });

  it('installs and removes Linux Nautilus script cleanly', async () => {
    const fakeHome = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'linux-home-'));
    const installed = await installContextMenu({
      platform: 'linux',
      homeDir: fakeHome,
      nodePath: '/usr/bin/node',
      cliPath: '/home/demo/airbridge/bin/airbridge.js',
    });

    assert.equal(installed.installed, true);
    assert.equal(
      installed.path,
      path.join(
        fakeHome,
        '.local',
        'share',
        'nautilus',
        'scripts',
        'Send with AirBridge',
      ),
    );

    const fd = fs.openSync(installed.path, 'r');
    let stat;
    let script;
    try {
      stat = fs.fstatSync(fd);
      script = fs.readFileSync(fd, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    assert.equal(Boolean(stat.mode & 0o111), true);
    assert.ok(script.includes('NAUTILUS_SCRIPT_SELECTED_FILE_PATHS'));
    assert.ok(script.includes('send --notify -- "$@"'));

    const removed = await uninstallContextMenu({
      platform: 'linux',
      homeDir: fakeHome,
    });
    assert.equal(removed.removed, true);
    assert.equal(fs.existsSync(installed.path), false);
  });
});

describe('CLI end-to-end transfers and auto-start', () => {
  it('uploads files and nested folders and pushes inline/stdin clipboard text against a running server', async () => {
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });

    const port = server.address().port;
    const uploadsDir = process.env.AIRBRIDGE_UPLOADS_DIR;
    const workDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'e2e-work-'));
    const singleFile = path.join(workDir, 'report.txt');
    const folderDir = path.join(workDir, 'project');
    fs.mkdirSync(path.join(folderDir, 'sub'), { recursive: true });
    fs.writeFileSync(singleFile, 'quarterly report');
    fs.writeFileSync(path.join(folderDir, 'index.txt'), 'root index');
    fs.writeFileSync(path.join(folderDir, 'sub', 'data.txt'), 'nested data');

    let ws = null;

    try {
      ws = new WebSocket(
        `ws://127.0.0.1:${port}/ws?id=cli_peer_1&name=Phone&simulatePeer=1`,
      );
      await new Promise((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
      });

      // 1. Upload file and folder via CLI
      const filesBroadcast = waitForWsMessage(
        ws,
        (msg) =>
          msg.type === 'files_uploaded' &&
          Array.isArray(msg.files) &&
          msg.files.length === 3,
      );

      const uploadOut = createCaptureStream();
      const uploadErr = createCaptureStream();
      const uploadCode = await runCli(
        ['--port', String(port), '--json', singleFile, folderDir],
        { stdout: uploadOut, stderr: uploadErr },
      );
      assert.equal(uploadCode, 0, uploadErr.getText());
      const uploadJson = JSON.parse(uploadOut.getText());
      assert.equal(uploadJson.success, true);
      assert.equal(uploadJson.files.length, 3);

      const uploadedEvent = await filesBroadcast;
      assert.equal(uploadedEvent.files.length, 3);
      assert.equal(
        fs.readFileSync(path.join(uploadsDir, 'report.txt'), 'utf8'),
        'quarterly report',
      );
      assert.equal(
        fs.readFileSync(path.join(uploadsDir, 'project', 'index.txt'), 'utf8'),
        'root index',
      );
      assert.equal(
        fs.readFileSync(
          path.join(uploadsDir, 'project', 'sub', 'data.txt'),
          'utf8',
        ),
        'nested data',
      );

      // 2. Push inline text via -t "hello"
      const clipInlineEvent = waitForWsMessage(
        ws,
        (msg) =>
          msg.type === 'clipboard_sync' &&
          msg.payload?.text === 'hello from cli',
      );
      const clipOut = createCaptureStream();
      const clipErr = createCaptureStream();
      const clipCode = await runCli(
        ['--port', String(port), '-t', 'hello from cli'],
        { stdout: clipOut, stderr: clipErr },
      );
      assert.equal(clipCode, 0, clipErr.getText());
      await clipInlineEvent;

      // 3. Push piped stdin via -t -
      const clipStdinEvent = waitForWsMessage(
        ws,
        (msg) =>
          msg.type === 'clipboard_sync' &&
          msg.payload?.text === 'piped clipboard payload',
      );
      const stdinOut = createCaptureStream();
      const stdinErr = createCaptureStream();
      const stdinCode = await runCli(['--port', String(port), '-t', '-'], {
        stdout: stdinOut,
        stderr: stdinErr,
        stdin: Readable.from([Buffer.from('piped clipboard payload')]),
      });
      assert.equal(stdinCode, 0, stdinErr.getText());
      await clipStdinEvent;
    } finally {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.close();
      }
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('auto-starts server/index.js when stopped and fails cleanly if port is occupied', async () => {
    assert.equal(isLoopbackHost('127.0.0.1'), true);
    assert.equal(isLoopbackHost('localhost'), true);
    assert.equal(isLoopbackHost('::1'), true);
    assert.equal(isLoopbackHost('192.168.1.20'), false);

    // 1. Occupied port fails with clear error
    const dummyServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('not airbridge');
    });
    await new Promise((resolve) => dummyServer.listen(0, '127.0.0.1', resolve));
    const occupiedPort = dummyServer.address().port;

    try {
      await assert.rejects(
        () =>
          ensureServerRunning({
            baseUrl: `http://127.0.0.1:${occupiedPort}`,
            host: '127.0.0.1',
            port: occupiedPort,
            timeoutMs: 2000,
          }),
        /already in use/,
      );
    } finally {
      await new Promise((resolve) => dummyServer.close(resolve));
    }

    // 2. Stopped server on free port is auto-started and accepts an upload
    const freePort = await getFreePort();
    const isolatedDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'autostart-'));
    const isolatedUploads = path.join(isolatedDir, 'uploads');
    const isolatedData = path.join(isolatedDir, 'data');
    const sampleFile = path.join(isolatedDir, 'auto.txt');
    fs.writeFileSync(sampleFile, 'autostart upload body');

    let startedPid = null;
    try {
      const startState = await ensureServerRunning({
        baseUrl: `http://127.0.0.1:${freePort}`,
        host: '127.0.0.1',
        port: freePort,
        timeoutMs: 10000,
        env: {
          ...process.env,
          NODE_ENV: 'test',
          AIRBRIDGE_UPLOADS_DIR: isolatedUploads,
          AIRBRIDGE_DATA_DIR: isolatedData,
        },
      });
      assert.equal(startState.started, true);
      startedPid = startState.pid;
      assert.ok(startedPid);

      const out = createCaptureStream();
      const err = createCaptureStream();
      const code = await runCli(
        ['--port', String(freePort), '--json', sampleFile],
        { stdout: out, stderr: err },
      );
      assert.equal(code, 0, err.getText());
      const parsed = JSON.parse(out.getText());
      assert.equal(parsed.success, true);
      assert.equal(
        fs.readFileSync(path.join(isolatedUploads, 'auto.txt'), 'utf8'),
        'autostart upload body',
      );
    } finally {
      if (startedPid) {
        try {
          process.kill(startedPid, 'SIGTERM');
        } catch {}
      }
    }
  });
});

describe('Native OS shell handlers & CLI toggle', () => {
  it('registers and removes Windows HKCU Explorer verbs only (never HKLM)', async () => {
    const fakeAppData = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'win-hkcu-'));
    const calls = [];
    const execFileImpl = (cmd, args, _opts, cb) => {
      calls.push({ cmd, args });
      cb(null, '', '');
    };

    const installed = await installContextMenu({
      platform: 'win32',
      appDataDir: fakeAppData,
      nodePath: 'C:\\Program Files\\nodejs\\node.exe',
      cliPath: 'C:\\Users\\demo\\airbridge\\bin\\airbridge.js',
      execFileImpl,
    });

    assert.equal(installed.installed, true);
    assert.equal(installed.registryApplied, true);
    assert.deepEqual(installed.registryKeys, [
      'HKCU\\Software\\Classes\\*\\shell\\SendWithAirBridge',
      'HKCU\\Software\\Classes\\Directory\\shell\\SendWithAirBridge',
    ]);
    assert.equal(calls.length, 4);
    assert.ok(calls.every((c) => c.cmd === 'reg.exe' && c.args[0] === 'add'));
    assert.ok(calls.every((c) => c.args[1].startsWith('HKCU\\')));
    assert.ok(calls.every((c) => !c.args[1].startsWith('HKLM\\')));

    calls.length = 0;
    const removed = await uninstallContextMenu({
      platform: 'win32',
      appDataDir: fakeAppData,
      execFileImpl,
    });
    assert.equal(removed.removed, true);
    assert.equal(removed.registryRemoved, true);
    assert.equal(calls.length, 2);
    assert.ok(
      calls.every(
        (c) =>
          c.cmd === 'reg.exe' &&
          c.args[0] === 'delete' &&
          c.args[1].startsWith('HKCU\\'),
      ),
    );
  });

  it('installs and removes Linux .desktop, Dolphin service menu, and Thunar custom action while preserving existing Thunar actions', async () => {
    const fakeHome = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'linux-full-'));
    const thunarDir = path.join(fakeHome, '.config', 'Thunar');
    const ucaPath = path.join(thunarDir, 'uca.xml');
    fs.mkdirSync(thunarDir, { recursive: true });
    fs.writeFileSync(
      ucaPath,
      '<?xml version="1.0" encoding="UTF-8"?>\n<actions>\n  <action>\n    <name>Open Terminal</name>\n    <unique-id>user-term-1</unique-id>\n  </action>\n</actions>\n',
      'utf8',
    );

    const installed = await installContextMenu({
      platform: 'linux',
      homeDir: fakeHome,
      nodePath: '/usr/bin/node',
      cliPath: '/home/demo/airbridge/bin/airbridge.js',
    });

    assert.equal(installed.installed, true);
    const desktopPath = path.join(
      fakeHome,
      '.local',
      'share',
      'applications',
      'airbridge-send.desktop',
    );
    const dolphinPath = path.join(
      fakeHome,
      '.local',
      'share',
      'kio',
      'servicemenus',
      'airbridge-send.desktop',
    );

    const desktopContent = fs.readFileSync(desktopPath, 'utf8');
    assert.ok(desktopContent.includes('Name=Send with AirBridge'));
    assert.ok(desktopContent.includes('send --notify -- %F'));

    const dolphinContent = fs.readFileSync(dolphinPath, 'utf8');
    assert.ok(dolphinContent.includes('Type=Service'));
    assert.ok(dolphinContent.includes('[Desktop Action SendWithAirBridge]'));

    const ucaInstalled = fs.readFileSync(ucaPath, 'utf8');
    assert.ok(ucaInstalled.includes('<unique-id>user-term-1</unique-id>'));
    assert.ok(ucaInstalled.includes('<unique-id>airbridge-send</unique-id>'));

    const removed = await uninstallContextMenu({
      platform: 'linux',
      homeDir: fakeHome,
    });
    assert.equal(removed.removed, true);
    assert.equal(fs.existsSync(desktopPath), false);
    assert.equal(fs.existsSync(dolphinPath), false);

    const ucaAfter = fs.readFileSync(ucaPath, 'utf8');
    assert.ok(ucaAfter.includes('<unique-id>user-term-1</unique-id>'));
    assert.equal(
      ucaAfter.includes('<unique-id>airbridge-send</unique-id>'),
      false,
    );
  });

  it('supports CLI context-menu on/status/off toggle subcommands', async () => {
    const fakeHome = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'toggle-home-'));
    const runToggle = async (args) => {
      const out = createCaptureStream();
      const err = createCaptureStream();
      const code = await runCli(args, {
        stdout: out,
        stderr: err,
        homeDir: fakeHome,
      });
      return { code, out: out.getText(), err: err.getText() };
    };

    const onRes = await runToggle([
      'context-menu',
      'on',
      '--platform',
      'linux',
      '--json',
    ]);
    assert.equal(onRes.code, 0, onRes.err);
    assert.equal(JSON.parse(onRes.out).installed, true);

    const statusOn = await runToggle([
      'context-menu',
      'status',
      '--platform',
      'linux',
      '--json',
    ]);
    assert.equal(statusOn.code, 0, statusOn.err);
    assert.equal(JSON.parse(statusOn.out).installed, true);

    const offRes = await runToggle([
      'context-menu',
      'off',
      '--platform',
      'linux',
      '--json',
    ]);
    assert.equal(offRes.code, 0, offRes.err);
    assert.equal(JSON.parse(offRes.out).removed, true);

    const statusOff = await runToggle([
      'context-menu',
      'status',
      '--platform',
      'linux',
      '--json',
    ]);
    assert.equal(statusOff.code, 0, statusOff.err);
    assert.equal(JSON.parse(statusOff.out).installed, false);
  });

  it('routes install-context-menu and uninstall-context-menu aliases through shared dispatch with injected homeDir (JSON and text)', async () => {
    const fakeHome = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'alias-home-'));
    const expectedPath = path.join(
      fakeHome,
      '.local',
      'share',
      'nautilus',
      'scripts',
      'Send with AirBridge',
    );
    const runAlias = async (args) => {
      const out = createCaptureStream();
      const err = createCaptureStream();
      const code = await runCli(args, {
        stdout: out,
        stderr: err,
        homeDir: fakeHome,
      });
      return { code, out: out.getText(), err: err.getText() };
    };

    const installJson = await runAlias([
      'install-context-menu',
      '--platform',
      'linux',
      '--json',
    ]);
    assert.equal(installJson.code, 0, installJson.err);
    const installPayload = JSON.parse(installJson.out);
    assert.equal(installPayload.installed, true);
    assert.equal(installPayload.path, expectedPath);
    assert.equal(fs.existsSync(expectedPath), true);

    const uninstallJson = await runAlias([
      'uninstall-context-menu',
      '--platform',
      'linux',
      '--json',
    ]);
    assert.equal(uninstallJson.code, 0, uninstallJson.err);
    const uninstallPayload = JSON.parse(uninstallJson.out);
    assert.equal(uninstallPayload.removed, true);
    assert.equal(uninstallPayload.path, expectedPath);
    assert.equal(fs.existsSync(expectedPath), false);

    const installText = await runAlias([
      'install-context-menu',
      '--platform',
      'linux',
    ]);
    assert.equal(installText.code, 0, installText.err);
    assert.ok(installText.out.includes('Installed '));
    assert.ok(installText.out.includes(expectedPath));
    assert.equal(fs.existsSync(expectedPath), true);

    const uninstallText = await runAlias([
      'uninstall-context-menu',
      '--platform',
      'linux',
    ]);
    assert.equal(uninstallText.code, 0, uninstallText.err);
    assert.equal(
      uninstallText.out,
      `Removed context menu action:\n  ${expectedPath}\n`,
    );
    assert.equal(fs.existsSync(expectedPath), false);

    const uninstallMissingText = await runAlias([
      'uninstall-context-menu',
      '--platform',
      'linux',
    ]);
    assert.equal(uninstallMissingText.code, 0, uninstallMissingText.err);
    assert.equal(
      uninstallMissingText.out,
      `No context menu action found at:\n  ${expectedPath}\n`,
    );
  });

  it('forwards appDataDir and execFileImpl for install-context-menu and uninstall-context-menu aliases', async () => {
    const fakeHome = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'alias-win-home-'),
    );
    const fakeAppData = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'alias-win-appdata-'),
    );
    const calls = [];
    const execFileImpl = (cmd, args, _opts, cb) => {
      calls.push({ cmd, args });
      cb(null, '', '');
    };
    const runWinAlias = async (args) => {
      const out = createCaptureStream();
      const err = createCaptureStream();
      const code = await runCli(args, {
        stdout: out,
        stderr: err,
        homeDir: fakeHome,
        appDataDir: fakeAppData,
        execFileImpl,
      });
      return { code, out: out.getText(), err: err.getText() };
    };

    const expectedLauncher = path.join(
      fakeAppData,
      'Microsoft',
      'Windows',
      'SendTo',
      'Send with AirBridge.vbs',
    );

    const installRes = await runWinAlias([
      'install-context-menu',
      '--platform',
      'win32',
      '--json',
    ]);
    assert.equal(installRes.code, 0, installRes.err);
    const installed = JSON.parse(installRes.out);
    assert.equal(installed.installed, true);
    assert.equal(installed.path, expectedLauncher);
    assert.equal(installed.registryApplied, true);
    assert.equal(calls.length, 4);
    assert.ok(calls.every((c) => c.cmd === 'reg.exe' && c.args[0] === 'add'));

    calls.length = 0;
    const uninstallRes = await runWinAlias([
      'uninstall-context-menu',
      '--platform',
      'win32',
      '--json',
    ]);
    assert.equal(uninstallRes.code, 0, uninstallRes.err);
    const removed = JSON.parse(uninstallRes.out);
    assert.equal(removed.removed, true);
    assert.equal(removed.path, expectedLauncher);
    assert.equal(removed.registryRemoved, true);
    assert.equal(calls.length, 2);
    assert.ok(
      calls.every((c) => c.cmd === 'reg.exe' && c.args[0] === 'delete'),
    );
  });
});

describe('CLI app-data and host-token helper reuse', () => {
  it('re-exports the canonical server getAppDataDir helper and resolves paths across platforms and env overrides', () => {
    assert.strictEqual(cliGetAppDataDir, serverGetAppDataDir);

    // Zero-argument behavior uses process.env.AIRBRIDGE_DATA_DIR
    assert.equal(
      serverGetAppDataDir(),
      path.resolve(process.env.AIRBRIDGE_DATA_DIR),
    );

    // Explicit AIRBRIDGE_DATA_DIR takes precedence over platform and homeDir
    assert.equal(
      serverGetAppDataDir(
        { AIRBRIDGE_DATA_DIR: '/custom/airbridge-data' },
        'darwin',
        '/Users/alice',
      ),
      path.resolve('/custom/airbridge-data'),
    );

    // macOS (darwin)
    assert.equal(
      serverGetAppDataDir({}, 'darwin', '/Users/alice'),
      path.join('/Users/alice', 'Library', 'Application Support', 'AirBridge'),
    );

    // Windows (win32) with APPDATA and fallback to homeDir
    assert.equal(
      serverGetAppDataDir(
        { APPDATA: 'C:\\Users\\alice\\AppData\\Roaming' },
        'win32',
        'C:\\Users\\alice',
      ),
      path.join('C:\\Users\\alice\\AppData\\Roaming', 'AirBridge'),
    );
    assert.equal(
      serverGetAppDataDir({}, 'win32', '/Users/alice'),
      path.join('/Users/alice', 'AppData', 'Roaming', 'AirBridge'),
    );

    // Linux with XDG_CONFIG_HOME and fallback to ~/.config
    assert.equal(
      serverGetAppDataDir(
        { XDG_CONFIG_HOME: '/home/alice/.xdg' },
        'linux',
        '/home/alice',
      ),
      path.join('/home/alice/.xdg', 'airbridge'),
    );
    assert.equal(
      serverGetAppDataDir({}, 'linux', '/home/alice'),
      path.join('/home/alice', '.config', 'airbridge'),
    );

    // Null env falls back safely to platform and homeDir
    assert.equal(
      serverGetAppDataDir(null, 'linux', '/home/alice'),
      path.join('/home/alice', '.config', 'airbridge'),
    );
  });

  it('reads tokens written by writeHostRuntimeToken and returns null for invalid ports, missing files, or malformed payloads', () => {
    const tokenDir = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'host-token-unit-'),
    );
    const validToken =
      'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';

    const writtenPath = writeHostRuntimeToken({
      appDataDir: tokenDir,
      port: 5055,
      token: validToken,
    });
    assert.ok(writtenPath);

    // Reads via explicit options.appDataDir and via env.AIRBRIDGE_DATA_DIR
    assert.equal(
      readHostRuntimeToken(5055, {}, { appDataDir: tokenDir }),
      validToken,
    );
    assert.equal(
      readHostRuntimeToken('5055', { AIRBRIDGE_DATA_DIR: tokenDir }),
      validToken,
    );

    // Invalid ports return null
    for (const badPort of [
      0,
      -1,
      65536,
      1.5,
      'not-a-port',
      '',
      null,
      undefined,
    ]) {
      assert.equal(
        readHostRuntimeToken(badPort, {}, { appDataDir: tokenDir }),
        null,
      );
    }

    // Missing token file returns null
    assert.equal(
      readHostRuntimeToken(5056, {}, { appDataDir: tokenDir }),
      null,
    );

    // Non-hex / invalid JSON token payloads return null
    writeHostRuntimeToken({
      appDataDir: tokenDir,
      port: 5057,
      token: 'not-a-valid-hex-token',
    });
    assert.equal(
      readHostRuntimeToken(5057, {}, { appDataDir: tokenDir }),
      null,
    );

    const malformedPath = path.join(tokenDir, 'host-token-5058.json');
    fs.writeFileSync(malformedPath, '{invalid json', 'utf8');
    assert.equal(
      readHostRuntimeToken(5058, {}, { appDataDir: tokenDir }),
      null,
    );
  });

  it('validates hex runtime tokens with isValidHostRuntimeToken', () => {
    assert.equal(isValidHostRuntimeToken('a'.repeat(32)), true);
    assert.equal(
      isValidHostRuntimeToken('0123456789abcdefABCDEF'.repeat(3)),
      true,
    );
    assert.equal(isValidHostRuntimeToken('f'.repeat(128)), true);

    for (const invalid of [
      '',
      'a'.repeat(31),
      'a'.repeat(129),
      'g'.repeat(32),
      'not-a-valid-hex-token',
      null,
      undefined,
      12345,
      {},
    ]) {
      assert.equal(isValidHostRuntimeToken(invalid), false);
    }
  });

  it('reads normalized records with readHostRuntimeTokenRecord and preserves caller contracts for missing port or invalid token', () => {
    const tokenDir = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'host-token-record-'),
    );
    const validToken =
      'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';

    // Valid token file
    const validPath = writeHostRuntimeToken({
      appDataDir: tokenDir,
      port: 5061,
      token: validToken,
      pid: process.pid,
    });
    const validRecord = readHostRuntimeTokenRecord(validPath);
    assert.ok(validRecord);
    assert.equal(validRecord.port, 5061);
    assert.equal(validRecord.pid, process.pid);
    assert.equal(validRecord.token, validToken);
    assert.equal(validRecord.filePath, validPath);
    assert.equal(typeof validRecord.updatedAt, 'number');
    assert.ok(validRecord.updatedAt > 0);

    // Missing port still yields valid token in readHostRuntimeTokenRecord and readHostRuntimeToken
    const missingPortPath = path.join(tokenDir, 'host-token-5062.json');
    fs.writeFileSync(
      missingPortPath,
      JSON.stringify({ token: validToken, pid: process.pid }),
      'utf8',
    );
    const missingPortRecord = readHostRuntimeTokenRecord(missingPortPath);
    assert.deepEqual(missingPortRecord, {
      port: null,
      pid: process.pid,
      token: validToken,
      updatedAt: 0,
      filePath: missingPortPath,
    });
    assert.equal(
      readHostRuntimeToken(5062, {}, { appDataDir: tokenDir }),
      validToken,
    );

    // Valid port with invalid token yields port/pid metadata and null token
    const invalidTokenPath = path.join(tokenDir, 'host-token-5063.json');
    fs.writeFileSync(
      invalidTokenPath,
      JSON.stringify({
        port: 5063,
        pid: process.pid,
        token: 'not-hex',
        updatedAt: 123456,
      }),
      'utf8',
    );
    assert.deepEqual(readHostRuntimeTokenRecord(invalidTokenPath), {
      port: 5063,
      pid: process.pid,
      token: null,
      updatedAt: 123456,
      filePath: invalidTokenPath,
    });

    // Malformed JSON, non-object JSON, missing file, and empty path return null
    const malformedPath = path.join(tokenDir, 'host-token-5064.json');
    fs.writeFileSync(malformedPath, '{bad json', 'utf8');
    assert.equal(readHostRuntimeTokenRecord(malformedPath), null);

    const arrayPath = path.join(tokenDir, 'host-token-5065.json');
    fs.writeFileSync(arrayPath, '[]', 'utf8');
    assert.equal(readHostRuntimeTokenRecord(arrayPath), null);

    assert.equal(
      readHostRuntimeTokenRecord(path.join(tokenDir, 'does-not-exist.json')),
      null,
    );
    assert.equal(readHostRuntimeTokenRecord(null), null);
    assert.equal(readHostRuntimeTokenRecord(''), null);
  });

  it('resolves runtime metadata in findRuntimeTokenMetadata while rejecting missing ports and tolerating invalid tokens', () => {
    const validToken =
      '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

    // Valid file with live PID
    const validDir = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'runtime-meta-valid-'),
    );
    const validPath = writeHostRuntimeToken({
      appDataDir: validDir,
      port: 5071,
      token: validToken,
      pid: process.pid,
    });
    const foundValid = findRuntimeTokenMetadata({
      appDataDir: validDir,
      port: 5071,
      portExplicit: true,
    });
    assert.ok(foundValid);
    assert.equal(foundValid.port, 5071);
    assert.equal(foundValid.pid, process.pid);
    assert.equal(foundValid.token, validToken);
    assert.equal(foundValid.filePath, validPath);

    // Missing or out-of-range port is ignored by findRuntimeTokenMetadata
    const badPortDir = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'runtime-meta-bad-port-'),
    );
    fs.writeFileSync(
      path.join(badPortDir, 'host-token-5072.json'),
      JSON.stringify({ token: validToken, pid: process.pid, updatedAt: 100 }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(badPortDir, 'host-token-5073.json'),
      JSON.stringify({
        port: 70000,
        token: validToken,
        pid: process.pid,
        updatedAt: 200,
      }),
      'utf8',
    );
    assert.equal(
      findRuntimeTokenMetadata({
        appDataDir: badPortDir,
        port: 5072,
        portExplicit: true,
      }),
      null,
    );
    assert.equal(findRuntimeTokenMetadata({ appDataDir: badPortDir }), null);

    // Valid port with invalid token still returns pid and port metadata
    const invalidTokenDir = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'runtime-meta-invalid-token-'),
    );
    const invalidTokenPath = path.join(invalidTokenDir, 'host-token-5074.json');
    fs.writeFileSync(
      invalidTokenPath,
      JSON.stringify({
        port: 5074,
        pid: process.pid,
        token: 'invalid-token',
        updatedAt: 300,
      }),
      'utf8',
    );
    const foundInvalidToken = findRuntimeTokenMetadata({
      appDataDir: invalidTokenDir,
    });
    assert.deepEqual(foundInvalidToken, {
      port: 5074,
      pid: process.pid,
      token: null,
      updatedAt: 300,
      filePath: invalidTokenPath,
    });

    // Malformed JSON is ignored
    const malformedDir = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'runtime-meta-malformed-'),
    );
    fs.writeFileSync(
      path.join(malformedDir, 'host-token-5075.json'),
      '{not-json',
      'utf8',
    );
    assert.equal(
      findRuntimeTokenMetadata({
        appDataDir: malformedDir,
        port: 5075,
        portExplicit: true,
      }),
      null,
    );
    assert.equal(findRuntimeTokenMetadata({ appDataDir: malformedDir }), null);
  });
});

describe('CLI streaming ZIP folder pulls and bounded multi-file concurrency', () => {
  it('pulls folders and --all via single ?compress=0 archive stream and supports --no-archive-stream and --concurrency', async () => {
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });

    const port = server.address().port;
    const uploadsDir = process.env.AIRBRIDGE_UPLOADS_DIR;
    const bundleDir = path.join(uploadsDir, 'bundle');
    fs.mkdirSync(path.join(bundleDir, 'nested'), { recursive: true });
    for (let i = 0; i < 10; i += 1) {
      fs.writeFileSync(
        path.join(bundleDir, `item_${i}.txt`),
        `payload-${i}`,
        'utf8',
      );
    }
    fs.writeFileSync(
      path.join(bundleDir, 'nested', 'deep.txt'),
      'deep-payload',
      'utf8',
    );
    fs.writeFileSync(path.join(uploadsDir, 'top_a.txt'), 'top-a', 'utf8');
    fs.writeFileSync(path.join(uploadsDir, 'top_b.txt'), 'top-b', 'utf8');

    const folderOut = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'cli-folder-stream-'),
    );
    const allOut = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'cli-all-stream-'));
    const fallbackOut = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'cli-folder-fallback-'),
    );
    const multiOut = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'cli-multi-conc-'),
    );

    try {
      // 1. Folder pull uses a single /api/download-folder/bundle?compress=0 archive stream
      const folderRequests = [];
      const countingFetch = async (url, init) => {
        folderRequests.push(String(url));
        return fetch(url, init);
      };
      const fOut = createCaptureStream();
      const fErr = createCaptureStream();
      const fCode = await runCli(
        [
          'get',
          'bundle',
          '--out',
          folderOut,
          '--port',
          String(port),
          '--no-autostart',
          '--json',
        ],
        { stdout: fOut, stderr: fErr, fetchImpl: countingFetch },
      );
      assert.equal(fCode, 0, fErr.getText());
      const fJson = JSON.parse(fOut.getText());
      assert.equal(fJson.files.length, 11);
      assert.equal(
        folderRequests.filter((u) =>
          u.includes('/api/download-folder/bundle?compress=0'),
        ).length,
        1,
      );
      assert.equal(
        folderRequests.filter((u) => u.includes('/api/files/bundle/')).length,
        0,
      );
      assert.equal(
        fs.readFileSync(
          path.join(folderOut, 'bundle', 'nested', 'deep.txt'),
          'utf8',
        ),
        'deep-payload',
      );

      // 2. Re-pulling without --overwrite fails cleanly with EEXIST
      const dupErr = createCaptureStream();
      const dupCode = await runCli(
        [
          'get',
          'bundle',
          '--out',
          folderOut,
          '--port',
          String(port),
          '--no-autostart',
        ],
        { stdout: createCaptureStream(), stderr: dupErr },
      );
      assert.equal(dupCode, 1);
      assert.match(dupErr.getText(), /--overwrite/);

      // 3. --all pull uses a single /api/download-zip?compress=0 archive stream
      const allRequests = [];
      const allFetch = async (url, init) => {
        allRequests.push(String(url));
        return fetch(url, init);
      };
      const aCode = await runCli(
        [
          'get',
          '--all',
          '--out',
          allOut,
          '--port',
          String(port),
          '--no-autostart',
        ],
        {
          stdout: createCaptureStream(),
          stderr: createCaptureStream(),
          fetchImpl: allFetch,
        },
      );
      assert.equal(aCode, 0);
      assert.deepEqual(allRequests, [
        `http://127.0.0.1:${port}/api/download-zip?compress=0`,
      ]);
      assert.equal(
        fs.readFileSync(path.join(allOut, 'top_a.txt'), 'utf8'),
        'top-a',
      );
      assert.equal(
        fs.readFileSync(path.join(allOut, 'bundle', 'item_9.txt'), 'utf8'),
        'payload-9',
      );

      // 4. --no-archive-stream falls back to manifest + concurrent per-file downloads
      const fbRequests = [];
      const fbFetch = async (url, init) => {
        fbRequests.push(String(url));
        return fetch(url, init);
      };
      const fbCode = await runCli(
        [
          'get',
          'bundle',
          '--no-archive-stream',
          '--concurrency',
          '4',
          '--out',
          fallbackOut,
          '--port',
          String(port),
          '--no-autostart',
        ],
        {
          stdout: createCaptureStream(),
          stderr: createCaptureStream(),
          fetchImpl: fbFetch,
        },
      );
      assert.equal(fbCode, 0);
      assert.ok(
        fbRequests.some((u) => u.includes('/api/folder-manifest/bundle')),
      );
      assert.equal(
        fs.readFileSync(path.join(fallbackOut, 'bundle', 'item_0.txt'), 'utf8'),
        'payload-0',
      );

      // 5. Explicit multi-file pull with --concurrency
      const mOut = createCaptureStream();
      const mErr = createCaptureStream();
      const mCode = await runCli(
        [
          'get',
          'top_a.txt',
          'top_b.txt',
          '--concurrency=2',
          '--out',
          multiOut,
          '--port',
          String(port),
          '--no-autostart',
          '--json',
        ],
        { stdout: mOut, stderr: mErr },
      );
      assert.equal(mCode, 0, mErr.getText());
      const mJson = JSON.parse(mOut.getText());
      assert.deepEqual(
        mJson.files.map((f) => f.remotePath),
        ['top_a.txt', 'top_b.txt'],
      );
      assert.equal(
        fs.readFileSync(path.join(multiOut, 'top_a.txt'), 'utf8'),
        'top-a',
      );
      assert.equal(
        fs.readFileSync(path.join(multiOut, 'top_b.txt'), 'utf8'),
        'top-b',
      );
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
