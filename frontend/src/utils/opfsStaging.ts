/**
 * Origin Private File System (OPFS) staging backend for resumable Service Worker downloads.
 *
 * - Uses FileSystemFileHandle.createWritable({ keepExistingData }) on Chrome/Firefox/Edge.
 * - Falls back to a dedicated Web Worker with FileSystemSyncAccessHandle on Safari.
 * - Enforces navigator.storage.estimate() quota headroom before selecting OPFS staging.
 * - Uses Web Locks (when available) so startup cleanup deletes orphaned staging files
 *   from closed tabs without disturbing active or paused downloads in other open tabs.
 */

import type { OpfsWorkerRequest, OpfsWorkerResponse } from './opfsStaging.worker';

export const OPFS_STAGING_DIR_NAME = 'airbridge-download-staging';
export const OPFS_STAGE_FILE_PREFIX = 'airbridge-stage-';
export const OPFS_QUOTA_MIN_HEADROOM_BYTES = 32 * 1024 * 1024; // 32 MiB safety floor
export const OPFS_QUOTA_HEADROOM_RATIO = 0.15; // 15% safety margin

interface OpfsWritableLike {
  write: (data: { type: 'write'; position: number; data: Uint8Array } | Uint8Array | ArrayBuffer) => Promise<void>;
  close: () => Promise<void>;
  abort?: () => Promise<void>;
}

interface OpfsFileHandleLike {
  createWritable?: (options?: { keepExistingData?: boolean }) => Promise<OpfsWritableLike>;
  getFile: () => Promise<File | Blob>;
}

interface OpfsDirectoryHandleLike {
  getDirectoryHandle: (name: string, options?: { create?: boolean }) => Promise<OpfsDirectoryHandleLike>;
  getFileHandle: (name: string, options?: { create?: boolean }) => Promise<OpfsFileHandleLike>;
  removeEntry: (name: string, options?: { recursive?: boolean }) => Promise<void>;
  entries?: () => AsyncIterableIterator<[string, { kind?: string; name?: string }]>;
  keys?: () => AsyncIterableIterator<string>;
}

interface StorageManagerLike {
  getDirectory?: () => Promise<OpfsDirectoryHandleLike>;
  estimate?: () => Promise<{ quota?: number; usage?: number }>;
}

interface NavigatorLocksLike {
  request: (
    name: string,
    options: { mode?: 'exclusive' | 'shared'; ifAvailable?: boolean },
    callback: (lock: unknown | null) => Promise<void> | void
  ) => Promise<void>;
}

export interface OpfsStagingWriter {
  readonly fileName: string;
  readonly usesWorker: boolean;
  write: (position: number, data: ArrayBuffer) => Promise<void>;
  close: () => Promise<void>;
  abort: () => Promise<void>;
  getFile: () => Promise<Blob>;
  deleteFile: () => Promise<void>;
}

const activeTabLocks = new Map<string, () => void>();

function getStorageManager(): StorageManagerLike | null {
  if (typeof navigator === 'undefined') return null;
  const storage = (navigator as Navigator & { storage?: StorageManagerLike }).storage;
  return storage ?? null;
}

function getNavigatorLocks(): NavigatorLocksLike | null {
  if (typeof navigator === 'undefined') return null;
  const locks = (navigator as Navigator & { locks?: NavigatorLocksLike }).locks;
  return locks && typeof locks.request === 'function' ? locks : null;
}

function lockNameForStageFile(fileName: string): string {
  return `airbridge-opfs-stage:${fileName}`;
}

function acquireTabLock(fileName: string): void {
  if (activeTabLocks.has(fileName)) return;
  const locks = getNavigatorLocks();
  if (!locks) return;

  let releaseLock: (() => void) | null = null;
  const held = new Promise<void>((resolve) => {
    releaseLock = resolve;
  });
  activeTabLocks.set(fileName, () => {
    activeTabLocks.delete(fileName);
    releaseLock?.();
  });

  try {
    void locks
      .request(lockNameForStageFile(fileName), { mode: 'exclusive' }, () => held)
      .catch(() => {
        activeTabLocks.delete(fileName);
      });
  } catch {
    activeTabLocks.delete(fileName);
  }
}

function releaseTabLock(fileName: string): void {
  const release = activeTabLocks.get(fileName);
  if (release) {
    release();
  }
}

export function generateOpfsStageFileName(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${OPFS_STAGE_FILE_PREFIX}${crypto.randomUUID().replace(/-/g, '')}.part`;
  }
  return `${OPFS_STAGE_FILE_PREFIX}${Date.now()}_${Math.random().toString(36).slice(2, 12)}.part`;
}

export function getRequiredOpfsBytes(fileSize: number): number {
  const headroom = Math.max(OPFS_QUOTA_MIN_HEADROOM_BYTES, Math.ceil(fileSize * OPFS_QUOTA_HEADROOM_RATIO));
  return fileSize + headroom;
}

/**
 * Synchronous capability check used for UI/queue affordances before async quota probing.
 */
export function supportsOpfsStaging(): boolean {
  const storage = getStorageManager();
  if (!storage || typeof storage.getDirectory !== 'function' || typeof storage.estimate !== 'function') {
    return false;
  }
  return true;
}

/**
 * Verifies OPFS availability, directory access (catches private browsing SecurityError),
 * and remaining origin storage quota with safety headroom before staging a download.
 */
export async function canStageDownloadInOpfs(fileSize: number): Promise<boolean> {
  if (!Number.isFinite(fileSize) || fileSize <= 0) return false;
  if (!supportsOpfsStaging()) return false;
  const storage = getStorageManager();
  if (!storage?.estimate || !storage?.getDirectory) return false;

  try {
    const estimate = await storage.estimate();
    const quota = estimate?.quota;
    const usage = typeof estimate?.usage === 'number' && Number.isFinite(estimate.usage) ? estimate.usage : 0;
    if (typeof quota !== 'number' || !Number.isFinite(quota) || quota <= 0) {
      return false;
    }
    const remaining = Math.max(0, quota - usage);
    if (remaining < getRequiredOpfsBytes(fileSize)) {
      return false;
    }

    // Confirm OPFS root is actually accessible (Firefox Private Browsing rejects getDirectory).
    const root = await storage.getDirectory();
    if (!root || typeof root.getDirectoryHandle !== 'function') {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function getStagingDirectory(create: boolean): Promise<OpfsDirectoryHandleLike | null> {
  const storage = getStorageManager();
  if (!storage || typeof storage.getDirectory !== 'function') return null;
  try {
    const root = await storage.getDirectory();
    return await root.getDirectoryHandle(OPFS_STAGING_DIR_NAME, { create });
  } catch {
    return null;
  }
}

export async function deleteOpfsStagingFile(fileName?: string | null): Promise<boolean> {
  if (!fileName) return false;
  try {
    const dir = await getStagingDirectory(false);
    if (!dir) return false;
    await dir.removeEntry(fileName);
    return true;
  } catch {
    return false;
  } finally {
    releaseTabLock(fileName);
  }
}

/**
 * Removes orphaned OPFS staging files left behind by closed or crashed tabs.
 * Uses Web Locks (when available) so files owned by other open tabs are preserved.
 */
export async function cleanupOrphanedOpfsStagingFiles(): Promise<number> {
  if (!supportsOpfsStaging()) return 0;
  const dir = await getStagingDirectory(false);
  if (!dir) return 0;

  const entryNames: string[] = [];
  try {
    if (typeof dir.entries === 'function') {
      for await (const [name] of dir.entries()) {
        if (name.startsWith(OPFS_STAGE_FILE_PREFIX)) {
          entryNames.push(name);
        }
      }
    } else if (typeof dir.keys === 'function') {
      for await (const name of dir.keys()) {
        if (name.startsWith(OPFS_STAGE_FILE_PREFIX)) {
          entryNames.push(name);
        }
      }
    }
  } catch {
    return 0;
  }

  let removedCount = 0;
  const locks = getNavigatorLocks();
  for (const name of entryNames) {
    if (activeTabLocks.has(name)) {
      continue;
    }
    if (locks) {
      try {
        await locks.request(
          lockNameForStageFile(name),
          { mode: 'exclusive', ifAvailable: true },
          async (lock) => {
            if (!lock) return;
            try {
              await dir.removeEntry(name);
              removedCount++;
            } catch {
              // Ignore concurrent removal
            }
          }
        );
      } catch {
        // Ignore lock errors
      }
    } else {
      try {
        await dir.removeEntry(name);
        removedCount++;
      } catch {
        // Ignore removal errors
      }
    }
  }

  return removedCount;
}

class WorkerOpfsStagingWriter implements OpfsStagingWriter {
  readonly fileName: string;
  readonly usesWorker = true;
  private readonly fileHandle: OpfsFileHandleLike;
  private worker: Worker | null;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: () => void; reject: (err: Error) => void }>();
  private closed = false;

  constructor(fileName: string, fileHandle: OpfsFileHandleLike, worker: Worker) {
    this.fileName = fileName;
    this.fileHandle = fileHandle;
    this.worker = worker;

    worker.addEventListener('message', (event: MessageEvent<OpfsWorkerResponse>) => {
      const data = event.data;
      if (!data || typeof data !== 'object') return;
      const entry = this.pending.get(data.id);
      if (!entry) return;
      this.pending.delete(data.id);
      if (data.type === 'ok') {
        entry.resolve();
      } else {
        const err = new Error(data.message || 'OPFS worker error');
        err.name = data.name || 'Error';
        entry.reject(err);
      }
    });

    worker.addEventListener('error', (event: ErrorEvent) => {
      const err = new Error(event?.message || 'OPFS staging worker crashed');
      this.rejectAll(err);
      this.terminateWorker();
    });
  }

  private rejectAll(err: Error): void {
    for (const entry of this.pending.values()) {
      entry.reject(err);
    }
    this.pending.clear();
  }

  private terminateWorker(): void {
    if (!this.worker) return;
    try {
      this.worker.terminate();
    } catch {
      // Ignore worker termination error
    }
    this.worker = null;
  }

  private send(msg: OpfsWorkerRequest, transfer?: Transferable[]): Promise<void> {
    if (!this.worker) {
      return Promise.reject(new Error('OPFS staging worker is closed'));
    }
    return new Promise<void>((resolve, reject) => {
      this.pending.set(msg.id, { resolve, reject });
      try {
        if (transfer && transfer.length > 0) {
          this.worker!.postMessage(msg, transfer);
        } else {
          this.worker!.postMessage(msg);
        }
      } catch (err) {
        this.pending.delete(msg.id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async open(keepExistingData: boolean): Promise<void> {
    const id = this.nextId++;
    await this.send({
      type: 'open',
      id,
      dirName: OPFS_STAGING_DIR_NAME,
      fileName: this.fileName,
      keepExistingData,
    });
  }

  async write(position: number, data: ArrayBuffer): Promise<void> {
    const id = this.nextId++;
    await this.send(
      {
        type: 'write',
        id,
        position,
        data,
      },
      [data]
    );
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.worker) {
      const id = this.nextId++;
      try {
        await this.send({ type: 'close', id });
      } finally {
        this.terminateWorker();
      }
    }
  }

  async abort(): Promise<void> {
    await this.close().catch(() => {});
  }

  async getFile(): Promise<Blob> {
    await this.close();
    return await this.fileHandle.getFile();
  }

  async deleteFile(): Promise<void> {
    if (this.worker) {
      const id = this.nextId++;
      this.closed = true;
      try {
        await this.send({
          type: 'remove',
          id,
          dirName: OPFS_STAGING_DIR_NAME,
          fileName: this.fileName,
        });
      } catch {
        // Fall through to main-thread removal
      } finally {
        this.terminateWorker();
      }
    }
    await deleteOpfsStagingFile(this.fileName);
  }
}

class WritableOpfsStagingWriter implements OpfsStagingWriter {
  readonly fileName: string;
  readonly usesWorker = false;
  private readonly fileHandle: OpfsFileHandleLike;
  private readonly writable: OpfsWritableLike;
  private closed = false;

  constructor(fileName: string, fileHandle: OpfsFileHandleLike, writable: OpfsWritableLike) {
    this.fileName = fileName;
    this.fileHandle = fileHandle;
    this.writable = writable;
  }

  async write(position: number, data: ArrayBuffer): Promise<void> {
    await this.writable.write({
      type: 'write',
      position,
      data: new Uint8Array(data),
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.writable.close();
  }

  async abort(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (typeof this.writable.abort === 'function') {
      await this.writable.abort();
    } else {
      await this.writable.close();
    }
  }

  async getFile(): Promise<Blob> {
    await this.close();
    return await this.fileHandle.getFile();
  }

  async deleteFile(): Promise<void> {
    await this.abort().catch(() => {});
    await deleteOpfsStagingFile(this.fileName);
  }
}

export async function openOpfsStagingWriter(options: {
  fileName?: string;
  keepExistingData: boolean;
}): Promise<OpfsStagingWriter> {
  const dir = await getStagingDirectory(true);
  if (!dir) {
    throw new Error('OPFS staging directory is unavailable');
  }

  const fileName = options.fileName || generateOpfsStageFileName();
  const fileHandle = await dir.getFileHandle(fileName, { create: !options.keepExistingData });
  acquireTabLock(fileName);

  try {
    if (typeof fileHandle.createWritable === 'function') {
      const writable = await fileHandle.createWritable({ keepExistingData: options.keepExistingData });
      return new WritableOpfsStagingWriter(fileName, fileHandle, writable);
    }

    if (typeof Worker !== 'function') {
      throw new Error('Neither OPFS createWritable nor Web Worker is available');
    }

    const worker = new Worker(new URL('./opfsStaging.worker.ts', import.meta.url), {
      type: 'module',
    });
    const writer = new WorkerOpfsStagingWriter(fileName, fileHandle, worker);
    await writer.open(options.keepExistingData);
    return writer;
  } catch (err) {
    if (!options.keepExistingData) {
      await deleteOpfsStagingFile(fileName);
    }
    throw err;
  }
}

const OPFS_EXPORT_CHUNK_SIZE = 2 * 1024 * 1024; // 2 MiB bounded slices when streaming staged OPFS file to SW
const SW_STREAM_REGISTER_TIMEOUT_MS = 500;
const SW_STREAM_START_TIMEOUT_MS = 6000;

function createOpfsAbortError(): Error {
  try {
    return new DOMException('Download aborted', 'AbortError');
  } catch {
    const err = new Error('Download aborted');
    err.name = 'AbortError';
    return err;
  }
}

function isOpfsAbortError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && 'name' in err && (err as { name?: string }).name === 'AbortError');
}

function generateOpfsStreamId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().replace(/-/g, '');
  }
  return `sw_${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;
}

function concatPartsToBuffer(parts: Uint8Array[], totalLength: number): ArrayBuffer {
  if (parts.length === 1 && parts[0].byteOffset === 0 && parts[0].byteLength === parts[0].buffer.byteLength) {
    return parts[0].buffer as ArrayBuffer;
  }
  const merged = new Uint8Array(totalLength);
  let offset = 0;
  for (const part of parts) {
    merged.set(part, offset);
    offset += part.byteLength;
  }
  return merged.buffer;
}

/**
 * Streams a finished OPFS-backed File/Blob once through the local Service Worker
 * `/sw-download/` endpoint in bounded chunks so peak JS heap stays low.
 */
export async function streamBlobViaServiceWorker(
  blob: Blob,
  filename: string,
  fileSize: number,
  mimeType: string,
  triggerDownload: (url: string) => () => void,
  signal?: AbortSignal
): Promise<{ ok: boolean; mimeType?: string }> {
  if (signal?.aborted) throw createOpfsAbortError();
  const controller = typeof navigator !== 'undefined' ? navigator.serviceWorker?.controller : null;
  if (!controller || typeof MessageChannel === 'undefined') {
    return { ok: false };
  }

  const streamId = generateOpfsStreamId();
  const channel = new MessageChannel();
  const port = channel.port1;

  const internalAbort = new AbortController();
  const onExternalAbort = () => {
    internalAbort.abort();
  };
  signal?.addEventListener('abort', onExternalAbort, { once: true });
  const combinedSignal = internalAbort.signal;

  let readyReceived = false;
  let swStarted = false;
  let swCancelled = false;
  let swDone = false;
  let swCredits = 0;
  let cleanupStreamFrame: (() => void) | null = null;
  const waiters = new Set<() => void>();

  const notifyWaiters = () => {
    for (const wake of Array.from(waiters)) {
      wake();
    }
  };

  const waitUntil = (predicate: () => boolean, timeoutMs?: number): Promise<void> => {
    if (predicate()) return Promise.resolve();
    if (combinedSignal.aborted) return Promise.reject(createOpfsAbortError());
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        combinedSignal.removeEventListener('abort', onAbort);
        waiters.delete(check);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(createOpfsAbortError());
      };
      const check = () => {
        if (settled) return;
        if (combinedSignal.aborted) {
          onAbort();
          return;
        }
        if (predicate()) {
          settled = true;
          cleanup();
          resolve();
        }
      };
      if (timeoutMs) {
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new Error('Service worker download stream timed out'));
        }, timeoutMs);
      }
      combinedSignal.addEventListener('abort', onAbort, { once: true });
      waiters.add(check);
    });
  };

  port.onmessage = (msgEvent) => {
    const msg = msgEvent.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'ready') {
      readyReceived = true;
      notifyWaiters();
      return;
    }
    if (msg.type === 'start') {
      swStarted = true;
      swCredits += 2;
      notifyWaiters();
      return;
    }
    if (msg.type === 'pull') {
      swCredits = Math.min(2, swCredits + 1);
      notifyWaiters();
      return;
    }
    if (msg.type === 'done') {
      swDone = true;
      notifyWaiters();
      return;
    }
    if (msg.type === 'cancel') {
      swCancelled = true;
      internalAbort.abort();
      notifyWaiters();
    }
  };

  try {
    controller.postMessage(
      {
        type: 'AIRBRIDGE_SW_DOWNLOAD_REGISTER',
        id: streamId,
        filename,
        size: fileSize,
        mimeType,
      },
      [channel.port2]
    );

    try {
      await waitUntil(() => readyReceived, SW_STREAM_REGISTER_TIMEOUT_MS);
    } catch {
      return { ok: false };
    }

    const swStreamUrl = `/sw-download/${streamId}/${encodeURIComponent(filename)}`;
    cleanupStreamFrame = triggerDownload(swStreamUrl);

    for (let offset = 0; offset < fileSize; offset += OPFS_EXPORT_CHUNK_SIZE) {
      await waitUntil(() => swStarted && swCredits > 0, SW_STREAM_START_TIMEOUT_MS);
      if (combinedSignal.aborted) throw createOpfsAbortError();
      const end = Math.min(fileSize, offset + OPFS_EXPORT_CHUNK_SIZE);
      const chunkBuf = await blob.slice(offset, end).arrayBuffer();
      if (combinedSignal.aborted) throw createOpfsAbortError();
      swCredits--;
      port.postMessage({ type: 'chunk', data: chunkBuf }, [chunkBuf]);
      notifyWaiters();
    }

    if (combinedSignal.aborted) throw createOpfsAbortError();
    port.postMessage({ type: 'end' });
    await waitUntil(() => swDone, 3000).catch(() => {});
    return { ok: true, mimeType };
  } catch (err) {
    if (swCancelled || signal?.aborted || isOpfsAbortError(err)) {
      throw createOpfsAbortError();
    }
    if (swStarted) {
      try {
        port.postMessage({ type: 'error', message: err instanceof Error ? err.message : 'Download failed' });
      } catch {}
    }
    throw err;
  } finally {
    signal?.removeEventListener('abort', onExternalAbort);
    waiters.clear();
    try { cleanupStreamFrame?.(); } catch {}
    try { port.onmessage = null; } catch {}
    try { port.close(); } catch {}
  }
}

export interface OpfsSwDownloadCheckpointLike {
  mode: 'disk' | 'parallel' | 'opfs' | null;
  opfsFileName?: string;
  completedRanges: Set<number>;
  expectedSha256?: string | null;
}

export async function executeOpfsServiceWorkerDownload(
  filename: string,
  fileSize: number,
  mimeType: string,
  checkpoint: OpfsSwDownloadCheckpointLike | undefined,
  signal: AbortSignal | undefined,
  isPauseAbort: (() => boolean) | undefined,
  onProgress: ((info: { percent: number; loadedBytes: number }) => void) | undefined,
  writeSemaphore: { acquire: (sig?: AbortSignal) => Promise<void>; release: () => void },
  runRanges: (
    onRange: (range: { start: number }, parts: Uint8Array[], totalLength: number) => Promise<void>,
    sig: AbortSignal
  ) => Promise<string | null>,
  createChecksumError: (message: string, expected: string, actual: string) => Error,
  isFatalNonResumableError: (err: unknown) => boolean,
  clearCheckpoint: () => void,
  triggerDownload: (url: string) => () => void,
  computeSha256: (file: Blob, opts?: { signal?: AbortSignal }) => Promise<string>
): Promise<{ ok: boolean; mimeType?: string }> {
  if (signal?.aborted) throw createOpfsAbortError();
  const controller = typeof navigator !== 'undefined' ? navigator.serviceWorker?.controller : null;
  if (!controller || typeof MessageChannel === 'undefined') {
    return { ok: false };
  }

  const internalAbort = new AbortController();
  const onExternalAbort = () => {
    internalAbort.abort();
  };
  signal?.addEventListener('abort', onExternalAbort, { once: true });
  const combinedSignal = internalAbort.signal;

  const wasResumed = Boolean(
    checkpoint && checkpoint.completedRanges.size > 0 && checkpoint.opfsFileName
  );
  let writer: OpfsStagingWriter | null = null;
  let stagingFileName = wasResumed ? checkpoint?.opfsFileName : undefined;

  try {
    if (wasResumed && stagingFileName) {
      try {
        writer = await openOpfsStagingWriter({
          fileName: stagingFileName,
          keepExistingData: true,
        });
      } catch {
        stagingFileName = undefined;
        clearCheckpoint();
      }
    }

    if (!writer) {
      writer = await openOpfsStagingWriter({
        keepExistingData: false,
      });
      stagingFileName = writer.fileName;
    }

    if (checkpoint) {
      checkpoint.mode = 'opfs';
      checkpoint.opfsFileName = stagingFileName;
    }

    let writeChain: Promise<void> = Promise.resolve();
    let writeError: unknown = null;

    const queueOpfsWrite = async (position: number, data: ArrayBuffer): Promise<{ writeDone: Promise<void> }> => {
      if (combinedSignal.aborted) throw createOpfsAbortError();
      if (writeError) throw writeError;
      await writeSemaphore.acquire(combinedSignal);
      if (combinedSignal.aborted) {
        writeSemaphore.release();
        throw createOpfsAbortError();
      }
      if (writeError) {
        writeSemaphore.release();
        throw writeError;
      }
      const activeWriter = writer!;
      const p = (writeChain = writeChain.then(
        async () => {
          try {
            if (combinedSignal.aborted) {
              const abortErr = createOpfsAbortError();
              writeError = abortErr;
              throw abortErr;
            }
            await activeWriter.write(position, data);
          } catch (err) {
            writeError = err;
            throw err;
          } finally {
            writeSemaphore.release();
          }
        },
        (prevErr) => {
          writeSemaphore.release();
          throw prevErr;
        }
      ));
      p.catch(() => {});
      return { writeDone: p };
    };

    const resolvedExpectedSha256 = await runRanges(async (range, parts, totalLength) => {
      const buf = concatPartsToBuffer(parts, totalLength);
      const { writeDone } = await queueOpfsWrite(range.start, buf);
      await writeDone;
    }, combinedSignal);

    await writeChain;
    if (combinedSignal.aborted) throw createOpfsAbortError();

    const stagedFile = await writer.getFile();
    if (combinedSignal.aborted) throw createOpfsAbortError();

    const expectedSha256 = resolvedExpectedSha256 ?? checkpoint?.expectedSha256 ?? null;
    if (expectedSha256) {
      const actualSha256 = await computeSha256(stagedFile, { signal: combinedSignal });
      if (combinedSignal.aborted) throw createOpfsAbortError();
      if (actualSha256 !== expectedSha256) {
        throw createChecksumError(
          `Download integrity check failed for ${filename}: checksum mismatch`,
          expectedSha256,
          actualSha256
        );
      }
    }

    const swResult = await streamBlobViaServiceWorker(
      stagedFile,
      filename,
      fileSize,
      mimeType,
      triggerDownload,
      combinedSignal
    );
    if (!swResult.ok) {
      throw new Error('Service worker export stream unavailable');
    }

    await writer.deleteFile();
    writer = null;
    stagingFileName = undefined;
    clearCheckpoint();
    if (onProgress) onProgress({ percent: 100, loadedBytes: fileSize });
    return { ok: true, mimeType };
  } catch (err) {
    internalAbort.abort();
    const isExplicitCancel = Boolean(signal?.aborted && !isPauseAbort?.());
    const shouldKeepPartial = Boolean(
      checkpoint &&
        !isExplicitCancel &&
        !isFatalNonResumableError(err) &&
        (isPauseAbort?.() || checkpoint.completedRanges.size > 0)
    );

    if (shouldKeepPartial) {
      if (writer) {
        await writer.close().catch(() => {});
      }
    } else {
      if (writer) {
        await writer.deleteFile().catch(() => {});
      } else if (stagingFileName) {
        await deleteOpfsStagingFile(stagingFileName).catch(() => {});
      }
      clearCheckpoint();
    }
    throw err;
  } finally {
    signal?.removeEventListener('abort', onExternalAbort);
  }
}
