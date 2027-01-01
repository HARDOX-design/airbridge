'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Readable, Transform } = require('node:stream');
const { createBandwidthLimiter } = require('../../server/lib/bandwidthLimiter');
const {
  buildAuthHeaders,
  parseErrorResponse,
  parseJsonResponse,
} = require('./httpHelpers');
const { createAbortError, isAbortError } = require('./transferHelpers');
const {
  ABENC2_DEFAULT_CHUNK_SIZE,
  appendEncryptedExtension,
  createAbenc2StreamEncryptor,
} = require('./e2ee');
const {
  sanitizeStdinFilename,
  walkUploadItems,
  generateTransferFileId,
} = require('./upload');

const DEFAULT_DIRECT_TIMEOUT_MS = 10000;
const ACTIVE_FLOW_BYTES_THRESHOLD = 4 * 1024 * 1024; // 4 MiB exceeds loopback TCP receive buffer
const ACTIVE_FLOW_MIN_ELAPSED_MS = 1000;
const ACTIVE_FLOW_MIN_BYTES_AFTER_ELAPSED = 512 * 1024; // 512 KiB

const DIRECT_FALLBACK_REASONS = Object.freeze({
  OFFLINE: 'offline',
  DECLINED: 'declined',
  TIMEOUT: 'timeout',
  UNSUPPORTED: 'unsupported',
  RATE_LIMITED: 'rate_limited',
});

class DirectPipeFallbackError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = 'DirectPipeFallbackError';
    this.fallbackReason = options.fallbackReason || 'unavailable';
    this.statusCode =
      typeof options.statusCode === 'number' ? options.statusCode : undefined;
    this.bytesFlowed = Boolean(options.bytesFlowed);
    this.stdinBytesConsumed = Boolean(options.stdinBytesConsumed);
  }
}

function isDirectPipeFallbackError(err) {
  return Boolean(
    err &&
    (err instanceof DirectPipeFallbackError ||
      err.name === 'DirectPipeFallbackError') &&
    !err.bytesFlowed &&
    !err.stdinBytesConsumed,
  );
}

function extractCookieHeader(response) {
  if (!response || !response.headers) return '';
  let rawCookies = [];
  if (typeof response.headers.getSetCookie === 'function') {
    const list = response.headers.getSetCookie();
    if (Array.isArray(list)) {
      rawCookies = list;
    }
  }
  if (rawCookies.length === 0 && typeof response.headers.get === 'function') {
    const single = response.headers.get('set-cookie');
    if (typeof single === 'string' && single.trim()) {
      rawCookies = [single];
    }
  }

  const pairs = [];
  for (const raw of rawCookies) {
    if (typeof raw !== 'string') continue;
    const firstPart = raw.split(';')[0].trim();
    if (firstPart && firstPart.includes('=')) {
      pairs.push(firstPart);
    }
  }
  return pairs.join('; ');
}

function buildDirectPipeHeaders(identity, pin, extraHeaders = {}) {
  const headers = buildAuthHeaders(pin, extraHeaders);
  if (identity && identity.cookieHeader) {
    headers.Cookie = identity.cookieHeader;
  }
  if (identity && identity.deviceToken) {
    headers['X-AirBridge-Device-Token'] = identity.deviceToken;
  }
  return headers;
}

async function bootstrapDirectPipeIdentity({
  baseUrl,
  pin = null,
  fetchImpl = fetch,
  signal = null,
}) {
  const res = await fetchImpl(`${baseUrl}/api/info`, {
    method: 'GET',
    headers: buildAuthHeaders(pin),
    ...(signal ? { signal } : {}),
  });
  const payload = await parseJsonResponse(
    res,
    'Failed to query server info for Direct Pipe',
  );
  if (payload && payload.directDropSupported === false) {
    throw new DirectPipeFallbackError(
      'Direct pipe is not supported by this server',
      {
        fallbackReason: DIRECT_FALLBACK_REASONS.UNSUPPORTED,
        statusCode: 501,
      },
    );
  }
  const cookieHeader = extractCookieHeader(res);
  const deviceToken =
    payload && typeof payload.deviceToken === 'string' && payload.deviceToken
      ? payload.deviceToken.trim()
      : '';
  const deviceId =
    payload && typeof payload.deviceId === 'string' && payload.deviceId
      ? payload.deviceId.trim()
      : '';

  return {
    cookieHeader,
    deviceToken,
    deviceId,
  };
}

async function declineDirectPipeOffer({
  baseUrl,
  pipeId,
  identity,
  pin = null,
  fetchImpl = fetch,
}) {
  if (!pipeId) return;
  try {
    await fetchImpl(
      `${baseUrl}/api/direct-pipe/${encodeURIComponent(pipeId)}/decline`,
      {
        method: 'POST',
        headers: buildDirectPipeHeaders(identity, pin),
      },
    );
  } catch {
    // Best-effort cleanup; ignore network errors while aborting an offer
  }
}

async function submitDirectPipeOffer({
  baseUrl,
  identity,
  pin = null,
  targetId,
  filename,
  relativePath = '',
  size = 0,
  contentType = 'application/octet-stream',
  senderName = 'AirBridge CLI',
  batchId = '',
  batchIndex = 0,
  batchTotal = 0,
  fileId = '',
  fetchImpl = fetch,
  signal = null,
}) {
  const body = {
    targetId,
    filename,
    size,
    contentType,
    senderName,
  };
  if (relativePath) {
    body.relativePath = relativePath;
  }
  if (fileId) {
    body.fileId = fileId;
  }
  if (batchId && batchTotal > 1) {
    body.batchId = batchId;
    body.batchIndex = batchIndex;
    body.batchTotal = batchTotal;
  }

  const res = await fetchImpl(`${baseUrl}/api/direct-pipe/offer`, {
    method: 'POST',
    headers: buildDirectPipeHeaders(identity, pin, {
      'Content-Type': 'application/json',
    }),
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });

  if (!res || !res.ok) {
    const err = await parseErrorResponse(
      res,
      'Failed to create Direct Pipe offer',
    );
    const status = res ? res.status : undefined;
    if (status === 404) {
      throw new DirectPipeFallbackError(err.message, {
        fallbackReason: DIRECT_FALLBACK_REASONS.OFFLINE,
        statusCode: 404,
      });
    }
    if (status === 501) {
      throw new DirectPipeFallbackError(err.message, {
        fallbackReason: DIRECT_FALLBACK_REASONS.UNSUPPORTED,
        statusCode: 501,
      });
    }
    if (status === 429) {
      throw new DirectPipeFallbackError(err.message, {
        fallbackReason: DIRECT_FALLBACK_REASONS.RATE_LIMITED,
        statusCode: 429,
      });
    }
    throw err;
  }

  const payload = await parseJsonResponse(
    res,
    'Failed to parse Direct Pipe offer response',
  );
  if (!payload || !payload.offer || !payload.offer.pipeId) {
    throw new Error('Server returned an invalid Direct Pipe offer response.');
  }
  return payload;
}

function createMonitoredBodyStream(
  sourceStream,
  {
    bandwidthLimiter = null,
    encryptor = null,
    signal = null,
    onChunk = null,
    onStdinConsumed = null,
  } = {},
) {
  let prefixPushed = false;
  const monitor = new Transform({
    async transform(chunk, _encoding, callback) {
      try {
        if (
          chunk &&
          chunk.length > 0 &&
          typeof onStdinConsumed === 'function'
        ) {
          onStdinConsumed();
        }
        const outBuffers = [];
        if (encryptor) {
          if (!prefixPushed) {
            prefixPushed = true;
            outBuffers.push(encryptor.prefixBytes);
          }
          const frames = encryptor.pushPlaintext(chunk);
          for (const frame of frames) {
            outBuffers.push(frame);
          }
        } else {
          outBuffers.push(chunk);
        }

        for (const buf of outBuffers) {
          if (buf.length === 0) continue;
          if (bandwidthLimiter) {
            await bandwidthLimiter.acquire(buf.length, signal);
          }
          if (typeof onChunk === 'function') {
            onChunk(buf.length);
          }
          this.push(buf);
        }
        callback();
      } catch (err) {
        callback(err);
      }
    },
    async flush(callback) {
      try {
        if (encryptor) {
          if (!prefixPushed) {
            prefixPushed = true;
            const prefix = encryptor.prefixBytes;
            if (bandwidthLimiter) {
              await bandwidthLimiter.acquire(prefix.length, signal);
            }
            if (typeof onChunk === 'function') {
              onChunk(prefix.length);
            }
            this.push(prefix);
          }
          const finalFrame = encryptor.finish();
          if (finalFrame.length > 0) {
            if (bandwidthLimiter) {
              await bandwidthLimiter.acquire(finalFrame.length, signal);
            }
            if (typeof onChunk === 'function') {
              onChunk(finalFrame.length);
            }
            this.push(finalFrame);
          }
        }
        callback();
      } catch (err) {
        callback(err);
      }
    },
  });

  const onSourceError = (err) => {
    monitor.destroy(err);
  };
  sourceStream.on('error', onSourceError);
  monitor.on('close', () => {
    sourceStream.removeListener('error', onSourceError);
  });
  sourceStream.pipe(monitor);
  return monitor;
}

async function uploadDirectPipeStream({
  baseUrl,
  pipeId,
  identity,
  pin = null,
  sourceStream,
  contentLength = null,
  directTimeoutMs = DEFAULT_DIRECT_TIMEOUT_MS,
  bandwidthLimiter = null,
  encryptor = null,
  fetchImpl = fetch,
  signal = null,
  onBytesSent = null,
  isStdin = false,
  canFallback = true,
}) {
  const attemptAbort = new AbortController();
  let timedOut = false;
  let bytesFlowed = false;
  let stdinBytesConsumed = false;
  let bytesSent = 0;
  let negotiationTimer = null;
  const startedAt = Date.now();

  const clearNegotiationTimer = () => {
    if (negotiationTimer !== null) {
      clearTimeout(negotiationTimer);
      negotiationTimer = null;
    }
  };

  const onExternalAbort = () => {
    clearNegotiationTimer();
    attemptAbort.abort(createAbortError('Direct pipe upload cancelled.'));
  };
  if (signal) {
    if (signal.aborted) {
      throw createAbortError('Direct pipe upload cancelled.');
    }
    signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const effectiveTimeoutMs =
    Number.isFinite(directTimeoutMs) && directTimeoutMs > 0
      ? directTimeoutMs
      : DEFAULT_DIRECT_TIMEOUT_MS;

  negotiationTimer = setTimeout(() => {
    negotiationTimer = null;
    if (bytesFlowed) return;
    timedOut = true;
    attemptAbort.abort(
      createAbortError('Receiver did not accept direct transfer in time'),
    );
  }, effectiveTimeoutMs);

  const monitoredStream = createMonitoredBodyStream(sourceStream, {
    bandwidthLimiter,
    encryptor,
    signal: attemptAbort.signal,
    onStdinConsumed: isStdin
      ? () => {
          stdinBytesConsumed = true;
        }
      : null,
    onChunk: (len) => {
      bytesSent += len;
      if (typeof onBytesSent === 'function') {
        onBytesSent(len);
      }
      if (!bytesFlowed) {
        const elapsed = Date.now() - startedAt;
        if (
          bytesSent >= ACTIVE_FLOW_BYTES_THRESHOLD ||
          (elapsed >= ACTIVE_FLOW_MIN_ELAPSED_MS &&
            bytesSent >= ACTIVE_FLOW_MIN_BYTES_AFTER_ELAPSED)
        ) {
          bytesFlowed = true;
          clearNegotiationTimer();
        }
      }
    },
  });

  const headers = buildDirectPipeHeaders(identity, pin, {
    'Content-Type': 'application/octet-stream',
  });
  if (
    typeof contentLength === 'number' &&
    Number.isFinite(contentLength) &&
    contentLength >= 0 &&
    !encryptor
  ) {
    headers['Content-Length'] = String(Math.floor(contentLength));
  }

  try {
    const res = await fetchImpl(
      `${baseUrl}/api/direct-pipe/${encodeURIComponent(pipeId)}/upload`,
      {
        method: 'POST',
        headers,
        body: Readable.toWeb(monitoredStream),
        duplex: 'half',
        signal: attemptAbort.signal,
      },
    );

    clearNegotiationTimer();

    if (!res || !res.ok) {
      const err = await parseErrorResponse(res, 'Direct pipe upload failed');
      const status = res ? res.status : undefined;
      if (status === 410) {
        const reason = /did not accept in time|timeout/i.test(err.message)
          ? DIRECT_FALLBACK_REASONS.TIMEOUT
          : DIRECT_FALLBACK_REASONS.DECLINED;
        if (isStdin && stdinBytesConsumed) {
          const fatalErr = new Error(
            `Direct pipe ${reason} after stdin bytes were consumed; cannot fall back to Vault.`,
          );
          fatalErr.statusCode = 410;
          fatalErr.stdinBytesConsumed = true;
          throw fatalErr;
        }
        if (canFallback && !bytesFlowed) {
          throw new DirectPipeFallbackError(err.message, {
            fallbackReason: reason,
            statusCode: 410,
          });
        }
      }
      if (
        status === 404 &&
        canFallback &&
        !bytesFlowed &&
        !stdinBytesConsumed
      ) {
        throw new DirectPipeFallbackError(err.message, {
          fallbackReason: DIRECT_FALLBACK_REASONS.DECLINED,
          statusCode: 404,
        });
      }
      if (
        status === 501 &&
        canFallback &&
        !bytesFlowed &&
        !stdinBytesConsumed
      ) {
        throw new DirectPipeFallbackError(err.message, {
          fallbackReason: DIRECT_FALLBACK_REASONS.UNSUPPORTED,
          statusCode: 501,
        });
      }
      err.bytesFlowed = true;
      if (stdinBytesConsumed) {
        err.stdinBytesConsumed = true;
      }
      throw err;
    }

    const payload = await parseJsonResponse(
      res,
      'Failed to parse Direct Pipe upload response',
    );
    return {
      bytes:
        payload && Number.isFinite(Number(payload.bytes))
          ? Number(payload.bytes)
          : bytesSent,
      transferred:
        payload && Number.isFinite(Number(payload.transferred))
          ? Number(payload.transferred)
          : bytesSent,
      speedBps:
        payload && Number.isFinite(Number(payload.speedBps))
          ? Number(payload.speedBps)
          : 0,
    };
  } catch (err) {
    clearNegotiationTimer();
    if (timedOut) {
      await declineDirectPipeOffer({
        baseUrl,
        pipeId,
        identity,
        pin,
        fetchImpl,
      });
      if (isStdin && stdinBytesConsumed) {
        const fatalErr = new Error(
          'Direct pipe timed out after stdin bytes were consumed; cannot fall back to Vault.',
        );
        fatalErr.statusCode = 410;
        fatalErr.stdinBytesConsumed = true;
        throw fatalErr;
      }
      if (canFallback) {
        throw new DirectPipeFallbackError(
          'Receiver did not accept direct transfer in time',
          {
            fallbackReason: DIRECT_FALLBACK_REASONS.TIMEOUT,
            statusCode: 410,
          },
        );
      }
      throw new Error('Receiver did not accept direct transfer in time');
    }
    if (signal && signal.aborted && isAbortError(err, attemptAbort.signal)) {
      await declineDirectPipeOffer({
        baseUrl,
        pipeId,
        identity,
        pin,
        fetchImpl,
      });
      throw createAbortError('Upload cancelled.');
    }
    if (
      isStdin &&
      stdinBytesConsumed &&
      !(err instanceof DirectPipeFallbackError)
    ) {
      const detail = err && err.message ? err.message : String(err);
      if (!/stdin bytes were consumed/i.test(detail)) {
        const fatalErr = new Error(
          `Direct pipe stream aborted after stdin bytes were consumed (${detail}); cannot fall back to Vault.`,
        );
        fatalErr.stdinBytesConsumed = true;
        fatalErr.bytesFlowed = true;
        throw fatalErr;
      }
    }
    throw err;
  } finally {
    clearNegotiationTimer();
    if (signal) {
      signal.removeEventListener('abort', onExternalAbort);
    }
    if (!monitoredStream.destroyed) {
      monitoredStream.destroy();
    }
    if (
      !isStdin &&
      sourceStream &&
      typeof sourceStream.destroy === 'function'
    ) {
      if (!sourceStream.destroyed) {
        sourceStream.destroy();
      }
    }
  }
}

async function sendPathsDirectPipe(options) {
  const {
    baseUrl,
    inputPaths,
    cwd = process.cwd(),
    excludePatterns = [],
    git = false,
    gitBin = 'git',
    env = process.env,
    followSymlinks = false,
    targetId,
    sender = 'AirBridge CLI',
    pin = null,
    directTimeoutMs = DEFAULT_DIRECT_TIMEOUT_MS,
    throttleBytesPerSec = 0,
    encrypt = false,
    passphrase = null,
    abencChunkSize = ABENC2_DEFAULT_CHUNK_SIZE,
    progress = null,
    fetchImpl = fetch,
    signal = null,
  } = options;

  if (!targetId) {
    throw new Error('Direct Pipe requires a single target device ID.');
  }

  const walkState = {
    skippedHidden: [],
    skippedSymlinks: [],
    skippedSymlinkDetails: [],
    excludedCount: 0,
    discoveredFiles: 0,
    discoveredBytes: 0,
  };

  const items = [];
  for await (const item of walkUploadItems(inputPaths, cwd, {
    excludePatterns,
    git,
    gitBin,
    env,
    followSymlinks,
    signal,
    state: walkState,
  })) {
    items.push(item);
  }

  if (items.length === 0) {
    throw new Error('No transferable files found in the specified path(s).');
  }

  const identity = await bootstrapDirectPipeIdentity({
    baseUrl,
    pin,
    fetchImpl,
    signal,
  });

  const limiter =
    Number(throttleBytesPerSec) > 0
      ? createBandwidthLimiter(Number(throttleBytesPerSec))
      : null;

  const totalFiles = items.length;
  const totalPlainBytes = items.reduce(
    (sum, item) => sum + (Number(item.size) || 0),
    0,
  );
  const batchId =
    totalFiles > 1 ? `dpb_${crypto.randomBytes(8).toString('hex')}` : '';

  if (progress) {
    progress.start({
      label: 'Direct pipe',
      totalBytes: totalPlainBytes,
      totalFiles,
    });
  }

  const uploadedFiles = [];
  let completedFiles = 0;
  let sentBytesTotal = 0;

  for (let idx = 0; idx < items.length; idx += 1) {
    const item = items[idx];
    const isFirstFile = idx === 0;
    const rawRelPath = item.relativePath || item.filename || item.name;
    const displayName = encrypt
      ? appendEncryptedExtension(path.posix.basename(rawRelPath))
      : path.posix.basename(rawRelPath);
    const displayRelPath = encrypt
      ? appendEncryptedExtension(rawRelPath)
      : rawRelPath;
    const fileId = generateTransferFileId();

    const encryptor = encrypt
      ? await createAbenc2StreamEncryptor({
          name: path.posix.basename(rawRelPath),
          mimeType: 'application/octet-stream',
          passphrase,
          plaintextChunkSize: abencChunkSize,
        })
      : null;

    let offerPayload;
    try {
      offerPayload = await submitDirectPipeOffer({
        baseUrl,
        identity,
        pin,
        targetId,
        filename: displayName,
        relativePath: displayRelPath,
        size: encrypt ? 0 : item.size,
        contentType: 'application/octet-stream',
        senderName: sender || 'AirBridge CLI',
        batchId,
        batchIndex: totalFiles > 1 ? idx + 1 : 0,
        batchTotal: totalFiles > 1 ? totalFiles : 0,
        fileId,
        fetchImpl,
        signal,
      });
    } catch (err) {
      if (!isFirstFile && err instanceof DirectPipeFallbackError) {
        err.bytesFlowed = true;
      }
      throw err;
    }

    const fileStream = fs.createReadStream(item.fullPath);
    const uploadResult = await uploadDirectPipeStream({
      baseUrl,
      pipeId: offerPayload.offer.pipeId,
      identity,
      pin,
      sourceStream: fileStream,
      contentLength: encrypt ? null : item.size,
      directTimeoutMs,
      bandwidthLimiter: limiter,
      encryptor,
      fetchImpl,
      signal,
      isStdin: false,
      canFallback: isFirstFile,
      onBytesSent: (delta) => {
        sentBytesTotal += delta;
        if (progress) {
          progress.update({
            transferredBytes: sentBytesTotal,
            totalBytes: Math.max(totalPlainBytes, sentBytesTotal),
            completedFiles,
            totalFiles,
            currentFile: displayRelPath,
          });
        }
      },
    });

    completedFiles += 1;
    if (progress) {
      progress.update({
        transferredBytes: sentBytesTotal,
        totalBytes: Math.max(totalPlainBytes, sentBytesTotal),
        completedFiles,
        totalFiles,
        currentFile: displayRelPath,
      });
    }

    uploadedFiles.push({
      name: displayName,
      relativePath: displayRelPath,
      size: uploadResult.bytes,
      pipeId: offerPayload.offer.pipeId,
    });
  }

  return {
    success: true,
    transport: 'direct',
    files: uploadedFiles,
    skippedHidden: walkState.skippedHidden,
    skippedSymlinks: walkState.skippedSymlinks,
    skippedSymlinkDetails: walkState.skippedSymlinkDetails,
    excludedCount: walkState.excludedCount,
  };
}

async function sendStdinDirectPipe(options) {
  const {
    baseUrl,
    stdin = process.stdin,
    filename,
    targetId,
    sender = 'AirBridge CLI',
    pin = null,
    directTimeoutMs = DEFAULT_DIRECT_TIMEOUT_MS,
    throttleBytesPerSec = 0,
    encrypt = false,
    passphrase = null,
    abencChunkSize = ABENC2_DEFAULT_CHUNK_SIZE,
    progress = null,
    fetchImpl = fetch,
    signal = null,
  } = options;

  if (!targetId) {
    throw new Error('Direct Pipe requires a single target device ID.');
  }

  const safeFilename = sanitizeStdinFilename(filename);
  const displayName = encrypt
    ? appendEncryptedExtension(safeFilename)
    : safeFilename;

  // Preflight: obtain verified device identity and submit offer BEFORE reading any stdin bytes
  const identity = await bootstrapDirectPipeIdentity({
    baseUrl,
    pin,
    fetchImpl,
    signal,
  });

  const fileId = generateTransferFileId();
  const offerPayload = await submitDirectPipeOffer({
    baseUrl,
    identity,
    pin,
    targetId,
    filename: displayName,
    relativePath: displayName,
    size: 0,
    contentType: 'application/octet-stream',
    senderName: sender || 'AirBridge CLI',
    fileId,
    fetchImpl,
    signal,
  });

  const limiter =
    Number(throttleBytesPerSec) > 0
      ? createBandwidthLimiter(Number(throttleBytesPerSec))
      : null;

  const encryptor = encrypt
    ? await createAbenc2StreamEncryptor({
        name: safeFilename,
        mimeType: 'application/octet-stream',
        passphrase,
        plaintextChunkSize: abencChunkSize,
      })
    : null;

  if (progress) {
    progress.start({
      label: 'Direct pipe',
      totalBytes: 0,
      totalFiles: 1,
    });
  }

  let sentBytes = 0;
  const uploadResult = await uploadDirectPipeStream({
    baseUrl,
    pipeId: offerPayload.offer.pipeId,
    identity,
    pin,
    sourceStream: stdin,
    contentLength: null,
    directTimeoutMs,
    bandwidthLimiter: limiter,
    encryptor,
    fetchImpl,
    signal,
    isStdin: true,
    canFallback: true,
    onBytesSent: (delta) => {
      sentBytes += delta;
      if (progress) {
        progress.update({
          transferredBytes: sentBytes,
          totalBytes: sentBytes,
          completedFiles: 0,
          totalFiles: 1,
          currentFile: displayName,
        });
      }
    },
  });

  if (progress) {
    progress.update(
      {
        transferredBytes: uploadResult.bytes,
        totalBytes: uploadResult.bytes,
        completedFiles: 1,
        totalFiles: 1,
        currentFile: displayName,
      },
      true,
    );
  }

  return {
    success: true,
    transport: 'direct',
    files: [
      {
        name: displayName,
        relativePath: displayName,
        size: uploadResult.bytes,
        pipeId: offerPayload.offer.pipeId,
      },
    ],
    skippedHidden: [],
    skippedSymlinks: [],
    skippedSymlinkDetails: [],
    excludedCount: 0,
  };
}

module.exports = {
  DEFAULT_DIRECT_TIMEOUT_MS,
  DIRECT_FALLBACK_REASONS,
  DirectPipeFallbackError,
  isDirectPipeFallbackError,
  extractCookieHeader,
  buildDirectPipeHeaders,
  bootstrapDirectPipeIdentity,
  declineDirectPipeOffer,
  submitDirectPipeOffer,
  uploadDirectPipeStream,
  sendPathsDirectPipe,
  sendStdinDirectPipe,
};
