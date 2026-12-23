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
