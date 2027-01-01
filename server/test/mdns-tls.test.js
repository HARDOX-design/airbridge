const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('events');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const express = require('express');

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
  buildMobileConfigProfile,
  ensureSelfSignedCert,
  ensureSelfSignedCertAsync,
  generateLeafCertInProcessAsync,
  generateRootCaInProcessAsync,
  getLocalCertInfo,
  getTlsStatus,
} = require('../security/tlsCert');
const { createInfoRouter } = require('../routes/info');
const { createOfficeRouter } = require('../routes/office');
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
    assert.equal(x509.subject, 'CN=AirBridge Local');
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

    const status = getTlsStatus();
    assert.equal(status.status, 'ready');
    assert.equal(status.generator, 'openssl');
    assert.equal(status.fallbackReason, null);
    assert.equal(status.errorCode, null);
    assert.equal(status.errorMessage, null);
  });

  it('falls back to in-process Node.js X.509 v3 generator when openssl throws ENOENT and serves HTTPS', async () => {
    const tempSslDir = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'ssl-fallback-enoent-'),
    );
    let opensslAttempts = 0;
    const mockExecFileSync = () => {
      opensslAttempts += 1;
      const err = new Error('spawnSync openssl ENOENT');
      err.code = 'ENOENT';
      throw err;
    };

    const ips = ['192.168.1.42', '10.0.0.9'];
    const hostname = "Ishant's MacBook Pro.local";
    const expectedSans = buildCertSanList(ips, hostname);

    const creds = ensureSelfSignedCert(ips, {
      sslDir: tempSslDir,
      hostname,
      execFileSync: mockExecFileSync,
    });
    assert.equal(opensslAttempts, 1);
    assert.ok(
      creds && creds.cert && creds.key,
      'Expected in-process fallback certificate to be generated',
    );

    const status = getTlsStatus();
    assert.equal(status.status, 'ready');
    assert.equal(status.generator, 'in_process_fallback');
    assert.ok(
      status.fallbackReason && status.fallbackReason.includes('ENOENT'),
      `Expected ENOENT fallbackReason, got: ${status.fallbackReason}`,
    );
    assert.equal(status.errorCode, null);
    assert.equal(status.errorMessage, null);

    const x509 = new crypto.X509Certificate(creds.cert);
    const caX509 = new crypto.X509Certificate(creds.ca);
    assert.equal(caX509.subject, 'CN=AirBridge Local Root CA');
    assert.equal(caX509.ca, true);
    assert.equal(caX509.verify(caX509.publicKey), true);
    assert.equal(x509.subject, 'CN=AirBridge Local');
    assert.equal(x509.issuer, 'CN=AirBridge Local Root CA');
    assert.equal(x509.ca, false);
    assert.equal(x509.verify(caX509.publicKey), true);
    assert.ok(
      Array.isArray(x509.keyUsage) &&
        x509.keyUsage.includes('1.3.6.1.5.5.7.3.1'),
      `Expected serverAuth EKU in keyUsage: ${JSON.stringify(x509.keyUsage)}`,
    );

    const validityDays =
      (Date.parse(x509.validTo) - Date.parse(x509.validFrom)) /
      (24 * 60 * 60 * 1000);
    assert.ok(
      Math.abs(validityDays - 398) < 1,
      `Expected ~398 day leaf validity, got ${validityDays}`,
    );
    const caValidityDays =
      (Date.parse(caX509.validTo) - Date.parse(caX509.validFrom)) /
      (24 * 60 * 60 * 1000);
    assert.ok(
      Math.abs(caValidityDays - 3650) < 1,
      `Expected ~3650 day CA validity, got ${caValidityDays}`,
    );

    const san = x509.subjectAltName || '';
    for (const entry of expectedSans) {
      const expectedToken = entry.startsWith('IP:')
        ? `IP Address:${entry.slice(3)}`
        : entry;
      assert.ok(
        san.includes(expectedToken),
        `Expected ${expectedToken} in SAN: ${san}`,
      );
    }

    if (process.platform !== 'win32') {
      const keyMode =
        fs.lstatSync(path.join(tempSslDir, 'key.pem')).mode & 0o777;
      const caKeyMode =
        fs.lstatSync(path.join(tempSslDir, 'ca-key.pem')).mode & 0o777;
      assert.equal(keyMode, 0o600);
      assert.equal(caKeyMode, 0o600);
    }

    // Verify certificate chain is accepted by https.createServer() when client trusts only Root CA
    const httpsSrv = https.createServer(
      { key: creds.key, cert: creds.cert },
      (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('ok-tls');
      },
    );
    await new Promise((resolve) => httpsSrv.listen(0, '127.0.0.1', resolve));
    const httpsPort = httpsSrv.address().port;
    try {
      const body = await new Promise((resolve, reject) => {
        const req = https.get(
          {
            hostname: '127.0.0.1',
            port: httpsPort,
            ca: creds.ca,
            rejectUnauthorized: true,
          },
          (res) => {
            let data = '';
            res.on('data', (chunk) => {
              data += chunk;
            });
            res.on('end', () => resolve(data));
          },
        );
        req.on('error', reject);
      });
      assert.equal(body, 'ok-tls');
    } finally {
      await new Promise((resolve) => httpsSrv.close(resolve));
    }

    // Reloading from SAN cache preserves generator metadata without invoking openssl again
    const reloaded = ensureSelfSignedCert(ips, {
      sslDir: tempSslDir,
      hostname,
      execFileSync: mockExecFileSync,
    });
    assert.equal(opensslAttempts, 1);
    assert.equal(reloaded.fingerprint256, creds.fingerprint256);
    assert.equal(getTlsStatus().generator, 'in_process_fallback');
  });

  it('falls back when openssl exits with an error and when PATH is empty without retrying openssl', () => {
    const tempSslDir = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'ssl-fallback-exit-'),
    );
    const creds = ensureSelfSignedCert(['192.168.1.55'], {
      sslDir: tempSslDir,
      hostname: 'windows-host',
      execFileSync: () => {
        const err = new Error('openssl exited with code 1');
        err.status = 1;
        throw err;
      },
    });
    assert.ok(creds && creds.cert && creds.key);
    const exitStatus = getTlsStatus();
    assert.equal(exitStatus.status, 'ready');
    assert.equal(exitStatus.generator, 'in_process_fallback');
    assert.ok(exitStatus.fallbackReason.includes('EXIT_1'));

    // Test real empty PATH in an isolated Node subprocess (no openssl on PATH)
    const emptyPathSslDir1 = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'ssl-empty-path-1-'),
    );
    const emptyPathSslDir2 = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'ssl-empty-path-2-'),
    );
    const tlsCertModulePath = path.resolve(__dirname, '../security/tlsCert.js');
    const out = execFileSync(
      process.execPath,
      [
        '-e',
        `
        const crypto = require('crypto');
        const { ensureSelfSignedCert, getTlsStatus } = require(${JSON.stringify(tlsCertModulePath)});
        const c1 = ensureSelfSignedCert(['192.168.10.2'], { sslDir: ${JSON.stringify(emptyPathSslDir1)}, hostname: 'win-box' });
        const s1 = getTlsStatus();
        const c2 = ensureSelfSignedCert(['192.168.10.3'], { sslDir: ${JSON.stringify(emptyPathSslDir2)}, hostname: 'win-box' });
        const s2 = getTlsStatus();
        const x1 = new crypto.X509Certificate(c1.cert);
        console.log(JSON.stringify({
          subject: x1.subject,
          san: x1.subjectAltName,
          s1,
          s2,
          hasC2: Boolean(c2 && c2.cert && c2.key),
        }));
        `,
      ],
      {
        env: { ...process.env, PATH: '' },
        encoding: 'utf8',
        timeout: 15000,
      },
    );
    const parsed = JSON.parse(out.trim().split('\n').pop());
    assert.equal(parsed.subject, 'CN=AirBridge Local');
    assert.ok(parsed.san.includes('IP Address:192.168.10.2'));
    assert.equal(parsed.s1.status, 'ready');
    assert.equal(parsed.s1.generator, 'in_process_fallback');
    assert.ok(parsed.s1.fallbackReason.includes('ENOENT'));
    assert.equal(parsed.hasC2, true);
    assert.equal(parsed.s2.generator, 'in_process_fallback');
    assert.ok(
      parsed.s2.fallbackReason.includes('cached'),
      `Expected cached ENOENT fallback on second boot call, got: ${parsed.s2.fallbackReason}`,
    );
  });

  it('records structured TLS error status and exposes it in /api/diagnostics and /api/info without leaking private keys', async () => {
    const blockedDir = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'ssl-readonly-'),
    );
    if (process.platform !== 'win32') {
      fs.chmodSync(blockedDir, 0o500);
    }

    let failedCreds = null;
    let errorStatus = null;
    try {
      if (process.platform !== 'win32') {
        failedCreds = ensureSelfSignedCert(['192.168.1.99'], {
          sslDir: path.join(blockedDir, 'nested-ssl'),
          hostname: 'readonly-host',
          execFileSync: () => {
            const err = new Error('spawnSync openssl ENOENT');
            err.code = 'ENOENT';
            throw err;
          },
        });
        errorStatus = getTlsStatus();
      } else {
        const symlinkTarget = path.join(TEST_ROOT_DIR, 'ssl-symlink-target');
        const symlinkDir = path.join(TEST_ROOT_DIR, 'ssl-symlink-link');
        fs.mkdirSync(symlinkTarget, { recursive: true });
        fs.symlinkSync(symlinkTarget, symlinkDir);
        failedCreds = ensureSelfSignedCert(['192.168.1.99'], {
          sslDir: symlinkDir,
        });
        errorStatus = getTlsStatus();
      }
    } finally {
      if (process.platform !== 'win32') {
        fs.chmodSync(blockedDir, 0o700);
      }
    }

    assert.equal(failedCreds, null);
    assert.equal(errorStatus.status, 'error');
    assert.equal(errorStatus.generator, null);
    assert.ok(errorStatus.errorCode, 'Expected non-null errorCode');
    assert.ok(errorStatus.errorMessage, 'Expected non-null errorMessage');
    assert.equal(errorStatus.errorMessage.includes(blockedDir), false);

    // Verify /api/diagnostics and /api/info expose the structured TLS error status
    const testApp = express();
    testApp.use(
      '/api',
      createInfoRouter({
        getNetworkIps: () => ({ primaryIp: '127.0.0.1', allIps: [] }),
        PORT: 5050,
        getHttpPort: () => 5050,
        getHttpsPort: () => null,
        getCertInfo: () => getLocalCertInfo(),
        getTlsStatus: () => errorStatus,
        getSanitizedHostname: () => 'test-host',
        isWindows: false,
        isMac: false,
        isLinux: true,
        getSanitizedDownloadsDir: () => '~/Downloads',
        getUniqueDevices: () => [],
        stateStore,
        getHostBattery: async () => null,
      }),
    );

    const testSrv = http.createServer(testApp);
    await new Promise((resolve) => testSrv.listen(0, '127.0.0.1', resolve));
    const port = testSrv.address().port;
    try {
      const [infoRes, diagRes] = await Promise.all([
        fetch(`http://127.0.0.1:${port}/api/info`),
        fetch(`http://127.0.0.1:${port}/api/diagnostics`),
      ]);
      assert.equal(infoRes.status, 200);
      assert.equal(diagRes.status, 200);
      const infoBody = await infoRes.json();
      const diagBody = await diagRes.json();

      assert.equal(infoBody.tls.status, 'error');
      assert.equal(infoBody.tls.generator, null);
      assert.equal(infoBody.tls.errorCode, errorStatus.errorCode);
      assert.equal(infoBody.tls.errorMessage, errorStatus.errorMessage);

      assert.equal(diagBody.tls.enabled, false);
      assert.equal(diagBody.tls.status, 'error');
      assert.equal(diagBody.tls.generator, null);
      assert.equal(diagBody.tls.errorCode, errorStatus.errorCode);
      assert.equal(diagBody.tls.errorMessage, errorStatus.errorMessage);

      assert.equal(JSON.stringify(infoBody).includes('PRIVATE KEY'), false);
      assert.equal(JSON.stringify(diagBody).includes('PRIVATE KEY'), false);
    } finally {
      await new Promise((resolve) => testSrv.close(resolve));
    }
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
      assert.equal(fs.existsSync(path.join(envSslDir, 'ca-key.pem')), true);
      assert.equal(fs.existsSync(path.join(envSslDir, 'ca-cert.pem')), true);
      assert.equal(fs.existsSync(path.join(envSslDir, 'key.pem')), true);
      assert.equal(fs.existsSync(path.join(envSslDir, 'cert.pem')), true);
      assert.equal(fs.existsSync(path.join(envSslDir, 'ips.txt')), true);

      const info = getLocalCertInfo();
      assert.ok(info, 'Expected getLocalCertInfo to return cert metadata');
      assert.equal(info.fingerprint256, creds.caFingerprint256);
      assert.equal(info.caFingerprint256, creds.caFingerprint256);
      assert.equal(info.leafFingerprint256, creds.fingerprint256);
      assert.equal(info.certPem, creds.ca.toString('utf8'));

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

      // Switching AIRBRIDGE_SSL_DIR back to envSslDir reads the persisted Root CA from disk
      process.env.AIRBRIDGE_SSL_DIR = envSslDir;
      const reloadedInfo = getLocalCertInfo();
      assert.ok(
        reloadedInfo,
        'Expected uncached lookup from AIRBRIDGE_SSL_DIR',
      );
      assert.equal(reloadedInfo.fingerprint256, creds.caFingerprint256);
    } finally {
      if (prevSslDir === undefined) {
        delete process.env.AIRBRIDGE_SSL_DIR;
      } else {
        process.env.AIRBRIDGE_SSL_DIR = prevSslDir;
      }
    }
  });
});

describe('Async TLS certificate pipeline (ensureSelfSignedCertAsync)', () => {
  it('generates with OpenSSL asynchronously, enforces permissions, and serves subsequent calls from cache', async () => {
    const tempSslDir = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'ssl-async-openssl-'),
    );
    const creds = await ensureSelfSignedCertAsync(['192.168.1.42'], {
      sslDir: tempSslDir,
      hostname: 'Async-MacBook.local',
    });
    assert.ok(
      creds && creds.cert && creds.key && creds.fingerprint256,
      'Expected async OpenSSL certificate to be generated',
    );

    const x509 = new crypto.X509Certificate(creds.cert);
    const san = x509.subjectAltName || '';
    assert.equal(x509.subject, 'CN=AirBridge Local');
    assert.ok(
      san.includes('DNS:async-macbook.local'),
      `Expected DNS:async-macbook.local in SAN: ${san}`,
    );
    assert.ok(
      san.includes('IP Address:192.168.1.42'),
      `Expected IP:192.168.1.42 in SAN: ${san}`,
    );

    if (process.platform !== 'win32') {
      const dirMode = fs.lstatSync(tempSslDir).mode & 0o777;
      const keyMode =
        fs.lstatSync(path.join(tempSslDir, 'key.pem')).mode & 0o777;
      assert.equal(dirMode, 0o700);
      assert.equal(keyMode, 0o600);
    }

    const status = getTlsStatus();
    assert.equal(status.status, 'ready');
    assert.equal(status.generator, 'openssl');
    assert.equal(status.fallbackReason, null);
    assert.equal(status.errorCode, null);

    // Cache hit must not invoke execFile again
    let execFileCalls = 0;
    const cached = await ensureSelfSignedCertAsync(['192.168.1.42'], {
      sslDir: tempSslDir,
      hostname: 'Async-MacBook.local',
      execFile: () => {
        execFileCalls += 1;
        throw new Error('should not invoke openssl on cache hit');
      },
    });
    assert.equal(execFileCalls, 0);
    assert.equal(cached.fingerprint256, creds.fingerprint256);
    assert.equal(getTlsStatus().generator, 'openssl');
  });

  it('falls back to async in-process RSA-2048 generator on ENOENT, serves HTTPS, and caches ENOENT on empty PATH', async () => {
    const tempSslDir = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'ssl-async-fallback-enoent-'),
    );
    let opensslAttempts = 0;
    const mockExecFile = (_bin, _args, _opts, cb) => {
      opensslAttempts += 1;
      const err = new Error('spawn openssl ENOENT');
      err.code = 'ENOENT';
      cb(err);
    };

    const ips = ['192.168.1.77', '10.0.0.12'];
    const hostname = 'Async-Fallback-Host.local';
    const creds = await ensureSelfSignedCertAsync(ips, {
      sslDir: tempSslDir,
      hostname,
      execFile: mockExecFile,
    });
    assert.equal(opensslAttempts, 1);
    assert.ok(creds && creds.cert && creds.key && creds.fingerprint256);

    const status = getTlsStatus();
    assert.equal(status.status, 'ready');
    assert.equal(status.generator, 'in_process_fallback');
    assert.ok(
      status.fallbackReason && status.fallbackReason.includes('ENOENT'),
    );

    const x509 = new crypto.X509Certificate(creds.cert);
    const caX509 = new crypto.X509Certificate(creds.ca);
    assert.equal(caX509.ca, true);
    assert.equal(x509.subject, 'CN=AirBridge Local');
    assert.equal(x509.issuer, 'CN=AirBridge Local Root CA');
    assert.equal(x509.ca, false);
    assert.equal(x509.verify(caX509.publicKey), true);
    assert.ok((x509.subjectAltName || '').includes('IP Address:192.168.1.77'));

    // Verify certificate chain works for a real HTTPS handshake trusting only Root CA
    const httpsSrv = https.createServer(
      { key: creds.key, cert: creds.cert },
      (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('ok-async-tls');
      },
    );
    await new Promise((resolve) => httpsSrv.listen(0, '127.0.0.1', resolve));
    const httpsPort = httpsSrv.address().port;
    try {
      const body = await new Promise((resolve, reject) => {
        const req = https.get(
          {
            hostname: '127.0.0.1',
            port: httpsPort,
            ca: creds.ca,
            rejectUnauthorized: true,
          },
          (res) => {
            let data = '';
            res.on('data', (chunk) => {
              data += chunk;
            });
            res.on('end', () => resolve(data));
          },
        );
        req.on('error', reject);
      });
      assert.equal(body, 'ok-async-tls');
    } finally {
      await new Promise((resolve) => httpsSrv.close(resolve));
    }

    // Verify numeric exit code fallback formatting (child_process.execFile sets numeric err.code)
    const exitSslDir = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'ssl-async-fallback-exit-'),
    );
    const exitCreds = await ensureSelfSignedCertAsync(['192.168.1.78'], {
      sslDir: exitSslDir,
      hostname: 'async-exit-host',
      execFile: async () => {
        const err = new Error('openssl exited with code 1');
        err.code = 1;
        throw err;
      },
    });
    assert.ok(exitCreds && exitCreds.cert && exitCreds.key);
    assert.equal(getTlsStatus().generator, 'in_process_fallback');
    assert.ok(getTlsStatus().fallbackReason.includes('EXIT_1'));

    // Verify real empty PATH caches ENOENT across async calls in an isolated subprocess
    const emptyPathDir1 = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'ssl-async-empty-path-1-'),
    );
    const emptyPathDir2 = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'ssl-async-empty-path-2-'),
    );
    const tlsCertModulePath = path.resolve(__dirname, '../security/tlsCert.js');
    const out = execFileSync(
      process.execPath,
      [
        '-e',
        `
        (async () => {
          const { ensureSelfSignedCertAsync, getTlsStatus } = require(${JSON.stringify(tlsCertModulePath)});
          const c1 = await ensureSelfSignedCertAsync(['192.168.20.2'], { sslDir: ${JSON.stringify(emptyPathDir1)}, hostname: 'async-win' });
          const s1 = getTlsStatus();
          const c2 = await ensureSelfSignedCertAsync(['192.168.20.3'], { sslDir: ${JSON.stringify(emptyPathDir2)}, hostname: 'async-win' });
          const s2 = getTlsStatus();
          console.log(JSON.stringify({ hasC1: Boolean(c1 && c1.cert), hasC2: Boolean(c2 && c2.cert), s1, s2 }));
        })();
        `,
      ],
      {
        env: { ...process.env, PATH: '' },
        encoding: 'utf8',
        timeout: 15000,
      },
    );
    const parsed = JSON.parse(out.trim().split('\n').pop());
    assert.equal(parsed.hasC1, true);
    assert.equal(parsed.hasC2, true);
    assert.equal(parsed.s1.generator, 'in_process_fallback');
    assert.ok(parsed.s1.fallbackReason.includes('ENOENT'));
    assert.equal(parsed.s2.generator, 'in_process_fallback');
    assert.ok(parsed.s2.fallbackReason.includes('cached'));
  });

  it('rejects symlinks in TLS certificate directory with TLS_SYMLINK_REJECTED', async () => {
    const symlinkTarget = path.join(TEST_ROOT_DIR, 'async-symlink-target');
    const symlinkDir = path.join(TEST_ROOT_DIR, 'async-symlink-dir');
    fs.mkdirSync(symlinkTarget, { recursive: true });
    fs.symlinkSync(symlinkTarget, symlinkDir);

    const dirResult = await ensureSelfSignedCertAsync(['192.168.1.88'], {
      sslDir: symlinkDir,
      hostname: 'symlink-host',
    });
    assert.equal(dirResult, null);
    assert.equal(getTlsStatus().status, 'error');
    assert.equal(getTlsStatus().errorCode, 'TLS_SYMLINK_REJECTED');

    // Also reject symlinked key.pem inside a real directory
    const realDir = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'ssl-async-file-symlink-'),
    );
    const dummyTarget = path.join(TEST_ROOT_DIR, 'async-dummy-key.pem');
    fs.writeFileSync(dummyTarget, 'dummy');
    fs.symlinkSync(dummyTarget, path.join(realDir, 'key.pem'));

    const fileResult = await ensureSelfSignedCertAsync(['192.168.1.89'], {
      sslDir: realDir,
      hostname: 'symlink-file-host',
    });
    assert.equal(fileResult, null);
    assert.equal(getTlsStatus().status, 'error');
    assert.equal(getTlsStatus().errorCode, 'TLS_SYMLINK_REJECTED');
  });

  it('coalesces concurrent ensureSelfSignedCertAsync calls for the same directory and SAN list', async () => {
    const tempSslDir = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'ssl-async-coalesce-'),
    );
    let execFileCalls = 0;
    const delayedEnoentExecFile = (_bin, _args, _opts, cb) => {
      execFileCalls += 1;
      setTimeout(() => {
        const err = new Error('spawn openssl ENOENT');
        err.code = 'ENOENT';
        cb(err);
      }, 40);
    };

    const opts = {
      sslDir: tempSslDir,
      hostname: 'coalesce-host.local',
      execFile: delayedEnoentExecFile,
    };
    const results = await Promise.all([
      ensureSelfSignedCertAsync(['192.168.1.90'], opts),
      ensureSelfSignedCertAsync(['192.168.1.90'], opts),
      ensureSelfSignedCertAsync(['192.168.1.90'], opts),
      ensureSelfSignedCertAsync(['192.168.1.90'], opts),
    ]);

    assert.equal(
      execFileCalls,
      1,
      'Expected concurrent calls to coalesce into a single generation',
    );
    for (const res of results) {
      assert.ok(res && res.cert && res.key && res.fingerprint256);
      assert.equal(res.fingerprint256, results[0].fingerprint256);
    }

    // Direct smoke check for active async Root CA and leaf generator exports
    const directCa = await generateRootCaInProcessAsync();
    assert.ok(directCa && directCa.keyPem && directCa.certPem);
    const directCaX509 = new crypto.X509Certificate(directCa.certPem);
    assert.equal(directCaX509.verify(directCaX509.publicKey), true);

    const directLeaf = await generateLeafCertInProcessAsync(
      directCa.certPem,
      directCa.keyPem,
      ['IP:127.0.0.1', 'DNS:localhost'],
    );
    assert.ok(directLeaf && directLeaf.keyPem && directLeaf.certPem);
    const directLeafX509 = new crypto.X509Certificate(directLeaf.certPem);
    assert.equal(directLeafX509.verify(directCaX509.publicKey), true);
  });
});

describe('Persistent local Root CA, IP rotation, and iOS .mobileconfig endpoint', () => {
  it('persists Root CA across LAN IP changes while re-signing leaf cert (OpenSSL & in-process)', async () => {
    for (const mode of ['openssl', 'in_process_fallback']) {
      const sslDir = fs.mkdtempSync(
        path.join(TEST_ROOT_DIR, `ssl-ca-persist-${mode}-`),
      );
      const extraOpts =
        mode === 'in_process_fallback'
          ? {
              execFileSync: () => {
                const err = new Error('spawnSync openssl ENOENT');
                err.code = 'ENOENT';
                throw err;
              },
            }
          : {};

      const first = ensureSelfSignedCert(['192.168.1.10'], {
        sslDir,
        hostname: 'Studio-Mac.local',
        ...extraOpts,
      });
      assert.ok(first && first.cert && first.key && first.ca);
      assert.equal(getTlsStatus().generator, mode);

      const second = ensureSelfSignedCert(['192.168.1.99'], {
        sslDir,
        hostname: 'Studio-Mac.local',
        ...extraOpts,
      });
      assert.ok(second && second.cert && second.key && second.ca);

      // Root CA must remain identical across IP changes
      assert.equal(second.caFingerprint256, first.caFingerprint256);
      assert.equal(second.ca.toString('utf8'), first.ca.toString('utf8'));

      // Leaf server cert must be regenerated with the new IP SAN
      assert.notEqual(second.fingerprint256, first.fingerprint256);
      const caX509 = new crypto.X509Certificate(second.ca);
      const leafX509 = new crypto.X509Certificate(second.cert);
      assert.equal(caX509.ca, true);
      assert.equal(leafX509.ca, false);
      assert.equal(leafX509.verify(caX509.publicKey), true);
      assert.ok(
        (leafX509.subjectAltName || '').includes('IP Address:192.168.1.99'),
      );
      assert.ok(
        !(leafX509.subjectAltName || '').includes('IP Address:192.168.1.10'),
      );

      // Full chain in cert.pem includes both leaf and Root CA
      const certBlocks =
        second.cert.toString('utf8').match(/-----BEGIN CERTIFICATE-----/g) ||
        [];
      assert.equal(certBlocks.length, 2);

      // Verify TLS handshake succeeds when client only trusts the original Root CA
      const httpsSrv = https.createServer(
        { key: second.key, cert: second.cert },
        (_req, res) => {
          res.writeHead(200, { 'Content-Type': 'text/plain' });
          res.end('ok-rotated');
        },
      );
      await new Promise((resolve) => httpsSrv.listen(0, '127.0.0.1', resolve));
      const port = httpsSrv.address().port;
      try {
        const body = await new Promise((resolve, reject) => {
          const req = https.get(
            {
              hostname: '127.0.0.1',
              port,
              ca: first.ca,
              rejectUnauthorized: true,
            },
            (res) => {
              let data = '';
              res.on('data', (chunk) => {
                data += chunk;
              });
              res.on('end', () => resolve(data));
            },
          );
          req.on('error', reject);
        });
        assert.equal(body, 'ok-rotated');
      } finally {
        await new Promise((resolve) => httpsSrv.close(resolve));
      }
    }
  });

  it('serves inline Root CA and .mobileconfig profile before Room PIN auth without leaking private keys', async () => {
    const sslDir = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'ssl-office-route-'),
    );
    const creds = ensureSelfSignedCert(['192.168.1.42'], {
      sslDir,
      hostname: 'MacBook-Pro.local',
    });
    assert.ok(creds && creds.ca && creds.caFingerprint256);

    const app = express();
    app.use(express.json());
    const officeState = {
      officeSecurity: { enabled: true, pin: '4821', requireApproval: true },
      approvedDevices: [],
      pendingApprovalRequests: [],
    };
    app.use(
      '/api/office',
      createOfficeRouter({
        stateStore: { getState: () => officeState, save: async () => {} },
        broadcastAll: () => {},
        broadcastDeviceList: () => {},
        getActiveDeviceIds: () => new Set(),
        getActiveDeviceCount: () => 0,
        getUniqueDevices: () => [],
        getCertInfo: () => getLocalCertInfo({ sslDir }),
      }),
    );

    const testSrv = http.createServer(app);
    await new Promise((resolve) => testSrv.listen(0, '127.0.0.1', resolve));
    const port = testSrv.address().port;

    try {
      // Simulate unauthenticated peer before PIN authorization
      const peerHeaders = { 'x-airbridge-simulated-peer': '1' };

      const caRes = await fetch(
        `http://127.0.0.1:${port}/api/office/tls-cert`,
        { headers: peerHeaders },
      );
      assert.equal(caRes.status, 200);
      assert.equal(
        caRes.headers.get('content-type'),
        'application/x-x509-ca-cert',
      );
      assert.ok(
        (caRes.headers.get('content-disposition') || '').startsWith('inline'),
      );
      assert.equal(
        caRes.headers.get('x-certificate-sha256'),
        creds.caFingerprint256,
      );
      const caBody = await caRes.text();
      assert.ok(caBody.includes('BEGIN CERTIFICATE'));
      assert.equal(caBody.includes('PRIVATE KEY'), false);
      const servedCa = new crypto.X509Certificate(caBody);
      assert.equal(servedCa.ca, true);
      assert.equal(servedCa.fingerprint256, creds.caFingerprint256);

      // Query param ?format=mobileconfig and .mobileconfig path alias both return valid XML plist
      for (const routePath of [
        '/api/office/tls-cert?format=mobileconfig',
        '/api/office/tls-cert.mobileconfig',
      ]) {
        const mcRes = await fetch(`http://127.0.0.1:${port}${routePath}`, {
          headers: peerHeaders,
        });
        assert.equal(mcRes.status, 200);
        assert.ok(
          (mcRes.headers.get('content-type') || '').includes(
            'application/x-apple-aspen-config',
          ),
        );
        assert.ok(
          (mcRes.headers.get('content-disposition') || '').startsWith('inline'),
        );
        assert.equal(
          mcRes.headers.get('x-certificate-sha256'),
          creds.caFingerprint256,
        );
        const mcBody = await mcRes.text();
        assert.ok(mcBody.includes('<plist version="1.0">'));
        assert.ok(mcBody.includes('<string>com.apple.security.root</string>'));
        assert.ok(mcBody.includes('AirBridge Local CA'));
        assert.equal(mcBody.includes('PRIVATE KEY'), false);

        // Extract base64 DER payload and confirm it decodes to the exact Root CA
        const dataMatch = mcBody.match(/<data>([\s\S]*?)<\/data>/);
        assert.ok(dataMatch, 'Expected <data> payload in .mobileconfig');
        const derBuf = Buffer.from(dataMatch[1].replace(/\s+/g, ''), 'base64');
        const embeddedCa = new crypto.X509Certificate(derBuf);
        assert.equal(embeddedCa.fingerprint256, creds.caFingerprint256);
      }

      // Deterministic host-scoped UUIDs across repeated profile generations
      const profileA = buildMobileConfigProfile(creds.ca, {
        fingerprint256: creds.caFingerprint256,
        hostname: 'MacBook-Pro.local',
      });
      const profileB = buildMobileConfigProfile(creds.ca, {
        fingerprint256: creds.caFingerprint256,
        hostname: 'MacBook-Pro.local',
      });
      assert.equal(profileA, profileB);
    } finally {
      await new Promise((resolve) => testSrv.close(resolve));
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
