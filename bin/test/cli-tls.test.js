'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const { parseArgs, getHelpText } = require('../lib/args');
const {
  normalizeSha256Fingerprint,
  loadCaCertPem,
  isTlsCertificateError,
  AirBridgeTlsAgent,
  createMultipartFormDataStream,
  createBlobStream,
  createTlsClient,
} = require('../lib/tlsClient');
const { uploadFileParallel } = require('../lib/upload');
const { probeAirBridge } = require('../lib/serverControl');
const { fetchPeers, resolveWebSocketCtor } = require('../lib/wsPeers');
const { runCli } = require('../airbridge');

const WebSocketServer = require('../../server/node_modules/ws').WebSocketServer;
const busboy = require('../../server/node_modules/busboy');

function createCaptureIo(extra = {}) {
  let out = '';
  let err = '';
  return {
    stdout: {
      isTTY: false,
      write: (chunk) => {
        out += String(chunk);
      },
    },
    stderr: {
      isTTY: false,
      write: (chunk) => {
        err += String(chunk);
      },
    },
    stdin: {
      isTTY: true,
    },
    getOut: () => out,
    getErr: () => err,
    ...extra,
  };
}

function generateSelfSignedCert(dir, san = 'IP:127.0.0.1,DNS:localhost') {
  const keyPath = path.join(dir, 'key.pem');
  const certPath = path.join(dir, 'cert.pem');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-days',
      '1',
      '-nodes',
      '-subj',
      '/CN=AirBridge Test',
      '-addext',
      `subjectAltName=${san}`,
    ],
    { stdio: 'ignore' },
  );
  const keyPem = fs.readFileSync(keyPath, 'utf8');
  const certPem = fs.readFileSync(certPath, 'utf8');
  const x509 = new crypto.X509Certificate(certPem);
  return {
    keyPath,
    certPath,
    keyPem,
    certPem,
    fingerprint256: x509.fingerprint256,
  };
}

function createMockHttpsAirBridgeServer(certBundle) {
  const storedFiles = new Map();
  const clipboardItems = [];
  let requestCount = 0;
  let secureConnectionCount = 0;

  const server = https.createServer(
    {
      key: certBundle.keyPem,
      cert: certBundle.certPem,
    },
    (req, res) => {
      requestCount += 1;
      const urlObj = new URL(req.url, 'https://127.0.0.1');

      if (req.method === 'GET' && urlObj.pathname === '/api/info') {
        const port = server.address().port;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            hostname: 'tls-test-host',
            primaryIp: '127.0.0.1',
            allIps: ['127.0.0.1'],
            platform: process.platform === 'win32' ? 'win32' : 'linux',
            port,
            httpsPort: port,
            url: `http://127.0.0.1:${port}`,
            httpsUrl: `https://127.0.0.1:${port}`,
            tlsFingerprint: certBundle.fingerprint256,
            officeSecurity: { enabled: false },
            roomSettings: { roomName: 'TLS Test Room' },
          }),
        );
        return;
      }

      if (req.method === 'GET' && urlObj.pathname === '/api/update/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'up_to_date',
            currentVersion: '1.1.0',
          }),
        );
        return;
      }

      if (req.method === 'GET' && urlObj.pathname === '/api/tls-cert') {
        res.writeHead(200, {
          'Content-Type': 'application/x-pem-file; charset=utf-8',
          'X-Certificate-SHA256': certBundle.fingerprint256,
        });
        res.end(certBundle.certPem);
        return;
      }

      if (req.method === 'GET' && urlObj.pathname === '/api/files') {
        const files = [];
        for (const [name, buf] of storedFiles.entries()) {
          files.push({
            name,
            size: buf.length,
            isDirectory: false,
            mtime: new Date().toISOString(),
          });
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ files }));
        return;
      }

      if (req.method === 'POST' && urlObj.pathname === '/api/upload') {
        const chunks = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => {
          const raw = Buffer.concat(chunks);
          const text = raw.toString('latin1');
          const filenameMatch = text.match(/filename="([^"]+)"/);
          const filename = filenameMatch ? filenameMatch[1] : 'uploaded.txt';
          const filePartIdx = filenameMatch
            ? raw.indexOf(Buffer.from(filenameMatch[0], 'latin1'))
            : 0;
          const headerEnd = raw.indexOf(
            Buffer.from('\r\n\r\n'),
            Math.max(0, filePartIdx),
          );
          const boundaryMatch = String(req.headers['content-type'] || '').match(
            /boundary=([^\s;]+)/i,
          );
          let fileContent = Buffer.from('');
          if (headerEnd !== -1 && boundaryMatch) {
            const closing = Buffer.from(`\r\n--${boundaryMatch[1]}`);
            const contentStart = headerEnd + 4;
            const contentEnd = raw.indexOf(closing, contentStart);
            if (contentEnd !== -1) {
              fileContent = raw.subarray(contentStart, contentEnd);
            }
          }
          storedFiles.set(filename, Buffer.from(fileContent));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              files: [
                {
                  name: filename,
                  relativePath: filename,
                  size: fileContent.length,
                },
              ],
            }),
          );
        });
        return;
      }

      if (req.method === 'GET' && urlObj.pathname.startsWith('/api/files/')) {
        const name = decodeURIComponent(
          urlObj.pathname.slice('/api/files/'.length),
        );
        const buf = storedFiles.get(name);
        if (!buf) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'File not found' }));
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(buf.length),
        });
        res.end(buf);
        return;
      }

      if (req.method === 'POST' && urlObj.pathname === '/api/clipboard') {
        const chunks = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const item = {
            id: `clip_${clipboardItems.length + 1}`,
            kind: 'text',
            text: body.text,
            from: body.from || 'CLI',
            timestamp: Date.now(),
          };
          clipboardItems.unshift(item);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, item }));
        });
        return;
      }

      if (req.method === 'GET' && urlObj.pathname === '/api/clipboard') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ items: clipboardItems }));
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
    },
  );

  server.on('secureConnection', () => {
    secureConnectionCount += 1;
  });

  const wss = new WebSocketServer({ server, path: '/ws' });
  wss.on('connection', (ws) => {
    ws.send(
      JSON.stringify({
        type: 'init',
        clientId: 'cli_self_1',
        devices: [
          {
            id: 'cli_self_1',
            name: 'AirBridge CLI',
            os: 'Linux',
            ip: '127.0.0.1',
          },
          {
            id: 'peer_phone_1',
            name: 'Pixel 9',
            os: 'Android',
            ip: '192.168.1.42',
          },
        ],
      }),
    );
  });

  return {
    server,
    wss,
    storedFiles,
    clipboardItems,
    getRequestCount: () => requestCount,
    resetRequestCount: () => {
      requestCount = 0;
    },
    getSecureConnectionCount: () => secureConnectionCount,
    resetSecureConnectionCount: () => {
      secureConnectionCount = 0;
    },
  };
}

describe('CLI TLS option parsing and validation', () => {
  const sampleHex =
    'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
  const sampleColon =
    'A1:B2:C3:D4:E5:F6:07:18:29:3A:4B:5C:6D:7E:8F:90:A1:B2:C3:D4:E5:F6:07:18:29:3A:4B:5C:6D:7E:8F:90';

  it('parses --ca-cert, --fingerprint, and --insecure in both space and equals syntax', () => {
    const p1 = parseArgs(
      [
        'status',
        '--ca-cert',
        './cert.pem',
        '--fingerprint',
        sampleHex,
        '--insecure',
      ],
      {},
    );
    assert.equal(p1.caCert, './cert.pem');
    assert.equal(p1.fingerprint, sampleColon);
    assert.equal(p1.insecure, true);

    const p2 = parseArgs(
      [
        'ls',
        '--ca-cert=/tmp/my.pem',
        `--fingerprint=sha256:${sampleColon.toLowerCase()}`,
      ],
      {},
    );
    assert.equal(p2.caCert, '/tmp/my.pem');
    assert.equal(p2.fingerprint, sampleColon);
    assert.equal(p2.insecure, false);
  });

  it('uses AIRBRIDGE_CA_CERT and AIRBRIDGE_TLS_FINGERPRINT env fallbacks and lets CLI flags override them', () => {
    const fromEnv = parseArgs(['status'], {
      AIRBRIDGE_CA_CERT: '/env/cert.pem',
      AIRBRIDGE_TLS_FINGERPRINT: sampleHex,
    });
    assert.equal(fromEnv.caCert, '/env/cert.pem');
    assert.equal(fromEnv.fingerprint, sampleColon);

    const otherHex = '00'.repeat(32);
    const otherColon = Array(32).fill('00').join(':');
    const overridden = parseArgs(
      ['status', '--ca-cert', '/cli/cert.pem', '--fingerprint', otherHex],
      {
        AIRBRIDGE_CA_CERT: '/env/cert.pem',
        AIRBRIDGE_TLS_FINGERPRINT: sampleHex,
      },
    );
    assert.equal(overridden.caCert, '/cli/cert.pem');
    assert.equal(overridden.fingerprint, otherColon);
  });

  it('rejects missing or malformed --fingerprint and AIRBRIDGE_TLS_FINGERPRINT values', () => {
    assert.throws(
      () => parseArgs(['status', '--fingerprint'], {}),
      /Missing value for --fingerprint/,
    );
    assert.throws(
      () => parseArgs(['status', '--fingerprint', 'not-a-sha256'], {}),
      /Invalid SHA-256 fingerprint for --fingerprint/,
    );
    assert.throws(
      () => parseArgs(['status', '--fingerprint=AA:BB:CC'], {}),
      /Invalid SHA-256 fingerprint for --fingerprint/,
    );
    assert.throws(
      () => parseArgs(['status'], { AIRBRIDGE_TLS_FINGERPRINT: 'zzzz' }),
      /Invalid SHA-256 fingerprint for AIRBRIDGE_TLS_FINGERPRINT/,
    );
    assert.throws(
      () => parseArgs(['status', '--ca-cert'], {}),
      /Missing value for --ca-cert/,
    );
    assert.throws(
      () => parseArgs(['status', '--ca-cert='], {}),
      /Missing value for --ca-cert/,
    );
  });

  it('parses --clear-fingerprint and --clear-ca-cert on hosts add and rejects conflicting or misplaced usage', () => {
    const cleared = parseArgs(
      [
        'hosts',
        'add',
        'studio',
        '--url',
        'https://192.168.1.20:5443',
        '--clear-fingerprint',
        '--clear-ca-cert',
      ],
      {},
    );
    assert.equal(cleared.clearFingerprint, true);
    assert.equal(cleared.clearCaCert, true);

    // Env fallback does not conflict with explicit --clear-* flags
    const clearedOverEnv = parseArgs(
      [
        'hosts',
        'add',
        'studio',
        '--url',
        'https://192.168.1.20:5443',
        '--clear-fingerprint',
        '--clear-ca-cert',
      ],
      {
        AIRBRIDGE_TLS_FINGERPRINT: sampleHex,
        AIRBRIDGE_CA_CERT: '/env/ca.pem',
      },
    );
    assert.equal(clearedOverEnv.clearFingerprint, true);
    assert.equal(clearedOverEnv.clearCaCert, true);

    // Conflicting CLI flags are rejected
    assert.throws(
      () =>
        parseArgs(
          [
            'hosts',
            'add',
            'studio',
            '--url',
            'https://192.168.1.20:5443',
            '--fingerprint',
            sampleHex,
            '--clear-fingerprint',
          ],
          {},
        ),
      /Cannot combine --fingerprint with --clear-fingerprint/,
    );
    assert.throws(
      () =>
        parseArgs(
          [
            'hosts',
            'add',
            'studio',
            '--url',
            'https://192.168.1.20:5443',
            '--ca-cert',
            './ca.pem',
            '--clear-ca-cert',
          ],
          {},
        ),
      /Cannot combine --ca-cert with --clear-ca-cert/,
    );

    // Misplaced on non-hosts commands or other hosts subactions
    assert.throws(
      () => parseArgs(['status', '--clear-fingerprint'], {}),
      /--clear-fingerprint/,
    );
    assert.throws(
      () => parseArgs(['hosts', 'list', '--clear-fingerprint'], {}),
      /--clear-fingerprint is only supported with "hosts add"/,
    );
    assert.throws(
      () => parseArgs(['hosts', 'remove', 'studio', '--clear-ca-cert'], {}),
      /--clear-ca-cert is only supported with "hosts add"/,
    );
  });

  it('documents TLS flags and environment variables in help text', () => {
    const help = getHelpText();
    assert.match(help, /--ca-cert <path>/);
    assert.match(help, /--fingerprint <sha256>/);
    assert.match(help, /--insecure/);
    assert.match(help, /AIRBRIDGE_CA_CERT/);
    assert.match(help, /AIRBRIDGE_TLS_FINGERPRINT/);
  });

  it('validates PEM files strictly and rejects missing, directory, or non-PEM paths before any network call', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-tls-pem-'));
    try {
      const notPemPath = path.join(tmpDir, 'plain.txt');
      fs.writeFileSync(notPemPath, 'hello world not a cert\n', 'utf8');

      const badPemPath = path.join(tmpDir, 'bad.pem');
      fs.writeFileSync(
        badPemPath,
        '-----BEGIN CERTIFICATE-----\nINVALIDBASE64!!!\n-----END CERTIFICATE-----\n',
        'utf8',
      );

      assert.throws(
        () => loadCaCertPem(path.join(tmpDir, 'missing.pem')),
        /file not found/,
      );
      assert.throws(
        () => loadCaCertPem(tmpDir),
        /expected a readable PEM certificate file/,
      );
      assert.throws(
        () => loadCaCertPem(notPemPath),
        /no valid X\.509 CERTIFICATE PEM block found/,
      );
      assert.throws(() => loadCaCertPem(badPemPath), /Invalid PEM certificate/);

      let probeCalled = false;
      const io = createCaptureIo({
        cwd: tmpDir,
        probeImpl: async () => {
          probeCalled = true;
          return { status: 'ready' };
        },
      });
      const exitMissing = await runCli(
        [
          'status',
          '--url',
          'https://127.0.0.1:5443',
          '--ca-cert',
          './missing.pem',
        ],
        io,
      );
      assert.equal(exitMissing, 1);
      assert.equal(probeCalled, false);
      assert.match(io.getErr(), /Cannot read --ca-cert file/);

      const ioBad = createCaptureIo({
        cwd: tmpDir,
        probeImpl: async () => {
          probeCalled = true;
          return { status: 'ready' };
        },
      });
      const exitNonPem = await runCli(
        ['ls', '--url', 'https://127.0.0.1:5443', '--ca-cert', './plain.txt'],
        ioBad,
      );
      assert.equal(exitNonPem, 1);
      assert.equal(probeCalled, false);
      assert.match(ioBad.getErr(), /Invalid PEM certificate/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('normalizes SHA-256 fingerprints and classifies TLS error codes', () => {
    assert.equal(normalizeSha256Fingerprint(sampleHex), sampleColon);
    assert.equal(
      normalizeSha256Fingerprint(`SHA256:${sampleColon.toLowerCase()}`),
      sampleColon,
    );
    assert.equal(
      isTlsCertificateError({ code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }),
      true,
    );
    assert.equal(
      isTlsCertificateError({ code: 'SELF_SIGNED_CERT_IN_CHAIN' }),
      true,
    );
    assert.equal(
      isTlsCertificateError({ code: 'ERR_TLS_CERT_ALTNAME_INVALID' }),
      true,
    );
    assert.equal(
      isTlsCertificateError({ code: 'ERR_TLS_FINGERPRINT_MISMATCH' }),
      true,
    );
    assert.equal(isTlsCertificateError({ code: 'ECONNREFUSED' }), false);
  });
});

describe('wsPeers TLS routing', () => {
  it('routes wss:// with custom TLS options through ws package and forwards options', async () => {
    let capturedUrl = null;
    let capturedOptions = null;

    class FakeWs {
      constructor(url, opts) {
        capturedUrl = url;
        capturedOptions = opts;
        this.readyState = 1;
        this.handlers = new Map();
        setImmediate(() => {
          const msgHandler = this.handlers.get('message');
          if (msgHandler) {
            msgHandler(
              JSON.stringify({
                type: 'init',
                clientId: 'self_1',
                devices: [
                  { id: 'self_1', name: 'CLI', os: 'Linux' },
                  { id: 'peer_1', name: 'Phone', os: 'iOS' },
                ],
              }),
            );
          }
        });
      }
      on(evt, fn) {
        this.handlers.set(evt, fn);
      }
      off(evt) {
        this.handlers.delete(evt);
      }
      close() {
        this.readyState = 3;
      }
    }

    const tlsOptions = { rejectUnauthorized: true, ca: 'FAKE_CA' };
    const result = await fetchPeers({
      baseUrl: 'https://192.168.1.20:5443',
      WebSocketImpl: FakeWs,
      tlsOptions,
    });
    assert.equal(capturedUrl, 'wss://192.168.1.20:5443/ws?name=AirBridge+CLI');
    assert.deepEqual(capturedOptions, tlsOptions);
    assert.equal(result.peers.length, 1);
    assert.equal(result.peers[0].id, 'peer_1');

    // Plain ws:// should not pass TLS options
    capturedOptions = 'UNSET';
    await fetchPeers({
      baseUrl: 'http://192.168.1.20:5050',
      WebSocketImpl: FakeWs,
      tlsOptions,
    });
    assert.equal(capturedOptions, undefined);
  });

  it('skips global WebSocket and loads server/node_modules/ws when preferWsPackage is true', () => {
    class GlobalStub {}
    class WsPkgStub {}
    const ctor = resolveWebSocketCtor({
      preferWsPackage: true,
      globalWebSocket: GlobalStub,
      requireFn: () => WsPkgStub,
    });
    assert.equal(ctor, WsPkgStub);

    assert.throws(
      () =>
        resolveWebSocketCtor({
          preferWsPackage: true,
          globalWebSocket: GlobalStub,
          requireFn: () => {
            throw new Error('MODULE_NOT_FOUND');
          },
        }),
      /Custom TLS options.*require the "ws" package/,
    );
  });
});

describe('End-to-end self-signed HTTPS and WSS CLI workflows', () => {
  let tmpDir;
  let certBundle;
  let wrongCertBundle;
  let mockServer;
  let httpsBaseUrl;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-tls-e2e-'));
    const certDir = path.join(tmpDir, 'cert');
    const wrongDir = path.join(tmpDir, 'wrong-cert');
    fs.mkdirSync(certDir);
    fs.mkdirSync(wrongDir);

    certBundle = generateSelfSignedCert(certDir, 'IP:127.0.0.1,DNS:localhost');
    wrongCertBundle = generateSelfSignedCert(wrongDir, 'DNS:other.local');

    mockServer = createMockHttpsAirBridgeServer(certBundle);
    await new Promise((resolve) => {
      mockServer.server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = mockServer.server.address();
    httpsBaseUrl = `https://127.0.0.1:${port}`;
  });

  after(async () => {
    if (mockServer) {
      await new Promise((resolve) => mockServer.wss.close(resolve));
      await new Promise((resolve) => mockServer.server.close(resolve));
    }
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('classifies self-signed HTTPS failure as tls_error with actionable flag guidance in probeAirBridge and airbridge status', async () => {
    const probe = await probeAirBridge(httpsBaseUrl, 1500);
    assert.equal(probe.status, 'tls_error');
    assert.equal(probe.code, 'DEPTH_ZERO_SELF_SIGNED_CERT');
    assert.match(probe.hint, /--ca-cert/);
    assert.match(probe.hint, /--fingerprint/);
    assert.match(probe.hint, /--insecure/);

    const ioText = createCaptureIo({ env: {} });
    const statusCode = await runCli(['status', '--url', httpsBaseUrl], ioText);
    assert.equal(statusCode, 0);
    assert.match(ioText.getOut(), /TLS verification failed/);
    assert.match(ioText.getOut(), /DEPTH_ZERO_SELF_SIGNED_CERT/);
    assert.match(ioText.getOut(), /--ca-cert/);
    assert.match(ioText.getOut(), /--fingerprint/);
    assert.match(ioText.getOut(), /--insecure/);
    assert.doesNotMatch(ioText.getOut(), /AirBridge server: unreachable/);

    const ioJson = createCaptureIo({ env: {} });
    const jsonCode = await runCli(
      ['status', '--url', httpsBaseUrl, '--json'],
      ioJson,
    );
    assert.equal(jsonCode, 0);
    const parsedJson = JSON.parse(ioJson.getOut());
    assert.equal(parsedJson.running, false);
    assert.equal(parsedJson.status, 'tls_error');
    assert.equal(parsedJson.errorCode, 'DEPTH_ZERO_SELF_SIGNED_CERT');
    assert.match(parsedJson.hint, /--ca-cert/);
  });

  it('succeeds across status, send, ls, get, peers, clipboard, and paste with --ca-cert matching GET /api/tls-cert', async () => {
    // Download PEM via /api/tls-cert using insecure client to mirror user scenario
    const downloader = createTlsClient({ insecure: true });
    const certRes = await downloader.fetchImpl(`${httpsBaseUrl}/api/tls-cert`);
    assert.equal(certRes.ok, true);
    assert.equal(
      certRes.headers.get('x-certificate-sha256'),
      certBundle.fingerprint256,
    );
    const downloadedPemPath = path.join(tmpDir, 'airbridge-local-cert.pem');
    fs.writeFileSync(downloadedPemPath, await certRes.text(), 'utf8');

    const sampleFile = path.join(tmpDir, 'report.txt');
    fs.writeFileSync(sampleFile, 'Confidential HTTPS payload\n', 'utf8');
    const outDir = path.join(tmpDir, 'out-ca');
    fs.mkdirSync(outDir);

    // status
    const statusIo = createCaptureIo({ env: {}, disableLocalStage: true });
    assert.equal(
      await runCli(
        ['status', '--url', httpsBaseUrl, '--ca-cert', downloadedPemPath],
        statusIo,
      ),
      0,
    );
    assert.match(statusIo.getOut(), /AirBridge server: running/);
    assert.equal(statusIo.getErr(), '');

    // send
    const sendIo = createCaptureIo({ env: {}, disableLocalStage: true });
    assert.equal(
      await runCli(
        [
          'send',
          sampleFile,
          '--url',
          httpsBaseUrl,
          '--ca-cert',
          downloadedPemPath,
          '--no-progress',
        ],
        sendIo,
      ),
      0,
    );
    assert.match(sendIo.getOut(), /Uploaded 1 file/);

    // ls (using AIRBRIDGE_CA_CERT env var)
    const lsIo = createCaptureIo({
      env: { AIRBRIDGE_CA_CERT: downloadedPemPath },
    });
    assert.equal(await runCli(['ls', '--url', httpsBaseUrl], lsIo), 0);
    assert.match(lsIo.getOut(), /report\.txt/);

    // get
    const getIo = createCaptureIo({ env: {} });
    assert.equal(
      await runCli(
        [
          'get',
          'report.txt',
          '--out',
          outDir,
          '--url',
          httpsBaseUrl,
          '--ca-cert',
          downloadedPemPath,
          '--no-progress',
        ],
        getIo,
      ),
      0,
    );
    assert.equal(
      fs.readFileSync(path.join(outDir, 'report.txt'), 'utf8'),
      'Confidential HTTPS payload\n',
    );

    // peers (over wss://)
    const peersIo = createCaptureIo({ env: {} });
    assert.equal(
      await runCli(
        ['peers', '--url', httpsBaseUrl, '--ca-cert', downloadedPemPath],
        peersIo,
      ),
      0,
    );
    assert.match(peersIo.getOut(), /peer_phone_1\tPixel 9\tAndroid/);

    // clipboard push + paste
    const clipPushIo = createCaptureIo({ env: {} });
    assert.equal(
      await runCli(
        [
          'clipboard',
          'hello-https-ca',
          '--url',
          httpsBaseUrl,
          '--ca-cert',
          downloadedPemPath,
        ],
        clipPushIo,
      ),
      0,
    );
    const pasteIo = createCaptureIo({ env: {} });
    assert.equal(
      await runCli(
        ['paste', '--url', httpsBaseUrl, '--ca-cert', downloadedPemPath],
        pasteIo,
      ),
      0,
    );
    assert.equal(pasteIo.getOut(), 'hello-https-ca');
  });

  it('succeeds with matching --fingerprint / AIRBRIDGE_TLS_FINGERPRINT and fails closed on mismatch', async () => {
    const fp = certBundle.fingerprint256;
    const wrongFp = wrongCertBundle.fingerprint256;
    const sampleFile = path.join(tmpDir, 'fp-file.txt');
    fs.writeFileSync(sampleFile, 'Pinned fingerprint data\n', 'utf8');
    const outDir = path.join(tmpDir, 'out-fp');
    fs.mkdirSync(outDir);

    // Matching --fingerprint across commands
    const statusIo = createCaptureIo({ env: {} });
    assert.equal(
      await runCli(
        ['status', '--url', httpsBaseUrl, '--fingerprint', fp],
        statusIo,
      ),
      0,
    );
    assert.match(statusIo.getOut(), /AirBridge server: running/);

    const sendIo = createCaptureIo({ env: {}, disableLocalStage: true });
    assert.equal(
      await runCli(
        [
          'send',
          sampleFile,
          '--url',
          httpsBaseUrl,
          '--fingerprint',
          fp,
          '--no-progress',
        ],
        sendIo,
      ),
      0,
      `send with --fingerprint failed: ${sendIo.getErr()}`,
    );
    assert.match(sendIo.getOut(), /Uploaded 1 file/);

    const lsIo = createCaptureIo({
      env: { AIRBRIDGE_TLS_FINGERPRINT: fp },
    });
    assert.equal(await runCli(['ls', '--url', httpsBaseUrl], lsIo), 0);
    assert.match(lsIo.getOut(), /fp-file\.txt/);

    const getIo = createCaptureIo({
      env: { AIRBRIDGE_TLS_FINGERPRINT: fp },
    });
    assert.equal(
      await runCli(
        [
          'get',
          'fp-file.txt',
          '--out',
          outDir,
          '--url',
          httpsBaseUrl,
          '--no-progress',
        ],
        getIo,
      ),
      0,
    );
    assert.equal(
      fs.readFileSync(path.join(outDir, 'fp-file.txt'), 'utf8'),
      'Pinned fingerprint data\n',
    );

    const peersIo = createCaptureIo({ env: {} });
    assert.equal(
      await runCli(
        ['peers', '--url', httpsBaseUrl, '--fingerprint', fp],
        peersIo,
      ),
      0,
    );
    assert.match(peersIo.getOut(), /peer_phone_1\tPixel 9/);

    const clipIo = createCaptureIo({ env: {} });
    assert.equal(
      await runCli(
        [
          'clipboard',
          'hello-https-fp',
          '--url',
          httpsBaseUrl,
          '--fingerprint',
          fp,
        ],
        clipIo,
      ),
      0,
    );
    const pasteIo = createCaptureIo({ env: { AIRBRIDGE_TLS_FINGERPRINT: fp } });
    assert.equal(await runCli(['paste', '--url', httpsBaseUrl], pasteIo), 0);
    assert.equal(pasteIo.getOut(), 'hello-https-fp');

    // Mismatched fingerprint MUST fail closed before sending HTTP payload
    mockServer.resetRequestCount();
    const mismatchIo = createCaptureIo({ env: {} });
    const mismatchCode = await runCli(
      [
        'clipboard',
        'secret-should-not-send',
        '--url',
        httpsBaseUrl,
        '--fingerprint',
        wrongFp,
      ],
      mismatchIo,
    );
    assert.equal(mismatchCode, 1);
    assert.match(mismatchIo.getErr(), /fingerprint mismatch/i);
    assert.equal(mockServer.getRequestCount(), 0);
  });

  it('warns on stderr with --insecure, works over HTTPS and WSS, and never mutates NODE_TLS_REJECT_UNAUTHORIZED', async () => {
    const prevEnvVal = process.env.NODE_TLS_REJECT_UNAUTHORIZED;

    const statusIo = createCaptureIo({ env: {} });
    assert.equal(
      await runCli(['status', '--url', httpsBaseUrl, '--insecure'], statusIo),
      0,
    );
    assert.match(statusIo.getOut(), /AirBridge server: running/);
    assert.match(
      statusIo.getErr(),
      /Warning: TLS certificate verification is disabled/,
    );

    const peersIo = createCaptureIo({ env: {} });
    assert.equal(
      await runCli(['peers', '--url', httpsBaseUrl, '--insecure'], peersIo),
      0,
    );
    assert.match(peersIo.getOut(), /peer_phone_1\tPixel 9/);
    assert.match(
      peersIo.getErr(),
      /Warning: TLS certificate verification is disabled/,
    );

    assert.equal(process.env.NODE_TLS_REJECT_UNAUTHORIZED, prevEnvVal);
  });

  it('configures AirBridgeTlsAgent with bounded keep-alive defaults, supports overrides, and enforces maxCachedSessions: 0 with fingerprint pinning', () => {
    const defaultAgent = new AirBridgeTlsAgent();
    try {
      assert.equal(defaultAgent.keepAlive, true);
      assert.equal(defaultAgent.keepAliveMsecs > 0, true);
      assert.equal(Number.isFinite(defaultAgent.maxSockets), true);
      assert.equal(defaultAgent.maxSockets > 0, true);
      assert.equal(Number.isFinite(defaultAgent.maxFreeSockets), true);
      assert.equal(defaultAgent.maxFreeSockets > 0, true);
      assert.equal(defaultAgent.options.timeout > 0, true);
      assert.equal(defaultAgent.options.timeout < 300000, true);
    } finally {
      defaultAgent.destroy();
    }

    const overriddenAgent = new AirBridgeTlsAgent({
      keepAlive: false,
      keepAliveMsecs: 2500,
      maxSockets: 4,
      maxFreeSockets: 2,
      timeout: 15000,
    });
    try {
      assert.equal(overriddenAgent.keepAlive, false);
      assert.equal(overriddenAgent.keepAliveMsecs, 2500);
      assert.equal(overriddenAgent.maxSockets, 4);
      assert.equal(overriddenAgent.maxFreeSockets, 2);
      assert.equal(overriddenAgent.options.timeout, 15000);
    } finally {
      overriddenAgent.destroy();
    }

    const pinnedAgent = new AirBridgeTlsAgent({
      expectedFingerprint: certBundle.fingerprint256,
      maxCachedSessions: 50,
    });
    try {
      assert.equal(pinnedAgent.keepAlive, true);
      assert.equal(pinnedAgent.maxCachedSessions, 0);
    } finally {
      pinnedAgent.destroy();
    }

    const noopClient = createTlsClient({});
    assert.equal(noopClient.hasCustomTls, false);
    assert.equal(typeof noopClient.destroy, 'function');
    assert.doesNotThrow(() => noopClient.destroy());
  });

  it('reuses keep-alive TLS sockets across concurrent HTTPS requests with fingerprint pinning and cleans up on destroy()', async () => {
    const client = createTlsClient({
      fingerprint: certBundle.fingerprint256,
    });
    try {
      mockServer.resetRequestCount();
      mockServer.resetSecureConnectionCount();

      const totalRequests = 20;
      const concurrency = 4;
      let nextIdx = 0;

      await Promise.all(
        Array.from({ length: concurrency }, async () => {
          while (nextIdx < totalRequests) {
            nextIdx += 1;
            const res = await client.fetchImpl(`${httpsBaseUrl}/api/info`);
            assert.equal(res.ok, true);
            const data = await res.json();
            assert.equal(data.hostname, 'tls-test-host');
          }
        }),
      );

      assert.equal(mockServer.getRequestCount(), totalRequests);
      assert.ok(
        mockServer.getSecureConnectionCount() >= 1 &&
          mockServer.getSecureConnectionCount() <= concurrency,
        `Expected at most ${concurrency} TLS handshakes for ${totalRequests} requests, got ${mockServer.getSecureConnectionCount()}`,
      );
      assert.ok(
        Object.keys(client.httpsAgent.freeSockets).length > 0,
        'Expected pooled keep-alive sockets to remain available before destroy()',
      );
    } finally {
      client.destroy();
    }

    const pendingClose = [];
    for (const sockets of Object.values(client.httpsAgent.freeSockets)) {
      for (const socket of sockets) {
        assert.equal(socket.destroyed, true);
        pendingClose.push(
          new Promise((resolve) => socket.once('close', resolve)),
        );
      }
    }
    await Promise.all(pendingClose);
    assert.equal(
      Object.keys(client.httpsAgent.freeSockets).length,
      0,
      'Expected destroy() to close all pooled keep-alive sockets',
    );
  });

  it('fails closed with ERR_TLS_FINGERPRINT_MISMATCH and sends no HTTP request when keep-alive is enabled', async () => {
    const client = createTlsClient({
      fingerprint: wrongCertBundle.fingerprint256,
    });
    try {
      assert.equal(client.httpsAgent.keepAlive, true);
      assert.equal(client.httpsAgent.maxCachedSessions, 0);
      mockServer.resetRequestCount();

      await assert.rejects(
        () =>
          client.fetchImpl(`${httpsBaseUrl}/api/clipboard`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: 'must-not-be-sent' }),
          }),
        (err) => err && err.code === 'ERR_TLS_FINGERPRINT_MISMATCH',
      );
      assert.equal(mockServer.getRequestCount(), 0);
      assert.equal(Object.keys(client.httpsAgent.freeSockets).length, 0);
    } finally {
      client.destroy();
    }
  });

  it('destroys the TLS agent in runCli finally block on both successful and failing commands', async () => {
    const origDestroy = AirBridgeTlsAgent.prototype.destroy;
    let destroyCalls = 0;
    const seenAgents = [];

    AirBridgeTlsAgent.prototype.destroy = function trackedDestroy(...args) {
      destroyCalls += 1;
      seenAgents.push(this);
      return origDestroy.apply(this, args);
    };

    try {
      // Successful command
      const okIo = createCaptureIo({ env: {} });
      const okCode = await runCli(
        [
          'status',
          '--url',
          httpsBaseUrl,
          '--fingerprint',
          certBundle.fingerprint256,
        ],
        okIo,
      );
      assert.equal(okCode, 0);
      assert.equal(destroyCalls, 1);

      // Failing command (404 / missing file)
      const failIo = createCaptureIo({ env: {} });
      const failCode = await runCli(
        [
          'get',
          'does-not-exist-file.txt',
          '--out',
          tmpDir,
          '--url',
          httpsBaseUrl,
          '--fingerprint',
          certBundle.fingerprint256,
          '--no-progress',
        ],
        failIo,
      );
      assert.equal(failCode, 1);
      assert.equal(destroyCalls, 2);

      // Failing command (fingerprint mismatch)
      const mismatchIo = createCaptureIo({ env: {} });
      const mismatchCode = await runCli(
        [
          'ls',
          '--url',
          httpsBaseUrl,
          '--fingerprint',
          wrongCertBundle.fingerprint256,
        ],
        mismatchIo,
      );
      assert.equal(mismatchCode, 1);
      assert.equal(destroyCalls, 3);

      const pendingClose = [];
      for (const agent of seenAgents) {
        for (const set of [agent.freeSockets, agent.sockets]) {
          for (const sockets of Object.values(set)) {
            for (const socket of sockets) {
              assert.equal(socket.destroyed, true);
              pendingClose.push(
                new Promise((resolve) => socket.once('close', resolve)),
              );
            }
          }
        }
      }
      await Promise.all(pendingClose);
      for (const agent of seenAgents) {
        assert.equal(Object.keys(agent.freeSockets).length, 0);
        assert.equal(Object.keys(agent.sockets).length, 0);
      }
    } finally {
      AirBridgeTlsAgent.prototype.destroy = origDestroy;
    }
  });
});

function parseMultipartWithBusboy(headers, rawBuffer) {
  return new Promise((resolve, reject) => {
    const fields = [];
    const files = [];
    const bb = busboy({ headers, defParamCharset: 'utf8' });
    bb.on('field', (name, val) => {
      fields.push({ name, value: val });
    });
    bb.on('file', (name, stream, info) => {
      const chunks = [];
      stream.on('data', (chunk) => chunks.push(chunk));
      stream.on('end', () => {
        files.push({
          name,
          filename: info.filename,
          mimeType: info.mimeType,
          content: Buffer.concat(chunks),
        });
      });
    });
    bb.on('error', reject);
    bb.on('close', () => resolve({ fields, files }));
    bb.end(rawBuffer);
  });
}

describe('Streaming FormData and Blob uploads with fixed Content-Length', () => {
  let tmpDir;
  let certBundle;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-tls-stream-'));
    certBundle = generateSelfSignedCert(tmpDir, 'IP:127.0.0.1,DNS:localhost');
  });

  after(() => {
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('serializes FormData with byte-accurate Content-Length, Unicode/quoted filenames, empty files, and without calling arrayBuffer()', async () => {
    let receivedHeaders = null;
    let receivedBody = null;

    const server = https.createServer(
      { key: certBundle.keyPem, cert: certBundle.certPem },
      (req, res) => {
        receivedHeaders = req.headers;
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          receivedBody = Buffer.concat(chunks);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, bytes: receivedBody.length }));
        });
      },
    );

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `https://127.0.0.1:${port}`;

    try {
      const filePayload = Buffer.from('Hello streaming TLS payload!\n', 'utf8');
      const samplePath = path.join(tmpDir, 'disk-sample.bin');
      fs.writeFileSync(samplePath, filePayload);
      const diskBlob = await fs.openAsBlob(samplePath, {
        type: 'application/octet-stream',
      });

      const originalBlobArrayBuffer = Blob.prototype.arrayBuffer;
      const originalResponseArrayBuffer = Response.prototype.arrayBuffer;
      let arrayBufferCalls = 0;
      Blob.prototype.arrayBuffer = async function patchedBlobArrayBuffer() {
        arrayBufferCalls += 1;
        return originalBlobArrayBuffer.call(this);
      };
      Response.prototype.arrayBuffer = async function patchedResArrayBuffer() {
        arrayBufferCalls += 1;
        return originalResponseArrayBuffer.call(this);
      };

      try {
        const form = new FormData();
        form.append('sender', 'CLI-Stream-Test');
        form.append('note"quote\r\nline', 'value-with-unicode-日本語');
        form.append('files', diskBlob, 'report "final" — 日本語.txt');
        form.append(
          'files',
          new Blob([], { type: 'text/plain' }),
          'empty-file.txt',
        );

        const tlsClient = createTlsClient({ caCert: certBundle.certPath });
        const res = await tlsClient.fetchImpl(`${baseUrl}/api/upload`, {
          method: 'POST',
          body: form,
        });
        assert.equal(res.status, 200);
        const json = await res.json();
        assert.equal(json.ok, true);
        assert.equal(
          arrayBufferCalls,
          0,
          'FormData streaming must not call arrayBuffer()',
        );
      } finally {
        Blob.prototype.arrayBuffer = originalBlobArrayBuffer;
        Response.prototype.arrayBuffer = originalResponseArrayBuffer;
      }

      assert.ok(
        receivedHeaders['content-length'],
        'Content-Length must be set',
      );
      assert.equal(
        Number(receivedHeaders['content-length']),
        receivedBody.length,
        'Content-Length must match exact transmitted wire bytes',
      );
      assert.equal(receivedHeaders['transfer-encoding'], undefined);
      assert.match(
        receivedHeaders['content-type'],
        /^multipart\/form-data; boundary=----AirBridgeFormBoundary[0-9a-f]{32}$/,
      );

      // Verify wire bytes include RFC 7578 escaping for quotes and CRLF
      const wireText = receivedBody.toString('utf8');
      assert.match(wireText, /name="note%22quote%0D%0Aline"/);
      assert.match(wireText, /filename="report %22final%22 — 日本語\.txt"/);

      // Verify busboy (AirBridge's server multipart parser) decodes every part cleanly
      const parsed = await parseMultipartWithBusboy(
        receivedHeaders,
        receivedBody,
      );
      assert.equal(parsed.fields.length, 2);
      assert.equal(parsed.fields[0].name, 'sender');
      assert.equal(parsed.fields[0].value, 'CLI-Stream-Test');
      assert.equal(parsed.fields[1].value, 'value-with-unicode-日本語');

      assert.equal(parsed.files.length, 2);
      assert.deepEqual(parsed.files[0].content, filePayload);
      assert.equal(parsed.files[0].mimeType, 'application/octet-stream');
      assert.equal(parsed.files[1].filename, 'empty-file.txt');
      assert.equal(parsed.files[1].mimeType, 'text/plain');
      assert.equal(parsed.files[1].content.length, 0);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('streams standalone Blob bodies with exact Content-Length and Content-Type without calling arrayBuffer()', async () => {
    let receivedHeaders = null;
    let receivedBody = null;

    const server = https.createServer(
      { key: certBundle.keyPem, cert: certBundle.certPem },
      (req, res) => {
        receivedHeaders = req.headers;
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          receivedBody = Buffer.concat(chunks);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        });
      },
    );

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `https://127.0.0.1:${port}`;

    try {
      const payload = crypto.randomBytes(256 * 1024);
      const blobPath = path.join(tmpDir, 'standalone.bin');
      fs.writeFileSync(blobPath, payload);
      const blob = await fs.openAsBlob(blobPath, {
        type: 'application/x-airbridge-blob',
      });

      const originalBlobArrayBuffer = Blob.prototype.arrayBuffer;
      let arrayBufferCalls = 0;
      Blob.prototype.arrayBuffer = async function patchedBlobArrayBuffer() {
        arrayBufferCalls += 1;
        return originalBlobArrayBuffer.call(this);
      };

      try {
        const tlsClient = createTlsClient({ caCert: certBundle.certPath });
        const res = await tlsClient.fetchImpl(`${baseUrl}/blob`, {
          method: 'POST',
          body: blob,
        });
        assert.equal(res.status, 200);
        assert.equal(arrayBufferCalls, 0);
      } finally {
        Blob.prototype.arrayBuffer = originalBlobArrayBuffer;
      }

      assert.equal(Number(receivedHeaders['content-length']), payload.length);
      assert.equal(
        receivedHeaders['content-type'],
        'application/x-airbridge-blob',
      );
      assert.equal(receivedHeaders['transfer-encoding'], undefined);
      assert.deepEqual(receivedBody, payload);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('detects Blob size mismatch (shrunk or grown) and aborts with ERR_CONTENT_LENGTH_MISMATCH instead of hanging', async () => {
    const server = https.createServer(
      { key: certBundle.keyPem, cert: certBundle.certPem },
      (req, res) => {
        req.on('error', () => {});
        req.resume();
        req.on('end', () => {
          res.writeHead(200);
          res.end('ok');
        });
      },
    );

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `https://127.0.0.1:${port}`;

    try {
      const tlsClient = createTlsClient({ caCert: certBundle.certPath });

      // Case 1: Real file truncated on disk after fs.openAsBlob (aborts without hanging)
      const shrunkPath = path.join(tmpDir, 'shrunk.bin');
      fs.writeFileSync(shrunkPath, Buffer.alloc(64 * 1024, 0x61));
      const shrunkBlob = await fs.openAsBlob(shrunkPath);
      fs.truncateSync(shrunkPath, 1024);

      const shrunkForm = new FormData();
      shrunkForm.append('files', shrunkBlob, 'shrunk.bin');
      await assert.rejects(
        () =>
          tlsClient.fetchImpl(`${baseUrl}/api/upload`, {
            method: 'POST',
            body: shrunkForm,
          }),
        (err) => {
          assert.ok(
            err.code === 'ERR_CONTENT_LENGTH_MISMATCH' ||
              err.name === 'NotReadableError',
            `Expected size mismatch or NotReadableError, got: ${err.name} (${err.code})`,
          );
          return true;
        },
      );

      // Case 2: Blob stream yields fewer bytes than declared blob.size
      class ShrinkingBlob extends Blob {
        get size() {
          return 64;
        }
        stream() {
          return new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(16).fill(0x41));
              controller.close();
            },
          });
        }
      }

      const shrunkMultipart = createMultipartFormDataStream({
        entries: () => [['files', new ShrinkingBlob([])]][Symbol.iterator](),
      });
      await assert.rejects(
        async () => {
          for await (const _chunk of shrunkMultipart.stream) {
            // drain
          }
        },
        (err) => {
          assert.equal(err.code, 'ERR_CONTENT_LENGTH_MISMATCH');
          assert.match(err.message, /expected 64 bytes, received 16 bytes/);
          return true;
        },
      );

      await assert.rejects(
        () =>
          tlsClient.fetchImpl(`${baseUrl}/blob-shrunk`, {
            method: 'POST',
            body: new ShrinkingBlob([]),
          }),
        (err) => {
          assert.equal(err.code, 'ERR_CONTENT_LENGTH_MISMATCH');
          assert.match(err.message, /expected 64 bytes, received 16 bytes/);
          return true;
        },
      );

      // Case 3: Blob stream yields more bytes than declared blob.size
      class GrowingBlob extends Blob {
        get size() {
          return 16;
        }
        stream() {
          return new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(32).fill(0x42));
              controller.close();
            },
          });
        }
      }

      const grownForm = new FormData();
      // Directly validate createMultipartFormDataStream + createBlobStream with growing source
      const grownMultipart = createMultipartFormDataStream({
        entries: () => [['files', new GrowingBlob([])]][Symbol.iterator](),
      });
      await assert.rejects(
        async () => {
          for await (const _chunk of grownMultipart.stream) {
            // drain
          }
        },
        (err) => {
          assert.equal(err.code, 'ERR_CONTENT_LENGTH_MISMATCH');
          assert.match(
            err.message,
            /multipart field "files": expected 16 bytes, received more than 16 bytes/,
          );
          return true;
        },
      );

      const grownBlob = new GrowingBlob([]);
      const blobResult = createBlobStream(grownBlob);
      await assert.rejects(async () => {
        for await (const _chunk of blobResult.stream) {
          // drain
        }
      }, /ERR_CONTENT_LENGTH_MISMATCH|Payload size mismatch/);

      await assert.rejects(
        () =>
          tlsClient.fetchImpl(`${baseUrl}/blob`, {
            method: 'POST',
            body: new GrowingBlob([]),
          }),
        (err) => {
          assert.equal(err.code, 'ERR_CONTENT_LENGTH_MISMATCH');
          assert.match(err.message, /received more than 16 bytes/);
          return true;
        },
      );

      // Ensure empty FormData also computes exact closing boundary length
      const emptyMp = createMultipartFormDataStream(grownForm);
      const emptyChunks = [];
      for await (const chunk of emptyMp.stream) {
        emptyChunks.push(chunk);
      }
      const emptyBuf = Buffer.concat(emptyChunks);
      assert.equal(emptyBuf.length, emptyMp.contentLength);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('streams concurrent uploadFileParallel chunks over custom TLS with exact Content-Length', async () => {
    const chunkSize = 64 * 1024;
    const totalSize = chunkSize * 6 + 12345;
    const originalData = crypto.randomBytes(totalSize);
    const filePath = path.join(tmpDir, 'parallel-test.bin');
    fs.writeFileSync(filePath, originalData);

    const receivedChunks = new Map();
    const contentLengthChecks = [];

    const server = https.createServer(
      { key: certBundle.keyPem, cert: certBundle.certPem },
      (req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', async () => {
          try {
            const raw = Buffer.concat(chunks);
            contentLengthChecks.push({
              header: Number(req.headers['content-length']),
              actual: raw.length,
              transferEncoding: req.headers['transfer-encoding'],
            });
            const parsed = await parseMultipartWithBusboy(req.headers, raw);
            const fieldMap = Object.fromEntries(
              parsed.fields.map((f) => [f.name, f.value]),
            );
            const chunkIndex = Number(fieldMap.chunkIndex);
            const totalChunks = Number(fieldMap.totalChunks);
            receivedChunks.set(chunkIndex, parsed.files[0].content);

            const completed = receivedChunks.size === totalChunks;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                ok: true,
                completed,
                file: completed
                  ? {
                      name: fieldMap.filename,
                      relativePath: fieldMap.relativePath,
                      size: totalSize,
                    }
                  : null,
              }),
            );
          } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
          }
        });
      },
    );

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `https://127.0.0.1:${port}`;

    try {
      const tlsClient = createTlsClient({ caCert: certBundle.certPath });
      const result = await uploadFileParallel({
        baseUrl,
        item: {
          fullPath: filePath,
          filename: 'parallel-test.bin',
          relativePath: 'parallel-test.bin',
          size: totalSize,
        },
        sender: 'TLS-Parallel-CLI',
        fetchImpl: tlsClient.fetchImpl,
        chunkSizeBytes: chunkSize,
        concurrency: 4,
      });

      assert.equal(result.name, 'parallel-test.bin');
      assert.equal(result.size, totalSize);
      assert.equal(contentLengthChecks.length, 7);
      for (const check of contentLengthChecks) {
        assert.equal(check.header, check.actual);
        assert.equal(check.transferEncoding, undefined);
      }

      const ordered = [];
      for (let i = 0; i < 7; i += 1) {
        ordered.push(receivedChunks.get(i));
      }
      assert.deepEqual(Buffer.concat(ordered), originalData);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('immediately destroys active entry stream and outer multipart Readable on AbortSignal cancellation and server disconnect', async () => {
    // 1. Unit-level verification of outer stream.destroy() cascading to active entry stream
    let entryCancelled = false;
    let resolvePullStarted;
    const pullStarted = new Promise((resolve) => {
      resolvePullStarted = resolve;
    });

    class SlowBlob extends Blob {
      get size() {
        return 1024 * 1024;
      }
      stream() {
        let pulled = 0;
        return new ReadableStream({
          pull(controller) {
            pulled += 1;
            if (pulled === 1) {
              controller.enqueue(new Uint8Array(1024).fill(0x55));
              resolvePullStarted();
              return;
            }
            // Stall indefinitely on second pull until cancelled
            return new Promise(() => {});
          },
          cancel() {
            entryCancelled = true;
          },
        });
      }
    }

    const fakeForm = {
      entries() {
        return [['files', new SlowBlob([])]][Symbol.iterator]();
      },
    };
    const multipart = createMultipartFormDataStream(fakeForm);
    multipart.stream.on('error', () => {});
    // Trigger initial reads until the entry stream is active
    multipart.stream.resume();
    await pullStarted;
    multipart.stream.destroy(new Error('manual-cancel'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(multipart.stream.destroyed, true);
    assert.equal(
      entryCancelled,
      true,
      'destroying outer multipart stream must immediately cancel active Blob entry stream',
    );

    // 2. End-to-end AbortSignal cancellation over HTTPS with standalone SlowBlob
    let abortBlobCancelled = false;
    let resolveServerGotFirstChunk;
    const serverGotFirstChunk = new Promise((resolve) => {
      resolveServerGotFirstChunk = resolve;
    });

    const server = https.createServer(
      { key: certBundle.keyPem, cert: certBundle.certPem },
      (req, _res) => {
        req.on('error', () => {});
        req.once('data', () => {
          resolveServerGotFirstChunk();
        });
      },
    );

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `https://127.0.0.1:${port}`;

    try {
      class AbortableBlob extends Blob {
        get size() {
          return 10 * 1024 * 1024;
        }
        stream() {
          let first = true;
          return new ReadableStream({
            pull(controller) {
              if (first) {
                first = false;
                controller.enqueue(new Uint8Array(16 * 1024).fill(0x77));
                return;
              }
              return new Promise(() => {});
            },
            cancel() {
              abortBlobCancelled = true;
            },
          });
        }
      }

      const tlsClient = createTlsClient({ caCert: certBundle.certPath });
      const ac = new AbortController();
      const reqPromise = tlsClient.fetchImpl(`${baseUrl}/abort-test`, {
        method: 'POST',
        body: new AbortableBlob([]),
        signal: ac.signal,
      });

      await serverGotFirstChunk;
      ac.abort();

      await assert.rejects(reqPromise, (err) => {
        assert.equal(err.name, 'AbortError');
        return true;
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(
        abortBlobCancelled,
        true,
        'AbortSignal must immediately cancel active Blob stream',
      );
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }

    // 3. Server disconnect mid-stream destroys active Blob stream
    let disconnectBlobCancelled = false;
    const disconnectServer = https.createServer(
      { key: certBundle.keyPem, cert: certBundle.certPem },
      (req, _res) => {
        req.on('error', () => {});
        req.once('data', () => {
          req.socket.destroy();
        });
      },
    );

    await new Promise((resolve) =>
      disconnectServer.listen(0, '127.0.0.1', resolve),
    );
    const disconnectPort = disconnectServer.address().port;

    try {
      class DisconnectBlob extends Blob {
        get size() {
          return 10 * 1024 * 1024;
        }
        stream() {
          let first = true;
          return new ReadableStream({
            pull(controller) {
              if (first) {
                first = false;
                controller.enqueue(new Uint8Array(16 * 1024).fill(0x88));
                return;
              }
              return new Promise(() => {});
            },
            cancel() {
              disconnectBlobCancelled = true;
            },
          });
        }
      }

      const tlsClient = createTlsClient({ caCert: certBundle.certPath });
      await assert.rejects(() =>
        tlsClient.fetchImpl(`https://127.0.0.1:${disconnectPort}/drop`, {
          method: 'POST',
          body: new DisconnectBlob([]),
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(
        disconnectBlobCancelled,
        true,
        'Server disconnect must immediately destroy active Blob stream',
      );
    } finally {
      disconnectServer.closeAllConnections?.();
      await new Promise((resolve) => disconnectServer.close(resolve));
    }
  });
});

describe('Saved host profile TLS persistence and automatic HTTPS/WSS verification', () => {
  const { loadHostProfiles } = require('../lib/hostProfiles');
  let tmpDir;
  let certBundle;
  let rotatedCertBundle;
  let mockServer;
  let httpsBaseUrl;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-tls-profiles-'));
    const certDir = path.join(tmpDir, 'cert');
    const rotatedDir = path.join(tmpDir, 'rotated-cert');
    fs.mkdirSync(certDir);
    fs.mkdirSync(rotatedDir);

    certBundle = generateSelfSignedCert(certDir, 'IP:127.0.0.1,DNS:localhost');
    rotatedCertBundle = generateSelfSignedCert(
      rotatedDir,
      'IP:127.0.0.1,DNS:localhost',
    );

    mockServer = createMockHttpsAirBridgeServer(certBundle);
    await new Promise((resolve) => {
      mockServer.server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = mockServer.server.address();
    httpsBaseUrl = `https://127.0.0.1:${port}`;
  });

  after(async () => {
    if (mockServer) {
      mockServer.server.closeAllConnections?.();
      await new Promise((resolve) => mockServer.wss.close(resolve));
      await new Promise((resolve) => mockServer.server.close(resolve));
    }
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('persists --fingerprint via hosts add and automatically verifies status, ls, send, get, and watch', async () => {
    const cfgPath = path.join(tmpDir, 'fp-hosts', 'hosts.json');
    const rawHexFp = certBundle.fingerprint256.replace(/:/g, '').toLowerCase();

    // 1. hosts add saves normalized fingerprint and prints confirmation
    const addIo = createCaptureIo({ hostsConfigPath: cfgPath, env: {} });
    assert.equal(
      await runCli(
        [
          'hosts',
          'add',
          'studio',
          '--url',
          httpsBaseUrl,
          '--fingerprint',
          rawHexFp,
          '--default',
        ],
        addIo,
      ),
      0,
      `hosts add failed: ${addIo.getErr()}`,
    );
    assert.match(addIo.getOut(), /Saved host profile "studio"/);
    assert.match(
      addIo.getOut(),
      new RegExp(`Fingerprint:\\s+${certBundle.fingerprint256}`),
    );
    assert.match(addIo.getOut(), /Status:\s+reachable/);

    const store = loadHostProfiles({ configPath: cfgPath });
    assert.equal(store.hosts.studio.fingerprint, certBundle.fingerprint256);

    // 2. status --host-alias studio connects without --fingerprint
    const statusIo = createCaptureIo({ hostsConfigPath: cfgPath, env: {} });
    assert.equal(
      await runCli(['status', '--host-alias', 'studio'], statusIo),
      0,
      `status failed: ${statusIo.getErr()}`,
    );
    assert.match(statusIo.getOut(), /AirBridge server: running/);

    // 3. send via default saved host without --fingerprint
    const sampleFile = path.join(tmpDir, 'saved-profile.txt');
    fs.writeFileSync(sampleFile, 'Hello saved pinned HTTPS host!\n', 'utf8');
    const sendIo = createCaptureIo({
      hostsConfigPath: cfgPath,
      env: {},
      disableLocalStage: true,
    });
    assert.equal(
      await runCli(['send', sampleFile, '--no-progress'], sendIo),
      0,
      `send failed: ${sendIo.getErr()}`,
    );
    assert.match(sendIo.getOut(), /Uploaded 1 file/);

    // 4. ls via --host-alias studio without --fingerprint
    const lsIo = createCaptureIo({ hostsConfigPath: cfgPath, env: {} });
    assert.equal(
      await runCli(['ls', '--host-alias', 'studio'], lsIo),
      0,
      `ls failed: ${lsIo.getErr()}`,
    );
    assert.match(lsIo.getOut(), /saved-profile\.txt/);

    // 5. get via --host-alias studio without --fingerprint
    const outDir = path.join(tmpDir, 'out-saved-fp');
    fs.mkdirSync(outDir, { recursive: true });
    const getIo = createCaptureIo({ hostsConfigPath: cfgPath, env: {} });
    assert.equal(
      await runCli(
        [
          'get',
          'saved-profile.txt',
          '--host-alias',
          'studio',
          '--out',
          outDir,
          '--no-progress',
        ],
        getIo,
      ),
      0,
      `get failed: ${getIo.getErr()}`,
    );
    assert.equal(
      fs.readFileSync(path.join(outDir, 'saved-profile.txt'), 'utf8'),
      'Hello saved pinned HTTPS host!\n',
    );

    // 6. watch via --host-alias studio without --fingerprint (WSS pinned verification)
    const watchOutDir = path.join(tmpDir, 'out-watch-fp');
    fs.mkdirSync(watchOutDir, { recursive: true });
    const watchAbort = new AbortController();
    let watchOut = '';
    let watchErr = '';
    const watchIo = {
      hostsConfigPath: cfgPath,
      env: {},
      signal: watchAbort.signal,
      stdin: { isTTY: true },
      stdout: {
        isTTY: false,
        write: (chunk) => {
          watchOut += String(chunk);
          if (watchOut.includes('"type":"connected"')) {
            watchAbort.abort();
          }
        },
      },
      stderr: {
        isTTY: false,
        write: (chunk) => {
          watchErr += String(chunk);
        },
      },
    };
    const watchExit = await runCli(
      ['watch', '--host-alias', 'studio', '--out', watchOutDir, '--json'],
      watchIo,
    );
    assert.equal(watchExit, 0, `watch failed: ${watchErr}`);
    assert.match(watchOut, /"type":"connected"/);
  });

  it('persists resolved --ca-cert via hosts add and --remember, and errors clearly if the saved CA file is deleted', async () => {
    const cfgPath = path.join(tmpDir, 'ca-hosts', 'hosts.json');
    const copyDir = path.join(tmpDir, 'ca-copy-dir');
    fs.mkdirSync(copyDir, { recursive: true });
    const tempCertPath = path.join(copyDir, 'temp-ca.pem');
    fs.copyFileSync(certBundle.certPath, tempCertPath);

    // 1. hosts add with relative --ca-cert resolves to absolute path and prints CA Cert
    const addIo = createCaptureIo({
      hostsConfigPath: cfgPath,
      cwd: copyDir,
      env: {},
    });
    assert.equal(
      await runCli(
        [
          'hosts',
          'add',
          'ca-studio',
          '--url',
          httpsBaseUrl,
          '--ca-cert',
          './temp-ca.pem',
        ],
        addIo,
      ),
      0,
      `hosts add --ca-cert failed: ${addIo.getErr()}`,
    );
    assert.match(addIo.getOut(), /CA Cert:\s+/);
    assert.ok(addIo.getOut().includes(tempCertPath));

    const store = loadHostProfiles({ configPath: cfgPath });
    assert.equal(store.hosts['ca-studio'].caCert, tempCertPath);

    // 2. Subsequent ls from a different cwd uses saved absolute caCert automatically
    const otherCwd = path.join(tmpDir, 'other-cwd');
    fs.mkdirSync(otherCwd, { recursive: true });
    const lsIo = createCaptureIo({
      hostsConfigPath: cfgPath,
      cwd: otherCwd,
      env: {},
    });
    assert.equal(
      await runCli(['ls', '--host-alias', 'ca-studio'], lsIo),
      0,
      `ls with saved caCert failed: ${lsIo.getErr()}`,
    );

    // 3. --remember saves fingerprint on successful HTTPS command
    const remIo = createCaptureIo({
      hostsConfigPath: cfgPath,
      cwd: otherCwd,
      env: {},
    });
    assert.equal(
      await runCli(
        [
          'ls',
          '--url',
          httpsBaseUrl,
          '--fingerprint',
          certBundle.fingerprint256,
          '--remember=rem-studio',
        ],
        remIo,
      ),
      0,
      `ls --remember failed: ${remIo.getErr()}`,
    );
    const storeAfterRem = loadHostProfiles({ configPath: cfgPath });
    assert.equal(
      storeAfterRem.hosts['rem-studio'].fingerprint,
      certBundle.fingerprint256,
    );

    const remReuseIo = createCaptureIo({ hostsConfigPath: cfgPath, env: {} });
    assert.equal(
      await runCli(['ls', '--host-alias', 'rem-studio'], remReuseIo),
      0,
      `ls --host-alias rem-studio failed: ${remReuseIo.getErr()}`,
    );

    // 4. Deleting the saved CA file causes loadCaCertPem to fail with a clear path error
    fs.unlinkSync(tempCertPath);
    const missingCaIo = createCaptureIo({
      hostsConfigPath: cfgPath,
      cwd: otherCwd,
      env: {},
    });
    assert.equal(
      await runCli(['ls', '--host-alias', 'ca-studio'], missingCaIo),
      1,
    );
    assert.match(missingCaIo.getErr(), /Cannot read --ca-cert file/);
    assert.ok(missingCaIo.getErr().includes(tempCertPath));
    assert.match(missingCaIo.getErr(), /file not found/);

    // 5. CLI --ca-cert flag overrides broken/deleted saved caCert
    const overrideCaIo = createCaptureIo({
      hostsConfigPath: cfgPath,
      cwd: otherCwd,
      env: {},
    });
    assert.equal(
      await runCli(
        ['ls', '--host-alias', 'ca-studio', '--ca-cert', certBundle.certPath],
        overrideCaIo,
      ),
      0,
      `CLI --ca-cert override failed: ${overrideCaIo.getErr()}`,
    );
  });

  it('fails closed on rotated certificate mismatch with re-pin guidance and allows --fingerprint CLI override', async () => {
    const cfgPath = path.join(tmpDir, 'rotated-hosts', 'hosts.json');

    // Save profile pinned to an older/rotated certificate fingerprint
    const addIo = createCaptureIo({ hostsConfigPath: cfgPath, env: {} });
    assert.equal(
      await runCli(
        [
          'hosts',
          'add',
          'rotated',
          '--url',
          httpsBaseUrl,
          '--fingerprint',
          rotatedCertBundle.fingerprint256,
        ],
        addIo,
      ),
      0,
    );
    assert.match(addIo.getOut(), /not reachable right now/);

    // 1. ls fails closed with ERR_TLS_FINGERPRINT_MISMATCH, expected/received fingerprints, and re-pin instructions
    mockServer.resetRequestCount();
    const lsFailIo = createCaptureIo({ hostsConfigPath: cfgPath, env: {} });
    assert.equal(await runCli(['ls', '--host-alias', 'rotated'], lsFailIo), 1);
    assert.equal(
      mockServer.getRequestCount(),
      0,
      'Must fail closed before sending any HTTP request on fingerprint mismatch',
    );
    assert.match(lsFailIo.getErr(), /fingerprint mismatch/i);
    assert.ok(lsFailIo.getErr().includes(rotatedCertBundle.fingerprint256));
    assert.ok(lsFailIo.getErr().includes(certBundle.fingerprint256));
    assert.match(
      lsFailIo.getErr(),
      /airbridge hosts add rotated --url .* --fingerprint <sha256>/,
    );
    assert.match(lsFailIo.getErr(), /--fingerprint <sha256>/);

    // 2. status reports ERR_TLS_FINGERPRINT_MISMATCH with expected/received fingerprints and re-pin instructions
    const statusFailIo = createCaptureIo({ hostsConfigPath: cfgPath, env: {} });
    assert.equal(
      await runCli(['status', '--host-alias', 'rotated'], statusFailIo),
      0,
    );
    assert.match(statusFailIo.getOut(), /ERR_TLS_FINGERPRINT_MISMATCH/);
    assert.ok(statusFailIo.getOut().includes(rotatedCertBundle.fingerprint256));
    assert.ok(statusFailIo.getOut().includes(certBundle.fingerprint256));
    assert.match(
      statusFailIo.getOut(),
      /airbridge hosts add rotated --url .* --fingerprint <sha256>/,
    );

    // 3. CLI --fingerprint overrides stored stale fingerprint
    const overrideIo = createCaptureIo({ hostsConfigPath: cfgPath, env: {} });
    assert.equal(
      await runCli(
        [
          'ls',
          '--host-alias',
          'rotated',
          '--fingerprint',
          certBundle.fingerprint256,
        ],
        overrideIo,
      ),
      0,
      `CLI --fingerprint override failed: ${overrideIo.getErr()}`,
    );
  });

  it('clears saved TLS settings via --clear-fingerprint/--clear-ca-cert or http:// switch and probes merged profile settings', async () => {
    const cfgPath = path.join(tmpDir, 'clear-tls-hosts', 'hosts.json');

    // 1. Save profile with a mismatched fingerprint
    const initIo = createCaptureIo({ hostsConfigPath: cfgPath, env: {} });
    assert.equal(
      await runCli(
        [
          'hosts',
          'add',
          'switchable',
          '--url',
          httpsBaseUrl,
          '--fingerprint',
          rotatedCertBundle.fingerprint256,
          '--json',
        ],
        initIo,
      ),
      0,
    );
    const initJson = JSON.parse(initIo.getOut());
    assert.equal(initJson.reachable, false);
    assert.equal(initJson.probeStatus, 'tls_error');
    assert.equal(initJson.tlsError.code, 'ERR_TLS_FINGERPRINT_MISMATCH');
    assert.match(initJson.tlsError.hint, /--fingerprint/);

    // 2. Switch to --ca-cert while passing --clear-fingerprint: removes fingerprint and probes with ONLY the CA cert
    const switchIo = createCaptureIo({ hostsConfigPath: cfgPath, env: {} });
    assert.equal(
      await runCli(
        [
          'hosts',
          'add',
          'switchable',
          '--url',
          httpsBaseUrl,
          '--ca-cert',
          certBundle.certPath,
          '--clear-fingerprint',
          '--json',
        ],
        switchIo,
      ),
      0,
      `switch to ca-cert failed: ${switchIo.getErr()}`,
    );
    const switchJson = JSON.parse(switchIo.getOut());
    assert.equal(switchJson.reachable, true);
    assert.equal(switchJson.probeStatus, 'ready');
    assert.equal(switchJson.tlsError, undefined);
    assert.equal(switchJson.host.fingerprint, null);
    assert.equal(switchJson.host.caCert, certBundle.certPath);

    const storeAfterSwitch = loadHostProfiles({ configPath: cfgPath });
    assert.equal(storeAfterSwitch.hosts.switchable.fingerprint, null);
    assert.equal(storeAfterSwitch.hosts.switchable.caCert, certBundle.certPath);

    // 3. Updating metadata without repeating --ca-cert probes using the existing saved CA cert (merged probe)
    const updateIo = createCaptureIo({ hostsConfigPath: cfgPath, env: {} });
    assert.equal(
      await runCli(
        [
          'hosts',
          'add',
          'switchable',
          '--url',
          httpsBaseUrl,
          '--hostname',
          'merged-probe.local',
          '--json',
        ],
        updateIo,
      ),
      0,
    );
    const updateJson = JSON.parse(updateIo.getOut());
    assert.equal(updateJson.reachable, true);
    assert.equal(updateJson.probeStatus, 'ready');
    assert.equal(updateJson.host.caCert, certBundle.certPath);

    // 4. Clearing --ca-cert probes without CA cert and surfaces DEPTH_ZERO_SELF_SIGNED_CERT in text & JSON
    const clearCaTextIo = createCaptureIo({
      hostsConfigPath: cfgPath,
      env: {},
    });
    assert.equal(
      await runCli(
        [
          'hosts',
          'add',
          'switchable',
          '--url',
          httpsBaseUrl,
          '--clear-ca-cert',
        ],
        clearCaTextIo,
      ),
      0,
    );
    assert.match(clearCaTextIo.getOut(), /DEPTH_ZERO_SELF_SIGNED_CERT/);
    assert.match(clearCaTextIo.getOut(), /Hint:\s+.*--ca-cert/);
    assert.equal(
      loadHostProfiles({ configPath: cfgPath }).hosts.switchable.caCert,
      null,
    );

    const selfSignedJsonIo = createCaptureIo({
      hostsConfigPath: cfgPath,
      env: {},
    });
    assert.equal(
      await runCli(
        ['hosts', 'add', 'untrusted', '--url', httpsBaseUrl, '--json'],
        selfSignedJsonIo,
      ),
      0,
    );
    const selfSignedJson = JSON.parse(selfSignedJsonIo.getOut());
    assert.equal(selfSignedJson.reachable, false);
    assert.equal(selfSignedJson.probeStatus, 'tls_error');
    assert.equal(selfSignedJson.tlsError.code, 'DEPTH_ZERO_SELF_SIGNED_CERT');
    assert.ok(selfSignedJson.tlsError.message);
    assert.match(selfSignedJson.tlsError.hint, /--ca-cert/);

    // 5. Updating a profile with saved fingerprint + caCert to http:// without explicit TLS flags clears both and prints notice
    const bothIo = createCaptureIo({ hostsConfigPath: cfgPath, env: {} });
    assert.equal(
      await runCli(
        [
          'hosts',
          'add',
          'downgrade',
          '--url',
          httpsBaseUrl,
          '--fingerprint',
          certBundle.fingerprint256,
          '--ca-cert',
          certBundle.certPath,
        ],
        bothIo,
      ),
      0,
    );
    const httpIo = createCaptureIo({
      hostsConfigPath: cfgPath,
      env: {},
      probeImpl: async () => ({ status: 'unreachable' }),
    });
    assert.equal(
      await runCli(
        ['hosts', 'add', 'downgrade', '--url', 'http://127.0.0.1:5050'],
        httpIo,
      ),
      0,
    );
    assert.match(httpIo.getOut(), /cleared saved TLS settings/i);
    const storeAfterHttp = loadHostProfiles({ configPath: cfgPath });
    assert.equal(storeAfterHttp.hosts.downgrade.fingerprint, null);
    assert.equal(storeAfterHttp.hosts.downgrade.caCert, null);
  });

  it('renders TLS mode column in hosts list for fingerprint, ca-cert, fingerprint+ca, and plain hosts', async () => {
    const cfgPath = path.join(tmpDir, 'list-tls-hosts', 'hosts.json');
    const { upsertHostProfile } = require('../lib/hostProfiles');

    upsertHostProfile(
      {
        alias: 'plain',
        baseUrl: 'http://192.168.1.10:5050',
        pin: '1234',
      },
      { configPath: cfgPath },
    );
    upsertHostProfile(
      {
        alias: 'fp-only',
        baseUrl: 'https://192.168.1.11:5443',
        fingerprint: certBundle.fingerprint256,
      },
      { configPath: cfgPath },
    );
    upsertHostProfile(
      {
        alias: 'ca-only',
        baseUrl: 'https://192.168.1.12:5443',
        caCert: certBundle.certPath,
      },
      { configPath: cfgPath },
    );
    upsertHostProfile(
      {
        alias: 'both-tls',
        baseUrl: 'https://192.168.1.13:5443',
        fingerprint: certBundle.fingerprint256,
        caCert: certBundle.certPath,
      },
      { configPath: cfgPath },
    );

    const listIo = createCaptureIo({ hostsConfigPath: cfgPath, env: {} });
    assert.equal(await runCli(['hosts', 'list'], listIo), 0);
    const output = listIo.getOut();
    assert.match(output, /DEFAULT\s+ALIAS\s+URL\s+HOSTNAME\s+PIN\s+TLS/);
    assert.match(
      output,
      /plain\s+http:\/\/192\.168\.1\.10:5050\s+-\s+\*\*\*\*\s+-/,
    );
    assert.match(
      output,
      /fp-only\s+https:\/\/192\.168\.1\.11:5443\s+-\s+-\s+fingerprint(?:\s|$)/,
    );
    assert.match(
      output,
      /ca-only\s+https:\/\/192\.168\.1\.12:5443\s+-\s+-\s+ca-cert(?:\s|$)/,
    );
    assert.match(
      output,
      /both-tls\s+https:\/\/192\.168\.1\.13:5443\s+-\s+-\s+fingerprint\+ca(?:\s|$)/,
    );
    assert.ok(!output.includes('1234'));
  });

  it('forwards saved profile httpsAgent during interactive mDNS recovery discovery and retry probes', async () => {
    const { PassThrough } = require('node:stream');
    const { upsertHostProfile } = require('../lib/hostProfiles');
    const cfgPath = path.join(tmpDir, 'mdns-tls-recover', 'hosts.json');

    upsertHostProfile(
      {
        alias: 'tls-studio',
        baseUrl: 'https://127.0.0.1:1',
        hostname: 'tls-test-host',
        fingerprint: certBundle.fingerprint256,
        setDefault: true,
      },
      { configPath: cfgPath },
    );

    let capturedDiscoverProbeOptions = null;
    const stdin = new PassThrough();
    stdin.isTTY = true;
    stdin.end('y\n');
    let out = '';
    let err = '';

    const io = {
      hostsConfigPath: cfgPath,
      env: {},
      stdin,
      stdout: {
        isTTY: false,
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
      recoveryTimeoutMs: 50,
      discoverHostsImpl: async (opts) => {
        capturedDiscoverProbeOptions = opts.probeOptions;
        const probeResult = await opts.probeImpl(
          httpsBaseUrl,
          1000,
          opts.probeOptions,
        );
        return {
          hosts: [
            {
              displayName: 'TLS Studio',
              hostname: 'tls-test-host',
              baseUrl: httpsBaseUrl,
              reachable: probeResult.status === 'ready',
            },
          ],
          timeoutMs: 50,
        };
      },
    };

    const code = await runCli(['ls'], io);
    assert.equal(code, 0, `mDNS TLS recovery failed: ${err}`);
    assert.ok(
      capturedDiscoverProbeOptions &&
        capturedDiscoverProbeOptions.agent instanceof AirBridgeTlsAgent,
      'Expected discoverHostsImpl to receive probeOptions.agent from saved HTTPS profile',
    );
    assert.match(err, /Updated host profile "tls-studio"/);
    const updatedStore = loadHostProfiles({ configPath: cfgPath });
    assert.equal(updatedStore.hosts['tls-studio'].baseUrl, httpsBaseUrl);
    assert.equal(
      updatedStore.hosts['tls-studio'].fingerprint,
      certBundle.fingerprint256,
    );
    assert.ok(out.length > 0);
  });
});
