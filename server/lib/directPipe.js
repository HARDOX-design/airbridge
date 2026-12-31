const crypto = require('crypto');
const { PassThrough, Transform, pipeline } = require('stream');

const PIPE_TTL_MS = 5 * 60 * 1000;
const CONNECT_WAIT_MS = 60 * 1000;
const DOWNLOAD_FINISH_WAIT_MS = 60 * 1000;
const STREAM_HIGH_WATER_MARK = 1024 * 1024; // 1 MiB backpressure buffer

const DIRECT_PIPE_ERROR_CODES = Object.freeze({
  NOT_FOUND: 'DIRECT_PIPE_NOT_FOUND',
  FORBIDDEN: 'DIRECT_PIPE_FORBIDDEN',
  DECLINED: 'DIRECT_PIPE_DECLINED',
  TIMEOUT: 'DIRECT_PIPE_TIMEOUT',
  BUSY: 'DIRECT_PIPE_BUSY',
  ABORTED: 'DIRECT_PIPE_ABORTED',
  INVALID_OFFSET: 'DIRECT_PIPE_INVALID_OFFSET',
});

function validateStartOffset(startOffset, size) {
  if (startOffset === undefined || startOffset === null || startOffset === '') {
    return 0;
  }
  const num = Number(startOffset);
  if (!Number.isFinite(num) || !Number.isInteger(num) || num < 0) {
    throw createPipeError(DIRECT_PIPE_ERROR_CODES.INVALID_OFFSET);
  }
  if (num === 0) {
    return 0;
  }
  if (!Number.isFinite(size) || size <= 0 || num >= size) {
    throw createPipeError(DIRECT_PIPE_ERROR_CODES.INVALID_OFFSET);
  }
  return num;
}

class DirectPipeError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'DirectPipeError';
    this.code = code;
  }
}

function createPipeError(code) {
  switch (code) {
    case DIRECT_PIPE_ERROR_CODES.NOT_FOUND:
      return new DirectPipeError(code, 'direct pipe not found');
    case DIRECT_PIPE_ERROR_CODES.FORBIDDEN:
      return new DirectPipeError(code, 'not authorized for this direct pipe');
    case DIRECT_PIPE_ERROR_CODES.DECLINED:
      return new DirectPipeError(code, 'receiver declined direct transfer');
    case DIRECT_PIPE_ERROR_CODES.TIMEOUT:
      return new DirectPipeError(code, 'receiver did not accept in time');
    case DIRECT_PIPE_ERROR_CODES.BUSY:
      return new DirectPipeError(code, 'direct pipe stream already started');
    case DIRECT_PIPE_ERROR_CODES.INVALID_OFFSET:
      return new DirectPipeError(
        code,
        'Invalid startOffset: must be >= 0 and < size',
      );
    default:
      return new DirectPipeError(
        DIRECT_PIPE_ERROR_CODES.ABORTED,
        'direct pipe stream aborted',
      );
  }
}

function createDirectPipeManager(options = {}) {
  const pipeTtlMs =
    Number.isFinite(options.pipeTtlMs) && options.pipeTtlMs > 0
      ? options.pipeTtlMs
      : PIPE_TTL_MS;
  const connectWaitMs =
    Number.isFinite(options.connectWaitMs) && options.connectWaitMs > 0
      ? options.connectWaitMs
      : CONNECT_WAIT_MS;
  const downloadFinishWaitMs =
    Number.isFinite(options.downloadFinishWaitMs) &&
    options.downloadFinishWaitMs > 0
      ? options.downloadFinishWaitMs
      : DOWNLOAD_FINISH_WAIT_MS;
  const highWaterMark =
    Number.isFinite(options.highWaterMark) && options.highWaterMark > 0
      ? options.highWaterMark
      : STREAM_HIGH_WATER_MARK;
  const nowFn = typeof options.now === 'function' ? options.now : Date.now;

  const pipes = new Map();

  function remove(pipeId) {
    pipes.delete(pipeId);
  }

  function settleWaiter(pipe, err = null) {
    if (pipe.waitTimer) {
      clearTimeout(pipe.waitTimer);
      pipe.waitTimer = null;
    }
    const waiters = pipe.readyWaiters.splice(0, pipe.readyWaiters.length);
    for (const waiter of waiters) {
      if (err) {
        waiter.reject(err);
      } else {
        waiter.resolve();
      }
    }
  }

  function destroyPipeStream(pipe, err) {
    if (!pipe.passThrough.destroyed) {
      pipe.passThrough.destroy(err);
    }
  }

  function settleDownload(pipe, err = null, result = null) {
    if (pipe.downloadSettled) return;
    pipe.downloadSettled = true;
    pipe.downloadErr = err;
    pipe.downloadResult = result;
    const waiters = pipe.downloadWaiters.splice(0, pipe.downloadWaiters.length);
    for (const waiter of waiters) {
      if (err) {
        waiter.reject(err);
      } else {
        waiter.resolve(result);
      }
    }
  }

  function create({
    senderId = '',
    senderName = 'LAN Device',
    targetId = '',
    filename = 'transfer.bin',
    relativePath = '',
    fileId = '',
    contentType = 'application/octet-stream',
    size = 0,
    startOffset = 0,
    batch = null,
  } = {}) {
    const pipeId = `dp_${crypto.randomBytes(12).toString('hex')}`;
    const createdAt = nowFn();
    const safeFilename = filename || 'transfer.bin';
    const safeContentType = contentType || 'application/octet-stream';
    const safeSize =
      Number.isFinite(Number(size)) && Number(size) >= 0
        ? Math.floor(Number(size))
        : 0;
    const safeStartOffset = validateStartOffset(startOffset, safeSize);

    const offer = {
      pipeId,
      senderId: String(senderId || ''),
      senderName: String(senderName || 'LAN Device'),
      targetId: String(targetId || ''),
      filename: safeFilename,
      size: safeSize,
      contentType: safeContentType,
      expiresAt: createdAt + pipeTtlMs,
    };
    if (safeStartOffset > 0) {
      offer.startOffset = safeStartOffset;
    }

    const resolvedRelPath =
      typeof relativePath === 'string' && relativePath
        ? relativePath
        : batch && typeof batch.relativePath === 'string' && batch.relativePath
          ? batch.relativePath
          : '';
    if (resolvedRelPath) {
      offer.relativePath = resolvedRelPath;
    }

    const resolvedFileId =
      typeof fileId === 'string' && fileId
        ? fileId
        : batch && typeof batch.fileId === 'string' && batch.fileId
          ? batch.fileId
          : '';
    if (resolvedFileId) {
      offer.fileId = resolvedFileId;
    }

    if (batch && batch.id) {
      offer.batchId = batch.id;
      if (Number.isInteger(batch.index) && batch.index > 0) {
        offer.batchIndex = batch.index;
      }
      if (Number.isInteger(batch.total) && batch.total > 1) {
        offer.batchTotal = batch.total;
      }
    }

    const passThrough = new PassThrough({ highWaterMark });
    // Prevent unhandled 'error' event crashes if the stream is destroyed before a consumer attaches
    passThrough.on('error', () => {});

    const pipe = {
      offer,
      passThrough,
      receiverReady: false,
      readyWaiters: [],
      waitTimer: null,
      uploadStarted: false,
      dlStarted: false,
      declined: false,
      done: false,
      downloadSettled: false,
      downloadResult: null,
      downloadErr: null,
      downloadWaiters: [],
      createdAt,
    };

    pipes.set(pipeId, pipe);
    return { ...offer };
  }

  function get(pipeId) {
    return pipes.get(pipeId) || null;
  }

  function decline(pipeId, callerId) {
    const pipe = pipes.get(pipeId);
    if (!pipe) {
      throw createPipeError(DIRECT_PIPE_ERROR_CODES.NOT_FOUND);
    }
    if (
      pipe.offer.targetId &&
      callerId !== pipe.offer.targetId &&
      callerId !== pipe.offer.senderId
    ) {
      throw createPipeError(DIRECT_PIPE_ERROR_CODES.FORBIDDEN);
    }
    remove(pipeId);
    pipe.declined = true;
    pipe.done = true;
    const err = createPipeError(DIRECT_PIPE_ERROR_CODES.DECLINED);
    settleWaiter(pipe, err);
    settleDownload(pipe, err, null);
    destroyPipeStream(pipe, err);
    return { ...pipe.offer };
  }

  function beginDownload(pipeId, callerId) {
    const pipe = pipes.get(pipeId);
    if (!pipe) {
      throw createPipeError(DIRECT_PIPE_ERROR_CODES.NOT_FOUND);
    }
    if (pipe.declined) {
      throw createPipeError(DIRECT_PIPE_ERROR_CODES.DECLINED);
    }
    if (pipe.offer.targetId && callerId !== pipe.offer.targetId) {
      throw createPipeError(DIRECT_PIPE_ERROR_CODES.FORBIDDEN);
    }
    if (pipe.dlStarted) {
      throw createPipeError(DIRECT_PIPE_ERROR_CODES.BUSY);
    }

    pipe.dlStarted = true;
    pipe.receiverReady = true;
    settleWaiter(pipe, null);

    let cleaned = false;
    function cleanup(err = null, stats = null) {
      if (cleaned) return;
      cleaned = true;
      pipe.done = true;
      remove(pipeId);
      if (err) {
        const pipeErr =
          err instanceof DirectPipeError
            ? err
            : new DirectPipeError(
                DIRECT_PIPE_ERROR_CODES.ABORTED,
                err.message || 'direct pipe stream aborted',
              );
        settleDownload(pipe, pipeErr, null);
        destroyPipeStream(pipe, pipeErr);
      } else if (
        !pipe.passThrough.destroyed &&
        !pipe.passThrough.readableEnded
      ) {
        const abortErr = createPipeError(DIRECT_PIPE_ERROR_CODES.ABORTED);
        settleDownload(pipe, abortErr, null);
        destroyPipeStream(pipe, abortErr);
      } else {
        settleDownload(
          pipe,
          null,
          stats || {
            transferred: pipe.offer.size,
            total: pipe.offer.size,
            speedBps: 0,
          },
        );
      }
    }

    return {
      offer: { ...pipe.offer },
      stream: pipe.passThrough,
      cleanup,
    };
  }

  async function streamUpload(pipeId, callerId, srcStream) {
    const pipe = pipes.get(pipeId);
    if (!pipe) {
      throw createPipeError(DIRECT_PIPE_ERROR_CODES.NOT_FOUND);
    }
    if (pipe.declined) {
      throw createPipeError(DIRECT_PIPE_ERROR_CODES.DECLINED);
    }
    if (pipe.offer.senderId && callerId !== pipe.offer.senderId) {
      throw createPipeError(DIRECT_PIPE_ERROR_CODES.FORBIDDEN);
    }
    if (pipe.uploadStarted) {
      throw createPipeError(DIRECT_PIPE_ERROR_CODES.BUSY);
    }

    pipe.uploadStarted = true;

    // Wait for receiver to connect before flowing upload data into the in-memory PassThrough
    if (!pipe.receiverReady) {
      if (typeof srcStream.pause === 'function') {
        srcStream.pause();
      }
      await new Promise((resolve, reject) => {
        let settled = false;
        const finish = (err) => {
          if (settled) return;
          settled = true;
          if (pipe.waitTimer) {
            clearTimeout(pipe.waitTimer);
            pipe.waitTimer = null;
          }
          srcStream.removeListener('aborted', onSrcAbort);
          srcStream.removeListener('error', onSrcError);
          srcStream.removeListener('close', onSrcClose);
          const idx = pipe.readyWaiters.indexOf(waiter);
          if (idx >= 0) pipe.readyWaiters.splice(idx, 1);
          if (err) {
            reject(err);
          } else {
            resolve();
          }
        };

        const waiter = {
          resolve: () => finish(null),
          reject: (err) => finish(err),
        };

        const onSrcAbort = () => {
          remove(pipeId);
          pipe.done = true;
          const err = createPipeError(DIRECT_PIPE_ERROR_CODES.ABORTED);
          destroyPipeStream(pipe, err);
          finish(err);
        };

        const onSrcError = (err) => {
          remove(pipeId);
          pipe.done = true;
          destroyPipeStream(pipe, err);
          finish(err);
        };

        const onSrcClose = () => {
          if (!srcStream.complete && !pipe.receiverReady) {
            onSrcAbort();
          }
        };

        pipe.readyWaiters.push(waiter);
        srcStream.once('aborted', onSrcAbort);
        srcStream.once('error', onSrcError);
        srcStream.once('close', onSrcClose);

        pipe.waitTimer = setTimeout(() => {
          pipe.waitTimer = null;
          remove(pipeId);
          pipe.done = true;
          const err = createPipeError(DIRECT_PIPE_ERROR_CODES.TIMEOUT);
          destroyPipeStream(pipe, err);
          finish(err);
        }, connectWaitMs);
      });
    }

    if (pipe.declined) {
      throw createPipeError(DIRECT_PIPE_ERROR_CODES.DECLINED);
    }

    let bytesTransferred = 0;
    const byteCounter = new Transform({
      highWaterMark,
      transform(chunk, _encoding, callback) {
        bytesTransferred += chunk.length;
        callback(null, chunk);
      },
    });

    try {
      await new Promise((resolve, reject) => {
        let settled = false;
        const done = (err) => {
          if (settled) return;
          settled = true;
          srcStream.removeListener('aborted', onAborted);
          if (err) {
            reject(err);
          } else {
            resolve();
          }
        };

        const onAborted = () => {
          const abortErr = createPipeError(DIRECT_PIPE_ERROR_CODES.ABORTED);
          destroyPipeStream(pipe, abortErr);
          done(abortErr);
        };

        srcStream.once('aborted', onAborted);

        pipeline(srcStream, byteCounter, pipe.passThrough, (err) => {
          if (err) {
            destroyPipeStream(pipe, err);
            done(err);
            return;
          }
          done(null);
        });
      });

      return bytesTransferred;
    } finally {
      pipe.done = true;
      remove(pipeId);
    }
  }

  function waitForDownload(pipe, resStream = null) {
    if (!pipe) {
      return Promise.reject(createPipeError(DIRECT_PIPE_ERROR_CODES.NOT_FOUND));
    }
    if (pipe.downloadSettled) {
      if (pipe.downloadErr) {
        return Promise.reject(pipe.downloadErr);
      }
      return Promise.resolve(pipe.downloadResult);
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;

      const finish = (err, result) => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (resStream && typeof resStream.removeListener === 'function') {
          resStream.removeListener('close', onResClose);
        }
        const idx = pipe.downloadWaiters.indexOf(waiter);
        if (idx >= 0) pipe.downloadWaiters.splice(idx, 1);
        if (err) {
          reject(err);
        } else {
          resolve(result);
        }
      };

      const waiter = {
        resolve: (result) => finish(null, result),
        reject: (err) => finish(err, null),
      };

      const onResClose = () => {
        if (resStream && !resStream.writableEnded) {
          const abortErr = createPipeError(DIRECT_PIPE_ERROR_CODES.ABORTED);
          destroyPipeStream(pipe, abortErr);
          finish(abortErr, null);
        }
      };

      pipe.downloadWaiters.push(waiter);
      if (resStream && typeof resStream.once === 'function') {
        resStream.once('close', onResClose);
      }

      timer = setTimeout(() => {
        timer = null;
        const timeoutErr = new DirectPipeError(
          DIRECT_PIPE_ERROR_CODES.TIMEOUT,
          'receiver did not finish downloading in time',
        );
        destroyPipeStream(pipe, timeoutErr);
        settleDownload(pipe, timeoutErr, null);
        finish(timeoutErr, null);
      }, downloadFinishWaitMs);
    });
  }

  function pruneExpired() {
    const now = nowFn();
    const stale = [];
    for (const [id, pipe] of pipes.entries()) {
      const active = pipe.uploadStarted && pipe.dlStarted && !pipe.done;
      if (!active && now - pipe.createdAt > pipeTtlMs) {
        stale.push(pipe);
        pipes.delete(id);
      }
    }
    if (stale.length > 0) {
      const err = createPipeError(DIRECT_PIPE_ERROR_CODES.TIMEOUT);
      for (const pipe of stale) {
        pipe.done = true;
        settleWaiter(pipe, err);
        settleDownload(pipe, err, null);
        destroyPipeStream(pipe, err);
      }
    }
    return stale.length;
  }

  function destroyAll() {
    const err = createPipeError(DIRECT_PIPE_ERROR_CODES.ABORTED);
    for (const [id, pipe] of pipes.entries()) {
      pipes.delete(id);
      pipe.done = true;
      settleWaiter(pipe, err);
      settleDownload(pipe, err, null);
      destroyPipeStream(pipe, err);
    }
  }

  function size() {
    return pipes.size;
  }

  return {
    create,
    get,
    decline,
    beginDownload,
    streamUpload,
    waitForDownload,
    pruneExpired,
    destroyAll,
    size,
  };
}

module.exports = {
  PIPE_TTL_MS,
  CONNECT_WAIT_MS,
  DOWNLOAD_FINISH_WAIT_MS,
  STREAM_HIGH_WATER_MARK,
  DIRECT_PIPE_ERROR_CODES,
  DirectPipeError,
  validateStartOffset,
  createDirectPipeManager,
};
