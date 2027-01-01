'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { Writable } = require('node:stream');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-cli-watch-rename-test-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { parseArgs, getHelpText } = require('../lib/args');
const {
  normalizeSafeRelativePath,
  resolveSafeOutputPath,
  downloadUrlToFile,
} = require('../lib/receive');
const {
  buildRenamedCandidatePath,
  openOutputFileStream,
  closeOutputFileStream,
  extractZipStream,
} = require('../lib/zipExtract');
const {
  computeReconnectDelayMs,
  extractUploadedFilePaths,
  watchFiles,
} = require('../lib/watch');
const { runCli } = require('../airbridge');
const { ZipArchive } = require('../../server/node_modules/archiver');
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

function buildZipBuffer(entries) {
  return new Promise((resolve, reject) => {
    const archive = new ZipArchive({ zlib: { level: 0 } });
    const chunks = [];
    archive.on('data', (chunk) => chunks.push(chunk));
    archive.on('error', reject);
    archive.on('end', () => resolve(Buffer.concat(chunks)));
    for (const entry of entries) {
      archive.append(Buffer.from(entry.content), { name: entry.name });
    }
    archive.finalize();
  });
}

async function waitForCondition(predicate, timeoutMs = 4000, intervalMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
}

describe('CLI --rename and watch/receive argument parsing', () => {
  it('parses --rename, watch, and receive alias and documents them in help text', () => {
    const getRename = parseArgs(['get', '--rename', 'notes.txt'], {});
    assert.equal(getRename.command, 'get');
    assert.equal(getRename.rename, true);
    assert.equal(getRename.overwrite, false);
    assert.equal(getRename.resume, false);
    assert.deepEqual(getRename.paths, ['notes.txt']);

    const watchCmd = parseArgs(
      [
        'watch',
        '--rename',
        '--out',
        './incoming',
        '--concurrency',
        '3',
        '--pin',
        '1234',
        '--json',
      ],
      {},
    );
    assert.equal(watchCmd.command, 'watch');
    assert.equal(watchCmd.rename, true);
    assert.equal(watchCmd.out, './incoming');
    assert.equal(watchCmd.concurrency, 3);
    assert.equal(watchCmd.pin, '1234');
    assert.equal(watchCmd.json, true);

    const receiveAlias = parseArgs(
      ['receive', '--overwrite', '-o', './in'],
      {},
    );
    assert.equal(receiveAlias.command, 'watch');
    assert.equal(receiveAlias.overwrite, true);
    assert.equal(receiveAlias.out, './in');

    const help = getHelpText();
    assert.match(help, /airbridge watch\|receive/);
    assert.match(help, /--rename/);
  });

  it('rejects --rename combined with --overwrite or --resume and exits with status 1', async () => {
    assert.throws(
      () => parseArgs(['get', '--rename', '--overwrite', 'a.txt'], {}),
      /Cannot combine --rename with --overwrite/,
    );
    assert.throws(
      () => parseArgs(['get', '--rename', '--resume', 'a.txt'], {}),
      /Cannot combine --rename with --resume/,
    );
    assert.throws(
      () => parseArgs(['watch', '--stdout'], {}),
      /Cannot use --stdout with "watch"/,
    );
    assert.throws(
      () => parseArgs(['watch', 'extra.txt'], {}),
      /Unexpected positional argument/,
    );

    const stderr1 = createCaptureStream();
    const code1 = await runCli(['get', '--rename', '--overwrite', 'a.txt'], {
      stdout: createCaptureStream(),
      stderr: stderr1,
    });
    assert.equal(code1, 1);
    assert.match(stderr1.getText(), /Cannot combine --rename with --overwrite/);

    const stderr2 = createCaptureStream();
    const code2 = await runCli(['get', '--rename', '--resume', 'a.txt'], {
      stdout: createCaptureStream(),
      stderr: stderr2,
    });
    assert.equal(code2, 1);
    assert.match(stderr2.getText(), /Cannot combine --rename with --resume/);
  });

  it('rejects --throttle with watch/receive and clarifies help text', async () => {
    const rejectedCases = [
      {
        args: ['watch', '--throttle', '500k'],
        pattern: /Cannot use --throttle with "watch".*airbridge get/s,
      },
      {
        args: ['watch', '--throttle=0'],
        pattern: /Cannot use --throttle with "watch".*airbridge get/s,
      },
      {
        args: ['receive', '--throttle', '1m'],
        pattern: /Cannot use --throttle with "watch".*airbridge get/s,
      },
      {
        args: ['watch', '--encrypt'],
        pattern: /--encrypt is only supported with "send"/,
      },
    ];

    for (const { args, pattern } of rejectedCases) {
      assert.throws(() => parseArgs(args, {}), pattern);
    }

    for (const { args, pattern } of [
      {
        args: ['watch', '--throttle', '500k'],
        pattern: /Cannot use --throttle with "watch".*airbridge get/s,
      },
      {
        args: ['watch', '--encrypt'],
        pattern: /--encrypt is only supported with "send"/,
      },
    ]) {
      const stderr = createCaptureStream();
      const code = await runCli(args, {
        stdout: createCaptureStream(),
        stderr,
      });
      assert.equal(code, 1);
      assert.match(stderr.getText(), pattern);
    }

    // Watch supports E2EE decryption flags
    const watchDecryptParsed = parseArgs(
      ['watch', '--decrypt', '--passphrase-env', 'AIRBRIDGE_PASS'],
      {},
    );
    assert.equal(watchDecryptParsed.command, 'watch');
    assert.equal(watchDecryptParsed.decrypt, true);
    assert.equal(watchDecryptParsed.passphraseEnv, 'AIRBRIDGE_PASS');

    const watchKeepParsed = parseArgs(['watch', '--keep-encrypted'], {});
    assert.equal(watchKeepParsed.command, 'watch');
    assert.equal(watchKeepParsed.keepEncrypted, true);

    const help = getHelpText();
    assert.match(help, /--throttle <rate>\s+.*for "send"\/"get"/);
    assert.match(help, /--encrypt\s+.*ABENC2/);
    assert.match(help, /--decrypt\s+.*ABENC1\/ABENC2/);
    assert.match(help, /--keep-encrypted\s+.*for "get"\/"watch"/);
    assert.match(help, /--passphrase <passphrase>\s+.*encrypting\/decrypting/);
    assert.match(help, /--passphrase-env <var>\s+.*encryption\/decryption/);
    assert.match(help, /--passphrase-file <path>\s+.*encryption\/decryption/);
  });
});

describe('Atomic --rename collision handling for files and ZIP streams', () => {
  it('generates suffixed candidate paths, handles sequential collisions, enforces retry cap, and preserves EEXIST message', async () => {
    const dir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'rename-seq-'));
    const notesPath = path.join(dir, 'notes.txt');
    const readmePath = path.join(dir, 'README');
    const envPath = path.join(dir, '.env');

    assert.equal(
      buildRenamedCandidatePath(notesPath, 1),
      path.join(dir, 'notes (1).txt'),
    );
    assert.equal(
      buildRenamedCandidatePath(readmePath, 2),
      path.join(dir, 'README (2)'),
    );
    assert.equal(
      buildRenamedCandidatePath(envPath, 1),
      path.join(dir, '.env (1)'),
    );

    fs.writeFileSync(notesPath, 'original');

    // Without rename or overwrite, EEXIST mentions both --overwrite and --rename
    await assert.rejects(
      () => openOutputFileStream(notesPath, false),
      (err) =>
        err &&
        err.code === 'EEXIST' &&
        /--overwrite/.test(err.message) &&
        /--rename/.test(err.message),
    );

    // With rename: true, creates notes (1).txt and notes (2).txt while keeping notes.txt untouched
    const first = await openOutputFileStream(notesPath, false, {
      rename: true,
    });
    assert.equal(first.localPath, path.join(dir, 'notes (1).txt'));
    first.fileStream.write('copy-1');
    await closeOutputFileStream(first.fileStream);

    const second = await openOutputFileStream(notesPath, false, {
      rename: true,
    });
    assert.equal(second.localPath, path.join(dir, 'notes (2).txt'));
    second.fileStream.write('copy-2');
    await closeOutputFileStream(second.fileStream);

    assert.equal(fs.readFileSync(notesPath, 'utf8'), 'original');
    assert.equal(
      fs.readFileSync(path.join(dir, 'notes (1).txt'), 'utf8'),
      'copy-1',
    );
    assert.equal(
      fs.readFileSync(path.join(dir, 'notes (2).txt'), 'utf8'),
      'copy-2',
    );

    // Exhausting maxRenameAttempts throws EEXIST
    await assert.rejects(
      () =>
        openOutputFileStream(notesPath, false, {
          rename: true,
          maxRenameAttempts: 2,
        }),
      (err) =>
        err && err.code === 'EEXIST' && /2 rename attempts/.test(err.message),
    );
  });

  it('assigns unique atomic wx filenames under concurrent downloads colliding on the same path', async () => {
    const dir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'rename-concurrent-'));
    const destPath = path.join(dir, 'photo.jpg');
    fs.writeFileSync(destPath, 'pre-existing');

    const count = 8;
    const downloads = Array.from({ length: count }, (_, idx) =>
      downloadUrlToFile({
        url: `http://127.0.0.1:5050/api/files/photo.jpg?n=${idx}`,
        destPath,
        rename: true,
        fetchImpl: async () => createFakeResponse(200, `payload-${idx}`),
      }),
    );

    const results = await Promise.all(downloads);
    const localPaths = results.map((r) => r.path);
    const uniquePaths = new Set(localPaths);
    assert.equal(uniquePaths.size, count);
    assert.equal(fs.readFileSync(destPath, 'utf8'), 'pre-existing');

    for (let i = 1; i <= count; i += 1) {
      assert.ok(uniquePaths.has(path.join(dir, `photo (${i}).jpg`)));
    }

    const payloads = results.map((r) => fs.readFileSync(r.path, 'utf8')).sort();
    assert.deepEqual(
      payloads,
      Array.from({ length: count }, (_, idx) => `payload-${idx}`).sort(),
    );
  });

  it('cleans up only the renamed file on mid-stream error, leaving original file untouched', async () => {
    const dir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'rename-cleanup-'));
    const destPath = path.join(dir, 'doc.txt');
    fs.writeFileSync(destPath, 'keep-me');

    await assert.rejects(
      () =>
        downloadUrlToFile({
          url: 'http://127.0.0.1:5050/api/files/doc.txt',
          destPath,
          rename: true,
          fetchImpl: async () => ({
            ok: true,
            status: 200,
            headers: { get: () => null },
            body: {
              async *[Symbol.asyncIterator]() {
                yield Buffer.from('partial');
                throw new Error('simulated network drop');
              },
            },
          }),
        }),
      /simulated network drop/,
    );

    assert.equal(fs.readFileSync(destPath, 'utf8'), 'keep-me');
    assert.equal(fs.existsSync(path.join(dir, 'doc (1).txt')), false);
  });

  it('renames colliding entries during streaming ZIP extraction and reports actual localPath', async () => {
    const dir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'rename-zip-'));
    fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'hello.txt'), 'old-root');
    fs.writeFileSync(path.join(dir, 'sub', 'nested.txt'), 'old-nested');

    const zipBuf = await buildZipBuffer([
      { name: 'hello.txt', content: 'new-root' },
      { name: 'sub/nested.txt', content: 'new-nested' },
      { name: 'fresh.txt', content: 'fresh-content' },
    ]);

    const extracted = await extractZipStream({
      stream: (async function* () {
        yield zipBuf.subarray(0, 32);
        yield zipBuf.subarray(32);
      })(),
      outDir: dir,
      overwrite: false,
      rename: true,
      ensureDir: (d) => fs.promises.mkdir(d, { recursive: true }),
      normalizeSafeRelativePath,
      resolveSafeOutputPath,
    });

    assert.equal(extracted.length, 3);
    assert.equal(extracted[0].localPath, path.join(dir, 'hello (1).txt'));
    assert.equal(
      extracted[1].localPath,
      path.join(dir, 'sub', 'nested (1).txt'),
    );
    assert.equal(extracted[2].localPath, path.join(dir, 'fresh.txt'));

    assert.equal(
      fs.readFileSync(path.join(dir, 'hello.txt'), 'utf8'),
      'old-root',
    );
    assert.equal(
      fs.readFileSync(path.join(dir, 'hello (1).txt'), 'utf8'),
      'new-root',
    );
    assert.equal(
      fs.readFileSync(path.join(dir, 'sub', 'nested.txt'), 'utf8'),
      'old-nested',
    );
    assert.equal(
      fs.readFileSync(path.join(dir, 'sub', 'nested (1).txt'), 'utf8'),
      'new-nested',
    );
    assert.equal(
      fs.readFileSync(path.join(dir, 'fresh.txt'), 'utf8'),
      'fresh-content',
    );
  });
});

describe('CLI watch unit tests (backoff, files_uploaded dispatch, fatal errors)', () => {
  it('computes bounded exponential reconnect delays and extracts uploaded file paths', () => {
    assert.equal(
      computeReconnectDelayMs(0, { initialDelayMs: 500, maxDelayMs: 4000 }),
      500,
    );
    assert.equal(
      computeReconnectDelayMs(1, { initialDelayMs: 500, maxDelayMs: 4000 }),
      1000,
    );
    assert.equal(
      computeReconnectDelayMs(2, { initialDelayMs: 500, maxDelayMs: 4000 }),
      2000,
    );
    assert.equal(
      computeReconnectDelayMs(3, { initialDelayMs: 500, maxDelayMs: 4000 }),
      4000,
    );
    assert.equal(
      computeReconnectDelayMs(10, { initialDelayMs: 500, maxDelayMs: 4000 }),
      4000,
    );

    assert.deepEqual(
      extractUploadedFilePaths([
        { name: 'a.txt' },
        { name: 'b.txt', relativePath: 'dir/b.txt' },
        'c.txt',
        null,
        {},
      ]),
      ['a.txt', 'dir/b.txt', 'c.txt'],
    );
  });

  it('reconnects with exponential backoff on transient disconnects, resets after init, and dispatches files_uploaded', async () => {
    const outDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'watch-unit-'));
    fs.writeFileSync(path.join(outDir, 'notes.txt'), 'existing-local');

    const sockets = [];
    class FakeWebSocket extends EventEmitter {
      constructor(url, options = {}) {
        super();
        this.url = url;
        this.options = options;
        this.readyState = 1;
        this.closedWith = null;
        sockets.push(this);
      }
      close(code, reason) {
        this.readyState = 3;
        this.closedWith = { code, reason };
      }
      terminate() {
        this.readyState = 3;
      }
    }

    const scheduledDelays = [];
    const receivedEvents = [];
    const errorEvents = [];
    const connectedEvents = [];
    const controller = new AbortController();

    const watchPromise = watchFiles({
      baseUrl: 'http://127.0.0.1:5050',
      outDir,
      rename: true,
      pin: '4242',
      WebSocketImpl: FakeWebSocket,
      signal: controller.signal,
      initialReconnectDelayMs: 25,
      maxReconnectDelayMs: 100,
      fetchImpl: async (url) => {
        if (url.endsWith('/api/files/notes.txt')) {
          return createFakeResponse(200, 'incoming-notes');
        }
        if (url.endsWith('/api/files/folder/report.csv')) {
          return createFakeResponse(200, 'col1,col2\n1,2\n');
        }
        return createFakeResponse(404, { error: 'Not found' });
      },
      onConnected: (evt) => connectedEvents.push(evt),
      onFileReceived: (evt) => receivedEvents.push(evt),
      onFileError: (evt) => errorEvents.push(evt),
      onReconnecting: (evt) => scheduledDelays.push(evt.delayMs),
    });

    // Connection 1 connects, receives init, then drops unexpectedly
    await waitForCondition(() => sockets.length === 1);
    assert.match(sockets[0].url, /^ws:\/\/127\.0\.0\.1:5050\/ws\?/);
    assert.equal(sockets[0].url.includes('pin='), false);
    assert.equal(sockets[0].options?.headers?.['x-airbridge-pin'], '4242');

    sockets[0].emit(
      'message',
      JSON.stringify({ type: 'init', clientId: 'cli-1', devices: [] }),
    );
    await waitForCondition(() => connectedEvents.length === 1);
    assert.equal(connectedEvents[0].reconnected, false);

    // Drop connection 1 -> backoff 25ms
    sockets[0].emit('close', { code: 1006, reason: '' });
    await waitForCondition(() => sockets.length === 2);

    // Drop connection 2 before init -> backoff 50ms
    sockets[1].emit('error', { message: 'ECONNREFUSED' });
    sockets[1].emit('close', { code: 1006, reason: '' });
    await waitForCondition(() => sockets.length === 3);

    assert.deepEqual(scheduledDelays, [25, 50]);

    // Connection 3 succeeds with init -> resets backoff
    sockets[2].emit(
      'message',
      JSON.stringify({ type: 'init', clientId: 'cli-2', devices: [] }),
    );
    await waitForCondition(() => connectedEvents.length === 2);
    assert.equal(connectedEvents[1].reconnected, true);

    // Self-upload batch must be ignored
    sockets[2].emit(
      'message',
      JSON.stringify({
        type: 'files_uploaded',
        isSelfUpload: true,
        sender: 'Self',
        files: [{ name: 'notes.txt', relativePath: 'notes.txt' }],
      }),
    );

    // Remote upload batch with valid files + unsafe traversal entry
    sockets[2].emit(
      'message',
      JSON.stringify({
        type: 'files_uploaded',
        isSelfUpload: false,
        sender: 'Pixel',
        senderDeviceId: 'dev-pixel',
        files: [
          { name: 'notes.txt', relativePath: 'notes.txt' },
          { name: 'report.csv', relativePath: 'folder/report.csv' },
          { name: 'evil.txt', relativePath: '../evil.txt' },
        ],
      }),
    );

    await waitForCondition(
      () => receivedEvents.length === 2 && errorEvents.length === 1,
    );

    const byRemote = new Map(receivedEvents.map((e) => [e.remotePath, e]));
    assert.equal(
      byRemote.get('notes.txt').localPath,
      path.join(outDir, 'notes (1).txt'),
    );
    assert.equal(byRemote.get('notes.txt').renamed, true);
    assert.equal(byRemote.get('notes.txt').sender, 'Pixel');
    assert.equal(
      byRemote.get('folder/report.csv').localPath,
      path.join(outDir, 'folder', 'report.csv'),
    );
    assert.equal(byRemote.get('folder/report.csv').renamed, false);

    assert.equal(
      fs.readFileSync(path.join(outDir, 'notes.txt'), 'utf8'),
      'existing-local',
    );
    assert.equal(
      fs.readFileSync(path.join(outDir, 'notes (1).txt'), 'utf8'),
      'incoming-notes',
    );
    assert.equal(
      fs.readFileSync(path.join(outDir, 'folder', 'report.csv'), 'utf8'),
      'col1,col2\n1,2\n',
    );
    assert.match(errorEvents[0].error.message, /Unsafe path traversal/);

    // Abort closes socket cleanly and resolves
    controller.abort();
    const summary = await watchPromise;
    assert.equal(summary.stopped, true);
    assert.equal(summary.downloadsCompleted, 2);
    assert.deepEqual(sockets[2].closedWith, {
      code: 1000,
      reason: 'Watch stopped',
    });
  });

  it('rejects immediately on fatal auth_required and room_full frames without reconnecting', async () => {
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise((resolve) => wss.once('listening', resolve));
    const port = wss.address().port;
    let mode = 'auth_required';

    wss.on('connection', (ws) => {
      if (mode === 'auth_required') {
        ws.send(JSON.stringify({ type: 'auth_required' }));
      } else {
        ws.send(
          JSON.stringify({
            type: 'room_full',
            currentCount: 10,
            maxParticipants: 10,
          }),
        );
      }
    });

    try {
      await assert.rejects(
        () =>
          watchFiles({
            baseUrl: `http://127.0.0.1:${port}`,
            outDir: TEST_ROOT_DIR,
            WebSocketImpl: WsPackageWebSocket,
          }),
        /Office Security PIN is required/,
      );

      mode = 'room_full';
      await assert.rejects(
        () =>
          watchFiles({
            baseUrl: `http://127.0.0.1:${port}`,
            outDir: TEST_ROOT_DIR,
            WebSocketImpl: WsPackageWebSocket,
          }),
        /Room is full/,
      );
    } finally {
      for (const client of wss.clients) {
        client.terminate();
      }
      await new Promise((resolve) => wss.close(resolve));
    }
  });

  it('aborts in-flight downloads immediately when signal fires, cleans up partial files, and suppresses AbortError', async () => {
    const outDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'watch-abort-'));
    const sockets = [];
    class FakeWebSocket extends EventEmitter {
      constructor(url) {
        super();
        this.url = url;
        this.readyState = 1;
        sockets.push(this);
      }
      close() {
        this.readyState = 3;
      }
      terminate() {
        this.readyState = 3;
      }
    }

    const controller = new AbortController();
    const errorEvents = [];
    const receivedEvents = [];
    let receivedSignal = null;
    let firstChunkSent = false;

    const watchPromise = watchFiles({
      baseUrl: 'http://127.0.0.1:5050',
      outDir,
      WebSocketImpl: FakeWebSocket,
      signal: controller.signal,
      fetchImpl: async (_url, init) => {
        receivedSignal = init && init.signal ? init.signal : null;
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          body: {
            async *[Symbol.asyncIterator]() {
              firstChunkSent = true;
              yield Buffer.from('partial-bytes');
              await new Promise((_resolve, reject) => {
                if (receivedSignal && receivedSignal.aborted) {
                  const err = new Error('The operation was aborted.');
                  err.name = 'AbortError';
                  reject(err);
                  return;
                }
                if (receivedSignal) {
                  receivedSignal.addEventListener(
                    'abort',
                    () => {
                      const err = new Error('The operation was aborted.');
                      err.name = 'AbortError';
                      reject(err);
                    },
                    { once: true },
                  );
                }
              });
            },
          },
        };
      },
      onFileReceived: (evt) => receivedEvents.push(evt),
      onFileError: (evt) => errorEvents.push(evt),
    });

    await waitForCondition(() => sockets.length === 1);
    sockets[0].emit(
      'message',
      JSON.stringify({ type: 'init', clientId: 'cli-abort', devices: [] }),
    );
    sockets[0].emit(
      'message',
      JSON.stringify({
        type: 'files_uploaded',
        isSelfUpload: false,
        sender: 'Sender',
        files: [{ name: 'big.bin', relativePath: 'big.bin' }],
      }),
    );

    const partialPath = path.join(outDir, 'big.bin');
    await waitForCondition(
      () => firstChunkSent && fs.existsSync(partialPath) && receivedSignal,
    );
    assert.equal(receivedSignal, controller.signal);

    controller.abort();
    const summary = await watchPromise;

    assert.equal(summary.stopped, true);
    assert.equal(summary.downloadsCompleted, 0);
    assert.equal(receivedEvents.length, 0);
    assert.equal(errorEvents.length, 0);
    assert.equal(fs.existsSync(partialPath), false);
  });
});

describe('End-to-end CLI --rename and watch against live AirBridge server', () => {
  it('supports get --rename, get --all --rename (streaming ZIP), and watch --rename (text & NDJSON) + SIGINT/SIGTERM exit 0', async () => {
    const uploadsDir = process.env.AIRBRIDGE_UPLOADS_DIR;
    fs.mkdirSync(path.join(uploadsDir, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(uploadsDir, 'notes.txt'), 'server-notes-v1');
    fs.writeFileSync(path.join(uploadsDir, 'docs', 'guide.md'), '# Guide\n');

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // 1. airbridge get --rename <file> keeps original untouched and saves notes (1).txt
      const getOutDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'e2e-get-'));
      fs.writeFileSync(path.join(getOutDir, 'notes.txt'), 'local-original');

      const getOut = createCaptureStream();
      const getErr = createCaptureStream();
      const getCode = await runCli(
        [
          'get',
          '--rename',
          '--no-autostart',
          '--no-progress',
          '--url',
          baseUrl,
          '--out',
          getOutDir,
          'notes.txt',
        ],
        { stdout: getOut, stderr: getErr },
      );
      assert.equal(getCode, 0, getErr.getText());
      assert.equal(
        fs.readFileSync(path.join(getOutDir, 'notes.txt'), 'utf8'),
        'local-original',
      );
      assert.equal(
        fs.readFileSync(path.join(getOutDir, 'notes (1).txt'), 'utf8'),
        'server-notes-v1',
      );
      assert.match(getOut.getText(), /notes\.txt -> notes \(1\)\.txt/);

      // 2. airbridge get --all --rename with streaming ZIP extraction enabled
      const allOutDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'e2e-all-'));
      fs.mkdirSync(path.join(allOutDir, 'docs'), { recursive: true });
      fs.writeFileSync(path.join(allOutDir, 'notes.txt'), 'keep-root');
      fs.writeFileSync(path.join(allOutDir, 'docs', 'guide.md'), 'keep-guide');

      const allOut = createCaptureStream();
      const allErr = createCaptureStream();
      const allCode = await runCli(
        [
          'get',
          '--all',
          '--rename',
          '--json',
          '--no-autostart',
          '--url',
          baseUrl,
          '--out',
          allOutDir,
        ],
        { stdout: allOut, stderr: allErr },
      );
      assert.equal(allCode, 0, allErr.getText());
      const allJson = JSON.parse(allOut.getText());
      const localSet = new Set(allJson.files.map((f) => f.localPath));
      assert.ok(localSet.has(path.join(allOutDir, 'notes (1).txt')));
      assert.ok(localSet.has(path.join(allOutDir, 'docs', 'guide (1).md')));
      assert.equal(
        fs.readFileSync(path.join(allOutDir, 'notes.txt'), 'utf8'),
        'keep-root',
      );
      assert.equal(
        fs.readFileSync(path.join(allOutDir, 'notes (1).txt'), 'utf8'),
        'server-notes-v1',
      );
      assert.equal(
        fs.readFileSync(path.join(allOutDir, 'docs', 'guide.md'), 'utf8'),
        'keep-guide',
      );
      assert.equal(
        fs.readFileSync(path.join(allOutDir, 'docs', 'guide (1).md'), 'utf8'),
        '# Guide\n',
      );

      // 3. airbridge watch --rename --out <dir> receiving real HTTP upload via /ws
      const watchDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'e2e-watch-'));
      fs.writeFileSync(path.join(watchDir, 'drop.txt'), 'pre-existing-drop');

      const watchOut = createCaptureStream();
      const watchErr = createCaptureStream();
      const watchController = new AbortController();
      const watchPromise = runCli(
        [
          'watch',
          '--rename',
          '--no-autostart',
          '--url',
          baseUrl,
          '--out',
          watchDir,
        ],
        {
          stdout: watchOut,
          stderr: watchErr,
          signal: watchController.signal,
          WebSocketImpl: WsPackageWebSocket,
        },
      );

      await waitForCondition(() =>
        watchOut.getText().includes(`Watching ${baseUrl}`),
      );

      // Upload a file via server HTTP /api/upload so server broadcasts files_uploaded on /ws
      const form = new FormData();
      form.append(
        'files',
        new Blob(['hello-from-phone'], { type: 'text/plain' }),
        'drop.txt',
      );
      form.append('sender', 'Phone');
      const uploadRes = await fetch(`${baseUrl}/api/upload`, {
        method: 'POST',
        body: form,
      });
      assert.equal(uploadRes.status, 200);

      await waitForCondition(() =>
        fs.existsSync(path.join(watchDir, 'drop (1).txt')),
      );
      assert.equal(
        fs.readFileSync(path.join(watchDir, 'drop.txt'), 'utf8'),
        'pre-existing-drop',
      );
      assert.equal(
        fs.readFileSync(path.join(watchDir, 'drop (1).txt'), 'utf8'),
        'hello-from-phone',
      );
      await waitForCondition(() =>
        watchOut.getText().includes('drop.txt -> drop (1).txt'),
      );

      watchController.abort();
      const watchCode = await watchPromise;
      assert.equal(watchCode, 0, watchErr.getText());

      // 4. airbridge watch --json emits NDJSON and child process exits 0 on SIGINT and SIGTERM
      for (const sig of ['SIGINT', 'SIGTERM']) {
        const procOutDir = fs.mkdtempSync(
          path.join(TEST_ROOT_DIR, `e2e-sig-${sig}-`),
        );
        const cliScript = path.resolve(__dirname, '../airbridge.js');
        const child = spawn(
          process.execPath,
          [
            cliScript,
            'watch',
            '--rename',
            '--json',
            '--no-autostart',
            '--url',
            baseUrl,
            '--out',
            procOutDir,
          ],
          { stdio: ['ignore', 'pipe', 'pipe'] },
        );

        let stdoutText = '';
        let stderrText = '';
        child.stdout.on('data', (chunk) => {
          stdoutText += chunk.toString('utf8');
        });
        child.stderr.on('data', (chunk) => {
          stderrText += chunk.toString('utf8');
        });

        await waitForCondition(() => stdoutText.includes('"type":"connected"'));
        const connectedLine = JSON.parse(stdoutText.trim().split('\n')[0]);
        assert.equal(connectedLine.type, 'connected');
        assert.equal(connectedLine.baseUrl, baseUrl);

        child.kill(sig);
        const exitResult = await new Promise((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error(`Child did not exit after ${sig}`)),
            5000,
          );
          child.once('exit', (code, signal) => {
            clearTimeout(timer);
            resolve({ code, signal });
          });
        });

        assert.equal(
          exitResult.code,
          0,
          `Expected exit 0 on ${sig}, got code=${exitResult.code} signal=${exitResult.signal} stderr=${stderrText}`,
        );
      }
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('aborts an active slow HTTP download immediately on io.signal and SIGINT without stderr download errors', async () => {
    const activeResponses = new Set();
    const slowServer = http.createServer((req, res) => {
      if (req.url === '/api/health' || req.url === '/api/info') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'ok',
            hostname: 'test-host',
            primaryIp: '127.0.0.1',
            allIps: ['127.0.0.1'],
            platform: 'linux',
            officeSecurity: { enabled: false },
            roomSettings: { roomName: 'Test Room' },
          }),
        );
        return;
      }
      if (req.url === '/api/files/slow.bin') {
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(1024 * 1024 * 10),
        });
        res.write(Buffer.alloc(16 * 1024, 0x61));
        activeResponses.add(res);
        res.on('close', () => {
          activeResponses.delete(res);
        });
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    });

    const slowWss = new WebSocketServer({ server: slowServer, path: '/ws' });
    slowWss.on('connection', (ws) => {
      ws.send(
        JSON.stringify({ type: 'init', clientId: 'slow-cli', devices: [] }),
      );
      ws.send(
        JSON.stringify({
          type: 'files_uploaded',
          isSelfUpload: false,
          sender: 'Phone',
          files: [{ name: 'slow.bin', relativePath: 'slow.bin' }],
        }),
      );
    });

    await new Promise((resolve) => slowServer.listen(0, '127.0.0.1', resolve));
    const slowPort = slowServer.address().port;
    const slowBaseUrl = `http://127.0.0.1:${slowPort}`;

    try {
      // 1. In-process runCli with io.signal abort during active HTTP transfer
      const signalOutDir = fs.mkdtempSync(
        path.join(TEST_ROOT_DIR, 'e2e-abort-signal-'),
      );
      const signalPartialPath = path.join(signalOutDir, 'slow.bin');
      const stdout = createCaptureStream();
      const stderr = createCaptureStream();
      const controller = new AbortController();

      const cliPromise = runCli(
        [
          'watch',
          '--no-autostart',
          '--url',
          slowBaseUrl,
          '--out',
          signalOutDir,
        ],
        {
          stdout,
          stderr,
          signal: controller.signal,
          WebSocketImpl: WsPackageWebSocket,
        },
      );

      await waitForCondition(
        () =>
          fs.existsSync(signalPartialPath) &&
          fs.statSync(signalPartialPath).size > 0,
      );

      controller.abort();
      const exitCode = await cliPromise;
      assert.equal(exitCode, 0, stderr.getText());
      assert.doesNotMatch(stderr.getText(), /Error downloading/);
      assert.equal(fs.existsSync(signalPartialPath), false);

      // 2. Real child process receiving SIGINT during active HTTP transfer
      const sigintOutDir = fs.mkdtempSync(
        path.join(TEST_ROOT_DIR, 'e2e-abort-sigint-'),
      );
      const sigintPartialPath = path.join(sigintOutDir, 'slow.bin');
      const cliScript = path.resolve(__dirname, '../airbridge.js');
      const child = spawn(
        process.execPath,
        [
          cliScript,
          'watch',
          '--no-autostart',
          '--url',
          slowBaseUrl,
          '--out',
          sigintOutDir,
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );

      let stderrText = '';
      child.stderr.on('data', (chunk) => {
        stderrText += chunk.toString('utf8');
      });

      await waitForCondition(
        () =>
          fs.existsSync(sigintPartialPath) &&
          fs.statSync(sigintPartialPath).size > 0,
      );

      child.kill('SIGINT');
      const exitResult = await new Promise((resolve, reject) => {
        const timer = setTimeout(
          () =>
            reject(
              new Error(
                'Child process hung instead of aborting download on SIGINT',
              ),
            ),
          5000,
        );
        child.once('exit', (code, signal) => {
          clearTimeout(timer);
          resolve({ code, signal });
        });
      });

      assert.equal(
        exitResult.code,
        0,
        `Expected exit 0 on SIGINT, got code=${exitResult.code} signal=${exitResult.signal} stderr=${stderrText}`,
      );
      assert.doesNotMatch(stderrText, /Error downloading/);
      assert.equal(fs.existsSync(sigintPartialPath), false);
    } finally {
      for (const res of activeResponses) {
        res.destroy();
      }
      for (const client of slowWss.clients) {
        client.terminate();
      }
      await new Promise((resolve) => slowWss.close(resolve));
      slowServer.closeAllConnections?.();
      await new Promise((resolve) => slowServer.close(resolve));
    }
  });

  it('saves host profile with watch --remember and --remember-as and includes rememberedHost in --json connected output', async () => {
    const { loadHostProfiles } = require('../lib/hostProfiles');
    const watchUrl = 'http://192.168.1.20:5050';
    const probeImpl = async () => ({
      status: 'ready',
      info: {
        hostname: 'studio-mac.local',
        primaryIp: '192.168.1.20',
        allIps: ['192.168.1.20'],
        platform: 'darwin',
        port: 5050,
        officeSecurity: { enabled: false },
        roomSettings: { roomName: 'Studio Room' },
      },
    });

    class FakeWatchSocket extends EventEmitter {
      constructor() {
        super();
        this.readyState = 1;
        setImmediate(() => {
          this.emit('open');
          this.emit(
            'message',
            JSON.stringify({ type: 'init', clientId: 'watch-cli-1' }),
          );
        });
      }
      send() {}
      close() {
        this.readyState = 3;
        this.emit('close', 1000, Buffer.alloc(0));
      }
      terminate() {
        this.close();
      }
    }

    const hostsConfigPath = path.join(
      TEST_ROOT_DIR,
      'watch-remember-hosts.json',
    );
    const outDir = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'watch-remember-out-'),
    );

    // 1. JSON mode with --remember studio
    const jsonStdout = createCaptureStream();
    const jsonStderr = createCaptureStream();
    const jsonController = new AbortController();

    const jsonPromise = runCli(
      [
        'watch',
        '--no-autostart',
        '--url',
        watchUrl,
        '--out',
        outDir,
        '--remember',
        'studio',
        '--json',
      ],
      {
        stdout: jsonStdout,
        stderr: jsonStderr,
        hostsConfigPath,
        probeImpl,
        signal: jsonController.signal,
        WebSocketImpl: FakeWatchSocket,
      },
    );

    await waitForCondition(() => jsonStdout.getText().includes('"connected"'));
    jsonController.abort();
    const jsonExit = await jsonPromise;
    assert.equal(jsonExit, 0, jsonStderr.getText());

    const connectedEvent = JSON.parse(
      jsonStdout.getText().trim().split('\n')[0],
    );
    assert.equal(connectedEvent.type, 'connected');
    assert.ok(connectedEvent.rememberedHost);
    assert.equal(connectedEvent.rememberedHost.alias, 'studio');
    assert.equal(connectedEvent.rememberedHost.baseUrl, watchUrl);

    const stored = loadHostProfiles({ configPath: hostsConfigPath });
    assert.ok(stored.hosts.studio);
    assert.equal(stored.hosts.studio.baseUrl, watchUrl);
    assert.equal(stored.hosts.studio.hostname, 'studio-mac.local');

    // 2. Text mode with --remember-as lab
    const textStdout = createCaptureStream();
    const textStderr = createCaptureStream();
    const textController = new AbortController();

    const textPromise = runCli(
      [
        'watch',
        '--no-autostart',
        '--url',
        watchUrl,
        '--out',
        outDir,
        '--remember-as',
        'lab',
      ],
      {
        stdout: textStdout,
        stderr: textStderr,
        hostsConfigPath,
        probeImpl,
        signal: textController.signal,
        WebSocketImpl: FakeWatchSocket,
      },
    );

    await waitForCondition(() =>
      textStdout.getText().includes('Saved host profile "lab"'),
    );
    textController.abort();
    const textExit = await textPromise;
    assert.equal(textExit, 0, textStderr.getText());
    assert.match(
      textStdout.getText(),
      new RegExp(
        `Saved host profile "lab" \\(${watchUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\)\\.`,
      ),
    );

    const storedAfter = loadHostProfiles({ configPath: hostsConfigPath });
    assert.ok(storedAfter.hosts.lab);
    assert.equal(storedAfter.hosts.lab.baseUrl, watchUrl);
  });

  it('verifies SHA-256 by default in watch mode, deletes corrupted pulls on mismatch, and honors --no-verify', async () => {
    const crypto = require('node:crypto');
    const outDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'watch-verify-'));
    const sockets = [];

    class FakeWatchSocket extends EventEmitter {
      constructor(url) {
        super();
        this.url = url;
        this.readyState = 1;
        sockets.push(this);
      }
      send() {}
      close() {
        this.readyState = 3;
      }
    }

    const okBody = Buffer.from('watch-verified-body');
    const okSha = crypto.createHash('sha256').update(okBody).digest('hex');
    const wrongSha = crypto
      .createHash('sha256')
      .update('tampered-watch-body')
      .digest('hex');

    // 1. Default watchFiles (verify: true): sends header, accepts valid, deletes corrupted with ECHECKSUM
    const received = [];
    const errors = [];
    const seenHeaders = new Map();
    const controller = new AbortController();

    const watchPromise = watchFiles({
      baseUrl: 'http://127.0.0.1:5050',
      outDir,
      WebSocketImpl: FakeWatchSocket,
      signal: controller.signal,
      fetchImpl: async (url, opts) => {
        const hdrs = opts && opts.headers ? opts.headers : {};
        if (url.endsWith('/ok.txt')) {
          seenHeaders.set('ok.txt', hdrs);
          return createFakeResponse(200, okBody, { 'X-Content-SHA256': okSha });
        }
        if (url.endsWith('/bad.txt')) {
          seenHeaders.set('bad.txt', hdrs);
          return createFakeResponse(200, okBody, {
            'X-Content-SHA256': wrongSha,
          });
        }
        seenHeaders.set('legacy.txt', hdrs);
        return createFakeResponse(200, okBody);
      },
      onFileReceived: (evt) => received.push(evt),
      onFileError: (evt) => errors.push(evt),
    });

    try {
      await waitForCondition(() => sockets.length === 1);
      sockets[0].emit(
        'message',
        JSON.stringify({ type: 'init', clientId: 'watch-verify', devices: [] }),
      );
      sockets[0].emit(
        'message',
        JSON.stringify({
          type: 'files_uploaded',
          isSelfUpload: false,
          sender: 'Phone',
          files: [
            { name: 'ok.txt', relativePath: 'ok.txt' },
            { name: 'bad.txt', relativePath: 'bad.txt' },
            { name: 'legacy.txt', relativePath: 'legacy.txt' },
          ],
        }),
      );
      await waitForCondition(
        () => received.length === 2 && errors.length === 1,
      );
    } finally {
      controller.abort();
      await watchPromise;
    }

    assert.equal(seenHeaders.get('ok.txt')['X-Request-Content-SHA256'], '1');
    assert.equal(seenHeaders.get('bad.txt')['X-Request-Content-SHA256'], '1');
    assert.equal(
      seenHeaders.get('legacy.txt')['X-Request-Content-SHA256'],
      '1',
    );
    assert.equal(errors[0].remotePath, 'bad.txt');
    assert.equal(errors[0].error.code, 'ECHECKSUM');
    assert.match(errors[0].error.message, /--no-verify/);
    assert.equal(
      fs.existsSync(path.join(outDir, 'bad.txt')),
      false,
      'corrupted watch file should be deleted on ECHECKSUM',
    );
    assert.deepEqual(fs.readFileSync(path.join(outDir, 'ok.txt')), okBody);
    assert.deepEqual(fs.readFileSync(path.join(outDir, 'legacy.txt')), okBody);

    // 2. watch --no-verify omits X-Request-Content-SHA256 and accepts mismatched header
    const noVerifyDir = fs.mkdtempSync(
      path.join(TEST_ROOT_DIR, 'watch-noverify-'),
    );
    const noVerifyOut = createCaptureStream();
    const noVerifyErr = createCaptureStream();
    const noVerifyController = new AbortController();
    let noVerifyHeaders = null;

    const noVerifyPromise = runCli(
      [
        'watch',
        '--no-autostart',
        '--no-verify',
        '--url',
        'http://127.0.0.1:5050',
        '--out',
        noVerifyDir,
      ],
      {
        stdout: noVerifyOut,
        stderr: noVerifyErr,
        probeImpl: async () => ({
          status: 'ready',
          info: { hostname: 'test-host' },
        }),
        WebSocketImpl: FakeWatchSocket,
        signal: noVerifyController.signal,
        fetchImpl: async (_url, opts) => {
          noVerifyHeaders = opts && opts.headers ? opts.headers : {};
          return createFakeResponse(200, okBody, {
            'X-Content-SHA256': wrongSha,
          });
        },
      },
    );

    try {
      await waitForCondition(() => sockets.length === 2);
      sockets[1].emit(
        'message',
        JSON.stringify({
          type: 'init',
          clientId: 'watch-noverify',
          devices: [],
        }),
      );
      sockets[1].emit(
        'message',
        JSON.stringify({
          type: 'files_uploaded',
          isSelfUpload: false,
          sender: 'Phone',
          files: [{ name: 'unchecked.txt', relativePath: 'unchecked.txt' }],
        }),
      );
      await waitForCondition(() =>
        fs.existsSync(path.join(noVerifyDir, 'unchecked.txt')),
      );
    } finally {
      noVerifyController.abort();
      const code = await noVerifyPromise;
      assert.equal(code, 0, noVerifyErr.getText());
    }

    assert.equal(noVerifyHeaders['X-Request-Content-SHA256'], undefined);
    assert.deepEqual(
      fs.readFileSync(path.join(noVerifyDir, 'unchecked.txt')),
      okBody,
    );
  });
});
