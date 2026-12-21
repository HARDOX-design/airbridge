const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-thumbnails-test-'),
);
const UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
const OUTSIDE_DIR = path.join(TEST_ROOT_DIR, 'outside');
fs.mkdirSync(UPLOADS_DIR, { recursive: true });
fs.mkdirSync(OUTSIDE_DIR, { recursive: true });

process.env.AIRBRIDGE_UPLOADS_DIR = UPLOADS_DIR;
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const { app, stateStore } = require('../index');
const { issueDeviceToken } = require('../middleware/auth');
const {
  extractExifThumbnailFromBuffer,
  extractExifThumbnailFromFile,
  createThumbnailService,
  normalizeThumbnailWidth,
} = require('../lib/thumbnails');

after(async () => {
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

function peerHeaders(deviceId) {
  return {
    'X-AirBridge-Simulated-Peer': '1',
    'X-AirBridge-Device-Token': issueDeviceToken(deviceId),
  };
}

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

/**
 * Builds a minimal valid JPEG payload (SOI + APP0 + body + EOI) of the requested size.
 */
function buildMinimalJpeg(bodyBytes = 256, fillByte = 0x42) {
  const header = Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
    0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
  ]);
  const sos = Buffer.from([
    0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00,
  ]);
  const body = Buffer.alloc(bodyBytes, fillByte);
  const eoi = Buffer.from([0xff, 0xd9]);
  return Buffer.concat([header, sos, body, eoi]);
}

/**
 * Builds a synthetic camera JPEG containing an EXIF APP1 segment with an embedded JPEG thumbnail.
 */
function buildJpegWithExifThumbnail({
  littleEndian = true,
  thumbBuffer = buildMinimalJpeg(512, 0x33),
  includeApp0BeforeApp1 = true,
  extraPrimaryBodyBytes = 4096,
} = {}) {
  const writeU16 = (buf, offset, val) =>
    littleEndian
      ? buf.writeUInt16LE(val, offset)
      : buf.writeUInt16BE(val, offset);
  const writeU32 = (buf, offset, val) =>
    littleEndian
      ? buf.writeUInt32LE(val, offset)
      : buf.writeUInt32BE(val, offset);

  // TIFF layout:
  // 0..7:   TIFF header ('II'/'MM', 42, ifd0Offset = 8)
  // 8..25:  IFD0 (1 entry: Orientation=1, nextIfdOffset = 26)
  // 26..55: IFD1 (2 entries: 0x0201 JPEGInterchangeFormat, 0x0202 JPEGInterchangeFormatLength, nextIfdOffset = 0)
  // 56..:   embedded JPEG thumbnail bytes
  const ifd0Offset = 8;
  const ifd1Offset = 26;
  const thumbOffset = 56;
  const tiffBuf = Buffer.alloc(thumbOffset + thumbBuffer.length);

  tiffBuf[0] = littleEndian ? 0x49 : 0x4d;
  tiffBuf[1] = littleEndian ? 0x49 : 0x4d;
  writeU16(tiffBuf, 2, 42);
  writeU32(tiffBuf, 4, ifd0Offset);

  // IFD0: 1 entry (12 bytes) + 4-byte next IFD offset
  writeU16(tiffBuf, ifd0Offset, 1);
  writeU16(tiffBuf, ifd0Offset + 2, 0x0112); // Orientation
  writeU16(tiffBuf, ifd0Offset + 4, 3); // SHORT
  writeU32(tiffBuf, ifd0Offset + 6, 1);
  writeU16(tiffBuf, ifd0Offset + 10, 1);
  writeU32(tiffBuf, ifd0Offset + 14, ifd1Offset);

  // IFD1: 2 entries + 4-byte next IFD offset (0)
  writeU16(tiffBuf, ifd1Offset, 2);
  // Entry 0: JPEGInterchangeFormat (0x0201), LONG (4)
  writeU16(tiffBuf, ifd1Offset + 2, 0x0201);
  writeU16(tiffBuf, ifd1Offset + 4, 4);
  writeU32(tiffBuf, ifd1Offset + 6, 1);
  writeU32(tiffBuf, ifd1Offset + 10, thumbOffset);
  // Entry 1: JPEGInterchangeFormatLength (0x0202), LONG (4)
  writeU16(tiffBuf, ifd1Offset + 14, 0x0202);
  writeU16(tiffBuf, ifd1Offset + 16, 4);
  writeU32(tiffBuf, ifd1Offset + 18, 1);
  writeU32(tiffBuf, ifd1Offset + 22, thumbBuffer.length);
  // Next IFD = 0
  writeU32(tiffBuf, ifd1Offset + 26, 0);

  thumbBuffer.copy(tiffBuf, thumbOffset);

  const exifPrefix = Buffer.from([0x45, 0x78, 0x69, 0x66, 0x00, 0x00]); // "Exif\0\0"
  const app1Payload = Buffer.concat([exifPrefix, tiffBuf]);
  const app1Header = Buffer.alloc(4);
  app1Header[0] = 0xff;
  app1Header[1] = 0xe1;
  app1Header.writeUInt16BE(app1Payload.length + 2, 2);

  const parts = [Buffer.from([0xff, 0xd8])];
  if (includeApp0BeforeApp1) {
    parts.push(
      Buffer.from([
        0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00,
        0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
      ]),
    );
  }
  parts.push(app1Header, app1Payload);
  parts.push(
    Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00]),
  );
  parts.push(Buffer.alloc(extraPrimaryBodyBytes, 0x7f));
  parts.push(Buffer.from([0xff, 0xd9]));

  return Buffer.concat(parts);
}

describe('EXIF APP1 thumbnail extractor (pure JS)', () => {
  it('extracts valid embedded JPEG thumbnails from little-endian (II) and big-endian (MM) EXIF headers', () => {
    const expectedThumbLE = buildMinimalJpeg(320, 0x55);
    const jpegLE = buildJpegWithExifThumbnail({
      littleEndian: true,
      thumbBuffer: expectedThumbLE,
    });
    const extractedLE = extractExifThumbnailFromBuffer(jpegLE);
    assert.ok(Buffer.isBuffer(extractedLE));
    assert.equal(extractedLE.compare(expectedThumbLE), 0);

    const expectedThumbBE = buildMinimalJpeg(410, 0x66);
    const jpegBE = buildJpegWithExifThumbnail({
      littleEndian: false,
      thumbBuffer: expectedThumbBE,
      includeApp0BeforeApp1: false,
    });
    const extractedBE = extractExifThumbnailFromBuffer(jpegBE);
    assert.ok(Buffer.isBuffer(extractedBE));
    assert.equal(extractedBE.compare(expectedThumbBE), 0);
  });

  it('safely returns null on malformed EXIF headers, circular IFDs, and oversized offsets/lengths', () => {
    // Non-JPEG / empty
    assert.equal(extractExifThumbnailFromBuffer(Buffer.alloc(0)), null);
    assert.equal(
      extractExifThumbnailFromBuffer(
        Buffer.from('\x89PNG\r\n\x1a\n' + '0'.repeat(64)),
      ),
      null,
    );

    // Truncated APP1 segment
    assert.equal(
      extractExifThumbnailFromBuffer(
        Buffer.from([
          0xff, 0xd8, 0xff, 0xe1, 0x00, 0x40, 0x45, 0x78, 0x69, 0x66, 0x00,
          0x00, 0x49, 0x49,
        ]),
      ),
      null,
    );

    // Bad TIFF magic (not 42)
    const badMagic = buildJpegWithExifThumbnail({ littleEndian: true });
    const exifIdx = badMagic.indexOf(Buffer.from('Exif\0\0'));
    badMagic.writeUInt16LE(99, exifIdx + 6 + 2);
    assert.equal(extractExifThumbnailFromBuffer(badMagic), null);

    // Circular IFD pointer (IFD0 nextIfdOffset points back to IFD0 = 8)
    const circularIfd = buildJpegWithExifThumbnail({ littleEndian: true });
    const circExifIdx = circularIfd.indexOf(Buffer.from('Exif\0\0'));
    circularIfd.writeUInt32LE(8, circExifIdx + 6 + 8 + 14);
    assert.equal(extractExifThumbnailFromBuffer(circularIfd), null);

    // Oversized thumbnail length exceeding TIFF segment
    const oversizedLen = buildJpegWithExifThumbnail({ littleEndian: true });
    const ovExifIdx = oversizedLen.indexOf(Buffer.from('Exif\0\0'));
    oversizedLen.writeUInt32LE(0x0fffffff, ovExifIdx + 6 + 26 + 22);
    assert.equal(extractExifThumbnailFromBuffer(oversizedLen), null);

    // Non-JPEG bytes at thumbnail offset (missing 0xFF 0xD8 SOI)
    const badThumbPayload = buildJpegWithExifThumbnail({
      littleEndian: true,
      thumbBuffer: Buffer.alloc(200, 0xaa),
    });
    assert.equal(extractExifThumbnailFromBuffer(badThumbPayload), null);

    // Segment length < 2 (invalid JPEG segment)
    assert.equal(
      extractExifThumbnailFromBuffer(
        Buffer.from([
          0xff, 0xd8, 0xff, 0xe1, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00,
          0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
          0x00, 0x00,
        ]),
      ),
      null,
    );
  });

  it('reads only the initial 64 KB header of large JPEG files', async () => {
    const thumb = buildMinimalJpeg(400, 0x22);
    const largeJpeg = buildJpegWithExifThumbnail({
      thumbBuffer: thumb,
      extraPrimaryBodyBytes: 2 * 1024 * 1024, // 2 MB body
    });
    const filePath = path.join(UPLOADS_DIR, 'camera-large-header-test.jpg');
    await fs.promises.writeFile(filePath, largeJpeg);

    const extracted = await extractExifThumbnailFromFile(filePath, {
      vaultRoot: UPLOADS_DIR,
    });
    assert.ok(Buffer.isBuffer(extracted));
    assert.equal(extracted.compare(thumb), 0);
  });
});

describe('Thumbnail service: OS fallback, bounded concurrency, LRU cache & invalidation', () => {
  it('serves EXIF thumbnail without spawning any OS subprocess even when isMac is true', async () => {
    let execCalls = 0;
    const service = createThumbnailService({
      isMac: true,
      isWindows: false,
      execFileImpl: () => {
        execCalls++;
        throw new Error(
          'Should not spawn subprocess when EXIF thumbnail exists',
        );
      },
    });

    const thumb = buildMinimalJpeg(300, 0x77);
    const filePath = path.join(UPLOADS_DIR, 'exif-no-spawn.jpg');
    await fs.promises.writeFile(
      filePath,
      buildJpegWithExifThumbnail({ thumbBuffer: thumb }),
    );
    const stat = await fs.promises.stat(filePath);

    const res = await service.getThumbnail({
      filePath,
      vaultRoot: UPLOADS_DIR,
      stat,
      width: 300,
    });
    assert.ok(res && res.buffer);
    assert.equal(res.source, 'exif');
    assert.equal(res.buffer.compare(thumb), 0);
    assert.equal(execCalls, 0);
  });

  it('invokes macOS sips via execFile with -- separator, bounds concurrency, and cleans up temp files', async () => {
    let activeCalls = 0;
    let peakConcurrency = 0;
    const seenInvocations = [];
    const createdTmpFiles = [];
    const fakeOsThumb = buildMinimalJpeg(250, 0x88);

    const service = createThumbnailService({
      isMac: true,
      isWindows: false,
      maxConcurrency: 2,
      execFileImpl: (cmd, args, _opts, cb) => {
        activeCalls++;
        peakConcurrency = Math.max(peakConcurrency, activeCalls);
        seenInvocations.push({ cmd, args });

        const outIdx = args.indexOf('--out');
        const outPath = args[outIdx + 1];
        createdTmpFiles.push(outPath);

        setTimeout(() => {
          fs.writeFileSync(outPath, fakeOsThumb);
          activeCalls--;
          cb(null);
        }, 25);
      },
    });

    const pngPaths = [];
    for (let i = 0; i < 4; i++) {
      const p = path.join(UPLOADS_DIR, `os-mac-test-${i}.png`);
      await fs.promises.writeFile(
        p,
        Buffer.from('\x89PNG\r\n\x1a\n' + 'x'.repeat(128)),
      );
      pngPaths.push(p);
    }

    const results = await Promise.all(
      pngPaths.map(async (p) => {
        const stat = await fs.promises.stat(p);
        return service.getThumbnail({
          filePath: p,
          vaultRoot: UPLOADS_DIR,
          stat,
          width: 300,
        });
      }),
    );

    assert.equal(results.length, 4);
    for (const r of results) {
      assert.ok(r && r.buffer);
      assert.equal(r.source, 'os');
      assert.equal(r.buffer.compare(fakeOsThumb), 0);
    }
    assert.equal(seenInvocations.length, 4);
    assert.ok(
      peakConcurrency <= 2,
      `Expected peakConcurrency <= 2, got ${peakConcurrency}`,
    );
    for (const inv of seenInvocations) {
      assert.equal(inv.cmd, 'sips');
      assert.ok(
        inv.args.includes('--'),
        'sips invocation must include -- separator',
      );
    }
    // Verify temp output files were cleaned up
    for (const tmpPath of createdTmpFiles) {
      await assert.rejects(() => fs.promises.stat(tmpPath), { code: 'ENOENT' });
    }
  });

  it('caches thumbnails and invalidates when mtimeMs or size changes, and evicts LRU entries', async () => {
    let execCalls = 0;
    const service = createThumbnailService({
      isMac: true,
      isWindows: false,
      maxEntries: 2,
      execFileImpl: (_cmd, args, _opts, cb) => {
        execCalls++;
        const outPath = args[args.indexOf('--out') + 1];
        fs.writeFileSync(outPath, buildMinimalJpeg(200, execCalls));
        cb(null);
      },
    });

    const fileA = path.join(UPLOADS_DIR, 'cache-a.png');
    const fileB = path.join(UPLOADS_DIR, 'cache-b.png');
    const fileC = path.join(UPLOADS_DIR, 'cache-c.png');
    await Promise.all([
      fs.promises.writeFile(fileA, Buffer.from('\x89PNG\r\n\x1a\nA')),
      fs.promises.writeFile(fileB, Buffer.from('\x89PNG\r\n\x1a\nB')),
      fs.promises.writeFile(fileC, Buffer.from('\x89PNG\r\n\x1a\nC')),
    ]);

    const statA1 = { mtimeMs: 1000, size: 10 };
    const statB = { mtimeMs: 1000, size: 10 };
    const statC = { mtimeMs: 1000, size: 10 };

    // First call populates cache
    const r1 = await service.getThumbnail({
      filePath: fileA,
      vaultRoot: UPLOADS_DIR,
      stat: statA1,
      width: 300,
    });
    assert.equal(execCalls, 1);

    // Repeat call with same mtimeMs & size hits cache
    const r2 = await service.getThumbnail({
      filePath: fileA,
      vaultRoot: UPLOADS_DIR,
      stat: statA1,
      width: 300,
    });
    assert.equal(execCalls, 1);
    assert.equal(r1.buffer.compare(r2.buffer), 0);

    // Modified mtimeMs invalidates cache
    const r3 = await service.getThumbnail({
      filePath: fileA,
      vaultRoot: UPLOADS_DIR,
      stat: { mtimeMs: 2000, size: 10 },
      width: 300,
    });
    assert.equal(execCalls, 2);
    assert.notEqual(r1.buffer.compare(r3.buffer), 0);

    // Fill cache to maxEntries=2 (fileA@2000, fileB), then adding fileC evicts oldest (fileA@1000 already evicted; fileA@2000 or fileB evicted)
    await service.getThumbnail({
      filePath: fileB,
      vaultRoot: UPLOADS_DIR,
      stat: statB,
      width: 300,
    });
    await service.getThumbnail({
      filePath: fileC,
      vaultRoot: UPLOADS_DIR,
      stat: statC,
      width: 300,
    });
    assert.equal(service.getCacheStats().entries, 2);
  });

  it('normalizes width query parameters safely', () => {
    assert.equal(normalizeThumbnailWidth(undefined), 300);
    assert.equal(normalizeThumbnailWidth('abc'), 300);
    assert.equal(normalizeThumbnailWidth('-10'), 300);
    assert.equal(normalizeThumbnailWidth('16'), 64);
    assert.equal(normalizeThumbnailWidth('300'), 300);
    assert.equal(normalizeThumbnailWidth('5000'), 640);
  });
});

describe('HTTP GET /api/thumbnails/* route integration', () => {
  it('serves a <30 KB JPEG thumbnail for a large camera JPEG with EXIF headers and proper caching/security headers', async () => {
    const thumb = buildMinimalJpeg(4096, 0x44); // ~4 KB thumbnail
    const largeCameraJpeg = buildJpegWithExifThumbnail({
      thumbBuffer: thumb,
      extraPrimaryBodyBytes: 1500 * 1024, // 1.5 MB original
    });
    await fs.promises.writeFile(
      path.join(UPLOADS_DIR, 'vacation-photo.jpg'),
      largeCameraJpeg,
    );

    await withServer(async (baseUrl) => {
      const res = await fetch(
        `${baseUrl}/api/thumbnails/vacation-photo.jpg?w=300&v=123`,
      );
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), 'image/jpeg');
      assert.equal(res.headers.get('cache-control'), 'private, max-age=86400');
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');

      const body = Buffer.from(await res.arrayBuffer());
      assert.ok(
        body.byteLength < 30 * 1024,
        `Expected thumbnail < 30 KB, got ${body.byteLength}`,
      );
      assert.equal(body.compare(thumb), 0);
    });
  });

  it('returns 404 for multi-MB non-EXIF image on Linux (no OS resizer) and for .svg files', async () => {
    // 1.2 MB PNG without EXIF
    const largePng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(1200 * 1024, 0x11),
    ]);
    await fs.promises.writeFile(
      path.join(UPLOADS_DIR, 'huge-screenshot.png'),
      largePng,
    );
    await fs.promises.writeFile(
      path.join(UPLOADS_DIR, 'vector.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    );

    await withServer(async (baseUrl) => {
      const svgRes = await fetch(`${baseUrl}/api/thumbnails/vector.svg?w=300`);
      assert.equal(svgRes.status, 404);
      assert.equal(svgRes.headers.get('x-content-type-options'), 'nosniff');

      if (process.platform === 'linux') {
        const pngRes = await fetch(
          `${baseUrl}/api/thumbnails/huge-screenshot.png?w=300`,
        );
        assert.equal(pngRes.status, 404);
        const body = Buffer.from(await pngRes.arrayBuffer());
        assert.equal(body.byteLength, 0);
      }
    });
  });

  it('returns 403 for symlink escapes, hidden segments, and unauthorized peer requests, and does not consume targeted download credits', async () => {
    // Hidden file
    await fs.promises.writeFile(
      path.join(UPLOADS_DIR, '.hidden-photo.jpg'),
      buildJpegWithExifThumbnail(),
    );

    // Symlink pointing outside vault
    const outsideSecret = path.join(OUTSIDE_DIR, 'outside-secret.jpg');
    await fs.promises.writeFile(outsideSecret, buildJpegWithExifThumbnail());
    const symlinkPath = path.join(UPLOADS_DIR, 'escape-link.jpg');
    await fs.promises.symlink(outsideSecret, symlinkPath);

    // Targeted photo with maxDownloads: 1 for dev_alice only
    const targetedThumb = buildMinimalJpeg(512, 0x99);
    const targetedJpeg = buildJpegWithExifThumbnail({
      thumbBuffer: targetedThumb,
    });
    await fs.promises.writeFile(
      path.join(UPLOADS_DIR, 'private-photo.jpg'),
      targetedJpeg,
    );
    stateStore.setTargetedFile('private-photo.jpg', {
      recipientIds: ['dev_alice'],
      senderDeviceId: 'dev_host',
      maxDownloads: 1,
      downloadedCount: 0,
    });

    await withServer(async (baseUrl) => {
      // Hidden file -> 403
      const hiddenRes = await fetch(
        `${baseUrl}/api/thumbnails/.hidden-photo.jpg`,
      );
      assert.equal(hiddenRes.status, 403);

      // Symlink escape -> 403
      const symlinkRes = await fetch(
        `${baseUrl}/api/thumbnails/escape-link.jpg`,
      );
      assert.equal(symlinkRes.status, 403);

      // Unauthorized peer -> 403
      const eveRes = await fetch(
        `${baseUrl}/api/thumbnails/private-photo.jpg`,
        {
          headers: peerHeaders('dev_eve'),
        },
      );
      assert.equal(eveRes.status, 403);

      // Permitted peer -> 200 on thumbnail (multiple times!)
      const aliceThumb1 = await fetch(
        `${baseUrl}/api/thumbnails/private-photo.jpg`,
        {
          headers: peerHeaders('dev_alice'),
        },
      );
      assert.equal(aliceThumb1.status, 200);
      const aliceThumb2 = await fetch(
        `${baseUrl}/api/thumbnails/private-photo.jpg`,
        {
          headers: peerHeaders('dev_alice'),
        },
      );
      assert.equal(aliceThumb2.status, 200);

      // Targeted download credit must NOT have been consumed
      assert.equal(
        stateStore.getTargetedFile('private-photo.jpg')?.downloadedCount,
        0,
      );

      // Full download still succeeds once
      const aliceDownload = await fetch(
        `${baseUrl}/api/files/private-photo.jpg`,
        {
          headers: peerHeaders('dev_alice'),
        },
      );
      assert.equal(aliceDownload.status, 200);
    });
  });
});
