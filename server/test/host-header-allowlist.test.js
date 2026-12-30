const { describe, it, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const express = require('express');
const { WebSocket } = require('ws');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-host-allowlist-test-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');
process.env.DISABLE_HTTPS = '1';
process.env.AIRBRIDGE_NO_AUTO_OPEN = '1';
process.env.AIRBRIDGE_DISABLE_CLIPBOARD_POLL = '1';
process.env.NODE_ENV = 'test';

const {
  BOOT_HOST_SECRET,
  configureOriginSettings,
  getHostAddresses,
  isAllowedRequestHost,
  isAllowedBrowserOrigin,
  setAllowedOriginPorts,
  getSecurityEvents,
  clearSecurityEvents,
} = require('../middleware/auth');
const { enforceAllowedHost } = require('../security');
const { sanitizeMdnsLabel } = require('../lib/mdnsResponder');
const { createServerInfoBuilder } = require('../routes/info');
const { server, stateStore } = require('../index');

function httpRequest({
  port,
  method = 'GET',
  reqPath = '/api/info',
  headers = {},
}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => {
          let json = null;
          try {
            json = JSON.parse(body);
          } catch {}
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body,
            json,
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function attemptWsUpgrade({ port, host, origin }) {
  return new Promise((resolve) => {
    const headers = {};
    if (host) headers.Host = host;
    if (origin) headers.Origin = origin;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/`, { headers });
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      try {
        ws.terminate();
      } catch {}
      resolve(result);
    };
    const timer = setTimeout(
      () => finish({ ok: false, error: 'timeout' }),
      4000,
    );
    ws.once('open', () => {
      clearTimeout(timer);
      finish({ ok: true, status: 101 });
    });
    ws.once('unexpected-response', (_req, res) => {
      clearTimeout(timer);
      finish({ ok: false, status: res.statusCode });
    });
    ws.once('error', (err) => {
      clearTimeout(timer);
      finish({ ok: false, error: err.message });
    });
  });
}

beforeEach(() => {
  clearSecurityEvents();
  configureOriginSettings({
    publicUrl: '',
    allowedOrigins: '',
    warn: () => {},
  });
});

after(async () => {
  configureOriginSettings({
    publicUrl: '',
    allowedOrigins: '',
    warn: () => {},
  });
  try {
    if (server.listening) {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  } catch {}
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

describe('Host Header Allowlist Enforcement', () => {
  describe('isAllowedRequestHost unit tests', () => {
    const ports = { httpPort: 5050, httpsPort: 5443 };

    it('accepts loopback IPv4, localhost, bracketed IPv6 loopback, and trailing-dot DNS names', () => {
      assert.equal(
        isAllowedRequestHost(
          {
            headers: { host: '127.0.0.1:5050' },
            socket: { localPort: 5050 },
          },
          ports,
        ),
        true,
      );
      assert.equal(
        isAllowedRequestHost(
          {
            headers: { host: 'localhost:5050' },
            socket: { localPort: 5050 },
          },
          ports,
        ),
        true,
      );
      assert.equal(
        isAllowedRequestHost(
          {
            headers: { host: 'LOCALHOST.:5050' },
            socket: { localPort: 5050 },
          },
          ports,
        ),
        true,
      );
      assert.equal(
        isAllowedRequestHost(
          {
            headers: { host: '[::1]:5050' },
            socket: { localPort: 5050 },
          },
          ports,
        ),
        true,
      );
      assert.equal(
        isAllowedRequestHost(
          {
            headers: { host: '[0:0:0:0:0:0:0:1]:5050' },
            socket: { localPort: 5050 },
          },
          ports,
        ),
        true,
      );
      assert.equal(
        isAllowedRequestHost(
          {
            headers: { host: '[::1]:5443' },
            socket: { localPort: 5443, encrypted: true },
          },
          ports,
        ),
        true,
      );
    });

    it('accepts active LAN interface IPs, OS hostname, and .local mDNS hostnames', () => {
      const lanIpv4 = [...getHostAddresses()].find(
        (addr) => net.isIPv4(addr) && addr !== '127.0.0.1',
      );
      if (lanIpv4) {
        assert.equal(
          isAllowedRequestHost(
            {
              headers: { host: `${lanIpv4}:5050` },
              socket: { localPort: 5050 },
            },
            ports,
          ),
          true,
        );
      }

      const osHost = os.hostname().toLowerCase().replace(/\.$/, '');
      const cleanOsHost = osHost.replace(/\.local$/, '');
      const mdnsHost = `${sanitizeMdnsLabel(osHost)}.local`;

      assert.equal(
        isAllowedRequestHost(
          {
            headers: { host: `${osHost}:5050` },
            socket: { localPort: 5050 },
          },
          ports,
        ),
        true,
      );
      assert.equal(
        isAllowedRequestHost(
          {
            headers: { host: `${cleanOsHost}.local:5050` },
            socket: { localPort: 5050 },
          },
          ports,
        ),
        true,
      );
      assert.equal(
        isAllowedRequestHost(
          {
            headers: { host: `${mdnsHost}:5050` },
            socket: { localPort: 5050 },
          },
          ports,
        ),
        true,
      );
      assert.equal(
        isAllowedRequestHost(
          {
            headers: { host: `${mdnsHost}.:5050` },
            socket: { localPort: 5050 },
          },
          ports,
        ),
        true,
      );
    });

    it('normalizes default ports 80 for HTTP and 443 for HTTPS', () => {
      const defaultPorts = { httpPort: 80, httpsPort: 443 };
      assert.equal(
        isAllowedRequestHost(
          { headers: { host: 'localhost' }, socket: { localPort: 80 } },
          defaultPorts,
        ),
        true,
      );
      assert.equal(
        isAllowedRequestHost(
          { headers: { host: '127.0.0.1' }, socket: { localPort: 80 } },
          defaultPorts,
        ),
        true,
      );
      assert.equal(
        isAllowedRequestHost(
          {
            headers: { host: '[::1]' },
            socket: { localPort: 443, encrypted: true },
          },
          defaultPorts,
        ),
        true,
      );
      // Omitted port must fail when active ports are non-default (5050 / 5443)
      assert.equal(
        isAllowedRequestHost(
          { headers: { host: 'localhost' }, socket: { localPort: 5050 } },
          ports,
        ),
        false,
      );
      assert.equal(
        isAllowedRequestHost(
          {
            headers: { host: 'localhost' },
            socket: { localPort: 5443, encrypted: true },
          },
          ports,
        ),
        false,
      );
    });

    it('accepts configured AIRBRIDGE_PUBLIC_URL and AIRBRIDGE_ALLOWED_ORIGINS hosts and rejects wrong ports', () => {
      configureOriginSettings({
        publicUrl: 'https://airbridge.example.com',
        allowedOrigins:
          'http://192.168.1.50:5050, https://files.example.org:8443',
        warn: () => {},
      });

      const httpOnlyPorts = { httpPort: 5050, httpsPort: null };
      // Reverse-proxy HTTPS origin with omitted port over plain HTTP upstream socket
      assert.equal(
        isAllowedRequestHost(
          {
            headers: { host: 'airbridge.example.com' },
            socket: { localPort: 5050 },
          },
          httpOnlyPorts,
        ),
        true,
      );
      assert.equal(
        isAllowedRequestHost(
          {
            headers: { host: 'airbridge.example.com:443' },
            socket: { localPort: 5050 },
          },
          httpOnlyPorts,
        ),
        true,
      );
      assert.equal(
        isAllowedRequestHost(
          {
            headers: { host: 'airbridge.example.com:80' },
            socket: { localPort: 5050 },
          },
          httpOnlyPorts,
        ),
        false,
      );
      assert.equal(
        isAllowedRequestHost(
          {
            headers: { host: '192.168.1.50:5050' },
            socket: { localPort: 5050 },
          },
          httpOnlyPorts,
        ),
        true,
      );
      assert.equal(
        isAllowedRequestHost(
          {
            headers: { host: 'files.example.org:8443' },
            socket: { localPort: 5050 },
          },
          httpOnlyPorts,
        ),
        true,
      );
      assert.equal(
        isAllowedRequestHost(
          {
            headers: { host: 'files.example.org' },
            socket: { localPort: 5050 },
          },
          httpOnlyPorts,
        ),
        false,
      );
    });

    it('rejects external domains, wrong ports, missing Host, duplicate Host, and malformed Host headers', () => {
      const invalidCases = [
        { headers: {} },
        { headers: { host: '' } },
        { headers: { host: 'rebind.example:5050' } },
        { headers: { host: 'evil.local:5050' } },
        { headers: { host: 'localhost:3000' } },
        { headers: { host: '127.0.0.1:5443' }, socket: { localPort: 5050 } },
        {
          headers: { host: '127.0.0.1:5050' },
          socket: { localPort: 5443, encrypted: true },
        },
        { headers: { host: 'localhost:5050 ' } },
        { headers: { host: ' localhost:5050' } },
        { headers: { host: 'local host:5050' } },
        { headers: { host: 'localhost:5050/api/info' } },
        { headers: { host: 'localhost:5050\\path' } },
        { headers: { host: 'localhost:5050?foo=1' } },
        { headers: { host: 'localhost:5050#frag' } },
        { headers: { host: 'user@localhost:5050' } },
        { headers: { host: 'localhost:5050:5050' } },
        { headers: { host: '::1' } },
        { headers: { host: '::1:5050' } },
        { headers: { host: '[::1]:' } },
        { headers: { host: '[::1]:05050' } },
        { headers: { host: 'localhost:05050' } },
        { headers: { host: '127.0.0.1.:5050' } },
        { headers: { host: 'localhost..:5050' } },
        { headers: { host: 'localhost:5050,evil.example:5050' } },
        { headers: { host: ['localhost:5050', 'rebind.example:5050'] } },
        {
          headers: { host: 'localhost:5050' },
          rawHeaders: ['Host', 'localhost:5050', 'Host', 'rebind.example:5050'],
        },
      ];

      for (const req of invalidCases) {
        assert.equal(
          isAllowedRequestHost(req, ports),
          false,
          `Expected Host to be rejected: ${JSON.stringify(req)}`,
        );
      }
    });

    it('does not trust arbitrary X-Forwarded-Host even when AIRBRIDGE_TRUST_PROXY=1', () => {
      const prevTrustProxy = process.env.AIRBRIDGE_TRUST_PROXY;
      process.env.AIRBRIDGE_TRUST_PROXY = '1';
      try {
        assert.equal(
          isAllowedRequestHost(
            {
              headers: {
                host: 'rebind.example:5050',
                'x-forwarded-host': 'localhost:5050',
              },
              socket: { localPort: 5050 },
            },
            ports,
          ),
          false,
        );
        assert.equal(
          isAllowedBrowserOrigin(
            {
              headers: {
                host: 'rebind.example:5050',
                'x-forwarded-host': 'localhost:5050',
              },
              socket: { localPort: 5050 },
            },
            ports,
          ),
          false,
        );
      } finally {
        if (prevTrustProxy === undefined) {
          delete process.env.AIRBRIDGE_TRUST_PROXY;
        } else {
          process.env.AIRBRIDGE_TRUST_PROXY = prevTrustProxy;
        }
      }
    });
  });

  describe('buildServerInfo Host guard', () => {
    function makeBuilder() {
      return createServerInfoBuilder({
        getNetworkIps: () => ({
          primaryIp: '127.0.0.1',
          allIps: [{ address: '127.0.0.1', interface: 'lo' }],
        }),
        PORT: 5050,
        getHttpPort: () => 5050,
        getHttpsPort: () => null,
        getCertInfo: () => null,
        getTlsStatus: () => ({ status: 'disabled' }),
        getMdnsInfo: () => ({
          localHostname: 'airbridge.local',
          active: false,
        }),
        getSanitizedHostname: () => 'airbridge',
        isWindows: false,
        isMac: false,
        isLinux: true,
        getSanitizedDownloadsDir: () => '/tmp/uploads',
        getUniqueDevices: () => [],
      });
    }

    it('never issues hostToken or deviceToken when Host fails allowlist validation', () => {
      const builder = makeBuilder();

      const reboundInfo = builder({
        req: {
          headers: {
            host: 'rebind.example:5050',
            'sec-fetch-site': 'same-origin',
          },
          socket: { localPort: 5050, remoteAddress: '127.0.0.1' },
        },
        state: {},
        isHost: true,
        isAuthed: true,
        assignedDeviceId: 'dev_1',
        deviceTokenToReturn: 'signed-device-token',
      });
      assert.equal(reboundInfo.hostToken, undefined);
      assert.equal(reboundInfo.deviceToken, undefined);

      const missingHostInfo = builder({
        req: {
          headers: {},
          socket: { localPort: 5050, remoteAddress: '127.0.0.1' },
        },
        state: {},
        isHost: true,
        isAuthed: true,
        assignedDeviceId: 'dev_1',
        deviceTokenToReturn: 'signed-device-token',
      });
      assert.equal(missingHostInfo.hostToken, undefined);
      assert.equal(missingHostInfo.deviceToken, undefined);

      const allowedInfo = builder({
        req: {
          headers: {
            host: '127.0.0.1:5050',
            'sec-fetch-site': 'same-origin',
          },
          socket: { localPort: 5050, remoteAddress: '127.0.0.1' },
        },
        state: {},
        isHost: true,
        isAuthed: true,
        assignedDeviceId: 'dev_1',
        deviceTokenToReturn: 'signed-device-token',
      });
      assert.equal(allowedInfo.hostToken, BOOT_HOST_SECRET);
      assert.equal(allowedInfo.deviceToken, 'signed-device-token');
    });
  });

  describe('enforceAllowedHost middleware', () => {
    it('blocks untrusted Host headers with 403 and records a host_rejected audit event', async () => {
      const app = express();
      app.use(
        enforceAllowedHost((req) => ({
          httpPort: req.socket.localPort,
          httpsPort: null,
        })),
      );
      app.get('/api/ping', (_req, res) => res.json({ ok: true }));

      const testServer = http.createServer(app);
      await new Promise((resolve) =>
        testServer.listen(0, '127.0.0.1', resolve),
      );
      try {
        const { port } = testServer.address();
        const blocked = await httpRequest({
          port,
          reqPath: '/api/ping',
          headers: {
            Host: `rebind.example:${port}`,
            'Sec-Fetch-Site': 'same-origin',
          },
        });
        assert.equal(blocked.status, 403);
        assert.equal(blocked.json?.error, 'Host header is not allowed');

        const events = getSecurityEvents(10);
        assert.ok(
          events.some(
            (ev) =>
              ev.type === 'host_rejected' &&
              ev.detail.includes(`rebind.example:${port}`),
          ),
          `Expected host_rejected audit event, got: ${JSON.stringify(events)}`,
        );

        const allowed = await httpRequest({
          port,
          reqPath: '/api/ping',
          headers: { Host: `localhost:${port}` },
        });
        assert.equal(allowed.status, 200);
        assert.deepEqual(allowed.json, { ok: true });
      } finally {
        testServer.closeAllConnections?.();
        await new Promise((resolve) => testServer.close(resolve));
      }
    });
  });

  describe('Integration: DNS rebinding protection on live server', () => {
    it('rejects GET /api/info, GET /api/office/security-audit, and WebSocket upgrades with untrusted Host', async () => {
      if (!server.listening) {
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      }
      const { port } = server.address();
      setAllowedOriginPorts({ httpPort: port, httpsPort: null });

      // DNS-rebound GET /api/info with Sec-Fetch-Site: same-origin and no Origin
      const reboundInfo = await httpRequest({
        port,
        reqPath: '/api/info',
        headers: {
          Host: `rebind.example:${port}`,
          'Sec-Fetch-Site': 'same-origin',
        },
      });
      assert.equal(reboundInfo.status, 403);
      assert.equal(reboundInfo.json?.hostToken, undefined);
      assert.equal(reboundInfo.json?.deviceToken, undefined);

      // DNS-rebound GET /api/office/security-audit even if host token were known
      const reboundAudit = await httpRequest({
        port,
        reqPath: '/api/office/security-audit',
        headers: {
          Host: `rebind.example:${port}`,
          'Sec-Fetch-Site': 'same-origin',
          'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
        },
      });
      assert.equal(reboundAudit.status, 403);

      // DNS-rebound WebSocket upgrade
      const reboundWs = await attemptWsUpgrade({
        port,
        host: `rebind.example:${port}`,
      });
      assert.equal(reboundWs.ok, false);
      assert.equal(reboundWs.status, 403);

      // Legitimate loopback HTTP & WebSocket requests still succeed
      const legitInfo = await httpRequest({
        port,
        reqPath: '/api/info',
        headers: {
          Host: `127.0.0.1:${port}`,
          'Sec-Fetch-Site': 'same-origin',
        },
      });
      assert.equal(legitInfo.status, 200);
      assert.equal(legitInfo.json?.hostToken, BOOT_HOST_SECRET);

      const legitAudit = await httpRequest({
        port,
        reqPath: '/api/office/security-audit',
        headers: {
          Host: `localhost:${port}`,
          'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
        },
      });
      assert.equal(legitAudit.status, 200);
      assert.ok(Array.isArray(legitAudit.json?.events));
      assert.ok(
        legitAudit.json.events.some((ev) => ev.type === 'host_rejected'),
        'Expected host_rejected event recorded in security audit log',
      );

      const legitWs = await attemptWsUpgrade({
        port,
        host: `127.0.0.1:${port}`,
      });
      assert.equal(legitWs.ok, true);
      assert.equal(legitWs.status, 101);
    });
  });
});
