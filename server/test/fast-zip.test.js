const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { EventEmitter } = require('events');
const {
  HAS_NATIVE_CRC32,
  collectArchiveEntriesFast,
  collectArchiveEntriesAsync,
  buildStoredZipPlan,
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

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-fastzip-test-'));
    const srcDir = path.join(tmpDir, 'payload');
    fs.mkdirSync(path.join(srcDir, 'nested'), { recursive: true });
    fs.writeFileSync(path.join(srcDir, 'empty.txt'), '');
    fs.writeFileSync(path.join(srcDir, '.hidden'), 'skip me');
    const bigBuf = Buffer.alloc(2 * 1024 * 1024, 0x4a);
    fs.writeFileSync(path.join(srcDir, 'nested', 'blob.bin'), bigBuf);

    const entries = collectArchiveEntriesFast(srcDir, 'payload');
    assert.equal(entries.length, 2);
    const { totalBytes } = buildStoredZipPlan(entries);

    const srv = http.createServer(async (req, res) => {
      res.setHeader('Content-Type', 'application/zip');
      await streamStoredZipResponse(entries, req, res);
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;

    try {
      const headRes = await fetch(`http://127.0.0.1:${port}/`, { method: 'HEAD' });
      assert.equal(headRes.status, 200);
      assert.equal(headRes.headers.get('content-length'), totalBytes.toString());

      const res = await fetch(`http://127.0.0.1:${port}/`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-length'), totalBytes.toString());

      const zipBuf = Buffer.from(await res.arrayBuffer());
      assert.equal(BigInt(zipBuf.length), totalBytes);

      const outZip = path.join(tmpDir, 'out.zip');
      await writeZipToFile(streamStoredZipResponse, entries, outZip);
      assert.equal(zipBuf.equals(fs.readFileSync(outZip)), true);
      const unzipOut = execFileSync('/usr/bin/unzip', ['-t', outZip], { encoding: 'utf8' });
      assert.match(unzipOut, /No errors detected/);
    } finally {
      await new Promise((r) => srv.close(r));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('produces valid 22-byte empty ZIP when directory contains no files', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-emptyzip-test-'));
    const srv = http.createServer(async (req, res) => {
      res.setHeader('Content-Type', 'application/zip');
      await streamStoredZipResponse([], req, res);
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;

    try {
      const headRes = await fetch(`http://127.0.0.1:${port}/`, { method: 'HEAD' });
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
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-compzip-test-'));
    const srcDir = path.join(tmpDir, 'bundle');
    fs.mkdirSync(srcDir, { recursive: true });

    const codeSmall = Buffer.from('export const fast = true;\n'.repeat(2000));
    const mediaDense = crypto.randomBytes(128 * 1024);
    const largeLog = Buffer.from('{"event":"transfer","ok":true,"speed":"max"}\n'.repeat(240000)); // ~10.8MB (>8MB streamed deflate)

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
      assert.ok(zipBuf.length < 512 * 1024, `Expected strong compression, got ${zipBuf.length} bytes`);

      const outZip = path.join(tmpDir, 'compressed.zip');
      const extractDir = path.join(tmpDir, 'extracted');
      await writeZipToFile(streamCompressedZipResponse, entries, outZip);
      assert.equal(zipBuf.equals(fs.readFileSync(outZip)), true);
      const unzipOut = execFileSync('/usr/bin/unzip', ['-t', outZip], { encoding: 'utf8' });
      assert.match(unzipOut, /No errors detected/);

      execFileSync('/usr/bin/unzip', ['-q', outZip, '-d', extractDir]);
      assert.equal(fs.readFileSync(path.join(extractDir, 'bundle', 'empty.txt')).length, 0);
      assert.equal(fs.readFileSync(path.join(extractDir, 'bundle', 'app.ts')).equals(codeSmall), true);
      assert.equal(fs.readFileSync(path.join(extractDir, 'bundle', 'photo.jpg')).equals(mediaDense), true);
      assert.equal(fs.readFileSync(path.join(extractDir, 'bundle', 'huge.log')).equals(largeLog), true);
    } finally {
      await new Promise((r) => srv.close(r));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('aborts ZIP streaming and destroys active file streams on premature response close without req aborted listeners', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-abortzip-test-'));
    const srcDir = path.join(tmpDir, 'payload');
    fs.mkdirSync(srcDir, { recursive: true });
    // >4MB incompressible file ensures streaming ReadStream path in both stored and compressed streamers
    const mediaBuf = Buffer.alloc(6 * 1024 * 1024, 0x5a);
    fs.writeFileSync(path.join(srcDir, 'clip.mp4'), mediaBuf);

    const entries = collectArchiveEntriesFast(srcDir, 'payload');
    assert.equal(entries.length, 1);

    try {
      for (const streamer of [streamStoredZipResponse, streamCompressedZipResponse]) {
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
          assert.ok(bytesWritten < mediaBuf.length, `Expected early abort, wrote ${bytesWritten} bytes`);
          assert.ok(createdStreams.length >= 1, 'Expected at least one active ReadStream');
          assert.ok(createdStreams.every((rs) => rs.destroyed), 'Expected all active ReadStreams to be destroyed');
        } finally {
          mock.mock.restore();
        }
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports HTTP 206 byte ranges for parallel stored ZIP downloads matching the 200 archive byte-for-byte', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-rangezip-test-'));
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
      const headRes = await fetch(`http://127.0.0.1:${port}/`, { method: 'HEAD' });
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
      const parts = await Promise.all(ranges.map(async ({ start, end }) => {
        const r = await fetch(`http://127.0.0.1:${port}/`, {
          headers: { Range: `bytes=${start}-${end}` },
        });
        assert.equal(r.status, 206);
        assert.equal(r.headers.get('content-range'), `bytes ${start}-${end}/${totalLen}`);
        return Buffer.from(await r.arrayBuffer());
      }));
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
});
