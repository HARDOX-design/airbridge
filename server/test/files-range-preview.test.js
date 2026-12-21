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

after(async () => {
  try {
    await stateStore?.writeQueue;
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

describe('X-Content-SHA256 download header, caching, and CORS exposure', () => {
  const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

  it('sets X-Content-SHA256 on GET, HEAD, and ranged 206 responses for /api/files/ and /api/files-ranged/', async () => {
    const content = Buffer.from(
      'AirBridge SHA-256 download integrity verification payload\n'.repeat(100),
      'utf8',
    );
    const expectedHash = sha256(content);
    fs.writeFileSync(path.join(UPLOADS_DIR, 'sha-sample.bin'), content);

    await withServer(async (baseUrl) => {
      for (const prefix of ['/api/files', '/api/files-ranged']) {
        // Full GET
        const getRes = await fetch(`${baseUrl}${prefix}/sha-sample.bin`);
        assert.equal(getRes.status, 200);
        assert.equal(getRes.headers.get('x-content-sha256'), expectedHash);
        const body = Buffer.from(await getRes.arrayBuffer());
        assert.equal(body.compare(content), 0);

        // Full HEAD
        const headRes = await fetch(`${baseUrl}${prefix}/sha-sample.bin`, {
          method: 'HEAD',
        });
        assert.equal(headRes.status, 200);
        assert.equal(headRes.headers.get('x-content-sha256'), expectedHash);
        assert.equal(
          headRes.headers.get('content-length'),
          String(content.byteLength),
        );

        // Ranged GET (206) still reports full-file SHA-256
        const rangeRes = await fetch(`${baseUrl}${prefix}/sha-sample.bin`, {
          headers: { Range: 'bytes=0-127' },
        });
        assert.equal(rangeRes.status, 206);
        assert.equal(rangeRes.headers.get('x-content-sha256'), expectedHash);
        const slice = Buffer.from(await rangeRes.arrayBuffer());
        assert.equal(slice.byteLength, 128);
        assert.equal(slice.compare(content.subarray(0, 128)), 0);

        // Ranged HEAD (206)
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

  it('handles 0-byte files with the empty SHA-256 digest on GET and HEAD', async () => {
    const emptyHash = sha256(Buffer.alloc(0));
    fs.writeFileSync(path.join(UPLOADS_DIR, 'sha-empty.bin'), Buffer.alloc(0));

    await withServer(async (baseUrl) => {
      const getRes = await fetch(`${baseUrl}/api/files/sha-empty.bin`);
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

  it('invalidates cached SHA-256 digest when file contents are edited', async () => {
    const filePath = path.join(UPLOADS_DIR, 'sha-mutable.txt');
    const v1 = Buffer.from('version-1-payload', 'utf8');
    const v2 = Buffer.from('version-2-updated-payload', 'utf8');
    const v3 = Buffer.from('version-3-same-len-payld!', 'utf8'); // same length as v2
    assert.equal(v2.byteLength, v3.byteLength);

    fs.writeFileSync(filePath, v1);

    await withServer(async (baseUrl) => {
      const res1 = await fetch(`${baseUrl}/api/files/sha-mutable.txt`);
      assert.equal(res1.status, 200);
      assert.equal(res1.headers.get('x-content-sha256'), sha256(v1));

      // Edit with different size
      fs.writeFileSync(filePath, v2);
      const res2 = await fetch(`${baseUrl}/api/files/sha-mutable.txt`);
      assert.equal(res2.status, 200);
      assert.equal(res2.headers.get('x-content-sha256'), sha256(v2));

      // Edit with same size and bumped mtimeMs
      fs.writeFileSync(filePath, v3);
      const future = new Date(Date.now() + 5000);
      fs.utimesSync(filePath, future, future);
      const res3 = await fetch(`${baseUrl}/api/files/sha-mutable.txt`);
      assert.equal(res3.status, 200);
      assert.equal(res3.headers.get('x-content-sha256'), sha256(v3));
    });
  });

  it('excludes X-Content-SHA256 from inline preview responses on /api/files-raw/', async () => {
    const previewContent = Buffer.from('inline preview content', 'utf8');
    fs.writeFileSync(path.join(UPLOADS_DIR, 'sha-preview.txt'), previewContent);

    await withServer(async (baseUrl) => {
      const getRes = await fetch(`${baseUrl}/api/files-raw/sha-preview.txt`);
      assert.equal(getRes.status, 200);
      assert.equal(getRes.headers.get('x-content-sha256'), null);

      const headRes = await fetch(`${baseUrl}/api/files-raw/sha-preview.txt`, {
        method: 'HEAD',
      });
      assert.equal(headRes.status, 200);
      assert.equal(headRes.headers.get('x-content-sha256'), null);
    });
  });

  it('exposes X-Content-SHA256 and Content-Range via CORS Access-Control-Expose-Headers', async () => {
    const content = Buffer.from('cors-exposed-header-test', 'utf8');
    fs.writeFileSync(path.join(UPLOADS_DIR, 'sha-cors.txt'), content);

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/files/sha-cors.txt`, {
        headers: { Origin: baseUrl },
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
});
