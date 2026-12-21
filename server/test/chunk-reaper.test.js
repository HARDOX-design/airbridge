const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { monitorEventLoopDelay } = require('perf_hooks');
const {
  cleanupAbandonedChunks,
  startChunkReaper,
  computeFileSha256,
} = require('../lib/chunkReaper');

describe('Chunk Reaper & File Checksum Verification', () => {
  it('computes accurate SHA-256 checksum for binary contents and empty files', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-sha-'));
    const tempFile = path.join(tempDir, 'payload.bin');
    const payload = 'Hello AirBridge Secure Transfer!';
    fs.writeFileSync(tempFile, payload);

    const hash = await computeFileSha256(tempFile);
    const expected = crypto.createHash('sha256').update(payload).digest('hex');
    assert.equal(hash, expected);
    assert.equal(hash.length, 64);

    const emptyFile = path.join(tempDir, 'empty.bin');
    fs.writeFileSync(emptyFile, '');
    const emptyHash = await computeFileSha256(emptyFile);
    assert.equal(
      emptyHash,
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );

    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  });

  it('cleans up abandoned chunks older than TTL while keeping recent ones', async () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-chunks-test-'),
    );

    try {
      const staleChunk = path.join(tempDir, 'chunk_stale.tmp');
      const freshChunk = path.join(tempDir, 'chunk_fresh.tmp');

      fs.writeFileSync(staleChunk, 'stale-data');
      fs.writeFileSync(freshChunk, 'fresh-data');

      // Backdate staleChunk by 3 hours
      const threeHoursAgo = (Date.now() - 3 * 60 * 60 * 1000) / 1000;
      fs.utimesSync(staleChunk, threeHoursAgo, threeHoursAgo);

      const { cleaned, errors } = await cleanupAbandonedChunks(
        tempDir,
        2 * 60 * 60 * 1000,
      );
      assert.equal(cleaned, 1);
      assert.equal(errors, 0);
      assert.equal(fs.existsSync(staleChunk), false);
      assert.equal(fs.existsSync(freshChunk), true);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('creates missing chunk directory with 0o700 mode and returns zero counts', async () => {
    const sandbox = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-chunks-missing-'),
    );
    const missingDir = path.join(sandbox, 'nested', 'chunks');

    try {
      assert.equal(fs.existsSync(missingDir), false);
      const result = await cleanupAbandonedChunks(
        missingDir,
        2 * 60 * 60 * 1000,
      );
      assert.deepEqual(result, { cleaned: 0, errors: 0 });
      assert.equal(fs.existsSync(missingDir), true);

      if (process.platform !== 'win32') {
        const mode = fs.lstatSync(missingDir).mode & 0o777;
        assert.equal(mode, 0o700);
      }
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it('ignores ENOENT races during per-file operations and reports non-ENOENT directory errors', async () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-chunks-enoent-'),
    );
    const filePath = path.join(tempDir, 'vanishing.tmp');
    fs.writeFileSync(filePath, 'temp');

    const origLstat = fs.promises.lstat;
    try {
      fs.promises.lstat = async (targetPath, ...args) => {
        if (targetPath === filePath) {
          const err = new Error('ENOENT: no such file or directory');
          err.code = 'ENOENT';
          throw err;
        }
        return origLstat.call(fs.promises, targetPath, ...args);
      };

      const raceResult = await cleanupAbandonedChunks(tempDir, 0);
      assert.deepEqual(raceResult, { cleaned: 0, errors: 0 });
    } finally {
      fs.promises.lstat = origLstat;
    }

    try {
      // Passing a regular file path instead of a directory triggers ENOTDIR (non-ENOENT)
      const dirErrResult = await cleanupAbandonedChunks(filePath, 0);
      assert.deepEqual(dirErrResult, { cleaned: 0, errors: 1 });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('skips overlapping interval ticks in startChunkReaper while a sweep is in flight', async () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-chunks-overlap-'),
    );
    const origReaddir = fs.promises.readdir;
    let readdirCalls = 0;
    let releaseFirstSweep;
    const firstSweepGate = new Promise((resolve) => {
      releaseFirstSweep = resolve;
    });

    let timer;
    try {
      fs.promises.readdir = async (targetDir, ...args) => {
        if (targetDir === tempDir) {
          readdirCalls++;
          if (readdirCalls === 1) {
            await firstSweepGate;
          }
        }
        return origReaddir.call(fs.promises, targetDir, ...args);
      };

      timer = startChunkReaper(tempDir, 20, 2 * 60 * 60 * 1000);

      // Wait across several 20ms interval ticks while the initial sweep is still pending
      await new Promise((resolve) => setTimeout(resolve, 90));
      assert.equal(
        readdirCalls,
        1,
        'Expected overlapping timer ticks to be skipped while sweep is in flight',
      );

      // Release the initial sweep and verify a subsequent tick runs once inFlight resets
      releaseFirstSweep();
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.ok(
        readdirCalls >= 2,
        `Expected reaper to resume after sweep completed, saw ${readdirCalls} call(s)`,
      );
    } finally {
      if (timer) clearInterval(timer);
      fs.promises.readdir = origReaddir;
      // Ensure gate is resolved even if an assertion threw before release
      releaseFirstSweep();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('keeps event-loop delay bounded during a large sweep', async () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-chunks-perf-'),
    );
    const fileCount = 1500;
    const threeHoursAgo = (Date.now() - 3 * 60 * 60 * 1000) / 1000;

    try {
      for (let i = 0; i < fileCount; i++) {
        const chunkPath = path.join(tempDir, `stale_${i}.tmp`);
        fs.writeFileSync(chunkPath, 'x');
        fs.utimesSync(chunkPath, threeHoursAgo, threeHoursAgo);
      }

      const histogram = monitorEventLoopDelay({ resolution: 1 });
      histogram.enable();
      const result = await cleanupAbandonedChunks(tempDir, 2 * 60 * 60 * 1000);
      histogram.disable();

      const maxDelayMs = histogram.max / 1e6;
      assert.equal(result.cleaned, fileCount);
      assert.equal(result.errors, 0);
      assert.equal(fs.readdirSync(tempDir).length, 0);
      assert.ok(
        maxDelayMs < 100,
        `Expected non-blocking event-loop max delay < 100ms for ${fileCount} files, got ${maxDelayMs.toFixed(2)}ms`,
      );
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
