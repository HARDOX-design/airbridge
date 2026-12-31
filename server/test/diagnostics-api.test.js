const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { WebSocket } = require('ws');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-diag-test-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { server, stateStore } = require('../index');
const { BOOT_HOST_SECRET } = require('../middleware/auth');
const { createInfoRouter } = require('../routes/info');
const express = require('express');
const http = require('http');

after(async () => {
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

describe('GET /api/diagnostics', () => {
  it('returns active ports, interface flags, WebSocket client count, and OS-specific firewall commands', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const state = stateStore.getState();
    const prevSec = { ...state.officeSecurity };
    let ws = null;

    try {
      state.officeSecurity.enabled = false;

      // Connect one WebSocket client so activeClients >= 1
      ws = await new Promise((resolve, reject) => {
        const sock = new WebSocket(
          `ws://127.0.0.1:${port}/ws?id=dev_diag_1&name=DiagPeer`,
          {
            headers: { 'x-airbridge-simulated-peer': 'true' },
          },
        );
        sock.on('message', (raw) => {
          const msg = JSON.parse(raw.toString());
          if (msg.type === 'init') resolve(sock);
        });
        sock.on('error', reject);
      });

      const res = await fetch(`${baseUrl}/api/diagnostics`);
      assert.equal(res.status, 200);
      const data = await res.json();

      assert.equal(data.ok, true);
      assert.equal(data.ports.http, port);
      assert.ok(Array.isArray(data.interfaces));
      for (const iface of data.interfaces) {
        assert.equal(typeof iface.interface, 'string');
        assert.equal(typeof iface.address, 'string');
        assert.equal(typeof iface.isVirtual, 'boolean');
        assert.equal(typeof iface.isVpn, 'boolean');
        assert.equal(typeof iface.isPrimary, 'boolean');
      }

      assert.ok(data.websocket.activeClients >= 1);
      assert.ok(data.websocket.uniqueDevices >= 1);
      assert.ok(data.websocket.maxClients >= 1);

      assert.ok(['macos', 'windows', 'linux'].includes(data.firewall.hostOs));
      assert.ok(
        Array.isArray(data.firewall.commands.macos) &&
          data.firewall.commands.macos.length > 0,
      );
      assert.ok(
        Array.isArray(data.firewall.commands.windows) &&
          data.firewall.commands.windows.length > 0,
      );
      assert.ok(
        Array.isArray(data.firewall.commands.linux) &&
          data.firewall.commands.linux.length > 0,
      );

      // Verify commands reference the active HTTP port
      assert.ok(
        data.firewall.commands.windows[0].command.includes(String(port)),
      );
      assert.ok(data.firewall.commands.linux[0].command.includes(String(port)));
      assert.ok(
        data.firewall.commands.macos.some((entry) =>
          entry.command.includes(String(port)),
        ),
      );
    } finally {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.close();
      }
      state.officeSecurity = prevSec;
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('enforces Office Security auth so unauthenticated peers cannot inspect host diagnostics', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const state = stateStore.getState();
    const prevSec = { ...state.officeSecurity };

    try {
      state.officeSecurity = {
        ...state.officeSecurity,
        enabled: true,
        pin: '4821',
        requireApproval: false,
      };

      // Unauthenticated peer is rejected with 401 and no host details leak
      const unauthRes = await fetch(`${baseUrl}/api/diagnostics`, {
        headers: { 'x-airbridge-simulated-peer': 'true' },
      });
      assert.equal(unauthRes.status, 401);
      const unauthData = await unauthRes.json();
      assert.equal(unauthData.firewall, undefined);
      assert.equal(unauthData.interfaces, undefined);
      assert.equal(unauthData.officeSecurity, true);

      // Host request succeeds even when Office Security is enabled
      const hostRes = await fetch(`${baseUrl}/api/diagnostics`);
      assert.equal(hostRes.status, 200);
      const hostData = await hostRes.json();
      assert.equal(hostData.ok, true);
      assert.equal(hostData.isHost, true);

      // Authenticated peer with valid PIN succeeds
      const authedPeerRes = await fetch(`${baseUrl}/api/diagnostics`, {
        headers: {
          'x-airbridge-simulated-peer': 'true',
          'x-airbridge-pin': '4821',
        },
      });
      assert.equal(authedPeerRes.status, 200);
      const authedPeerData = await authedPeerRes.json();
      assert.equal(authedPeerData.ok, true);
      assert.equal(authedPeerData.isHost, false);
    } finally {
      state.officeSecurity = prevSec;
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('POST /api/diagnostics/open-firewall', () => {
  it('rejects non-host peer requests and unauthenticated host requests with HTTP 403', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // Simulated peer is rejected with 403
      const peerRes = await fetch(`${baseUrl}/api/diagnostics/open-firewall`, {
        method: 'POST',
        headers: { 'x-airbridge-simulated-peer': 'true' },
      });
      assert.equal(peerRes.status, 403);

      // Even with a valid host token, a simulated non-host peer is rejected with 403
      const peerWithTokenRes = await fetch(
        `${baseUrl}/api/diagnostics/open-firewall`,
        {
          method: 'POST',
          headers: {
            'x-airbridge-simulated-peer': 'true',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
        },
      );
      assert.equal(peerWithTokenRes.status, 403);

      // Missing host token on loopback is also rejected because isHostRequest(req, true) requires host token
      const missingTokenRes = await fetch(
        `${baseUrl}/api/diagnostics/open-firewall`,
        {
          method: 'POST',
        },
      );
      assert.equal(missingTokenRes.status, 403);
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('launches fixed OS firewall commands on macOS/Windows and returns supported: false on Linux', async () => {
    const runForPlatform = async ({ isMac, isWindows, isLinux }) => {
      const calls = [];
      const app = express();
      app.use(
        '/api',
        createInfoRouter({
          getNetworkIps: () => ({ primaryIp: '127.0.0.1', allIps: [] }),
          PORT: 5050,
          getSanitizedHostname: () => 'test-host',
          isWindows,
          isMac,
          isLinux,
          getSanitizedDownloadsDir: () => '/tmp',
          getUniqueDevices: () => [],
          stateStore,
          getHostBattery: async () => null,
          execFileImpl: (file, args, cb) => {
            calls.push({ file, args });
            cb(null, '', '');
          },
        }),
      );

      const testServer = http.createServer(app);
      await new Promise((resolve) =>
        testServer.listen(0, '127.0.0.1', resolve),
      );
      const port = testServer.address().port;

      try {
        const res = await fetch(
          `http://127.0.0.1:${port}/api/diagnostics/open-firewall`,
          {
            method: 'POST',
            headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
          },
        );
        const body = await res.json();
        return { status: res.status, body, calls };
      } finally {
        testServer.closeAllConnections?.();
        await new Promise((resolve) => testServer.close(resolve));
      }
    };

    const macResult = await runForPlatform({
      isMac: true,
      isWindows: false,
      isLinux: false,
    });
    assert.equal(macResult.status, 200);
    assert.deepEqual(macResult.body, {
      ok: true,
      supported: true,
      platform: 'macos',
    });
    assert.deepEqual(macResult.calls, [
      {
        file: 'open',
        args: [
          'x-apple.systempreferences:com.apple.preference.security?Firewall',
        ],
      },
    ]);

    const winResult = await runForPlatform({
      isMac: false,
      isWindows: true,
      isLinux: false,
    });
    assert.equal(winResult.status, 200);
    assert.deepEqual(winResult.body, {
      ok: true,
      supported: true,
      platform: 'windows',
    });
    assert.deepEqual(winResult.calls, [
      {
        file: 'mmc.exe',
        args: ['wf.msc'],
      },
    ]);

    const linuxResult = await runForPlatform({
      isMac: false,
      isWindows: false,
      isLinux: true,
    });
    assert.equal(linuxResult.status, 200);
    assert.deepEqual(linuxResult.body, {
      ok: true,
      supported: false,
      platform: 'linux',
    });
    assert.deepEqual(linuxResult.calls, []);
  });
});

describe('POST /api/diagnostics/apply-firewall-rule', () => {
  it('rejects non-host peer requests and unauthenticated host requests with HTTP 403', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const peerRes = await fetch(
        `${baseUrl}/api/diagnostics/apply-firewall-rule`,
        {
          method: 'POST',
          headers: { 'x-airbridge-simulated-peer': 'true' },
        },
      );
      assert.equal(peerRes.status, 403);

      const peerWithTokenRes = await fetch(
        `${baseUrl}/api/diagnostics/apply-firewall-rule`,
        {
          method: 'POST',
          headers: {
            'x-airbridge-simulated-peer': 'true',
            'x-airbridge-host-token': BOOT_HOST_SECRET,
          },
        },
      );
      assert.equal(peerWithTokenRes.status, 403);

      const missingTokenRes = await fetch(
        `${baseUrl}/api/diagnostics/apply-firewall-rule`,
        {
          method: 'POST',
        },
      );
      assert.equal(missingTokenRes.status, 403);
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('applies and verifies Windows firewall rules using runtime ports and handles partial verification', async () => {
    const runWindowsScenario = async ({
      httpsPort = null,
      failVerifyFor = null,
      bodyPayload = null,
    }) => {
      const calls = [];
      const app = express();
      app.use(express.json());
      app.use(
        '/api',
        createInfoRouter({
          getNetworkIps: () => ({ primaryIp: '127.0.0.1', allIps: [] }),
          PORT: 5050,
          getHttpPort: () => 5050,
          getHttpsPort: () => httpsPort,
          getSanitizedHostname: () => 'test-host',
          isWindows: true,
          isMac: false,
          isLinux: false,
          getSanitizedDownloadsDir: () => '/tmp',
          getUniqueDevices: () => [],
          stateStore,
          getHostBattery: async () => null,
          execFileImpl: (file, args, cb) => {
            calls.push({ file, args });
            if (file === 'powershell.exe') {
              return cb(null, '', '');
            }
            if (file === 'netsh') {
              const nameArg = args.find((a) => a.startsWith('name=')) || '';
              const ruleName = nameArg.slice('name='.length);
              if (failVerifyFor && ruleName.includes(failVerifyFor)) {
                return cb(null, 'No rules match the specified criteria.', '');
              }
              return cb(null, `Rule Name: ${ruleName}\r\nEnabled: Yes`, '');
            }
            return cb(new Error(`Unexpected executable: ${file}`));
          },
        }),
      );

      const testServer = http.createServer(app);
      await new Promise((resolve) =>
        testServer.listen(0, '127.0.0.1', resolve),
      );
      const port = testServer.address().port;

      try {
        const res = await fetch(
          `http://127.0.0.1:${port}/api/diagnostics/apply-firewall-rule`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-airbridge-host-token': BOOT_HOST_SECRET,
            },
            body: bodyPayload ? JSON.stringify(bodyPayload) : undefined,
          },
        );
        const body = await res.json();
        return { status: res.status, body, calls, port };
      } finally {
        testServer.closeAllConnections?.();
        await new Promise((resolve) => testServer.close(resolve));
      }
    };

    // Full apply & verify with HTTPS enabled and spoofed body ports ignored
    const full = await runWindowsScenario({
      httpsPort: 5443,
      bodyPayload: { httpPort: 9999, httpsPort: 8888 },
    });
    assert.equal(full.status, 200);
    assert.equal(full.body.ok, true);
    assert.equal(full.body.supported, true);
    assert.equal(full.body.platform, 'windows');
    assert.equal(full.body.applied, true);
    assert.equal(full.body.verified, true);
    assert.equal(full.body.rules.length, 3);
    assert.deepEqual(
      full.body.rules.map((r) => ({
        key: r.key,
        protocol: r.protocol,
        port: r.port,
        verified: r.verified,
      })),
      [
        { key: 'http', protocol: 'TCP', port: full.port, verified: true },
        { key: 'https', protocol: 'TCP', port: 5443, verified: true },
        { key: 'mdns', protocol: 'UDP', port: 5353, verified: true },
      ],
    );

    // Elevated powershell call replaces existing rules before adding new ones and ignores spoofed ports
    assert.equal(full.calls[0].file, 'powershell.exe');
    const psCmd = full.calls[0].args[full.calls[0].args.length - 1];
    assert.ok(psCmd.includes('-Verb RunAs'));
    assert.ok(psCmd.includes(`localport=${full.port}`));
    assert.ok(psCmd.includes('localport=5443'));
    assert.ok(psCmd.includes('localport=5353'));
    assert.ok(psCmd.includes('delete rule'));
    assert.ok(psCmd.includes('add rule'));
    assert.equal(psCmd.includes('9999'), false);
    assert.equal(psCmd.includes('8888'), false);

    // Followed by 3 read-only netsh show rule calls
    assert.equal(full.calls.length, 4);
    assert.equal(full.calls[1].file, 'netsh');
    assert.equal(full.calls[2].file, 'netsh');
    assert.equal(full.calls[3].file, 'netsh');

    // Partial verification when mDNS rule check fails
    const partial = await runWindowsScenario({
      httpsPort: null,
      failVerifyFor: 'mDNS',
    });
    assert.equal(partial.status, 200);
    assert.equal(partial.body.applied, true);
    assert.equal(partial.body.verified, false);
    assert.equal(partial.body.rules.length, 2);
    assert.equal(partial.body.rules[0].verified, true);
    assert.equal(partial.body.rules[1].verified, false);
  });

  it('returns clear non-fatal errors on UAC cancellation and command timeout', async () => {
    const runErrorScenario = async (errToReturn, stderr = '') => {
      const app = express();
      app.use(
        '/api',
        createInfoRouter({
          getNetworkIps: () => ({ primaryIp: '127.0.0.1', allIps: [] }),
          PORT: 5050,
          getSanitizedHostname: () => 'test-host',
          isWindows: true,
          isMac: false,
          isLinux: false,
          getSanitizedDownloadsDir: () => '/tmp',
          getUniqueDevices: () => [],
          stateStore,
          getHostBattery: async () => null,
          execFileImpl: (_file, _args, cb) => {
            cb(errToReturn, '', stderr);
          },
        }),
      );

      const testServer = http.createServer(app);
      await new Promise((resolve) =>
        testServer.listen(0, '127.0.0.1', resolve),
      );
      const port = testServer.address().port;

      try {
        const res = await fetch(
          `http://127.0.0.1:${port}/api/diagnostics/apply-firewall-rule`,
          {
            method: 'POST',
            headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
          },
        );
        const body = await res.json();
        return { status: res.status, body };
      } finally {
        testServer.closeAllConnections?.();
        await new Promise((resolve) => testServer.close(resolve));
      }
    };

    const uacCancel = await runErrorScenario(
      new Error('Command failed'),
      'Start-Process : This command cannot be run due to the error: The operation was canceled by the user.',
    );
    assert.equal(uacCancel.status, 400);
    assert.equal(uacCancel.body.ok, false);
    assert.equal(uacCancel.body.canceled, true);
    assert.equal(uacCancel.body.code, 'UAC_CANCELED');
    assert.equal(uacCancel.body.applied, false);
    assert.equal(uacCancel.body.verified, false);

    const timeoutErr = Object.assign(new Error('Process timed out'), {
      killed: true,
      code: 'ETIMEDOUT',
    });
    const timeoutRes = await runErrorScenario(timeoutErr);
    assert.equal(timeoutRes.status, 504);
    assert.equal(timeoutRes.body.ok, false);
    assert.equal(timeoutRes.body.code, 'TIMEOUT');
    assert.equal(timeoutRes.body.applied, false);
  });

  it('returns supported: false on macOS and Linux without running any commands', async () => {
    const runNonWindows = async ({ isMac, isLinux }) => {
      const calls = [];
      const app = express();
      app.use(
        '/api',
        createInfoRouter({
          getNetworkIps: () => ({ primaryIp: '127.0.0.1', allIps: [] }),
          PORT: 5050,
          getSanitizedHostname: () => 'test-host',
          isWindows: false,
          isMac,
          isLinux,
          getSanitizedDownloadsDir: () => '/tmp',
          getUniqueDevices: () => [],
          stateStore,
          getHostBattery: async () => null,
          execFileImpl: (file, args, cb) => {
            calls.push({ file, args });
            cb(null, '', '');
          },
        }),
      );

      const testServer = http.createServer(app);
      await new Promise((resolve) =>
        testServer.listen(0, '127.0.0.1', resolve),
      );
      const port = testServer.address().port;

      try {
        const res = await fetch(
          `http://127.0.0.1:${port}/api/diagnostics/apply-firewall-rule`,
          {
            method: 'POST',
            headers: { 'x-airbridge-host-token': BOOT_HOST_SECRET },
          },
        );
        const body = await res.json();
        return { status: res.status, body, calls };
      } finally {
        testServer.closeAllConnections?.();
        await new Promise((resolve) => testServer.close(resolve));
      }
    };

    const macRes = await runNonWindows({ isMac: true, isLinux: false });
    assert.equal(macRes.status, 200);
    assert.deepEqual(macRes.body, {
      ok: true,
      supported: false,
      platform: 'macos',
      applied: false,
      verified: false,
      rules: [],
    });
    assert.deepEqual(macRes.calls, []);

    const linuxRes = await runNonWindows({ isMac: false, isLinux: true });
    assert.equal(linuxRes.status, 200);
    assert.deepEqual(linuxRes.body, {
      ok: true,
      supported: false,
      platform: 'linux',
      applied: false,
      verified: false,
      rules: [],
    });
    assert.deepEqual(linuxRes.calls, []);
  });
});
