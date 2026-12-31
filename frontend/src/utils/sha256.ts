import { createAbortError } from './download';
import { isMobileDevice } from './downloadCapabilities';
import { isWebCryptoAvailable } from './e2ee';
import { Sha256Hasher, sha256HexSync } from './sha256Sync.ts';
export { Sha256Hasher, sha256HexSync };

const WEBCRYPTO_SHA256_MAX_BYTES = 16 * 1024 * 1024; // 16 MB
export const STREAM_SHA256_CHUNK_SIZE = 2 * 1024 * 1024; // 2 MB

function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export interface ComputeSha256Options {
  signal?: AbortSignal;
  chunkSize?: number;
}

const DESKTOP_MAX_SHA256_WORKERS = 2;
const MOBILE_MAX_SHA256_WORKERS = 1;

/**
 * Returns the maximum number of SHA-256 Web Workers allowed for the current device.
 */
export function getSha256WorkerPoolConcurrency(): number {
  return isMobileDevice() ? MOBILE_MAX_SHA256_WORKERS : DESKTOP_MAX_SHA256_WORKERS;
}

type WorkerResponseMessage =
  | { type: 'ack'; id: number; seq: number }
  | { type: 'result'; id: number; digest: string }
  | { type: 'error'; id: number; name: string; message: string };

interface PendingHashTask {
  id: number;
  file: Blob;
  chunkSize: number;
  signal?: AbortSignal;
  resolve: (digest: string) => void;
  reject: (err: unknown) => void;
  cleanupAbort?: () => void;
  settled: boolean;
}

interface ActiveStreamingSession {
  id: number;
  onAck: (seq: number) => void;
  onResult: (digest: string) => void;
  onError: (err: Error) => void;
  onWorkerCrash: (beforeVerified: boolean) => void;
}

interface PoolWorkerSlot {
  worker: Worker;
  busy: boolean;
  currentTask: PendingHashTask | null;
  sessions: Map<number, ActiveStreamingSession>;
}

let nextWorkerTaskId = 1;
let workerPoolDisabled = false;
let workerPoolVerified = false;
const workerSlots: PoolWorkerSlot[] = [];
const pendingTasks: PendingHashTask[] = [];

async function computeFileSha256OnMainThread(
  file: Blob,
  chunkSize: number,
  signal?: AbortSignal
): Promise<string> {
  const hasher = new Sha256Hasher();
  for (let offset = 0; offset < file.size; offset += chunkSize) {
    if (signal?.aborted) {
      throw createAbortError();
    }
    const slice = file.slice(offset, Math.min(file.size, offset + chunkSize));
    const buffer = await slice.arrayBuffer();
    if (signal?.aborted) {
      throw createAbortError();
    }
    hasher.update(new Uint8Array(buffer));
  }

  if (signal?.aborted) {
    throw createAbortError();
  }
  return hasher.digestHex();
}

function settleTaskResolve(task: PendingHashTask, digest: string): void {
  if (task.settled) return;
  task.settled = true;
  task.cleanupAbort?.();
  task.resolve(digest);
}

function settleTaskReject(task: PendingHashTask, err: unknown): void {
  if (task.settled) return;
  task.settled = true;
  task.cleanupAbort?.();
  task.reject(err);
}

function fallbackTaskToMainThread(task: PendingHashTask): void {
  if (task.settled) return;
  task.cleanupAbort?.();
  computeFileSha256OnMainThread(task.file, task.chunkSize, task.signal).then(
    (digest) => settleTaskResolve(task, digest),
    (err) => settleTaskReject(task, err)
  );
}

function removeWorkerSlot(slot: PoolWorkerSlot): void {
  const idx = workerSlots.indexOf(slot);
  if (idx !== -1) {
    workerSlots.splice(idx, 1);
  }
  try {
    slot.worker.terminate();
  } catch {
    // Ignore worker termination errors
  }
}

function drainPendingToMainThread(): void {
  while (pendingTasks.length > 0) {
    const task = pendingTasks.shift()!;
    fallbackTaskToMainThread(task);
  }
}

function spawnWorkerSlot(): PoolWorkerSlot | null {
  if (workerPoolDisabled || typeof Worker !== 'function') {
    return null;
  }

  let worker: Worker;
  try {
    worker = new Worker(new URL('./sha256.worker.ts', import.meta.url), {
      type: 'module',
    });
  } catch {
    workerPoolDisabled = true;
    return null;
  }

  const slot: PoolWorkerSlot = {
    worker,
    busy: false,
    currentTask: null,
    sessions: new Map(),
  };

  worker.addEventListener('message', (event: MessageEvent<WorkerResponseMessage>) => {
    const data = event.data;
    if (!data) return;

    const streamingSession = slot.sessions.get(data.id);
    if (streamingSession) {
      workerPoolVerified = true;
      if (data.type === 'ack') {
        streamingSession.onAck(data.seq);
      } else if (data.type === 'result') {
        slot.sessions.delete(data.id);
        streamingSession.onResult(data.digest);
      } else {
        slot.sessions.delete(data.id);
        if (data.name === 'AbortError') {
          streamingSession.onError(createAbortError());
        } else {
          const error = new Error(data.message || 'SHA-256 worker error');
          error.name = data.name || 'Error';
          streamingSession.onError(error);
        }
      }
      return;
    }

    const task = slot.currentTask;
    if (!task || task.id !== data.id) {
      return;
    }

    slot.busy = false;
    slot.currentTask = null;
    workerPoolVerified = true;

    if (data.type === 'result') {
      settleTaskResolve(task, data.digest);
    } else if (data.type === 'error' && data.name === 'AbortError') {
      settleTaskReject(task, createAbortError());
    } else if (data.type === 'error') {
      const error = new Error(data.message || 'SHA-256 worker error');
      error.name = data.name || 'Error';
      settleTaskReject(task, error);
    }

    pumpWorkerPool();
  });

  worker.addEventListener('error', () => {
    const failedTask = slot.currentTask;
    const failedSessions = Array.from(slot.sessions.values());
    const wasUnverified = !workerPoolVerified;
    slot.busy = false;
    slot.currentTask = null;
    slot.sessions.clear();
    removeWorkerSlot(slot);

    if (wasUnverified) {
      workerPoolDisabled = true;
    }

    for (const session of failedSessions) {
      session.onWorkerCrash(wasUnverified);
    }

    if (failedTask) {
      fallbackTaskToMainThread(failedTask);
    }

    if (workerPoolDisabled) {
      drainPendingToMainThread();
    } else {
      pumpWorkerPool();
    }
  });

  workerSlots.push(slot);
  return slot;
}

function dispatchTaskToSlot(slot: PoolWorkerSlot, task: PendingHashTask): void {
  if (task.settled || task.signal?.aborted) {
    settleTaskReject(task, createAbortError());
    pumpWorkerPool();
    return;
  }

  slot.busy = true;
  slot.currentTask = task;

  try {
    slot.worker.postMessage({
      type: 'hash',
      id: task.id,
      file: task.file,
      chunkSize: task.chunkSize,
    });
  } catch {
    slot.busy = false;
    slot.currentTask = null;
    fallbackTaskToMainThread(task);
    pumpWorkerPool();
  }
}

function pumpWorkerPool(): void {
  const maxWorkers = getSha256WorkerPoolConcurrency();

  while (pendingTasks.length > 0) {
    if (workerPoolDisabled || typeof Worker !== 'function') {
      drainPendingToMainThread();
      return;
    }

    let slot = workerSlots.find((s) => !s.busy) ?? null;
    if (!slot && workerSlots.length < maxWorkers) {
      slot = spawnWorkerSlot();
    }
    if (!slot) {
      if (workerPoolDisabled) {
        drainPendingToMainThread();
      }
      return;
    }

    const nextTask = pendingTasks.shift()!;
    if (nextTask.settled || nextTask.signal?.aborted) {
      settleTaskReject(nextTask, createAbortError());
      continue;
    }

    dispatchTaskToSlot(slot, nextTask);
  }
}

function computeFileSha256InWorkerPool(
  file: Blob,
  chunkSize: number,
  signal?: AbortSignal
): Promise<string> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }

  if (workerPoolDisabled || typeof Worker !== 'function') {
    return computeFileSha256OnMainThread(file, chunkSize, signal);
  }

  return new Promise<string>((resolve, reject) => {
    const task: PendingHashTask = {
      id: nextWorkerTaskId++,
      file,
      chunkSize,
      signal,
      resolve,
      reject,
      settled: false,
    };

    if (signal) {
      const onAbort = () => {
        const queuedIdx = pendingTasks.indexOf(task);
        if (queuedIdx !== -1) {
          pendingTasks.splice(queuedIdx, 1);
          settleTaskReject(task, createAbortError());
          return;
        }

        const activeSlot = workerSlots.find((s) => s.currentTask === task);
        if (activeSlot) {
          try {
            activeSlot.worker.postMessage({ type: 'abort', id: task.id });
          } catch {
            // Ignore postMessage errors during abort
          }
        }
        settleTaskReject(task, createAbortError());
      };

      signal.addEventListener('abort', onAbort, { once: true });
      task.cleanupAbort = () => {
        signal.removeEventListener('abort', onAbort);
      };
    }

    pendingTasks.push(task);
    pumpWorkerPool();
  });
}

/**
 * Terminates all pooled SHA-256 workers and resets pool state.
 * Primarily used by tests and teardown paths.
 */
export function terminateSha256WorkerPool(): void {
  while (pendingTasks.length > 0) {
    const task = pendingTasks.shift()!;
    settleTaskReject(task, createAbortError());
  }
  while (workerSlots.length > 0) {
    const slot = workerSlots.pop()!;
    if (slot.currentTask) {
      settleTaskReject(slot.currentTask, createAbortError());
      slot.currentTask = null;
    }
    for (const session of Array.from(slot.sessions.values())) {
      session.onError(createAbortError());
    }
    slot.sessions.clear();
    slot.busy = false;
    try {
      slot.worker.terminate();
    } catch {
      // Ignore worker termination errors
    }
  }
  workerPoolDisabled = false;
  workerPoolVerified = false;
}

function acquireStreamingWorkerSlot(): PoolWorkerSlot | null {
  if (workerPoolDisabled || typeof Worker !== 'function') {
    return null;
  }

  const maxWorkers = getSha256WorkerPoolConcurrency();
  if (workerSlots.length < maxWorkers) {
    const idleSlot = workerSlots.find((s) => !s.busy && s.sessions.size === 0);
    if (idleSlot) {
      return idleSlot;
    }
    const spawned = spawnWorkerSlot();
    if (spawned) {
      return spawned;
    }
  }

  if (workerSlots.length === 0) {
    return null;
  }

  let bestSlot = workerSlots[0];
  let bestScore = bestSlot.sessions.size * 2 + (bestSlot.busy ? 1 : 0);
  for (let i = 1; i < workerSlots.length; i++) {
    const candidate = workerSlots[i];
    const score = candidate.sessions.size * 2 + (candidate.busy ? 1 : 0);
    if (score < bestScore) {
      bestSlot = candidate;
      bestScore = score;
    }
  }
  return bestSlot;
}

export interface StreamingSha256UpdateOptions {
  /**
   * When true and `chunk` is an `ArrayBuffer` (or a `Uint8Array` spanning its entire backing buffer),
   * transfers ownership of the backing `ArrayBuffer` to the worker with zero copy.
   * When false (default), slices a tight copy before transfer so the caller retains `chunk`.
   */
  transfer?: boolean;
}

export interface StreamingSha256Options {
  signal?: AbortSignal;
  maxInFlightChunks?: number;
}

export interface StreamingSha256Session {
  update(chunk: ArrayBuffer | Uint8Array, options?: StreamingSha256UpdateOptions): Promise<void>;
  digest(): Promise<string>;
  abort(): void;
}

function toUint8View(chunk: ArrayBuffer | Uint8Array): Uint8Array {
  return chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
}

function copyToArrayBuffer(view: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(view.byteLength);
  copy.set(view);
  return copy.buffer;
}

function prepareTransferableBuffer(chunk: ArrayBuffer | Uint8Array, transfer: boolean): ArrayBuffer {
  if (chunk instanceof ArrayBuffer) {
    return transfer ? chunk : chunk.slice(0);
  }
  if (
    transfer &&
    chunk.byteOffset === 0 &&
    chunk.byteLength === chunk.buffer.byteLength &&
    chunk.buffer instanceof ArrayBuffer
  ) {
    return chunk.buffer;
  }
  return copyToArrayBuffer(chunk);
}

function createMainThreadStreamingSession(signal?: AbortSignal): StreamingSha256Session {
  const hasher = new Sha256Hasher();
  let aborted = Boolean(signal?.aborted);
  let finalized = false;
  let cachedDigest: string | null = null;

  const onAbort = () => {
    aborted = true;
  };
  if (signal && !aborted) {
    signal.addEventListener('abort', onAbort, { once: true });
  }
  const cleanup = () => {
    signal?.removeEventListener('abort', onAbort);
  };

  return {
    async update(chunk: ArrayBuffer | Uint8Array): Promise<void> {
      if (aborted || signal?.aborted) {
        aborted = true;
        cleanup();
        throw createAbortError();
      }
      if (finalized) {
        throw new Error('Cannot update finalized StreamingSha256Session');
      }
      if (chunk.byteLength === 0) return;
      hasher.update(toUint8View(chunk));
    },
    async digest(): Promise<string> {
      if (aborted || signal?.aborted) {
        aborted = true;
        cleanup();
        throw createAbortError();
      }
      if (!finalized) {
        finalized = true;
        cachedDigest = hasher.digestHex();
        cleanup();
      }
      return cachedDigest!;
    },
    abort(): void {
      if (aborted || finalized) return;
      aborted = true;
      cleanup();
    },
  };
}

/**
 * Creates an incremental SHA-256 hashing session backed by the bounded Web Worker pool.
 * Supports transferable ArrayBuffer handoff with bounded in-flight backpressure and
 * automatically falls back to main-thread `Sha256Hasher` if Web Workers are unavailable
 * or fail to initialize.
 */
export function createStreamingSha256Session(
  options?: StreamingSha256Options
): StreamingSha256Session {
  const signal = options?.signal;
  if (signal?.aborted) {
    return {
      async update() {
        throw createAbortError();
      },
      async digest() {
        throw createAbortError();
      },
      abort() {},
    };
  }

  const slot = acquireStreamingWorkerSlot();
  if (!slot) {
    return createMainThreadStreamingSession(signal);
  }

  const maxInFlight = Math.max(
    1,
    options?.maxInFlightChunks ?? (isMobileDevice() ? 1 : 2)
  );
  const sessionId = nextWorkerTaskId++;
  let activeSlot: PoolWorkerSlot | null = slot;
  let fallbackHasher: Sha256Hasher | null = null;
  let aborted = false;
  let finalized = false;
  let settled = false;
  let fatalError: Error | null = null;
  const isSessionAborted = () => aborted || Boolean(signal?.aborted);
  const getSessionFatalError = () => fatalError;
  let nextSeq = 1;
  let inFlightCount = 0;
  let initResolved = false;

  let resolveInit!: () => void;
  let rejectInit!: (err: unknown) => void;
  const initPromise = new Promise<void>((resolve, reject) => {
    resolveInit = resolve;
    rejectInit = reject;
  });
  // Prevent unhandled rejection if session fails before any caller awaits initPromise
  initPromise.catch(() => {});

  let digestPromise: Promise<string> | null = null;
  let resolveDigest: ((digest: string) => void) | null = null;
  let rejectDigest: ((err: unknown) => void) | null = null;
  const backpressureWaiters: Array<{ resolve: () => void; reject: (err: unknown) => void }> = [];

  const wakeBackpressure = () => {
    while (inFlightCount < maxInFlight && backpressureWaiters.length > 0) {
      const waiter = backpressureWaiters.shift()!;
      waiter.resolve();
    }
  };

  const rejectAllWaiters = (err: unknown) => {
    while (backpressureWaiters.length > 0) {
      const waiter = backpressureWaiters.shift()!;
      waiter.reject(err);
    }
    if (!initResolved) {
      initResolved = true;
      rejectInit(err);
    }
    if (rejectDigest && !settled) {
      settled = true;
      const fn = rejectDigest;
      resolveDigest = null;
      rejectDigest = null;
      fn(err);
    }
  };

  const onExternalAbort = () => {
    session.abort();
  };
  signal?.addEventListener('abort', onExternalAbort, { once: true });
  const cleanupAbort = () => {
    signal?.removeEventListener('abort', onExternalAbort);
  };

  const failSession = (err: Error) => {
    if (aborted || settled) return;
    fatalError = err;
    activeSlot?.sessions.delete(sessionId);
    activeSlot = null;
    cleanupAbort();
    rejectAllWaiters(err);
  };

  const activeRegistration: ActiveStreamingSession = {
    id: sessionId,
    onAck(seq: number) {
      if (aborted || settled) return;
      if (seq === 0) {
        if (!initResolved) {
          initResolved = true;
          resolveInit();
        }
        return;
      }
      inFlightCount = Math.max(0, inFlightCount - 1);
      wakeBackpressure();
    },
    onResult(digest: string) {
      if (aborted || settled) return;
      settled = true;
      activeSlot = null;
      cleanupAbort();
      if (resolveDigest) {
        const fn = resolveDigest;
        resolveDigest = null;
        rejectDigest = null;
        fn(digest);
      }
    },
    onError(err: Error) {
      failSession(err);
    },
    onWorkerCrash(beforeVerified: boolean) {
      if (aborted || settled) return;
      activeSlot = null;
      if (beforeVerified && nextSeq === 1) {
        fallbackHasher = new Sha256Hasher();
        if (!initResolved) {
          initResolved = true;
          resolveInit();
        }
        wakeBackpressure();
        return;
      }
      failSession(new Error('SHA-256 worker terminated unexpectedly during streaming session'));
    },
  };

  slot.sessions.set(sessionId, activeRegistration);
  try {
    slot.worker.postMessage({ type: 'init', id: sessionId });
  } catch {
    slot.sessions.delete(sessionId);
    activeSlot = null;
    fallbackHasher = new Sha256Hasher();
    initResolved = true;
    resolveInit();
  }

  const session: StreamingSha256Session = {
    async update(
      chunk: ArrayBuffer | Uint8Array,
      updateOptions?: StreamingSha256UpdateOptions
    ): Promise<void> {
      if (aborted || signal?.aborted) {
        session.abort();
        throw createAbortError();
      }
      if (finalized) {
        throw new Error('Cannot update finalized StreamingSha256Session');
      }
      if (fatalError) {
        throw fatalError;
      }
      if (chunk.byteLength === 0) return;

      if (!fallbackHasher && !workerPoolVerified && !initResolved) {
        await initPromise;
        if (isSessionAborted()) {
          session.abort();
          throw createAbortError();
        }
        const postInitError = getSessionFatalError();
        if (postInitError) {
          throw postInitError;
        }
      }

      if (fallbackHasher) {
        fallbackHasher.update(toUint8View(chunk));
        return;
      }

      while (inFlightCount >= maxInFlight) {
        await new Promise<void>((resolve, reject) => {
          backpressureWaiters.push({ resolve, reject });
        });
        if (aborted || signal?.aborted) {
          session.abort();
          throw createAbortError();
        }
        if (fatalError) {
          throw fatalError;
        }
        const activeFallback = fallbackHasher as Sha256Hasher | null;
        if (activeFallback) {
          activeFallback.update(toUint8View(chunk));
          return;
        }
      }

      if (!activeSlot) {
        throw getSessionFatalError() ?? new Error('SHA-256 streaming session is no longer active');
      }

      const transfer = Boolean(updateOptions?.transfer);
      const buffer = prepareTransferableBuffer(chunk, transfer);
      const seq = nextSeq++;
      inFlightCount++;
      try {
        activeSlot.worker.postMessage(
          {
            type: 'update',
            id: sessionId,
            seq,
            data: buffer,
            byteOffset: 0,
            byteLength: buffer.byteLength,
          },
          [buffer]
        );
      } catch (err) {
        inFlightCount = Math.max(0, inFlightCount - 1);
        const error = err instanceof Error ? err : new Error(String(err));
        failSession(error);
        throw error;
      }
    },

    async digest(): Promise<string> {
      if (aborted || signal?.aborted) {
        session.abort();
        throw createAbortError();
      }
      if (fatalError) {
        throw fatalError;
      }
      if (digestPromise) {
        return digestPromise;
      }

      finalized = true;
      digestPromise = (async () => {
        if (!fallbackHasher && !workerPoolVerified && !initResolved) {
          await initPromise;
          if (aborted || signal?.aborted) {
            session.abort();
            throw createAbortError();
          }
          if (fatalError) {
            throw fatalError;
          }
        }

        if (fallbackHasher) {
          settled = true;
          cleanupAbort();
          return fallbackHasher.digestHex();
        }

        if (!activeSlot) {
          throw fatalError ?? new Error('SHA-256 streaming session is no longer active');
        }

        return await new Promise<string>((resolve, reject) => {
          resolveDigest = resolve;
          rejectDigest = reject;
          try {
            activeSlot!.worker.postMessage({ type: 'digest', id: sessionId });
          } catch (err) {
            const error = err instanceof Error ? err : new Error(String(err));
            failSession(error);
          }
        });
      })();

      return digestPromise;
    },

    abort(): void {
      if (aborted || settled) return;
      aborted = true;
      cleanupAbort();
      if (activeSlot) {
        activeSlot.sessions.delete(sessionId);
        try {
          activeSlot.worker.postMessage({ type: 'abort', id: sessionId });
        } catch {
          // Ignore postMessage errors during abort
        }
        activeSlot = null;
      }
      rejectAllWaiters(createAbortError());
    },
  };

  return session;
}

export interface ComputeBufferSha256Options {
  signal?: AbortSignal;
  transfer?: boolean;
}

/**
 * Computes the lowercase hex SHA-256 digest of an in-memory ArrayBuffer or Uint8Array.
 * - Uses WebCrypto `crypto.subtle.digest` on secure contexts for buffers < 16 MB.
 * - Delegates plain-HTTP LAN origins and large buffers to the bounded Web Worker pool,
 *   falling back to main-thread `Sha256Hasher` when Web Workers are unavailable.
 */
export async function computeBufferSha256(
  data: ArrayBuffer | Uint8Array,
  signalOrOptions?: AbortSignal | ComputeBufferSha256Options
): Promise<string> {
  const signal = signalOrOptions instanceof AbortSignal ? signalOrOptions : signalOrOptions?.signal;
  const transfer =
    signalOrOptions instanceof AbortSignal ? false : Boolean(signalOrOptions?.transfer);

  if (signal?.aborted) {
    throw createAbortError();
  }

  const byteLength = data.byteLength;
  if (byteLength < WEBCRYPTO_SHA256_MAX_BYTES && isWebCryptoAvailable()) {
    const view = toUint8View(data);
    const digestInput =
      view.byteOffset === 0 && view.byteLength === view.buffer.byteLength && view.buffer instanceof ArrayBuffer
        ? view.buffer
        : copyToArrayBuffer(view);
    const digest = await crypto.subtle.digest('SHA-256', digestInput);
    if (signal?.aborted) {
      throw createAbortError();
    }
    return bytesToHex(new Uint8Array(digest));
  }

  const session = createStreamingSha256Session({ signal });
  try {
    if (byteLength > 0) {
      await session.update(data, { transfer });
    }
    return await session.digest();
  } catch (err) {
    session.abort();
    throw err;
  }
}

/**
 * Computes the lowercase hex SHA-256 digest of a File or Blob.
 * - Uses WebCrypto `crypto.subtle.digest` on secure contexts for files < 16 MB.
 * - Delegates files >= 16 MB and plain-HTTP LAN origins to a bounded Web Worker pool
 *   running `Sha256Hasher` off the main thread, falling back to the main thread when
 *   Web Workers are unavailable or fail to initialize.
 * - Stops immediately if `signal` is aborted.
 */
export async function computeFileSha256(
  file: Blob,
  signalOrOptions?: AbortSignal | ComputeSha256Options
): Promise<string> {
  const signal = signalOrOptions instanceof AbortSignal ? signalOrOptions : signalOrOptions?.signal;
  const chunkSize =
    signalOrOptions instanceof AbortSignal || !signalOrOptions?.chunkSize
      ? STREAM_SHA256_CHUNK_SIZE
      : Math.max(64 * 1024, signalOrOptions.chunkSize);

  if (signal?.aborted) {
    throw createAbortError();
  }

  if (file.size < WEBCRYPTO_SHA256_MAX_BYTES && isWebCryptoAvailable()) {
    const buffer = await file.arrayBuffer();
    if (signal?.aborted) {
      throw createAbortError();
    }
    const digest = await crypto.subtle.digest('SHA-256', buffer);
    if (signal?.aborted) {
      throw createAbortError();
    }
    return bytesToHex(new Uint8Array(digest));
  }

  return computeFileSha256InWorkerPool(file, chunkSize, signal);
}
