'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  enableAutostart,
  disableAutostart,
  getAutostartStatus,
} = require('../lib/autostart');

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-autostart-'));

after(() => {
  try {
    fs.rmSync(TMP_ROOT, { recursive: true, force: true });
  } catch {}
});

describe('cross-platform autostart module', () => {
  it('installs, reports, and removes macOS LaunchAgent without hardcoding PORT=5050', async () => {
    const homeDir = path.join(TMP_ROOT, 'macos-home');
    const calls = [];
    const execFileImpl = (cmd, args, _opts, cb) => {
      calls.push([cmd, ...args]);
      cb(null, '', '');
    };

    const enabled = await enableAutostart({
      platform: 'darwin',
      homeDir,
      projectRoot: '/Users/dev/airbridge',
      nodePath: '/opt/homebrew/bin/node',
      execFileImpl,
    });

    assert.equal(enabled.enabled, true);
    assert.equal(enabled.platform, 'darwin');
    assert.equal(enabled.method, 'launchd');
    assert.ok(
      enabled.path.endsWith('Library/LaunchAgents/com.airbridge.server.plist'),
    );

    const plist = fs.readFileSync(enabled.path, 'utf8');
    assert.match(plist, /com\.airbridge\.server/);
    assert.match(plist, /<key>AUTO_OPEN<\/key>/);
    assert.doesNotMatch(plist, /<key>PORT<\/key>/);
    assert.doesNotMatch(plist, /5050/);

    const status = await getAutostartStatus({ platform: 'darwin', homeDir });
    assert.equal(status.enabled, true);

    const disabled = await disableAutostart({
      platform: 'darwin',
      homeDir,
      execFileImpl,
    });
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.removed, true);
    assert.equal(fs.existsSync(enabled.path), false);
    assert.ok(calls.some((c) => c[0] === 'launchctl' && c[1] === 'load'));
  });

  it('installs, reports, and removes Windows Startup VBS without hardcoding PORT=5050', async () => {
    const homeDir = path.join(TMP_ROOT, 'win-home');
    const appDataDir = path.join(homeDir, 'AppData', 'Roaming');

    const enabled = await enableAutostart({
      platform: 'win32',
      homeDir,
      appDataDir,
      projectRoot: 'C:\\AirBridge',
      nodePath: 'C:\\Program Files\\nodejs\\node.exe',
    });

    assert.equal(enabled.enabled, true);
    assert.equal(enabled.platform, 'win32');
    assert.ok(
      enabled.path.endsWith(
        path.join(
          'Microsoft',
          'Windows',
          'Start Menu',
          'Programs',
          'Startup',
          'AirBridge.vbs',
        ),
      ),
    );

    const vbs = fs.readFileSync(enabled.path, 'utf8');
    assert.match(vbs, /AUTO_OPEN/);
    assert.doesNotMatch(vbs, /5050/);
    assert.doesNotMatch(vbs, /\bPORT\b/);

    const status = await getAutostartStatus({
      platform: 'win32',
      homeDir,
      appDataDir,
    });
    assert.equal(status.enabled, true);

    const disabled = await disableAutostart({
      platform: 'win32',
      homeDir,
      appDataDir,
    });
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.removed, true);
    assert.equal(fs.existsSync(enabled.path), false);
  });

  it('installs Linux systemd user unit when systemctl --user is available', async () => {
    const homeDir = path.join(TMP_ROOT, 'linux-systemd-home');
    const calls = [];
    const execFileImpl = (cmd, args, _opts, cb) => {
      calls.push([cmd, ...args]);
      cb(null, '', '');
    };

    const enabled = await enableAutostart({
      platform: 'linux',
      homeDir,
      projectRoot: '/home/dev/airbridge',
      nodePath: '/usr/bin/node',
      execFileImpl,
    });

    assert.equal(enabled.enabled, true);
    assert.equal(enabled.method, 'systemd');
    assert.ok(
      enabled.path.endsWith(
        path.join('.config', 'systemd', 'user', 'airbridge.service'),
      ),
    );

    const unit = fs.readFileSync(enabled.path, 'utf8');
    assert.match(unit, /Environment=AUTO_OPEN=false/);
    assert.doesNotMatch(unit, /PORT=5050/);

    const status = await getAutostartStatus({ platform: 'linux', homeDir });
    assert.equal(status.enabled, true);
    assert.equal(status.method, 'systemd');

    const disabled = await disableAutostart({
      platform: 'linux',
      homeDir,
      execFileImpl,
    });
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.removed, true);
    assert.equal(fs.existsSync(enabled.path), false);
    assert.ok(calls.some((c) => c[0] === 'systemctl' && c.includes('enable')));
  });

  it('falls back to Linux XDG autostart .desktop entry when systemctl --user is unavailable', async () => {
    const homeDir = path.join(TMP_ROOT, 'linux-xdg-home');
    const execFileImpl = (_cmd, _args, _opts, cb) => {
      const err = new Error('System has not been booted with systemd');
      err.code = 'ENOENT';
      cb(err);
    };

    const enabled = await enableAutostart({
      platform: 'linux',
      homeDir,
      projectRoot: '/home/dev/airbridge',
      nodePath: '/usr/bin/node',
      execFileImpl,
    });

    assert.equal(enabled.enabled, true);
    assert.equal(enabled.method, 'xdg-autostart');
    assert.ok(
      enabled.path.endsWith(
        path.join('.config', 'autostart', 'airbridge.desktop'),
      ),
    );

    const desktop = fs.readFileSync(enabled.path, 'utf8');
    assert.match(desktop, /\[Desktop Entry\]/);
    assert.match(desktop, /AUTO_OPEN=false/);
    assert.doesNotMatch(desktop, /PORT=5050/);

    const status = await getAutostartStatus({ platform: 'linux', homeDir });
    assert.equal(status.enabled, true);
    assert.equal(status.method, 'xdg-autostart');

    const disabled = await disableAutostart({
      platform: 'linux',
      homeDir,
      execFileImpl,
    });
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.removed, true);
    assert.equal(fs.existsSync(enabled.path), false);
  });
});
