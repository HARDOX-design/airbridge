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
  TRAY_PROTOCOL_VERSION,
  MAX_VISIBLE_PEERS,
  MAX_VISIBLE_PEERS_FLAT,
  MAX_VISIBLE_PEERS_SUBMENU,
  MAX_ACTION_ID_BYTES,
  PEER_RING_ACTION_PREFIX,
  ACTION_REVOKE_REMOTE_INPUT,
  ACTION_SEND_CLIPBOARD_TO_PEERS,
  ACTION_CLIPBOARD_SETTINGS_SUBMENU,
  isMobileOs,
  peerRingActionId,
  peerMenuActionId,
  isPeerRingAction,
  sanitizeMenuLabel,
  parseHelperCapabilities,
  parseServerCliFlags,
  shouldEnableTray,
  buildTrayMenuModel,
  defaultWriteClipboard,
  createTrayController,
} = require('../lib/trayController');
const {
  MAX_CLIPBOARD_TEXT_BYTES,
  readOsClipboardWithStatus,
} = require('../lib/osClipboard');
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

  it('surfaces transient feedbackMessage in status header and tooltip without leaking room PIN', () => {
    const model = buildTrayMenuModel({
      info: {
        port: 5050,
        url: 'http://192.168.1.42:5050',
        connectedCount: 1,
        officeSecurity: { enabled: true, pin: '991122' },
      },
      autostartEnabled: false,
      restarting: false,
      feedbackMessage: 'Failed to copy Room PIN (991122)',
    });

    assert.match(model.tooltip, /Failed to copy Room PIN/);
    assert.equal(model.tooltip.includes('991122'), false);
    const statusHeader = model.items.find((i) => i.id === 'status_header');
    assert.match(statusHeader.label, /Failed to copy Room PIN/);
    assert.equal(statusHeader.label.includes('991122'), false);
  });

  it('validates submenu and flat menu models against the shared tray contract schema', () => {
    const schemaPath = path.resolve(
      __dirname,
      '../../tools/tray-helper/common/tray-contract.schema.json',
    );
    const contractSchema = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));
    const contract = contractSchema['x-airbridge-contract'];
    const allowedTopTypes = new Set(contract.itemTypes);
    const allowedLeafTypes = new Set(contract.leafItemTypes);
    const secretPin = '592841';
    const longId = `${'z'.repeat(70)}_phone`;

    const info = {
      port: 5050,
      url: 'http://192.168.1.42:5050',
      httpsUrl: 'https://192.168.1.42:5443',
      connectedCount: 3,
      peers: [
        { id: 'dev_android', name: 'Pixel 9 (592841)', os: 'Android' },
        { id: 'dev_mac', name: 'Studio Mac', os: 'macOS' },
        { id: longId, name: 'iPhone 16 Pro', os: 'iOS' },
      ],
      officeSecurity: { enabled: true, pin: secretPin },
      hostClipboardSync: { paused: false, excludePasswords: true },
      roomSettings: { allowClipboard: true },
    };

    const submenuModel = buildTrayMenuModel({
      info,
      autostartEnabled: true,
      restarting: false,
      capabilities: { submenu: true },
    });

    assert.ok(submenuModel.items.length <= contract.limits.maxTopLevelItems);
    assert.equal(
      Buffer.byteLength(submenuModel.tooltip, 'utf8') <=
        contract.limits.maxTextBytes,
      true,
    );
    assert.equal(submenuModel.tooltip.includes(secretPin), false);

    let totalSubmenuChildren = 0;
    for (const item of submenuModel.items) {
      assert.ok(allowedTopTypes.has(item.type));
      if (item.id) {
        assert.ok(
          Buffer.byteLength(item.id, 'utf8') <=
            contract.limits.maxActionIdBytes,
        );
      }
      if (item.label) {
        assert.equal(item.label.includes(secretPin), false);
      }
      if (item.type === 'submenu') {
        assert.ok(Array.isArray(item.items));
        assert.ok(item.items.length <= contract.limits.maxSubmenuItems);
        totalSubmenuChildren += item.items.length;
        for (const child of item.items) {
          assert.ok(allowedLeafTypes.has(child.type));
          assert.notEqual(child.type, 'submenu');
          if (child.id) {
            assert.ok(
              Buffer.byteLength(child.id, 'utf8') <=
                contract.limits.maxActionIdBytes,
            );
          }
          if (child.label) {
            assert.equal(child.label.includes(secretPin), false);
          }
        }
      }
    }
    assert.ok(totalSubmenuChildren <= contract.limits.maxTotalSubmenuItems);

    const androidSub = submenuModel.items.find(
      (i) => i.type === 'submenu' && i.id === peerMenuActionId('dev_android'),
    );
    assert.ok(androidSub);
    assert.equal(androidSub.label, 'Pixel 9 ([redacted])');
    assert.deepEqual(
      androidSub.items.map((c) => ({ id: c.id, label: c.label })),
      [
        {
          id: peerRingActionId('dev_android'),
          label: contract.submenuLabels.ringDevice,
        },
        {
          id: contract.actionIds.openDashboard,
          label: contract.submenuLabels.openInAirBridge,
        },
      ],
    );

    const macSub = submenuModel.items.find(
      (i) => i.type === 'submenu' && i.id === peerMenuActionId('dev_mac'),
    );
    assert.ok(macSub);
    assert.deepEqual(
      macSub.items.map((c) => ({ id: c.id, label: c.label })),
      [
        {
          id: contract.actionIds.openDashboard,
          label: contract.submenuLabels.openInAirBridge,
        },
      ],
    );

    const longPhoneSub = submenuModel.items.find(
      (i) => i.type === 'submenu' && i.id === peerMenuActionId(longId),
    );
    assert.ok(longPhoneSub);
    assert.ok(
      Buffer.byteLength(longPhoneSub.id, 'utf8') <= MAX_ACTION_ID_BYTES,
    );
    assert.equal(longPhoneSub.items[0].id, peerRingActionId(longId));
    assert.equal(isPeerRingAction(longPhoneSub.items[0].id), true);

    const clipSub = submenuModel.items.find(
      (i) =>
        i.type === 'submenu' &&
        i.id === ACTION_CLIPBOARD_SETTINGS_SUBMENU &&
        i.label === contract.submenuLabels.clipboardSettings,
    );
    assert.ok(clipSub);
    const clipChildIds = clipSub.items.map((c) => c.id).filter(Boolean);
    assert.deepEqual(clipChildIds, [
      contract.actionIds.sendClipboardToPeers,
      contract.actionIds.toggleHostClipboardSync,
      contract.actionIds.toggleExcludePasswords,
      contract.actionIds.toggleRoomClipboard,
    ]);
    assert.equal(
      clipSub.items.find((c) => c.id === ACTION_SEND_CLIPBOARD_TO_PEERS)
        .enabled,
      true,
    );
    assert.equal(
      clipSub.items.find((c) => c.id === 'toggle_host_clipboard_sync').checked,
      true,
    );
    assert.equal(
      clipSub.items.find((c) => c.id === 'toggle_exclude_passwords').checked,
      true,
    );
    assert.equal(
      clipSub.items.find((c) => c.id === 'toggle_room_clipboard').checked,
      true,
    );

    // Legacy flat fallback: no submenu items, caps peers at MAX_VISIBLE_PEERS_FLAT.
    const flatModel = buildTrayMenuModel({
      info: {
        ...info,
        connectedCount: 5,
        peers: [
          ...info.peers,
          { id: 'dev_4', name: 'Tablet 4', os: 'Android' },
          { id: 'dev_5', name: 'Linux Box', os: 'Linux' },
        ],
      },
      capabilities: { submenu: false },
    });
    assert.equal(
      flatModel.items.some((i) => i.type === 'submenu'),
      false,
    );
    assert.ok(
      flatModel.items.some(
        (i) =>
          i.id === peerRingActionId('dev_android') &&
          i.label === 'Ring Pixel 9 ([redacted])',
      ),
    );
    assert.ok(
      flatModel.items.some(
        (i) =>
          i.id === 'open_dashboard' && i.label === '+2 more in AirBridge...',
      ),
    );
    assert.ok(
      flatModel.items.some((i) => i.id === ACTION_SEND_CLIPBOARD_TO_PEERS),
    );
    assert.equal(MAX_VISIBLE_PEERS_FLAT, 3);
    assert.equal(MAX_VISIBLE_PEERS_SUBMENU, 12);
    assert.equal(TRAY_PROTOCOL_VERSION, 4);
  });

  it('negotiates helper capabilities from ready payloads safely including v4, v3, and v2 fallback', () => {
    assert.deepEqual(
      parseHelperCapabilities({ type: 'ready', backend: 'nsstatusbar' }),
      {
        submenu: false,
        globalRevokeHotkey: false,
        statusBadge: false,
        dragDrop: false,
      },
    );
    assert.deepEqual(
      parseHelperCapabilities({
        type: 'ready',
        backend: 'nsstatusbar',
        protocolVersion: 2,
        capabilities: { submenu: true },
      }),
      {
        submenu: true,
        globalRevokeHotkey: false,
        statusBadge: false,
        dragDrop: false,
      },
    );
    assert.deepEqual(
      parseHelperCapabilities({
        type: 'ready',
        backend: 'appindicator',
        protocolVersion: 2,
        capabilities: { submenu: false },
      }),
      {
        submenu: false,
        globalRevokeHotkey: false,
        statusBadge: false,
        dragDrop: false,
      },
    );
    assert.deepEqual(
      parseHelperCapabilities({
        type: 'ready',
        backend: 'shell_notify_icon',
        protocolVersion: 2,
      }),
      {
        submenu: true,
        globalRevokeHotkey: false,
        statusBadge: false,
        dragDrop: false,
      },
    );
    assert.deepEqual(
      parseHelperCapabilities({
        type: 'ready',
        backend: 'nsstatusbar',
        protocolVersion: 3,
        capabilities: {
          submenu: true,
          globalRevokeHotkey: true,
          statusBadge: true,
        },
      }),
      {
        submenu: true,
        globalRevokeHotkey: true,
        statusBadge: true,
        dragDrop: false,
      },
    );
    assert.deepEqual(
      parseHelperCapabilities({
        type: 'ready',
        backend: 'appindicator',
        protocolVersion: 3,
        capabilities: {
          submenu: true,
          globalRevokeHotkey: false,
          statusBadge: true,
        },
      }),
      {
        submenu: true,
        globalRevokeHotkey: false,
        statusBadge: true,
        dragDrop: false,
      },
    );
    assert.deepEqual(
      parseHelperCapabilities({
        type: 'ready',
        backend: 'nsstatusbar',
        protocolVersion: 4,
        capabilities: {
          submenu: true,
          globalRevokeHotkey: true,
          statusBadge: true,
          dragDrop: true,
        },
      }),
      {
        submenu: true,
        globalRevokeHotkey: true,
        statusBadge: true,
        dragDrop: true,
      },
    );
    assert.deepEqual(
      parseHelperCapabilities({
        type: 'ready',
        backend: 'shell_notify_icon',
        protocolVersion: 4,
      }),
      {
        submenu: true,
        globalRevokeHotkey: false,
        statusBadge: false,
        dragDrop: false,
      },
    );
  });

  it('includes top-level Revoke Remote Control item, tooltip indicator, and remoteInputActive when enabled', () => {
    const activeV2Model = buildTrayMenuModel({
      info: {
        port: 5050,
        url: 'http://192.168.1.42:5050',
        connectedCount: 1,
        roomSettings: { allowClipboard: true, allowRemoteInput: true },
      },
      capabilities: {
        submenu: false,
        globalRevokeHotkey: false,
        statusBadge: false,
      },
    });
    assert.equal(activeV2Model.remoteInputActive, true);
    assert.match(activeV2Model.tooltip, /Remote Control Active/);
    const revokeItem = activeV2Model.items.find(
      (i) => i.id === ACTION_REVOKE_REMOTE_INPUT,
    );
    assert.ok(revokeItem);
    assert.equal(revokeItem.type, 'item');
    assert.equal(revokeItem.label, 'Revoke Remote Control');
    assert.equal(revokeItem.enabled, true);

    const inactiveModel = buildTrayMenuModel({
      info: {
        port: 5050,
        url: 'http://192.168.1.42:5050',
        connectedCount: 1,
        roomSettings: { allowClipboard: true, allowRemoteInput: false },
      },
      capabilities: {
        submenu: true,
        globalRevokeHotkey: true,
        statusBadge: true,
      },
    });
    assert.equal(inactiveModel.remoteInputActive, false);
    assert.equal(
      inactiveModel.tooltip.includes('Remote Control Active'),
      false,
    );
    assert.equal(
      inactiveModel.items.some((i) => i.id === ACTION_REVOKE_REMOTE_INPUT),
      false,
    );
  });
});

describe('createTrayController v3 remote input revoke and runtime capability fallback', () => {
  it('handles revoke_remote_input in-process, emits remoteInputActive, and supports runtime capability fallback', async () => {
    const fakeProc = createFakeTrayProcess();
    let allowRemoteInput = true;
    let revokeCalls = 0;

    const controller = createTrayController({
      getPort: () => 5050,
      platform: 'darwin',
      env: {},
      argv: [],
      pollIntervalMs: 0,
      helperPath: '/fake/airbridge-tray',
      spawnImpl: () => fakeProc,
      getStateSnapshot: () => ({
        port: 5050,
        url: 'http://192.168.1.50:5050',
        connectedCount: 1,
        roomSettings: { allowClipboard: true, allowRemoteInput },
        officeSecurity: { enabled: false },
      }),
      revokeRemoteInput: async () => {
        revokeCalls += 1;
        allowRemoteInput = false;
      },
      logger: { warn: () => {} },
    });

    try {
      assert.equal(controller.start().started, true);
      fakeProc.emitEvent({
        type: 'ready',
        backend: 'nsstatusbar',
        protocolVersion: 3,
        capabilities: {
          submenu: true,
          globalRevokeHotkey: true,
          statusBadge: true,
        },
      });
      await controller.refresh();

      assert.deepEqual(controller.getCapabilities(), {
        submenu: true,
        globalRevokeHotkey: true,
        statusBadge: true,
        dragDrop: false,
      });
      const activeUpdate =
        fakeProc.receivedCommands[fakeProc.receivedCommands.length - 1];
      assert.equal(activeUpdate.remoteInputActive, true);
      assert.ok(
        activeUpdate.items.some((i) => i.id === ACTION_REVOKE_REMOTE_INPUT),
      );

      // Simulate runtime hotkey registration fallback from helper
      fakeProc.emitEvent({
        type: 'capabilities',
        protocolVersion: 3,
        capabilities: {
          submenu: true,
          globalRevokeHotkey: false,
          statusBadge: true,
        },
      });
      await controller.refresh();
      assert.deepEqual(controller.getCapabilities(), {
        submenu: true,
        globalRevokeHotkey: false,
        statusBadge: true,
        dragDrop: false,
      });
      assert.equal(controller.isReady(), true);

      // Simulate revoke_remote_input action (from global hotkey or tray menu)
      await controller.handleAction(ACTION_REVOKE_REMOTE_INPUT);
      assert.equal(revokeCalls, 1);
      assert.equal(allowRemoteInput, false);

      const revokedUpdate =
        fakeProc.receivedCommands[fakeProc.receivedCommands.length - 1];
      assert.equal(revokedUpdate.remoteInputActive, undefined);
      assert.equal(
        revokedUpdate.items.some((i) => i.id === ACTION_REVOKE_REMOTE_INPUT),
        false,
      );
    } finally {
      controller.stop();
    }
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

  it('logs warnings and surfaces transient feedback on missing tokens, clipboard errors, autostart failures, and restart failures', async () => {
    const fakeProc = createFakeTrayProcess();
    const warnings = [];
    const secretToken = 'super-secret-host-token-123';
    const secretPin = '445566';
    let currentToken = null;
    let clipboardOutcome = false;
    let autostartStatus = 500;
    let restartMode = 'http_error';

    const controller = createTrayController({
      getPort: () => 5050,
      appDataDir: path.join(TMP_ROOT, 'feedback-test'),
      platform: 'darwin',
      env: {},
      argv: [],
      pollIntervalMs: 0,
      feedbackDurationMs: 40,
      helperPath: '/fake/airbridge-tray',
      spawnImpl: () => fakeProc,
      readHostTokenImpl: () => (currentToken ? { token: currentToken } : null),
      writeClipboardImpl: async () => clipboardOutcome,
      requestLocalApi: async ({ method, pathname }) => {
        if (pathname === '/api/info') {
          return {
            ok: true,
            status: 200,
            data: {
              port: 5050,
              url: 'http://192.168.1.99:5050',
              connectedCount: 1,
              officeSecurity: { enabled: true, pin: secretPin },
            },
          };
        }
        if (
          pathname === '/api/network-settings/autostart' &&
          method === 'GET'
        ) {
          return { ok: true, status: 200, data: { enabled: false } };
        }
        if (
          pathname === '/api/network-settings/autostart' &&
          method === 'POST'
        ) {
          return {
            ok: autostartStatus >= 200 && autostartStatus < 300,
            status: autostartStatus,
            data: { error: 'LaunchAgent write failed' },
          };
        }
        if (pathname === '/api/network-settings/restart') {
          if (restartMode === 'throw') {
            throw new Error(
              `Connection refused with ${secretToken} and ${secretPin}`,
            );
          }
          return {
            ok: false,
            status: 409,
            data: { error: 'Port already in use' },
          };
        }
        if (pathname === '/api/network-settings/stop') {
          return { ok: false, status: 503, data: { error: 'Unavailable' } };
        }
        return { ok: false, status: 404, data: null };
      },
      logger: { warn: (msg) => warnings.push(msg) },
    });

    const getLastUpdate = () => {
      const updates = fakeProc.receivedCommands.filter(
        (cmd) => cmd.type === 'update',
      );
      return updates[updates.length - 1];
    };

    try {
      assert.equal(controller.start().started, true);
      await controller.refresh();

      // 1. Missing token surfaces feedback and logs warnings instead of silently returning.
      await controller.handleAction('toggle_autostart');
      assert.match(getLastUpdate().tooltip, /Host auth token unavailable/);
      assert.ok(
        warnings.some(
          (w) =>
            w.includes('toggle_autostart') && w.includes('missing_host_token'),
        ),
      );

      await controller.handleAction('restart_server');
      const restartItemAfterMissingToken = getLastUpdate().items.find(
        (i) => i.id === 'restart_server',
      );
      assert.equal(restartItemAfterMissingToken.enabled, true);

      await controller.handleAction('quit_airbridge');
      assert.ok(
        warnings.some(
          (w) =>
            w.includes('quit_airbridge') && w.includes('missing_host_token'),
        ),
      );

      await controller.handleAction('copy_room_pin');
      assert.ok(
        warnings.some(
          (w) =>
            w.includes('copy_room_pin') && w.includes('missing_host_token'),
        ),
      );

      // Provide host token for authenticated failure cases.
      currentToken = secretToken;

      // 2. Clipboard write failures on copy_lan_url and copy_room_pin.
      clipboardOutcome = false;
      await controller.handleAction('copy_lan_url');
      assert.match(getLastUpdate().tooltip, /Failed to copy LAN URL/);
      assert.ok(
        warnings.some(
          (w) =>
            w.includes('copy_lan_url') && w.includes('clipboard_write_failed'),
        ),
      );

      await controller.handleAction('copy_room_pin');
      assert.match(getLastUpdate().tooltip, /Failed to copy Room PIN/);
      assert.ok(
        warnings.some(
          (w) =>
            w.includes('copy_room_pin') && w.includes('clipboard_write_failed'),
        ),
      );

      // 3. Autostart non-2xx error.
      autostartStatus = 500;
      await controller.handleAction('toggle_autostart');
      assert.match(
        getLastUpdate().tooltip,
        /Failed to update Launch at Startup/,
      );
      assert.ok(
        warnings.some(
          (w) => w.includes('toggle_autostart') && w.includes('status=500'),
        ),
      );

      // 4. Restart non-2xx error clears restarting state and re-enables Restart Server.
      restartMode = 'http_error';
      await controller.handleAction('restart_server');
      let lastUpdate = getLastUpdate();
      assert.match(lastUpdate.tooltip, /Failed to restart server/);
      assert.equal(
        lastUpdate.items.find((i) => i.id === 'restart_server').enabled,
        true,
      );
      assert.ok(
        warnings.some(
          (w) => w.includes('restart_server') && w.includes('status=409'),
        ),
      );

      // 5. Restart thrown error clears restarting state, re-enables Restart Server, and redacts secrets.
      restartMode = 'throw';
      await controller.handleAction('restart_server');
      lastUpdate = getLastUpdate();
      assert.match(lastUpdate.tooltip, /Failed to restart server/);
      assert.equal(
        lastUpdate.items.find((i) => i.id === 'restart_server').enabled,
        true,
      );

      // 6. Quit non-2xx error logs warning and shows feedback.
      await controller.handleAction('quit_airbridge');
      assert.match(getLastUpdate().tooltip, /Failed to quit AirBridge/);

      // Ensure no PIN or host runtime token leaked to warnings, tooltips, or labels.
      for (const msg of warnings) {
        assert.equal(msg.includes(secretToken), false);
        assert.equal(msg.includes(secretPin), false);
      }
      for (const cmd of fakeProc.receivedCommands) {
        const serialized = JSON.stringify(cmd);
        assert.equal(serialized.includes(secretToken), false);
        assert.equal(serialized.includes(secretPin), false);
      }

      // 7. Transient feedback expires automatically and restores normal running status.
      await new Promise((resolve) => setTimeout(resolve, 90));
      const restored = getLastUpdate();
      assert.match(restored.tooltip, /Running/);
      assert.equal(
        restored.items.find((i) => i.id === 'status_header').label,
        'AirBridge Running',
      );
    } finally {
      controller.stop();
    }
  });

  it('defaultWriteClipboard falls back across Linux clipboard utilities and returns false when all fail', async () => {
    const attempted = [];
    const fallbackOk = await defaultWriteClipboard('http://192.168.1.5:5050', {
      platform: 'linux',
      env: { WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' },
      spawn: (cmd) => {
        attempted.push(cmd);
        const proc = new EventEmitter();
        proc.unref = () => {};
        proc.stdin = Object.assign(new EventEmitter(), {
          end: () => {
            if (cmd === 'wl-copy') {
              setImmediate(() => proc.emit('error', new Error('ENOENT')));
            } else {
              setImmediate(() => proc.emit('close', 0, null));
            }
          },
        });
        return proc;
      },
    });
    assert.equal(fallbackOk, true);
    assert.deepEqual(attempted, ['wl-copy', 'xclip']);

    const allFailed = await defaultWriteClipboard('http://192.168.1.5:5050', {
      platform: 'linux',
      env: { DISPLAY: ':0' },
      spawn: () => {
        const proc = new EventEmitter();
        proc.unref = () => {};
        proc.stdin = Object.assign(new EventEmitter(), {
          end: () => {
            setImmediate(() => proc.emit('close', 1, null));
          },
        });
        return proc;
      },
    });
    assert.equal(allFailed, false);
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

  it(
    'parses one-level submenus, enforces depth and bounds, and emits v2 ready payload in tray_protocol.h',
    { skip: process.platform !== 'linux' },
    () => {
      const repoRoot = path.resolve(__dirname, '../..');
      const headerDir = path.join(repoRoot, 'tools', 'tray-helper', 'common');
      const testSrc = path.join(TMP_ROOT, 'tray_protocol_test.c');
      const testBin = path.join(TMP_ROOT, 'tray_protocol_test');

      fs.writeFileSync(
        testSrc,
        `#include <assert.h>
#include <stdio.h>
#include <string.h>
#include "tray_protocol.h"

int main(void) {
  TrayState st;
  char cmd[32];

  // 1. One-level submenu with items, checkboxes, separators, and a forbidden nested submenu.
  const char *line =
    "{\\"type\\":\\"update\\",\\"tooltip\\":\\"AirBridge (2 peers)\\",\\"items\\":["
      "{\\"type\\":\\"item\\",\\"id\\":\\"status_header\\",\\"label\\":\\"AirBridge Running\\",\\"enabled\\":false},"
      "{\\"type\\":\\"submenu\\",\\"id\\":\\"peer:menu:p1\\",\\"label\\":\\"Pixel 9\\",\\"enabled\\":true,\\"items\\":["
        "{\\"type\\":\\"item\\",\\"id\\":\\"peer:ring:p1\\",\\"label\\":\\"Ring Device\\",\\"enabled\\":true},"
        "{\\"type\\":\\"item\\",\\"id\\":\\"open_dashboard\\",\\"label\\":\\"Open in AirBridge\\",\\"enabled\\":true},"
        "{\\"type\\":\\"submenu\\",\\"id\\":\\"nested_bad\\",\\"label\\":\\"Nested\\",\\"items\\":[{\\"type\\":\\"item\\",\\"id\\":\\"deep\\",\\"label\\":\\"Deep\\"}]}"
      "]},"
      "{\\"type\\":\\"separator\\"},"
      "{\\"items\\":["
        "{\\"type\\":\\"item\\",\\"id\\":\\"send_clipboard_to_peers\\",\\"label\\":\\"Send Clipboard to Peers\\",\\"enabled\\":true},"
        "{\\"type\\":\\"separator\\"},"
        "{\\"type\\":\\"checkbox\\",\\"id\\":\\"toggle_host_clipboard_sync\\",\\"label\\":\\"Sync Host Clipboard\\",\\"enabled\\":true,\\"checked\\":true}"
      "],\\"type\\":\\"submenu\\",\\"id\\":\\"clipboard_settings_submenu\\",\\"label\\":\\"Clipboard Settings\\",\\"enabled\\":true}"
    "]}";

  assert(parse_command(line, &st, cmd, sizeof(cmd)) == 1);
  assert(strcmp(cmd, "update") == 0);
  assert(strcmp(st.tooltip, "AirBridge (2 peers)") == 0);
  assert(st.item_count == 4);

  assert(st.items[0].is_submenu == 0);
  assert(strcmp(st.items[0].id, "status_header") == 0);
  assert(st.items[0].enabled == 0);

  assert(st.items[1].is_submenu == 1);
  assert(strcmp(st.items[1].id, "peer:menu:p1") == 0);
  assert(strcmp(st.items[1].label, "Pixel 9") == 0);
  assert(st.items[1].child_count == 3);
  assert(strcmp(st.submenu_items[st.items[1].child_offset + 0].id, "peer:ring:p1") == 0);
  assert(strcmp(st.submenu_items[st.items[1].child_offset + 1].id, "open_dashboard") == 0);
  // Nested submenu's inner "items" array was skipped cleanly without adding extra pool items.
  assert(st.items[2].is_separator == 1);

  // Key-order independent submenu ("items" before "type":"submenu")
  assert(st.items[3].is_submenu == 1);
  assert(strcmp(st.items[3].id, "clipboard_settings_submenu") == 0);
  assert(st.items[3].child_count == 3);
  assert(strcmp(st.submenu_items[st.items[3].child_offset + 0].id, "send_clipboard_to_peers") == 0);
  assert(st.submenu_items[st.items[3].child_offset + 1].is_separator == 1);
  assert(st.submenu_items[st.items[3].child_offset + 2].is_checkbox == 1);
  assert(st.submenu_items[st.items[3].child_offset + 2].checked == 1);
  assert(st.submenu_item_count == 6);

  // 2. Verify emit_ready, emit_action, and emit_json_raw output JSON lines.
  emit_ready("appindicator");
  emit_action("peer:ring:p1");
  emit_json_raw("{\\"type\\":\\"unavailable\\",\\"reason\\":\\"test\\"}");
  return 0;
}
`,
        'utf8',
      );

      const ccRes = spawnSync(
        'gcc',
        [
          '-O2',
          '-Wall',
          '-Wextra',
          '-Werror',
          `-I${headerDir}`,
          '-o',
          testBin,
          testSrc,
        ],
        { encoding: 'utf8' },
      );
      assert.equal(ccRes.status, 0, ccRes.stderr || ccRes.stdout);

      const runRes = spawnSync(testBin, [], {
        encoding: 'utf8',
        timeout: 5000,
      });
      assert.equal(runRes.status, 0, runRes.stderr);
      const lines = runRes.stdout.trim().split('\n');
      assert.equal(lines.length, 3);
      const readyEvt = JSON.parse(lines[0]);
      assert.deepEqual(readyEvt, {
        type: 'ready',
        backend: 'appindicator',
        protocolVersion: 4,
        capabilities: {
          submenu: true,
          globalRevokeHotkey: false,
          statusBadge: false,
          dragDrop: false,
        },
      });
      const actionEvt = JSON.parse(lines[1]);
      assert.deepEqual(actionEvt, { type: 'action', id: 'peer:ring:p1' });
      const unavailableEvt = JSON.parse(lines[2]);
      assert.deepEqual(unavailableEvt, {
        type: 'unavailable',
        reason: 'test',
      });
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

  it('switches from flat menu to nested submenus on v2 ready and handles peer ring and clipboard actions', async () => {
    const fakeProc = createFakeTrayProcess();
    const state = {
      port: 5050,
      url: 'http://192.168.1.42:5050',
      connectedCount: 2,
      peers: [
        { id: 'phone_1', name: 'Pixel 9', os: 'Android' },
        { id: 'mac_1', name: 'Studio Mac', os: 'macOS' },
      ],
      officeSecurity: { enabled: false },
      hostClipboardSync: { paused: false, excludePasswords: true },
      roomSettings: { allowClipboard: true },
    };
    const rungIds = [];
    let pushedClipboardCount = 0;

    const controller = createTrayController({
      getPort: () => state.port,
      platform: 'darwin',
      env: {},
      argv: [],
      fallbackPollIntervalMs: 0,
      refreshDebounceMs: 10,
      helperPath: '/fake/airbridge-tray',
      spawnImpl: () => fakeProc,
      getStateSnapshot: () => ({
        ...state,
        peers: state.peers.map((p) => ({ ...p })),
        hostClipboardSync: { ...state.hostClipboardSync },
        roomSettings: { ...state.roomSettings },
      }),
      ringPeer: (actionId) => {
        rungIds.push(actionId);
        return { ok: true, feedback: 'Ringing Pixel 9...' };
      },
      sendClipboardToPeers: () => {
        pushedClipboardCount += 1;
        return { ok: true, feedback: 'Sent clipboard to peers' };
      },
      updateHostClipboardSync: (patch) => {
        state.hostClipboardSync = { ...state.hostClipboardSync, ...patch };
      },
      updateRoomClipboard: (allowClipboard) => {
        state.roomSettings = { ...state.roomSettings, allowClipboard };
      },
    });

    try {
      assert.equal(controller.start().started, true);
      await new Promise((resolve) => setTimeout(resolve, 25));

      // Before ready: flat menu fallback for legacy compatibility.
      assert.deepEqual(controller.getCapabilities(), {
        submenu: false,
        globalRevokeHotkey: false,
        statusBadge: false,
        dragDrop: false,
      });
      const initialCmd =
        fakeProc.receivedCommands[fakeProc.receivedCommands.length - 1];
      assert.equal(
        initialCmd.items.some((i) => i.type === 'submenu'),
        false,
      );

      // Legacy ready keeps flat menu.
      fakeProc.emitEvent({ type: 'ready', backend: 'nsstatusbar' });
      await new Promise((resolve) => setTimeout(resolve, 25));
      assert.deepEqual(controller.getCapabilities(), {
        submenu: false,
        globalRevokeHotkey: false,
        statusBadge: false,
        dragDrop: false,
      });
      const legacyCmd =
        fakeProc.receivedCommands[fakeProc.receivedCommands.length - 1];
      assert.equal(
        legacyCmd.items.some((i) => i.type === 'submenu'),
        false,
      );

      // v2 ready enables per-peer submenus and Clipboard Settings submenu.
      fakeProc.emitEvent({
        type: 'ready',
        backend: 'nsstatusbar',
        protocolVersion: 2,
        capabilities: { submenu: true },
      });
      await new Promise((resolve) => setTimeout(resolve, 25));
      assert.deepEqual(controller.getCapabilities(), {
        submenu: true,
        globalRevokeHotkey: false,
        statusBadge: false,
        dragDrop: false,
      });
      let latest =
        fakeProc.receivedCommands[fakeProc.receivedCommands.length - 1];
      assert.ok(
        latest.items.some(
          (i) => i.type === 'submenu' && i.id === peerMenuActionId('phone_1'),
        ),
      );
      assert.ok(
        latest.items.some(
          (i) =>
            i.type === 'submenu' && i.id === ACTION_CLIPBOARD_SETTINGS_SUBMENU,
        ),
      );

      // Peer ring action sets confirmation feedback.
      await controller.handleAction(peerRingActionId('phone_1'));
      assert.deepEqual(rungIds, [peerRingActionId('phone_1')]);
      latest = fakeProc.receivedCommands[fakeProc.receivedCommands.length - 1];
      assert.match(latest.tooltip, /Ringing Pixel 9/);

      // Send clipboard to peers action sets confirmation feedback.
      await controller.handleAction(ACTION_SEND_CLIPBOARD_TO_PEERS);
      assert.equal(pushedClipboardCount, 1);
      latest = fakeProc.receivedCommands[fakeProc.receivedCommands.length - 1];
      assert.match(latest.tooltip, /Sent clipboard to peers/);

      // Toggle all 3 clipboard settings checkboxes and verify submenu updates.
      await controller.handleAction('toggle_host_clipboard_sync');
      await controller.handleAction('toggle_exclude_passwords');
      await controller.handleAction('toggle_room_clipboard');
      assert.equal(state.hostClipboardSync.paused, true);
      assert.equal(state.hostClipboardSync.excludePasswords, false);
      assert.equal(state.roomSettings.allowClipboard, false);

      latest = fakeProc.receivedCommands[fakeProc.receivedCommands.length - 1];
      const clipSub = latest.items.find(
        (i) => i.id === ACTION_CLIPBOARD_SETTINGS_SUBMENU,
      );
      assert.equal(
        clipSub.items.find((c) => c.id === ACTION_SEND_CLIPBOARD_TO_PEERS)
          .enabled,
        false,
      );
      assert.equal(
        clipSub.items.find((c) => c.id === 'toggle_host_clipboard_sync')
          .checked,
        false,
      );
      assert.equal(
        clipSub.items.find((c) => c.id === 'toggle_exclude_passwords').checked,
        false,
      );
      assert.equal(
        clipSub.items.find((c) => c.id === 'toggle_room_clipboard').checked,
        false,
      );
    } finally {
      controller.stop();
    }
  });
});

describe('flat peer controls, 63-byte action IDs, PIN redaction, and clipboard settings', () => {
  it('generates deterministic peerRingActionId capped at 63 UTF-8 bytes', () => {
    const shortId = 'dev_0123456789abcdef';
    const shortAction = peerRingActionId(shortId);
    assert.equal(shortAction, `${PEER_RING_ACTION_PREFIX}${shortId}`);
    assert.equal(isPeerRingAction(shortAction), true);
    assert.ok(Buffer.byteLength(shortAction, 'utf8') <= MAX_ACTION_ID_BYTES);

    // Two long IDs sharing the same 60-byte prefix hash to distinct deterministic IDs <= 63 bytes.
    const prefix = 'a'.repeat(60);
    const idA = peerRingActionId(`${prefix}_alpha`);
    const idB = peerRingActionId(`${prefix}_beta`);
    assert.ok(Buffer.byteLength(idA, 'utf8') <= MAX_ACTION_ID_BYTES);
    assert.ok(Buffer.byteLength(idB, 'utf8') <= MAX_ACTION_ID_BYTES);
    assert.notEqual(idA, idB);
    assert.equal(idA, peerRingActionId(`${prefix}_alpha`));
    assert.equal(isPeerRingAction(idA), true);
    assert.equal(isPeerRingAction(idB), true);

    // Multi-byte UTF-8 ID that is short in characters but > 63 bytes also hashes cleanly.
    const utf8Id = '📱'.repeat(20);
    const utf8Action = peerRingActionId(utf8Id);
    assert.ok(Buffer.byteLength(utf8Action, 'utf8') <= MAX_ACTION_ID_BYTES);
    assert.match(utf8Action, /^peer:ring:sha:[a-f0-9]{16}$/);

    // Blank IDs and bare prefix are rejected.
    assert.equal(peerRingActionId('   '), '');
    assert.equal(peerRingActionId(null), '');
    assert.equal(isPeerRingAction(PEER_RING_ACTION_PREFIX), false);
    assert.equal(isMobileOs('Android'), true);
    assert.equal(isMobileOs(' iOS '), true);
    assert.equal(isMobileOs('macOS'), false);
    assert.equal(isMobileOs('Windows'), false);
  });

  it('renders top-3 peers, mobile Ring actions, desktop dashboard links, overflow item, and Clipboard Settings', () => {
    // 0 peers: Send Clipboard to Peers disabled
    const emptyModel = buildTrayMenuModel({
      info: {
        port: 5050,
        url: 'http://192.168.1.10:5050',
        connectedCount: 0,
        peers: [],
        hostClipboardSync: { paused: false, excludePasswords: true },
        roomSettings: { allowClipboard: true },
      },
    });
    const sendEmpty = emptyModel.items.find(
      (item) => item.id === ACTION_SEND_CLIPBOARD_TO_PEERS,
    );
    assert.ok(sendEmpty);
    assert.equal(sendEmpty.label, 'Send Clipboard to Peers');
    assert.equal(sendEmpty.enabled, false);

    // 3 peers: preserves order, mobile uses peer:ring:<id>, desktop uses open_dashboard, no overflow
    const threeModel = buildTrayMenuModel({
      info: {
        port: 5050,
        url: 'http://192.168.1.10:5050',
        connectedCount: 3,
        peers: [
          { id: 'dev_android', name: 'Pixel 9', os: 'Android' },
          { id: 'dev_mac', name: 'Studio Mac', os: 'macOS' },
          { id: 'dev_ios', name: 'iPhone 16', os: 'iOS' },
        ],
        hostClipboardSync: { paused: false, excludePasswords: true },
        roomSettings: { allowClipboard: true },
      },
    });
    const peersIdx = threeModel.items.findIndex(
      (item) => item.id === 'peers_info',
    );
    assert.ok(peersIdx >= 0);
    assert.equal(threeModel.items[peersIdx].label, 'Connected Peers: 3');
    assert.deepEqual(threeModel.items[peersIdx + 1], {
      type: 'item',
      id: 'peer:ring:dev_android',
      label: 'Ring Pixel 9',
      enabled: true,
    });
    assert.deepEqual(threeModel.items[peersIdx + 2], {
      type: 'item',
      id: 'open_dashboard',
      label: 'Studio Mac (Open Dashboard)',
      enabled: true,
    });
    assert.deepEqual(threeModel.items[peersIdx + 3], {
      type: 'item',
      id: 'peer:ring:dev_ios',
      label: 'Ring iPhone 16',
      enabled: true,
    });
    assert.equal(threeModel.items[peersIdx + 4].type, 'separator');

    const sendEnabled = threeModel.items.find(
      (item) => item.id === ACTION_SEND_CLIPBOARD_TO_PEERS,
    );
    assert.equal(sendEnabled.enabled, true);
    assert.equal(
      threeModel.items.find((item) => item.id === 'toggle_host_clipboard_sync')
        .checked,
      true,
    );
    assert.equal(
      threeModel.items.find((item) => item.id === 'toggle_exclude_passwords')
        .checked,
      true,
    );
    assert.equal(
      threeModel.items.find((item) => item.id === 'toggle_room_clipboard')
        .checked,
      true,
    );

    // 5 peers: renders first 3 + '+2 more in AirBridge...' item opening dashboard
    const fiveModel = buildTrayMenuModel({
      info: {
        port: 5050,
        url: 'http://192.168.1.10:5050',
        connectedCount: 5,
        peers: [
          { id: 'dev_1', name: 'Phone One', os: 'Android' },
          { id: 'dev_2', name: 'Laptop Two', os: 'Windows' },
          { id: 'dev_3', name: 'Phone Three', os: 'iOS' },
          { id: 'dev_4', name: 'Phone Four', os: 'Android' },
          { id: 'dev_5', name: 'Linux Box', os: 'Linux' },
        ],
        hostClipboardSync: { paused: true, excludePasswords: false },
        roomSettings: { allowClipboard: false },
      },
    });
    assert.match(fiveModel.tooltip, /Clipboard paused/);
    const fivePeersIdx = fiveModel.items.findIndex(
      (item) => item.id === 'peers_info',
    );
    assert.deepEqual(fiveModel.items[fivePeersIdx + MAX_VISIBLE_PEERS + 1], {
      type: 'item',
      id: 'open_dashboard',
      label: '+2 more in AirBridge...',
      enabled: true,
    });
    assert.equal(
      fiveModel.items.find((item) => item.id === ACTION_SEND_CLIPBOARD_TO_PEERS)
        .enabled,
      false,
    );
    assert.equal(
      fiveModel.items.find((item) => item.id === 'toggle_host_clipboard_sync')
        .checked,
      false,
    );
    assert.equal(
      fiveModel.items.find((item) => item.id === 'toggle_exclude_passwords')
        .checked,
      false,
    );
    assert.equal(
      fiveModel.items.find((item) => item.id === 'toggle_room_clipboard')
        .checked,
      false,
    );
  });

  it('sanitizes peer labels, redacts room PINs, and stays within 64 items and 63-byte IDs under 100 peers', () => {
    const manyPeers = Array.from({ length: 100 }, (_, i) => ({
      id: `${'x'.repeat(80)}_${i}`,
      name:
        i === 0 ? 'My\nPhone\t4821   Secret' : i === 1 ? '   ' : `Device ${i}`,
      os: i % 2 === 0 ? 'Android' : 'Linux',
    }));

    const model = buildTrayMenuModel({
      info: {
        port: 5050,
        url: 'http://192.168.1.10:5050',
        httpsUrl: 'https://192.168.1.10:5443',
        connectedCount: 100,
        peers: manyPeers,
        officeSecurity: { enabled: true, pin: '4821' },
        hostClipboardSync: { paused: false, excludePasswords: true },
        roomSettings: { allowClipboard: true },
      },
      feedbackMessage: 'Ringing My Phone 4821...',
    });

    assert.ok(
      model.items.length < 64,
      `Expected < 64 menu items, got ${model.items.length}`,
    );
    assert.equal(model.tooltip.includes('4821'), false);
    for (const item of model.items) {
      if (item.id) {
        assert.ok(
          Buffer.byteLength(item.id, 'utf8') <= MAX_ACTION_ID_BYTES,
          `Item ID ${item.id} exceeded ${MAX_ACTION_ID_BYTES} bytes`,
        );
      }
      if (item.label) {
        assert.equal(item.label.includes('4821'), false);
        assert.equal(/[\r\n\t]/.test(item.label), false);
      }
    }

    const peersIdx = model.items.findIndex((item) => item.id === 'peers_info');
    assert.equal(
      model.items[peersIdx + 1].label,
      'Ring My Phone [redacted] Secret',
    );
    assert.match(model.items[peersIdx + 2].label, /\(Open Dashboard\)$/);
    assert.equal(sanitizeMenuLabel('  Hello\r\n\tWorld  ', 10), 'Hello W...');
  });

  it('dispatches targeted ring_device events, manual clipboard push, and all three clipboard toggles in-process', async () => {
    const fakeProc = createFakeTrayProcess();
    const sentMessages = [];
    const sharedClips = [];
    const hostPolicyUpdates = [];
    const roomClipboardUpdates = [];
    let readClipResponse = { status: 'ok', text: 'Hello from desktop' };

    const longDeviceId = `${'dev_'.repeat(20)}pixel`;
    const state = {
      port: 5050,
      url: 'http://192.168.1.42:5050',
      connectedCount: 2,
      peers: [
        { id: longDeviceId, name: 'Pixel 9 (4821)', os: 'Android' },
        { id: 'dev_ios_1', name: 'iPhone 16', os: 'iOS' },
      ],
      hostClipboardSync: { paused: false, excludePasswords: true },
      roomSettings: { allowClipboard: true },
      officeSecurity: { enabled: true, pin: '4821' },
    };

    const controller = createTrayController({
      getPort: () => state.port,
      platform: 'darwin',
      env: {},
      argv: [],
      fallbackPollIntervalMs: 0,
      refreshDebounceMs: 10,
      helperPath: '/fake/airbridge-tray',
      spawnImpl: () => fakeProc,
      getStateSnapshot: () => ({
        ...state,
        peers: state.peers.map((p) => ({ ...p })),
        hostClipboardSync: { ...state.hostClipboardSync },
        roomSettings: { ...state.roomSettings },
        officeSecurity: { ...state.officeSecurity },
      }),
      sendToDevice: (targetId, payload) => {
        if (targetId === 'dev_ios_1') return false;
        sentMessages.push({ targetId, payload });
        return true;
      },
      getHostName: () => 'Studio Mac',
      readClipboardWithStatusImpl: async () => readClipResponse,
      shareClipboardText: async (text) => {
        sharedClips.push(text);
      },
      updateHostClipboardSync: async (patch) => {
        hostPolicyUpdates.push(patch);
        state.hostClipboardSync = { ...state.hostClipboardSync, ...patch };
        return state.hostClipboardSync;
      },
      updateRoomClipboard: async (allow) => {
        roomClipboardUpdates.push(allow);
        state.roomSettings.allowClipboard = allow;
        return allow;
      },
    });

    const getLastUpdate = () => {
      const updates = fakeProc.receivedCommands.filter(
        (cmd) => cmd.type === 'update',
      );
      return updates[updates.length - 1];
    };

    try {
      assert.equal(controller.start().started, true);
      await controller.refresh();

      // 1. Ringing long-ID Android peer dispatches targeted ring_device only to that peer and redacts PIN in feedback
      const hashedActionId = peerRingActionId(longDeviceId);
      await controller.handleAction(hashedActionId);
      assert.equal(sentMessages.length, 1);
      assert.equal(sentMessages[0].targetId, longDeviceId);
      assert.equal(sentMessages[0].payload.type, 'ring_device');
      assert.equal(sentMessages[0].payload.target, 'android');
      assert.equal(sentMessages[0].payload.targetDeviceId, longDeviceId);
      assert.equal(sentMessages[0].payload.from, 'Studio Mac');
      assert.match(
        getLastUpdate().tooltip,
        /Ringing Pixel 9 \(\[redacted\]\)\.\.\./,
      );
      assert.equal(getLastUpdate().tooltip.includes('4821'), false);

      // 2. Ringing an offline peer reports '<Device> is offline'
      await controller.handleAction(peerRingActionId('dev_ios_1'));
      assert.match(getLastUpdate().tooltip, /iPhone 16 is offline/);

      // 3. Ringing an unknown peer reports 'Peer is offline'
      await controller.handleAction('peer:ring:unknown_dev');
      assert.match(getLastUpdate().tooltip, /Peer is offline/);

      // 4. Send Clipboard to Peers pushes text and shows feedback
      await controller.handleAction(ACTION_SEND_CLIPBOARD_TO_PEERS);
      assert.deepEqual(sharedClips, ['Hello from desktop']);
      assert.match(getLastUpdate().tooltip, /Sent clipboard to peers/);

      // 5. Send Clipboard to Peers reports password exclusion, empty, oversized, unavailable, and disabled
      readClipResponse = { status: 'excluded', text: '' };
      await controller.handleAction(ACTION_SEND_CLIPBOARD_TO_PEERS);
      assert.match(getLastUpdate().tooltip, /Clipboard excluded/);

      readClipResponse = { status: 'empty', text: '   ' };
      await controller.handleAction(ACTION_SEND_CLIPBOARD_TO_PEERS);
      assert.match(getLastUpdate().tooltip, /Host clipboard is empty/);

      readClipResponse = { status: 'too_large', text: '' };
      await controller.handleAction(ACTION_SEND_CLIPBOARD_TO_PEERS);
      assert.match(getLastUpdate().tooltip, /Host clipboard text is too large/);

      readClipResponse = { status: 'unavailable', text: '' };
      await controller.handleAction(ACTION_SEND_CLIPBOARD_TO_PEERS);
      assert.match(getLastUpdate().tooltip, /Host clipboard unavailable/);

      // 6. Toggle Sync Host Clipboard -> pauses sync and updates checkbox + tooltip
      await controller.handleAction('toggle_host_clipboard_sync');
      assert.deepEqual(hostPolicyUpdates[0], { paused: true });
      assert.equal(
        getLastUpdate().items.find((i) => i.id === 'toggle_host_clipboard_sync')
          .checked,
        false,
      );
      assert.match(getLastUpdate().tooltip, /Clipboard paused/);

      // 7. Toggle Exclude Passwords -> updates checkbox
      await controller.handleAction('toggle_exclude_passwords');
      assert.deepEqual(hostPolicyUpdates[1], { excludePasswords: false });
      assert.equal(
        getLastUpdate().items.find((i) => i.id === 'toggle_exclude_passwords')
          .checked,
        false,
      );

      // 8. Toggle Allow Room Clipboard -> disables room clipboard and Send Clipboard to Peers
      await controller.handleAction('toggle_room_clipboard');
      assert.deepEqual(roomClipboardUpdates, [false]);
      assert.equal(
        getLastUpdate().items.find((i) => i.id === 'toggle_room_clipboard')
          .checked,
        false,
      );
      assert.equal(
        getLastUpdate().items.find(
          (i) => i.id === ACTION_SEND_CLIPBOARD_TO_PEERS,
        ).enabled,
        false,
      );

      // Clicking Send Clipboard to Peers while room clipboard is disabled reports disabled
      readClipResponse = { status: 'ok', text: 'Should not send' };
      await controller.handleAction(ACTION_SEND_CLIPBOARD_TO_PEERS);
      assert.match(getLastUpdate().tooltip, /Room clipboard sync is disabled/);
      assert.equal(sharedClips.length, 1);
    } finally {
      controller.stop();
    }
  });

  it('notifies clipboard host-sync and office room-settings callbacks so tray checkboxes stay in sync with web UI', async () => {
    const express = require('express');
    const { createClipboardRouter } = require('../routes/clipboard');
    const { createOfficeRouter } = require('../routes/office');
    const { BOOT_HOST_SECRET } = require('../middleware/auth');

    const hostSyncEvents = [];
    const roomSettingsEvents = [];
    let policy = { paused: false, excludePasswords: true };
    const mockState = {
      clipboardHistory: [],
      roomSettings: {
        roomName: 'AirBridge Room',
        maxParticipants: 0,
        allowUploads: true,
        allowChat: true,
        allowClipboard: true,
        collisionPolicy: 'auto_suffix',
        requireReceiveReview: false,
        allowRemoteMediaControl: false,
      },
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
      '/api/clipboard',
      createClipboardRouter({
        stateStore: mockStateStore,
        broadcast: () => {},
        getHostClipboardSyncPolicy: () => policy,
        updateHostClipboardSyncPolicy: async (patch) => {
          policy = { ...policy, ...patch };
          return policy;
        },
        onHostClipboardSyncUpdated: (next) => hostSyncEvents.push(next),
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
        onRoomSettingsUpdated: (settings) =>
          roomSettingsEvents.push({ allowClipboard: settings.allowClipboard }),
      }),
    );

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    try {
      const patchRes = await fetch(
        `http://127.0.0.1:${port}/api/clipboard/host-sync`,
        {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({ paused: true, excludePasswords: false }),
        },
      );
      assert.equal(patchRes.status, 200);
      assert.deepEqual(hostSyncEvents, [
        { paused: true, excludePasswords: false },
      ]);

      const roomRes = await fetch(
        `http://127.0.0.1:${port}/api/office/room-settings`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
          body: JSON.stringify({ allowClipboard: false }),
        },
      );
      assert.equal(roomRes.status, 200);
      assert.deepEqual(roomSettingsEvents, [{ allowClipboard: false }]);
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('readOsClipboardWithStatus reports excluded, empty, too_large, unavailable, and ok statuses', async () => {
    // macOS concealed pasteboard -> excluded
    const macExcluded = await readOsClipboardWithStatus({
      platform: 'darwin',
      execFile: (cmd, _args, _opts, cb) => {
        if (cmd === 'osascript') {
          cb(null, 'CONCEALED\n');
          return;
        }
        cb(new Error('pbpaste should not run when concealed'));
      },
      excludePasswords: true,
    });
    assert.deepEqual(macExcluded, { status: 'excluded', text: '' });

    // Windows exit code 3 -> excluded
    const winExcluded = await readOsClipboardWithStatus({
      platform: 'win32',
      execFile: (_cmd, _args, _opts, cb) => {
        const err = new Error('excluded');
        err.code = 3;
        cb(err, '');
      },
      excludePasswords: true,
    });
    assert.deepEqual(winExcluded, { status: 'excluded', text: '' });

    // Linux with no clipboard tools -> unavailable
    const linuxUnavailable = await readOsClipboardWithStatus({
      platform: 'linux',
      env: {},
      lookPath: () => '',
    });
    assert.deepEqual(linuxUnavailable, { status: 'unavailable', text: '' });

    // Linux oversized text -> too_large
    const linuxTooLarge = await readOsClipboardWithStatus({
      platform: 'linux',
      env: { DISPLAY: ':0' },
      lookPath: (name) => (name === 'xclip' ? '/usr/bin/xclip' : ''),
      execFile: (_cmd, _args, _opts, cb) => {
        cb(null, 'a'.repeat(MAX_CLIPBOARD_TEXT_BYTES + 1));
      },
    });
    assert.deepEqual(linuxTooLarge, { status: 'too_large', text: '' });

    // Linux normal text -> ok
    const linuxOk = await readOsClipboardWithStatus({
      platform: 'linux',
      env: { DISPLAY: ':0' },
      lookPath: (name) => (name === 'xclip' ? '/usr/bin/xclip' : ''),
      execFile: (_cmd, _args, _opts, cb) => {
        cb(null, 'copied snippet');
      },
    });
    assert.deepEqual(linuxOk, { status: 'ok', text: 'copied snippet' });
  });

  it('gates v4 drop events on dragDrop capability, stages files, shares URLs/text, and rejects unsafe drops without opening browser', async () => {
    const fakeProc = createFakeTrayProcess();
    const apiCalls = [];
    const sharedClips = [];
    let openBrowserCalls = 0;
    const waitTick = () => new Promise((resolve) => setTimeout(resolve, 20));

    const controller = createTrayController({
      getPort: () => 5050,
      platform: 'darwin',
      arch: 'arm64',
      env: {},
      argv: ['--hidden'],
      helperPath: '/tmp/fake-airbridge-tray',
      pollIntervalMs: 0,
      refreshDebounceMs: 0,
      feedbackDurationMs: 0,
      getHostToken: () => 'host-secret-token',
      getStateSnapshot: () => ({
        port: 5050,
        url: 'http://192.168.1.42:5050',
        connectedCount: 1,
        peers: [{ id: 'p1', name: 'iPhone', os: 'iOS' }],
        roomSettings: { allowClipboard: true },
        hostClipboardSync: { paused: false, excludePasswords: true },
      }),
      getAutostartStatus: () => ({ enabled: false }),
      shareClipboardText: async (text) => {
        sharedClips.push(text);
      },
      openUrlImpl: () => {
        openBrowserCalls += 1;
      },
      requestLocalApi: async (req) => {
        apiCalls.push(req);
        if (req.pathname === '/api/host/stage') {
          const first = req.body.paths[0];
          if (first.includes('symlink')) {
            return {
              ok: false,
              status: 403,
              data: { error: 'Access denied: symbolic links are not allowed' },
            };
          }
          if (first.includes('.secret')) {
            return {
              ok: false,
              status: 403,
              data: {
                error:
                  'Access denied: hidden dot-prefixed paths are not allowed',
              },
            };
          }
          return {
            ok: true,
            status: 200,
            data: {
              success: true,
              files: req.body.paths.map((p) => ({
                name: path.basename(p),
                relativePath: path.basename(p),
              })),
            },
          };
        }
        return { ok: true, status: 200, data: {} };
      },
      spawnImpl: () => fakeProc,
      logger: { warn: () => {} },
    });

    try {
      assert.equal(controller.start().started, true);

      // Drop before dragDrop capability is negotiated must be ignored.
      fakeProc.emitEvent({
        type: 'ready',
        backend: 'nsstatusbar',
        protocolVersion: 3,
        capabilities: { submenu: true },
      });
      fakeProc.emitEvent({ type: 'drop', paths: ['/tmp/ignored.txt'] });
      await waitTick();
      assert.equal(apiCalls.length, 0);

      // Negotiate v4 with dragDrop: true.
      fakeProc.emitEvent({
        type: 'ready',
        backend: 'nsstatusbar',
        protocolVersion: 4,
        capabilities: {
          submenu: true,
          globalRevokeHotkey: true,
          statusBadge: true,
          dragDrop: true,
        },
      });
      await waitTick();

      // 1. Single file drop -> POST /api/host/stage with host token.
      fakeProc.emitEvent({
        type: 'drop',
        paths: ['/Users/alice/notes.pdf'],
      });
      await waitTick();
      assert.equal(apiCalls.length, 1);
      assert.equal(apiCalls[0].pathname, '/api/host/stage');
      assert.equal(apiCalls[0].token, 'host-secret-token');
      assert.deepEqual(apiCalls[0].body, {
        paths: ['/Users/alice/notes.pdf'],
      });
      const latestAfterFile = fakeProc.receivedCommands.at(-1);
      assert.match(
        latestAfterFile.items.find((i) => i.id === 'status_header').label,
        /Shared notes\.pdf/,
      );

      // 2. Web URL drop -> shareClipboardText.
      fakeProc.emitEvent({
        type: 'drop',
        urls: ['https://example.com/docs'],
      });
      await waitTick();
      assert.deepEqual(sharedClips, ['https://example.com/docs']);
      const latestAfterUrl = fakeProc.receivedCommands.at(-1);
      assert.match(
        latestAfterUrl.items.find((i) => i.id === 'status_header').label,
        /Shared link to clipboard/,
      );

      // 3. Plain text drop -> shareClipboardText.
      fakeProc.emitEvent({
        type: 'drop',
        text: 'selected snippet',
      });
      await waitTick();
      assert.deepEqual(sharedClips, [
        'https://example.com/docs',
        'selected snippet',
      ]);
      const latestAfterText = fakeProc.receivedCommands.at(-1);
      assert.match(
        latestAfterText.items.find((i) => i.id === 'status_header').label,
        /Shared text to clipboard/,
      );

      // 4. Symlink rejection -> transient feedback.
      fakeProc.emitEvent({
        type: 'drop',
        paths: ['/tmp/symlink.txt'],
      });
      await waitTick();
      const latestAfterSymlink = fakeProc.receivedCommands.at(-1);
      assert.match(
        latestAfterSymlink.items.find((i) => i.id === 'status_header').label,
        /Symlinks cannot be shared/,
      );

      // 5. Hidden file rejection -> transient feedback.
      fakeProc.emitEvent({
        type: 'drop',
        paths: ['/tmp/.secret'],
      });
      await waitTick();
      const latestAfterHidden = fakeProc.receivedCommands.at(-1);
      assert.match(
        latestAfterHidden.items.find((i) => i.id === 'status_header').label,
        /Hidden files cannot be shared/,
      );

      // 6. Oversized payload flag and oversized text -> rejected safely.
      fakeProc.emitEvent({ type: 'drop', oversized: true });
      await waitTick();
      const latestAfterOversizedFlag = fakeProc.receivedCommands.at(-1);
      assert.match(
        latestAfterOversizedFlag.items.find((i) => i.id === 'status_header')
          .label,
        /Dropped payload is too large/,
      );

      fakeProc.emitEvent({
        type: 'drop',
        text: 'x'.repeat(MAX_CLIPBOARD_TEXT_BYTES + 1),
      });
      await waitTick();
      const latestAfterOversizedText = fakeProc.receivedCommands.at(-1);
      assert.match(
        latestAfterOversizedText.items.find((i) => i.id === 'status_header')
          .label,
        /Dropped text is too large/,
      );
      assert.equal(sharedClips.length, 2);
      assert.equal(openBrowserCalls, 0);
    } finally {
      controller.stop();
    }
  });
});
