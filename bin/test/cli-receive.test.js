'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { Writable } = require('node:stream');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-cli-receive-test-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { parseArgs, getHelpText } = require('../lib/args');
const { fetchClipboardHistory } = require('../lib/clipboard');
const {
  normalizeSafeRelativePath,
  resolveSafeOutputPath,
  encodeRemotePath,
  downloadTargets,
} = require('../lib/receive');
const {
  resolveWebSocketCtor,
  buildPeersWsUrl,
  fetchPeers,
} = require('../lib/wsPeers');
const { runCli } = require('../airbridge');
const {
  WebSocket: WsPackageWebSocket,
  WebSocketServer,
} = require('../../server/node_modules/ws');
const { server, stateStore } = require('../../server/index');

after(async () => {
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

function createCaptureStream() {
  const chunks = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.from(chunk));
      callback();
    },
  });
  stream.getBuffer = () => Buffer.concat(chunks);
  stream.getText = () => Buffer.concat(chunks).toString('utf8');
  return stream;
}

function createFakeResponse(status, body, headers = {}) {
  const normalizedHeaders = new Map(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]),
  );
  const buf = Buffer.isBuffer(body)
    ? body
    : Buffer.from(
        typeof body === 'string' ? body : JSON.stringify(body),
        'utf8',
      );

  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) {
        return normalizedHeaders.get(String(name).toLowerCase()) || null;
      },
    },
    body: {
      async *[Symbol.asyncIterator]() {
        yield buf;
      },
    },
    async json() {
      return JSON.parse(buf.toString('utf8'));
    },
    async text() {
      return buf.toString('utf8');
    },
    async arrayBuffer() {
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    },
  };
}

describe('CLI receive & peer discovery argument parsing', () => {
  it('parses ls, get/pull, peers/devices, and receive flags', () => {
    const ls = parseArgs(
      ['ls', '--url', 'http://192.168.1.50:5050', '--pin', '4242', '--json'],
      {},
    );
    assert.equal(ls.command, 'ls');
    assert.equal(ls.baseUrl, 'http://192.168.1.50:5050');
    assert.equal(ls.pin, '4242');
    assert.equal(ls.json, true);

    const getOut = parseArgs(
      ['get', 'report.csv', '-o', './downloads', '--overwrite'],
      {},
    );
    assert.equal(getOut.command, 'get');
    assert.deepEqual(getOut.paths, ['report.csv']);
    assert.equal(getOut.out, './downloads');
    assert.equal(getOut.stdout, false);
    assert.equal(getOut.overwrite, true);

    const pullStdout = parseArgs(['pull', 'report.csv', '--stdout'], {});
    assert.equal(pullStdout.command, 'get');
    assert.deepEqual(pullStdout.paths, ['report.csv']);
    assert.equal(pullStdout.stdout, true);

    const dashOut = parseArgs(['get', 'report.csv', '-o', '-'], {});
    assert.equal(dashOut.command, 'get');
    assert.equal(dashOut.stdout, true);
    assert.equal(dashOut.out, null);

    const eqDashOut = parseArgs(['get', 'report.csv', '--out=-'], {});
    assert.equal(eqDashOut.stdout, true);
    assert.equal(eqDashOut.out, null);

    const allZip = parseArgs(['get', '--all', '--zip', '--out=./bundle'], {});
    assert.equal(allZip.command, 'get');
    assert.equal(allZip.all, true);
    assert.equal(allZip.zip, true);
    assert.equal(allZip.out, './bundle');

    const peers = parseArgs(['peers', '--host', '10.0.0.5', '-p', '5055'], {});
    assert.equal(peers.command, 'peers');
    assert.equal(peers.baseUrl, 'http://10.0.0.5:5055');

    const devices = parseArgs(['devices', '--json'], {});
    assert.equal(devices.command, 'peers');
    assert.equal(devices.json, true);
  });

  it('parses clipboard read modes (clipboard --get, bare clipboard, paste) and rejects conflicts', () => {
    const withFlag = parseArgs(['clipboard', '--get'], {});
    assert.equal(withFlag.command, 'clipboard');
    assert.equal(withFlag.get, true);

    const bare = parseArgs(['clipboard'], {});
    assert.equal(bare.command, 'clipboard');
    assert.equal(bare.get, true);

    const paste = parseArgs(['paste', '--url', 'http://192.168.1.9:5050'], {});
    assert.equal(paste.command, 'clipboard');
    assert.equal(paste.get, true);
    assert.equal(paste.baseUrl, 'http://192.168.1.9:5050');

    const push = parseArgs(['clipboard', 'hello world'], {});
    assert.equal(push.command, 'clipboard');
    assert.equal(push.get, false);
    assert.equal(push.text, 'hello world');

    assert.throws(
      () => parseArgs(['clipboard', '--get', '-t', 'nope'], {}),
      /Cannot combine/,
    );
    assert.throws(
      () => parseArgs(['paste', '-t', 'nope'], {}),
      /Cannot combine/,
    );
    assert.throws(
      () => parseArgs(['get', 'a.txt', '--stdout', '--json'], {}),
      /Cannot combine --stdout with --json/,
    );
    assert.throws(
      () => parseArgs(['get', 'a.txt', '-o'], {}),
      /Missing value for -o/,
    );
  });

  it('documents ephemeral WebSocket peer query behavior in help text', () => {
    const help = getHelpText();
    assert.match(help, /airbridge ls/);
    assert.match(help, /airbridge get\|pull/);
    assert.match(help, /airbridge peers\|devices/);
    assert.match(help, /briefly appears as a room join/);
    assert.match(help, /Node\.js 22\+/);
  });
});

describe('Path traversal protection and HTTP receive helpers', () => {
  it('normalizes safe relative paths and rejects traversal, absolute, drive, and null-byte paths', () => {
    assert.equal(
      normalizeSafeRelativePath('project/sub/report.csv'),
      'project/sub/report.csv',
    );
    assert.equal(
      normalizeSafeRelativePath('project\\sub\\report.csv'),
      'project/sub/report.csv',
    );
    assert.equal(
      encodeRemotePath('folder name/my file.txt'),
      'folder%20name/my%20file.txt',
    );

    const unsafePaths = [
      '',
      '   ',
      '../secret.txt',
      'a/../../secret.txt',
      '/etc/passwd',
      '\\Windows\\System32',
      'C:\\evil.txt',
      'safe\0evil.txt',
      '.',
      './.',
    ];
    for (const bad of unsafePaths) {
      assert.throws(() => normalizeSafeRelativePath(bad), /Unsafe|Invalid/);
    }

    const outDir = path.join(TEST_ROOT_DIR, 'safe-out');
    const resolved = resolveSafeOutputPath(outDir, 'nested/file.txt');
    assert.equal(resolved.destPath, path.resolve(outDir, 'nested', 'file.txt'));
    assert.throws(
      () => resolveSafeOutputPath(outDir, '../escape.txt'),
      /Unsafe/,
    );
  });

  it('rejects malicious server folder manifest entries that attempt path traversal or cross-origin URLs', async () => {
    const outDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'manifest-sec-'));

    const traversalFetch = async (url) => {
      if (url.endsWith('/api/files')) {
        return createFakeResponse(
          200,
          {
            files: [{ name: 'evil', isDirectory: true, size: 10 }],
          },
          { 'content-type': 'application/json' },
        );
      }
      if (url.includes('/api/folder-manifest/evil')) {
        return createFakeResponse(
          200,
          {
            folderName: 'evil',
            totalBytes: 10,
            files: [
              {
                relativePath: '../../pwned.txt',
                size: 10,
                url: '/api/files/evil/pwned.txt',
              },
            ],
          },
          { 'content-type': 'application/json' },
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    await assert.rejects(
      () =>
        downloadTargets({
          baseUrl: 'http://127.0.0.1:5050',
          targets: ['evil'],
          outDir,
          fetchImpl: traversalFetch,
        }),
      /Unsafe path traversal/,
    );

    const crossOriginFetch = async (url) => {
      if (url.endsWith('/api/files')) {
        return createFakeResponse(
          200,
          {
            files: [{ name: 'evil', isDirectory: true, size: 10 }],
          },
          { 'content-type': 'application/json' },
        );
      }
      if (url.includes('/api/folder-manifest/evil')) {
        return createFakeResponse(
          200,
          {
            folderName: 'evil',
            totalBytes: 10,
            files: [
              {
                relativePath: 'ok.txt',
                size: 10,
                url: 'https://attacker.example/steal',
              },
            ],
          },
          { 'content-type': 'application/json' },
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    await assert.rejects(
      () =>
        downloadTargets({
          baseUrl: 'http://127.0.0.1:5050',
          targets: ['evil'],
          outDir,
          fetchImpl: crossOriginFetch,
        }),
      /Unsafe server download URL/,
    );
  });

  it('fetches clipboard history with PIN header and picks newest text item', async () => {
    let seenHeaders = null;
    const mockFetch = async (_url, init) => {
      seenHeaders = init.headers;
      return createFakeResponse(
        200,
        {
          items: [
            { id: 'img_1', kind: 'image', from: 'Phone', timestamp: 300 },
            {
              id: 'txt_2',
              kind: 'text',
              text: 'latest clip',
              from: 'Mac',
              timestamp: 200,
            },
            {
              id: 'txt_1',
              kind: 'text',
              text: 'older clip',
              from: 'Mac',
              timestamp: 100,
            },
          ],
        },
        { 'content-type': 'application/json' },
      );
    };

    const result = await fetchClipboardHistory({
      baseUrl: 'http://127.0.0.1:5050',
      pin: '9876',
      fetchImpl: mockFetch,
    });

    assert.equal(seenHeaders['X-AirBridge-Pin'], '9876');
    assert.equal(result.items.length, 3);
    assert.equal(result.latest.text, 'latest clip');
  });
});

describe('WebSocket peer discovery unit tests', () => {
  it('prefers global WebSocket, falls back to server/node_modules/ws, and errors cleanly when unavailable', () => {
    class FakeGlobalWs {}
    assert.equal(
      resolveWebSocketCtor({ globalWebSocket: FakeGlobalWs }),
      FakeGlobalWs,
    );

    class FakeFallbackWs {}
    const fromFallback = resolveWebSocketCtor({
      globalWebSocket: undefined,
      requireFn: () => ({ WebSocket: FakeFallbackWs }),
    });
    assert.equal(fromFallback, FakeFallbackWs);

    assert.throws(
      () =>
        resolveWebSocketCtor({
          globalWebSocket: undefined,
          requireFn: () => {
            throw new Error('Cannot find module ws');
          },
        }),
      /Node\.js 22\+/,
    );
  });

  it('builds ws/wss URLs with optional pin query param', () => {
    const httpUrl = buildPeersWsUrl('http://192.168.1.20:5050', {
      pin: '1234',
      name: 'CLI',
    });
    assert.equal(httpUrl, 'ws://192.168.1.20:5050/ws?name=CLI&pin=1234');

    const httpsUrl = buildPeersWsUrl('https://airbridge.local:8443', {
      name: 'CLI',
    });
    assert.equal(httpsUrl, 'wss://airbridge.local:8443/ws?name=CLI');
  });

  it('handles init self-exclusion, room_full, auth_required, and timeout cleanup without dangling sockets', async () => {
    class MockWs extends EventEmitter {
      constructor(url) {
        super();
        this.url = url;
        this.readyState = 1;
        this.closed = false;
        this.terminated = false;
        MockWs.lastInstance = this;
      }
      close() {
        this.closed = true;
        this.readyState = 3;
      }
      terminate() {
        this.terminated = true;
        this.readyState = 3;
      }
    }

    // 1. init strips self clientId and closes socket
    const initPromise = fetchPeers({
      baseUrl: 'http://127.0.0.1:5050',
      WebSocketImpl: MockWs,
      timeoutMs: 1000,
    });
    MockWs.lastInstance.emit(
      'message',
      JSON.stringify({
        type: 'init',
        clientId: 'cli_self',
        devices: [
          { id: 'cli_self', name: 'AirBridge CLI', os: 'Linux' },
          { id: 'peer_1', name: 'Pixel', os: 'Android', ip: '192.168.1.25' },
        ],
      }),
    );
    const initRes = await initPromise;
    assert.equal(initRes.clientId, 'cli_self');
    assert.equal(initRes.peers.length, 1);
    assert.equal(initRes.peers[0].id, 'peer_1');
    assert.equal(MockWs.lastInstance.closed, true);

    // 2. room_full closes socket and rejects with clear error
    const fullPromise = fetchPeers({
      baseUrl: 'http://127.0.0.1:5050',
      WebSocketImpl: MockWs,
      timeoutMs: 1000,
    });
    MockWs.lastInstance.emit(
      'message',
      JSON.stringify({
        type: 'room_full',
        currentCount: 2,
        maxParticipants: 2,
        message: 'Room is full (2/2 people joined)',
      }),
    );
    await assert.rejects(() => fullPromise, /Room is full/);
    assert.equal(MockWs.lastInstance.closed, true);

    // 3. auth_required closes socket and rejects with actionable error
    const authPromise = fetchPeers({
      baseUrl: 'http://127.0.0.1:5050',
      WebSocketImpl: MockWs,
      timeoutMs: 1000,
    });
    MockWs.lastInstance.emit(
      'message',
      JSON.stringify({
        type: 'auth_required',
        officeSecurity: true,
        requiresApproval: false,
      }),
    );
    await assert.rejects(() => authPromise, /--pin/);
    assert.equal(MockWs.lastInstance.closed, true);

    // 4. Stalled handshake times out and terminates socket cleanly
    const timeoutPromise = fetchPeers({
      baseUrl: 'http://127.0.0.1:5050',
      WebSocketImpl: MockWs,
      timeoutMs: 120,
    });
    await assert.rejects(() => timeoutPromise, /Timed out/);
    assert.equal(MockWs.lastInstance.terminated, true);
  });
});

describe('CLI receive, clipboard read, and peer discovery end-to-end against unmodified server', () => {
  it('supports ls, get (file, folder, zip, all, stdout, overwrite), clipboard --get/paste, and peers', async () => {
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });

    const port = server.address().port;
    const uploadsDir = process.env.AIRBRIDGE_UPLOADS_DIR;
    fs.mkdirSync(path.join(uploadsDir, 'docs', 'nested'), { recursive: true });
    fs.writeFileSync(
      path.join(uploadsDir, 'report.csv'),
      'id,value\n1,alpha\n2,beta\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(uploadsDir, 'docs', 'readme.txt'),
      'folder root doc',
      'utf8',
    );
    fs.writeFileSync(
      path.join(uploadsDir, 'docs', 'nested', 'spec.txt'),
      'nested spec doc',
      'utf8',
    );

    const outDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'downloads-'));
    const allOutDir = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'downloads-all-'),
    );
    const zipOutDir = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'downloads-zip-'),
    );

    let peerWs = null;
    let peerClientId = null;

    try {
      // Connect a simulated peer so `airbridge peers` has a peer to discover
      peerWs = new WsPackageWebSocket(
        `ws://127.0.0.1:${port}/ws?id=peer_android_1&name=Pixel%209&simulatePeer=1`,
      );
      peerClientId = await new Promise((resolve, reject) => {
        peerWs.once('message', (raw) => {
          const msg = JSON.parse(raw.toString('utf8'));
          resolve(msg.clientId);
        });
        peerWs.once('error', reject);
      });

      // 1. `airbridge ls --json`
      const lsOut = createCaptureStream();
      const lsErr = createCaptureStream();
      const lsCode = await runCli(
        ['ls', '--port', String(port), '--no-autostart', '--json'],
        { stdout: lsOut, stderr: lsErr },
      );
      assert.equal(lsCode, 0, lsErr.getText());
      const lsJson = JSON.parse(lsOut.getText());
      const names = lsJson.files.map((f) => f.name).sort();
      assert.deepEqual(names, ['docs', 'report.csv']);

      // 2. `airbridge get report.csv --out <outDir>`
      const getOut = createCaptureStream();
      const getErr = createCaptureStream();
      const getCode = await runCli(
        [
          'get',
          'report.csv',
          '--out',
          outDir,
          '--port',
          String(port),
          '--no-autostart',
        ],
        { stdout: getOut, stderr: getErr },
      );
      assert.equal(getCode, 0, getErr.getText());
      assert.equal(
        fs.readFileSync(path.join(outDir, 'report.csv'), 'utf8'),
        'id,value\n1,alpha\n2,beta\n',
      );

      // 2b. Re-downloading without --overwrite fails cleanly; with --overwrite succeeds
      const dupOut = createCaptureStream();
      const dupErr = createCaptureStream();
      const dupCode = await runCli(
        [
          'get',
          'report.csv',
          '--out',
          outDir,
          '--port',
          String(port),
          '--no-autostart',
        ],
        { stdout: dupOut, stderr: dupErr },
      );
      assert.equal(dupCode, 1);
      assert.match(dupErr.getText(), /--overwrite/);

      const owOut = createCaptureStream();
      const owErr = createCaptureStream();
      const owCode = await runCli(
        [
          'get',
          'report.csv',
          '--out',
          outDir,
          '--overwrite',
          '--port',
          String(port),
          '--no-autostart',
        ],
        { stdout: owOut, stderr: owErr },
      );
      assert.equal(owCode, 0, owErr.getText());

      // 3. `airbridge get report.csv --stdout` (and `-o -`) keeps stdout strictly raw bytes
      const rawOut = createCaptureStream();
      const rawErr = createCaptureStream();
      const rawCode = await runCli(
        [
          'get',
          'report.csv',
          '--stdout',
          '--port',
          String(port),
          '--no-autostart',
        ],
        { stdout: rawOut, stderr: rawErr },
      );
      assert.equal(rawCode, 0, rawErr.getText());
      assert.equal(rawOut.getText(), 'id,value\n1,alpha\n2,beta\n');
      assert.equal(rawErr.getText(), '');

      const dashOut = createCaptureStream();
      const dashErr = createCaptureStream();
      const dashCode = await runCli(
        [
          'pull',
          'report.csv',
          '-o',
          '-',
          '--port',
          String(port),
          '--no-autostart',
        ],
        { stdout: dashOut, stderr: dashErr },
      );
      assert.equal(dashCode, 0, dashErr.getText());
      assert.equal(dashOut.getText(), 'id,value\n1,alpha\n2,beta\n');

      // 4. `airbridge get docs --out <outDir>` downloads nested folder via folder-manifest
      const dirOut = createCaptureStream();
      const dirErr = createCaptureStream();
      const dirCode = await runCli(
        [
          'get',
          'docs',
          '--out',
          outDir,
          '--port',
          String(port),
          '--no-autostart',
        ],
        { stdout: dirOut, stderr: dirErr },
      );
      assert.equal(dirCode, 0, dirErr.getText());
      assert.equal(
        fs.readFileSync(path.join(outDir, 'docs', 'readme.txt'), 'utf8'),
        'folder root doc',
      );
      assert.equal(
        fs.readFileSync(
          path.join(outDir, 'docs', 'nested', 'spec.txt'),
          'utf8',
        ),
        'nested spec doc',
      );

      // 5. `airbridge get docs --zip --out <zipOutDir>` and `airbridge get --all --zip --out <zipOutDir>`
      const zipDirCode = await runCli(
        [
          'get',
          'docs',
          '--zip',
          '--out',
          zipOutDir,
          '--port',
          String(port),
          '--no-autostart',
        ],
        { stdout: createCaptureStream(), stderr: createCaptureStream() },
      );
      assert.equal(zipDirCode, 0);
      const docsZipBytes = fs.readFileSync(path.join(zipOutDir, 'docs.zip'));
      assert.equal(docsZipBytes[0], 0x50); // 'P'
      assert.equal(docsZipBytes[1], 0x4b); // 'K'

      const allZipCode = await runCli(
        [
          'get',
          '--all',
          '--zip',
          '--out',
          zipOutDir,
          '--port',
          String(port),
          '--no-autostart',
        ],
        { stdout: createCaptureStream(), stderr: createCaptureStream() },
      );
      assert.equal(allZipCode, 0);
      const allZipBytes = fs.readFileSync(
        path.join(zipOutDir, 'AirBridge_Files.zip'),
      );
      assert.equal(allZipBytes[0], 0x50);
      assert.equal(allZipBytes[1], 0x4b);

      // 6. `airbridge get --all --out <allOutDir>`
      const allCode = await runCli(
        [
          'get',
          '--all',
          '--out',
          allOutDir,
          '--port',
          String(port),
          '--no-autostart',
        ],
        { stdout: createCaptureStream(), stderr: createCaptureStream() },
      );
      assert.equal(allCode, 0);
      assert.equal(
        fs.readFileSync(path.join(allOutDir, 'report.csv'), 'utf8'),
        'id,value\n1,alpha\n2,beta\n',
      );
      assert.equal(
        fs.readFileSync(
          path.join(allOutDir, 'docs', 'nested', 'spec.txt'),
          'utf8',
        ),
        'nested spec doc',
      );

      // 7. Clipboard push + read via `clipboard --get`, bare `clipboard`, `paste`, and `--json`
      const pushCode = await runCli(
        [
          'clipboard',
          'secret-token-42',
          '--port',
          String(port),
          '--no-autostart',
        ],
        { stdout: createCaptureStream(), stderr: createCaptureStream() },
      );
      assert.equal(pushCode, 0);

      for (const args of [
        ['clipboard', '--get', '--port', String(port), '--no-autostart'],
        ['clipboard', '--port', String(port), '--no-autostart'],
        ['paste', '--port', String(port), '--no-autostart'],
      ]) {
        const cOut = createCaptureStream();
        const cErr = createCaptureStream();
        const cCode = await runCli(args, { stdout: cOut, stderr: cErr });
        assert.equal(cCode, 0, cErr.getText());
        assert.equal(cOut.getText(), 'secret-token-42');
        assert.equal(cErr.getText(), '');
      }

      const clipJsonOut = createCaptureStream();
      const clipJsonCode = await runCli(
        [
          'clipboard',
          '--get',
          '--json',
          '--port',
          String(port),
          '--no-autostart',
        ],
        { stdout: clipJsonOut, stderr: createCaptureStream() },
      );
      assert.equal(clipJsonCode, 0);
      const clipJson = JSON.parse(clipJsonOut.getText());
      assert.equal(clipJson.latest.text, 'secret-token-42');

      // 8. `airbridge peers --json` using Node's global WebSocket and excluding self clientId
      const peersOut = createCaptureStream();
      const peersErr = createCaptureStream();
      const peersCode = await runCli(
        ['peers', '--port', String(port), '--no-autostart', '--json'],
        { stdout: peersOut, stderr: peersErr },
      );
      assert.equal(peersCode, 0, peersErr.getText());
      const peersJson = JSON.parse(peersOut.getText());
      assert.ok(peersJson.clientId);
      assert.ok(
        peersJson.peers.some(
          (p) => p.id === peerClientId && p.name === 'Pixel 9',
        ),
      );
      assert.equal(
        peersJson.peers.some((p) => p.id === peersJson.clientId),
        false,
      );

      // 8b. Also verify fallback `ws` package constructor works against the live server
      const wsPkgResult = await fetchPeers({
        baseUrl: `http://127.0.0.1:${port}`,
        WebSocketImpl: WsPackageWebSocket,
      });
      assert.ok(wsPkgResult.peers.some((p) => p.id === peerClientId));
      assert.equal(
        wsPkgResult.peers.some((p) => p.id === wsPkgResult.clientId),
        false,
      );
    } finally {
      if (peerWs && peerWs.readyState === WsPackageWebSocket.OPEN) {
        peerWs.close();
      }
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('handles room_full, auth_required, and handshake timeout against a live WebSocket server', async () => {
    let mode = 'room_full';
    const httpSrv = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          hostname: 'mock-host',
          primaryIp: '127.0.0.1',
          allIps: ['127.0.0.1'],
          platform: process.platform,
          officeSecurity: { enabled: true },
          roomSettings: { roomName: 'Test Room' },
        }),
      );
    });
    const wss = new WebSocketServer({ server: httpSrv });
    wss.on('connection', (ws) => {
      if (mode === 'room_full') {
        ws.send(
          JSON.stringify({
            type: 'room_full',
            maxParticipants: 1,
            currentCount: 1,
            message: 'Room is full (1/1 people joined)',
          }),
        );
        ws.close(4003, 'Room is full');
      } else if (mode === 'auth_required') {
        ws.send(
          JSON.stringify({
            type: 'auth_required',
            officeSecurity: true,
            requiresApproval: false,
            clientId: 'tmp_1',
          }),
        );
      } else if (mode === 'stall') {
        // Intentionally send nothing to exercise timeout cleanup
      }
    });

    await new Promise((resolve) => httpSrv.listen(0, '127.0.0.1', resolve));
    const port = httpSrv.address().port;

    try {
      // room_full
      mode = 'room_full';
      const fullErr = createCaptureStream();
      const fullCode = await runCli(
        ['peers', '--port', String(port), '--no-autostart'],
        { stdout: createCaptureStream(), stderr: fullErr },
      );
      assert.equal(fullCode, 1);
      assert.match(fullErr.getText(), /Room is full/);

      // auth_required
      mode = 'auth_required';
      const authErr = createCaptureStream();
      const authCode = await runCli(
        ['peers', '--port', String(port), '--no-autostart'],
        { stdout: createCaptureStream(), stderr: authErr },
      );
      assert.equal(authCode, 1);
      assert.match(authErr.getText(), /--pin/);

      // timeout
      mode = 'stall';
      const stallErr = createCaptureStream();
      const stallCode = await runCli(
        ['peers', '--port', String(port), '--no-autostart'],
        { stdout: createCaptureStream(), stderr: stallErr, wsTimeoutMs: 150 },
      );
      assert.equal(stallCode, 1);
      assert.match(stallErr.getText(), /Timed out/);
    } finally {
      for (const client of wss.clients) {
        try {
          client.terminate();
        } catch {}
      }
      await new Promise((resolve) => wss.close(resolve));
      await new Promise((resolve) => httpSrv.close(resolve));
    }
  });
});
