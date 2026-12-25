const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-range-preview-test-'),
);
const UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_UPLOADS_DIR = UPLOADS_DIR;
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { app, stateStore } = require('../index');
const { createFilesRouter } = require('../routes/files');
const { createShareLink } = require('../security/shareLinks');

after(async () => {
  try {
    await stateStore?.flush?.();
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

async function withServer(fn) {
  const testServer = http.createServer(app);
  await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));
  const { port } = testServer.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise((resolve) => testServer.close(resolve));
  }
}

describe('Bounded Range preview & EOF clamping in handleServeFile', () => {
  const PREVIEW_MAX_BYTES = 262144;
  const PREVIEW_RANGE = `bytes=0-${PREVIEW_MAX_BYTES - 1}`;

  it('serves 206 Partial Content capped at 262,144 bytes for large files on /api/files-raw/ and /api/files/', async () => {
    const largeSize = 600 * 1024;
    const largeBuf = Buffer.alloc(largeSize, 0x61); // 'a'
    fs.writeFileSync(path.join(UPLOADS_DIR, 'large-preview.log'), largeBuf);

    await withServer(async (baseUrl) => {
      for (const prefix of ['/api/files-raw', '/api/files']) {
        const res = await fetch(`${baseUrl}${prefix}/large-preview.log`, {
          headers: { Range: PREVIEW_RANGE },
        });
        assert.equal(res.status, 206, `${prefix} should return 206`);
        assert.equal(
          res.headers.get('content-range'),
          `bytes 0-${PREVIEW_MAX_BYTES - 1}/${largeSize}`,
        );
        const body = Buffer.from(await res.arrayBuffer());
        assert.equal(body.byteLength, PREVIEW_MAX_BYTES);
        assert.equal(body.compare(largeBuf.subarray(0, PREVIEW_MAX_BYTES)), 0);
      }
    });
  });

  it('clamps rangeEnd to EOF for small files when requested end exceeds file size', async () => {
    const smallText = 'Hello AirBridge bounded preview!\nLine 2.\n';
    const smallBuf = Buffer.from(smallText, 'utf8');
    fs.writeFileSync(path.join(UPLOADS_DIR, 'small-preview.txt'), smallBuf);

    await withServer(async (baseUrl) => {
      for (const prefix of ['/api/files-raw', '/api/files']) {
        const res = await fetch(`${baseUrl}${prefix}/small-preview.txt`, {
          headers: { Range: PREVIEW_RANGE },
        });
        assert.equal(
          res.status,
          206,
          `${prefix} should clamp rangeEnd and return 206`,
        );
        assert.equal(
          res.headers.get('content-range'),
          `bytes 0-${smallBuf.byteLength - 1}/${smallBuf.byteLength}`,
        );
        const body = await res.text();
        assert.equal(body, smallText);
      }
    });
  });

  it('returns 416 with Content-Range: bytes */0 for ranged requests on 0-byte files, and 200 without Range', async () => {
    fs.writeFileSync(
      path.join(UPLOADS_DIR, 'empty-preview.txt'),
      Buffer.alloc(0),
    );

    await withServer(async (baseUrl) => {
      for (const prefix of ['/api/files-raw', '/api/files']) {
        const rangedRes = await fetch(`${baseUrl}${prefix}/empty-preview.txt`, {
          headers: { Range: PREVIEW_RANGE },
        });
        assert.equal(
          rangedRes.status,
          416,
          `${prefix} should return 416 on 0-byte ranged request`,
        );
        assert.equal(rangedRes.headers.get('content-range'), 'bytes */0');

        const fullRes = await fetch(`${baseUrl}${prefix}/empty-preview.txt`);
        assert.equal(
          fullRes.status,
          200,
          `${prefix} should return 200 on 0-byte non-ranged request`,
        );
        assert.equal(await fullRes.text(), '');
      }
    });
  });

  it('returns 416 for out-of-range start offsets and inverted ranges', async () => {
    const sample = Buffer.from('0123456789', 'utf8'); // 10 bytes
    fs.writeFileSync(path.join(UPLOADS_DIR, 'ten-bytes.txt'), sample);

    await withServer(async (baseUrl) => {
      for (const prefix of ['/api/files-raw', '/api/files']) {
        // Start equal to fileSize
        const atEof = await fetch(`${baseUrl}${prefix}/ten-bytes.txt`, {
          headers: { Range: 'bytes=10-20' },
        });
        assert.equal(atEof.status, 416);
        assert.equal(atEof.headers.get('content-range'), 'bytes */10');

        // Start past fileSize
        const pastEof = await fetch(`${baseUrl}${prefix}/ten-bytes.txt`, {
          headers: { Range: 'bytes=50-100' },
        });
        assert.equal(pastEof.status, 416);
        assert.equal(pastEof.headers.get('content-range'), 'bytes */10');

        // Inverted range (start > end)
        const inverted = await fetch(`${baseUrl}${prefix}/ten-bytes.txt`, {
          headers: { Range: 'bytes=7-3' },
        });
        assert.equal(inverted.status, 416);
        assert.equal(inverted.headers.get('content-range'), 'bytes */10');
      }
    });
  });

  it('serves open-ended ranges cleanly and splits multi-byte UTF-8 without corruption when streamed', async () => {
    // Place a 4-byte emoji starting at byte 262,142 so byte 262,143 cuts it in half (2 of 4 bytes)
    const prefixBuf = Buffer.alloc(PREVIEW_MAX_BYTES - 2, 0x78); // 'x'
    const emojiBuf = Buffer.from('🚀', 'utf8'); // 4 bytes: F0 9F 9A 80
    const suffixBuf = Buffer.from('\ntrailing-line\n', 'utf8');
    const fullBuf = Buffer.concat([prefixBuf, emojiBuf, suffixBuf]);
    fs.writeFileSync(path.join(UPLOADS_DIR, 'utf8-boundary.txt'), fullBuf);

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/files-raw/utf8-boundary.txt`, {
        headers: { Range: PREVIEW_RANGE },
      });
      assert.equal(res.status, 206);
      assert.equal(
        res.headers.get('content-range'),
        `bytes 0-${PREVIEW_MAX_BYTES - 1}/${fullBuf.byteLength}`,
      );
      const bytes = new Uint8Array(await res.arrayBuffer());
      assert.equal(bytes.byteLength, PREVIEW_MAX_BYTES);

      // Streaming UTF-8 decode drops the incomplete 2-byte prefix of the emoji without U+FFFD
      const decoded = new TextDecoder('utf-8').decode(bytes, { stream: true });
      assert.equal(decoded.includes('\uFFFD'), false);
      assert.equal(decoded.length, PREVIEW_MAX_BYTES - 2);
    });
  });
});

describe('X-Content-SHA256 opt-in gating, persistent cache, upload seeding, and CORS', () => {
  const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

  it('skips blocking SHA-256 on cold GET, HEAD, and Range requests without X-Request-Content-SHA256: 1, and passively seeds on full GET', async () => {
    const content = Buffer.from(
      'AirBridge non-blocking default download payload\n'.repeat(100),
      'utf8',
    );
    const expectedHash = sha256(content);
    fs.writeFileSync(path.join(UPLOADS_DIR, 'sha-cold-default.bin'), content);

    await withServer(async (baseUrl) => {
      // Cold HEAD without opt-in header does not block or attach X-Content-SHA256
      const coldHead = await fetch(
        `${baseUrl}/api/files/sha-cold-default.bin`,
        { method: 'HEAD' },
      );
      assert.equal(coldHead.status, 200);
      assert.equal(coldHead.headers.get('x-content-sha256'), null);
      assert.equal(
        coldHead.headers.get('content-length'),
        String(content.byteLength),
      );

      // Cold HEAD EVEN WITH X-Request-Content-SHA256: 1 must never block or compute SHA-256
      const coldOptInHead = await fetch(
        `${baseUrl}/api/files/sha-cold-default.bin`,
        {
          method: 'HEAD',
          headers: { 'X-Request-Content-SHA256': '1' },
        },
      );
      assert.equal(coldOptInHead.status, 200);
      assert.equal(coldOptInHead.headers.get('x-content-sha256'), null);

      // Cold Range without opt-in header streams immediately without X-Content-SHA256
      const coldRange = await fetch(
        `${baseUrl}/api/files-ranged/sha-cold-default.bin`,
        {
          headers: { Range: 'bytes=0-127' },
        },
      );
      assert.equal(coldRange.status, 206);
      assert.equal(coldRange.headers.get('x-content-sha256'), null);
      const slice = Buffer.from(await coldRange.arrayBuffer());
      assert.equal(slice.compare(content.subarray(0, 128)), 0);

      // Cold full GET without opt-in header streams immediately without X-Content-SHA256,
      // and passively hashes the stream to warm the cache for subsequent requests
      const coldGet = await fetch(`${baseUrl}/api/files/sha-cold-default.bin`);
      assert.equal(coldGet.status, 200);
      assert.equal(coldGet.headers.get('x-content-sha256'), null);
      const body = Buffer.from(await coldGet.arrayBuffer());
      assert.equal(body.compare(content), 0);

      // Allow the post-stream async stat check to finish seeding the cache
      await new Promise((resolve) => setTimeout(resolve, 40));

      // Subsequent HEAD and Range requests without opt-in header now receive the cached X-Content-SHA256
      const warmHead = await fetch(
        `${baseUrl}/api/files/sha-cold-default.bin`,
        { method: 'HEAD' },
      );
      assert.equal(warmHead.status, 200);
      assert.equal(warmHead.headers.get('x-content-sha256'), expectedHash);

      const warmRange = await fetch(
        `${baseUrl}/api/files-ranged/sha-cold-default.bin`,
        {
          headers: { Range: 'bytes=0-127' },
        },
      );
      assert.equal(warmRange.status, 206);
      assert.equal(warmRange.headers.get('x-content-sha256'), expectedHash);
    });
  });

  it('computes and returns X-Content-SHA256 on opt-in GET and Range requests for /api/files/ and /api/files-ranged/', async () => {
    const content = Buffer.from(
      'AirBridge SHA-256 opt-in verification payload\n'.repeat(100),
      'utf8',
    );
    const expectedHash = sha256(content);
    fs.writeFileSync(path.join(UPLOADS_DIR, 'sha-sample.bin'), content);

    await withServer(async (baseUrl) => {
      for (const prefix of ['/api/files', '/api/files-ranged']) {
        // Opt-in ranged GET (206) computes and returns full-file SHA-256
        const rangeRes = await fetch(`${baseUrl}${prefix}/sha-sample.bin`, {
          headers: {
            Range: 'bytes=0-127',
            'X-Request-Content-SHA256': '1',
          },
        });
        assert.equal(rangeRes.status, 206);
        assert.equal(rangeRes.headers.get('x-content-sha256'), expectedHash);
        const slice = Buffer.from(await rangeRes.arrayBuffer());
        assert.equal(slice.byteLength, 128);
        assert.equal(slice.compare(content.subarray(0, 128)), 0);

        // Opt-in full GET
        const getRes = await fetch(`${baseUrl}${prefix}/sha-sample.bin`, {
          headers: { 'X-Request-Content-SHA256': '1' },
        });
        assert.equal(getRes.status, 200);
        assert.equal(getRes.headers.get('x-content-sha256'), expectedHash);
        const body = Buffer.from(await getRes.arrayBuffer());
        assert.equal(body.compare(content), 0);

        // Warm HEAD and ranged HEAD now return cached X-Content-SHA256 without recomputing
        const headRes = await fetch(`${baseUrl}${prefix}/sha-sample.bin`, {
          method: 'HEAD',
        });
        assert.equal(headRes.status, 200);
        assert.equal(headRes.headers.get('x-content-sha256'), expectedHash);
        assert.equal(
          headRes.headers.get('content-length'),
          String(content.byteLength),
        );

        const rangeHeadRes = await fetch(`${baseUrl}${prefix}/sha-sample.bin`, {
          method: 'HEAD',
          headers: { Range: 'bytes=0-127' },
        });
        assert.equal(rangeHeadRes.status, 206);
        assert.equal(
          rangeHeadRes.headers.get('x-content-sha256'),
          expectedHash,
        );
      }
    });
  });

  it('never blocks share-link GET or HEAD downloads on SHA-256 even when X-Request-Content-SHA256: 1 is sent', async () => {
    const content = Buffer.from(
      'AirBridge share-link non-blocking payload\n'.repeat(50),
      'utf8',
    );
    const expectedHash = sha256(content);
    fs.writeFileSync(path.join(UPLOADS_DIR, 'sha-share-cold.bin'), content);

    const created = createShareLink({
      relPath: 'sha-share-cold.bin',
      name: 'sha-share-cold.bin',
      isDirectory: false,
      ttlMs: 60 * 60 * 1000,
    });

    await withServer(async (baseUrl) => {
      const shareRange = await fetch(
        `${baseUrl}/api/share/${created.token}/download`,
        {
          headers: {
            Range: 'bytes=0-63',
            'X-Request-Content-SHA256': '1',
          },
        },
      );
      assert.equal(shareRange.status, 206);
      assert.equal(shareRange.headers.get('x-content-sha256'), null);

      const shareHead = await fetch(
        `${baseUrl}/api/share/${created.token}/download`,
        {
          method: 'HEAD',
          headers: { 'X-Request-Content-SHA256': '1' },
        },
      );
      assert.equal(shareHead.status, 200);
      assert.equal(shareHead.headers.get('x-content-sha256'), null);

      // Once warmed via opt-in /api/files/ download, share link serves the cached header for free
      const warmRes = await fetch(`${baseUrl}/api/files/sha-share-cold.bin`, {
        headers: {
          Range: 'bytes=0-63',
          'X-Request-Content-SHA256': '1',
        },
      });
      assert.equal(warmRes.status, 206);
      assert.equal(warmRes.headers.get('x-content-sha256'), expectedHash);

      const warmShareHead = await fetch(
        `${baseUrl}/api/share/${created.token}/download`,
        {
          method: 'HEAD',
        },
      );
      assert.equal(warmShareHead.status, 200);
      assert.equal(warmShareHead.headers.get('x-content-sha256'), expectedHash);
    });
  });

  it('handles 0-byte files with the empty SHA-256 digest on opt-in GET and warm HEAD', async () => {
    const emptyHash = sha256(Buffer.alloc(0));
    fs.writeFileSync(path.join(UPLOADS_DIR, 'sha-empty.bin'), Buffer.alloc(0));

    await withServer(async (baseUrl) => {
      const getRes = await fetch(`${baseUrl}/api/files/sha-empty.bin`, {
        headers: { 'X-Request-Content-SHA256': '1' },
      });
      assert.equal(getRes.status, 200);
      assert.equal(getRes.headers.get('x-content-sha256'), emptyHash);
      assert.equal((await getRes.arrayBuffer()).byteLength, 0);

      const headRes = await fetch(`${baseUrl}/api/files/sha-empty.bin`, {
        method: 'HEAD',
      });
      assert.equal(headRes.status, 200);
      assert.equal(headRes.headers.get('x-content-sha256'), emptyHash);
    });
  });

  it('invalidates both in-memory and persisted SHA-256 digests when file size or mtimeMs changes', async () => {
    const filePath = path.join(UPLOADS_DIR, 'sha-mutable.txt');
    const v1 = Buffer.from('version-1-payload', 'utf8');
    const v2 = Buffer.from('version-2-updated-payload', 'utf8');
    const v3 = Buffer.from('version-3-same-len-payld!', 'utf8'); // same length as v2
    assert.equal(v2.byteLength, v3.byteLength);

    fs.writeFileSync(filePath, v1);

    await withServer(async (baseUrl) => {
      const res1 = await fetch(`${baseUrl}/api/files/sha-mutable.txt`, {
        headers: { 'X-Request-Content-SHA256': '1' },
      });
      assert.equal(res1.status, 200);
      assert.equal(res1.headers.get('x-content-sha256'), sha256(v1));
      await stateStore.flush();

      // Edit with different size -> non-opt-in HEAD must invalidate stale entry and omit header
      fs.writeFileSync(filePath, v2);
      const staleHead = await fetch(`${baseUrl}/api/files/sha-mutable.txt`, {
        method: 'HEAD',
      });
      assert.equal(staleHead.status, 200);
      assert.equal(staleHead.headers.get('x-content-sha256'), null);

      const res2 = await fetch(`${baseUrl}/api/files/sha-mutable.txt`, {
        headers: { 'X-Request-Content-SHA256': '1' },
      });
      assert.equal(res2.status, 200);
      assert.equal(res2.headers.get('x-content-sha256'), sha256(v2));

      // Edit with same size and bumped mtimeMs -> must invalidate and recompute on opt-in
      fs.writeFileSync(filePath, v3);
      const future = new Date(Date.now() + 5000);
      fs.utimesSync(filePath, future, future);
      const staleHead2 = await fetch(`${baseUrl}/api/files/sha-mutable.txt`, {
        method: 'HEAD',
      });
      assert.equal(staleHead2.status, 200);
      assert.equal(staleHead2.headers.get('x-content-sha256'), null);

      const res3 = await fetch(`${baseUrl}/api/files/sha-mutable.txt`, {
        headers: { 'X-Request-Content-SHA256': '1' },
      });
      assert.equal(res3.status, 200);
      assert.equal(res3.headers.get('x-content-sha256'), sha256(v3));
    });
  });

  it('seeds persistent digest cache on batch and parallel uploads so digests survive server restarts without re-hashing', async () => {
    const batchPayload = Buffer.from(
      'batch-uploaded-verified-payload-content',
      'utf8',
    );
    const batchHash = sha256(batchPayload);
    const parallelPayload = Buffer.from(
      'parallel-uploaded-verified-payload-content',
      'utf8',
    );
    const parallelHash = sha256(parallelPayload);

    await withServer(async (baseUrl) => {
      // 1. Batch upload with verified SHA-256
      const batchForm = new FormData();
      batchForm.append('files', new Blob([batchPayload]), 'batch-seeded.bin');
      batchForm.append('expectedSha256s', JSON.stringify([batchHash]));
      const batchRes = await fetch(`${baseUrl}/api/upload`, {
        method: 'POST',
        body: batchForm,
      });
      assert.equal(batchRes.status, 200);

      // Immediately warm on HEAD without opt-in header
      const batchHead = await fetch(`${baseUrl}/api/files/batch-seeded.bin`, {
        method: 'HEAD',
      });
      assert.equal(batchHead.status, 200);
      assert.equal(batchHead.headers.get('x-content-sha256'), batchHash);

      // 2. Parallel upload with verified SHA-256
      const parallelForm = new FormData();
      parallelForm.append('fileId', `parallel-seed-${Date.now()}`);
      parallelForm.append('chunkIndex', '0');
      parallelForm.append('totalChunks', '1');
      parallelForm.append('chunkSize', String(parallelPayload.byteLength));
      parallelForm.append('fileSize', String(parallelPayload.byteLength));
      parallelForm.append('filename', 'parallel-seeded.bin');
      parallelForm.append('expectedSha256', parallelHash);
      parallelForm.append('chunk', new Blob([parallelPayload]), 'chunk-0');
      const chunkRes = await fetch(`${baseUrl}/api/upload-parallel`, {
        method: 'POST',
        body: parallelForm,
      });
      assert.equal(chunkRes.status, 200);

      const parallelHead = await fetch(
        `${baseUrl}/api/files/parallel-seeded.bin`,
        { method: 'HEAD' },
      );
      assert.equal(parallelHead.status, 200);
      assert.equal(parallelHead.headers.get('x-content-sha256'), parallelHash);
    });

    // Flush persisted digest cache to disk, then spin up a brand new filesRouter instance
    // reading from the same AIRBRIDGE_DATA_DIR to simulate a full server restart.
    await stateStore.flush();

    const express = require('express');
    const restartedApp = express();
    const restartedRouter = createFilesRouter({
      UPLOADS_DIR,
      CHUNKS_TEMP_DIR: path.join(TEST_ROOT_DIR, 'chunks-restarted'),
      upload: {
        array: () => (_req, _res, next) => next(),
        single: () => (_req, _res, next) => next(),
      },
      chunkUpload: { single: () => (_req, _res, next) => next() },
      broadcastFilesUploaded: () => {},
      broadcast: () => {},
      isMac: process.platform === 'darwin',
      isWindows: process.platform === 'win32',
      stateStore,
    });
    restartedApp.use('/api', restartedRouter);

    const restartedServer = http.createServer(restartedApp);
    await new Promise((resolve) =>
      restartedServer.listen(0, '127.0.0.1', resolve),
    );
    const { port } = restartedServer.address();
    const restartedBaseUrl = `http://127.0.0.1:${port}`;
    try {
      // HEAD never hashes on miss, so receiving X-Content-SHA256 proves hydration from persistent cache
      const restartedBatchHead = await fetch(
        `${restartedBaseUrl}/api/files/batch-seeded.bin`,
        { method: 'HEAD' },
      );
      assert.equal(restartedBatchHead.status, 200);
      assert.equal(
        restartedBatchHead.headers.get('x-content-sha256'),
        batchHash,
      );

      const restartedParallelHead = await fetch(
        `${restartedBaseUrl}/api/files/parallel-seeded.bin`,
        { method: 'HEAD' },
      );
      assert.equal(restartedParallelHead.status, 200);
      assert.equal(
        restartedParallelHead.headers.get('x-content-sha256'),
        parallelHash,
      );
    } finally {
      await restartedRouter.flushDigestCache();
      await new Promise((resolve) => restartedServer.close(resolve));
    }
  });

  it('excludes X-Content-SHA256 from inline preview responses on /api/files-raw/', async () => {
    const previewContent = Buffer.from('inline preview content', 'utf8');
    fs.writeFileSync(path.join(UPLOADS_DIR, 'sha-preview.txt'), previewContent);

    await withServer(async (baseUrl) => {
      const getRes = await fetch(`${baseUrl}/api/files-raw/sha-preview.txt`, {
        headers: { 'X-Request-Content-SHA256': '1' },
      });
      assert.equal(getRes.status, 200);
      assert.equal(getRes.headers.get('x-content-sha256'), null);

      const headRes = await fetch(`${baseUrl}/api/files-raw/sha-preview.txt`, {
        method: 'HEAD',
      });
      assert.equal(headRes.status, 200);
      assert.equal(headRes.headers.get('x-content-sha256'), null);
    });
  });

  it('exposes X-Content-SHA256 and Content-Range and allows X-Request-Content-SHA256 via CORS', async () => {
    const content = Buffer.from('cors-exposed-header-test', 'utf8');
    fs.writeFileSync(path.join(UPLOADS_DIR, 'sha-cors.txt'), content);

    await withServer(async (baseUrl) => {
      const preflightRes = await fetch(
        `${baseUrl}/api/files-ranged/sha-cors.txt`,
        {
          method: 'OPTIONS',
          headers: {
            Origin: baseUrl,
            'Access-Control-Request-Method': 'GET',
            'Access-Control-Request-Headers': 'Range, X-Request-Content-SHA256',
          },
        },
      );
      assert.equal(preflightRes.status, 204);
      const allowed = (
        preflightRes.headers.get('access-control-allow-headers') || ''
      )
        .split(',')
        .map((h) => h.trim().toLowerCase());
      assert.ok(
        allowed.includes('x-request-content-sha256'),
        `Expected X-Request-Content-SHA256 in ${allowed}`,
      );
      assert.ok(allowed.includes('range'), `Expected Range in ${allowed}`);

      const res = await fetch(`${baseUrl}/api/files/sha-cors.txt`, {
        headers: {
          Origin: baseUrl,
          'X-Request-Content-SHA256': '1',
        },
      });
      assert.equal(res.status, 200);
      const exposed = (res.headers.get('access-control-expose-headers') || '')
        .split(',')
        .map((h) => h.trim().toLowerCase());
      assert.ok(
        exposed.includes('content-range'),
        `Expected Content-Range in ${exposed}`,
      );
      assert.ok(
        exposed.includes('x-content-sha256'),
        `Expected X-Content-SHA256 in ${exposed}`,
      );
    });
  });

  it('serves PDFs inline without sandbox CSP while keeping SVG sandboxed as attachment', async () => {
    fs.writeFileSync(
      path.join(UPLOADS_DIR, 'preview-doc.pdf'),
      Buffer.from('%PDF-1.4\n%%EOF\n', 'utf8'),
    );
    fs.writeFileSync(
      path.join(UPLOADS_DIR, 'preview-vec.svg'),
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8'),
    );

    await withServer(async (baseUrl) => {
      const pdfRes = await fetch(`${baseUrl}/api/files-raw/preview-doc.pdf`);
      assert.equal(pdfRes.status, 200);
      assert.match(
        pdfRes.headers.get('content-type') || '',
        /application\/pdf/i,
      );
      assert.match(
        pdfRes.headers.get('content-disposition') || '',
        /^inline;/i,
      );
      const pdfCsp = pdfRes.headers.get('content-security-policy') || '';
      assert.ok(
        !pdfCsp.includes('sandbox'),
        `PDF CSP must not sandbox: ${pdfCsp}`,
      );
      assert.ok(
        pdfCsp.includes("object-src 'self'"),
        `PDF CSP must allow object-src 'self': ${pdfCsp}`,
      );
      assert.ok(
        pdfCsp.includes("frame-ancestors 'self'"),
        `PDF CSP must allow frame-ancestors 'self': ${pdfCsp}`,
      );

      const svgRes = await fetch(`${baseUrl}/api/files-raw/preview-vec.svg`);
      assert.equal(svgRes.status, 200);
      assert.match(
        svgRes.headers.get('content-disposition') || '',
        /^attachment;/i,
      );
      assert.ok(
        (svgRes.headers.get('content-security-policy') || '').includes(
          'sandbox',
        ),
      );
    });
  });
});
