const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const zlib = require('zlib');
const { execFileSync } = require('child_process');
const { EventEmitter } = require('events');
const {
  HAS_NATIVE_CRC32,
  collectArchiveEntriesAsync,
  buildStoredZipPlan,
  crc32Combine,
  computeEntryCrcAsync,
  streamStoredZipResponse,
  streamCompressedZipResponse,
} = require('../lib/fastZip');

async function writeZipToFile(streamer, entries, outPath) {
  const req = new EventEmitter();
  req.method = 'GET';
  const ws = fs.createWriteStream(outPath);
  ws.headersSent = false;
  ws.setHeader = () => {};
  const finished = new Promise((resolve, reject) => {
    ws.once('finish', resolve);
    ws.once('error', reject);
  });
  await streamer(entries, req, ws);
  await finished;
}

describe('Fast Stored ZIP Streamer', () => {
  it('computes exact Content-Length and produces valid unzip-verified archives including 0-byte and nested entries', async () => {
    assert.equal(HAS_NATIVE_CRC32, true);

    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-fastzip-test-'),
    );
    const srcDir = path.join(tmpDir, 'payload');
    fs.mkdirSync(path.join(srcDir, 'nested'), { recursive: true });
    fs.writeFileSync(path.join(srcDir, 'empty.txt'), '');
    fs.writeFileSync(path.join(srcDir, '.hidden'), 'skip me');
    const bigBuf = Buffer.alloc(2 * 1024 * 1024, 0x4a);
    fs.writeFileSync(path.join(srcDir, 'nested', 'blob.bin'), bigBuf);

    const entries = await collectArchiveEntriesAsync(srcDir, 'payload');
    assert.equal(entries.length, 2);
    const { totalBytes } = buildStoredZipPlan(entries);

    const srv = http.createServer(async (req, res) => {
      res.setHeader('Content-Type', 'application/zip');
      await streamStoredZipResponse(entries, req, res);
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;

    try {
      const headRes = await fetch(`http://127.0.0.1:${port}/`, {
        method: 'HEAD',
      });
      assert.equal(headRes.status, 200);
      assert.equal(
        headRes.headers.get('content-length'),
        totalBytes.toString(),
      );

      const res = await fetch(`http://127.0.0.1:${port}/`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-length'), totalBytes.toString());

      const zipBuf = Buffer.from(await res.arrayBuffer());
      assert.equal(BigInt(zipBuf.length), totalBytes);

      const outZip = path.join(tmpDir, 'out.zip');
      await writeZipToFile(streamStoredZipResponse, entries, outZip);
      assert.equal(zipBuf.equals(fs.readFileSync(outZip)), true);
      const unzipOut = execFileSync('/usr/bin/unzip', ['-t', outZip], {
        encoding: 'utf8',
      });
      assert.match(unzipOut, /No errors detected/);
    } finally {
      await new Promise((r) => srv.close(r));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('produces valid 22-byte empty ZIP when directory contains no files', async () => {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-emptyzip-test-'),
    );
    const srv = http.createServer(async (req, res) => {
      res.setHeader('Content-Type', 'application/zip');
      await streamStoredZipResponse([], req, res);
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;

    try {
      const headRes = await fetch(`http://127.0.0.1:${port}/`, {
        method: 'HEAD',
      });
      assert.equal(headRes.status, 200);
      assert.equal(headRes.headers.get('content-length'), '22');

      const res = await fetch(`http://127.0.0.1:${port}/`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-length'), '22');
      const buf = Buffer.from(await res.arrayBuffer());
      assert.equal(buf.length, 22);
      assert.equal(buf.readUInt32LE(0), 0x06054b50);
    } finally {
      await new Promise((r) => srv.close(r));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('losslessly compresses mixed small/large (>8MB) compressible and media files with bit-exact extraction', async () => {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-compzip-test-'),
    );
    const srcDir = path.join(tmpDir, 'bundle');
    fs.mkdirSync(srcDir, { recursive: true });

    const codeSmall = Buffer.from('export const fast = true;\n'.repeat(2000));
    const mediaDense = crypto.randomBytes(128 * 1024);
    const largeLog = Buffer.from(
      '{"event":"transfer","ok":true,"speed":"max"}\n'.repeat(240000),
    ); // ~10.8MB (>8MB streamed deflate)

    fs.writeFileSync(path.join(srcDir, 'empty.txt'), '');
    fs.writeFileSync(path.join(srcDir, 'app.ts'), codeSmall);
    fs.writeFileSync(path.join(srcDir, 'photo.jpg'), mediaDense);
    fs.writeFileSync(path.join(srcDir, 'huge.log'), largeLog);

    const entries = await collectArchiveEntriesAsync(srcDir, 'bundle');
    assert.equal(entries.length, 4);

    const srv = http.createServer(async (req, res) => {
      res.setHeader('Content-Type', 'application/zip');
      await streamCompressedZipResponse(entries, req, res);
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;

    try {
      const res = await fetch(`http://127.0.0.1:${port}/`);
      assert.equal(res.status, 200);
      const zipBuf = Buffer.from(await res.arrayBuffer());
      // Compressed size must be dramatically smaller than original ~11MB
      assert.ok(
        zipBuf.length < 512 * 1024,
        `Expected strong compression, got ${zipBuf.length} bytes`,
      );

      const outZip = path.join(tmpDir, 'compressed.zip');
      const extractDir = path.join(tmpDir, 'extracted');
      await writeZipToFile(streamCompressedZipResponse, entries, outZip);
      assert.equal(zipBuf.equals(fs.readFileSync(outZip)), true);
      const unzipOut = execFileSync('/usr/bin/unzip', ['-t', outZip], {
        encoding: 'utf8',
      });
      assert.match(unzipOut, /No errors detected/);

      execFileSync('/usr/bin/unzip', ['-q', outZip, '-d', extractDir]);
      assert.equal(
        fs.readFileSync(path.join(extractDir, 'bundle', 'empty.txt')).length,
        0,
      );
      assert.equal(
        fs
          .readFileSync(path.join(extractDir, 'bundle', 'app.ts'))
          .equals(codeSmall),
        true,
      );
      assert.equal(
        fs
          .readFileSync(path.join(extractDir, 'bundle', 'photo.jpg'))
          .equals(mediaDense),
        true,
      );
      assert.equal(
        fs
          .readFileSync(path.join(extractDir, 'bundle', 'huge.log'))
          .equals(largeLog),
        true,
      );
    } finally {
      await new Promise((r) => srv.close(r));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('aborts ZIP streaming and destroys active file streams on premature response close without req aborted listeners', async (t) => {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-abortzip-test-'),
    );
    const srcDir = path.join(tmpDir, 'payload');
    fs.mkdirSync(srcDir, { recursive: true });
    // >4MB incompressible file ensures streaming ReadStream path in both stored and compressed streamers
    const mediaBuf = Buffer.alloc(6 * 1024 * 1024, 0x5a);
    fs.writeFileSync(path.join(srcDir, 'clip.mp4'), mediaBuf);

    const entries = await collectArchiveEntriesAsync(srcDir, 'payload');
    assert.equal(entries.length, 1);

    try {
      for (const streamer of [
        streamStoredZipResponse,
        streamCompressedZipResponse,
      ]) {
        const createdStreams = [];
        const origCreateReadStream = fs.createReadStream;
        const mock = t.mock.method(fs, 'createReadStream', (...args) => {
          const rs = origCreateReadStream.apply(fs, args);
          createdStreams.push(rs);
          return rs;
        });

        try {
          const req = new EventEmitter();
          req.method = 'GET';

          const res = new EventEmitter();
          res.headersSent = false;
          res.destroyed = false;
          res.writableEnded = false;
          res.setHeader = () => {};

          let endCalled = false;
          res.end = () => {
            endCalled = true;
            res.writableEnded = true;
          };

          let bytesWritten = 0;
          let closedEarly = false;
          res.write = (chunk) => {
            assert.equal(req.listenerCount('aborted'), 0);
            bytesWritten += chunk.length;
            if (!closedEarly && createdStreams.length > 0) {
              closedEarly = true;
              res.destroyed = true;
              res.emit('close');
            }
            return true;
          };

          let streamErr = null;
          try {
            await streamer(entries, req, res);
          } catch (err) {
            streamErr = err;
          }

          if (streamErr) {
            assert.ok(
              streamErr.code === 'ERR_STREAM_PREMATURE_CLOSE' ||
                streamErr.message === 'Response closed' ||
                streamErr.message === 'Stream aborted',
              `Unexpected stream error: ${streamErr.code || streamErr.message}`,
            );
          }

          assert.equal(closedEarly, true);
          assert.equal(req.listenerCount('aborted'), 0);
          assert.equal(res.listenerCount('close'), 0);
          assert.equal(endCalled, false);
          assert.ok(
            bytesWritten < mediaBuf.length,
            `Expected early abort, wrote ${bytesWritten} bytes`,
          );
          assert.ok(
            createdStreams.length >= 1,
            'Expected at least one active ReadStream',
          );
          assert.ok(
            createdStreams.every((rs) => rs.destroyed),
            'Expected all active ReadStreams to be destroyed',
          );
        } finally {
          mock.mock.restore();
        }
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports HTTP 206 byte ranges for parallel stored ZIP downloads matching the 200 archive byte-for-byte', async () => {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-rangezip-test-'),
    );
    const srcDir = path.join(tmpDir, 'bundle');
    fs.mkdirSync(path.join(srcDir, 'sub'), { recursive: true });
    const a = Buffer.from('alpha-'.repeat(7000));
    const b = crypto.randomBytes(95000);
    fs.writeFileSync(path.join(srcDir, 'empty.txt'), '');
    fs.writeFileSync(path.join(srcDir, 'a.txt'), a);
    fs.writeFileSync(path.join(srcDir, 'sub', 'b.bin'), b);

    const entries = await collectArchiveEntriesAsync(srcDir, 'bundle');
    const srv = http.createServer(async (req, res) => {
      res.setHeader('Content-Type', 'application/zip');
      await streamStoredZipResponse(entries, req, res);
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;

    try {
      const headRes = await fetch(`http://127.0.0.1:${port}/`, {
        method: 'HEAD',
      });
      assert.equal(headRes.status, 200);
      assert.equal(headRes.headers.get('accept-ranges'), 'bytes');
      const totalLen = Number(headRes.headers.get('content-length'));
      assert.ok(totalLen > a.length + b.length);

      const fullRes = await fetch(`http://127.0.0.1:${port}/`);
      assert.equal(fullRes.status, 200);
      const fullBuf = Buffer.from(await fullRes.arrayBuffer());
      assert.equal(fullBuf.length, totalLen);

      // Request 5 parallel slices covering headers, payloads, data descriptors, and central directory
      const sliceSize = Math.ceil(totalLen / 5);
      const ranges = Array.from({ length: 5 }, (_, i) => {
        const start = i * sliceSize;
        const end = Math.min(totalLen - 1, start + sliceSize - 1);
        return { i, start, end };
      });
      const parts = await Promise.all(
        ranges.map(async ({ start, end }) => {
          const r = await fetch(`http://127.0.0.1:${port}/`, {
            headers: { Range: `bytes=${start}-${end}` },
          });
          assert.equal(r.status, 206);
          assert.equal(
            r.headers.get('content-range'),
            `bytes ${start}-${end}/${totalLen}`,
          );
          return Buffer.from(await r.arrayBuffer());
        }),
      );
      const reassembled = Buffer.concat(parts);
      assert.equal(reassembled.equals(fullBuf), true);

      // Invalid range returns 416
      const badRangeRes = await fetch(`http://127.0.0.1:${port}/`, {
        headers: { Range: `bytes=${totalLen}-${totalLen + 10}` },
      });
      assert.equal(badRangeRes.status, 416);
    } finally {
      await new Promise((r) => srv.close(r));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('returns identical deterministic archiveName order across 10 concurrent collectArchiveEntriesAsync runs on 5,000 files in 10 subdirectories', async () => {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-detzip-test-'),
    );
    const srcDir = path.join(tmpDir, 'many');
    try {
      for (let d = 0; d < 10; d++) {
        const sub = path.join(srcDir, `dir_${String(d).padStart(2, '0')}`);
        fs.mkdirSync(sub, { recursive: true });
        for (let f = 0; f < 500; f++) {
          fs.writeFileSync(
            path.join(sub, `file_${String(f).padStart(4, '0')}.txt`),
            `x${d}-${f}`,
          );
        }
      }

      const runs = await Promise.all(
        Array.from({ length: 10 }, () =>
          collectArchiveEntriesAsync(srcDir, 'many'),
        ),
      );

      assert.equal(runs[0].length, 5000);
      const baselineNames = runs[0].map((e) => e.archiveName);
      for (let i = 1; i < runs.length; i++) {
        assert.deepEqual(
          runs[i].map((e) => e.archiveName),
          baselineNames,
          `Run ${i} returned a different archiveName order`,
        );
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('combines CRC-32 values across arbitrary multi-part splits identically to zlib.crc32', () => {
    const payload = crypto.randomBytes(131072 + 137);
    const fullCrc = zlib.crc32(payload) >>> 0;

    // 2-way split
    const mid = 51329;
    const c1 = zlib.crc32(payload.subarray(0, mid)) >>> 0;
    const c2 = zlib.crc32(payload.subarray(mid)) >>> 0;
    assert.equal(crc32Combine(c1, c2, payload.length - mid), fullCrc);

    // 6-way split
    const step = Math.ceil(payload.length / 6);
    let acc = 0;
    for (let i = 0; i < 6; i++) {
      const start = i * step;
      const end = Math.min(payload.length, start + step);
      const slice = payload.subarray(start, end);
      const sliceCrc = zlib.crc32(slice) >>> 0;
      acc = i === 0 ? sliceCrc : crc32Combine(acc, sliceCrc, slice.length);
    }
    assert.equal(acc, fullCrc);

    // Zero-length second part
    assert.equal(crc32Combine(fullCrc, 0, 0), fullCrc);
  });

  it('deduplicates concurrent computeEntryCrcAsync calls with single-flight in-flight sharing', async (t) => {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-crcsf-test-'),
    );
    const filePath = path.join(tmpDir, 'shared.bin');
    const content = crypto.randomBytes(512 * 1024);
    fs.writeFileSync(filePath, content);
    const st = fs.lstatSync(filePath);
    const expectedCrc = zlib.crc32(content) >>> 0;

    let openStreams = 0;
    const origCreateReadStream = fs.createReadStream;
    const mock = t.mock.method(fs, 'createReadStream', (...args) => {
      openStreams++;
      return origCreateReadStream.apply(fs, args);
    });

    try {
      const items = Array.from({ length: 6 }, () => ({
        fullPath: filePath,
        sizeNum: st.size,
        mtimeMs: st.mtimeMs,
        crc: 0,
        crcComputed: false,
      }));
      const results = await Promise.all(
        items.map((it) => computeEntryCrcAsync(it)),
      );
      for (const crc of results) {
        assert.equal(crc, expectedCrc);
      }
      assert.equal(
        openStreams,
        1,
        `Expected 1 ReadStream via single-flight deduplication, got ${openStreams}`,
      );
    } finally {
      mock.mock.restore();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('streams 6-channel parallel ranges with inline CRC-32 and small-file prefetch at <=1.05x disk read amplification for >4,096 files and large split files', async (t) => {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-parzip-test-'),
    );

    async function runSixChannelCheck(srcDir, prefix) {
      const entries = await collectArchiveEntriesAsync(srcDir, prefix);
      const rawTotalBytes = entries.reduce((sum, e) => sum + e.size, 0);
      const sharedPlan = buildStoredZipPlan(entries);
      const totalLen = Number(sharedPlan.totalBytes);

      let bytesReadFromDisk = 0;
      let readFileCalls = 0;
      const origCreateReadStream = fs.createReadStream;
      const origReadFile = fs.promises.readFile;

      const rsMock = t.mock.method(fs, 'createReadStream', (p, opts) => {
        const rs = origCreateReadStream.call(fs, p, opts);
        rs.on('data', (chunk) => {
          bytesReadFromDisk += chunk.length;
        });
        return rs;
      });
      const rfMock = t.mock.method(
        fs.promises,
        'readFile',
        async (p, ...rest) => {
          readFileCalls++;
          const buf = await origReadFile.call(fs.promises, p, ...rest);
          bytesReadFromDisk += buf.length;
          return buf;
        },
      );

      const srv = http.createServer(async (req, res) => {
        res.setHeader('Content-Type', 'application/zip');
        await streamStoredZipResponse(sharedPlan, req, res);
      });
      await new Promise((r) => srv.listen(0, '127.0.0.1', r));
      const port = srv.address().port;

      try {
        const sliceSize = Math.ceil(totalLen / 6);
        const ranges = Array.from({ length: 6 }, (_, i) => {
          const start = i * sliceSize;
          const end = Math.min(totalLen - 1, start + sliceSize - 1);
          return { start, end };
        });

        const parts = await Promise.all(
          ranges.map(async ({ start, end }) => {
            const r = await fetch(`http://127.0.0.1:${port}/`, {
              headers: { Range: `bytes=${start}-${end}` },
            });
            assert.equal(r.status, 206);
            assert.equal(
              r.headers.get('content-range'),
              `bytes ${start}-${end}/${totalLen}`,
            );
            return Buffer.from(await r.arrayBuffer());
          }),
        );

        const zipBuf = Buffer.concat(parts);
        assert.equal(zipBuf.length, totalLen);

        const amplification = bytesReadFromDisk / rawTotalBytes;
        rsMock.mock.restore();
        rfMock.mock.restore();
        assert.ok(
          amplification <= 1.05,
          `Expected disk read amplification <= 1.05x for ${prefix}, got ${amplification.toFixed(3)}x (${bytesReadFromDisk}/${rawTotalBytes})`,
        );

        const outZip = path.join(tmpDir, `${prefix}.zip`);
        await writeZipToFile(streamStoredZipResponse, sharedPlan, outZip);
        assert.equal(zipBuf.equals(fs.readFileSync(outZip)), true);
        const unzipOut = execFileSync('/usr/bin/unzip', ['-t', outZip], {
          encoding: 'utf8',
        });
        assert.match(unzipOut, /No errors detected/);
        return { amplification, readFileCalls };
      } finally {
        rsMock.mock.restore();
        rfMock.mock.restore();
        await new Promise((r) => srv.close(r));
      }
    }

    try {
      // 1. >4,096 small files (exceeds MAX_ENTRY_CRC_CACHE)
      const smallDir = path.join(tmpDir, 'small4500');
      fs.mkdirSync(smallDir, { recursive: true });
      const samplePayload = Buffer.alloc(1024, 0x61);
      for (let i = 0; i < 4500; i++) {
        samplePayload.writeUInt32LE(i, 0);
        fs.writeFileSync(
          path.join(smallDir, `f_${String(i).padStart(4, '0')}.bin`),
          samplePayload,
        );
      }
      const smallRes = await runSixChannelCheck(smallDir, 'small4500');
      assert.ok(
        smallRes.readFileCalls >= 4400,
        `Expected small-file readFile prefetch in range mode, got ${smallRes.readFileCalls} calls`,
      );

      // 2. Large files that get split across the 6 parallel ranges
      const largeDir = path.join(tmpDir, 'largefiles');
      fs.mkdirSync(largeDir, { recursive: true });
      for (let i = 0; i < 3; i++) {
        fs.writeFileSync(
          path.join(largeDir, `chunk_${i}.bin`),
          crypto.randomBytes(4 * 1024 * 1024),
        );
      }
      await runSixChannelCheck(largeDir, 'largefiles');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('streams multi-file >4MB stored ZIPs with head lookahead and produces valid unzip-verified CRC-32 archives', async () => {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-head-lookahead-'),
    );
    const srcDir = path.join(tmpDir, 'videos');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.writeFileSync(
      path.join(srcDir, '01-clip.mp4'),
      crypto.randomBytes(5 * 1024 * 1024 + 123),
    );
    fs.writeFileSync(path.join(srcDir, '02-small.txt'), 'notes');
    fs.writeFileSync(
      path.join(srcDir, '03-clip.mp4'),
      crypto.randomBytes(5 * 1024 * 1024 + 456),
    );

    try {
      const entries = await collectArchiveEntriesAsync(srcDir, 'videos');
      const outZip = path.join(tmpDir, 'videos.zip');
      await writeZipToFile(streamStoredZipResponse, entries, outZip);
      const unzipOut = execFileSync('/usr/bin/unzip', ['-t', outZip], {
        encoding: 'utf8',
      });
      assert.match(unzipOut, /No errors detected/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('bounds compressed ZIP prefetch concurrency and buffered bytes to 32 MiB on throttled responses', async (t) => {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-comp-prefetch-cap-'),
    );
    const srcDir = path.join(tmpDir, 'docs');
    fs.mkdirSync(srcDir, { recursive: true });

    const fileSize = Math.floor(3.5 * 1024 * 1024); // 3.5 MiB each -> max 9 fit in 32 MiB
    const fileCount = 14;
    const baseLine =
      'AirBridge compressed ZIP prefetch memory bound regression line 0123456789abcdef\n';
    const baseChunk = Buffer.from(
      baseLine.repeat(Math.ceil(fileSize / baseLine.length)),
    ).subarray(0, fileSize);
    const expectedFirst = Buffer.from(baseChunk);
    const expectedLast = Buffer.from(baseChunk);

    for (let i = 0; i < fileCount; i++) {
      const content = Buffer.from(baseChunk);
      content.write(`file-${String(i).padStart(2, '0')}`, 0, 'utf8');
      if (i === 0) content.copy(expectedFirst);
      if (i === fileCount - 1) content.copy(expectedLast);
      fs.writeFileSync(
        path.join(srcDir, `doc_${String(i).padStart(2, '0')}.txt`),
        content,
      );
    }

    const entries = await collectArchiveEntriesAsync(srcDir, 'docs');
    assert.equal(entries.length, fileCount);

    let inFlightReads = 0;
    let peakInFlightReads = 0;
    let inFlightBytes = 0;
    let peakInFlightBytes = 0;
    let totalReads = 0;
    const origReadFile = fs.promises.readFile;

    const rfMock = t.mock.method(
      fs.promises,
      'readFile',
      async (p, ...rest) => {
        totalReads++;
        inFlightReads++;
        inFlightBytes += fileSize;
        if (inFlightReads > peakInFlightReads)
          peakInFlightReads = inFlightReads;
        if (inFlightBytes > peakInFlightBytes)
          peakInFlightBytes = inFlightBytes;
        try {
          await new Promise((r) => setTimeout(r, 10));
          return await origReadFile.call(fs.promises, p, ...rest);
        } finally {
          inFlightReads--;
          inFlightBytes -= fileSize;
        }
      },
    );

    try {
      const req = new EventEmitter();
      req.method = 'GET';

      const chunks = [];
      const res = new EventEmitter();
      res.headersSent = false;
      res.destroyed = false;
      res.writableEnded = false;
      res.setHeader = () => {};
      res.write = (chunk) => {
        chunks.push(Buffer.from(chunk));
        setTimeout(() => {
          if (!res.destroyed && !res.writableEnded) res.emit('drain');
        }, 5);
        return false;
      };
      res.end = () => {
        res.writableEnded = true;
      };

      await streamCompressedZipResponse(entries, req, res);

      assert.equal(totalReads, fileCount);
      assert.ok(
        peakInFlightReads >= 2,
        `Expected concurrent prefetching to stay active, got peak=${peakInFlightReads}`,
      );
      assert.ok(
        peakInFlightReads <= 9,
        `Expected peak concurrent readFile calls <= 9 within 32 MiB budget, got ${peakInFlightReads}`,
      );
      assert.ok(
        peakInFlightBytes <= 32 * 1024 * 1024,
        `Expected peak in-flight read bytes <= 32 MiB, got ${peakInFlightBytes}`,
      );

      const outZip = path.join(tmpDir, 'bounded.zip');
      const extractDir = path.join(tmpDir, 'extracted');
      fs.writeFileSync(outZip, Buffer.concat(chunks));
      const unzipOut = execFileSync('/usr/bin/unzip', ['-t', outZip], {
        encoding: 'utf8',
      });
      assert.match(unzipOut, /No errors detected/);
      execFileSync('/usr/bin/unzip', ['-q', outZip, '-d', extractDir]);
      assert.equal(
        fs
          .readFileSync(path.join(extractDir, 'docs', 'doc_00.txt'))
          .equals(expectedFirst),
        true,
      );
      assert.equal(
        fs
          .readFileSync(
            path.join(
              extractDir,
              'docs',
              `doc_${String(fileCount - 1).padStart(2, '0')}.txt`,
            ),
          )
          .equals(expectedLast),
        true,
      );
    } finally {
      rfMock.mock.restore();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('stops pending compressed ZIP prefetch work and clears queue state on mid-stream abort', async (t) => {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-comp-prefetch-abort-'),
    );
    const srcDir = path.join(tmpDir, 'docs');
    fs.mkdirSync(srcDir, { recursive: true });

    // Entry 0 is >1 MiB incompressible so writeCoalesced flushes immediately to res.write()
    const firstBuf = crypto.randomBytes(Math.floor(1.5 * 1024 * 1024));
    fs.writeFileSync(path.join(srcDir, 'part_00.bin'), firstBuf);

    const fileSize = Math.floor(3.5 * 1024 * 1024);
    const fileCount = 18;
    const payload = Buffer.from(
      'repeatable-compressible-data-block\n'.repeat(Math.ceil(fileSize / 35)),
    ).subarray(0, fileSize);
    for (let i = 1; i < fileCount; i++) {
      fs.writeFileSync(
        path.join(srcDir, `part_${String(i).padStart(2, '0')}.txt`),
        payload,
      );
    }

    const entries = await collectArchiveEntriesAsync(srcDir, 'docs');
    assert.equal(entries.length, fileCount);

    let totalReads = 0;
    let releaseBlockedReads;
    const blockedGate = new Promise((r) => {
      releaseBlockedReads = r;
    });
    const origReadFile = fs.promises.readFile;

    const rfMock = t.mock.method(
      fs.promises,
      'readFile',
      async (p, ...rest) => {
        const callNum = ++totalReads;
        if (callNum > 1) {
          await blockedGate;
        }
        return origReadFile.call(fs.promises, p, ...rest);
      },
    );

    try {
      const req = new EventEmitter();
      req.method = 'GET';

      const res = new EventEmitter();
      res.headersSent = false;
      res.destroyed = false;
      res.writableEnded = false;
      res.setHeader = () => {};

      let endCalled = false;
      res.end = () => {
        endCalled = true;
        res.writableEnded = true;
      };

      let aborted = false;
      res.write = () => {
        if (!aborted) {
          aborted = true;
          setImmediate(() => {
            res.destroyed = true;
            res.emit('close');
            releaseBlockedReads();
          });
        }
        return false;
      };

      let streamErr = null;
      try {
        await streamCompressedZipResponse(entries, req, res);
      } catch (err) {
        streamErr = err;
      }
      if (streamErr) {
        assert.ok(
          streamErr.message === 'Response closed' ||
            streamErr.message === 'Stream aborted',
          `Unexpected stream error: ${streamErr.message}`,
        );
      }
      // Allow any already-started reads to settle cleanly without unhandled rejections
      await new Promise((r) => setTimeout(r, 20));

      assert.equal(aborted, true);
      assert.equal(endCalled, false);
      assert.equal(res.listenerCount('close'), 0);
      assert.ok(
        totalReads <= 10,
        `Expected prefetching to stop at initial 32 MiB window (<= 10 reads) on abort, got ${totalReads} of ${fileCount}`,
      );
    } finally {
      releaseBlockedReads();
      rfMock.mock.restore();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
