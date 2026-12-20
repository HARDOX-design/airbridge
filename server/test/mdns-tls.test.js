const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('events');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_ROOT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-mdns-test-'));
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
const { buildCertSanList, ensureSelfSignedCert } = require('../security/tlsCert');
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
  try { await stateStore?.writeQueue; } catch (_) {}
  try { fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true }); } catch (_) {}
});

describe('mDNS hostname sanitization', () => {
  it('sanitizes hostnames to RFC 1035 DNS labels ([a-z0-9-], max 63 chars)', () => {
    assert.equal(sanitizeMdnsLabel('MacBook-Pro.local'), 'macbook-pro');
    assert.equal(sanitizeMdnsLabel("Ishant's MacBook Pro!"), 'ishant-s-macbook-pro');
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
    assert.equal(sanitizeMdnsLabel(`${'-'.repeat(50000)}host${'-'.repeat(50000)}`), 'host');
    assert.equal(sanitizeMdnsLabel(`${'.'.repeat(50000)}`), 'airbridge');
    const elapsedMs = performance.now() - start;
    assert.ok(elapsedMs < 250, `expected linear-time sanitization (<250ms), got ${elapsedMs.toFixed(1)}ms`);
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
      getNetworkIps: () => ({ primaryIp: activeIp, allIps: [{ address: activeIp }] }),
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
    assert.ok(initialAnswers.some((r) => r.type === 'A' && r.name === 'studio-mac.local' && r.data === '192.168.1.42'));
    assert.ok(initialAnswers.some((r) => r.type === 'PTR' && r.name === SERVICE_TYPE));
    assert.ok(initialAnswers.some((r) => r.type === 'SRV' && r.data.port === 5050 && r.data.target === 'studio-mac.local'));

    // Answer A query for studio-mac.local
    mock.emit('query', { questions: [{ name: 'STUDIO-MAC.LOCAL', type: 'A' }] });
    assert.equal(mock.responses.length, 2);
    assert.equal(mock.responses[1].packet.answers[0].type, 'A');
    assert.equal(mock.responses[1].packet.answers[0].data, '192.168.1.42');

    // Answer PTR query for _airbridge._tcp.local
    mock.emit('query', { questions: [{ name: SERVICE_TYPE, type: 'PTR' }] });
    assert.equal(mock.responses.length, 3);
    assert.equal(mock.responses[2].packet.answers[0].type, 'PTR');
    assert.ok(mock.responses[2].packet.additionals.some((r) => r.type === 'SRV'));
    assert.ok(mock.responses[2].packet.additionals.some((r) => r.type === 'A' && r.data === '192.168.1.42'));

    // Answer DNS-SD enumeration query
    mock.emit('query', { questions: [{ name: DNS_SD_ENUM_NAME, type: 'PTR' }] });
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
    assert.ok(newAnnouncement.some((r) => r.type === 'A' && r.ttl > 0 && r.data === '192.168.1.99'));

    // Stop sends goodbye packets (TTL=0) and destroys socket
    await responder.stop();
    assert.equal(responder.isActive(), false);
    assert.equal(mock.destroyed, true);
    const finalGoodbye = mock.responses[mock.responses.length - 1].packet.answers;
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
});

describe('TLS certificate .local SANs', () => {
  it('embeds sanitized DNS:<hostname>.local and valid hostname SANs in generated cert.pem', () => {
    const sanList = buildCertSanList(['192.168.1.42'], "Ishant's MacBook Pro.local");
    assert.ok(sanList.includes('IP:127.0.0.1'));
    assert.ok(sanList.includes('DNS:localhost'));
    assert.ok(sanList.includes('DNS:ishant-s-macbook-pro.local'));
    assert.ok(sanList.includes('IP:192.168.1.42'));

    const tempSslDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'ssl-'));
    const creds = ensureSelfSignedCert(['192.168.1.42'], {
      sslDir: tempSslDir,
      hostname: 'MacBook-Pro.local',
    });
    assert.ok(creds && creds.cert && creds.key, 'Expected self-signed certificate to be generated');

    const x509 = new crypto.X509Certificate(creds.cert);
    const san = x509.subjectAltName || '';
    assert.ok(san.includes('DNS:macbook-pro.local'), `Expected DNS:macbook-pro.local in SAN: ${san}`);
    assert.ok(san.includes('DNS:localhost'), `Expected DNS:localhost in SAN: ${san}`);
    assert.ok(san.includes('IP Address:192.168.1.42'), `Expected IP:192.168.1.42 in SAN: ${san}`);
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

      assert.ok(diag.firewall.commands.macos.some((c) => c.command.includes('5353')));
      assert.ok(diag.firewall.commands.windows.some((c) => c.command.includes('5353')));
      assert.ok(diag.firewall.commands.linux.some((c) => c.command.includes('5353/udp')));
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
