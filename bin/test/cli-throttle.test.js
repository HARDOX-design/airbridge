'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

const { parseArgs, getHelpText } = require('../lib/args');
const { uploadFileParallel, uploadPathsStreaming } = require('../lib/upload');
const { downloadTargets } = require('../lib/receive');
const { runCli } = require('../airbridge');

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
