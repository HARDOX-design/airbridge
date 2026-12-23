'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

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
const { resolveCliConnectionTarget } = require('../lib/serverControl');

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
      assert.equal(await runCli(['ls', '--remember', 'badstudio'], failIo), 1);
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
        await runCli(['ls', '--remember', 'studio', '--json'], okIo),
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
