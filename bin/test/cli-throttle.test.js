'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { Readable } = require('node:stream');

const { parseArgs, getHelpText } = require('../lib/args');
const {
  uploadFileParallel,
  uploadSmallBatch,
  uploadItems,
  uploadPathsStreaming,
  uploadStdin,
} = require('../lib/upload');
const { downloadTargets } = require('../lib/receive');
const { runCli } = require('../airbridge');
const { createBandwidthLimiter } = require('../../server/lib/bandwidthLimiter');

const TEMP_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-cli-throttle-test-'),
);

after(() => {
  try {
    fs.rmSync(TEMP_DIR, { recursive: true, force: true });
  } catch {}
});

function createCaptureStream() {
  let out = '';
  return {
    stream: {
      isTTY: false,
      write(chunk) {
        out += String(chunk);
        return true;
      },
    },
    getOutput: () => out,
  };
}

function createRecordingProgress() {
  const byteTicks = [];
  const completedFiles = [];
  let phase = '';
  let totalBytesAdded = 0;

  return {
    byteTicks,
    completedFiles,
    get totalBytesAdded() {
      return totalBytesAdded;
    },
    get phase() {
      return phase;
    },
    start(opts = {}) {
      if (opts.phase !== undefined) phase = String(opts.phase);
      byteTicks.length = 0;
      completedFiles.length = 0;
      totalBytesAdded = 0;
    },
    update() {},
    addBytes(delta) {
      if (delta > 0) {
        totalBytesAdded += delta;
        byteTicks.push({
          at: performance.now(),
          delta,
          cumulative: totalBytesAdded,
        });
      }
    },
    incrementFiles(label) {
      completedFiles.push(label);
    },
    finish() {},
  };
}

async function startMultipartRecorderServer() {
  const requests = [];

  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/api/upload') {
      const startedAt = performance.now();
      let firstChunkAt = null;
      let lastChunkAt = null;
      let chunkCount = 0;
      let totalWireBytes = 0;
      const chunks = [];
      let aborted = false;

      req.on('data', (chunk) => {
        const now = performance.now();
        if (firstChunkAt === null) firstChunkAt = now;
        lastChunkAt = now;
        chunkCount += 1;
        totalWireBytes += chunk.length;
        chunks.push(chunk);
      });

      req.on('aborted', () => {
        aborted = true;
      });

      req.on('end', async () => {
        if (aborted) return;
        const endedAt = performance.now();
        const contentType = req.headers['content-type'] || '';
        try {
          const rawBody = Buffer.concat(chunks, totalWireBytes);
          const form = await new Response(rawBody, {
            headers: { 'content-type': contentType },
          }).formData();
          const pathsRaw = form.get('paths');
          const relPaths = pathsRaw ? JSON.parse(String(pathsRaw)) : [];
          const fileBlobs = form.getAll('files');
          const files = fileBlobs.map((blob, idx) => ({
            name: blob.name || `file-${idx}`,
            relativePath: relPaths[idx] || blob.name || `file-${idx}`,
            size: blob.size,
          }));

          requests.push({
            startedAt,
            firstChunkAt: firstChunkAt ?? startedAt,
            lastChunkAt: lastChunkAt ?? endedAt,
            endedAt,
            wireDurationMs:
              firstChunkAt !== null && lastChunkAt !== null
                ? lastChunkAt - firstChunkAt
                : 0,
            chunkCount,
            totalWireBytes,
            contentType,
            files,
          });

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, files }));
        } catch (err) {
          if (!res.headersSent) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
          }
        }
      });
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

describe('CLI --throttle option', () => {
  it('parses --throttle with k, m, g suffixes and documents it in help text', () => {
    assert.match(getHelpText(), /--throttle <rate>/);
    assert.equal(parseArgs(['send', 'a.txt']).throttleBytesPerSec, 0);
    assert.equal(
      parseArgs(['send', '--throttle', '500k', 'a.txt']).throttleBytesPerSec,
      500 * 1024,
    );
    assert.equal(
      parseArgs(['get', '--throttle=2m', 'a.txt']).throttleBytesPerSec,
      2 * 1024 * 1024,
    );
    assert.equal(
      parseArgs(['send', '--throttle', '1g', 'a.txt']).throttleBytesPerSec,
      1024 * 1024 * 1024,
    );
    assert.equal(
      parseArgs(['send', '--throttle', '0', 'a.txt']).throttleBytesPerSec,
      0,
    );
  });

  it('exits cleanly with status 1 on invalid --throttle rate strings', async () => {
    const out = createCaptureStream();
    const err = createCaptureStream();
    const code = await runCli(['send', '--throttle', 'not-a-rate', 'a.txt'], {
      stdout: out.stream,
      stderr: err.stream,
    });
    assert.equal(code, 1);
    assert.match(err.getOutput(), /Invalid bandwidth rate/i);
  });

  it('caps aggregate parallel upload throughput and supports AbortSignal cancellation', async () => {
    const filePath = path.join(TEMP_DIR, 'parallel-sample.bin');
    const fileSize = 256 * 1024; // 256 KiB
    fs.writeFileSync(filePath, Buffer.alloc(fileSize, 0x55));

    const rate = 256 * 1024; // 256 KiB/s
    let receivedChunks = 0;
    const mockFetch = async (url) => {
      if (url.endsWith('/api/upload-parallel')) {
        receivedChunks += 1;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            completed: receivedChunks === 4,
            file: {
              name: 'parallel-sample.bin',
              relativePath: 'parallel-sample.bin',
              size: fileSize,
            },
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ success: true }) };
    };

    const start = performance.now();
    await uploadFileParallel({
      baseUrl: 'http://127.0.0.1:5050',
      item: {
        fullPath: filePath,
        filename: 'parallel-sample.bin',
        relativePath: 'parallel-sample.bin',
        size: fileSize,
      },
      chunkSizeBytes: 64 * 1024,
      concurrency: 4,
      throttleBytesPerSec: rate,
      fetchImpl: mockFetch,
    });
    const elapsedMs = performance.now() - start;
    // 256 KiB at 256 KiB/s with 64 KiB initial burst => ~750ms
    assert.equal(receivedChunks, 4);
    assert.ok(
      elapsedMs >= 550,
      `Expected throttled upload >= 550ms, took ${elapsedMs.toFixed(0)}ms`,
    );

    // AbortSignal cancellation during throttled upload
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 30);
    await assert.rejects(
      uploadFileParallel({
        baseUrl: 'http://127.0.0.1:5050',
        item: {
          fullPath: filePath,
          filename: 'parallel-sample.bin',
          relativePath: 'parallel-sample.bin',
          size: fileSize,
        },
        chunkSizeBytes: 64 * 1024,
        concurrency: 4,
        throttleBytesPerSec: 32 * 1024,
        signal: controller.signal,
        fetchImpl: mockFetch,
      }),
      (e) => e && e.code === 'ABORT_ERR',
    );
  });

  it('caps CLI download throughput via downloadTargets and cancels cleanly on AbortSignal', async () => {
    const payload = Buffer.alloc(256 * 1024, 0x77);
    const server = http.createServer((req, res) => {
      if (req.url === '/api/files') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            files: [
              {
                name: 'sample.bin',
                size: payload.length,
                isDirectory: false,
              },
            ],
          }),
        );
        return;
      }
      if (req.url === '/api/files/sample.bin') {
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(payload.length),
        });
        res.end(payload);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    const outDir = path.join(TEMP_DIR, 'downloads');

    try {
      const start = performance.now();
      const result = await downloadTargets({
        baseUrl,
        targets: ['sample.bin'],
        outDir,
        overwrite: true,
        throttleBytesPerSec: 256 * 1024,
      });
      const elapsedMs = performance.now() - start;
      assert.equal(result.totalBytes, payload.length);
      assert.ok(
        elapsedMs >= 550,
        `Expected throttled download >= 550ms, took ${elapsedMs.toFixed(0)}ms`,
      );

      const abortController = new AbortController();
      setTimeout(() => abortController.abort(), 30);
      await assert.rejects(
        downloadTargets({
          baseUrl,
          targets: ['sample.bin'],
          outDir,
          overwrite: true,
          throttleBytesPerSec: 32 * 1024,
          signal: abortController.signal,
        }),
        (e) => e && (e.name === 'AbortError' || e.code === 'ABORT_ERR'),
      );
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('streams throttled uploadSmallBatch with incremental progress, zero-byte handling, and AbortSignal cleanup', async () => {
    const server = await startMultipartRecorderServer();
    const filePath = path.join(TEMP_DIR, 'small-batch-sample.bin');
    const emptyPath = path.join(TEMP_DIR, 'empty.bin');
    const fileSize = 256 * 1024; // 256 KiB
    fs.writeFileSync(filePath, Buffer.alloc(fileSize, 0x33));
    fs.writeFileSync(emptyPath, Buffer.alloc(0));

    try {
      const progress = createRecordingProgress();
      const startedAt = performance.now();
      const payload = await uploadSmallBatch({
        baseUrl: server.baseUrl,
        items: [
          {
            fullPath: filePath,
            filename: 'small-batch-sample.bin',
            relativePath: 'small-batch-sample.bin',
            size: fileSize,
          },
        ],
        throttleBytesPerSec: 256 * 1024,
        progress,
      });

      assert.equal(payload.success, true);
      assert.equal(server.requests.length, 1);
      const reqRecord = server.requests[0];
      assert.match(reqRecord.contentType, /^multipart\/form-data;\s*boundary=/);
      assert.equal(reqRecord.files.length, 1);
      assert.equal(reqRecord.files[0].size, fileSize);
      assert.ok(
        reqRecord.firstChunkAt - startedAt < 450,
        `Expected upload to start streaming immediately without upfront stall, first chunk took ${(reqRecord.firstChunkAt - startedAt).toFixed(0)}ms`,
      );
      assert.ok(
        reqRecord.wireDurationMs >= 500,
        `Expected steady wire pacing >= 500ms without bursting, got ${reqRecord.wireDurationMs.toFixed(0)}ms`,
      );
      assert.ok(
        progress.byteTicks.length >= 3,
        `Expected incremental progress ticks >= 3, got ${progress.byteTicks.length}`,
      );
      assert.equal(progress.totalBytesAdded, fileSize);
      assert.deepEqual(progress.completedFiles, ['small-batch-sample.bin']);

      // Zero-byte file should not block on stream throttling
      const emptyProgress = createRecordingProgress();
      const emptyStart = performance.now();
      await uploadSmallBatch({
        baseUrl: server.baseUrl,
        items: [
          {
            fullPath: emptyPath,
            filename: 'empty.bin',
            relativePath: 'empty.bin',
            size: 0,
          },
        ],
        throttleBytesPerSec: 32 * 1024,
        progress: emptyProgress,
      });
      assert.ok(
        performance.now() - emptyStart < 300,
        'Expected zero-byte throttled upload to complete without blocking',
      );
      assert.equal(emptyProgress.totalBytesAdded, 0);
      assert.deepEqual(emptyProgress.completedFiles, ['empty.bin']);

      // AbortSignal cancellation should reject with AbortError and clean up limiter timers
      const limiter = createBandwidthLimiter(32 * 1024);
      const abortController = new AbortController();
      setTimeout(() => abortController.abort(), 40);
      await assert.rejects(
        uploadSmallBatch({
          baseUrl: server.baseUrl,
          items: [
            {
              fullPath: filePath,
              filename: 'small-batch-sample.bin',
              relativePath: 'small-batch-sample.bin',
              size: fileSize,
            },
          ],
          bandwidthLimiter: limiter,
          signal: abortController.signal,
          progress: createRecordingProgress(),
        }),
        (e) => e && (e.name === 'AbortError' || e.code === 'ABORT_ERR'),
      );
      assert.equal(limiter.getPendingCount(), 0);
      assert.equal(limiter.hasActiveTimer(), false);
    } finally {
      await server.close();
    }
  });

  it('streams throttled uploadPathsStreaming for single file and multi-file folder with rate-scaled batches', async () => {
    const server = await startMultipartRecorderServer();
    const singleFile = path.join(TEMP_DIR, 'streaming-single.bin');
    const singleSize = 256 * 1024;
    fs.writeFileSync(singleFile, Buffer.alloc(singleSize, 0x44));

    const folderDir = path.join(TEMP_DIR, 'throttled-folder');
    fs.mkdirSync(folderDir, { recursive: true });
    const folderFileSize = 150 * 1024; // 4 x 150 KiB = 600 KiB; at 256 KiB/s, scaled batchMaxBytes = 512 KiB => >= 2 batches
    const folderFiles = ['a.bin', 'b.bin', 'c.bin', 'd.bin'];
    for (const name of folderFiles) {
      fs.writeFileSync(
        path.join(folderDir, name),
        Buffer.alloc(folderFileSize, 0x66),
      );
    }

    try {
      // Single file
      const singleProgress = createRecordingProgress();
      const singleRes = await uploadPathsStreaming({
        baseUrl: server.baseUrl,
        inputPaths: [singleFile],
        throttleBytesPerSec: 256 * 1024,
        progress: singleProgress,
      });

      assert.equal(singleRes.success, true);
      assert.equal(singleRes.files.length, 1);
      assert.equal(server.requests.length, 1);
      assert.ok(
        server.requests[0].wireDurationMs >= 500,
        `Expected single-file wire duration >= 500ms, got ${server.requests[0].wireDurationMs.toFixed(0)}ms`,
      );
      assert.ok(
        singleProgress.byteTicks.length >= 3,
        `Expected incremental single-file ticks >= 3, got ${singleProgress.byteTicks.length}`,
      );
      assert.equal(singleProgress.totalBytesAdded, singleSize);
      assert.equal(singleProgress.completedFiles.length, 1);

      // Multi-file folder
      const folderStartIdx = server.requests.length;
      const folderProgress = createRecordingProgress();
      const folderStart = performance.now();
      const folderRes = await uploadPathsStreaming({
        baseUrl: server.baseUrl,
        inputPaths: [folderDir],
        throttleBytesPerSec: 256 * 1024,
        progress: folderProgress,
      });
      const folderElapsedMs = performance.now() - folderStart;

      const folderReqs = server.requests.slice(folderStartIdx);
      assert.equal(folderRes.success, true);
      assert.equal(folderRes.files.length, folderFiles.length);
      assert.ok(
        folderReqs.length >= 2,
        `Expected rate-scaled small batches to split folder into >= 2 requests, got ${folderReqs.length}`,
      );
      assert.ok(
        folderElapsedMs >= 1400,
        `Expected throttled folder upload >= 1400ms, took ${folderElapsedMs.toFixed(0)}ms`,
      );
      assert.ok(
        folderProgress.byteTicks.length >= 6,
        `Expected incremental folder ticks >= 6, got ${folderProgress.byteTicks.length}`,
      );
      assert.equal(
        folderProgress.totalBytesAdded,
        folderFileSize * folderFiles.length,
      );
      assert.equal(folderProgress.completedFiles.length, folderFiles.length);

      // AbortSignal cancellation during uploadPathsStreaming
      const abortController = new AbortController();
      setTimeout(() => abortController.abort(), 40);
      await assert.rejects(
        uploadPathsStreaming({
          baseUrl: server.baseUrl,
          inputPaths: [folderDir],
          throttleBytesPerSec: 32 * 1024,
          signal: abortController.signal,
          progress: createRecordingProgress(),
        }),
        (e) => e && (e.name === 'AbortError' || e.code === 'ABORT_ERR'),
      );
    } finally {
      await server.close();
    }
  });

  it('splits throttled uploadItems small batches and streams uploadStdin with incremental progress', async () => {
    const server = await startMultipartRecorderServer();
    const itemSize = 200 * 1024; // 3 x 200 KiB = 600 KiB; at 256 KiB/s, scaled batchMaxBytes = 512 KiB => 2 batches
    const items = [];
    for (let i = 0; i < 3; i += 1) {
      const filename = `item-${i}.bin`;
      const fullPath = path.join(TEMP_DIR, filename);
      fs.writeFileSync(fullPath, Buffer.alloc(itemSize, 0x20 + i));
      items.push({
        fullPath,
        filename,
        relativePath: filename,
        size: itemSize,
      });
    }

    try {
      // uploadItems batch splitting under throttle
      const itemsProgress = createRecordingProgress();
      const itemsRes = await uploadItems({
        baseUrl: server.baseUrl,
        items,
        throttleBytesPerSec: 256 * 1024,
        progress: itemsProgress,
      });

      assert.equal(itemsRes.success, true);
      assert.equal(itemsRes.files.length, 3);
      assert.equal(server.requests.length, 2);
      assert.equal(itemsProgress.totalBytesAdded, itemSize * 3);
      assert.equal(itemsProgress.completedFiles.length, 3);
      assert.ok(
        itemsProgress.byteTicks.length >= 6,
        `Expected incremental uploadItems ticks >= 6, got ${itemsProgress.byteTicks.length}`,
      );

      // uploadStdin streaming with incremental progress and steady pacing
      const stdinSize = 256 * 1024;
      const stdinProgress = createRecordingProgress();
      const stdinReqIdx = server.requests.length;
      const stdinRes = await uploadStdin({
        baseUrl: server.baseUrl,
        stdin: Readable.from([Buffer.alloc(stdinSize, 0x88)]),
        filename: 'pipe-sample.bin',
        throttleBytesPerSec: 256 * 1024,
        progress: stdinProgress,
      });

      assert.equal(stdinRes.success, true);
      assert.equal(server.requests.length, stdinReqIdx + 1);
      const stdinReq = server.requests[stdinReqIdx];
      assert.equal(stdinReq.files.length, 1);
      assert.equal(stdinReq.files[0].name, 'pipe-sample.bin');
      assert.equal(stdinReq.files[0].size, stdinSize);
      assert.ok(
        stdinReq.wireDurationMs >= 500,
        `Expected steady stdin wire pacing >= 500ms, got ${stdinReq.wireDurationMs.toFixed(0)}ms`,
      );
      assert.equal(stdinProgress.phase, 'Uploading');
      assert.ok(
        stdinProgress.byteTicks.length >= 3,
        `Expected incremental stdin upload ticks >= 3, got ${stdinProgress.byteTicks.length}`,
      );
      assert.equal(stdinProgress.totalBytesAdded, stdinSize);
      assert.deepEqual(stdinProgress.completedFiles, ['pipe-sample.bin']);

      // AbortSignal cancellation during throttled uploadStdin
      const abortController = new AbortController();
      setTimeout(() => abortController.abort(), 40);
      await assert.rejects(
        uploadStdin({
          baseUrl: server.baseUrl,
          stdin: Readable.from([Buffer.alloc(stdinSize, 0x99)]),
          filename: 'pipe-abort.bin',
          throttleBytesPerSec: 32 * 1024,
          signal: abortController.signal,
          progress: createRecordingProgress(),
        }),
        (e) => e && (e.name === 'AbortError' || e.code === 'ABORT_ERR'),
      );
    } finally {
      await server.close();
    }
  });

  it('scales parallel chunks when uploadPathsStreaming omits chunkSizeBytes and preserves explicit overrides', async () => {
    const filePath = path.join(TEMP_DIR, 'streaming-throttle-sample.bin');
    const fileSize = 256 * 1024; // 256 KiB
    fs.writeFileSync(filePath, Buffer.alloc(fileSize, 0x33));

    const rate = 256 * 1024; // 256 KiB/s
    const expectedScaledChunkSize = Math.max(64 * 1024, Math.floor(rate / 2));

    const createRecorderFetch = () => {
      const chunks = [];
      const fetchImpl = async (url, init) => {
        if (String(url).endsWith('/api/upload-parallel')) {
          const chunkIndex = Number(init.body.get('chunkIndex'));
          const totalChunks = Number(init.body.get('totalChunks'));
          const chunkSize = Number(init.body.get('chunkSize'));
          const blob = init.body.get('chunk');
          chunks.push({
            chunkIndex,
            totalChunks,
            chunkSize,
            payloadSize: blob.size,
          });
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              completed: chunks.length === totalChunks,
              file: {
                name: 'streaming-throttle-sample.bin',
                relativePath: 'streaming-throttle-sample.bin',
                size: fileSize,
              },
            }),
          };
        }
        return { ok: true, status: 200, json: async () => ({ success: true }) };
      };
      return { chunks, fetchImpl };
    };

    // Default path (chunkSizeBytes omitted): scales down to Math.max(64 KiB, Math.floor(rate / 2))
    const scaledRun = createRecorderFetch();
    await uploadPathsStreaming({
      baseUrl: 'http://127.0.0.1:5050',
      inputPaths: [filePath],
      cwd: TEMP_DIR,
      parallelThresholdBytes: 128 * 1024,
      throttleBytesPerSec: rate,
      fetchImpl: scaledRun.fetchImpl,
    });

    assert.equal(scaledRun.chunks.length, 2);
    for (const chunk of scaledRun.chunks) {
      assert.equal(chunk.chunkSize, expectedScaledChunkSize);
      assert.equal(chunk.payloadSize, expectedScaledChunkSize);
    }

    // Explicit chunkSizeBytes override: bypasses throttle downscaling
    const explicitChunkSize = 192 * 1024;
    const explicitRun = createRecorderFetch();
    await uploadPathsStreaming({
      baseUrl: 'http://127.0.0.1:5050',
      inputPaths: [filePath],
      cwd: TEMP_DIR,
      parallelThresholdBytes: 128 * 1024,
      chunkSizeBytes: explicitChunkSize,
      throttleBytesPerSec: rate,
      fetchImpl: explicitRun.fetchImpl,
    });

    assert.equal(explicitRun.chunks.length, 2);
    const byIndex = explicitRun.chunks
      .slice()
      .sort((a, b) => a.chunkIndex - b.chunkIndex);
    assert.equal(byIndex[0].chunkSize, explicitChunkSize);
    assert.equal(byIndex[0].payloadSize, explicitChunkSize);
    assert.equal(byIndex[1].chunkSize, explicitChunkSize);
    assert.equal(byIndex[1].payloadSize, fileSize - explicitChunkSize);
  });
});
