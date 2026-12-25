'use strict';

const { Transform } = require('node:stream');
const { performance } = require('node:perf_hooks');

const MAX_TRANSFER_RATE_LIMIT_BYTES_PER_SEC = 10 * 1024 * 1024 * 1024; // 10 GiB/s
const MIN_SLICE_BYTES = 4 * 1024; // 4 KiB
const MAX_SLICE_BYTES = 1024 * 1024; // 1 MiB
const MAX_BURST_BYTES = 32 * 1024 * 1024; // 32 MiB
const BURST_WINDOW_SEC = 0.25; // 250ms burst window for smooth pacing

const UNIT_MULTIPLIERS = Object.freeze({
  '': 1,
  b: 1,
  k: 1024,
  kb: 1024,
  kib: 1024,
  m: 1024 * 1024,
  mb: 1024 * 1024,
  mib: 1024 * 1024,
  g: 1024 * 1024 * 1024,
  gb: 1024 * 1024 * 1024,
  gib: 1024 * 1024 * 1024,
});

function createAbortError(message = 'Transfer aborted') {
  const err = new Error(message);
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

/**
 * Parse a human-readable bandwidth rate string or number into integer bytes/sec.
 * Supports plain bytes (e.g. "524288"), "0" (unlimited), and k/m/g suffixes
 * (e.g. "500k", "2m", "1.5M", "1g", "10MB/s").
 */
function parseBandwidthRate(input, label = '--throttle') {
  if (typeof input === 'number') {
    if (
      !Number.isFinite(input) ||
      input < 0 ||
      input > MAX_TRANSFER_RATE_LIMIT_BYTES_PER_SEC
    ) {
      throw new Error(
        `Invalid bandwidth rate for ${label}: ${input} (expected 0 or a positive rate such as 500k, 2m, or 1g)`,
      );
    }
    return Math.round(input);
  }

  if (typeof input !== 'string') {
    throw new Error(
      `Invalid bandwidth rate for ${label}: ${String(input)} (expected e.g. 500k, 2m, or 1g)`,
    );
  }

  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error(
      `Missing bandwidth rate for ${label} (expected e.g. 500k, 2m, or 1g)`,
    );
  }

  const normalized = trimmed.toLowerCase().replace(/\/s$/, '');
  const match = /^(\d+(?:\.\d+)?)\s*([a-z]*)$/.exec(normalized);
  if (!match) {
    throw new Error(
      `Invalid bandwidth rate for ${label}: "${input}" (expected e.g. 500k, 2m, or 1g)`,
    );
  }

  const value = Number(match[1]);
  const unit = match[2];
  const multiplier = Object.prototype.hasOwnProperty.call(
    UNIT_MULTIPLIERS,
    unit,
  )
    ? UNIT_MULTIPLIERS[unit]
    : null;

  if (!Number.isFinite(value) || multiplier === null) {
    throw new Error(
      `Invalid bandwidth rate for ${label}: "${input}" (supported units: b, k, m, g)`,
    );
  }

  if (value === 0) {
    return 0;
  }

  const bytesPerSec = Math.round(value * multiplier);
  if (
    !Number.isFinite(bytesPerSec) ||
    bytesPerSec < 1 ||
    bytesPerSec > MAX_TRANSFER_RATE_LIMIT_BYTES_PER_SEC
  ) {
    throw new Error(
      `Bandwidth rate out of range for ${label}: "${input}" (max 10g)`,
    );
  }

  return bytesPerSec;
}

function normalizeRateBytesPerSec(bytesPerSec) {
  if (bytesPerSec === undefined || bytesPerSec === null || bytesPerSec === 0) {
    return 0;
  }
  const num = Number(bytesPerSec);
  if (!Number.isFinite(num) || num <= 0) {
    return 0;
  }
  return Math.min(MAX_TRANSFER_RATE_LIMIT_BYTES_PER_SEC, Math.floor(num));
}

function computeBurstCapacity(rateBytesPerSec) {
  if (rateBytesPerSec <= 0) return 0;
  // Allow up to 250ms burst, at least 16 KiB (or the 1-second rate if smaller),
  // capped at 32 MiB so gigabit pacing stays smooth while preserving low-rate
  // behavior for rates <= 4 MiB/s.
  const quarterSecond = Math.ceil(rateBytesPerSec * BURST_WINDOW_SEC);
  const floor = Math.min(rateBytesPerSec, 16 * 1024);
  return Math.max(floor, Math.min(MAX_BURST_BYTES, quarterSecond));
}

function getLimiterSliceSize(limiter) {
  if (limiter && typeof limiter.getSliceSize === 'function') {
    const size = limiter.getSliceSize();
    if (Number.isFinite(size) && size > 0) return size;
  }
  return 64 * 1024;
}

function writeChunkWithBackpressure(res, buf, signal = null) {
  if ((signal && signal.aborted) || res.destroyed || res.writableEnded) {
    return Promise.reject(createAbortError());
  }
  if (res.write(buf)) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      res.off('drain', onDrain);
      res.off('close', onClose);
      res.off('error', onError);
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    };
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      reject(createAbortError('Response closed'));
    };
    const onError = (err) => {
      cleanup();
      reject(err || new Error('Response write error'));
    };
    const onAbort = () => {
      cleanup();
      reject(createAbortError());
    };
    res.on('drain', onDrain);
    res.on('close', onClose);
    res.on('error', onError);
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

class TokenBucketBandwidthLimiter {
  constructor(bytesPerSec = 0) {
    this._rate = normalizeRateBytesPerSec(bytesPerSec);
    this._burst = computeBurstCapacity(this._rate);
    this._tokens = this._burst;
    this._lastRefillMs = performance.now();
    this._head = null;
    this._tail = null;
    this._queueSize = 0;
    this._timer = null;
  }

  getRate() {
    return this._rate;
  }

  getSliceSize() {
    if (this._rate <= 0) return MAX_SLICE_BYTES;
    const target = Math.floor(this._rate / 16);
    return Math.max(MIN_SLICE_BYTES, Math.min(MAX_SLICE_BYTES, target));
  }

  setRate(bytesPerSec) {
    const now = performance.now();
    this._refill(now);
    const nextRate = normalizeRateBytesPerSec(bytesPerSec);
    this._rate = nextRate;
    this._burst = computeBurstCapacity(nextRate);

    if (nextRate <= 0) {
      this._tokens = 0;
      this._clearTimer();
      this._resolveAllWaiters();
      return this._rate;
    }

    // Clamp tokens to the new burst capacity and flush/reschedule any queued waiters.
    this._tokens = Math.min(this._tokens, this._burst);
    this._lastRefillMs = now;
    this._drainQueue();
    return this._rate;
  }

  _refill(now) {
    if (this._rate <= 0) {
      this._lastRefillMs = now;
      return;
    }
    const elapsedMs = now - this._lastRefillMs;
    if (elapsedMs > 0) {
      const added = (elapsedMs / 1000) * this._rate;
      this._tokens = Math.min(this._burst, this._tokens + added);
      this._lastRefillMs = now;
    }
  }

  _clearTimer() {
    if (this._timer !== null) {
      clearTimeout(this._timer);
      this._timer = null;
    }
  }

  _enqueueNode(node) {
    node.prev = this._tail;
    node.next = null;
    node.queued = true;
    if (this._tail !== null) {
      this._tail.next = node;
    } else {
      this._head = node;
    }
    this._tail = node;
    this._queueSize++;
  }

  _dequeueHead() {
    const head = this._head;
    if (head === null) return null;
    this._head = head.next;
    if (this._head !== null) {
      this._head.prev = null;
    } else {
      this._tail = null;
    }
    head.prev = null;
    head.next = null;
    head.queued = false;
    this._queueSize--;
    return head;
  }

  _removeNode(node) {
    if (!node.queued) return false;
    const wasHead = node === this._head;
    if (node.prev !== null) {
      node.prev.next = node.next;
    } else {
      this._head = node.next;
    }
    if (node.next !== null) {
      node.next.prev = node.prev;
    } else {
      this._tail = node.prev;
    }
    node.prev = null;
    node.next = null;
    node.queued = false;
    this._queueSize--;
    return wasHead;
  }

  _resolveAllWaiters() {
    while (this._head !== null) {
      const waiter = this._dequeueHead();
      const resolve = waiter.resolve;
      const cleanup = waiter.cleanup;
      waiter.resolve = null;
      waiter.reject = null;
      waiter.cleanup = null;
      if (cleanup) cleanup();
      if (resolve) resolve();
    }
  }

  _drainQueue() {
    this._clearTimer();

    if (this._rate <= 0) {
      this._resolveAllWaiters();
      return;
    }

    const now = performance.now();
    this._refill(now);

    while (this._head !== null) {
      const head = this._head;
      const needed = Math.min(head.bytes, this._burst);
      if (this._tokens >= needed) {
        this._tokens -= needed;
        this._dequeueHead();
        const resolve = head.resolve;
        const cleanup = head.cleanup;
        head.resolve = null;
        head.reject = null;
        head.cleanup = null;
        if (cleanup) cleanup();
        if (resolve) resolve();
      } else {
        const deficit = needed - this._tokens;
        const waitMs = Math.max(1, Math.ceil((deficit / this._rate) * 1000));
        this._timer = setTimeout(() => {
          this._timer = null;
          this._drainQueue();
        }, waitMs);
        break;
      }
    }
  }

  _consumeSingleForNode(node, bytes, signal, useLifetimeSignal = false) {
    if (this._rate <= 0 || bytes <= 0) {
      return Promise.resolve();
    }
    if (signal && signal.aborted) {
      return Promise.reject(createAbortError());
    }

    const now = performance.now();
    this._refill(now);
    const needed = Math.min(bytes, this._burst);

    if (this._queueSize === 0 && this._tokens >= needed) {
      this._tokens -= needed;
      return Promise.resolve();
    }

    return new Promise((resolve, reject) => {
      node.bytes = needed;
      node.resolve = resolve;
      node.reject = reject;
      node.cleanup = null;

      if (signal && !useLifetimeSignal) {
        const onAbort = () => {
          const wasHead = this._removeNode(node);
          node.resolve = null;
          node.reject = null;
          node.cleanup = null;
          if (wasHead) {
            if (this._queueSize === 0) {
              this._clearTimer();
            } else {
              this._drainQueue();
            }
          }
          reject(createAbortError());
        };
        signal.addEventListener('abort', onAbort, { once: true });
        node.cleanup = () => {
          signal.removeEventListener('abort', onAbort);
        };
      }

      this._enqueueNode(node);
      if (this._queueSize === 1) {
        this._drainQueue();
      }
    });
  }

  acquireStream(signal = null) {
    const limiter = this;
    const streamNode = {
      prev: null,
      next: null,
      queued: false,
      bytes: 0,
      resolve: null,
      reject: null,
      cleanup: null,
    };
    let extraNodes = null;
    let aborted = Boolean(signal && signal.aborted);
    let released = false;

    const cancelNode = (node) => {
      if (!node.queued) return;
      const wasHead = limiter._removeNode(node);
      const reject = node.reject;
      node.resolve = null;
      node.reject = null;
      node.cleanup = null;
      if (wasHead) {
        if (limiter._queueSize === 0) {
          limiter._clearTimer();
        } else {
          limiter._drainQueue();
        }
      }
      if (reject) reject(createAbortError());
    };

    const onAbort = () => {
      aborted = true;
      cancelNode(streamNode);
      if (extraNodes) {
        for (const n of extraNodes) {
          cancelNode(n);
        }
        extraNodes.clear();
      }
    };

    if (signal && !aborted) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const release = () => {
      if (released) return;
      released = true;
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      cancelNode(streamNode);
      if (extraNodes) {
        for (const n of extraNodes) {
          cancelNode(n);
        }
        extraNodes.clear();
      }
    };

    const consume = async (bytes) => {
      if (limiter._rate <= 0 || !bytes || bytes <= 0) {
        return;
      }
      if (aborted || released || (signal && signal.aborted)) {
        throw createAbortError();
      }

      let remaining = Math.floor(bytes);
      while (remaining > 0 && limiter._rate > 0) {
        if (aborted || released || (signal && signal.aborted)) {
          throw createAbortError();
        }
        const step = Math.min(remaining, Math.max(1, limiter._burst));
        const node = streamNode.queued
          ? {
              prev: null,
              next: null,
              queued: false,
              bytes: 0,
              resolve: null,
              reject: null,
              cleanup: null,
            }
          : streamNode;
        if (node !== streamNode) {
          if (!extraNodes) extraNodes = new Set();
          extraNodes.add(node);
        }
        try {
          await limiter._consumeSingleForNode(node, step, signal, true);
        } finally {
          if (node !== streamNode && extraNodes) {
            extraNodes.delete(node);
          }
        }
        remaining -= step;
      }
    };

    return {
      consume,
      release,
      isAborted: () => aborted || released || Boolean(signal && signal.aborted),
    };
  }

  async consume(bytes, signal = null) {
    if (this._rate <= 0 || !bytes || bytes <= 0) {
      return;
    }
    if (signal && signal.aborted) {
      throw createAbortError();
    }

    const node = {
      prev: null,
      next: null,
      queued: false,
      bytes: 0,
      resolve: null,
      reject: null,
      cleanup: null,
    };

    let remaining = Math.floor(bytes);
    while (remaining > 0 && this._rate > 0) {
      const step = Math.min(remaining, Math.max(1, this._burst));
      await this._consumeSingleForNode(node, step, signal, false);
      remaining -= step;
    }
  }

  createThrottleTransform(options = {}) {
    const externalSignal = options && options.signal ? options.signal : null;
    const limiter = this;
    const internalAbort = new AbortController();
    const lease = limiter.acquireStream(internalAbort.signal);

    const onExternalAbort = () => {
      internalAbort.abort();
    };
    if (externalSignal) {
      if (externalSignal.aborted) {
        internalAbort.abort();
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, {
          once: true,
        });
      }
    }

    let resumeRead = null;
    const wakeReadableWaiter = () => {
      if (resumeRead) {
        const fn = resumeRead;
        resumeRead = null;
        fn();
      }
    };

    internalAbort.signal.addEventListener('abort', wakeReadableWaiter, {
      once: true,
    });

    const waitForReadableDrain = () => {
      if (internalAbort.signal.aborted) {
        return Promise.reject(createAbortError());
      }
      return new Promise((resolve, reject) => {
        resumeRead = () => {
          if (internalAbort.signal.aborted) {
            reject(createAbortError());
          } else {
            resolve();
          }
        };
      });
    };

    const cleanupResources = () => {
      lease.release();
      wakeReadableWaiter();
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    };

    const transform = new Transform({
      transform(chunk, _encoding, callback) {
        if (internalAbort.signal.aborted) {
          callback(createAbortError());
          return;
        }
        if (limiter.getRate() <= 0 || !chunk || chunk.length === 0) {
          callback(null, chunk);
          return;
        }

        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        (async () => {
          let offset = 0;
          while (offset < buf.length) {
            if (internalAbort.signal.aborted) {
              throw createAbortError();
            }
            if (limiter.getRate() <= 0) {
              this.push(offset === 0 ? buf : buf.subarray(offset));
              return;
            }
            const sliceSize = limiter.getSliceSize();
            const end = Math.min(buf.length, offset + sliceSize);
            const slice =
              offset === 0 && end === buf.length
                ? buf
                : buf.subarray(offset, end);
            await lease.consume(slice.length);
            if (internalAbort.signal.aborted) {
              throw createAbortError();
            }
            offset = end;
            const canContinue = this.push(slice);
            if (!canContinue && offset < buf.length) {
              await waitForReadableDrain();
            }
          }
        })()
          .then(() => callback())
          .catch((err) => {
            if (internalAbort.signal.aborted) {
              callback();
              return;
            }
            callback(err);
          });
      },
      flush(callback) {
        cleanupResources();
        callback();
      },
      destroy(err, callback) {
        internalAbort.abort();
        cleanupResources();
        callback(err);
      },
    });

    const origRead = transform._read.bind(transform);
    transform._read = function patchedRead(size) {
      wakeReadableWaiter();
      return origRead(size);
    };

    transform.once('close', () => {
      internalAbort.abort();
      cleanupResources();
    });

    return transform;
  }

  getPendingCount() {
    return this._queueSize;
  }

  hasActiveTimer() {
    return this._timer !== null;
  }
}

async function pumpPacedToResponse(
  source,
  res,
  limiter,
  signal = null,
  options = {},
) {
  const onChunk =
    options && typeof options.onChunk === 'function' ? options.onChunk : null;
  const endResponse = options && options.end === false ? false : true;
  const lease =
    limiter && typeof limiter.acquireStream === 'function'
      ? limiter.acquireStream(signal)
      : null;

  const isAborted = () =>
    Boolean(
      (signal && signal.aborted) ||
      (lease && lease.isAborted()) ||
      res.destroyed ||
      res.writableEnded,
    );

  const consumeSlice = async (bytes) => {
    if (!limiter || limiter.getRate() <= 0 || bytes <= 0) return;
    if (lease) {
      await lease.consume(bytes);
    } else {
      await limiter.consume(bytes, signal);
    }
  };

  try {
    for await (const chunk of source) {
      if (isAborted()) {
        throw createAbortError();
      }
      if (!chunk || chunk.length === 0) continue;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (onChunk) {
        onChunk(buf);
      }

      if (!limiter || limiter.getRate() <= 0) {
        await writeChunkWithBackpressure(res, buf, signal);
        continue;
      }

      let offset = 0;
      while (offset < buf.length) {
        if (isAborted()) {
          throw createAbortError();
        }
        if (limiter.getRate() <= 0) {
          const rest = offset === 0 ? buf : buf.subarray(offset);
          await writeChunkWithBackpressure(res, rest, signal);
          break;
        }
        const sliceSize = getLimiterSliceSize(limiter);
        const end = Math.min(buf.length, offset + sliceSize);
        const slice =
          offset === 0 && end === buf.length ? buf : buf.subarray(offset, end);
        await consumeSlice(slice.length);
        if (isAborted()) {
          throw createAbortError();
        }
        await writeChunkWithBackpressure(res, slice, signal);
        offset = end;
      }
    }

    if (endResponse && !isAborted() && !res.destroyed && !res.writableEnded) {
      res.end();
    }
  } finally {
    if (lease) {
      lease.release();
    }
  }
}

function createBandwidthLimiter(bytesPerSec = 0) {
  return new TokenBucketBandwidthLimiter(bytesPerSec);
}

module.exports = {
  MAX_TRANSFER_RATE_LIMIT_BYTES_PER_SEC,
  TokenBucketBandwidthLimiter,
  createBandwidthLimiter,
  parseBandwidthRate,
  pumpPacedToResponse,
};
