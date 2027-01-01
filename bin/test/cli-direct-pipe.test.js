'use strict';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough, Writable } = require('node:stream');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-cli-direct-pipe-test-'),
);
const UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
const DATA_DIR = path.join(TEST_ROOT_DIR, 'data');
process.env.AIRBRIDGE_UPLOADS_DIR = UPLOADS_DIR;
process.env.AIRBRIDGE_DATA_DIR = DATA_DIR;
process.env.AIRBRIDGE_NO_AUTO_OPEN = '1';
process.env.AIRBRIDGE_DISABLE_CLIPBOARD_POLL = '1';
process.env.DISABLE_HTTPS = '1';

const { parseArgs, getHelpText } = require('../lib/args');
const { watchFiles } = require('../lib/watch');
const { runCli } = require('../airbridge');
const {
  WebSocket: WsPackageWebSocket,
} = require('../../server/node_modules/ws');
const { server, stateStore } = require('../../server/index');

let baseUrl = '';

function createCaptureStream() {
  const chunks = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.from(chunk));
      callback();
    },
  });
  stream.getText = () => Buffer.concat(chunks).toString('utf8');
  return stream;
}

function listFilesRecursive(dirPath) {
  if (!fs.existsSync(dirPath)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...listFilesRecursive(fullPath));
    } else if (entry.isFile()) {
      results.push(fullPath);
    }
  }
  return results;
}

function clearUploadsDir() {
  if (fs.existsSync(UPLOADS_DIR)) {
    for (const entry of fs.readdirSync(UPLOADS_DIR)) {
      fs.rmSync(path.join(UPLOADS_DIR, entry), {
        recursive: true,
        force: true,
      });
    }
  }
}

async function waitForCondition(predicate, timeoutMs = 5000, intervalMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
}

async function connectRawWsPeer(urlBase, { onMessage } = {}) {
  const wsUrl = urlBase.replace(/^http/, 'ws') + '/?name=TestPeer';
  const ws = new WsPackageWebSocket(wsUrl);
  let peerId = null;
  let resolveInit;
  const initPromise = new Promise((resolve) => {
    resolveInit = resolve;
  });

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (msg.type === 'init') {
      peerId = msg.clientId || (msg.deviceInfo && msg.deviceInfo.id) || null;
      resolveInit(peerId);
    }
    if (typeof onMessage === 'function') {
      onMessage(msg, ws);
    }
  });

  await initPromise;
  return {
    peerId,
    ws,
    close: () =>
      new Promise((resolve) => {
        if (ws.readyState === WsPackageWebSocket.CLOSED) {
          resolve();
          return;
        }
        ws.once('close', () => resolve());
        ws.close();
      }),
  };
}

before(async () => {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      const addr = server.address();
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

beforeEach(() => {
  clearUploadsDir();
});

after(async () => {
  try {
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
    await new Promise((resolve) => server.close(() => resolve()));
  } catch {}
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

describe('Direct Pipe CLI argument parsing and validation', () => {
  it('parses --vault, --direct-only, and --direct-timeout and documents them in help', () => {
    const vaultParsed = parseArgs(
      ['send', '--vault', '--to', 'peer-1', './a.txt'],
      {},
    );
    assert.equal(vaultParsed.command, 'send');
    assert.equal(vaultParsed.vault, true);
    assert.equal(vaultParsed.directOnly, false);
    assert.equal(vaultParsed.directTimeoutMs, null);

    const directParsed = parseArgs(
      [
        'send',
        '--direct-only',
        '--direct-timeout',
        '2500',
        '--to',
        'peer-1',
        './a.txt',
      ],
      {},
    );
    assert.equal(directParsed.directOnly, true);
    assert.equal(directParsed.directTimeoutMs, 2500);
    assert.deepEqual(directParsed.recipients, ['peer-1']);

    const eqParsed = parseArgs(
      ['send', '--direct-timeout=1500', '--to', 'peer-1', './a.txt'],
      {},
    );
    assert.equal(eqParsed.directTimeoutMs, 1500);

    const sendHelp = getHelpText('send');
    assert.match(sendHelp, /--vault/);
    assert.match(sendHelp, /--direct-only/);
    assert.match(sendHelp, /--direct-timeout/);
  });

  it('rejects invalid flag combinations with --vault, --direct-only, and --direct-timeout', () => {
    assert.throws(
      () =>
        parseArgs(
          ['send', '--vault', '--direct-only', '--to', 'peer-1', './a.txt'],
          {},
        ),
      /Cannot combine --vault with --direct-only/i,
    );

    assert.throws(
      () => parseArgs(['send', '--direct-only', './a.txt'], {}),
      /--direct-only requires a single --to/i,
    );

    assert.throws(
      () =>
        parseArgs(['send', '--direct-only', '--to', 'p1,p2', './a.txt'], {}),
      /Cannot combine --direct-only with multiple --to recipients/i,
    );

    assert.throws(
      () =>
        parseArgs(
          ['send', '--direct-only', '--to', 'p1', '--to', 'p2', './a.txt'],
          {},
        ),
      /Cannot combine --direct-only with multiple --to recipients/i,
    );

    assert.throws(
      () =>
        parseArgs(
          ['send', '--direct-only', '--qr', '--to', 'p1', './a.txt'],
          {},
        ),
      /Cannot combine --direct-only with --qr/i,
    );

    assert.throws(
      () =>
        parseArgs(
          ['send', '--direct-only', '--qr', '--wait', '--to', 'p1', './a.txt'],
          {},
        ),
      /Cannot combine --direct-only with --qr/i,
    );

    assert.throws(
      () =>
        parseArgs(
          [
            'send',
            '--direct-only',
            '--qr',
            '--ephemeral',
            '--to',
            'p1',
            './a.txt',
          ],
          {},
        ),
      /Cannot combine --direct-only with --qr/i,
    );

    assert.throws(
      () =>
        parseArgs(
          ['send', '--direct-only', '--resume', '--to', 'p1', './a.txt'],
          {},
        ),
      /Cannot combine --direct-only with --resume/i,
    );

    assert.throws(
      () =>
        parseArgs(
          ['send', '--direct-timeout', '10', '--to', 'p1', './a.txt'],
          {},
        ),
      /Invalid timeout for --direct-timeout/i,
    );

    assert.throws(
      () =>
        parseArgs(
          ['send', '--direct-timeout', '60000', '--to', 'p1', './a.txt'],
          {},
        ),
      /Invalid timeout for --direct-timeout/i,
    );
  });
});

describe('Direct Pipe end-to-end streaming and Vault fallback', () => {
  it('auto-negotiates Direct Pipe with active airbridge watch and writes zero files to Vault disk', async () => {
    const workDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'direct-ok-'));
    const outDir = path.join(workDir, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const srcFile = path.join(workDir, 'hello.txt');
    const content = 'Zero-disk direct pipe payload!\n'.repeat(128);
    fs.writeFileSync(srcFile, content, 'utf8');

    const watchAbort = new AbortController();
    let receiverPeerId = null;
    const receivedEvents = [];

    const watchPromise = watchFiles({
      baseUrl,
      outDir,
      WebSocketImpl: WsPackageWebSocket,
      signal: watchAbort.signal,
      onConnected: ({ clientId }) => {
        receiverPeerId = clientId;
      },
      onFileReceived: (evt) => {
        receivedEvents.push(evt);
      },
    });

    try {
      await waitForCondition(() => Boolean(receiverPeerId));

      const stdout = createCaptureStream();
      const stderr = createCaptureStream();
      const exitCode = await runCli(
        ['send', '--url', baseUrl, '--to', receiverPeerId, '--json', srcFile],
        {
          stdout,
          stderr,
          cwd: workDir,
          disableLocalStage: true,
        },
      );

      assert.equal(exitCode, 0, `stderr: ${stderr.getText()}`);
      const jsonOut = JSON.parse(stdout.getText());
      assert.equal(jsonOut.transport, 'direct');
      assert.equal(jsonOut.fallbackReason, undefined);
      assert.equal(jsonOut.files.length, 1);
      assert.equal(jsonOut.files[0].name, 'hello.txt');

      await waitForCondition(() => receivedEvents.length === 1);
      assert.equal(receivedEvents[0].transport, 'direct');
      assert.equal(receivedEvents[0].remotePath, 'hello.txt');
      assert.equal(
        fs.readFileSync(path.join(outDir, 'hello.txt'), 'utf8'),
        content,
      );

      // Zero files written to host Vault disk
      assert.deepEqual(listFilesRecursive(UPLOADS_DIR), []);

      // Also verify non-JSON output confirms direct transport
      fs.unlinkSync(path.join(outDir, 'hello.txt'));
      const stdoutText = createCaptureStream();
      const stderrText = createCaptureStream();
      const exitCode2 = await runCli(
        ['send', '--url', baseUrl, '--to', receiverPeerId, srcFile],
        {
          stdout: stdoutText,
          stderr: stderrText,
          cwd: workDir,
          disableLocalStage: true,
        },
      );
      assert.equal(exitCode2, 0, `stderr: ${stderrText.getText()}`);
      assert.match(stdoutText.getText(), /Streamed 1 file\(s\).*directly/i);
      assert.match(stderrText.getText(), /Transport: direct/i);
      assert.deepEqual(listFilesRecursive(UPLOADS_DIR), []);
    } finally {
      watchAbort.abort();
      await watchPromise;
    }
  });

  it('streams multi-file folders and E2EE encrypted files via Direct Pipe with --rename and --overwrite on watch', async () => {
    const workDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'direct-folder-'));
    const outDir = path.join(workDir, 'out');
    const folder = path.join(workDir, 'bundle');
    fs.mkdirSync(path.join(folder, 'sub'), { recursive: true });
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(folder, 'a.txt'), 'alpha content', 'utf8');
    fs.writeFileSync(path.join(folder, 'sub', 'b.txt'), 'beta content', 'utf8');

    // Pre-create a colliding file to test --rename on Direct Pipe watch
    fs.mkdirSync(path.join(outDir, 'bundle'), { recursive: true });
    fs.writeFileSync(path.join(outDir, 'bundle', 'a.txt'), 'existing', 'utf8');

    const watchAbort = new AbortController();
    let receiverPeerId = null;
    const receivedEvents = [];

    const watchPromise = watchFiles({
      baseUrl,
      outDir,
      rename: true,
      decrypt: true,
      passphrase: 'test-passphrase-123',
      WebSocketImpl: WsPackageWebSocket,
      signal: watchAbort.signal,
      onConnected: ({ clientId }) => {
        receiverPeerId = clientId;
      },
      onFileReceived: (evt) => {
        receivedEvents.push(evt);
      },
    });

    try {
      await waitForCondition(() => Boolean(receiverPeerId));

      const stdout = createCaptureStream();
      const stderr = createCaptureStream();
      const exitCode = await runCli(
        [
          'send',
          '--url',
          baseUrl,
          '--to',
          receiverPeerId,
          '--encrypt',
          '--passphrase',
          'test-passphrase-123',
          '--json',
          folder,
        ],
        {
          stdout,
          stderr,
          cwd: workDir,
          disableLocalStage: true,
        },
      );

      assert.equal(exitCode, 0, `stderr: ${stderr.getText()}`);
      const jsonOut = JSON.parse(stdout.getText());
      assert.equal(jsonOut.transport, 'direct');
      assert.equal(jsonOut.files.length, 2);

      await waitForCondition(() => receivedEvents.length === 2);
      // Original colliding file untouched; renamed decrypted copy created
      assert.equal(
        fs.readFileSync(path.join(outDir, 'bundle', 'a.txt'), 'utf8'),
        'existing',
      );
      assert.equal(
        fs.readFileSync(path.join(outDir, 'bundle', 'a (1).txt'), 'utf8'),
        'alpha content',
      );
      assert.equal(
        fs.readFileSync(path.join(outDir, 'bundle', 'sub', 'b.txt'), 'utf8'),
        'beta content',
      );
      assert.deepEqual(listFilesRecursive(UPLOADS_DIR), []);
    } finally {
      watchAbort.abort();
      await watchPromise;
    }
  });

  it('falls back to Vault with stderr notice and JSON fallbackReason when target peer is offline', async () => {
    const workDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'offline-fb-'));
    const srcFile = path.join(workDir, 'offline.txt');
    fs.writeFileSync(srcFile, 'offline delivery payload', 'utf8');

    const stdout = createCaptureStream();
    const stderr = createCaptureStream();
    const exitCode = await runCli(
      ['send', '--url', baseUrl, '--to', 'nonexistent-peer-xyz', srcFile],
      {
        stdout,
        stderr,
        cwd: workDir,
        disableLocalStage: true,
      },
    );

    assert.equal(exitCode, 0, `stderr: ${stderr.getText()}`);
    assert.match(
      stderr.getText(),
      /Direct pipe unavailable.*falling back to Vault/i,
    );
    assert.match(stdout.getText(), /Uploaded 1 file\(s\)/);
    assert.ok(listFilesRecursive(UPLOADS_DIR).length >= 1);

    clearUploadsDir();

    const stdoutJson = createCaptureStream();
    const stderrJson = createCaptureStream();
    const exitCodeJson = await runCli(
      [
        'send',
        '--url',
        baseUrl,
        '--to',
        'nonexistent-peer-xyz',
        '--json',
        srcFile,
      ],
      {
        stdout: stdoutJson,
        stderr: stderrJson,
        cwd: workDir,
        disableLocalStage: true,
      },
    );

    assert.equal(exitCodeJson, 0, `stderr: ${stderrJson.getText()}`);
    const parsed = JSON.parse(stdoutJson.getText());
    assert.equal(parsed.transport, 'vault');
    assert.equal(parsed.fallbackReason, 'offline');
    assert.ok(listFilesRecursive(UPLOADS_DIR).length >= 1);
  });

  it('falls back to Vault when connected peer ignores offer and --direct-timeout expires', async () => {
    const workDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'timeout-fb-'));
    const srcFile = path.join(workDir, 'timeout.txt');
    fs.writeFileSync(srcFile, 'timeout fallback payload', 'utf8');

    const silentPeer = await connectRawWsPeer(baseUrl);
    try {
      const stdout = createCaptureStream();
      const stderr = createCaptureStream();
      const exitCode = await runCli(
        [
          'send',
          '--url',
          baseUrl,
          '--to',
          silentPeer.peerId,
          '--direct-timeout',
          '200',
          '--json',
          srcFile,
        ],
        {
          stdout,
          stderr,
          cwd: workDir,
          disableLocalStage: true,
        },
      );

      assert.equal(exitCode, 0, `stderr: ${stderr.getText()}`);
      const parsed = JSON.parse(stdout.getText());
      assert.equal(parsed.transport, 'vault');
      assert.equal(parsed.fallbackReason, 'timeout');
      assert.ok(listFilesRecursive(UPLOADS_DIR).length >= 1);
    } finally {
      await silentPeer.close();
    }
  });

  it('falls back to Vault when connected peer declines the Direct Pipe offer', async () => {
    const workDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'decline-fb-'));
    const srcFile = path.join(workDir, 'declined.txt');
    fs.writeFileSync(srcFile, 'declined fallback payload', 'utf8');

    let peerCookie = '';
    const infoRes = await fetch(`${baseUrl}/api/info`);
    const setCookies =
      typeof infoRes.headers.getSetCookie === 'function'
        ? infoRes.headers.getSetCookie()
        : [];
    peerCookie = setCookies.map((c) => c.split(';')[0]).join('; ');
    const infoJson = await infoRes.json();

    const wsUrl = baseUrl.replace(/^http/, 'ws') + '/?name=DecliningPeer';
    const ws = new WsPackageWebSocket(wsUrl, {
      headers: {
        Cookie: peerCookie,
      },
    });
    let peerId = null;
    await new Promise((resolve) => {
      ws.on('message', (raw) => {
        const msg = JSON.parse(String(raw));
        if (msg.type === 'init') {
          peerId = msg.clientId || (msg.deviceInfo && msg.deviceInfo.id);
          resolve();
        } else if (msg.type === 'direct_pipe_offer' && msg.offer?.pipeId) {
          fetch(
            `${baseUrl}/api/direct-pipe/${encodeURIComponent(msg.offer.pipeId)}/decline`,
            {
              method: 'POST',
              headers: {
                Cookie: peerCookie,
                'X-AirBridge-Device-Token': infoJson.deviceToken,
              },
            },
          ).catch(() => {});
        }
      });
    });

    try {
      const stdout = createCaptureStream();
      const stderr = createCaptureStream();
      const exitCode = await runCli(
        [
          'send',
          '--url',
          baseUrl,
          '--to',
          peerId,
          '--direct-timeout',
          '3000',
          '--json',
          srcFile,
        ],
        {
          stdout,
          stderr,
          cwd: workDir,
          disableLocalStage: true,
        },
      );

      assert.equal(exitCode, 0, `stderr: ${stderr.getText()}`);
      const parsed = JSON.parse(stdout.getText());
      assert.equal(parsed.transport, 'vault');
      assert.equal(parsed.fallbackReason, 'declined');
      assert.ok(listFilesRecursive(UPLOADS_DIR).length >= 1);
    } finally {
      await new Promise((resolve) => {
        ws.once('close', resolve);
        ws.close();
      });
    }
  });

  it('exits non-zero without touching Vault when --direct-only peer is offline or times out', async () => {
    const workDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'direct-only-'));
    const srcFile = path.join(workDir, 'secret.txt');
    fs.writeFileSync(srcFile, 'strict zero-disk payload', 'utf8');

    // Offline peer
    const stdout1 = createCaptureStream();
    const stderr1 = createCaptureStream();
    const code1 = await runCli(
      [
        'send',
        '--url',
        baseUrl,
        '--to',
        'offline-peer-strict',
        '--direct-only',
        srcFile,
      ],
      {
        stdout: stdout1,
        stderr: stderr1,
        cwd: workDir,
        disableLocalStage: true,
      },
    );
    assert.notEqual(code1, 0);
    assert.deepEqual(listFilesRecursive(UPLOADS_DIR), []);

    // Timed-out peer
    const silentPeer = await connectRawWsPeer(baseUrl);
    try {
      const stdout2 = createCaptureStream();
      const stderr2 = createCaptureStream();
      const code2 = await runCli(
        [
          'send',
          '--url',
          baseUrl,
          '--to',
          silentPeer.peerId,
          '--direct-only',
          '--direct-timeout',
          '200',
          srcFile,
        ],
        {
          stdout: stdout2,
          stderr: stderr2,
          cwd: workDir,
          disableLocalStage: true,
        },
      );
      assert.notEqual(code2, 0);
      assert.match(stderr2.getText(), /did not accept/i);
      assert.deepEqual(listFilesRecursive(UPLOADS_DIR), []);
    } finally {
      await silentPeer.close();
    }
  });

  it('skips /api/direct-pipe/offer completely when --vault is specified', async () => {
    const workDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'vault-override-'));
    const srcFile = path.join(workDir, 'forced-vault.txt');
    fs.writeFileSync(srcFile, 'forced vault payload', 'utf8');

    const requestedUrls = [];
    const spyFetch = async (url, init) => {
      requestedUrls.push(String(url));
      return fetch(url, init);
    };

    const silentPeer = await connectRawWsPeer(baseUrl);
    try {
      const stdout = createCaptureStream();
      const stderr = createCaptureStream();
      const exitCode = await runCli(
        [
          'send',
          '--url',
          baseUrl,
          '--to',
          silentPeer.peerId,
          '--vault',
          '--json',
          srcFile,
        ],
        {
          stdout,
          stderr,
          cwd: workDir,
          disableLocalStage: true,
          fetchImpl: spyFetch,
        },
      );

      assert.equal(exitCode, 0, `stderr: ${stderr.getText()}`);
      assert.equal(
        requestedUrls.some((u) => u.includes('/api/direct-pipe/')),
        false,
        `Expected no direct-pipe calls, saw: ${requestedUrls.join(', ')}`,
      );
      const parsed = JSON.parse(stdout.getText());
      assert.equal(parsed.transport, 'vault');
      assert.equal(parsed.fallbackReason, undefined);
      assert.ok(listFilesRecursive(UPLOADS_DIR).length >= 1);
    } finally {
      await silentPeer.close();
    }
  });

  it('does NOT fall back to Vault after a mid-stream failure (HTTP 502)', async () => {
    const workDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'mid-stream-'));
    const srcFile = path.join(workDir, 'midstream.bin');
    fs.writeFileSync(srcFile, Buffer.alloc(1024, 0x42));

    const calledUrls = [];
    const mockFetch = async (url, init) => {
      const urlStr = String(url);
      calledUrls.push(urlStr);
      if (urlStr.endsWith('/api/info')) {
        return new Response(
          JSON.stringify({
            deviceId: 'dev_sender',
            deviceToken: 'tok_sender',
            directDropSupported: true,
          }),
          {
            status: 200,
            headers: {
              'content-type': 'application/json',
              'set-cookie': 'airbridge_device=tok_sender; HttpOnly',
            },
          },
        );
      }
      if (urlStr.endsWith('/api/direct-pipe/offer')) {
        return new Response(
          JSON.stringify({
            success: true,
            offer: { pipeId: 'dp_midfail_1', filename: 'midstream.bin' },
            downloadToken: 'dl_tok',
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }
      if (urlStr.includes('/api/direct-pipe/dp_midfail_1/upload')) {
        // Drain a bit of body to simulate active streaming, then return 502
        if (init && init.body && typeof init.body.getReader === 'function') {
          const reader = init.body.getReader();
          await reader.read();
          await reader.cancel();
        }
        return new Response(
          JSON.stringify({ error: 'Connection closed during transfer' }),
          { status: 502, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected fallback request: ${urlStr}`);
    };

    const stdout = createCaptureStream();
    const stderr = createCaptureStream();
    const exitCode = await runCli(
      ['send', '--url', baseUrl, '--to', 'peer-active', srcFile],
      {
        stdout,
        stderr,
        cwd: workDir,
        disableLocalStage: true,
        fetchImpl: mockFetch,
      },
    );

    assert.notEqual(exitCode, 0);
    assert.match(stderr.getText(), /Connection closed during transfer/i);
    assert.equal(
      calledUrls.some(
        (u) => u.includes('/api/upload') || u.includes('/api/host/stage'),
      ),
      false,
      `Must not fall back to Vault after mid-stream 502, saw: ${calledUrls.join(', ')}`,
    );
  });

  it('handles stdin preflight fallback cleanly and refuses fallback after stdin bytes are consumed', async () => {
    // 1. Preflight 404 (peer offline) -> falls back to uploadStdin without losing any bytes
    const stdin1 = new PassThrough();
    const payload1 = 'piped stdin payload preserved on preflight fallback\n';
    stdin1.end(payload1);

    const stdout1 = createCaptureStream();
    const stderr1 = createCaptureStream();
    const code1 = await runCli(
      [
        'send',
        '--url',
        baseUrl,
        '--to',
        'offline-stdin-peer',
        '--name',
        'pipe-note.txt',
        '--json',
        '-',
      ],
      {
        stdin: stdin1,
        stdout: stdout1,
        stderr: stderr1,
        disableLocalStage: true,
      },
    );

    assert.equal(code1, 0, `stderr: ${stderr1.getText()}`);
    const json1 = JSON.parse(stdout1.getText());
    assert.equal(json1.transport, 'vault');
    assert.equal(json1.fallbackReason, 'offline');
    const uploadedFiles = listFilesRecursive(UPLOADS_DIR);
    assert.equal(uploadedFiles.length, 1);
    assert.equal(fs.readFileSync(uploadedFiles[0], 'utf8'), payload1);

    // 2. Active watch peer -> stdin streams directly with zero Vault disk writes
    clearUploadsDir();
    const outDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'stdin-direct-'));
    const watchAbort = new AbortController();
    let receiverPeerId = null;
    const received = [];
    const watchPromise = watchFiles({
      baseUrl,
      outDir,
      WebSocketImpl: WsPackageWebSocket,
      signal: watchAbort.signal,
      onConnected: ({ clientId }) => {
        receiverPeerId = clientId;
      },
      onFileReceived: (evt) => received.push(evt),
    });

    try {
      await waitForCondition(() => Boolean(receiverPeerId));
      const stdin2 = new PassThrough();
      const payload2 = 'live stdin over direct pipe\n';
      stdin2.end(payload2);

      const stdout2 = createCaptureStream();
      const stderr2 = createCaptureStream();
      const code2 = await runCli(
        [
          'send',
          '--url',
          baseUrl,
          '--to',
          receiverPeerId,
          '--name',
          'live.txt',
          '--json',
          '-',
        ],
        {
          stdin: stdin2,
          stdout: stdout2,
          stderr: stderr2,
          disableLocalStage: true,
        },
      );

      assert.equal(code2, 0, `stderr: ${stderr2.getText()}`);
      const json2 = JSON.parse(stdout2.getText());
      assert.equal(json2.transport, 'direct');
      await waitForCondition(() => received.length === 1);
      assert.equal(
        fs.readFileSync(path.join(outDir, 'live.txt'), 'utf8'),
        payload2,
      );
      assert.deepEqual(listFilesRecursive(UPLOADS_DIR), []);
    } finally {
      watchAbort.abort();
      await watchPromise;
    }

    // 3. Stdin stream aborts after bytes were consumed -> fails clearly without Vault fallback
    const stdin3 = new PassThrough();
    stdin3.end('consumed stdin bytes that cannot be replayed');
    const calledUrls3 = [];
    const mockFetch3 = async (url, init) => {
      const urlStr = String(url);
      calledUrls3.push(urlStr);
      if (urlStr.endsWith('/api/info')) {
        return new Response(
          JSON.stringify({
            deviceId: 'dev_s',
            deviceToken: 'tok_s',
            directDropSupported: true,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (urlStr.endsWith('/api/direct-pipe/offer')) {
        return new Response(
          JSON.stringify({
            success: true,
            offer: { pipeId: 'dp_stdin_fail', filename: 'pipe.bin' },
            downloadToken: 'dl',
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }
      if (urlStr.includes('/api/direct-pipe/dp_stdin_fail/upload')) {
        if (init && init.body && typeof init.body.getReader === 'function') {
          const reader = init.body.getReader();
          await reader.read();
          await reader.cancel();
        }
        return new Response(
          JSON.stringify({ error: 'receiver declined direct transfer' }),
          { status: 410, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected fallback URL: ${urlStr}`);
    };

    const stdout3 = createCaptureStream();
    const stderr3 = createCaptureStream();
    const code3 = await runCli(
      ['send', '--url', baseUrl, '--to', 'peer-x', '--name', 'pipe.bin', '-'],
      {
        stdin: stdin3,
        stdout: stdout3,
        stderr: stderr3,
        disableLocalStage: true,
        fetchImpl: mockFetch3,
      },
    );

    assert.notEqual(code3, 0);
    assert.match(stderr3.getText(), /stdin bytes were consumed/i);
    assert.equal(
      calledUrls3.some((u) => u.includes('/api/upload')),
      false,
    );
  });
});
