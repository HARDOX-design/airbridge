const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('events');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-mdns-test-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const {
  DNS_SD_ENUM_NAME,
  SERVICE_TYPE,
  sanitizeMdnsLabel,
  getLocalHostname,
  isValidDnsName,
  createMdnsResponder,
} = require('../lib/mdnsResponder');
const {
  buildCertSanList,
  ensureSelfSignedCert,
  getLocalCertInfo,
} = require('../security/tlsCert');
const { server, stateStore } = require('../index');

function createMockMdnsFactory() {
  const created = [];
  const factory = (opts) => {
    const emitter = new EventEmitter();
    emitter.opts = opts;
    emitter.responses = [];
    emitter.destroyed = false;
    emitter.respond = (packet, rinfo, cb) => {
      emitter.responses.push({ packet, rinfo });
      if (typeof cb === 'function') cb();
    };
    emitter.destroy = (cb) => {
      emitter.destroyed = true;
      if (typeof cb === 'function') cb();
    };
    created.push(emitter);
    return emitter;
  };
  return { factory, created };
}

after(async () => {
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

describe('mDNS hostname sanitization', () => {
  it('sanitizes hostnames to RFC 1035 DNS labels ([a-z0-9-], max 63 chars)', () => {
    assert.equal(sanitizeMdnsLabel('MacBook-Pro.local'), 'macbook-pro');
    assert.equal(
      sanitizeMdnsLabel("Ishant's MacBook Pro!"),
      'ishant-s-macbook-pro',
    );
    assert.equal(sanitizeMdnsLabel('  ___My_Host---  '), 'my-host');
    assert.equal(sanitizeMdnsLabel(''), 'airbridge');
    assert.equal(sanitizeMdnsLabel('!!!'), 'airbridge');

    const longHost = 'a'.repeat(80);
    const sanitized = sanitizeMdnsLabel(longHost);
    assert.equal(sanitized.length, 63);
    assert.match(sanitized, /^[a-z0-9-]+$/);

    // Trailing hyphen after 63-char slice is stripped
    const hyphenAt63 = `${'a'.repeat(62)}-bbb`;
    assert.equal(sanitizeMdnsLabel(hyphenAt63), 'a'.repeat(62));

    assert.equal(getLocalHostname('Office-Mac.local'), 'office-mac.local');
    assert.equal(isValidDnsName('office-mac.local'), true);
    assert.equal(isValidDnsName("bad host's name"), false);
  });

  it('sanitizes long repeated dot and hyphen inputs in linear time without regex backtracking', () => {
    const start = performance.now();
    assert.equal(sanitizeMdnsLabel(`${'.'.repeat(50000)}host.local.`), 'host');
    assert.equal(
      sanitizeMdnsLabel(`${'-'.repeat(50000)}host${'-'.repeat(50000)}`),
      'host',
    );
    assert.equal(sanitizeMdnsLabel(`${'.'.repeat(50000)}`), 'airbridge');
    const elapsedMs = performance.now() - start;
    assert.ok(
      elapsedMs < 250,
      `expected linear-time sanitization (<250ms), got ${elapsedMs.toFixed(1)}ms`,
    );
  });
});

describe('mDNS responder lifecycle', () => {
  it('announces _airbridge._tcp and <hostname>.local on ready and answers queries', async () => {
    const { factory, created } = createMockMdnsFactory();
    let activeIp = '192.168.1.42';
    let httpsPort = 5443;

    const responder = createMdnsResponder({
      hostname: 'Studio-Mac.local',
      getDisplayName: () => 'Studio Mac',
      getNetworkIps: () => ({
        primaryIp: activeIp,
        allIps: [{ address: activeIp }],
      }),
      getHttpPort: () => 5050,
      getHttpsPort: () => httpsPort,
      pollIntervalMs: 0,
      createMdns: factory,
    });

    assert.equal(responder.start(), true);
    assert.equal(created.length, 1);
    const mock = created[0];
    assert.equal(responder.isActive(), false);

    mock.emit('ready');
    assert.equal(responder.isActive(), true);
    assert.equal(responder.getStatus().localHostname, 'studio-mac.local');
    assert.equal(mock.responses.length, 1);

    const initialAnswers = mock.responses[0].packet.answers;
    assert.ok(
      initialAnswers.some(
        (r) =>
          r.type === 'A' &&
          r.name === 'studio-mac.local' &&
          r.data === '192.168.1.42',
      ),
    );
    assert.ok(
      initialAnswers.some((r) => r.type === 'PTR' && r.name === SERVICE_TYPE),
    );
    assert.ok(
      initialAnswers.some(
        (r) =>
          r.type === 'SRV' &&
          r.data.port === 5050 &&
          r.data.target === 'studio-mac.local',
      ),
    );

    // Answer A query for studio-mac.local
    mock.emit('query', {
      questions: [{ name: 'STUDIO-MAC.LOCAL', type: 'A' }],
    });
    assert.equal(mock.responses.length, 2);
    assert.equal(mock.responses[1].packet.answers[0].type, 'A');
    assert.equal(mock.responses[1].packet.answers[0].data, '192.168.1.42');

    // Answer PTR query for _airbridge._tcp.local
    mock.emit('query', { questions: [{ name: SERVICE_TYPE, type: 'PTR' }] });
    assert.equal(mock.responses.length, 3);
    assert.equal(mock.responses[2].packet.answers[0].type, 'PTR');
    assert.ok(
      mock.responses[2].packet.additionals.some((r) => r.type === 'SRV'),
    );
    assert.ok(
      mock.responses[2].packet.additionals.some(
        (r) => r.type === 'A' && r.data === '192.168.1.42',
      ),
    );

    // Answer DNS-SD enumeration query
    mock.emit('query', {
      questions: [{ name: DNS_SD_ENUM_NAME, type: 'PTR' }],
    });
    assert.equal(mock.responses.length, 4);
    assert.equal(mock.responses[3].packet.answers[0].data, SERVICE_TYPE);

    // Re-publish when primaryIp changes
    activeIp = '192.168.1.99';
    assert.equal(responder.refresh(), true);
    // One goodbye for old IP (TTL=0), one new announcement for new IP
    const goodbyeOldIp = mock.responses[4].packet.answers;
    assert.equal(goodbyeOldIp[0].type, 'A');
    assert.equal(goodbyeOldIp[0].ttl, 0);
    assert.equal(goodbyeOldIp[0].data, '192.168.1.42');

    const newAnnouncement = mock.responses[5].packet.answers;
    assert.ok(
      newAnnouncement.some(
        (r) => r.type === 'A' && r.ttl > 0 && r.data === '192.168.1.99',
      ),
    );

    // Stop sends goodbye packets (TTL=0) and destroys socket
    await responder.stop();
    assert.equal(responder.isActive(), false);
    assert.equal(mock.destroyed, true);
    const finalGoodbye =
      mock.responses[mock.responses.length - 1].packet.answers;
    assert.ok(finalGoodbye.every((r) => r.ttl === 0));
  });

  it('degrades gracefully when UDP 5353 fails or mDNS is disabled', () => {
    const disabledResponder = createMdnsResponder({
      hostname: 'My-Host',
      disabled: true,
    });
    assert.equal(disabledResponder.start(), false);
    assert.equal(disabledResponder.isActive(), false);
    assert.equal(disabledResponder.getStatus().localHostname, 'my-host.local');

    const throwingResponder = createMdnsResponder({
      hostname: 'My-Host',
      createMdns: () => {
        const err = new Error('bind EACCES');
        err.code = 'EACCES';
        throw err;
      },
    });
    assert.equal(throwingResponder.start(), false);
    assert.equal(throwingResponder.isActive(), false);

    const { factory, created } = createMockMdnsFactory();
    const errorResponder = createMdnsResponder({
      hostname: 'My-Host',
      createMdns: factory,
      pollIntervalMs: 0,
    });
    assert.equal(errorResponder.start(), true);
    created[0].emit('ready');
    assert.equal(errorResponder.isActive(), true);
    const runtimeErr = new Error('bind EADDRINUSE');
    runtimeErr.code = 'EADDRINUSE';
    created[0].emit('error', runtimeErr);
    assert.equal(errorResponder.isActive(), false);
    assert.equal(created[0].destroyed, true);
  });

  it('skips getNetworkIps on unrelated, unsupported, empty, and malformed queries', async () => {
    const { factory, created } = createMockMdnsFactory();
    let ipScanCount = 0;

    const responder = createMdnsResponder({
      hostname: 'Studio-Mac.local',
      getDisplayName: () => 'Studio Mac',
      getNetworkIps: () => {
        ipScanCount += 1;
        return {
          primaryIp: '192.168.1.42',
          allIps: [{ address: '192.168.1.42' }],
        };
      },
      getHttpPort: () => 5050,
      getHttpsPort: () => 5443,
      pollIntervalMs: 0,
      createMdns: factory,
    });

    responder.start();
    const mock = created[0];
    mock.emit('ready');
    ipScanCount = 0;
    mock.responses.length = 0;

    // Empty and non-array questions
    mock.emit('query', null);
    mock.emit('query', {});
    mock.emit('query', { questions: [] });

    // Unrelated service and host names
    mock.emit('query', {
      questions: [{ name: '_googlecast._tcp.local', type: 'PTR' }],
    });
    mock.emit('query', {
      questions: [{ name: 'other-host.local', type: 'A' }],
    });

    // Unsupported record types for our own names
    mock.emit('query', {
      questions: [{ name: 'studio-mac.local', type: 'AAAA' }],
    });
    mock.emit('query', { questions: [{ name: SERVICE_TYPE, type: 'A' }] });
    mock.emit('query', {
      questions: [{ name: DNS_SD_ENUM_NAME, type: 'TXT' }],
    });
    mock.emit('query', {
      questions: [{ name: `Studio Mac.${SERVICE_TYPE}`, type: 'A' }],
    });

    // Malformed question entries
    mock.emit('query', {
      questions: [
        null,
        undefined,
        'not-an-object',
        { name: 123, type: 'A' },
        { name: null, type: 'PTR' },
        { name: 'studio-mac.local', type: 42 },
        { name: 'studio-mac.local', type: {} },
      ],
    });

    assert.equal(ipScanCount, 0);
    assert.equal(mock.responses.length, 0);

    await responder.stop();
  });

  it('resolves live IP/port updates, reuses cached records when unchanged, handles uppercase trailing dots, and deduplicates multi-question packets', async () => {
    const { factory, created } = createMockMdnsFactory();
    let activeIp = '192.168.1.42';
    let httpPort = 5050;
    let httpsPort = 5443;
    let ipScanCount = 0;

    const responder = createMdnsResponder({
      hostname: 'Studio-Mac.local',
      getDisplayName: () => 'Studio Mac',
      getNetworkIps: () => {
        ipScanCount += 1;
        return {
          primaryIp: activeIp,
          allIps: activeIp ? [{ address: activeIp }] : [],
        };
      },
      getHttpPort: () => httpPort,
      getHttpsPort: () => httpsPort,
      pollIntervalMs: 0,
      createMdns: factory,
    });

    responder.start();
    const mock = created[0];
    mock.emit('ready');
    ipScanCount = 0;
    mock.responses.length = 0;

    // Uppercase name with trailing dot and omitted type (defaults to ANY)
    mock.emit('query', { questions: [{ name: 'STUDIO-MAC.LOCAL.' }] });
    assert.equal(ipScanCount, 1);
    assert.equal(mock.responses.length, 1);
    const firstARecord = mock.responses[0].packet.answers[0];
    assert.equal(firstARecord.type, 'A');
    assert.equal(firstARecord.data, '192.168.1.42');

    // Second identical query reuses cached record object when IP and ports are unchanged
    mock.emit('query', {
      questions: [{ name: 'studio-mac.local', type: 'A' }],
    });
    assert.equal(ipScanCount, 2);
    assert.equal(mock.responses.length, 2);
    assert.strictEqual(mock.responses[1].packet.answers[0], firstARecord);

    // Multi-question packet with duplicates deduplicates answers and additionals
    mock.emit('query', {
      questions: [
        { name: `${SERVICE_TYPE.toUpperCase()}.`, type: 'PTR' },
        { name: SERVICE_TYPE, type: 'PTR' },
        { name: `STUDIO MAC.${SERVICE_TYPE.toUpperCase()}.`, type: 'ANY' },
        { name: `Studio Mac.${SERVICE_TYPE}`, type: 'TXT' },
      ],
    });
    assert.equal(ipScanCount, 3);
    assert.equal(mock.responses.length, 3);
    const multiPacket = mock.responses[2].packet;
    assert.deepEqual(
      multiPacket.answers.map((r) => `${r.name}|${r.type}`),
      [
        `${SERVICE_TYPE}|PTR`,
        `Studio Mac.${SERVICE_TYPE}|SRV`,
        `Studio Mac.${SERVICE_TYPE}|TXT`,
      ],
    );
    assert.deepEqual(
      multiPacket.additionals.map((r) => `${r.name}|${r.type}`),
      [
        `Studio Mac.${SERVICE_TYPE}|SRV`,
        `Studio Mac.${SERVICE_TYPE}|TXT`,
        'studio-mac.local|A',
      ],
    );

    // Live IP and HTTPS port change without calling refresh() rebuilds records
    activeIp = '192.168.1.99';
    httpsPort = 6443;
    mock.emit('query', {
      questions: [
        { name: 'studio-mac.local', type: 'A' },
        { name: `Studio Mac.${SERVICE_TYPE}`, type: 'TXT' },
      ],
    });
    assert.equal(ipScanCount, 4);
    assert.equal(mock.responses.length, 4);
    const updatedPacket = mock.responses[3].packet;
    const updatedA = updatedPacket.answers.find((r) => r.type === 'A');
    const updatedTxt = updatedPacket.answers.find((r) => r.type === 'TXT');
    assert.notStrictEqual(updatedA, firstARecord);
    assert.equal(updatedA.data, '192.168.1.99');
    assert.deepEqual(
      updatedTxt.data.map((buf) => buf.toString('utf8')),
      ['path=/', 'http=5050', 'https=6443'],
    );

    // Skips responding when resolveCurrentTarget() returns no valid primaryIp
    activeIp = '';
    mock.emit('query', {
      questions: [{ name: 'studio-mac.local', type: 'A' }],
    });
    assert.equal(ipScanCount, 5);
    assert.equal(mock.responses.length, 4);

    await responder.stop();
  });
});

describe('TLS certificate .local SANs', () => {
  it('embeds sanitized DNS:<hostname>.local and valid hostname SANs in generated cert.pem', () => {
    const sanList = buildCertSanList(
      ['192.168.1.42'],
      "Ishant's MacBook Pro.local",
    );
    assert.ok(sanList.includes('IP:127.0.0.1'));
    assert.ok(sanList.includes('DNS:localhost'));
    assert.ok(sanList.includes('DNS:ishant-s-macbook-pro.local'));
    assert.ok(sanList.includes('IP:192.168.1.42'));

    const tempSslDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'ssl-'));
    const creds = ensureSelfSignedCert(['192.168.1.42'], {
      sslDir: tempSslDir,
      hostname: 'MacBook-Pro.local',
    });
    assert.ok(
      creds && creds.cert && creds.key,
      'Expected self-signed certificate to be generated',
    );

    const x509 = new crypto.X509Certificate(creds.cert);
    const san = x509.subjectAltName || '';
    assert.ok(
      san.includes('DNS:macbook-pro.local'),
      `Expected DNS:macbook-pro.local in SAN: ${san}`,
    );
    assert.ok(
      san.includes('DNS:localhost'),
      `Expected DNS:localhost in SAN: ${san}`,
    );
    assert.ok(
      san.includes('IP Address:192.168.1.42'),
      `Expected IP:192.168.1.42 in SAN: ${san}`,
    );
  });

  it('respects AIRBRIDGE_SSL_DIR for certificate creation and getLocalCertInfo lookup', () => {
    const prevSslDir = process.env.AIRBRIDGE_SSL_DIR;
    const envSslDir = path.join(TEST_ROOT_DIR, 'env-ssl-dir');
    const otherEnvSslDir = path.join(TEST_ROOT_DIR, 'other-env-ssl-dir');
    const explicitSslDir = path.join(TEST_ROOT_DIR, 'explicit-ssl-dir');

    try {
      process.env.AIRBRIDGE_SSL_DIR = envSslDir;

      const creds = ensureSelfSignedCert(['192.168.1.55'], {
        hostname: 'Docker-Host.local',
      });
      assert.ok(
        creds && creds.cert && creds.key && creds.fingerprint256,
        'Expected certificate generation in AIRBRIDGE_SSL_DIR',
      );
      assert.equal(fs.existsSync(path.join(envSslDir, 'key.pem')), true);
      assert.equal(fs.existsSync(path.join(envSslDir, 'cert.pem')), true);
      assert.equal(fs.existsSync(path.join(envSslDir, 'ips.txt')), true);

      const info = getLocalCertInfo();
      assert.ok(info, 'Expected getLocalCertInfo to return cert metadata');
      assert.equal(info.fingerprint256, creds.fingerprint256);
      assert.equal(info.certPem, creds.cert.toString('utf8'));

      // Switching AIRBRIDGE_SSL_DIR to an empty directory must not return stale cached metadata
      fs.mkdirSync(otherEnvSslDir, { recursive: true });
      process.env.AIRBRIDGE_SSL_DIR = otherEnvSslDir;
      assert.equal(getLocalCertInfo(), null);

      // Explicit options.sslDir takes precedence over AIRBRIDGE_SSL_DIR
      const explicitCreds = ensureSelfSignedCert(['192.168.1.56'], {
        sslDir: explicitSslDir,
        hostname: 'Explicit-Host.local',
      });
      assert.ok(explicitCreds && explicitCreds.cert && explicitCreds.key);
      assert.equal(fs.existsSync(path.join(explicitSslDir, 'cert.pem')), true);
      assert.equal(fs.existsSync(path.join(otherEnvSslDir, 'cert.pem')), false);

      // Switching AIRBRIDGE_SSL_DIR back to envSslDir reads the persisted certificate from disk
      process.env.AIRBRIDGE_SSL_DIR = envSslDir;
      const reloadedInfo = getLocalCertInfo();
      assert.ok(
        reloadedInfo,
        'Expected uncached lookup from AIRBRIDGE_SSL_DIR',
      );
      assert.equal(reloadedInfo.fingerprint256, creds.fingerprint256);
    } finally {
      if (prevSslDir === undefined) {
        delete process.env.AIRBRIDGE_SSL_DIR;
      } else {
        process.env.AIRBRIDGE_SSL_DIR = prevSslDir;
      }
    }
  });
});

describe('GET /api/info and /api/diagnostics mDNS fields', () => {
  it('exposes localHostname, mdnsUrl, mdnsActive and UDP 5353 firewall diagnostics', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const expectedHost = getLocalHostname();

    try {
      const infoRes = await fetch(`${baseUrl}/api/info`);
      assert.equal(infoRes.status, 200);
      const info = await infoRes.json();

      assert.equal(info.localHostname, expectedHost);
      assert.equal(info.mdnsUrl, `http://${expectedHost}:${port}`);
      assert.equal(typeof info.mdnsActive, 'boolean');
      assert.equal(info.url, `http://${info.primaryIp}:${port}`);
      assert.ok(Array.isArray(info.allIps));

      const diagRes = await fetch(`${baseUrl}/api/diagnostics`);
      assert.equal(diagRes.status, 200);
      const diag = await diagRes.json();

      assert.ok(
        diag.firewall.commands.macos.some((c) => c.command.includes('5353')),
      );
      assert.ok(
        diag.firewall.commands.windows.some((c) => c.command.includes('5353')),
      );
      assert.ok(
        diag.firewall.commands.linux.some((c) =>
          c.command.includes('5353/udp'),
        ),
      );
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
