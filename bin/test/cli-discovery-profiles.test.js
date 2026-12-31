'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');

const dnsPacket = require('../../server/node_modules/dns-packet');

const { parseArgs, getHelpText } = require('../lib/args');
const { runCli } = require('../airbridge');
const {
  AIRBRIDGE_SERVICE_TYPE,
  DNS_TYPE_PTR,
  encodeDnsQuery,
  decodeDnsPacket,
  createDiscoveryAccumulator,
  discoverAirBridgeHosts,
} = require('../lib/mdnsDiscovery');
const {
  getHostsConfigPath,
  loadHostProfiles,
  upsertHostProfile,
  listHostProfiles,
  removeHostProfile,
  setDefaultHostProfile,
} = require('../lib/hostProfiles');
const {
  probeAirBridge,
  resolveCliConnectionTarget,
} = require('../lib/serverControl');

const TMP_ROOT = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-cli-disc-prof-'),
);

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

function buildMdnsResponsePacket({
  displayName = 'Studio Mac',
  hostname = 'studio-mac.local',
  ip = '192.168.1.20',
  httpPort = 5050,
  httpsPort = 5443,
  ttl = 120,
} = {}) {
  const serviceInstance = `${displayName}.${AIRBRIDGE_SERVICE_TYPE}`;
  const txtEntries = [
    Buffer.from('path=/', 'utf8'),
    Buffer.from(`http=${httpPort}`, 'utf8'),
  ];
  if (httpsPort) {
    txtEntries.push(Buffer.from(`https=${httpsPort}`, 'utf8'));
  }

  return dnsPacket.encode({
    type: 'response',
    id: 0,
    flags: dnsPacket.AUTHORITATIVE_ANSWER,
    answers: [
      {
        name: AIRBRIDGE_SERVICE_TYPE,
        type: 'PTR',
        ttl,
        data: serviceInstance,
      },
    ],
    additionals: [
      {
        name: serviceInstance,
        type: 'SRV',
        ttl,
        flush: true,
        data: {
          priority: 0,
          weight: 0,
          port: httpPort,
          target: hostname,
        },
      },
      {
        name: serviceInstance,
        type: 'TXT',
        ttl,
        flush: true,
        data: txtEntries,
      },
      {
        name: hostname,
        type: 'A',
        ttl,
        flush: true,
        data: ip,
      },
    ],
  });
}

function startMockAirBridgeServer({ requiredPin = null } = {}) {
  const sharedFiles = [{ name: 'report.pdf', size: 1024, isDirectory: false }];
  const clipboardItems = [{ text: 'hello from remote', ts: Date.now() }];

  const srv = http.createServer((req, res) => {
    const reqUrl = new URL(req.url, 'http://127.0.0.1');
    const pinHeader = req.headers['x-airbridge-pin'] || '';

    if (reqUrl.pathname === '/api/info') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          hostname: 'studio-mac.local',
          primaryIp: '127.0.0.1',
          allIps: ['127.0.0.1'],
          platform: 'darwin',
          port: srv.address().port,
          officeSecurity: { enabled: Boolean(requiredPin) },
          roomSettings: { roomName: 'Studio Room' },
        }),
      );
      return;
    }

    if (requiredPin && pinHeader !== requiredPin) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Invalid room PIN' }));
      return;
    }

    if (reqUrl.pathname === '/api/files' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ files: sharedFiles }));
      return;
    }

    if (reqUrl.pathname === '/api/clipboard' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ items: clipboardItems }));
      return;
    }

    if (reqUrl.pathname === '/api/clipboard' && req.method === 'POST') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        clipboardItems.unshift({ text: body.text, ts: Date.now() });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, item: clipboardItems[0] }));
      });
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  return new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      resolve({
        port,
        baseUrl: `http://127.0.0.1:${port}`,
        close: () =>
          new Promise((r) => {
            srv.closeAllConnections?.();
            srv.close(() => r());
          }),
      });
    });
  });
}

describe('Zero-dependency DNS-SD / mDNS packet encoding and decoding', () => {
  it('encodes _airbridge._tcp.local PTR query and decodes PTR/SRV/TXT/A responses with compression pointers', () => {
    const queryBuf = encodeDnsQuery(AIRBRIDGE_SERVICE_TYPE, DNS_TYPE_PTR);
    const decodedQuery = decodeDnsPacket(queryBuf);
    assert.ok(decodedQuery);
    assert.equal(decodedQuery.isResponse, false);
    assert.equal(decodedQuery.questions.length, 1);
    assert.equal(decodedQuery.questions[0].name, AIRBRIDGE_SERVICE_TYPE);
    assert.equal(decodedQuery.questions[0].type, DNS_TYPE_PTR);

    // Interop check with server/node_modules/dns-packet (used by server/lib/mdnsResponder.js)
    const responseBuf = buildMdnsResponsePacket({
      displayName: 'Studio Mac',
      hostname: 'studio-mac.local',
      ip: '192.168.1.20',
      httpPort: 5050,
      httpsPort: 5443,
    });
    const decodedResp = decodeDnsPacket(responseBuf);
    assert.ok(decodedResp);
    assert.equal(decodedResp.isResponse, true);

    const acc = createDiscoveryAccumulator();
    acc.ingestPacket(decodedResp, '192.168.1.20');
    const hosts = acc.getHosts();
    assert.equal(hosts.length, 1);
    assert.equal(hosts[0].displayName, 'Studio Mac');
    assert.equal(hosts[0].hostname, 'studio-mac.local');
    assert.equal(hosts[0].ip, '192.168.1.20');
    assert.equal(hosts[0].httpPort, 5050);
    assert.equal(hosts[0].httpsPort, 5443);
    assert.equal(hosts[0].baseUrl, 'http://192.168.1.20:5050');
    assert.equal(hosts[0].httpsUrl, 'https://192.168.1.20:5443');
    assert.equal(hosts[0].txt.path, '/');

    // Goodbye packet (TTL=0) removes the service instance
    const goodbyeBuf = buildMdnsResponsePacket({
      displayName: 'Studio Mac',
      hostname: 'studio-mac.local',
      ip: '192.168.1.20',
      ttl: 0,
    });
    acc.ingestPacket(decodeDnsPacket(goodbyeBuf), '192.168.1.20');
    assert.equal(acc.getHosts().length, 0);
  });

  it('safely returns null on truncated packets and cyclic DNS compression pointers', () => {
    assert.equal(decodeDnsPacket(Buffer.alloc(4)), null);
    assert.equal(decodeDnsPacket(null), null);

    // Cyclic compression pointer at offset 12 pointing back to offset 12 (0xc0, 0x0c)
    const cyclic = Buffer.from([
      0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
      0xc0, 0x0c, 0x00, 0x0c, 0x00, 0x01,
    ]);
    assert.equal(decodeDnsPacket(cyclic), null);
  });

  it('discovers hosts over mock UDP socket and degrades gracefully when port 5353 bind fails', async () => {
    const responseBuf = buildMdnsResponsePacket({
      displayName: 'Design Workstation',
      hostname: 'design-ws.local',
      ip: '192.168.1.44',
      httpPort: 5050,
      httpsPort: null,
    });

    const createMockSocket = () => {
      const sock = new EventEmitter();
      sock.bind = () => {
        queueMicrotask(() => sock.emit('listening'));
      };
      sock.addMembership = () => {};
      sock.setMulticastTTL = () => {};
      sock.setMulticastLoopback = () => {};
      sock.send = () => {
        setTimeout(() => {
          sock.emit('message', responseBuf, {
            address: '192.168.1.44',
            port: 5353,
          });
        }, 10);
      };
      sock.close = () => {};
      return sock;
    };

    const result = await discoverAirBridgeHosts({
      timeoutMs: 60,
      createSocket: createMockSocket,
      probeImpl: async () => ({
        status: 'ready',
        info: {
          hostname: 'design-ws.local',
          platform: 'linux',
          roomSettings: { roomName: 'Design Room' },
        },
      }),
    });

    assert.equal(result.hosts.length, 1);
    assert.equal(result.hosts[0].displayName, 'Design Workstation');
    assert.equal(result.hosts[0].baseUrl, 'http://192.168.1.44:5050');
    assert.equal(result.hosts[0].httpsUrl, null);
    assert.equal(result.hosts[0].reachable, true);
    assert.equal(result.hosts[0].roomName, 'Design Room');

    // Simulate UDP port 5353 + fallback bind failure
    const failingSocket = () => {
      const sock = new EventEmitter();
      sock.bind = () => {
        const err = new Error('bind EACCES');
        err.code = 'EACCES';
        queueMicrotask(() => sock.emit('error', err));
      };
      sock.close = () => {};
      return sock;
    };

    const failedResult = await discoverAirBridgeHosts({
      timeoutMs: 50,
      createSocket: failingSocket,
    });
    assert.deepEqual(failedResult.hosts, []);
    assert.match(failedResult.warning, /unavailable|EACCES/i);
  });
});

describe('Host profile store persistence, permissions, and redaction', () => {
  it('resolves XDG_CONFIG_HOME on POSIX and APPDATA on Windows', () => {
    const linuxPath = getHostsConfigPath({
      platform: 'linux',
      env: { XDG_CONFIG_HOME: '/tmp/xdg-cfg' },
      homeDir: '/home/alice',
    });
    assert.equal(
      linuxPath,
      path.join('/tmp/xdg-cfg', 'airbridge', 'hosts.json'),
    );

    const macFallback = getHostsConfigPath({
      platform: 'darwin',
      env: {},
      homeDir: '/Users/alice',
    });
    assert.equal(
      macFallback,
      path.join('/Users/alice', '.config', 'airbridge', 'hosts.json'),
    );

    const winPath = getHostsConfigPath({
      platform: 'win32',
      env: { APPDATA: 'C:\\Users\\Alice\\AppData\\Roaming' },
      homeDir: 'C:\\Users\\Alice',
    });
    assert.ok(winPath.endsWith(path.join('airbridge', 'hosts.json')));
    assert.ok(winPath.includes('AppData'));
  });

  it('persists profiles atomically with 0600 permissions when a PIN is saved and redacts PINs in list output', () => {
    const cfgPath = path.join(TMP_ROOT, 'perm-test', 'hosts.json');
    const saved = upsertHostProfile(
      {
        alias: 'studio',
        baseUrl: 'http://192.168.1.20:5050/',
        hostname: 'studio-mac.local',
        pin: '4321',
        setDefault: true,
      },
      { configPath: cfgPath },
    );

    assert.equal(saved.profile.baseUrl, 'http://192.168.1.20:5050');
    assert.equal(saved.redacted.hasPin, true);
    assert.equal(saved.redacted.pin, '****');
    assert.equal(saved.defaultHost, 'studio');

    if (process.platform !== 'win32') {
      const mode = fs.statSync(cfgPath).mode & 0o777;
      assert.equal(mode, 0o600);
    }

    const listed = listHostProfiles({ configPath: cfgPath });
    assert.equal(listed.hosts.length, 1);
    assert.equal(listed.hosts[0].pin, '****');
    assert.equal(listed.hosts[0].hasPin, true);
    assert.equal(listed.hosts[0].isDefault, true);
    assert.ok(!JSON.stringify(listed).includes('4321'));

    // Removing the default host clears defaultHost
    const removed = removeHostProfile('studio', { configPath: cfgPath });
    assert.equal(removed.removed, true);
    assert.equal(removed.clearedDefault, true);
    assert.equal(loadHostProfiles({ configPath: cfgPath }).defaultHost, null);

    // Rejects prototype-polluting or invalid aliases
    assert.throws(
      () =>
        upsertHostProfile(
          { alias: '__proto__', baseUrl: 'http://192.168.1.20:5050' },
          { configPath: cfgPath },
        ),
      /Invalid host alias/,
    );
  });
});

describe('Target resolution precedence and remote auto-start guard', () => {
  it('enforces CLI flags > --host-alias > env vars > default saved host > local 127.0.0.1:5050', () => {
    const cfgPath = path.join(TMP_ROOT, 'precedence', 'hosts.json');
    upsertHostProfile(
      {
        alias: 'studio',
        baseUrl: 'http://192.168.1.20:5050',
        hostname: 'studio.local',
        pin: '1111',
      },
      { configPath: cfgPath },
    );
    upsertHostProfile(
      {
        alias: 'office',
        baseUrl: 'http://192.168.1.30:5055',
        hostname: 'office.local',
        pin: '2222',
        setDefault: true,
      },
      { configPath: cfgPath },
    );

    // 5. Local loopback fallback when no default host, no env, no flags
    const emptyCfgPath = path.join(TMP_ROOT, 'precedence-empty', 'hosts.json');
    const localParsed = parseArgs(['ls'], {});
    const localTarget = resolveCliConnectionTarget(localParsed, {
      configPath: emptyCfgPath,
      env: {},
    });
    assert.equal(localTarget.baseUrl, 'http://127.0.0.1:5050');
    assert.equal(localTarget.targetSource, 'default-local');
    assert.equal(localTarget.disableAutoStart, false);

    // 4. Default saved host overrides local fallback and disables local auto-start
    const defaultParsed = parseArgs(['ls'], {});
    const defaultTarget = resolveCliConnectionTarget(defaultParsed, {
      configPath: cfgPath,
      env: {},
    });
    assert.equal(defaultTarget.baseUrl, 'http://192.168.1.30:5055');
    assert.equal(defaultTarget.pin, '2222');
    assert.equal(defaultTarget.targetSource, 'default-host');
    assert.equal(defaultTarget.disableAutoStart, true);

    // 3. Env vars override default saved host
    const envOnly = {
      AIRBRIDGE_URL: 'http://10.0.0.8:6060',
      AIRBRIDGE_PIN: '3333',
    };
    const envTarget = resolveCliConnectionTarget(parseArgs(['ls'], envOnly), {
      configPath: cfgPath,
      env: envOnly,
    });
    assert.equal(envTarget.baseUrl, 'http://10.0.0.8:6060');
    assert.equal(envTarget.pin, '3333');
    assert.equal(envTarget.targetSource, 'env');
    assert.equal(envTarget.disableAutoStart, true);

    // 3b. AIRBRIDGE_HOST + AIRBRIDGE_PORT
    const envHostPort = {
      AIRBRIDGE_HOST: '10.0.0.9',
      AIRBRIDGE_PORT: '7070',
    };
    const envHostTarget = resolveCliConnectionTarget(
      parseArgs(['ls'], envHostPort),
      { configPath: cfgPath, env: envHostPort },
    );
    assert.equal(envHostTarget.baseUrl, 'http://10.0.0.9:7070');
    assert.equal(envHostTarget.disableAutoStart, true);

    // 3c. AIRBRIDGE_HOST_ALIAS
    const envAlias = { AIRBRIDGE_HOST_ALIAS: 'studio' };
    const envAliasTarget = resolveCliConnectionTarget(
      parseArgs(['ls'], envAlias),
      { configPath: cfgPath, env: envAlias },
    );
    assert.equal(envAliasTarget.baseUrl, 'http://192.168.1.20:5050');
    assert.equal(envAliasTarget.pin, '1111');
    assert.equal(envAliasTarget.disableAutoStart, true);

    // 2. --host-alias overrides env vars
    const aliasTarget = resolveCliConnectionTarget(
      parseArgs(['ls', '--host-alias', 'studio'], envOnly),
      { configPath: cfgPath, env: envOnly },
    );
    assert.equal(aliasTarget.baseUrl, 'http://192.168.1.20:5050');
    assert.equal(aliasTarget.pin, '1111');
    assert.equal(aliasTarget.targetSource, 'host-alias');
    assert.equal(aliasTarget.disableAutoStart, true);

    // 1. Explicit CLI flags override --host-alias and env vars
    const cliTarget = resolveCliConnectionTarget(
      parseArgs(
        [
          'ls',
          '--host-alias',
          'studio',
          '--url',
          'http://172.16.0.5:8080',
          '--pin',
          '9999',
        ],
        envOnly,
      ),
      { configPath: cfgPath, env: envOnly },
    );
    assert.equal(cliTarget.baseUrl, 'http://172.16.0.5:8080');
    assert.equal(cliTarget.pin, '9999');
    assert.equal(cliTarget.targetSource, 'cli');
    assert.equal(cliTarget.disableAutoStart, true);

    // Help text documents discover, hosts, --host-alias, --remember, and env vars
    const help = getHelpText();
    assert.match(help, /airbridge discover\|scan/);
    assert.match(help, /airbridge hosts/);
    assert.match(help, /--host-alias/);
    assert.match(help, /--remember/);
    assert.match(help, /AIRBRIDGE_PIN/);
  });

  it('preserves empty-string --pin, HTTPS/IPv6 --host-alias --port overrides, profile PIN ordering, and loopback AIRBRIDGE_URL auto-start guard', () => {
    const cfgPath = path.join(TMP_ROOT, 'precedence-edge-cases', 'hosts.json');
    upsertHostProfile(
      {
        alias: 'secure',
        baseUrl: 'https://192.168.1.40:5443',
        hostname: 'secure.local',
        pin: '4444',
      },
      { configPath: cfgPath },
    );
    upsertHostProfile(
      {
        alias: 'ipv6-secure',
        baseUrl: 'https://[::1]:5443',
        hostname: 'ipv6-secure.local',
        pin: '6666',
      },
      { configPath: cfgPath },
    );
    upsertHostProfile(
      {
        alias: 'nopin',
        baseUrl: 'http://192.168.1.45:5050',
      },
      { configPath: cfgPath },
    );
    upsertHostProfile(
      {
        alias: 'default-office',
        baseUrl: 'http://192.168.1.50:5055',
        hostname: 'office.local',
        pin: '5555',
        setDefault: true,
      },
      { configPath: cfgPath },
    );

    // Empty-string --pin does not fall back to AIRBRIDGE_PIN or saved profile PIN
    const envWithPin = { AIRBRIDGE_PIN: '3333' };
    const emptyPinAlias = resolveCliConnectionTarget(
      parseArgs(['ls', '--host-alias', 'secure', '--pin', ''], envWithPin),
      { configPath: cfgPath, env: envWithPin },
    );
    assert.equal(emptyPinAlias.pin, '');
    assert.equal(emptyPinAlias.targetSource, 'host-alias');

    const emptyPinEnvAlias = resolveCliConnectionTarget(
      parseArgs(['ls', '--pin', ''], {
        AIRBRIDGE_HOST_ALIAS: 'secure',
        AIRBRIDGE_PIN: '3333',
      }),
      {
        configPath: cfgPath,
        env: { AIRBRIDGE_HOST_ALIAS: 'secure', AIRBRIDGE_PIN: '3333' },
      },
    );
    assert.equal(emptyPinEnvAlias.pin, '');
    assert.equal(emptyPinEnvAlias.targetSource, 'env-host-alias');

    const emptyPinDefault = resolveCliConnectionTarget(
      parseArgs(['ls', '--pin', ''], envWithPin),
      { configPath: cfgPath, env: envWithPin },
    );
    assert.equal(emptyPinDefault.pin, '');
    assert.equal(emptyPinDefault.targetSource, 'default-host');

    const emptyPinUrl = resolveCliConnectionTarget(
      parseArgs(
        ['ls', '--url', 'http://127.0.0.1:5050', '--pin', ''],
        envWithPin,
      ),
      { configPath: cfgPath, env: envWithPin },
    );
    assert.equal(emptyPinUrl.pin, '');
    assert.equal(emptyPinUrl.targetSource, 'cli');

    // --host-alias with --port over HTTPS preserves https: protocol and IPv6 brackets
    const httpsPortOverride = resolveCliConnectionTarget(
      parseArgs(['ls', '--host-alias', 'secure', '--port', '8443'], {}),
      { configPath: cfgPath, env: {} },
    );
    assert.equal(httpsPortOverride.host, '192.168.1.40');
    assert.equal(httpsPortOverride.port, 8443);
    assert.equal(httpsPortOverride.baseUrl, 'https://192.168.1.40:8443');
    assert.equal(httpsPortOverride.url, 'https://192.168.1.40:8443');
    assert.equal(httpsPortOverride.portExplicit, true);
    assert.equal(httpsPortOverride.hostAlias, 'secure');
    assert.equal(httpsPortOverride.hostname, 'secure.local');
    assert.equal(httpsPortOverride.disableAutoStart, true);

    const ipv6PortOverride = resolveCliConnectionTarget(
      parseArgs(['ls', '--host-alias', 'ipv6-secure', '--port', '9443'], {}),
      { configPath: cfgPath, env: {} },
    );
    assert.equal(ipv6PortOverride.host, '[::1]');
    assert.equal(ipv6PortOverride.port, 9443);
    assert.equal(ipv6PortOverride.baseUrl, 'https://[::1]:9443');
    assert.equal(ipv6PortOverride.url, 'https://[::1]:9443');
    assert.equal(ipv6PortOverride.disableAutoStart, true);

    // PIN fallback ordering across profile sources:
    // --host-alias prefers profile.pin over AIRBRIDGE_PIN, falling back to AIRBRIDGE_PIN if profile has no PIN
    const aliasPrefersProfilePin = resolveCliConnectionTarget(
      parseArgs(['ls', '--host-alias', 'secure'], envWithPin),
      { configPath: cfgPath, env: envWithPin },
    );
    assert.equal(aliasPrefersProfilePin.pin, '4444');

    const aliasFallsBackToEnvPin = resolveCliConnectionTarget(
      parseArgs(['ls', '--host-alias', 'nopin'], envWithPin),
      { configPath: cfgPath, env: envWithPin },
    );
    assert.equal(aliasFallsBackToEnvPin.pin, '3333');
    assert.equal(aliasFallsBackToEnvPin.hostname, null);

    // AIRBRIDGE_HOST_ALIAS and defaultHost prefer AIRBRIDGE_PIN over profile.pin
    const envAliasPrefersEnvPin = resolveCliConnectionTarget(
      parseArgs(['ls'], {
        AIRBRIDGE_HOST_ALIAS: 'secure',
        AIRBRIDGE_PIN: '3333',
      }),
      {
        configPath: cfgPath,
        env: { AIRBRIDGE_HOST_ALIAS: 'secure', AIRBRIDGE_PIN: '3333' },
      },
    );
    assert.equal(envAliasPrefersEnvPin.pin, '3333');
    assert.equal(envAliasPrefersEnvPin.targetSource, 'env-host-alias');

    const defaultHostPrefersEnvPin = resolveCliConnectionTarget(
      parseArgs(['ls'], envWithPin),
      { configPath: cfgPath, env: envWithPin },
    );
    assert.equal(defaultHostPrefersEnvPin.pin, '3333');
    assert.equal(defaultHostPrefersEnvPin.targetSource, 'default-host');

    // Loopback AIRBRIDGE_URL still disables auto-start unconditionally
    const loopbackEnvUrl = { AIRBRIDGE_URL: 'http://127.0.0.1:5050' };
    const loopbackEnvTarget = resolveCliConnectionTarget(
      parseArgs(['ls'], loopbackEnvUrl),
      { configPath: cfgPath, env: loopbackEnvUrl },
    );
    assert.equal(loopbackEnvTarget.host, '127.0.0.1');
    assert.equal(loopbackEnvTarget.port, 5050);
    assert.equal(loopbackEnvTarget.baseUrl, 'http://127.0.0.1:5050');
    assert.equal(loopbackEnvTarget.url, 'http://127.0.0.1:5050');
    assert.equal(loopbackEnvTarget.targetSource, 'env');
    assert.equal(loopbackEnvTarget.disableAutoStart, true);
  });
});

describe('CLI end-to-end discover, hosts, --host-alias, --remember, and env var auth', () => {
  it('runs discover (and scan alias) with table, JSON, and clean empty fallback hints', async () => {
    const cfgPath = path.join(TMP_ROOT, 'cli-discover', 'hosts.json');

    const tableIo = createCaptureIo({
      hostsConfigPath: cfgPath,
      discoverHostsImpl: async () => ({
        hosts: [
          {
            displayName: 'Studio Mac',
            baseUrl: 'http://192.168.1.20:5050',
            httpsUrl: 'https://192.168.1.20:5443',
            hostname: 'studio-mac.local',
            ip: '192.168.1.20',
            httpPort: 5050,
            httpsPort: 5443,
            reachable: true,
          },
        ],
        timeoutMs: 500,
      }),
    });
    assert.equal(await runCli(['discover', '--timeout', '500'], tableIo), 0);
    assert.match(tableIo.getOut(), /Studio Mac/);
    assert.match(tableIo.getOut(), /http:\/\/192\.168\.1\.20:5050/);
    assert.match(tableIo.getOut(), /https:\/\/192\.168\.1\.20:5443/);

    const jsonIo = createCaptureIo({
      hostsConfigPath: cfgPath,
      discoverHostsImpl: async () => ({
        hosts: [
          {
            displayName: 'Studio Mac',
            baseUrl: 'http://192.168.1.20:5050',
            httpsUrl: null,
            hostname: 'studio-mac.local',
            ip: '192.168.1.20',
            httpPort: 5050,
            httpsPort: null,
            reachable: true,
          },
        ],
        timeoutMs: 2000,
      }),
    });
    assert.equal(await runCli(['scan', '--json'], jsonIo), 0);
    const parsedJson = JSON.parse(jsonIo.getOut());
    assert.equal(parsedJson.count, 1);
    assert.equal(parsedJson.hosts[0].displayName, 'Studio Mac');

    const emptyIo = createCaptureIo({
      hostsConfigPath: cfgPath,
      discoverHostsImpl: async () => ({
        hosts: [],
        timeoutMs: 100,
        warning: 'UDP port 5353 could not be bound (EACCES).',
      }),
    });
    assert.equal(await runCli(['discover', '--timeout', '100'], emptyIo), 0);
    assert.match(emptyIo.getOut(), /No AirBridge servers discovered/i);
    assert.match(emptyIo.getOut(), /--url/);
    assert.match(emptyIo.getOut(), /airbridge hosts add/);
  });

  it('supports hosts add/list/default/remove, --host-alias, AIRBRIDGE_URL/AIRBRIDGE_PIN, and --remember only on success', async () => {
    const server = await startMockAirBridgeServer({ requiredPin: '5678' });
    const cfgPath = path.join(TMP_ROOT, 'cli-e2e', 'hosts.json');

    try {
      // 1. --remember must NOT save profile when command fails (wrong PIN)
      const failIo = createCaptureIo({
        hostsConfigPath: cfgPath,
        env: { AIRBRIDGE_URL: server.baseUrl, AIRBRIDGE_PIN: '0000' },
      });
      assert.equal(
        await runCli(['ls', '--remember-as', 'badstudio'], failIo),
        1,
      );
      assert.equal(
        Object.keys(loadHostProfiles({ configPath: cfgPath }).hosts).length,
        0,
      );

      // 2. AIRBRIDGE_URL + AIRBRIDGE_PIN succeeds and --remember saves profile with 0600 permissions
      const okIo = createCaptureIo({
        hostsConfigPath: cfgPath,
        env: { AIRBRIDGE_URL: server.baseUrl, AIRBRIDGE_PIN: '5678' },
      });
      assert.equal(
        await runCli(['ls', '--remember=studio', '--json'], okIo),
        0,
      );
      const okJson = JSON.parse(okIo.getOut());
      assert.equal(okJson.files.length, 1);
      assert.equal(okJson.files[0].name, 'report.pdf');
      assert.equal(okJson.rememberedHost.alias, 'studio');
      assert.equal(okJson.rememberedHost.pin, '****');
      assert.ok(!okIo.getOut().includes('5678'));

      if (process.platform !== 'win32') {
        assert.equal(fs.statSync(cfgPath).mode & 0o777, 0o600);
      }

      // 3. Subsequent command uses --host-alias studio without --url or --pin or env vars
      const aliasIo = createCaptureIo({
        hostsConfigPath: cfgPath,
        env: {},
      });
      assert.equal(
        await runCli(['ls', '--host-alias', 'studio', '--json'], aliasIo),
        0,
      );
      assert.equal(JSON.parse(aliasIo.getOut()).files[0].name, 'report.pdf');

      // 4. Clipboard push via --host-alias studio
      const clipIo = createCaptureIo({
        hostsConfigPath: cfgPath,
        env: {},
      });
      assert.equal(
        await runCli(
          ['clipboard', 'synced via alias', '--host-alias', 'studio', '--json'],
          clipIo,
        ),
        0,
      );
      assert.equal(JSON.parse(clipIo.getOut()).ok, true);

      // 5. hosts list never prints raw PIN in text or JSON
      const listTextIo = createCaptureIo({ hostsConfigPath: cfgPath, env: {} });
      assert.equal(await runCli(['hosts', 'list'], listTextIo), 0);
      assert.match(listTextIo.getOut(), /studio/);
      assert.match(listTextIo.getOut(), /\*\*\*\*/);
      assert.ok(!listTextIo.getOut().includes('5678'));

      const listJsonIo = createCaptureIo({ hostsConfigPath: cfgPath, env: {} });
      assert.equal(await runCli(['hosts', 'list', '--json'], listJsonIo), 0);
      assert.ok(!listJsonIo.getOut().includes('5678'));

      // 6. hosts default + bare ls uses default host without --host-alias
      const defIo = createCaptureIo({ hostsConfigPath: cfgPath, env: {} });
      assert.equal(await runCli(['hosts', 'default', 'studio'], defIo), 0);

      const bareLsIo = createCaptureIo({ hostsConfigPath: cfgPath, env: {} });
      assert.equal(await runCli(['ls', '--json'], bareLsIo), 0);
      assert.equal(JSON.parse(bareLsIo.getOut()).files[0].name, 'report.pdf');

      // 7. Explicit --pin overrides env AIRBRIDGE_PIN
      const overridePinIo = createCaptureIo({
        hostsConfigPath: cfgPath,
        env: { AIRBRIDGE_URL: server.baseUrl, AIRBRIDGE_PIN: '0000' },
      });
      assert.equal(
        await runCli(['ls', '--pin', '5678', '--json'], overridePinIo),
        0,
      );

      // 8. hosts remove cleans up profile and clears default
      const rmIo = createCaptureIo({ hostsConfigPath: cfgPath, env: {} });
      assert.equal(
        await runCli(['hosts', 'remove', 'studio', '--json'], rmIo),
        0,
      );
      const rmJson = JSON.parse(rmIo.getOut());
      assert.equal(rmJson.removed, true);
      assert.equal(rmJson.clearedDefault, true);

      // 9. hosts add probes server and saves profile
      const addIo = createCaptureIo({ hostsConfigPath: cfgPath, env: {} });
      assert.equal(
        await runCli(
          ['hosts', 'add', 'lab', '--url', server.baseUrl, '--json'],
          addIo,
        ),
        0,
      );
      const addJson = JSON.parse(addIo.getOut());
      assert.equal(addJson.host.alias, 'lab');
      assert.equal(addJson.reachable, true);
      assert.equal(addJson.host.hostname, 'studio-mac.local');

      // 10. setDefaultHostProfile clears default cleanly
      setDefaultHostProfile(null, { configPath: cfgPath });
      assert.equal(loadHostProfiles({ configPath: cfgPath }).defaultHost, null);
    } finally {
      await server.close();
    }
  });
});

describe('Hardened --remember parsing, probe states, remote lifecycle guards, status, and multi-host discover', () => {
  it('parses --remember strictly as boolean and validates explicit --remember=<alias> and --remember-as <alias>', () => {
    const beforeSubcommand = parseArgs(['--remember', 'ls'], {});
    assert.equal(beforeSubcommand.command, 'ls');
    assert.equal(beforeSubcommand.remember, true);

    const beforePath = parseArgs(['send', '--remember', 'build'], {});
    assert.equal(beforePath.command, 'send');
    assert.equal(beforePath.remember, true);
    assert.deepEqual(beforePath.paths, ['build']);

    const eqDotted = parseArgs(['ls', '--remember=studio.lan'], {});
    assert.equal(eqDotted.command, 'ls');
    assert.equal(eqDotted.remember, 'studio.lan');

    const rememberAsDotted = parseArgs(
      ['ls', '--remember-as', 'studio.lan'],
      {},
    );
    assert.equal(rememberAsDotted.command, 'ls');
    assert.equal(rememberAsDotted.remember, 'studio.lan');

    const rememberAsEq = parseArgs(['ls', '--remember-as=studio.lan'], {});
    assert.equal(rememberAsEq.remember, 'studio.lan');

    assert.throws(
      () => parseArgs(['ls', '--remember='], {}),
      /Missing value for --remember/,
    );
    assert.throws(
      () => parseArgs(['ls', '--remember-as'], {}),
      /Missing value for --remember-as/,
    );
    assert.throws(
      () => parseArgs(['ls', '--remember=__proto__'], {}),
      /Invalid host alias/,
    );
    assert.throws(
      () => parseArgs(['ls', '--remember-as', '../bad'], {}),
      /Invalid host alias/,
    );

    const help = getHelpText();
    assert.match(help, /--remember-as <alias>/);
  });

  it('rejects start, stop, and restart against remote --host-alias and AIRBRIDGE_HOST_ALIAS without touching local servers', async () => {
    const cfgPath = path.join(TMP_ROOT, 'remote-lifecycle', 'hosts.json');
    upsertHostProfile(
      {
        alias: 'studio.lan',
        baseUrl: 'http://192.0.2.20:5050',
        hostname: 'studio.local',
      },
      { configPath: cfgPath },
    );

    let localRequests = 0;
    const localServer = http.createServer((_req, res) => {
      localRequests += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
    await new Promise((resolve) => localServer.listen(0, '127.0.0.1', resolve));
    const localPort = localServer.address().port;

    try {
      for (const cmd of ['start', 'stop', 'restart']) {
        const flagIo = createCaptureIo({
          hostsConfigPath: cfgPath,
          env: { PORT: String(localPort) },
        });
        assert.equal(
          await runCli([cmd, '--host-alias', 'studio.lan'], flagIo),
          1,
        );
        assert.match(flagIo.getErr(), /studio\.lan/);
        assert.match(flagIo.getErr(), /http:\/\/192\.0\.2\.20:5050/);
        assert.match(flagIo.getErr(), /only supported from the host machine/i);

        const envIo = createCaptureIo({
          hostsConfigPath: cfgPath,
          env: {
            PORT: String(localPort),
            AIRBRIDGE_HOST_ALIAS: 'studio.lan',
          },
        });
        assert.equal(await runCli([cmd], envIo), 1);
        assert.match(envIo.getErr(), /studio\.lan/);
        assert.match(envIo.getErr(), /http:\/\/192\.0\.2\.20:5050/);
      }

      assert.equal(localRequests, 0);
    } finally {
      await new Promise((resolve) => {
        localServer.closeAllConnections?.();
        localServer.close(resolve);
      });
    }
  });

  it('returns distinct probeAirBridge statuses for ready, occupied, timeout, unreachable, and dns_error', async () => {
    // 1. ready
    const airbridgeServer = await startMockAirBridgeServer();
    try {
      const ready = await probeAirBridge(airbridgeServer.baseUrl, 1000);
      assert.equal(ready.status, 'ready');
      assert.equal(ready.info.hostname, 'studio-mac.local');
    } finally {
      await airbridgeServer.close();
    }

    // 2. occupied (non-AirBridge HTTP response)
    const nonAirBridgeServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('other service');
    });
    await new Promise((resolve) =>
      nonAirBridgeServer.listen(0, '127.0.0.1', resolve),
    );
    try {
      const port = nonAirBridgeServer.address().port;
      const occupied = await probeAirBridge(`http://127.0.0.1:${port}`, 1000);
      assert.equal(occupied.status, 'occupied');
    } finally {
      await new Promise((resolve) => {
        nonAirBridgeServer.closeAllConnections?.();
        nonAirBridgeServer.close(resolve);
      });
    }

    // 3. timeout (accepts connection, never responds)
    const stallingServer = http.createServer(() => {
      // Intentionally hang without responding
    });
    await new Promise((resolve) =>
      stallingServer.listen(0, '127.0.0.1', resolve),
    );
    try {
      const port = stallingServer.address().port;
      const timedOut = await probeAirBridge(`http://127.0.0.1:${port}`, 120);
      assert.equal(timedOut.status, 'timeout');
    } finally {
      await new Promise((resolve) => {
        stallingServer.closeAllConnections?.();
        stallingServer.close(resolve);
      });
    }

    // 4. unreachable (closed loopback port -> ECONNREFUSED)
    const closedServer = http.createServer();
    await new Promise((resolve) =>
      closedServer.listen(0, '127.0.0.1', resolve),
    );
    const closedPort = closedServer.address().port;
    await new Promise((resolve) => closedServer.close(resolve));
    const refused = await probeAirBridge(`http://127.0.0.1:${closedPort}`, 500);
    assert.equal(refused.status, 'unreachable');

    // 5. dns_error (RFC 2606 .invalid TLD -> ENOTFOUND / EAI_AGAIN)
    const dnsErr = await probeAirBridge(
      'http://nonexistent.airbridge.invalid:5050',
      1500,
    );
    assert.equal(dnsErr.status, 'dns_error');
  });

  it('prints default host context, failure reason, and recovery commands when default host is unreachable without leaking PIN', async () => {
    const cfgPath = path.join(TMP_ROOT, 'unreachable-default', 'hosts.json');
    upsertHostProfile(
      {
        alias: 'studio.lan',
        baseUrl: 'http://192.0.2.50:5050',
        hostname: 'studio.local',
        pin: '9876',
        setDefault: true,
      },
      { configPath: cfgPath },
    );

    const cases = [
      {
        probe: {
          status: 'timeout',
          error: new Error('Request timed out after 1000ms'),
        },
        expectReason: /Timed out connecting/i,
      },
      {
        probe: {
          status: 'dns_error',
          error: Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }),
        },
        expectReason: /Could not resolve host/i,
      },
      {
        probe: {
          status: 'unreachable',
          error: Object.assign(new Error('ECONNREFUSED'), {
            code: 'ECONNREFUSED',
          }),
        },
        expectReason: /not reachable/i,
      },
    ];

    for (const testCase of cases) {
      const io = createCaptureIo({
        hostsConfigPath: cfgPath,
        env: {},
        probeImpl: async () => testCase.probe,
      });
      assert.equal(await runCli(['ls'], io), 1);
      const errOut = io.getErr();
      assert.match(errOut, testCase.expectReason);
      assert.match(errOut, /default host "studio\.lan"/);
      assert.match(errOut, /http:\/\/192\.0\.2\.50:5050/);
      assert.match(errOut, /airbridge discover/);
      assert.match(errOut, /airbridge hosts default --clear/);
      assert.match(errOut, /airbridge hosts add studio\.lan --url <url>/);
      assert.ok(!/already in use/i.test(errOut));
      assert.ok(!/--no-autostart/i.test(errOut));
      assert.ok(!errOut.includes('9876'));
    }
  });

  it('formats remote status without Local URL when running and reports unreachable when offline', async () => {
    const cfgPath = path.join(TMP_ROOT, 'remote-status', 'hosts.json');
    upsertHostProfile(
      {
        alias: 'studio',
        baseUrl: 'http://192.0.2.20:5050',
        hostname: 'studio-mac.local',
      },
      { configPath: cfgPath },
    );

    const runningProbe = async () => ({
      status: 'ready',
      info: {
        hostname: 'studio-mac.local',
        primaryIp: '192.0.2.20',
        allIps: ['192.0.2.20'],
        platform: 'darwin',
        port: 5050,
        httpsPort: 5443,
        url: 'http://192.0.2.20:5050',
        httpsUrl: 'https://192.0.2.20:5443',
        officeSecurity: { enabled: false },
        roomSettings: { roomName: 'Studio' },
      },
    });

    const runningTextIo = createCaptureIo({
      hostsConfigPath: cfgPath,
      env: {},
      probeImpl: runningProbe,
    });
    assert.equal(
      await runCli(['status', '--host-alias', 'studio'], runningTextIo),
      0,
    );
    const runningText = runningTextIo.getOut();
    assert.match(runningText, /AirBridge server: running/);
    assert.match(runningText, /Host Alias:\s+studio/);
    assert.match(runningText, /Target URL:\s+http:\/\/192\.0\.2\.20:5050/);
    assert.ok(!runningText.includes('Local URL'));

    const runningJsonIo = createCaptureIo({
      hostsConfigPath: cfgPath,
      env: {},
      probeImpl: runningProbe,
    });
    assert.equal(
      await runCli(
        ['status', '--host-alias', 'studio', '--json'],
        runningJsonIo,
      ),
      0,
    );
    const runningJson = JSON.parse(runningJsonIo.getOut());
    assert.equal(runningJson.running, true);
    assert.equal(runningJson.isRemote, true);
    assert.equal(runningJson.localUrl, null);
    assert.equal(runningJson.targetUrl, 'http://192.0.2.20:5050');
    assert.equal(runningJson.hostAlias, 'studio');

    const offlineTextIo = createCaptureIo({
      hostsConfigPath: cfgPath,
      env: {},
      probeImpl: async () => ({ status: 'unreachable' }),
    });
    assert.equal(
      await runCli(['status', '--host-alias', 'studio'], offlineTextIo),
      0,
    );
    const offlineText = offlineTextIo.getOut();
    assert.match(
      offlineText,
      /AirBridge server: unreachable \("studio" \(http:\/\/192\.0\.2\.20:5050\)\)/,
    );
    assert.ok(!offlineText.includes('stopped (configured HTTP port'));

    const offlineJsonIo = createCaptureIo({
      hostsConfigPath: cfgPath,
      env: {},
      probeImpl: async () => ({ status: 'timeout' }),
    });
    assert.equal(
      await runCli(
        ['status', '--host-alias', 'studio', '--json'],
        offlineJsonIo,
      ),
      0,
    );
    const offlineJson = JSON.parse(offlineJsonIo.getOut());
    assert.equal(offlineJson.running, false);
    assert.equal(offlineJson.status, 'timeout');
    assert.equal(offlineJson.localUrl, null);
  });

  it('explains skipped --remember on multi-host discover and populates rememberSkippedReason in --json', async () => {
    const cfgPath = path.join(TMP_ROOT, 'multi-discover', 'hosts.json');
    const twoHosts = [
      {
        displayName: 'Studio Mac',
        baseUrl: 'http://192.168.1.20:5050',
        httpsUrl: null,
        hostname: 'studio-mac.local',
        ip: '192.168.1.20',
        httpPort: 5050,
        httpsPort: null,
        reachable: true,
      },
      {
        displayName: 'Lab Linux',
        baseUrl: 'http://192.168.1.30:5050',
        httpsUrl: null,
        hostname: 'lab-linux.local',
        ip: '192.168.1.30',
        httpPort: 5050,
        httpsPort: null,
        reachable: true,
      },
    ];

    const textIo = createCaptureIo({
      hostsConfigPath: cfgPath,
      discoverHostsImpl: async () => ({ hosts: twoHosts, timeoutMs: 250 }),
    });
    assert.equal(await runCli(['discover', '--remember'], textIo), 0);
    const textOut = textIo.getOut();
    assert.match(textOut, /Skipped --remember:.*requires a single host/i);
    assert.match(
      textOut,
      /airbridge hosts add studio-mac --url http:\/\/192\.168\.1\.20:5050/,
    );
    assert.match(
      textOut,
      /airbridge hosts add lab-linux --url http:\/\/192\.168\.1\.30:5050/,
    );
    assert.equal(
      Object.keys(loadHostProfiles({ configPath: cfgPath }).hosts).length,
      0,
    );

    const jsonIo = createCaptureIo({
      hostsConfigPath: cfgPath,
      discoverHostsImpl: async () => ({ hosts: twoHosts, timeoutMs: 250 }),
    });
    assert.equal(await runCli(['discover', '--remember', '--json'], jsonIo), 0);
    const parsedJson = JSON.parse(jsonIo.getOut());
    assert.equal(parsedJson.count, 2);
    assert.equal(parsedJson.rememberedHost, undefined);
    assert.match(
      parsedJson.rememberSkippedReason,
      /Multiple AirBridge servers \(2\).*single host/i,
    );
  });
});

describe('Context-aware --remember argument parsing', () => {
  it('supports dotted aliases on positional-free commands without consuming subcommands or path arguments', () => {
    const dottedLs = parseArgs(['ls', '--remember', 'studio.lan'], {});
    assert.equal(dottedLs.command, 'ls');
    assert.equal(dottedLs.remember, 'studio.lan');

    const beforeCmd = parseArgs(['--remember', 'ls'], {});
    assert.equal(beforeCmd.command, 'ls');
    assert.equal(beforeCmd.remember, true);

    const sendWithPath = parseArgs(['send', '--remember', 'build'], {});
    assert.equal(sendWithPath.command, 'send');
    assert.equal(sendWithPath.remember, true);
    assert.deepEqual(sendWithPath.paths, ['build']);

    const sendEqualsAlias = parseArgs(
      ['send', '--remember=studio.lan', 'build'],
      {},
    );
    assert.equal(sendEqualsAlias.command, 'send');
    assert.equal(sendEqualsAlias.remember, 'studio.lan');
    assert.deepEqual(sendEqualsAlias.paths, ['build']);

    const getWithPath = parseArgs(['get', '--remember', 'report.pdf'], {});
    assert.equal(getWithPath.command, 'get');
    assert.equal(getWithPath.remember, true);
    assert.deepEqual(getWithPath.paths, ['report.pdf']);

    const clipboardText = parseArgs(['clipboard', '--remember', 'hello'], {});
    assert.equal(clipboardText.command, 'clipboard');
    assert.equal(clipboardText.remember, true);
    assert.equal(clipboardText.text, 'hello');

    const pasteAlias = parseArgs(['paste', '--remember', 'studio.lan'], {});
    assert.equal(pasteAlias.command, 'clipboard');
    assert.equal(pasteAlias.get, true);
    assert.equal(pasteAlias.remember, 'studio.lan');

    const peersAlias = parseArgs(['peers', '--remember', 'studio.lan'], {});
    assert.equal(peersAlias.command, 'peers');
    assert.equal(peersAlias.remember, 'studio.lan');

    const discoverAlias = parseArgs(
      ['discover', '--remember', 'studio.lan'],
      {},
    );
    assert.equal(discoverAlias.command, 'discover');
    assert.equal(discoverAlias.remember, 'studio.lan');

    assert.throws(
      () => parseArgs(['ls', '--remember', 'send'], {}),
      /Unexpected positional argument\(s\) for "ls": send/,
    );
  });
});

describe('Bounded stale-host mDNS recovery and profile-aware errors', () => {
  function createTtyCaptureIo(inputText, extra = {}) {
    let out = '';
    let err = '';
    const stdin = new PassThrough();
    stdin.isTTY = true;
    if (inputText !== null && inputText !== undefined) {
      stdin.end(inputText);
    }
    const stderr = {
      isTTY: true,
      write: (chunk) => {
        err += String(chunk);
      },
    };
    const stdout = {
      write: (chunk) => {
        out += String(chunk);
      },
    };
    return {
      stdin,
      stdout,
      stderr,
      getOut: () => out,
      getErr: () => err,
      ...extra,
    };
  }

  it('prompts in interactive TTY, updates hosts.json on confirmation, and completes ls', async () => {
    const liveServer = await startMockAirBridgeServer({ requiredPin: '4321' });
    const cfgPath = path.join(TMP_ROOT, 'mdns-recover-ok', 'hosts.json');
    const staleUrl = 'http://127.0.0.1:1';

    upsertHostProfile(
      {
        alias: 'studio',
        baseUrl: staleUrl,
        hostname: 'studio-mac.local',
        pin: '4321',
        setDefault: true,
      },
      { configPath: cfgPath },
    );

    try {
      const io = createTtyCaptureIo('y\n', {
        hostsConfigPath: cfgPath,
        env: {},
        recoveryTimeoutMs: 50,
        discoverHostsImpl: async () => ({
          hosts: [
            {
              displayName: 'Studio Mac',
              hostname: 'studio-mac.local',
              baseUrl: liveServer.baseUrl,
              reachable: true,
            },
          ],
          timeoutMs: 50,
        }),
      });

      const code = await runCli(['ls'], io);
      assert.equal(code, 0, io.getErr());
      assert.match(io.getErr(), /Update profile and retry\?/);
      assert.match(io.getErr(), /Updated host profile "studio"/);
      assert.match(io.getOut(), /report\.pdf/);

      const store = loadHostProfiles({ configPath: cfgPath });
      assert.equal(store.hosts.studio.baseUrl, liveServer.baseUrl);
      assert.equal(store.hosts.studio.pin, '4321');
      assert.equal(store.defaultHost, 'studio');
    } finally {
      await liveServer.close();
    }
  });

  it('never rewrites hosts.json when user declines, when multiple hosts match, or on UDP errors', async () => {
    const liveServer = await startMockAirBridgeServer();
    const cfgPath = path.join(TMP_ROOT, 'mdns-recover-decline', 'hosts.json');
    const staleUrl = 'http://127.0.0.1:1';

    upsertHostProfile(
      {
        alias: 'studio',
        baseUrl: staleUrl,
        hostname: 'studio-mac.local',
        setDefault: true,
      },
      { configPath: cfgPath },
    );

    try {
      // 1. User declines prompt
      const declineIo = createTtyCaptureIo('n\n', {
        hostsConfigPath: cfgPath,
        env: {},
        recoveryTimeoutMs: 50,
        discoverHostsImpl: async () => ({
          hosts: [
            {
              displayName: 'Studio Mac',
              hostname: 'studio-mac.local',
              baseUrl: liveServer.baseUrl,
              reachable: true,
            },
          ],
        }),
      });
      assert.equal(await runCli(['ls'], declineIo), 1);
      assert.match(declineIo.getErr(), /studio/);
      assert.match(declineIo.getErr(), /default-host/);
      assert.match(declineIo.getErr(), /unreachable/);
      assert.match(declineIo.getErr(), /airbridge discover/);
      assert.match(declineIo.getErr(), /airbridge hosts default --clear/);
      assert.equal(
        loadHostProfiles({ configPath: cfgPath }).hosts.studio.baseUrl,
        staleUrl,
      );

      // 2. Multiple hosts share the same hostname
      const multiIo = createTtyCaptureIo('y\n', {
        hostsConfigPath: cfgPath,
        env: {},
        recoveryTimeoutMs: 50,
        discoverHostsImpl: async () => ({
          hosts: [
            {
              displayName: 'Studio 1',
              hostname: 'studio-mac.local',
              baseUrl: liveServer.baseUrl,
              reachable: true,
            },
            {
              displayName: 'Studio 2',
              hostname: 'studio-mac.local',
              baseUrl: 'http://192.168.1.99:5050',
              reachable: true,
            },
          ],
        }),
      });
      assert.equal(await runCli(['ls'], multiIo), 1);
      assert.match(multiIo.getErr(), /Multiple reachable AirBridge servers/);
      assert.match(multiIo.getErr(), /airbridge discover/);
      assert.equal(
        loadHostProfiles({ configPath: cfgPath }).hosts.studio.baseUrl,
        staleUrl,
      );

      // 3. UDP bind error degrades gracefully to static hints
      const udpErrIo = createTtyCaptureIo('', {
        hostsConfigPath: cfgPath,
        env: {},
        recoveryTimeoutMs: 50,
        discoverHostsImpl: async () => ({
          hosts: [],
          warning: 'UDP port 5353 could not be bound (EACCES).',
          errorCode: 'EACCES',
        }),
      });
      assert.equal(await runCli(['ls'], udpErrIo), 1);
      assert.match(udpErrIo.getErr(), /EACCES/);
      assert.match(udpErrIo.getErr(), /airbridge discover/);
      assert.match(udpErrIo.getErr(), /airbridge hosts default --clear/);
    } finally {
      await liveServer.close();
    }
  });

  it('never hangs in non-TTY or --json mode and reports accurate probe status with profile context', async () => {
    const cfgPath = path.join(TMP_ROOT, 'mdns-recover-nontty', 'hosts.json');
    upsertHostProfile(
      {
        alias: 'studio',
        baseUrl: 'http://192.168.1.20:5050',
        hostname: 'studio-mac.local',
        setDefault: true,
      },
      { configPath: cfgPath },
    );

    for (const probeStatus of ['timeout', 'dns_error', 'unreachable']) {
      const nonTtyIo = createCaptureIo({
        hostsConfigPath: cfgPath,
        env: {},
        stdin: Object.assign(new PassThrough(), { isTTY: false }),
        probeImpl: async () => ({ status: probeStatus }),
      });
      const code = await runCli(['ls', '--host-alias', 'studio'], nonTtyIo);
      assert.equal(code, 1);
      assert.match(nonTtyIo.getErr(), /studio/);
      assert.match(nonTtyIo.getErr(), /host-alias/);
      assert.match(nonTtyIo.getErr(), new RegExp(probeStatus));
      assert.match(nonTtyIo.getErr(), /airbridge discover/);
      assert.match(nonTtyIo.getErr(), /airbridge hosts default --clear/);
    }

    const jsonIo = createTtyCaptureIo(null, {
      hostsConfigPath: cfgPath,
      env: {},
      probeImpl: async () => ({ status: 'timeout' }),
    });
    assert.equal(await runCli(['ls', '--json'], jsonIo), 1);
    assert.match(jsonIo.getErr(), /default-host/);
    assert.match(jsonIo.getErr(), /timeout/);
    assert.match(jsonIo.getErr(), /airbridge hosts default --clear/);
  });
});

describe('Interactive and non-interactive multi-host discover --remember', () => {
  const twoHosts = [
    {
      displayName: 'Studio Mac',
      baseUrl: 'http://192.168.1.20:5050',
      httpsUrl: 'https://192.168.1.20:5443',
      hostname: 'studio-mac.local',
      ip: '192.168.1.20',
      httpPort: 5050,
      httpsPort: 5443,
      reachable: true,
    },
    {
      displayName: 'Office PC',
      baseUrl: 'http://192.168.1.30:5050',
      httpsUrl: null,
      hostname: 'office-pc.local',
      ip: '192.168.1.30',
      httpPort: 5050,
      httpsPort: null,
      reachable: true,
    },
  ];

  function createTtyDiscoverIo(inputText, cfgPath) {
    let out = '';
    let err = '';
    const stdin = new PassThrough();
    stdin.isTTY = true;
    stdin.end(inputText);
    return {
      hostsConfigPath: cfgPath,
      stdin,
      stdout: {
        write: (chunk) => {
          out += String(chunk);
        },
      },
      stderr: {
        isTTY: true,
        write: (chunk) => {
          err += String(chunk);
        },
      },
      discoverHostsImpl: async () => ({ hosts: twoHosts, timeoutMs: 200 }),
      getOut: () => out,
      getErr: () => err,
    };
  }

  it('prompts on interactive TTY to select one host, all hosts, or cancel', async () => {
    const cfgPick = path.join(TMP_ROOT, 'disc-pick', 'hosts.json');
    const pickIo = createTtyDiscoverIo('2\n', cfgPick);
    assert.equal(await runCli(['discover', '--remember'], pickIo), 0);
    assert.match(pickIo.getOut(), /^#\s+NAME/m);
    assert.match(pickIo.getErr(), /Select a host to save/);
    assert.match(pickIo.getOut(), /Saved host profile "office-pc"/);
    const pickStore = loadHostProfiles({ configPath: cfgPick });
    assert.deepEqual(Object.keys(pickStore.hosts), ['office-pc']);
    assert.equal(
      pickStore.hosts['office-pc'].baseUrl,
      'http://192.168.1.30:5050',
    );

    const cfgAll = path.join(TMP_ROOT, 'disc-all', 'hosts.json');
    const allIo = createTtyDiscoverIo('all\n', cfgAll);
    assert.equal(await runCli(['discover', '--remember'], allIo), 0);
    const allStore = loadHostProfiles({ configPath: cfgAll });
    assert.deepEqual(Object.keys(allStore.hosts).sort(), [
      'office-pc',
      'studio-mac',
    ]);

    const cfgCancel = path.join(TMP_ROOT, 'disc-cancel', 'hosts.json');
    const cancelIo = createTtyDiscoverIo('\n', cfgCancel);
    assert.equal(await runCli(['discover', '--remember'], cancelIo), 0);
    assert.match(cancelIo.getOut(), /Cancelled/);
    assert.equal(
      Object.keys(loadHostProfiles({ configPath: cfgCancel }).hosts).length,
      0,
    );
  });

  it('emits skip reason and per-host hosts add commands in non-TTY and --json modes', async () => {
    const cfgPath = path.join(TMP_ROOT, 'disc-nontty', 'hosts.json');

    const nonTtyIo = createCaptureIo({
      hostsConfigPath: cfgPath,
      stdin: Object.assign(new PassThrough(), { isTTY: false }),
      discoverHostsImpl: async () => ({ hosts: twoHosts, timeoutMs: 200 }),
    });
    assert.equal(await runCli(['discover', '--remember'], nonTtyIo), 0);
    assert.match(nonTtyIo.getOut(), /Skipped --remember/);
    assert.match(
      nonTtyIo.getOut(),
      /airbridge hosts add studio-mac --url http:\/\/192\.168\.1\.20:5050 --hostname studio-mac\.local/,
    );
    assert.match(
      nonTtyIo.getOut(),
      /airbridge hosts add office-pc --url http:\/\/192\.168\.1\.30:5050 --hostname office-pc\.local/,
    );
    assert.equal(
      Object.keys(loadHostProfiles({ configPath: cfgPath }).hosts).length,
      0,
    );

    const jsonIo = createTtyDiscoverIo('', cfgPath);
    assert.equal(await runCli(['discover', '--remember', '--json'], jsonIo), 0);
    const parsed = JSON.parse(jsonIo.getOut());
    assert.equal(parsed.rememberSkipped, true);
    assert.match(parsed.rememberSkippedReason, /--json/);
    assert.equal(parsed.suggestedCommands.length, 2);
    assert.match(
      parsed.suggestedCommands[0],
      /airbridge hosts add studio-mac --url http:\/\/192\.168\.1\.20:5050/,
    );
  });
});

describe('Per-host TLS fingerprint and CA cert profile persistence and precedence', () => {
  const fpA =
    'AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99';
  const fpARaw = fpA.replace(/:/g, '').toLowerCase();
  const fpB =
    '11:22:33:44:55:66:77:88:99:00:AA:BB:CC:DD:EE:FF:11:22:33:44:55:66:77:88:99:00:AA:BB:CC:DD:EE:FF';
  const fpC =
    'FF:EE:DD:CC:BB:AA:99:88:77:66:55:44:33:22:11:00:FF:EE:DD:CC:BB:AA:99:88:77:66:55:44:33:22:11:00';

  it('normalizes fingerprints, resolves relative caCert paths, preserves fields on partial updates, and drops malformed stored fingerprints', () => {
    const workDir = path.join(TMP_ROOT, 'tls-profile-cwd');
    fs.mkdirSync(workDir, { recursive: true });
    const cfgPath = path.join(TMP_ROOT, 'tls-profiles', 'hosts.json');

    const saved = upsertHostProfile(
      {
        alias: 'secure-studio',
        baseUrl: 'https://192.168.1.20:5443/',
        hostname: 'studio.local',
        fingerprint: `sha256:${fpARaw}`,
        caCert: './certs/studio.pem',
      },
      { configPath: cfgPath, cwd: workDir },
    );

    const expectedCaPath = path.resolve(workDir, './certs/studio.pem');
    assert.equal(saved.profile.fingerprint, fpA);
    assert.equal(saved.profile.caCert, expectedCaPath);
    assert.equal(saved.redacted.fingerprint, fpA);
    assert.equal(saved.redacted.caCert, expectedCaPath);

    // Partial update without TLS fields preserves existing fingerprint and caCert
    const updated = upsertHostProfile(
      {
        alias: 'secure-studio',
        baseUrl: 'https://192.168.1.25:5443',
      },
      { configPath: cfgPath, cwd: workDir },
    );
    assert.equal(updated.profile.fingerprint, fpA);
    assert.equal(updated.profile.caCert, expectedCaPath);

    // Listed profiles expose fingerprint and caCert
    const listed = listHostProfiles({ configPath: cfgPath });
    assert.equal(listed.hosts.length, 1);
    assert.equal(listed.hosts[0].fingerprint, fpA);
    assert.equal(listed.hosts[0].caCert, expectedCaPath);

    // Malformed fingerprint in hosts.json is dropped to null without breaking other profiles
    const rawStore = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    rawStore.hosts.broken = {
      alias: 'broken',
      baseUrl: 'https://192.168.1.99:5443',
      fingerprint: 'not-a-valid-sha256',
      caCert: '/etc/airbridge/ca.pem',
      updatedAt: new Date().toISOString(),
    };
    rawStore.hosts.legacy = {
      alias: 'legacy',
      baseUrl: 'http://192.168.1.10:5050',
      updatedAt: new Date().toISOString(),
    };
    fs.writeFileSync(cfgPath, `${JSON.stringify(rawStore, null, 2)}\n`, 'utf8');

    const reloaded = loadHostProfiles({ configPath: cfgPath });
    assert.equal(reloaded.hosts['secure-studio'].fingerprint, fpA);
    assert.equal(reloaded.hosts.broken.fingerprint, null);
    assert.equal(reloaded.hosts.broken.caCert, '/etc/airbridge/ca.pem');
    assert.equal(reloaded.hosts.legacy.fingerprint, null);
    assert.equal(reloaded.hosts.legacy.caCert, null);
  });

  it('resolves fingerprint and caCert with the same deterministic precedence as pin', () => {
    const cfgPath = path.join(TMP_ROOT, 'tls-precedence', 'hosts.json');
    upsertHostProfile(
      {
        alias: 'studio',
        baseUrl: 'https://192.168.1.20:5443',
        fingerprint: fpA,
        caCert: '/profile/studio-ca.pem',
      },
      { configPath: cfgPath },
    );
    upsertHostProfile(
      {
        alias: 'plain',
        baseUrl: 'https://192.168.1.21:5443',
      },
      { configPath: cfgPath },
    );
    upsertHostProfile(
      {
        alias: 'office',
        baseUrl: 'https://192.168.1.30:5443',
        fingerprint: fpA,
        caCert: '/profile/office-ca.pem',
        setDefault: true,
      },
      { configPath: cfgPath },
    );

    const envTls = {
      AIRBRIDGE_TLS_FINGERPRINT: fpB,
      AIRBRIDGE_CA_CERT: '/env/ca.pem',
    };

    // --host-alias prefers profile TLS over env vars, falling back to env vars if profile lacks them
    const aliasTarget = resolveCliConnectionTarget(
      parseArgs(['ls', '--host-alias', 'studio'], envTls),
      { configPath: cfgPath, env: envTls },
    );
    assert.equal(aliasTarget.fingerprint, fpA);
    assert.equal(aliasTarget.caCert, '/profile/studio-ca.pem');

    const plainAliasTarget = resolveCliConnectionTarget(
      parseArgs(['ls', '--host-alias', 'plain'], envTls),
      { configPath: cfgPath, env: envTls },
    );
    assert.equal(plainAliasTarget.fingerprint, fpB);
    assert.equal(plainAliasTarget.caCert, '/env/ca.pem');

    // Explicit CLI flags override profile and env vars
    const cliOverrideTarget = resolveCliConnectionTarget(
      parseArgs(
        [
          'ls',
          '--host-alias',
          'studio',
          '--fingerprint',
          fpC,
          '--ca-cert',
          '/cli/override.pem',
        ],
        envTls,
      ),
      { configPath: cfgPath, env: envTls },
    );
    assert.equal(cliOverrideTarget.fingerprint, fpC);
    assert.equal(cliOverrideTarget.caCert, '/cli/override.pem');

    // default-host uses profile TLS when env vars are absent, and prefers env vars when set
    const defaultTarget = resolveCliConnectionTarget(parseArgs(['ls'], {}), {
      configPath: cfgPath,
      env: {},
    });
    assert.equal(defaultTarget.targetSource, 'default-host');
    assert.equal(defaultTarget.fingerprint, fpA);
    assert.equal(defaultTarget.caCert, '/profile/office-ca.pem');

    const defaultEnvTarget = resolveCliConnectionTarget(
      parseArgs(['ls'], envTls),
      { configPath: cfgPath, env: envTls },
    );
    assert.equal(defaultEnvTarget.targetSource, 'default-host');
    assert.equal(defaultEnvTarget.fingerprint, fpB);
    assert.equal(defaultEnvTarget.caCert, '/env/ca.pem');

    // AIRBRIDGE_HOST_ALIAS uses profile TLS when env TLS is absent, and prefers env TLS when set
    const envAliasNoTls = { AIRBRIDGE_HOST_ALIAS: 'studio' };
    const envAliasTarget = resolveCliConnectionTarget(
      parseArgs(['ls'], envAliasNoTls),
      { configPath: cfgPath, env: envAliasNoTls },
    );
    assert.equal(envAliasTarget.targetSource, 'env-host-alias');
    assert.equal(envAliasTarget.fingerprint, fpA);
    assert.equal(envAliasTarget.caCert, '/profile/studio-ca.pem');

    const envAliasWithTls = { AIRBRIDGE_HOST_ALIAS: 'studio', ...envTls };
    const envAliasOverrideTarget = resolveCliConnectionTarget(
      parseArgs(['ls'], envAliasWithTls),
      { configPath: cfgPath, env: envAliasWithTls },
    );
    assert.equal(envAliasOverrideTarget.fingerprint, fpB);
    assert.equal(envAliasOverrideTarget.caCert, '/env/ca.pem');

    // Explicit empty-string CLI TLS overrides bypass profile and env fallbacks
    const emptyTlsAliasTarget = resolveCliConnectionTarget(
      {
        cliFlags: {
          hostAlias: 'studio',
          fingerprint: '',
          caCert: '',
        },
        envConfig: {
          fingerprint: fpB,
          caCert: '/env/ca.pem',
        },
      },
      { configPath: cfgPath, env: envTls },
    );
    assert.equal(emptyTlsAliasTarget.targetSource, 'host-alias');
    assert.equal(emptyTlsAliasTarget.fingerprint, '');
    assert.equal(emptyTlsAliasTarget.caCert, '');

    // Nullish parsed input falls back to local loopback without throwing
    const nullParsedTarget = resolveCliConnectionTarget(null, {
      configPath: cfgPath,
      allowDefaultHost: false,
      env: {},
    });
    assert.equal(nullParsedTarget.host, '127.0.0.1');
    assert.equal(nullParsedTarget.port, 5050);
    assert.equal(nullParsedTarget.baseUrl, 'http://127.0.0.1:5050');
    assert.equal(nullParsedTarget.pin, null);
    assert.equal(nullParsedTarget.fingerprint, null);
    assert.equal(nullParsedTarget.caCert, null);
    assert.equal(nullParsedTarget.targetSource, 'default-local');

    const undefinedParsedTarget = resolveCliConnectionTarget(undefined, {
      configPath: cfgPath,
      allowDefaultHost: false,
      env: {},
    });
    assert.equal(undefinedParsedTarget.targetSource, 'default-local');
    assert.equal(undefinedParsedTarget.pin, null);
    assert.equal(undefinedParsedTarget.fingerprint, null);
    assert.equal(undefinedParsedTarget.caCert, null);
  });

  it('forwards probeOptions from discoverAirBridgeHosts to probeImpl', async () => {
    const responseBuf = buildMdnsResponsePacket({
      displayName: 'TLS Studio',
      hostname: 'tls-studio.local',
      ip: '192.168.1.55',
      httpPort: 5050,
      httpsPort: 5443,
    });

    const createMockSocket = () => {
      const sock = new EventEmitter();
      sock.bind = () => {
        queueMicrotask(() => sock.emit('listening'));
      };
      sock.addMembership = () => {};
      sock.setMulticastTTL = () => {};
      sock.setMulticastLoopback = () => {};
      sock.send = () => {
        setTimeout(() => {
          sock.emit('message', responseBuf, {
            address: '192.168.1.55',
            port: 5353,
          });
        }, 10);
      };
      sock.close = () => {};
      return sock;
    };

    const sentinelAgent = { fakeAgent: true };
    let receivedProbeOptions = null;
    const result = await discoverAirBridgeHosts({
      timeoutMs: 60,
      createSocket: createMockSocket,
      probeOptions: { agent: sentinelAgent },
      probeImpl: async (_url, _timeout, opts) => {
        receivedProbeOptions = opts;
        return { status: 'ready', info: { hostname: 'tls-studio.local' } };
      },
    });

    assert.equal(result.hosts.length, 1);
    assert.equal(result.hosts[0].reachable, true);
    assert.deepEqual(receivedProbeOptions, { agent: sentinelAgent });
  });
});
