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
