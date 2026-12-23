'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { compileExcludeMatcher } = require('../../server/lib/excludePatterns');
const { createBandwidthLimiter } = require('../../server/lib/bandwidthLimiter');
const {
  createConcurrencyLimiter,
  mapWithConcurrency,
} = require('../../server/lib/concurrency');

const DEFAULT_PARALLEL_THRESHOLD_BYTES = 8 * 1024 * 1024; // 8 MiB
const DEFAULT_PARALLEL_CHUNK_BYTES = 4 * 1024 * 1024; // 4 MiB
const MAX_PARALLEL_CHUNK_BYTES = 64 * 1024 * 1024; // 64 MiB
const DEFAULT_PARALLEL_CONCURRENCY = 4;
const DEFAULT_FS_CONCURRENCY = 16;
const DEFAULT_SMALL_BATCH_MAX_FILES = 64;
const DEFAULT_SMALL_BATCH_MAX_BYTES = 16 * 1024 * 1024; // 16 MiB
const DEFAULT_MAX_INFLIGHT_SMALL_BATCHES = 2;
const DEFAULT_STREAM_HIGH_WATER_MARK = 128;

function resolveUploadLimiter(bandwidthLimiter, throttleBytesPerSec) {
  if (bandwidthLimiter) return bandwidthLimiter;
  const rate = Number(throttleBytesPerSec) || 0;
  return rate > 0 ? createBandwidthLimiter(rate) : null;
}

function createAbortError(message = 'Upload cancelled.') {
  const err = new Error(message);
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

function isAbortError(err, signal) {
  if (signal && signal.aborted) return true;
  if (!err) return false;
  return err.name === 'AbortError' || err.code === 'ABORT_ERR';
}

function hasControlChars(str) {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function sanitizeStdinFilename(rawName) {
  if (
    rawName === undefined ||
    rawName === null ||
    String(rawName).trim() === ''
  ) {
    const stamp = new Date()
      .toISOString()
      .replace(/[-:]/g, '')
      .replace(/\..+$/, '')
      .replace('T', '-');
    return `stdin-${stamp}.bin`;
  }
  const trimmed = String(rawName).trim();
  if (
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    hasControlChars(trimmed) ||
    trimmed === '.' ||
    trimmed === '..'
  ) {
    throw new Error(`Invalid filename for --name: "${rawName}"`);
  }
  if (trimmed.startsWith('.')) {
    throw new Error(
      `Hidden dot-prefixed filenames are not supported by AirBridge: ${rawName}`,
    );
  }
  return trimmed;
}

function normalizePositiveInt(value, fallback, max = Infinity) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return fallback;
  return Math.min(max, Math.max(1, Math.floor(num)));
}

async function resolveInputTarget(rawInput, cwd, runLimited) {
  const resolved = path.resolve(cwd, rawInput);
  let stat;
  try {
    stat = await runLimited(() => fs.promises.stat(resolved));
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      throw new Error(`Path not found: ${rawInput}`);
    }
    throw new Error(`Unable to read path "${rawInput}": ${err.message}`);
  }

  const baseName = path.basename(resolved);
  if (stat.isDirectory()) {
    if (baseName.startsWith('.')) {
      throw new Error(
        `Hidden dot-prefixed directories are not supported by AirBridge: ${rawInput}`,
      );
    }
    return { type: 'dir', resolved, baseName, stat };
  }
  if (stat.isFile()) {
    if (baseName.startsWith('.')) {
      throw new Error(
        `Hidden dot-prefixed files are not supported by AirBridge: ${rawInput}`,
      );
    }
    return { type: 'file', resolved, baseName, stat };
  }
  throw new Error(`Unsupported file type: ${rawInput}`);
}

async function walkDirectoryConcurrent(
  dirPath,
  prefixPosix,
  walkState,
  runLimited,
  excludeMatcher = null,
  withinRootPrefix = '',
  signal = null,
) {
  if (walkState.aborted || (signal && signal.aborted)) {
    return { items: [], skippedHidden: [] };
  }

  const entries = await runLimited(() => {
    if (walkState.aborted || (signal && signal.aborted)) return null;
    return fs.promises.readdir(dirPath, { withFileTypes: true });
  });
  if (walkState.aborted || (signal && signal.aborted) || !entries) {
    return { items: [], skippedHidden: [] };
  }

  entries.sort((a, b) => a.name.localeCompare(b.name));

  const entryResults = await Promise.all(
    entries.map(async (entry) => {
      if (walkState.aborted || (signal && signal.aborted)) return null;

      if (entry.name.startsWith('.')) {
        return { type: 'hidden', path: `${prefixPosix}/${entry.name}` };
      }
      if (entry.isSymbolicLink()) {
        return null;
      }

      const fullPath = path.join(dirPath, entry.name);
      const relPosix = `${prefixPosix}/${entry.name}`;
      const relWithinRoot = withinRootPrefix
        ? `${withinRootPrefix}/${entry.name}`
        : entry.name;

      if (
        excludeMatcher &&
        !excludeMatcher.isEmpty &&
        excludeMatcher.isExcluded(
          relPosix,
          entry.name,
          entry.isDirectory(),
          relWithinRoot,
        )
      ) {
        walkState.excludedCount += 1;
        return null;
      }

      try {
        if (entry.isDirectory()) {
          const sub = await walkDirectoryConcurrent(
            fullPath,
            relPosix,
            walkState,
            runLimited,
            excludeMatcher,
            relWithinRoot,
            signal,
          );
          return { type: 'dir', sub };
        }
        if (entry.isFile()) {
          const stat = await runLimited(() => {
            if (walkState.aborted || (signal && signal.aborted)) return null;
            return fs.promises.stat(fullPath);
          });
          if (walkState.aborted || (signal && signal.aborted) || !stat) {
            return null;
          }
          return {
            type: 'file',
            item: {
              fullPath,
              relativePath: relPosix,
              filename: entry.name,
              size: stat.size,
            },
          };
        }
      } catch (err) {
        if (!walkState.aborted) {
          walkState.aborted = true;
          walkState.error = err;
        }
        return null;
      }

      return null;
    }),
  );

  if (walkState.aborted || (signal && signal.aborted)) {
    return { items: [], skippedHidden: [] };
  }

  const items = [];
  const skippedHidden = [];
  for (const res of entryResults) {
    if (!res) continue;
    if (res.type === 'hidden') {
      skippedHidden.push(res.path);
    } else if (res.type === 'file') {
      items.push(res.item);
    } else if (res.type === 'dir') {
      for (const item of res.sub.items) items.push(item);
      for (const hidden of res.sub.skippedHidden) skippedHidden.push(hidden);
    }
  }
  return { items, skippedHidden };
}

/**
 * Bounded-concurrency async generator that yields discovered file records while
 * tracking `skippedHidden` and `excludedCount`.
 *
 * Uses `createConcurrencyLimiter(fsConcurrency)` (default 16) for all
 * `readdir` and `stat` calls and applies backpressure via `highWaterMark`
 * so buffered + in-flight file discoveries stay bounded on slow networks.
 */
async function* walkUploadItems(inputPaths, cwd = process.cwd(), options = {}) {
  if (!Array.isArray(inputPaths) || inputPaths.length === 0) {
    throw new Error('At least one file or folder path is required.');
  }

  const {
    excludePatterns = [],
    signal = null,
    fsConcurrency = DEFAULT_FS_CONCURRENCY,
    highWaterMark = DEFAULT_STREAM_HIGH_WATER_MARK,
    state = null,
    onDiscoveryComplete = null,
  } = options || {};

  const fsLimit = normalizePositiveInt(fsConcurrency, DEFAULT_FS_CONCURRENCY);
  const queueLimit = normalizePositiveInt(
    highWaterMark,
    DEFAULT_STREAM_HIGH_WATER_MARK,
  );
  const excludeMatcher = compileExcludeMatcher(excludePatterns);
  const runLimited = createConcurrencyLimiter(fsLimit);

  const walkState =
    state && typeof state === 'object'
      ? state
      : {
          skippedHidden: [],
          excludedCount: 0,
          discoveredFiles: 0,
          discoveredBytes: 0,
        };
  if (!Array.isArray(walkState.skippedHidden)) walkState.skippedHidden = [];
  if (!Number.isFinite(walkState.excludedCount)) walkState.excludedCount = 0;
  if (!Number.isFinite(walkState.discoveredFiles)) {
    walkState.discoveredFiles = 0;
  }
  if (!Number.isFinite(walkState.discoveredBytes)) {
    walkState.discoveredBytes = 0;
  }

  const buffer = [];
  let bufferHead = 0;
  const pullWaiters = [];
  const capacityWaiters = [];
  const dirQueue = [];
  const dirWaiters = [];
  const trackedPromises = new Set();

  let inputsFinished = false;
  let activeDirWorkers = 0;
  let inFlightFiles = 0;
  let stopped = false;
  let closed = false;
  let walkError = null;
  let discoveryNotified = false;

  function queueSize() {
    return buffer.length - bufferHead;
  }

  function notifyCapacity() {
    if (stopped || queueSize() + inFlightFiles < queueLimit) {
      while (capacityWaiters.length > 0) {
        const resolve = capacityWaiters.shift();
        resolve();
      }
    }
  }

  function waitForCapacity() {
    if (stopped || queueSize() + inFlightFiles < queueLimit) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      capacityWaiters.push(resolve);
    });
  }

  function wakeDirWaiters() {
    while (
      dirWaiters.length > 0 &&
      (stopped || dirQueue.length > 0 || inputsFinished)
    ) {
      const resolve = dirWaiters.shift();
      resolve();
    }
  }

  function pushItem(item) {
    if (stopped || closed) return;
    walkState.discoveredFiles += 1;
    walkState.discoveredBytes += Number(item.size) || 0;
    if (pullWaiters.length > 0) {
      const waiter = pullWaiters.shift();
      waiter.resolve({ value: item, done: false });
      notifyCapacity();
    } else {
      buffer.push(item);
    }
  }

  function closeQueue() {
    if (closed) return;
    closed = true;
    while (pullWaiters.length > 0) {
      const waiter = pullWaiters.shift();
      if (walkError) {
        waiter.reject(walkError);
      } else {
        waiter.resolve({ value: undefined, done: true });
      }
    }
    notifyCapacity();
    wakeDirWaiters();
  }

  function failWalk(err) {
    if (!walkError) {
      walkError = err;
    }
    stopped = true;
    closeQueue();
  }

  function checkDone() {
    if (stopped || closed) return;
    if (
      inputsFinished &&
      dirQueue.length === 0 &&
      activeDirWorkers === 0 &&
      inFlightFiles === 0
    ) {
      if (!discoveryNotified) {
        discoveryNotified = true;
        if (typeof onDiscoveryComplete === 'function') {
          try {
            onDiscoveryComplete({
              discoveredFiles: walkState.discoveredFiles,
              discoveredBytes: walkState.discoveredBytes,
              skippedHidden: walkState.skippedHidden,
              excludedCount: walkState.excludedCount,
            });
          } catch {
            // Ignore progress/observer callback errors
          }
        }
      }
      closeQueue();
    }
  }

  function track(promise) {
    trackedPromises.add(promise);
    promise.finally(() => {
      trackedPromises.delete(promise);
    });
    return promise;
  }

  function pullItem() {
    if (queueSize() > 0) {
      const item = buffer[bufferHead];
      buffer[bufferHead] = undefined;
      bufferHead += 1;
      if (bufferHead > 64 && bufferHead * 2 >= buffer.length) {
        buffer.splice(0, bufferHead);
        bufferHead = 0;
      }
      notifyCapacity();
      return Promise.resolve({ value: item, done: false });
    }
    if (walkError) {
      return Promise.reject(walkError);
    }
    if (closed) {
      return Promise.resolve({ value: undefined, done: true });
    }
    return new Promise((resolve, reject) => {
      pullWaiters.push({ resolve, reject });
    });
  }

  const onAbort = () => {
    failWalk(createAbortError('Upload cancelled.'));
  };

  if (signal) {
    if (signal.aborted) {
      throw createAbortError('Upload cancelled.');
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }

  function scheduleFileStat(fullPath, relPosix, filename) {
    inFlightFiles += 1;
    const p = runLimited(() => {
      if (stopped) return null;
      return fs.promises.stat(fullPath);
    })
      .then((stat) => {
        inFlightFiles -= 1;
        if (!stopped && stat) {
          pushItem({
            fullPath,
            relativePath: relPosix,
            filename,
            size: stat.size,
          });
        }
        notifyCapacity();
        checkDone();
      })
      .catch((err) => {
        inFlightFiles -= 1;
        failWalk(err);
      });
    track(p);
  }

  async function processDirectory(task) {
    if (stopped) return;
    await waitForCapacity();
    if (stopped) return;

    const entries = await runLimited(() => {
      if (stopped) return null;
      return fs.promises.readdir(task.dirPath, { withFileTypes: true });
    });
    if (stopped || !entries) return;

    entries.sort((a, b) => a.name.localeCompare(b.name));

    const subdirs = [];
    for (const entry of entries) {
      if (stopped) return;

      if (entry.name.startsWith('.')) {
        walkState.skippedHidden.push(`${task.prefixPosix}/${entry.name}`);
        continue;
      }
      if (entry.isSymbolicLink()) {
        continue;
      }

      const fullPath = path.join(task.dirPath, entry.name);
      const relPosix = `${task.prefixPosix}/${entry.name}`;
      const relWithinRoot = task.withinRootPrefix
        ? `${task.withinRootPrefix}/${entry.name}`
        : entry.name;

      if (
        excludeMatcher &&
        !excludeMatcher.isEmpty &&
        excludeMatcher.isExcluded(
          relPosix,
          entry.name,
          entry.isDirectory(),
          relWithinRoot,
        )
      ) {
        walkState.excludedCount += 1;
        continue;
      }

      if (entry.isDirectory()) {
        subdirs.push({
          dirPath: fullPath,
          prefixPosix: relPosix,
          withinRootPrefix: relWithinRoot,
        });
      } else if (entry.isFile()) {
        await waitForCapacity();
        if (stopped) return;
        scheduleFileStat(fullPath, relPosix, entry.name);
      }
    }

    // Push subdirectories in reverse sorted order so LIFO pop visits them in sorted DFS order
    for (let i = subdirs.length - 1; i >= 0; i -= 1) {
      dirQueue.push(subdirs[i]);
    }
    if (subdirs.length > 0) {
      wakeDirWaiters();
    }
  }

  async function dirWorkerLoop() {
    while (!stopped) {
      if (dirQueue.length === 0) {
        if (inputsFinished) {
          if (activeDirWorkers === 0) {
            wakeDirWaiters();
            break;
          }
        }
        await new Promise((resolve) => {
          dirWaiters.push(resolve);
        });
        if (stopped) break;
        if (dirQueue.length === 0 && inputsFinished && activeDirWorkers === 0) {
          break;
        }
        continue;
      }

      const task = dirQueue.pop();
      activeDirWorkers += 1;
      try {
        await processDirectory(task);
      } catch (err) {
        failWalk(err);
        break;
      } finally {
        activeDirWorkers -= 1;
        if (dirQueue.length === 0 && inputsFinished && activeDirWorkers === 0) {
          wakeDirWaiters();
        }
        checkDone();
      }
    }
  }

  async function seedInputs() {
    try {
      for (const rawInput of inputPaths) {
        if (stopped) return;
        const target = await resolveInputTarget(rawInput, cwd, runLimited);
        if (stopped) return;

        if (target.type === 'dir') {
          if (
            !excludeMatcher.isEmpty &&
            excludeMatcher.isExcluded(
              target.baseName,
              target.baseName,
              true,
              target.baseName,
            )
          ) {
            walkState.excludedCount += 1;
            continue;
          }
          dirQueue.push({
            dirPath: target.resolved,
            prefixPosix: target.baseName,
            withinRootPrefix: '',
          });
          wakeDirWaiters();
        } else if (target.type === 'file') {
          if (
            !excludeMatcher.isEmpty &&
            excludeMatcher.isExcluded(
              target.baseName,
              target.baseName,
              false,
              target.baseName,
            )
          ) {
            walkState.excludedCount += 1;
            continue;
          }
          await waitForCapacity();
          if (stopped) return;
          pushItem({
            fullPath: target.resolved,
            relativePath: target.baseName,
            filename: target.baseName,
            size: target.stat.size,
          });
        }
      }
      inputsFinished = true;
      wakeDirWaiters();
      checkDone();
    } catch (err) {
      failWalk(err);
    }
  }

  const workerPromises = [];
  for (let i = 0; i < fsLimit; i += 1) {
    workerPromises.push(track(dirWorkerLoop()));
  }
  const seedPromise = track(seedInputs());

  try {
    while (true) {
      const next = await pullItem();
      if (next.done) break;
      yield next.value;
    }
    if (walkError) {
      throw walkError;
    }
  } finally {
    stopped = true;
    closeQueue();
    if (signal) {
      signal.removeEventListener('abort', onAbort);
    }
    await Promise.allSettled([
      seedPromise,
      ...workerPromises,
      ...Array.from(trackedPromises),
    ]);
  }
}

async function collectUploadItems(
  inputPaths,
  cwd = process.cwd(),
  options = {},
) {
  if (!Array.isArray(inputPaths) || inputPaths.length === 0) {
    throw new Error('At least one file or folder path is required.');
  }

  const fsLimit = normalizePositiveInt(
    options && options.fsConcurrency,
    DEFAULT_FS_CONCURRENCY,
  );
  const signal = (options && options.signal) || null;
  const excludeMatcher = compileExcludeMatcher(options.excludePatterns);
  const runLimited = createConcurrencyLimiter(fsLimit);
  const items = [];
  const skippedHidden = [];
  const walkState = { aborted: false, error: null, excludedCount: 0 };

  for (const rawInput of inputPaths) {
    if (signal && signal.aborted) {
      throw createAbortError('Upload cancelled.');
    }
    const target = await resolveInputTarget(rawInput, cwd, runLimited);
    if (target.type === 'dir') {
      if (
        !excludeMatcher.isEmpty &&
        excludeMatcher.isExcluded(
          target.baseName,
          target.baseName,
          true,
          target.baseName,
        )
      ) {
        walkState.excludedCount += 1;
        continue;
      }
      const sub = await walkDirectoryConcurrent(
        target.resolved,
        target.baseName,
        walkState,
        runLimited,
        excludeMatcher,
        '',
        signal,
      );
      if (walkState.aborted && walkState.error) {
        throw walkState.error;
      }
      if (signal && signal.aborted) {
        throw createAbortError('Upload cancelled.');
      }
      for (const item of sub.items) items.push(item);
      for (const hidden of sub.skippedHidden) skippedHidden.push(hidden);
    } else if (target.type === 'file') {
      if (
        !excludeMatcher.isEmpty &&
        excludeMatcher.isExcluded(
          target.baseName,
          target.baseName,
          false,
          target.baseName,
        )
      ) {
        walkState.excludedCount += 1;
        continue;
      }
      items.push({
        fullPath: target.resolved,
        relativePath: target.baseName,
        filename: target.baseName,
        size: target.stat.size,
      });
    }
  }

  if (items.length === 0) {
    const details = [];
    if (walkState.excludedCount > 0) {
      details.push(`${walkState.excludedCount} excluded by pattern`);
    }
    if (skippedHidden.length > 0) {
      details.push(`${skippedHidden.length} hidden item(s) skipped`);
    }
    const suffix = details.length > 0 ? ` (${details.join(', ')})` : '';
    throw new Error(
      `No transferable files found in the specified path(s)${suffix}.`,
    );
  }

  return { items, skippedHidden, excludedCount: walkState.excludedCount };
}

async function abortParallelUpload({
  baseUrl,
  fileId,
  pin = null,
  fetchImpl = fetch,
}) {
  if (!fileId) return;
  const headers = {
    'Content-Type': 'application/json',
  };
  if (pin) {
    headers['X-AirBridge-Pin'] = pin;
  }
  try {
    await fetchImpl(`${baseUrl}/api/upload-parallel/abort`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ fileId }),
    });
  } catch {
    // Best-effort abort cleanup
  }
}

async function uploadFileParallel(options) {
  const {
    baseUrl,
    item,
    recipients = [],
    sender = os.hostname(),
    pin = null,
    chunkSizeBytes = DEFAULT_PARALLEL_CHUNK_BYTES,
    concurrency = DEFAULT_PARALLEL_CONCURRENCY,
    fetchImpl = fetch,
    signal = null,
    onChunkBytes = null,
    throttleBytesPerSec = 0,
    bandwidthLimiter = null,
  } = options;

  const limiter = resolveUploadLimiter(bandwidthLimiter, throttleBytesPerSec);
  let chunkSize = Math.max(
    1,
    Math.min(
      MAX_PARALLEL_CHUNK_BYTES,
      Math.floor(Number(chunkSizeBytes) || DEFAULT_PARALLEL_CHUNK_BYTES),
    ),
  );
  if (
    limiter &&
    limiter.getRate() > 0 &&
    options.chunkSizeBytes === undefined
  ) {
    chunkSize = Math.min(
      chunkSize,
      Math.max(64 * 1024, Math.floor(limiter.getRate() / 2)),
    );
  }
  const totalSize = Math.max(0, Number(item.size) || 0);
  const totalChunks = Math.max(1, Math.ceil(totalSize / chunkSize));
  const workerCount = Math.min(
    Math.max(
      1,
      Math.floor(Number(concurrency) || DEFAULT_PARALLEL_CONCURRENCY),
    ),
    totalChunks,
  );
  const fileId = `cli_${crypto.randomBytes(12).toString('hex')}`;
  const senderName = sender || os.hostname();
  const hasRecipients = Array.isArray(recipients) && recipients.length > 0;
  const recipientsJson = hasRecipients ? JSON.stringify(recipients) : null;

  const headers = {};
  if (pin) {
    headers['X-AirBridge-Pin'] = pin;
  }

  const workerAbortController = new AbortController();
  const onExternalAbort = () => {
    workerAbortController.abort();
  };
  if (signal) {
    if (signal.aborted) {
      workerAbortController.abort();
    } else {
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  let fh = null;
  let nextChunk = 0;
  let firstError = null;
  let completedFile = null;
  let anyChunkSent = false;

  try {
    if (workerAbortController.signal.aborted) {
      throw createAbortError('Upload cancelled.');
    }

    fh = await fs.promises.open(item.fullPath, 'r');

    async function runWorker() {
      while (true) {
        if (firstError || workerAbortController.signal.aborted) return;
        const cIndex = nextChunk;
        if (cIndex >= totalChunks) return;
        nextChunk += 1;

        const offset = cIndex * chunkSize;
        const expectedLen = Math.max(
          0,
          Math.min(chunkSize, totalSize - offset),
        );
        let chunkBuf;
        if (expectedLen === 0) {
          chunkBuf = Buffer.alloc(0);
        } else {
          chunkBuf = Buffer.allocUnsafe(expectedLen);
          let bytesReadTotal = 0;
          while (bytesReadTotal < expectedLen) {
            const { bytesRead } = await fh.read(
              chunkBuf,
              bytesReadTotal,
              expectedLen - bytesReadTotal,
              offset + bytesReadTotal,
            );
            if (bytesRead === 0) {
              chunkBuf = chunkBuf.subarray(0, bytesReadTotal);
              break;
            }
            bytesReadTotal += bytesRead;
          }
        }

        if (workerAbortController.signal.aborted) {
          if (!firstError) firstError = createAbortError('Upload cancelled.');
          return;
        }

        if (limiter && limiter.getRate() > 0 && chunkBuf.length > 0) {
          try {
            await limiter.consume(
              chunkBuf.length,
              workerAbortController.signal,
            );
          } catch (err) {
            if (!firstError) {
              firstError = isAbortError(err, workerAbortController.signal)
                ? createAbortError('Upload cancelled.')
                : err;
            }
            workerAbortController.abort();
            return;
          }
        }

        // Metadata fields MUST precede the chunk stream for direct-write server handling
        const form = new FormData();
        form.append('fileId', fileId);
        form.append('chunkIndex', String(cIndex));
        form.append('totalChunks', String(totalChunks));
        form.append('chunkSize', String(chunkSize));
        form.append('filename', item.filename);
        form.append('relativePath', item.relativePath);
        form.append('fileSize', String(totalSize));
        form.append('sender', senderName);
        if (recipientsJson) {
          form.append('recipients', recipientsJson);
        }
        form.append('chunk', new Blob([chunkBuf]), item.filename);

        anyChunkSent = true;
        try {
          const response = await fetchImpl(`${baseUrl}/api/upload-parallel`, {
            method: 'POST',
            headers,
            body: form,
            signal: workerAbortController.signal,
          });

          let payload = null;
          try {
            payload = await response.json();
          } catch {
            payload = null;
          }

          if (!response.ok) {
            const reason =
              (payload && payload.error) ||
              `Parallel chunk upload failed with HTTP ${response.status}`;
            const err = new Error(reason);
            err.statusCode = response.status;
            if (
              response.status === 404 ||
              response.status === 405 ||
              response.status === 501
            ) {
              err.parallelUnsupported = true;
            }
            throw err;
          }

          if (typeof onChunkBytes === 'function') {
            onChunkBytes(chunkBuf.length, item.relativePath);
          }

          if (payload && payload.completed && payload.file) {
            completedFile = payload.file;
          }
        } catch (err) {
          if (!firstError) {
            firstError = isAbortError(err, signal)
              ? createAbortError('Upload cancelled.')
              : err;
          }
          workerAbortController.abort();
          return;
        }
      }
    }

    const workers = [];
    for (let i = 0; i < workerCount; i += 1) {
      workers.push(runWorker());
    }
    await Promise.all(workers);

    if (firstError) {
      throw firstError;
    }

    if (workerAbortController.signal.aborted) {
      throw createAbortError('Upload cancelled.');
    }

    return (
      completedFile || {
        name: item.filename,
        relativePath: item.relativePath,
        size: totalSize,
      }
    );
  } catch (err) {
    if (anyChunkSent && !(err && err.parallelUnsupported)) {
      await abortParallelUpload({ baseUrl, fileId, pin, fetchImpl });
    }
    throw err;
  } finally {
    if (signal) {
      signal.removeEventListener('abort', onExternalAbort);
    }
    if (fh) {
      await fh.close().catch(() => {});
    }
  }
}

async function uploadSmallBatch(options) {
  const {
    baseUrl,
    items,
    recipients = [],
    sender = os.hostname(),
    pin = null,
    fetchImpl = fetch,
    signal = null,
    progress = null,
    throttleBytesPerSec = 0,
    bandwidthLimiter = null,
    fsConcurrency = DEFAULT_FS_CONCURRENCY,
  } = options;

  const limiter = resolveUploadLimiter(bandwidthLimiter, throttleBytesPerSec);

  if (signal && signal.aborted) {
    throw createAbortError('Upload cancelled.');
  }

  const blobConcurrency = normalizePositiveInt(
    fsConcurrency,
    DEFAULT_FS_CONCURRENCY,
  );
  const blobs = await mapWithConcurrency(
    items,
    blobConcurrency,
    async (item) => {
      if (signal && signal.aborted) {
        throw createAbortError('Upload cancelled.');
      }
      return item.blob !== undefined
        ? item.blob
        : await fs.openAsBlob(item.fullPath);
    },
    { abortOnError: true },
  );

  if (signal && signal.aborted) {
    throw createAbortError('Upload cancelled.');
  }

  const form = new FormData();
  form.append('paths', JSON.stringify(items.map((item) => item.relativePath)));
  form.append('sender', sender || os.hostname());

  if (Array.isArray(recipients) && recipients.length > 0) {
    form.append('recipients', JSON.stringify(recipients));
  }

  let batchBytes = 0;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    form.append('files', blobs[i], item.filename);
    batchBytes += Number(item.size) || 0;
  }

  const headers = {};
  if (pin) {
    headers['X-AirBridge-Pin'] = pin;
  }

  if (progress && items.length > 0) {
    progress.update({ label: items[0].relativePath }, false);
  }

  if (limiter && limiter.getRate() > 0 && batchBytes > 0) {
    try {
      await limiter.consume(batchBytes, signal);
    } catch (err) {
      if (isAbortError(err, signal)) {
        throw createAbortError('Upload cancelled.');
      }
      throw err;
    }
  }

  let response;
  try {
    response = await fetchImpl(`${baseUrl}/api/upload`, {
      method: 'POST',
      headers,
      body: form,
      ...(signal ? { signal } : {}),
    });
  } catch (err) {
    if (isAbortError(err, signal)) {
      throw createAbortError('Upload cancelled.');
    }
    throw err;
  }

  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }

  if (!response.ok) {
    const reason =
      (payload && payload.error) ||
      `Upload failed with HTTP ${response.status}`;
    const err = new Error(reason);
    err.statusCode = response.status;
    throw err;
  }

  if (progress) {
    if (batchBytes > 0) {
      progress.addBytes(batchBytes);
    }
    for (const item of items) {
      progress.incrementFiles(item.relativePath);
    }
  }

  return payload;
}

async function uploadItems(options) {
  const {
    baseUrl,
    items,
    recipients = [],
    sender = os.hostname(),
    pin = null,
    fetchImpl = fetch,
    signal = null,
    progress = null,
    parallelThresholdBytes = DEFAULT_PARALLEL_THRESHOLD_BYTES,
    chunkSizeBytes = DEFAULT_PARALLEL_CHUNK_BYTES,
    concurrency = DEFAULT_PARALLEL_CONCURRENCY,
    throttleBytesPerSec = 0,
    bandwidthLimiter = null,
  } = options;

  const limiter = resolveUploadLimiter(bandwidthLimiter, throttleBytesPerSec);

  const threshold = Math.max(
    1,
    Number(parallelThresholdBytes) || DEFAULT_PARALLEL_THRESHOLD_BYTES,
  );
  const totalBytes = items.reduce(
    (sum, item) => sum + (Number(item.size) || 0),
    0,
  );

  if (progress) {
    progress.start({
      phase: 'Uploading',
      totalBytes,
      totalFiles: items.length,
      label: items.length === 1 ? items[0].relativePath : '',
    });
  }

  const largeItems = [];
  const smallItems = [];
  for (const item of items) {
    if (item.fullPath && (Number(item.size) || 0) >= threshold) {
      largeItems.push(item);
    } else {
      smallItems.push(item);
    }
  }

  const uploadedFiles = [];
  let parallelSupported = true;
  let lastPayload = null;

  try {
    for (let i = 0; i < largeItems.length; i += 1) {
      const item = largeItems[i];
      if (!parallelSupported) {
        smallItems.push(item);
        continue;
      }

      if (progress) {
        progress.update({ label: item.relativePath }, false);
      }

      try {
        const fileInfo = await uploadFileParallel({
          baseUrl,
          item,
          recipients,
          sender,
          pin,
          ...(options.chunkSizeBytes !== undefined ? { chunkSizeBytes } : {}),
          concurrency,
          fetchImpl,
          signal,
          bandwidthLimiter: limiter,
          onChunkBytes: progress
            ? (delta, label) => progress.addBytes(delta, label)
            : null,
        });
        uploadedFiles.push(fileInfo);
        if (progress) {
          progress.incrementFiles(item.relativePath);
        }
      } catch (err) {
        if (err && err.parallelUnsupported) {
          parallelSupported = false;
          smallItems.push(item);
          continue;
        }
        throw err;
      }
    }

    if (smallItems.length > 0) {
      const batchRes = await uploadSmallBatch({
        baseUrl,
        items: smallItems,
        recipients,
        sender,
        pin,
        fetchImpl,
        signal,
        progress,
        bandwidthLimiter: limiter,
      });
      lastPayload = batchRes;
      if (Array.isArray(batchRes && batchRes.files)) {
        uploadedFiles.push(...batchRes.files);
      }
    }
  } finally {
    if (progress) {
      progress.finish();
    }
  }

  return {
    ...(lastPayload && typeof lastPayload === 'object' ? lastPayload : {}),
    success: true,
    files: uploadedFiles,
  };
}

async function uploadStdin(options) {
  const {
    baseUrl,
    stdin = process.stdin,
    filename,
    recipients = [],
    sender = os.hostname(),
    pin = null,
    fetchImpl = fetch,
    signal = null,
    progress = null,
    parallelThresholdBytes = DEFAULT_PARALLEL_THRESHOLD_BYTES,
    chunkSizeBytes = DEFAULT_PARALLEL_CHUNK_BYTES,
    concurrency = DEFAULT_PARALLEL_CONCURRENCY,
    throttleBytesPerSec = 0,
    bandwidthLimiter = null,
  } = options;

  const limiter = resolveUploadLimiter(bandwidthLimiter, throttleBytesPerSec);

  const safeName = sanitizeStdinFilename(filename);
  const threshold = Math.max(
    1,
    Number(parallelThresholdBytes) || DEFAULT_PARALLEL_THRESHOLD_BYTES,
  );

  if (progress) {
    progress.start({
      phase: 'Reading stdin',
      totalBytes: null,
      totalFiles: 1,
      label: safeName,
    });
  }

  let bufferedChunks = [];
  let totalRead = 0;
  let tempPath = null;
  let tempStream = null;

  try {
    for await (const rawChunk of stdin) {
      if (signal && signal.aborted) {
        throw createAbortError('Upload cancelled.');
      }
      const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      if (buf.length === 0) continue;
      totalRead += buf.length;

      if (!tempStream && totalRead <= threshold) {
        bufferedChunks.push(buf);
      } else {
        if (!tempStream) {
          tempPath = path.join(
            os.tmpdir(),
            `airbridge-stdin-${crypto.randomBytes(8).toString('hex')}.tmp`,
          );
          tempStream = fs.createWriteStream(tempPath, { mode: 0o600 });
          for (const prev of bufferedChunks) {
            tempStream.write(prev);
          }
          bufferedChunks = [];
        }
        if (!tempStream.write(buf)) {
          await new Promise((resolve, reject) => {
            tempStream.once('drain', resolve);
            tempStream.once('error', reject);
          });
        }
      }

      if (progress) {
        progress.addBytes(buf.length, safeName);
      }
    }

    if (tempStream) {
      await new Promise((resolve, reject) => {
        tempStream.once('error', reject);
        tempStream.end(() => resolve());
      });
      tempStream = null;

      return await uploadItems({
        baseUrl,
        items: [
          {
            fullPath: tempPath,
            relativePath: safeName,
            filename: safeName,
            size: totalRead,
          },
        ],
        recipients,
        sender,
        pin,
        fetchImpl,
        signal,
        progress,
        parallelThresholdBytes: threshold,
        ...(options.chunkSizeBytes !== undefined ? { chunkSizeBytes } : {}),
        concurrency,
        bandwidthLimiter: limiter,
      });
    }

    const payloadBuf = Buffer.concat(bufferedChunks, totalRead);
    if (progress) {
      progress.start({
        phase: 'Uploading',
        totalBytes: totalRead,
        totalFiles: 1,
        label: safeName,
      });
    }

    const res = await uploadSmallBatch({
      baseUrl,
      items: [
        {
          blob: new Blob([payloadBuf]),
          relativePath: safeName,
          filename: safeName,
          size: totalRead,
        },
      ],
      recipients,
      sender,
      pin,
      fetchImpl,
      signal,
      progress,
      bandwidthLimiter: limiter,
    });
    return res;
  } finally {
    if (progress) {
      progress.finish();
    }
    if (tempStream && !tempStream.destroyed) {
      tempStream.destroy();
    }
    if (tempPath) {
      await fs.promises.unlink(tempPath).catch(() => {});
    }
  }
}

/**
 * Streams discovered files from `walkUploadItems` directly into bounded
 * `uploadSmallBatch` HTTP requests and `uploadFileParallel` transfers so
 * network transmission starts while directory traversal is still running.
 *
 * Behavioral tradeoffs:
 * - Splitting small files across multiple `POST /api/upload` requests emits
 *   multiple server upload notifications (one per completed batch) instead of
 *   a single batch notification, and omits upfront percentage bar / ETA in
 *   `bin/lib/progress.js` until directory discovery completes (showing live
 *   transferred bytes, speed, elapsed duration, and completed file count in
 *   the meantime).
 *
 * Failure-mode tradeoff:
 * - Because earlier batches are transmitted while deeper subdirectories are
 *   still being traversed, a late directory-walk error (such as a permission
 *   error on a deep subdirectory) leaves any previously completed batches
 *   already uploaded on the server.
 */
async function uploadPathsStreaming(options) {
  const {
    baseUrl,
    inputPaths,
    cwd = process.cwd(),
    excludePatterns = [],
    recipients = [],
    sender = os.hostname(),
    pin = null,
    fetchImpl = fetch,
    signal = null,
    progress = null,
    parallelThresholdBytes = DEFAULT_PARALLEL_THRESHOLD_BYTES,
    chunkSizeBytes = DEFAULT_PARALLEL_CHUNK_BYTES,
    concurrency = DEFAULT_PARALLEL_CONCURRENCY,
    throttleBytesPerSec = 0,
    bandwidthLimiter = null,
    fsConcurrency = DEFAULT_FS_CONCURRENCY,
    smallBatchMaxFiles = DEFAULT_SMALL_BATCH_MAX_FILES,
    smallBatchMaxBytes = DEFAULT_SMALL_BATCH_MAX_BYTES,
    maxInflightSmallBatches = DEFAULT_MAX_INFLIGHT_SMALL_BATCHES,
    highWaterMark = DEFAULT_STREAM_HIGH_WATER_MARK,
  } = options;

  const limiter = resolveUploadLimiter(bandwidthLimiter, throttleBytesPerSec);

  const threshold = Math.max(
    1,
    Number(parallelThresholdBytes) || DEFAULT_PARALLEL_THRESHOLD_BYTES,
  );
  const batchMaxFiles = normalizePositiveInt(
    smallBatchMaxFiles,
    DEFAULT_SMALL_BATCH_MAX_FILES,
  );
  const batchMaxBytes = normalizePositiveInt(
    smallBatchMaxBytes,
    DEFAULT_SMALL_BATCH_MAX_BYTES,
  );
  // Cap active HTTP small-batch requests at 1 or 2 to avoid overwhelming the server or FDs
  const maxInflight = normalizePositiveInt(
    maxInflightSmallBatches,
    DEFAULT_MAX_INFLIGHT_SMALL_BATCHES,
    2,
  );
  const fsLimit = normalizePositiveInt(fsConcurrency, DEFAULT_FS_CONCURRENCY);

  const coordinatorAbort = new AbortController();
  const onExternalAbort = () => {
    coordinatorAbort.abort();
  };
  if (signal) {
    if (signal.aborted) {
      coordinatorAbort.abort();
    } else {
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const walkState = {
    skippedHidden: [],
    excludedCount: 0,
    discoveredFiles: 0,
    discoveredBytes: 0,
  };
  const uploadedFiles = [];
  const inflightBatches = new Set();
  let pendingSmallBatch = [];
  let pendingSmallBytes = 0;
  let parallelSupported = true;
  let lastPayload = null;
  let firstError = null;
  let yieldedCount = 0;
  let discoveryComplete = false;

  if (progress) {
    progress.start({
      phase: 'Uploading',
      totalBytes: null,
      totalFiles: null,
      label: '',
    });
  }

  async function waitForBatchSlot() {
    while (inflightBatches.size >= maxInflight) {
      await Promise.race(inflightBatches);
      if (firstError) {
        throw firstError;
      }
    }
  }

  async function dispatchSmallBatch(batch) {
    if (!batch || batch.length === 0) return;
    await waitForBatchSlot();
    if (firstError) {
      throw firstError;
    }
    if (coordinatorAbort.signal.aborted) {
      throw createAbortError('Upload cancelled.');
    }

    const batchPromise = (async () => {
      try {
        const batchRes = await uploadSmallBatch({
          baseUrl,
          items: batch,
          recipients,
          sender,
          pin,
          fetchImpl,
          signal: coordinatorAbort.signal,
          progress,
          bandwidthLimiter: limiter,
          fsConcurrency: fsLimit,
        });
        lastPayload = batchRes;
        if (Array.isArray(batchRes && batchRes.files)) {
          uploadedFiles.push(...batchRes.files);
        }
      } catch (err) {
        if (!firstError) {
          firstError = isAbortError(err, coordinatorAbort.signal)
            ? createAbortError('Upload cancelled.')
            : err;
        }
        coordinatorAbort.abort();
      }
    })();

    inflightBatches.add(batchPromise);
    batchPromise.finally(() => {
      inflightBatches.delete(batchPromise);
    });
  }

  async function enqueueSmallItem(item) {
    const itemBytes = Math.max(0, Number(item.size) || 0);
    if (
      pendingSmallBatch.length > 0 &&
      (pendingSmallBatch.length >= batchMaxFiles ||
        pendingSmallBytes + itemBytes > batchMaxBytes)
    ) {
      const toSend = pendingSmallBatch;
      pendingSmallBatch = [];
      pendingSmallBytes = 0;
      await dispatchSmallBatch(toSend);
    }

    pendingSmallBatch.push(item);
    pendingSmallBytes += itemBytes;

    if (
      pendingSmallBatch.length >= batchMaxFiles ||
      pendingSmallBytes >= batchMaxBytes
    ) {
      const toSend = pendingSmallBatch;
      pendingSmallBatch = [];
      pendingSmallBytes = 0;
      await dispatchSmallBatch(toSend);
    }
  }

  try {
    if (coordinatorAbort.signal.aborted) {
      throw createAbortError('Upload cancelled.');
    }

    const walker = walkUploadItems(inputPaths, cwd, {
      excludePatterns,
      signal: coordinatorAbort.signal,
      fsConcurrency: fsLimit,
      highWaterMark,
      state: walkState,
      onDiscoveryComplete: ({ discoveredFiles, discoveredBytes }) => {
        discoveryComplete = true;
        if (
          progress &&
          !coordinatorAbort.signal.aborted &&
          discoveredFiles > 0
        ) {
          progress.update(
            {
              totalBytes: discoveredBytes,
              totalFiles: discoveredFiles,
            },
            false,
          );
        }
      },
    });

    for await (const item of walker) {
      if (firstError) {
        throw firstError;
      }
      if (coordinatorAbort.signal.aborted) {
        throw createAbortError('Upload cancelled.');
      }

      yieldedCount += 1;
      const itemSize = Number(item.size) || 0;

      if (item.fullPath && itemSize >= threshold) {
        if (!parallelSupported) {
          await enqueueSmallItem(item);
          continue;
        }

        if (progress) {
          progress.update({ label: item.relativePath }, false);
        }

        try {
          const fileInfo = await uploadFileParallel({
            baseUrl,
            item,
            recipients,
            sender,
            pin,
            chunkSizeBytes,
            concurrency,
            bandwidthLimiter: limiter,
            fetchImpl,
            signal: coordinatorAbort.signal,
            onChunkBytes: progress
              ? (delta, label) => progress.addBytes(delta, label)
              : null,
          });
          uploadedFiles.push(fileInfo);
          if (progress) {
            progress.incrementFiles(item.relativePath);
          }
        } catch (err) {
          if (err && err.parallelUnsupported) {
            parallelSupported = false;
            await enqueueSmallItem(item);
            continue;
          }
          throw err;
        }
      } else {
        await enqueueSmallItem(item);
      }
    }

    if (firstError) {
      throw firstError;
    }

    if (yieldedCount === 0) {
      throw new Error('No transferable files found in the specified path(s).');
    }

    if (progress && !discoveryComplete) {
      progress.update(
        {
          totalBytes: walkState.discoveredBytes,
          totalFiles: walkState.discoveredFiles,
        },
        false,
      );
    }

    if (pendingSmallBatch.length > 0) {
      const toSend = pendingSmallBatch;
      pendingSmallBatch = [];
      pendingSmallBytes = 0;
      await dispatchSmallBatch(toSend);
    }

    if (inflightBatches.size > 0) {
      await Promise.all(Array.from(inflightBatches));
    }

    if (firstError) {
      throw firstError;
    }

    if (coordinatorAbort.signal.aborted) {
      throw createAbortError('Upload cancelled.');
    }

    if (progress) {
      progress.update(
        {
          totalBytes: walkState.discoveredBytes,
          totalFiles: walkState.discoveredFiles,
        },
        true,
      );
    }

    return {
      ...(lastPayload && typeof lastPayload === 'object' ? lastPayload : {}),
      success: true,
      files: uploadedFiles,
      skippedHidden: walkState.skippedHidden,
      excludedCount: walkState.excludedCount,
    };
  } catch (err) {
    coordinatorAbort.abort();
    if (inflightBatches.size > 0) {
      await Promise.allSettled(Array.from(inflightBatches));
    }
    if (firstError) {
      throw firstError;
    }
    if (isAbortError(err, coordinatorAbort.signal)) {
      throw createAbortError('Upload cancelled.');
    }
    throw err;
  } finally {
    if (signal) {
      signal.removeEventListener('abort', onExternalAbort);
    }
    if (progress) {
      progress.finish();
    }
  }
}

module.exports = {
  DEFAULT_PARALLEL_THRESHOLD_BYTES,
  DEFAULT_PARALLEL_CHUNK_BYTES,
  DEFAULT_PARALLEL_CONCURRENCY,
  DEFAULT_FS_CONCURRENCY,
  DEFAULT_SMALL_BATCH_MAX_FILES,
  DEFAULT_SMALL_BATCH_MAX_BYTES,
  DEFAULT_MAX_INFLIGHT_SMALL_BATCHES,
  DEFAULT_STREAM_HIGH_WATER_MARK,
  sanitizeStdinFilename,
  walkUploadItems,
  collectUploadItems,
  abortParallelUpload,
  uploadFileParallel,
  uploadSmallBatch,
  uploadItems,
  uploadPathsStreaming,
  uploadStdin,
};
