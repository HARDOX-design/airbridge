'use strict';

const fs = require('node:fs');

const DEFAULT_TRANSFER_MAX_RETRIES = 3;
const DEFAULT_TRANSFER_RETRY_BASE_MS = 250;
const DEFAULT_TRANSFER_RETRY_MAX_MS = 5000;

const NON_RETRYABLE_ERROR_CODES = new Set([
  'ABORT_ERR',
  'ECHECKSUM',
  'EEXIST',
  'ENOENT',
  'EACCES',
  'EPERM',
  'EISDIR',
  'ENOTDIR',
  'ENOSPC',
  'EROFS',
  'EINVAL',
  'ENAMETOOLONG',
]);

function createAbortError(message = 'The operation was aborted.') {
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

function isRetryableTransferError(err, signal) {
  if (isAbortError(err, signal)) return false;
  if (!err) return false;
  if (err.parallelUnsupported) return false;
  if (err.retryable === false) return false;
  if (typeof err.code === 'string' && NON_RETRYABLE_ERROR_CODES.has(err.code)) {
    return false;
  }
  const status = typeof err.statusCode === 'number' ? err.statusCode : null;
  if (status === null) {
    return true;
  }
  return status === 408 || status === 429 || status >= 500;
}

function normalizeRetryOptions(options = {}) {
  const {
    maxRetries = DEFAULT_TRANSFER_MAX_RETRIES,
    retryBaseMs = DEFAULT_TRANSFER_RETRY_BASE_MS,
    retryMaxMs = DEFAULT_TRANSFER_RETRY_MAX_MS,
  } = options;

  const normalizedMaxRetries =
    maxRetries !== undefined &&
    maxRetries !== null &&
    Number.isFinite(Number(maxRetries))
      ? Math.max(0, Math.floor(Number(maxRetries)))
      : DEFAULT_TRANSFER_MAX_RETRIES;

  const normalizedRetryBaseMs =
    retryBaseMs !== undefined &&
    retryBaseMs !== null &&
    Number.isFinite(Number(retryBaseMs))
      ? Math.max(0, Number(retryBaseMs))
      : DEFAULT_TRANSFER_RETRY_BASE_MS;

  const normalizedRetryMaxMs = Math.max(
    normalizedRetryBaseMs,
    retryMaxMs !== undefined &&
      retryMaxMs !== null &&
      Number.isFinite(Number(retryMaxMs))
      ? Math.max(0, Number(retryMaxMs))
      : DEFAULT_TRANSFER_RETRY_MAX_MS,
  );

  return {
    maxRetries: normalizedMaxRetries,
    retryBaseMs: normalizedRetryBaseMs,
    retryMaxMs: normalizedRetryMaxMs,
  };
}

function computeRetryDelayMs(attempt, err = null, options = {}) {
  const { retryBaseMs, retryMaxMs } = normalizeRetryOptions(options);
  const expDelay = retryBaseMs * Math.pow(2, Math.max(0, Number(attempt) || 0));
  const retryAfterDelay =
    err &&
    typeof err.retryAfterMs === 'number' &&
    Number.isFinite(err.retryAfterMs) &&
    err.retryAfterMs > 0
      ? err.retryAfterMs
      : 0;
  return Math.min(retryMaxMs, Math.max(expDelay, retryAfterDelay));
}

function sleepWithSignal(
  ms,
  signal,
  abortMessage = 'The operation was aborted.',
) {
  const delay = Math.max(0, Number(ms) || 0);
  if (signal && signal.aborted) {
    return Promise.reject(createAbortError(abortMessage));
  }
  if (delay === 0) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    let timer = null;
    const onAbort = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      reject(createAbortError(abortMessage));
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    timer = setTimeout(() => {
      timer = null;
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      resolve();
    }, delay);
  });
}

async function unlinkQuietly(filePath) {
  if (!filePath) return;
  try {
    await fs.promises.unlink(filePath);
  } catch {
    // Ignore ENOENT and cleanup failures
  }
}

module.exports = {
  DEFAULT_TRANSFER_MAX_RETRIES,
  DEFAULT_TRANSFER_RETRY_BASE_MS,
  DEFAULT_TRANSFER_RETRY_MAX_MS,
  createAbortError,
  isAbortError,
  isRetryableTransferError,
  normalizeRetryOptions,
  computeRetryDelayMs,
  sleepWithSignal,
  unlinkQuietly,
};
