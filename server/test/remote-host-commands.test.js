'use strict';

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  VALID_HOST_COMMAND_PRESETS,
  normalizeHostCommandPreset,
  normalizeRemoteHostCommandPresets,
  resolveCommandSpecForPreset,
  probeRemoteHostCommandCapabilities,
  createRemoteHostCommandExecutor,
} = require('../lib/osHostCommands');
const { StateStore } = require('../lib/stateStore');
const { createServerInfoBuilder } = require('../routes/info');
const { createOfficeRouter } = require('../routes/office');
const { createRemoteCommandsRouter } = require('../routes/remoteCommands');
const { BOOT_HOST_SECRET } = require('../middleware/auth');
const {
  clearSecurityEvents,
  getSecurityEvents,
} = require('../security/auditLog');

function startTestServer(app) {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(resolve));
}

describe('osHostCommands', () => {
  it('normalizes only fixed allowlisted preset identifiers', () => {
    assert.equal(normalizeHostCommandPreset('lock'), 'lock');
    assert.equal(normalizeHostCommandPreset(' SLEEP '), 'sleep');
    assert.equal(normalizeHostCommandPreset('display_off'), 'display_off');
    assert.equal(normalizeHostCommandPreset('shutdown'), null);
    assert.equal(normalizeHostCommandPreset('lock; rm -rf /'), null);
    assert.equal(normalizeHostCommandPreset(''), null);
    assert.equal(normalizeHostCommandPreset(null), null);
    assert.equal(normalizeHostCommandPreset(123), null);
    assert.deepEqual(VALID_HOST_COMMAND_PRESETS, [
      'lock',
      'sleep',
      'display_off',
    ]);
  });

  it('defaults all remoteHostCommandPresets flags to false', () => {
    assert.deepEqual(normalizeRemoteHostCommandPresets(undefined), {
      lock: false,
      sleep: false,
      displayOff: false,
    });
    assert.deepEqual(normalizeRemoteHostCommandPresets({ lock: true }), {
      lock: true,
      sleep: false,
      displayOff: false,
    });
    assert.deepEqual(
      normalizeRemoteHostCommandPresets(
        { sleep: true },
        { lock: true, sleep: false, displayOff: true },
      ),
      { lock: true, sleep: true, displayOff: true },
    );
  });

  it('resolves hardcoded OS-native binaries for macOS, Windows, and Linux without shells', () => {
    const fakeWhich = (available) => (bin) =>
      available.includes(bin) ? `/bin/${bin}` : null;

    // macOS
    const macCaps = probeRemoteHostCommandCapabilities({
      platform: 'darwin',
      whichSync: fakeWhich(['osascript', 'pmset']),
    });
    assert.deepEqual(macCaps.supportedPresets, [
      'lock',
      'sleep',
      'display_off',
    ]);
    assert.deepEqual(
      resolveCommandSpecForPreset('sleep', {
        platform: 'darwin',
        whichSync: fakeWhich(['pmset']),
      }),
      { file: '/bin/pmset', args: ['sleepnow'] },
    );
    assert.deepEqual(
      resolveCommandSpecForPreset('display_off', {
        platform: 'darwin',
        whichSync: fakeWhich(['pmset']),
      }),
      { file: '/bin/pmset', args: ['displaysleepnow'] },
    );

    // Windows
    const winCaps = probeRemoteHostCommandCapabilities({
      platform: 'win32',
      whichSync: fakeWhich(['rundll32.exe', 'powershell.exe']),
    });
    assert.deepEqual(winCaps.supportedPresets, [
      'lock',
      'sleep',
      'display_off',
    ]);
    assert.deepEqual(
      resolveCommandSpecForPreset('lock', {
        platform: 'win32',
        whichSync: fakeWhich(['rundll32.exe']),
      }),
      { file: '/bin/rundll32.exe', args: ['user32.dll,LockWorkStation'] },
    );

    // Linux partial support
    const linuxCaps = probeRemoteHostCommandCapabilities({
      platform: 'linux',
      whichSync: fakeWhich(['loginctl', 'systemctl']),
    });
    assert.deepEqual(linuxCaps.supportedPresets, ['lock', 'sleep']);
    assert.equal(
      resolveCommandSpecForPreset('display_off', {
        platform: 'linux',
        whichSync: fakeWhich(['loginctl', 'systemctl']),
      }),
      null,
    );
  });

  it('invokes execFile with shell: false and hardcoded args', async () => {
    const calls = [];
    const executor = createRemoteHostCommandExecutor({
      platform: 'darwin',
      whichSync: (bin) => (bin === 'pmset' ? '/usr/bin/pmset' : null),
      execFileImpl: (file, args, opts, cb) => {
        calls.push({ file, args, opts });
        cb(null, '', '');
      },
    });

    const result = await executor.executePreset('sleep');
    assert.equal(result.preset, 'sleep');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].file, '/usr/bin/pmset');
    assert.deepEqual(calls[0].args, ['sleepnow']);
    assert.equal(calls[0].opts.shell, false);
  });
});

describe('remote host commands stateStore & serverInfo', () => {
  it('defaults allowRemoteHostCommands and all presets to false on fresh and upgraded state', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-hostcmd-'));
    try {
      // Simulate legacy .airbridge_state.json without remoteHostCommands fields
      fs.writeFileSync(
        path.join(tmpDir, '.airbridge_state.json'),
        JSON.stringify({
          roomSettings: {
            roomName: 'Legacy Room',
            allowRemoteMediaControl: true,
          },
        }),
      );
      const store = new StateStore({ appDataDir: tmpDir });
      assert.equal(
        store.getState().roomSettings.allowRemoteHostCommands,
        false,
      );
      assert.deepEqual(store.getState().roomSettings.remoteHostCommandPresets, {
        lock: false,
        sleep: false,
        displayOff: false,
      });

      // Persist updated flags and verify reload
      store.getState().roomSettings.allowRemoteHostCommands = true;
      store.getState().roomSettings.remoteHostCommandPresets = {
        lock: true,
        sleep: false,
        displayOff: true,
      };
      await store.save();

      const reloaded = new StateStore({ appDataDir: tmpDir });
      assert.equal(
        reloaded.getState().roomSettings.allowRemoteHostCommands,
        true,
      );
      assert.deepEqual(
        reloaded.getState().roomSettings.remoteHostCommandPresets,
        {
          lock: true,
          sleep: false,
          displayOff: true,
        },
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('advertises remoteHostCommands and supported presets in serverInfo.capabilities', () => {
    const buildInfo = createServerInfoBuilder({
      getNetworkIps: () => ({ primaryIp: '192.168.1.10', allIps: [] }),
      PORT: 5050,
      getSanitizedHostname: () => 'TestHost',
      isWindows: false,
      isMac: true,
      isLinux: false,
      getSanitizedDownloadsDir: () => '~/Downloads',
      getUniqueDevices: () => [],
      getHostClipboardStatus: () => ({ available: false }),
      getRemoteHostCommandCapabilities: () => ({
        platform: 'darwin',
        supportedPresets: ['lock', 'sleep', 'display_off'],
      }),
    });

    const info = buildInfo({ req: null, state: {} });
    assert.equal(info.capabilities.remoteHostCommands, true);
    assert.deepEqual(info.capabilities.remoteHostCommandPresets, [
      'lock',
      'sleep',
      'display_off',
    ]);
    assert.equal(info.roomSettings.allowRemoteHostCommands, false);
    assert.deepEqual(info.roomSettings.remoteHostCommandPresets, {
      lock: false,
      sleep: false,
      displayOff: false,
    });
  });
});

describe('POST /api/remote-commands/preset and host-only room-settings', () => {
  beforeEach(() => {
    clearSecurityEvents();
  });

  it('enforces fail-closed authorization, cooldown, rate limit, audit logging, and preset dispatch', async () => {
    const state = {
      roomSettings: {
        roomName: 'Test Room',
        maxParticipants: 0,
        allowUploads: true,
        allowChat: true,
        allowClipboard: true,
        collisionPolicy: 'auto_suffix',
        requireReceiveReview: false,
        allowRemoteMediaControl: false,
        allowRemoteHostCommands: false,
        remoteHostCommandPresets: {
          lock: false,
          sleep: false,
          displayOff: false,
        },
      },
      officeSecurity: { enabled: false, pin: '1234', requireApproval: false },
      approvedDevices: [],
      pendingApprovalRequests: [],
    };
    const stateStore = {
      getState: () => state,
      save: async () => {},
    };
    const broadcasts = [];
    const executed = [];
    let currentTime = 1_000_000;

    const fakeExecutor = {
      getSupportedPresets: () => ['lock', 'sleep'],
      executePreset: async (preset) => {
        executed.push(preset);
        return { preset, executedAt: currentTime };
      },
    };

    const app = express();
    app.use(express.json());
    app.use(
      '/api/office',
      createOfficeRouter({
        stateStore,
        broadcast: (msg) => broadcasts.push(msg),
        getUniqueDevices: () => [],
      }),
    );
    app.use(
      '/api/remote-commands',
      createRemoteCommandsRouter({
        stateStore,
        executor: fakeExecutor,
        cooldownMs: 5000,
        rateLimitWindowMs: 60000,
        rateLimitMaxRequests: 3,
        now: () => currentTime,
      }),
    );

    const { server, baseUrl } = await startTestServer(app);
    try {
      // 1. Unverified request to update allowRemoteHostCommands fails with 403
      const unverifiedRes = await fetch(`${baseUrl}/api/office/room-settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ allowRemoteHostCommands: true }),
      });
      assert.equal(unverifiedRes.status, 403);
      assert.equal(state.roomSettings.allowRemoteHostCommands, false);

      // 2. Preset request while allowRemoteHostCommands is false fails with 403 + audit log
      const disabledRes = await fetch(`${baseUrl}/api/remote-commands/preset`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ preset: 'lock' }),
      });
      assert.equal(disabledRes.status, 403);
      const disabledBody = await disabledRes.json();
      assert.equal(disabledBody.code, 'REMOTE_HOST_COMMANDS_DISABLED');
      assert.equal(executed.length, 0);

      // 3. Verified host enables remote host commands + lock preset (sleep stays false)
      const hostUpdateRes = await fetch(`${baseUrl}/api/office/room-settings`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-airbridge-host-token': BOOT_HOST_SECRET,
        },
        body: JSON.stringify({
          allowRemoteHostCommands: true,
          remoteHostCommandPresets: { lock: true, displayOff: true },
        }),
      });
      assert.equal(hostUpdateRes.status, 200);
      assert.equal(state.roomSettings.allowRemoteHostCommands, true);
      assert.deepEqual(state.roomSettings.remoteHostCommandPresets, {
        lock: true,
        sleep: false,
        displayOff: true,
      });
      assert.ok(
        broadcasts.some((b) => b.type === 'room_settings_updated'),
        'expected room_settings_updated broadcast',
      );

      // 4. Disabled individual preset (sleep) fails with 403
      const sleepDisabledRes = await fetch(
        `${baseUrl}/api/remote-commands/preset`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ preset: 'sleep' }),
        },
      );
      assert.equal(sleepDisabledRes.status, 403);
      assert.equal((await sleepDisabledRes.json()).code, 'PRESET_DISABLED');

      // 5. Invalid preset fails with 400
      const invalidRes = await fetch(`${baseUrl}/api/remote-commands/preset`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ preset: 'reboot' }),
      });
      assert.equal(invalidRes.status, 400);
      assert.equal((await invalidRes.json()).code, 'INVALID_PRESET');

      // 6. Enabled & supported preset (lock) succeeds with 200
      const lockRes = await fetch(`${baseUrl}/api/remote-commands/preset`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ preset: 'lock' }),
      });
      assert.equal(lockRes.status, 200);
      const lockBody = await lockRes.json();
      assert.equal(lockBody.success, true);
      assert.equal(lockBody.preset, 'lock');
      assert.deepEqual(executed, ['lock']);

      // 7. Immediate repeat within 5s cooldown fails with 429 PRESET_COOLDOWN
      currentTime += 1000;
      const cooldownRes = await fetch(`${baseUrl}/api/remote-commands/preset`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ preset: 'lock' }),
      });
      assert.equal(cooldownRes.status, 429);
      const cooldownBody = await cooldownRes.json();
      assert.equal(cooldownBody.code, 'PRESET_COOLDOWN');
      assert.ok(Number(cooldownRes.headers.get('retry-after')) >= 1);

      // 8. Enabled but unsupported OS preset (display_off) returns 501
      currentTime += 6000;
      const unsupportedRes = await fetch(
        `${baseUrl}/api/remote-commands/preset`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ preset: 'display_off' }),
        },
      );
      assert.equal(unsupportedRes.status, 501);
      assert.equal((await unsupportedRes.json()).code, 'PRESET_UNSUPPORTED');

      // 9. 4th request within 60s window hits per-client rate limit (429 RATE_LIMITED)
      currentTime += 6000;
      const rateLimitRes = await fetch(
        `${baseUrl}/api/remote-commands/preset`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ preset: 'lock' }),
        },
      );
      assert.equal(rateLimitRes.status, 429);
      assert.equal((await rateLimitRes.json()).code, 'RATE_LIMITED');

      // 10. Audit log recorded rejections, execution, and rate limits
      const events = getSecurityEvents(50);
      assert.ok(
        events.some((e) => e.type === 'remote_host_command_executed'),
        'expected remote_host_command_executed audit event',
      );
      assert.ok(
        events.some((e) => e.type === 'remote_host_command_rejected'),
        'expected remote_host_command_rejected audit event',
      );
      assert.ok(
        events.some((e) => e.type === 'remote_host_command_rate_limited'),
        'expected remote_host_command_rate_limited audit event',
      );
    } finally {
      await closeServer(server);
    }
  });
});
