const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_ROOT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-range-preview-test-'));
const UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_UPLOADS_DIR = UPLOADS_DIR;
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { app, stateStore } = require('../index');

after(async () => {
  try { await stateStore?.writeQueue; } catch (_) {}
  try { fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true }); } catch (_) {}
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
          `bytes 0-${PREVIEW_MAX_BYTES - 1}/${largeSize}`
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
        assert.equal(res.status, 206, `${prefix} should clamp rangeEnd and return 206`);
        assert.equal(
          res.headers.get('content-range'),
          `bytes 0-${smallBuf.byteLength - 1}/${smallBuf.byteLength}`
        );
        const body = await res.text();
        assert.equal(body, smallText);
      }
    });
  });

  it('returns 416 with Content-Range: bytes */0 for ranged requests on 0-byte files, and 200 without Range', async () => {
    fs.writeFileSync(path.join(UPLOADS_DIR, 'empty-preview.txt'), Buffer.alloc(0));

    await withServer(async (baseUrl) => {
      for (const prefix of ['/api/files-raw', '/api/files']) {
        const rangedRes = await fetch(`${baseUrl}${prefix}/empty-preview.txt`, {
          headers: { Range: PREVIEW_RANGE },
        });
        assert.equal(rangedRes.status, 416, `${prefix} should return 416 on 0-byte ranged request`);
        assert.equal(rangedRes.headers.get('content-range'), 'bytes */0');

        const fullRes = await fetch(`${baseUrl}${prefix}/empty-preview.txt`);
        assert.equal(fullRes.status, 200, `${prefix} should return 200 on 0-byte non-ranged request`);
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
        `bytes 0-${PREVIEW_MAX_BYTES - 1}/${fullBuf.byteLength}`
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
