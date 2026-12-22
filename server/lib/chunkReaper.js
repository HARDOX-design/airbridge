const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { getAppDataDir } = require('./stateStore');

const CHUNKS_TEMP_DIR = path.join(getAppDataDir(), 'chunks');
const DEFAULT_REAPER_CONCURRENCY = 16;

async function enforcePrivateDirMode(dir) {
  if (process.platform !== 'win32') {
    try {
      const stat = await fs.promises.lstat(dir);
      if ((stat.mode & 0o777) !== 0o700) {
        await fs.promises.chmod(dir, 0o700);
      }
    } catch {}
  }
}

/**
 * Reaps abandoned chunks older than maxAgeMs (default: 2 hours).
 * Runs on startup and periodically (every 15 minutes).
 */
async function cleanupAbandonedChunks(
  dir = CHUNKS_TEMP_DIR,
  maxAgeMs = 2 * 60 * 60 * 1000,
  concurrency = DEFAULT_REAPER_CONCURRENCY,
) {
  try {
    let files;
    try {
      files = await fs.promises.readdir(dir);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
        await enforcePrivateDirMode(dir);
        return { cleaned: 0, errors: 0 };
      }
      throw err;
    }

    await enforcePrivateDirMode(dir);

    const now = Date.now();
    let cleaned = 0;
    let errors = 0;

    if (files.length > 0) {
      const parsedConcurrency = Number(concurrency);
      const maxWorkers =
        Number.isFinite(parsedConcurrency) && parsedConcurrency >= 1
          ? Math.floor(parsedConcurrency)
          : DEFAULT_REAPER_CONCURRENCY;
      const workerCount = Math.min(files.length, maxWorkers);
      let nextIndex = 0;

      const worker = async () => {
        while (nextIndex < files.length) {
          const currentIndex = nextIndex++;
          const fullPath = path.join(dir, files[currentIndex]);
          try {
            const stat = await fs.promises.lstat(fullPath);
            if (!stat.isDirectory() && now - stat.mtimeMs > maxAgeMs) {
              await fs.promises.unlink(fullPath);
              cleaned++;
            }
          } catch (err) {
            if (!err || err.code !== 'ENOENT') {
              errors++;
            }
          }
        }
      };

      const workers = [];
      for (let i = 0; i < workerCount; i++) {
        workers.push(worker());
      }
      await Promise.all(workers);
    }

    if (cleaned > 0) {
      console.log(
        `[ChunkReaper] Cleaned up ${cleaned} abandoned temporary chunk(s) from ${dir}`,
      );
    }
    return { cleaned, errors };
  } catch (err) {
    console.error('[ChunkReaper] Failed to scan chunk directory:', err.message);
    return { cleaned: 0, errors: 1 };
  }
}

/**
 * Starts periodic reaper timer
 */
function startChunkReaper(
  dir = CHUNKS_TEMP_DIR,
  intervalMs = 15 * 60 * 1000,
  maxAgeMs = 2 * 60 * 60 * 1000,
) {
  // Ensure the chunk directory exists with private permissions before returning
  // so startup callers (e.g. fs.watch or boot checks) do not race with the first async sweep.
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') {
      fs.chmodSync(dir, 0o700);
    }
  } catch {}

  let inFlight = false;

  const runSweep = async () => {
    if (inFlight) return;
    inFlight = true;
    try {
      await cleanupAbandonedChunks(dir, maxAgeMs);
    } catch (err) {
      console.error(
        '[ChunkReaper] Unexpected sweep error:',
        err && err.message ? err.message : err,
      );
    } finally {
      inFlight = false;
    }
  };

  // Run once immediately on startup
  runSweep();

  const timer = setInterval(() => {
    runSweep();
  }, intervalMs);

  if (timer.unref) {
    timer.unref();
  }

  return timer;
}

const SHA256_STREAM_HIGH_WATER_MARK = 1024 * 1024; // 1 MB

/**
 * Computes SHA-256 checksum of a file
 */
function computeFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath, {
      highWaterMark: SHA256_STREAM_HIGH_WATER_MARK,
    });
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

module.exports = {
  CHUNKS_TEMP_DIR,
  cleanupAbandonedChunks,
  startChunkReaper,
  computeFileSha256,
};
