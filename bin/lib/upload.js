'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { compileExcludeMatcher } = require('../../server/lib/excludePatterns');
const { createBandwidthLimiter } = require('../../server/lib/bandwidthLimiter');

const DEFAULT_PARALLEL_THRESHOLD_BYTES = 8 * 1024 * 1024; // 8 MiB
const DEFAULT_PARALLEL_CHUNK_BYTES = 4 * 1024 * 1024; // 4 MiB
const MAX_PARALLEL_CHUNK_BYTES = 64 * 1024 * 1024; // 64 MiB
const DEFAULT_PARALLEL_CONCURRENCY = 4;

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

async function walkDirectory(
  dirPath,
  prefixPosix,
  items,
  skippedHidden,
  excludeMatcher = null,
  withinRootPrefix = '',
  stats = null,
) {
  const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (entry.name.startsWith('.')) {
      skippedHidden.push(`${prefixPosix}/${entry.name}`);
      continue;
    }
    if (entry.isSymbolicLink()) {
      continue;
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
      if (stats) stats.excludedCount += 1;
      continue;
    }

    if (entry.isDirectory()) {
      await walkDirectory(
        fullPath,
        relPosix,
        items,
        skippedHidden,
        excludeMatcher,
        relWithinRoot,
        stats,
      );
    } else if (entry.isFile()) {
      const stat = await fs.promises.stat(fullPath);
      items.push({
        fullPath,
        relativePath: relPosix,
        filename: entry.name,
        size: stat.size,
      });
    }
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

  const excludeMatcher = compileExcludeMatcher(options.excludePatterns);
  const items = [];
  const skippedHidden = [];
  const stats = { excludedCount: 0 };

  for (const rawInput of inputPaths) {
    const resolved = path.resolve(cwd, rawInput);
    let stat;
    try {
      stat = await fs.promises.stat(resolved);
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
      if (
        !excludeMatcher.isEmpty &&
        excludeMatcher.isExcluded(baseName, baseName, true, baseName)
      ) {
        stats.excludedCount += 1;
        continue;
      }
      await walkDirectory(
        resolved,
        baseName,
        items,
        skippedHidden,
        excludeMatcher,
        '',
        stats,
      );
    } else if (stat.isFile()) {
      if (baseName.startsWith('.')) {
        throw new Error(
          `Hidden dot-prefixed files are not supported by AirBridge: ${rawInput}`,
        );
      }
      if (
        !excludeMatcher.isEmpty &&
        excludeMatcher.isExcluded(baseName, baseName, false, baseName)
      ) {
        stats.excludedCount += 1;
        continue;
      }
      items.push({
        fullPath: resolved,
        relativePath: baseName,
        filename: baseName,
        size: stat.size,
      });
    } else {
      throw new Error(`Unsupported file type: ${rawInput}`);
    }
  }

  if (items.length === 0) {
    throw new Error('No transferable files found in the specified path(s).');
  }

  return { items, skippedHidden, excludedCount: stats.excludedCount };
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
  } = options;

  const limiter = resolveUploadLimiter(bandwidthLimiter, throttleBytesPerSec);

  const form = new FormData();
  form.append('paths', JSON.stringify(items.map((item) => item.relativePath)));
  form.append('sender', sender || os.hostname());

  if (Array.isArray(recipients) && recipients.length > 0) {
    form.append('recipients', JSON.stringify(recipients));
  }

  let batchBytes = 0;
  for (const item of items) {
    const blob =
      item.blob !== undefined ? item.blob : await fs.openAsBlob(item.fullPath);
    form.append('files', blob, item.filename);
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

module.exports = {
  DEFAULT_PARALLEL_THRESHOLD_BYTES,
  DEFAULT_PARALLEL_CHUNK_BYTES,
  DEFAULT_PARALLEL_CONCURRENCY,
  sanitizeStdinFilename,
  collectUploadItems,
  abortParallelUpload,
  uploadFileParallel,
  uploadItems,
  uploadStdin,
};
