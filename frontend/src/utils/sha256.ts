import { createAbortError } from './download';
import { isWebCryptoAvailable } from './e2ee';

const WEBCRYPTO_SHA256_MAX_BYTES = 16 * 1024 * 1024; // 16 MB
export const STREAM_SHA256_CHUNK_SIZE = 2 * 1024 * 1024; // 2 MB

// FIPS 180-4 SHA-256 initial hash values (first 32 bits of fractional parts of square roots of first 8 primes)
const INITIAL_HASH = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

// FIPS 180-4 SHA-256 round constants (first 32 bits of fractional parts of cube roots of first 64 primes)
const ROUND_CONSTANTS = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

/**
 * Zero-dependency incremental FIPS 180-4 SHA-256 hasher.
 * Safe for plain-HTTP LAN origins and large multi-gigabyte files.
 */
export class Sha256Hasher {
  private readonly state = new Uint32Array(INITIAL_HASH);
  private readonly block = new Uint8Array(64);
  private readonly w = new Uint32Array(64);
  private blockLength = 0;
  private totalBytes = 0;
  private finalized = false;

  update(data: Uint8Array): this {
    if (this.finalized) {
      throw new Error('Cannot update finalized Sha256Hasher');
    }
    const len = data.length;
    if (len === 0) return this;

    this.totalBytes += len;
    let offset = 0;

    if (this.blockLength > 0) {
      const needed = 64 - this.blockLength;
      if (len < needed) {
        this.block.set(data, this.blockLength);
        this.blockLength += len;
        return this;
      }
      this.block.set(data.subarray(0, needed), this.blockLength);
      this.compress(this.block, 0);
      this.blockLength = 0;
      offset = needed;
    }

    while (offset + 64 <= len) {
      this.compress(data, offset);
      offset += 64;
    }

    if (offset < len) {
      this.block.set(data.subarray(offset), 0);
      this.blockLength = len - offset;
    }

    return this;
  }

  digestHex(): string {
    if (!this.finalized) {
      this.finalized = true;
      const block = this.block;
      let pos = this.blockLength;

      block[pos++] = 0x80;
      if (pos > 56) {
        block.fill(0, pos, 64);
        this.compress(block, 0);
        pos = 0;
      }
      block.fill(0, pos, 56);

      // Total bit length as unsigned 64-bit big-endian integer (handles files > 512 MiB)
      const highBits = Math.floor(this.totalBytes / 0x20000000) >>> 0;
      const lowBits = (this.totalBytes << 3) >>> 0;

      block[56] = (highBits >>> 24) & 0xff;
      block[57] = (highBits >>> 16) & 0xff;
      block[58] = (highBits >>> 8) & 0xff;
      block[59] = highBits & 0xff;
      block[60] = (lowBits >>> 24) & 0xff;
      block[61] = (lowBits >>> 16) & 0xff;
      block[62] = (lowBits >>> 8) & 0xff;
      block[63] = lowBits & 0xff;

      this.compress(block, 0);
    }

    let hex = '';
    for (let i = 0; i < 8; i++) {
      hex += this.state[i].toString(16).padStart(8, '0');
    }
    return hex;
  }

  private compress(buf: Uint8Array, offset: number): void {
    const w = this.w;
    for (let i = 0; i < 16; i++) {
      const j = offset + i * 4;
      w[i] = ((buf[j] << 24) | (buf[j + 1] << 16) | (buf[j + 2] << 8) | buf[j + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = this.state[0];
    let b = this.state[1];
    let c = this.state[2];
    let d = this.state[3];
    let e = this.state[4];
    let f = this.state[5];
    let g = this.state[6];
    let h = this.state[7];

    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + ROUND_CONSTANTS[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    this.state[0] = (this.state[0] + a) >>> 0;
    this.state[1] = (this.state[1] + b) >>> 0;
    this.state[2] = (this.state[2] + c) >>> 0;
    this.state[3] = (this.state[3] + d) >>> 0;
    this.state[4] = (this.state[4] + e) >>> 0;
    this.state[5] = (this.state[5] + f) >>> 0;
    this.state[6] = (this.state[6] + g) >>> 0;
    this.state[7] = (this.state[7] + h) >>> 0;
  }
}

const utf8Encoder = new TextEncoder();

/**
 * Computes the lowercase hex SHA-256 digest of a UTF-8 string synchronously.
 * Safe for plain-HTTP LAN origins where WebCrypto `crypto.subtle` is unavailable.
 */
export function sha256HexSync(input: string): string {
  return new Sha256Hasher().update(utf8Encoder.encode(input)).digestHex();
}

export interface ComputeSha256Options {
  signal?: AbortSignal;
  chunkSize?: number;
}

const DESKTOP_MAX_SHA256_WORKERS = 2;
const MOBILE_MAX_SHA256_WORKERS = 1;

function isMobileSha256Device(): boolean {
  return typeof navigator !== 'undefined' && /android|iphone|ipad|ipod|mobile/i.test(navigator.userAgent);
}

/**
 * Returns the maximum number of SHA-256 Web Workers allowed for the current device.
 */
export function getSha256WorkerPoolConcurrency(): number {
  return isMobileSha256Device() ? MOBILE_MAX_SHA256_WORKERS : DESKTOP_MAX_SHA256_WORKERS;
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
    options?.maxInFlightChunks ?? (isMobileSha256Device() ? 1 : 2)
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
