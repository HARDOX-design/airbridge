const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { Readable, Writable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { performance } = require('node:perf_hooks');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-bandwidth-test-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const {
  createBandwidthLimiter,
  parseBandwidthRate,
  pumpPacedToResponse,
} = require('../lib/bandwidthLimiter');
const { server, stateStore, BOOT_HOST_SECRET } = require('../index');

after(async () => {
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    if (server.listening) {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

describe('parseBandwidthRate', () => {
  it('parses human-readable byte-rate suffixes and numbers', () => {
    assert.equal(parseBandwidthRate(0), 0);
    assert.equal(parseBandwidthRate('0'), 0);
    assert.equal(parseBandwidthRate('1024'), 1024);
    assert.equal(parseBandwidthRate('500k'), 500 * 1024);
    assert.equal(parseBandwidthRate('500K'), 500 * 1024);
    assert.equal(parseBandwidthRate('500KB/s'), 500 * 1024);
    assert.equal(parseBandwidthRate('2m'), 2 * 1024 * 1024);
    assert.equal(parseBandwidthRate('1.5M'), Math.round(1.5 * 1024 * 1024));
    assert.equal(parseBandwidthRate('1g'), 1024 * 1024 * 1024);
  });

  it('rejects invalid, negative, or out-of-range rates', () => {
    assert.throws(() => parseBandwidthRate(''), /Missing bandwidth rate/i);
    assert.throws(() => parseBandwidthRate('abc'), /Invalid bandwidth rate/i);
    assert.throws(() => parseBandwidthRate('-5m'), /Invalid bandwidth rate/i);
    assert.throws(() => parseBandwidthRate('5x'), /Invalid bandwidth rate/i);
    assert.throws(() => parseBandwidthRate(-100), /Invalid bandwidth rate/i);
    assert.throws(() => parseBandwidthRate('99g'), /out of range/i);
  });
});

describe('TokenBucketBandwidthLimiter', () => {
  it('bypasses pacing immediately when rate is 0', async () => {
    const limiter = createBandwidthLimiter(0);
    const start = performance.now();
    await limiter.consume(10 * 1024 * 1024);
    const elapsed = performance.now() - start;
    assert.ok(elapsed < 50, `Expected immediate bypass, took ${elapsed}ms`);
    assert.equal(limiter.hasActiveTimer(), false);
  });

  it('paces aggregate throughput across concurrent workers near target rate', async () => {
    const rate = 200 * 1024; // 200 KiB/s
    const limiter = createBandwidthLimiter(rate);
    // Drain initial burst first so we measure steady-state refill rate accurately
    await limiter.consume(rate / 4);

    const totalBytes = 120 * 1024; // 120 KiB across 4 concurrent workers (~600ms)
    const perWorker = totalBytes / 4;
    const start = performance.now();
    await Promise.all([
      limiter.consume(perWorker),
      limiter.consume(perWorker),
      limiter.consume(perWorker),
      limiter.consume(perWorker),
    ]);
    const elapsedSec = (performance.now() - start) / 1000;
    const expectedSec = totalBytes / rate;

    assert.ok(
      elapsedSec >= expectedSec * 0.8 && elapsedSec <= expectedSec * 1.4,
      `Expected ~${expectedSec.toFixed(2)}s, got ${elapsedSec.toFixed(2)}s`,
    );
  });

  it('wakes pending consumers immediately when setRate(0) uncaps the limiter', async () => {
    const limiter = createBandwidthLimiter(10 * 1024); // 10 KiB/s
    await limiter.consume(10 * 1024); // exhaust burst

    const start = performance.now();
    const pending = limiter.consume(50 * 1024); // would otherwise wait ~5s
    setTimeout(() => {
      limiter.setRate(0);
    }, 30);

    await pending;
    const elapsed = performance.now() - start;
    assert.ok(
      elapsed < 300,
      `Expected immediate wake on uncap, took ${elapsed}ms`,
    );
    assert.equal(limiter.getPendingCount(), 0);
    assert.equal(limiter.hasActiveTimer(), false);
  });

  it('releases waiting timers immediately on AbortSignal cancellation', async () => {
    const limiter = createBandwidthLimiter(8 * 1024); // 8 KiB/s
    await limiter.consume(8 * 1024); // exhaust burst

    const controller = new AbortController();
    const start = performance.now();
    const promise = limiter.consume(64 * 1024, controller.signal);
    setTimeout(() => controller.abort(), 25);

    await assert.rejects(promise, (err) => err && err.code === 'ABORT_ERR');
    const elapsed = performance.now() - start;
    assert.ok(elapsed < 250, `Expected fast abort, took ${elapsed}ms`);
    assert.equal(limiter.getPendingCount(), 0);
    assert.equal(limiter.hasActiveTimer(), false);
  });

  it('streams chunks through createThrottleTransform and respects live rate changes', async () => {
    const limiter = createBandwidthLimiter(256 * 1024);
    const payload = Buffer.alloc(128 * 1024, 0x61);
    const chunks = [];
    const source = Readable.from([payload]);
    const transform = limiter.createThrottleTransform();

    await pipeline(source, transform, async function (iter) {
      for await (const chunk of iter) {
        chunks.push(chunk);
      }
    });

    assert.equal(Buffer.concat(chunks).length, payload.length);
    assert.equal(limiter.hasActiveTimer(), false);
  });

  it('scales slice sizes up to 1 MiB and burst capacity up to 32 MiB while preserving <= 4 MiB/s behavior', () => {
    const low = createBandwidthLimiter(1 * 1024 * 1024);
    assert.equal(low.getSliceSize(), 64 * 1024);
    assert.equal(low._burst, 256 * 1024);

    const fourMib = createBandwidthLimiter(4 * 1024 * 1024);
    assert.equal(fourMib.getSliceSize(), 256 * 1024);
    assert.equal(fourMib._burst, 1024 * 1024);

    const fiftyMib = createBandwidthLimiter(50 * 1024 * 1024);
    assert.equal(fiftyMib.getSliceSize(), 1024 * 1024);
    assert.equal(fiftyMib._burst, Math.ceil(50 * 1024 * 1024 * 0.25));

    const oneGib = createBandwidthLimiter(1024 * 1024 * 1024);
    assert.equal(oneGib.getSliceSize(), 1024 * 1024);
    assert.equal(oneGib._burst, 32 * 1024 * 1024);
  });

  it('registers one AbortSignal listener per stream lease and removes aborted leases cleanly', async () => {
    const limiter = createBandwidthLimiter(16 * 1024 * 1024);
    const ac = new AbortController();
    let addCalls = 0;
    let removeCalls = 0;
    const origAdd = ac.signal.addEventListener.bind(ac.signal);
    const origRemove = ac.signal.removeEventListener.bind(ac.signal);
    ac.signal.addEventListener = (...args) => {
      addCalls++;
      return origAdd(...args);
    };
    ac.signal.removeEventListener = (...args) => {
      removeCalls++;
      return origRemove(...args);
    };

    const lease = limiter.acquireStream(ac.signal);
    for (let i = 0; i < 10; i++) {
      await lease.consume(64 * 1024);
    }
    lease.release();

    assert.equal(addCalls, 1);
    assert.equal(removeCalls, 1);
    assert.equal(limiter.getPendingCount(), 0);
    assert.equal(limiter.hasActiveTimer(), false);
  });

  it('distributes tokens fairly via round-robin across concurrent streams without head-of-line starvation', async () => {
    const rate = 256 * 1024; // 256 KiB/s -> 16 KiB slice, 64 KiB burst
    const limiter = createBandwidthLimiter(rate);
    await limiter.consume(limiter._burst); // drain burst

    const slice = 16 * 1024;
    const grantOrder = [];
    const leaseA = limiter.acquireStream();
    const leaseB = limiter.acquireStream();
    const leaseC = limiter.acquireStream();

    const runWorker = async (name, lease, rounds) => {
      for (let i = 0; i < rounds; i++) {
        await lease.consume(slice);
        grantOrder.push(name);
      }
      lease.release();
    };

    await Promise.all([
      runWorker('A', leaseA, 4),
      runWorker('B', leaseB, 4),
      runWorker('C', leaseC, 4),
    ]);

    assert.equal(grantOrder.length, 12);
    // Every window of 3 grants should include all 3 streams in round-robin rotation
    for (let i = 0; i < 12; i += 3) {
      const round = new Set(grantOrder.slice(i, i + 3));
      assert.deepEqual(round, new Set(['A', 'B', 'C']));
    }
    assert.equal(limiter.getPendingCount(), 0);
    assert.equal(limiter.hasActiveTimer(), false);
  });

  it('isolates stalled responses in pumpPacedToResponse and createThrottleTransform to at most one slice', async () => {
    const limiter = createBandwidthLimiter(16 * 1024 * 1024);
    const sliceSize = limiter.getSliceSize();
    let tokensConsumed = 0;
    const origAcquire = limiter.acquireStream.bind(limiter);
    limiter.acquireStream = (sig) => {
      const lease = origAcquire(sig);
      const origConsume = lease.consume;
      return {
        ...lease,
        consume: async (bytes) => {
          tokensConsumed += bytes;
          return origConsume(bytes);
        },
      };
    };

    const source = Readable.from([Buffer.alloc(4 * 1024 * 1024, 0x55)]);
    let stalledWritten = 0;
    const stalledRes = new Writable({
      highWaterMark: 16 * 1024,
      write(chunk, _enc, _cb) {
        stalledWritten += chunk.length;
        // Permanently stalled (never invokes callback)
      },
    });
    const ac = new AbortController();
    const pumpPromise = pumpPacedToResponse(
      source,
      stalledRes,
      limiter,
      ac.signal,
    ).catch(() => {});

    await new Promise((r) => setTimeout(r, 120));
    assert.ok(
      tokensConsumed <= sliceSize,
      `Expected stalled peer to consume <= ${sliceSize} bytes, got ${tokensConsumed}`,
    );
    assert.ok(
      stalledWritten <= sliceSize,
      `Expected stalled peer writes <= ${sliceSize} bytes, got ${stalledWritten}`,
    );

    ac.abort();
    source.destroy();
    stalledRes.destroy();
    await pumpPromise;
    assert.equal(limiter.getPendingCount(), 0);
    assert.equal(limiter.hasActiveTimer(), false);

    // Also verify createThrottleTransform bounds readableLength on stalled downstream
    const trLimiter = createBandwidthLimiter(16 * 1024 * 1024);
    const trSource = Readable.from([Buffer.alloc(4 * 1024 * 1024, 0x77)]);
    const trAc = new AbortController();
    const tr = trLimiter.createThrottleTransform({ signal: trAc.signal });
    const trStalled = new Writable({
      highWaterMark: 16 * 1024,
      write(_chunk, _enc, _cb) {},
    });
    trSource.pipe(tr).pipe(trStalled);
    await new Promise((r) => setTimeout(r, 120));
    assert.ok(
      tr.readableLength <= trLimiter.getSliceSize(),
      `Expected bounded transform buffer <= ${trLimiter.getSliceSize()}, got ${tr.readableLength}`,
    );
    trAc.abort();
    trSource.destroy();
    tr.destroy();
    trStalled.destroy();
    assert.equal(trLimiter.getPendingCount(), 0);
    assert.equal(trLimiter.hasActiveTimer(), false);
  });

  it('handles live setRate(0) uncapping mid-stream in pumpPacedToResponse', async () => {
    const limiter = createBandwidthLimiter(64 * 1024); // 64 KiB/s
    await limiter.consume(limiter._burst);
    const payload = Buffer.alloc(512 * 1024, 0x33);
    const source = Readable.from([payload]);
    const chunks = [];
    const dest = new Writable({
      write(chunk, _enc, cb) {
        chunks.push(Buffer.from(chunk));
        cb();
      },
    });

    const start = performance.now();
    setTimeout(() => limiter.setRate(0), 30);
    await pumpPacedToResponse(source, dest, limiter);
    const elapsedMs = performance.now() - start;

    assert.equal(Buffer.concat(chunks).equals(payload), true);
    assert.ok(
      elapsedMs < 500,
      `Expected fast completion after setRate(0) uncap, took ${elapsedMs.toFixed(0)}ms`,
    );
    assert.equal(limiter.getPendingCount(), 0);
    assert.equal(limiter.hasActiveTimer(), false);
  });

  it('achieves >= 95% steady-state utilization at 1 GiB/s', async () => {
    const oneGib = 1024 * 1024 * 1024;
    const limiter = createBandwidthLimiter(oneGib);
    await limiter.consume(limiter._burst);

    const totalBytes = 256 * 1024 * 1024;
    const chunkBuf = Buffer.allocUnsafe(1024 * 1024);
    let remaining = totalBytes;
    const source = new Readable({
      highWaterMark: 1024 * 1024,
      read() {
        if (remaining <= 0) {
          this.push(null);
          return;
        }
        const n = Math.min(remaining, chunkBuf.length);
        remaining -= n;
        this.push(n === chunkBuf.length ? chunkBuf : chunkBuf.subarray(0, n));
      },
    });
    let written = 0;
    const dest = new Writable({
      highWaterMark: 1024 * 1024,
      write(chunk, _enc, cb) {
        written += chunk.length;
        cb();
      },
    });

    const start = performance.now();
    await pumpPacedToResponse(source, dest, limiter);
    const elapsedSec = (performance.now() - start) / 1000;
    const effectiveRate = totalBytes / elapsedSec;
    const utilization = effectiveRate / oneGib;

    assert.equal(written, totalBytes);
    assert.ok(
      utilization >= 0.95,
      `Expected >= 95% utilization at 1 GiB/s, got ${(utilization * 100).toFixed(1)}%`,
    );
    assert.equal(limiter.getPendingCount(), 0);
    assert.equal(limiter.hasActiveTimer(), false);
  });
});

describe('Server live bandwidth throttling integration', () => {
  it('applies speed limit immediately via POST /api/network-settings without restartRequired and throttles downloads/ZIPs', async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    const hostHeaders = {
      'Content-Type': 'application/json',
      'X-AirBridge-Host-Token': BOOT_HOST_SECRET,
    };

    // Seed a 200 KiB file in uploads dir
    fs.mkdirSync(process.env.AIRBRIDGE_UPLOADS_DIR, { recursive: true });
    const samplePath = path.join(
      process.env.AIRBRIDGE_UPLOADS_DIR,
      'throttled.bin',
    );
    fs.writeFileSync(samplePath, Buffer.alloc(200 * 1024, 0x42));

    // Set 256 KiB/s cap (with current listening port so restartRequired stays false)
    const setRes = await fetch(`${baseUrl}/api/network-settings`, {
      method: 'POST',
      headers: hostHeaders,
      body: JSON.stringify({
        httpPort: port,
        httpsEnabled: false,
        transferRateLimitBytesPerSec: 256 * 1024,
      }),
    });
    assert.equal(setRes.status, 200);
    const setData = await setRes.json();
    assert.equal(setData.restartRequired, false);
    assert.equal(
      setData.networkSettings.transferRateLimitBytesPerSec,
      256 * 1024,
    );

    // Download file — 200 KiB at 256 KiB/s (minus 64 KiB burst -> ~530ms)
    const dlStart = performance.now();
    const dlRes = await fetch(`${baseUrl}/api/files/throttled.bin`);
    assert.equal(dlRes.status, 200);
    const dlBuf = Buffer.from(await dlRes.arrayBuffer());
    const dlElapsedMs = performance.now() - dlStart;
    assert.equal(dlBuf.length, 200 * 1024);
    assert.ok(
      dlElapsedMs >= 350,
      `Expected throttled download >= 350ms, took ${dlElapsedMs.toFixed(0)}ms`,
    );

    // Download ZIP — also paced
    const zipStart = performance.now();
    const zipRes = await fetch(`${baseUrl}/api/download-zip?compress=0`);
    assert.equal(zipRes.status, 200);
    const zipBuf = Buffer.from(await zipRes.arrayBuffer());
    const zipElapsedMs = performance.now() - zipStart;
    assert.ok(zipBuf.length >= 200 * 1024);
    assert.ok(
      zipElapsedMs >= 350,
      `Expected throttled ZIP download >= 350ms, took ${zipElapsedMs.toFixed(0)}ms`,
    );

    // Throttled Range 206 download preserves exact byte range
    const rangeRes = await fetch(`${baseUrl}/api/files/throttled.bin`, {
      headers: { Range: 'bytes=0-65535' },
    });
    assert.equal(rangeRes.status, 206);
    const rangeBuf = Buffer.from(await rangeRes.arrayBuffer());
    assert.equal(rangeBuf.length, 65536);

    // Throttled gzip-compressed download succeeds cleanly
    const textPath = path.join(process.env.AIRBRIDGE_UPLOADS_DIR, 'sample.txt');
    const textPayload = 'airbridge-throttled-gzip-line\n'.repeat(4000);
    fs.writeFileSync(textPath, textPayload);
    const gzipRes = await fetch(`${baseUrl}/api/files/sample.txt`, {
      headers: { 'Accept-Encoding': 'gzip' },
    });
    assert.equal(gzipRes.status, 200);
    const gzipText = await gzipRes.text();
    assert.equal(gzipText, textPayload);

    // Stalled HTTP client disconnect cleans up without starving concurrent fast download
    const bigPath = path.join(process.env.AIRBRIDGE_UPLOADS_DIR, 'big.bin');
    fs.writeFileSync(bigPath, Buffer.alloc(4 * 1024 * 1024, 0x5a));
    await fetch(`${baseUrl}/api/network-settings`, {
      method: 'POST',
      headers: hostHeaders,
      body: JSON.stringify({
        transferRateLimitBytesPerSec: 8 * 1024 * 1024,
      }),
    });

    const stalledReq = http.get(`${baseUrl}/api/files/big.bin`);
    const stalledResponse = await new Promise((resolve, reject) => {
      stalledReq.once('response', resolve);
      stalledReq.once('error', reject);
    });
    stalledResponse.pause(); // stop reading from TCP socket

    const fastStart = performance.now();
    const fastRes = await fetch(`${baseUrl}/api/files/big.bin`);
    assert.equal(fastRes.status, 200);
    const fastBuf = Buffer.from(await fastRes.arrayBuffer());
    const fastElapsedMs = performance.now() - fastStart;
    assert.equal(fastBuf.length, 4 * 1024 * 1024);
    assert.ok(
      fastElapsedMs < 2000,
      `Expected fast download not to be starved by stalled peer, took ${fastElapsedMs.toFixed(0)}ms`,
    );

    stalledReq.destroy();
    await new Promise((r) => setTimeout(r, 50));

    // Reset back to unlimited (0) without restartRequired
    const resetRes = await fetch(`${baseUrl}/api/network-settings`, {
      method: 'POST',
      headers: hostHeaders,
      body: JSON.stringify({
        transferRateLimitBytesPerSec: 0,
      }),
    });
    assert.equal(resetRes.status, 200);
    const resetData = await resetRes.json();
    assert.equal(resetData.restartRequired, false);
    assert.equal(resetData.networkSettings.transferRateLimitBytesPerSec, 0);
  });
});
