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
