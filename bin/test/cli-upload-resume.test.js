'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable, Writable } = require('node:stream');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-cli-upload-resume-test-'),
);
process.env.DISABLE_HTTPS = '1';
process.env.AIRBRIDGE_NO_AUTO_OPEN = '1';
process.env.AIRBRIDGE_DISABLE_CLIPBOARD_POLL = '1';
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { CLI_SPEC, parseArgs, getHelpText } = require('../lib/args');
const {
  generateTransferFileId,
  isRetryableChunkError,
  uploadFileParallel,
  uploadSmallBatch,
  uploadPathsStreaming,
  uploadStdin,
} = require('../lib/upload');
const { runCli } = require('../airbridge');
const { server, stateStore } = require('../../server/index');

const STRICT_FILE_ID_RE = /^[a-zA-Z0-9_-]{4,128}$/;

after(async () => {
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

function createCaptureStream(options = {}) {
  const chunks = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(Buffer.from(chunk));
      cb();
    },
  });
  stream.isTTY = Boolean(options.isTTY);
  stream.columns = options.columns || 120;
  stream.getText = () => Buffer.concat(chunks).toString('utf8');
  return stream;
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function withServer(fn) {
  let port;
  await new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      port = addr && typeof addr === 'object' ? addr.port : null;
      resolve();
    });
    server.once('error', reject);
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    return await fn({ baseUrl, port });
  } finally {
    await new Promise((resolve) => {
      server.close(() => resolve());
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
    });
  }
}

describe('CLI --resume flag metadata, help text, and stdin rejection', () => {
  it('documents --resume for both uploads and downloads in CLI_SPEC and --help', () => {
    const resumeSpec = CLI_SPEC.options.find(
      (opt) => Array.isArray(opt.flags) && opt.flags.includes('--resume'),
    );
    assert.ok(resumeSpec, '--resume should exist in CLI_SPEC.options');
    assert.match(resumeSpec.description, /upload/i);
    assert.match(resumeSpec.description, /download/i);

    const help = getHelpText();
    assert.match(help, /--resume.*upload.*download/i);

    const parsed = parseArgs(['send', '--resume', 'video.mp4']);
    assert.equal(parsed.command, 'send');
    assert.equal(parsed.resume, true);
    assert.deepEqual(parsed.paths, ['video.mp4']);
  });

  it('rejects `airbridge send --resume -` and piped stdin immediately with a clear error', async () => {
    assert.throws(
      () => parseArgs(['send', '--resume', '-']),
      /Cannot use --resume with piped stdin/i,
    );
    assert.throws(
      () => parseArgs(['--resume', '-']),
      /Cannot use --resume with piped stdin/i,
    );

    const stdout1 = createCaptureStream();
    const stderr1 = createCaptureStream();
    const code1 = await runCli(['send', '--resume', '-'], {
      stdout: stdout1,
      stderr: stderr1,
      stdin: Readable.from([Buffer.from('hello')]),
    });
    assert.equal(code1, 1);
    assert.match(stderr1.getText(), /Cannot use --resume with piped stdin/i);

    // Implicit piped stdin (non-TTY stdin with no positional path)
    const pipedStdin = Readable.from([Buffer.from('piped payload')]);
    pipedStdin.isTTY = false;
    const stdout2 = createCaptureStream();
    const stderr2 = createCaptureStream();
    const code2 = await runCli(['send', '--resume', '--no-autostart'], {
      stdout: stdout2,
      stderr: stderr2,
      stdin: pipedStdin,
    });
    assert.equal(code2, 1);
    assert.match(stderr2.getText(), /Cannot use --resume with piped stdin/i);

    await assert.rejects(
      () =>
        uploadStdin({
          baseUrl: 'http://127.0.0.1:5050',
          stdin: Readable.from([Buffer.from('abc')]),
          resume: true,
        }),
      /Cannot use --resume with piped stdin/i,
    );
  });
});

describe('Deterministic transfer fileId and retry classification', () => {
  it('generates a deterministic STRICT_FILE_ID_RE-compliant fileId that changes on file metadata edits', () => {
    const baseParams = {
      sender: 'laptop-01',
      relativePath: 'videos\\clip.mp4',
      fileSize: 32 * 1024 * 1024,
      mtimeMs: 1700000000123,
      chunkSize: 4 * 1024 * 1024,
    };
    const id1 = generateTransferFileId(baseParams);
    const id2 = generateTransferFileId({
      ...baseParams,
      relativePath: '/videos/clip.mp4',
    });
    assert.equal(id1, id2);
    assert.match(id1, STRICT_FILE_ID_RE);

    assert.notEqual(
      id1,
      generateTransferFileId({
        ...baseParams,
        fileSize: baseParams.fileSize + 1,
      }),
    );
    assert.notEqual(
      id1,
      generateTransferFileId({
        ...baseParams,
        mtimeMs: baseParams.mtimeMs + 1000,
      }),
    );
    assert.notEqual(
      id1,
      generateTransferFileId({ ...baseParams, chunkSize: 2 * 1024 * 1024 }),
    );
    assert.notEqual(
      id1,
      generateTransferFileId({ ...baseParams, sender: 'laptop-02' }),
    );
    assert.notEqual(
      id1,
      generateTransferFileId({
        ...baseParams,
        relativePath: 'videos/other.mp4',
      }),
    );
  });

  it('classifies transient network, 408, 429, and 5xx errors as retryable and rejects 4xx/abort/parallelUnsupported', () => {
    assert.equal(isRetryableChunkError(new TypeError('fetch failed')), true);
    assert.equal(
      isRetryableChunkError(
        Object.assign(new Error('timeout'), { statusCode: 408 }),
      ),
      true,
    );
    assert.equal(
      isRetryableChunkError(
        Object.assign(new Error('rate limit'), { statusCode: 429 }),
      ),
      true,
    );
    assert.equal(
      isRetryableChunkError(
        Object.assign(new Error('unavailable'), { statusCode: 503 }),
      ),
      true,
    );
    assert.equal(
      isRetryableChunkError(
        Object.assign(new Error('bad req'), { statusCode: 400 }),
      ),
      false,
    );
    assert.equal(
      isRetryableChunkError(
        Object.assign(new Error('forbidden'), { statusCode: 403 }),
      ),
      false,
    );
    assert.equal(
      isRetryableChunkError(
        Object.assign(new Error('not implemented'), {
          statusCode: 501,
          parallelUnsupported: true,
        }),
      ),
      false,
    );
    const ac = new AbortController();
    ac.abort();
    assert.equal(isRetryableChunkError(new Error('any'), ac.signal), false);
  });
});

describe('Per-chunk retries, tombstones, and mismatch handling', () => {
  it('retries transient 503, 429 (with Retry-After), 408, and network resets automatically and completes', async () => {
    const dir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'retry-'));
    const filePath = path.join(dir, 'retry.bin');
    const data = crypto.randomBytes(192 * 1024);
    fs.writeFileSync(filePath, data);
    const stat = fs.statSync(filePath);

    const attemptsByChunk = new Map();
    const receivedChunks = new Map();
    let totalBytesReported = 0;

    const result = await uploadFileParallel({
      baseUrl: 'http://127.0.0.1:5050',
      item: {
        fullPath: filePath,
        relativePath: 'retry.bin',
        filename: 'retry.bin',
        size: stat.size,
        mtimeMs: stat.mtimeMs,
      },
      chunkSizeBytes: 64 * 1024,
      concurrency: 1,
      maxChunkRetries: 3,
      retryBaseDelayMs: 5,
      retryMaxDelayMs: 30,
      onChunkBytes: (delta) => {
        totalBytesReported += delta;
      },
      fetchImpl: async (url, init) => {
        assert.equal(String(url), 'http://127.0.0.1:5050/api/upload-parallel');
        const cIndex = Number(init.body.get('chunkIndex'));
        const count = (attemptsByChunk.get(cIndex) || 0) + 1;
        attemptsByChunk.set(cIndex, count);

        if (cIndex === 0 && count === 1) {
          return new Response(
            JSON.stringify({ error: 'Service Unavailable' }),
            {
              status: 503,
              headers: { 'Content-Type': 'application/json' },
            },
          );
        }
        if (cIndex === 1 && count === 1) {
          return new Response(JSON.stringify({ error: 'Too Many Requests' }), {
            status: 429,
            headers: {
              'Content-Type': 'application/json',
              'Retry-After': '0',
            },
          });
        }
        if (cIndex === 1 && count === 2) {
          throw new TypeError('fetch failed: ECONNRESET');
        }
        if (cIndex === 2 && count === 1) {
          return new Response(JSON.stringify({ error: 'Request Timeout' }), {
            status: 408,
            headers: { 'Content-Type': 'application/json' },
          });
        }

        const blob = init.body.get('chunk');
        receivedChunks.set(cIndex, Buffer.from(await blob.arrayBuffer()));
        const completed = receivedChunks.size === 3;
        return new Response(
          JSON.stringify({
            success: true,
            completed,
            ...(completed
              ? {
                  file: {
                    name: 'retry.bin',
                    relativePath: 'retry.bin',
                    size: stat.size,
                  },
                }
              : {}),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });

    assert.equal(result.name, 'retry.bin');
    assert.equal(attemptsByChunk.get(0), 2);
    assert.equal(attemptsByChunk.get(1), 3);
    assert.equal(attemptsByChunk.get(2), 2);
    assert.equal(totalBytesReported, stat.size);
    const reassembled = Buffer.concat([
      receivedChunks.get(0),
      receivedChunks.get(1),
      receivedChunks.get(2),
    ]);
    assert.equal(sha256Buffer(reassembled), sha256Buffer(data));
  });

  it('does not retry non-retryable 400 errors and does not retry 501 fallback', async () => {
    const dir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'no-retry-'));
    const filePath = path.join(dir, 'noretry.bin');
    fs.writeFileSync(filePath, crypto.randomBytes(128 * 1024));
    const stat = fs.statSync(filePath);

    let badReqCalls = 0;
    let abortCalls = 0;
    await assert.rejects(
      () =>
        uploadFileParallel({
          baseUrl: 'http://127.0.0.1:5050',
          item: {
            fullPath: filePath,
            relativePath: 'noretry.bin',
            filename: 'noretry.bin',
            size: stat.size,
            mtimeMs: stat.mtimeMs,
          },
          chunkSizeBytes: 64 * 1024,
          concurrency: 1,
          maxChunkRetries: 3,
          retryBaseDelayMs: 5,
          fetchImpl: async (url) => {
            if (String(url).endsWith('/abort')) {
              abortCalls += 1;
              return new Response(JSON.stringify({ success: true }), {
                status: 200,
              });
            }
            badReqCalls += 1;
            return new Response(
              JSON.stringify({ error: 'Bad chunk payload' }),
              {
                status: 400,
                headers: { 'Content-Type': 'application/json' },
              },
            );
          },
        }),
      /Bad chunk payload/,
    );
    assert.equal(badReqCalls, 1);
    assert.equal(abortCalls, 1);

    // 501 parallelUnsupported should fall back immediately without retrying
    let parallel501Calls = 0;
    let smallBatchCalls = 0;
    const fallbackRes = await uploadPathsStreaming({
      baseUrl: 'http://127.0.0.1:5050',
      inputPaths: [filePath],
      cwd: dir,
      parallelThresholdBytes: 64 * 1024,
      chunkSizeBytes: 64 * 1024,
      maxChunkRetries: 3,
      retryBaseDelayMs: 5,
      fetchImpl: async (url) => {
        if (String(url).endsWith('/api/upload-parallel')) {
          parallel501Calls += 1;
          return new Response(JSON.stringify({ error: 'Not implemented' }), {
            status: 501,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        smallBatchCalls += 1;
        return new Response(
          JSON.stringify({
            success: true,
            files: [
              {
                name: 'noretry.bin',
                relativePath: 'noretry.bin',
                size: stat.size,
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });
    assert.equal(parallel501Calls, 1);
    assert.equal(smallBatchCalls, 1);
    assert.equal(fallbackRes.files.length, 1);
  });

  it('starts a fresh suffixed fileId when server reports tombstoned (aborted) or mismatched transfer', async () => {
    const dir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'tombstone-'));
    const filePath = path.join(dir, 'sample.bin');
    fs.writeFileSync(filePath, crypto.randomBytes(128 * 1024));
    const stat = fs.statSync(filePath);

    const expectedBaseId = generateTransferFileId({
      sender: 'tester',
      relativePath: 'sample.bin',
      fileSize: stat.size,
      mtimeMs: stat.mtimeMs,
      chunkSize: 64 * 1024,
    });

    for (const scenario of [
      'aborted',
      'chunkSizeMismatch',
      'fileSizeMismatch',
    ]) {
      const seenFileIds = new Set();
      const uploadedIndices = [];
      await uploadFileParallel({
        baseUrl: 'http://127.0.0.1:5050',
        sender: 'tester',
        item: {
          fullPath: filePath,
          relativePath: 'sample.bin',
          filename: 'sample.bin',
          size: stat.size,
          mtimeMs: stat.mtimeMs,
        },
        chunkSizeBytes: 64 * 1024,
        concurrency: 1,
        resume: true,
        fetchImpl: async (url, init) => {
          const urlStr = String(url);
          if (urlStr.endsWith('/status')) {
            if (scenario === 'aborted') {
              return new Response(
                JSON.stringify({
                  exists: false,
                  completed: false,
                  aborted: true,
                  receivedChunks: [],
                  totalChunks: 0,
                  chunkSize: 0,
                  fileSize: null,
                  paused: false,
                }),
                {
                  status: 200,
                  headers: { 'Content-Type': 'application/json' },
                },
              );
            }
            if (scenario === 'chunkSizeMismatch') {
              return new Response(
                JSON.stringify({
                  exists: true,
                  completed: false,
                  aborted: false,
                  receivedChunks: [0],
                  totalChunks: 2,
                  chunkSize: 32 * 1024,
                  fileSize: stat.size,
                  paused: true,
                }),
                {
                  status: 200,
                  headers: { 'Content-Type': 'application/json' },
                },
              );
            }
            return new Response(
              JSON.stringify({
                exists: true,
                completed: false,
                aborted: false,
                receivedChunks: [0],
                totalChunks: 2,
                chunkSize: 64 * 1024,
                fileSize: stat.size + 4096,
                paused: true,
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }

          const sentId = String(init.body.get('fileId'));
          seenFileIds.add(sentId);
          uploadedIndices.push(Number(init.body.get('chunkIndex')));
          const done = uploadedIndices.length === 2;
          return new Response(
            JSON.stringify({
              success: true,
              completed: done,
              ...(done
                ? {
                    file: {
                      name: 'sample.bin',
                      relativePath: 'sample.bin',
                      size: stat.size,
                    },
                  }
                : {}),
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        },
      });

      assert.equal(seenFileIds.size, 1);
      const [usedId] = Array.from(seenFileIds);
      assert.notEqual(
        usedId,
        expectedBaseId,
        `${scenario} must use a fresh fileId`,
      );
      assert.ok(
        usedId.startsWith(`${expectedBaseId}_`),
        `${scenario} must suffix base fileId`,
      );
      assert.match(usedId, STRICT_FILE_ID_RE);
      assert.deepEqual(
        uploadedIndices,
        [0, 1],
        `${scenario} must upload all chunks cleanly`,
      );
    }
  });
});

describe('End-to-end CLI send --resume against the AirBridge server', () => {
  it('pauses on interruption, resumes only missing chunks on re-run, and leaves no local sidecars', async () => {
    await withServer(async ({ baseUrl }) => {
      const workDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'e2e-resume-'));
      const filePath = path.join(workDir, 'archive-resume.bin');
      const totalSize = 512 * 1024; // 4 chunks of 128 KiB
      const chunkSizeBytes = 128 * 1024;
      const sourceBuf = crypto.randomBytes(totalSize);
      const expectedHash = sha256Buffer(sourceBuf);
      fs.writeFileSync(filePath, sourceBuf);

      // Run 1: Interrupt after 2 chunks via AbortSignal (simulating Ctrl+C)
      const abortController = new AbortController();
      const run1Requests = [];
      let run1UploadedChunks = 0;

      const stdout1 = createCaptureStream();
      const stderr1 = createCaptureStream();
      const code1 = await runCli(
        [
          'send',
          '--resume',
          '--url',
          baseUrl,
          '--no-autostart',
          '--concurrency',
          '1',
          filePath,
        ],
        {
          cwd: workDir,
          stdout: stdout1,
          stderr: stderr1,
          signal: abortController.signal,
          parallelThresholdBytes: 256 * 1024,
          chunkSizeBytes,
          maxChunkRetries: 0,
          fetchImpl: async (url, init) => {
            const urlStr = String(url);
            run1Requests.push({ method: init?.method || 'GET', url: urlStr });
            const res = await fetch(url, init);
            if (urlStr.endsWith('/api/upload-parallel') && res.ok) {
              run1UploadedChunks += 1;
              if (run1UploadedChunks === 2) {
                abortController.abort();
              }
            }
            return res;
          },
        },
      );

      assert.equal(code1, 1);
      assert.ok(
        run1Requests.some(
          (r) =>
            r.method === 'GET' &&
            r.url.includes('/api/upload-parallel/') &&
            r.url.endsWith('/status'),
        ),
        'Run 1 should probe /status',
      );
      assert.ok(
        run1Requests.some(
          (r) =>
            r.method === 'POST' &&
            r.url.includes('/api/upload-parallel/') &&
            r.url.endsWith('/pause'),
        ),
        'Run 1 should call /pause on Ctrl+C',
      );
      assert.equal(
        run1Requests.some((r) => r.url.endsWith('/api/upload-parallel/abort')),
        false,
        'Run 1 must NOT call /abort when --resume is active',
      );
      assert.match(stderr1.getText(), /--resume/);

      // Ensure no sidecar or checkpoint files were created in user source directory
      assert.deepEqual(fs.readdirSync(workDir), ['archive-resume.bin']);

      // Run 2: Re-run with --resume; should probe status, skip chunks 0 & 1, upload only 2 & 3
      const run2ChunkIndices = [];
      let statusProbed = false;
      const stdout2 = createCaptureStream();
      const stderr2 = createCaptureStream({ isTTY: true });
      const code2 = await runCli(
        [
          'send',
          '--resume',
          '--url',
          baseUrl,
          '--no-autostart',
          '--concurrency',
          '1',
          filePath,
        ],
        {
          cwd: workDir,
          stdout: stdout2,
          stderr: stderr2,
          parallelThresholdBytes: 256 * 1024,
          chunkSizeBytes,
          progressOptions: { isTTY: true, throttleMs: 0 },
          fetchImpl: async (url, init) => {
            const urlStr = String(url);
            if (urlStr.endsWith('/status')) {
              statusProbed = true;
            }
            if (
              urlStr.endsWith('/api/upload-parallel') &&
              init?.body instanceof FormData
            ) {
              run2ChunkIndices.push(Number(init.body.get('chunkIndex')));
            }
            return fetch(url, init);
          },
        },
      );

      assert.equal(code2, 0, stderr2.getText());
      assert.equal(statusProbed, true);
      assert.deepEqual(
        run2ChunkIndices,
        [2, 3],
        'Should upload only missing chunks 2 and 3',
      );
      assert.match(stdout2.getText(), /resumed/i);
      assert.match(stderr2.getText(), /50%|75%|100%/);

      // Verify uploaded file integrity on server
      const serverFilePath = path.join(
        process.env.AIRBRIDGE_UPLOADS_DIR,
        'archive-resume.bin',
      );
      assert.equal(fs.existsSync(serverFilePath), true);
      assert.equal(sha256Buffer(fs.readFileSync(serverFilePath)), expectedHash);

      // Run 3: Re-running immediately after completion returns without uploading any chunks
      let run3ChunkPosts = 0;
      const stdout3 = createCaptureStream();
      const stderr3 = createCaptureStream();
      const code3 = await runCli(
        ['send', '--resume', '--url', baseUrl, '--no-autostart', filePath],
        {
          cwd: workDir,
          stdout: stdout3,
          stderr: stderr3,
          parallelThresholdBytes: 256 * 1024,
          chunkSizeBytes,
          fetchImpl: async (url, init) => {
            if (String(url).endsWith('/api/upload-parallel')) {
              run3ChunkPosts += 1;
            }
            return fetch(url, init);
          },
        },
      );
      assert.equal(code3, 0, stderr3.getText());
      assert.equal(
        run3ChunkPosts,
        0,
        'Completed transfer should return immediately without re-sending chunks',
      );

      // Run 4: Modifying mtimeMs produces a brand-new deterministic fileId and uploads all chunks
      const futureTime = new Date(Date.now() + 60_000);
      fs.utimesSync(filePath, futureTime, futureTime);
      const run4ChunkIndices = [];
      const stdout4 = createCaptureStream();
      const stderr4 = createCaptureStream();
      const code4 = await runCli(
        [
          'send',
          '--resume',
          '--url',
          baseUrl,
          '--no-autostart',
          '--concurrency',
          '1',
          filePath,
        ],
        {
          cwd: workDir,
          stdout: stdout4,
          stderr: stderr4,
          parallelThresholdBytes: 256 * 1024,
          chunkSizeBytes,
          fetchImpl: async (url, init) => {
            if (
              String(url).endsWith('/api/upload-parallel') &&
              init?.body instanceof FormData
            ) {
              run4ChunkIndices.push(Number(init.body.get('chunkIndex')));
            }
            return fetch(url, init);
          },
        },
      );
      assert.equal(code4, 0, stderr4.getText());
      assert.deepEqual(
        run4ChunkIndices,
        [0, 1, 2, 3],
        'Edited mtimeMs must produce a new fileId and upload all chunks cleanly',
      );
      assert.deepEqual(fs.readdirSync(workDir), ['archive-resume.bin']);
    });
  });

  it('pauses on persistent network failure when --resume is set, and aborts when --resume is omitted', async () => {
    await withServer(async ({ baseUrl }) => {
      const workDir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'e2e-fail-'));
      const filePath = path.join(workDir, 'drop.bin');
      fs.writeFileSync(filePath, crypto.randomBytes(384 * 1024)); // 3 chunks of 128 KiB
      const chunkSizeBytes = 128 * 1024;

      // With --resume: persistent network failure on chunk 1 -> calls /pause, not /abort
      const resumeRequests = [];
      const stdout1 = createCaptureStream();
      const stderr1 = createCaptureStream();
      const code1 = await runCli(
        [
          'send',
          '--resume',
          '--url',
          baseUrl,
          '--no-autostart',
          '--concurrency',
          '1',
          filePath,
        ],
        {
          cwd: workDir,
          stdout: stdout1,
          stderr: stderr1,
          parallelThresholdBytes: 256 * 1024,
          chunkSizeBytes,
          maxChunkRetries: 1,
          retryBaseDelayMs: 5,
          fetchImpl: async (url, init) => {
            const urlStr = String(url);
            resumeRequests.push(urlStr);
            if (
              urlStr.endsWith('/api/upload-parallel') &&
              init?.body instanceof FormData &&
              Number(init.body.get('chunkIndex')) === 1
            ) {
              throw new TypeError('fetch failed: network down');
            }
            return fetch(url, init);
          },
        },
      );

      assert.equal(code1, 1);
      assert.ok(resumeRequests.some((u) => u.endsWith('/pause')));
      assert.equal(
        resumeRequests.some((u) => u.endsWith('/abort')),
        false,
      );
      assert.match(stderr1.getText(), /--resume/);

      // Without --resume: persistent network failure -> no /status probe, calls /abort, not /pause
      const nonResumeRequests = [];
      const stdout2 = createCaptureStream();
      const stderr2 = createCaptureStream();
      const code2 = await runCli(
        [
          'send',
          '--url',
          baseUrl,
          '--no-autostart',
          '--concurrency',
          '1',
          filePath,
        ],
        {
          cwd: workDir,
          stdout: stdout2,
          stderr: stderr2,
          disableLocalStage: true,
          parallelThresholdBytes: 256 * 1024,
          chunkSizeBytes,
          maxChunkRetries: 1,
          retryBaseDelayMs: 5,
          fetchImpl: async (url, init) => {
            const urlStr = String(url);
            nonResumeRequests.push(urlStr);
            if (
              urlStr.endsWith('/api/upload-parallel') &&
              init?.body instanceof FormData &&
              Number(init.body.get('chunkIndex')) === 1
            ) {
              throw new TypeError('fetch failed: network down');
            }
            return fetch(url, init);
          },
        },
      );

      assert.equal(code2, 1);
      assert.equal(
        nonResumeRequests.some((u) => u.endsWith('/status')),
        false,
      );
      assert.equal(
        nonResumeRequests.some((u) => u.endsWith('/pause')),
        false,
      );
      assert.ok(nonResumeRequests.some((u) => u.endsWith('/abort')));
    });
  });

  describe('Small-batch upload retries (uploadSmallBatch)', () => {
    it('retries socket resets, HTTP 503, and HTTP 429 (with Retry-After) while rebuilding FormData cleanly', async () => {
      const dir = fs.mkdtempSync(path.join(TEST_ROOT_DIR, 'small-retry-'));
      const fileA = path.join(dir, 'a.txt');
      const fileB = path.join(dir, 'b.txt');
      fs.writeFileSync(fileA, 'alpha-payload');
      fs.writeFileSync(fileB, 'beta-payload');

      const items = [
        {
          fullPath: fileA,
          filename: 'a.txt',
          relativePath: 'a.txt',
          size: fs.statSync(fileA).size,
        },
        {
          fullPath: fileB,
          filename: 'b.txt',
          relativePath: 'sub/b.txt',
          size: fs.statSync(fileB).size,
        },
      ];

      let attempts = 0;
      const attemptTimes = [];
      let receivedContents = null;

      const payload = await uploadSmallBatch({
        baseUrl: 'http://127.0.0.1:5050',
        items,
        maxRetries: 3,
        retryBaseMs: 10,
        retryMaxMs: 60,
        fetchImpl: async (url, init) => {
          assert.equal(String(url), 'http://127.0.0.1:5050/api/upload');
          assert.ok(init.body instanceof FormData);
          attempts += 1;
          attemptTimes.push(Date.now());

          if (attempts === 1) {
            throw Object.assign(new TypeError('fetch failed: ECONNRESET'), {
              code: 'ECONNRESET',
            });
          }
          if (attempts === 2) {
            return new Response(
              JSON.stringify({ error: 'Service Unavailable' }),
              {
                status: 503,
                headers: { 'content-type': 'application/json' },
              },
            );
          }
          if (attempts === 3) {
            return new Response(
              JSON.stringify({ error: 'Too Many Requests' }),
              {
                status: 429,
                headers: {
                  'content-type': 'application/json',
                  'retry-after': '0.03',
                },
              },
            );
          }

          const files = init.body.getAll('files');
          receivedContents = await Promise.all(files.map((f) => f.text()));
          return new Response(
            JSON.stringify({
              success: true,
              files: [{ name: 'a.txt' }, { name: 'b.txt' }],
            }),
            {
              status: 200,
              headers: { 'content-type': 'application/json' },
            },
          );
        },
      });

      assert.equal(attempts, 4);
      assert.ok(
        attemptTimes[3] - attemptTimes[2] >= 25,
        `Expected Retry-After delay >= 25ms, got ${attemptTimes[3] - attemptTimes[2]}ms`,
      );
      assert.deepEqual(receivedContents, ['alpha-payload', 'beta-payload']);
      assert.equal(payload.success, true);
      assert.equal(payload.files.length, 2);
    });

    it('tracks high-water reportedBytes across throttled retries without over-reporting progress', async () => {
      const dir = fs.mkdtempSync(
        path.join(TEST_ROOT_DIR, 'small-retry-progress-'),
      );
      const filePath = path.join(dir, 'paced.bin');
      const data = crypto.randomBytes(64 * 1024);
      fs.writeFileSync(filePath, data);

      let reportedBytes = 0;
      let incrementedFiles = 0;
      const progress = {
        update() {},
        addBytes(delta) {
          assert.ok(delta > 0, 'progress delta must be strictly positive');
          reportedBytes += delta;
        },
        incrementFiles() {
          incrementedFiles += 1;
        },
      };

      let attempts = 0;
      const payload = await uploadSmallBatch({
        baseUrl: 'http://127.0.0.1:5050',
        items: [
          {
            fullPath: filePath,
            filename: 'paced.bin',
            relativePath: 'paced.bin',
            size: data.length,
          },
        ],
        progress,
        throttleBytesPerSec: 10 * 1024 * 1024,
        maxRetries: 2,
        retryBaseMs: 5,
        retryMaxMs: 20,
        fetchImpl: async (_url, init) => {
          attempts += 1;
          const reader = init.body.getReader();
          if (attempts === 1) {
            // Consume part of the throttled stream, then simulate a disconnect
            await reader.read();
            await reader.cancel();
            throw Object.assign(new Error('socket reset mid-upload'), {
              code: 'ECONNRESET',
            });
          }
          let totalRead = 0;
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            totalRead += value.length;
          }
          assert.ok(totalRead >= data.length);
          return new Response(
            JSON.stringify({ success: true, files: [{ name: 'paced.bin' }] }),
            {
              status: 200,
              headers: { 'content-type': 'application/json' },
            },
          );
        },
      });

      assert.equal(attempts, 2);
      assert.equal(payload.success, true);
      assert.equal(reportedBytes, data.length);
      assert.equal(incrementedFiles, 1);
    });

    it('fails immediately without retrying on 4xx client errors and AbortSignal', async () => {
      const dir = fs.mkdtempSync(
        path.join(TEST_ROOT_DIR, 'small-retry-nonretryable-'),
      );
      const filePath = path.join(dir, 'sample.bin');
      fs.writeFileSync(filePath, 'sample-data');
      const items = [
        {
          fullPath: filePath,
          filename: 'sample.bin',
          relativePath: 'sample.bin',
          size: 11,
        },
      ];

      // 1. HTTP 400 fails immediately
      let calls400 = 0;
      await assert.rejects(
        () =>
          uploadSmallBatch({
            baseUrl: 'http://127.0.0.1:5050',
            items,
            maxRetries: 3,
            retryBaseMs: 5,
            fetchImpl: async () => {
              calls400 += 1;
              return new Response(JSON.stringify({ error: 'Bad Request' }), {
                status: 400,
                headers: { 'content-type': 'application/json' },
              });
            },
          }),
        (err) => err && err.statusCode === 400,
      );
      assert.equal(calls400, 1);

      // 2. AbortSignal during retry backoff fails immediately with AbortError
      const ac = new AbortController();
      let callsAbort = 0;
      const abortPromise = uploadSmallBatch({
        baseUrl: 'http://127.0.0.1:5050',
        items,
        maxRetries: 3,
        retryBaseMs: 500,
        retryMaxMs: 500,
        signal: ac.signal,
        fetchImpl: async () => {
          callsAbort += 1;
          setTimeout(() => ac.abort(), 15);
          return new Response(JSON.stringify({ error: 'Unavailable' }), {
            status: 503,
            headers: { 'content-type': 'application/json' },
          });
        },
      });
      await assert.rejects(
        () => abortPromise,
        (err) => err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'),
      );
      assert.equal(callsAbort, 1);
    });
  });

  describe('default SHA-256 upload verification and --no-verify opt-out', () => {
    it('sends expectedSha256s in uploadSmallBatch (plaintext and encrypted wire bytes), augments 400 mismatch errors, and omits checksums when verify is false', async () => {
      const dir = fs.mkdtempSync(
        path.join(TEST_ROOT_DIR, 'upload-batch-verify-'),
      );
      const plainPath = path.join(dir, 'hello.txt');
      const plainBuf = Buffer.from('hello-batch-sha256-verification');
      fs.writeFileSync(plainPath, plainBuf);
      const expectedPlainSha = sha256Buffer(plainBuf);

      // 1. Default plaintext batch upload sends expectedSha256s
      let capturedExpectedSha256s = null;
      await uploadSmallBatch({
        baseUrl: 'http://127.0.0.1:5050',
        items: [
          {
            fullPath: plainPath,
            filename: 'hello.txt',
            relativePath: 'hello.txt',
            size: plainBuf.length,
          },
        ],
        fetchImpl: async (_url, opts) => {
          capturedExpectedSha256s = opts.body.get('expectedSha256s');
          return new Response(JSON.stringify({ success: true, files: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      });
      assert.deepEqual(JSON.parse(capturedExpectedSha256s), [expectedPlainSha]);

      // 2. Encrypted batch upload hashes encrypted wire bytes (not plaintext)
      let encShaField = null;
      let encWireSha = null;
      await uploadSmallBatch({
        baseUrl: 'http://127.0.0.1:5050',
        items: [
          {
            fullPath: plainPath,
            filename: 'hello.txt',
            relativePath: 'hello.txt',
            size: plainBuf.length,
          },
        ],
        encrypt: true,
        passphrase: 'secret-passphrase-123',
        fetchImpl: async (_url, opts) => {
          encShaField = opts.body.get('expectedSha256s');
          const uploadedBlob = opts.body.get('files');
          const wireBytes = Buffer.from(await uploadedBlob.arrayBuffer());
          encWireSha = sha256Buffer(wireBytes);
          return new Response(JSON.stringify({ success: true, files: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      });
      assert.deepEqual(JSON.parse(encShaField), [encWireSha]);
      assert.notEqual(encWireSha, expectedPlainSha);

      // 3. Server 400 checksum mismatch is surfaced as ECHECKSUM with --no-verify guidance
      await assert.rejects(
        () =>
          uploadSmallBatch({
            baseUrl: 'http://127.0.0.1:5050',
            items: [
              {
                fullPath: plainPath,
                filename: 'hello.txt',
                relativePath: 'hello.txt',
                size: plainBuf.length,
              },
            ],
            maxRetries: 2,
            retryBaseMs: 5,
            fetchImpl: async () =>
              new Response(
                JSON.stringify({
                  error: 'Checksum mismatch: file corrupted in transit',
                }),
                {
                  status: 400,
                  headers: { 'content-type': 'application/json' },
                },
              ),
          }),
        (err) =>
          err &&
          err.statusCode === 400 &&
          err.code === 'ECHECKSUM' &&
          /Checksum mismatch/i.test(err.message) &&
          /--no-verify/.test(err.message),
      );

      // 4. verify: false omits expectedSha256s
      let skippedShaField = 'SENTINEL';
      await uploadSmallBatch({
        baseUrl: 'http://127.0.0.1:5050',
        items: [
          {
            fullPath: plainPath,
            filename: 'hello.txt',
            relativePath: 'hello.txt',
            size: plainBuf.length,
          },
        ],
        verify: false,
        fetchImpl: async (_url, opts) => {
          skippedShaField = opts.body.get('expectedSha256s');
          return new Response(JSON.stringify({ success: true, files: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      });
      assert.equal(skippedShaField, null);
    });

    it('sends expectedSha256 in uploadFileParallel (plaintext and encrypted wire bytes), augments 400 mismatch errors, and omits checksum when verify is false', async () => {
      const dir = fs.mkdtempSync(
        path.join(TEST_ROOT_DIR, 'upload-parallel-verify-'),
      );
      const filePath = path.join(dir, 'chunked.bin');
      const fileBuf = crypto.randomBytes(96 * 1024);
      fs.writeFileSync(filePath, fileBuf);
      const expectedPlainSha = sha256Buffer(fileBuf);

      // 1. Default parallel upload sends expectedSha256 on every chunk and succeeds against real server
      await withServer(async ({ baseUrl }) => {
        const seenShas = [];
        const res = await uploadFileParallel({
          baseUrl,
          item: {
            fullPath: filePath,
            filename: 'chunked.bin',
            relativePath: 'chunked.bin',
            size: fileBuf.length,
          },
          chunkSizeBytes: 32 * 1024,
          concurrency: 2,
          fetchImpl: async (url, opts) => {
            if (opts && opts.body instanceof FormData) {
              seenShas.push(opts.body.get('expectedSha256'));
            }
            return fetch(url, opts);
          },
        });
        assert.equal(res.size, fileBuf.length);
        assert.equal(seenShas.length, 3);
        assert.ok(seenShas.every((s) => s === expectedPlainSha));
      });

      // 2. Encrypted parallel upload sends SHA-256 of encrypted wire payload and succeeds against real server
      await withServer(async ({ baseUrl }) => {
        const chunkBytes = new Map();
        const seenEncShas = [];
        await uploadFileParallel({
          baseUrl,
          item: {
            fullPath: filePath,
            filename: 'chunked-enc.bin',
            relativePath: 'chunked-enc.bin',
            size: fileBuf.length,
          },
          chunkSizeBytes: 32 * 1024,
          concurrency: 2,
          encrypt: true,
          passphrase: 'parallel-secret-passphrase',
          fetchImpl: async (url, opts) => {
            if (opts && opts.body instanceof FormData) {
              const idx = Number(opts.body.get('chunkIndex'));
              const sha = opts.body.get('expectedSha256');
              const chunkBlob = opts.body.get('chunk');
              seenEncShas.push(sha);
              chunkBytes.set(idx, Buffer.from(await chunkBlob.arrayBuffer()));
            }
            return fetch(url, opts);
          },
        });
        const orderedChunks = Array.from(chunkBytes.keys())
          .sort((a, b) => a - b)
          .map((idx) => chunkBytes.get(idx));
        const wireSha = sha256Buffer(Buffer.concat(orderedChunks));
        assert.ok(seenEncShas.length >= 1);
        assert.ok(seenEncShas.every((s) => s === wireSha));
        assert.notEqual(wireSha, expectedPlainSha);
      });

      // 3. Server 400 checksum mismatch is surfaced as ECHECKSUM with --no-verify guidance
      await assert.rejects(
        () =>
          uploadFileParallel({
            baseUrl: 'http://127.0.0.1:5050',
            item: {
              fullPath: filePath,
              filename: 'chunked.bin',
              relativePath: 'chunked.bin',
              size: fileBuf.length,
            },
            chunkSizeBytes: 64 * 1024,
            concurrency: 1,
            maxChunkRetries: 2,
            retryBaseDelayMs: 5,
            fetchImpl: async (url) => {
              if (String(url).includes('/abort')) {
                return new Response(JSON.stringify({ success: true }), {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                });
              }
              return new Response(
                JSON.stringify({
                  error: 'Checksum mismatch: file corrupted in transit',
                }),
                {
                  status: 400,
                  headers: { 'content-type': 'application/json' },
                },
              );
            },
          }),
        (err) =>
          err &&
          err.statusCode === 400 &&
          err.code === 'ECHECKSUM' &&
          /Checksum mismatch/i.test(err.message) &&
          /--no-verify/.test(err.message),
      );

      // 4. runCli send --no-verify omits expectedSha256s
      let cliShaField = 'SENTINEL';
      const stdout = createCaptureStream();
      const stderr = createCaptureStream();
      const exitCode = await runCli(
        [
          'send',
          '--no-autostart',
          '--no-verify',
          '--url',
          'http://127.0.0.1:5050',
          filePath,
        ],
        {
          stdout,
          stderr,
          disableLocalStage: true,
          probeImpl: async () => ({
            status: 'ready',
            info: { hostname: 'test-host' },
          }),
          fetchImpl: async (_url, opts) => {
            if (opts && opts.body instanceof FormData) {
              cliShaField = opts.body.get('expectedSha256s');
            }
            return new Response(
              JSON.stringify({
                success: true,
                files: [
                  {
                    name: 'chunked.bin',
                    relativePath: 'chunked.bin',
                    size: fileBuf.length,
                  },
                ],
              }),
              {
                status: 200,
                headers: { 'content-type': 'application/json' },
              },
            );
          },
        },
      );
      assert.equal(exitCode, 0, stderr.getText());
      assert.equal(cliShaField, null);
    });
  });
});
