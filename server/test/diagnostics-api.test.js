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
