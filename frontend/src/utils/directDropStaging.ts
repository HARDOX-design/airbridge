/**
 * Receiver partial staging store for resumable Direct Drop transfers (WebRTC & Direct Pipe).
 *
 * Storage tiers:
 *   1. OPFS (`navigator.storage.getDirectory()` -> `airbridge-direct-staging/`)
 *   2. IndexedDB (`airbridge-direct-drop-staging`)
 *   3. In-memory / non-resumable fallback when storage quota or private browsing blocks persistence
 *
 * Includes bounded TTL cleanup for abandoned transfers and byte-length + optional SHA-256
 * integrity verification before committing the completed file.
 */

export const DIRECT_STAGING_OPFS_DIR = 'airbridge-direct-staging';
export const DIRECT_STAGING_IDB_NAME = 'airbridge-direct-drop-staging';
export const DIRECT_STAGING_IDB_STORE = 'chunks';
export const DIRECT_STAGING_META_STORE = 'meta';
export const DIRECT_STAGING_TTL_MS = 30 * 60 * 1000; // 30 minutes
export const DIRECT_STAGING_MIN_HEADROOM_BYTES = 16 * 1024 * 1024; // 16 MiB

export type StagingBackendKind = 'opfs' | 'indexeddb' | 'memory';

export interface StagedTransferCheckpoint {
  key: string;
  name: string;
  size: number;
  mime: string;
  receivedBytes: number;
  updatedAt: number;
  expiresAt: number;
  backend: StagingBackendKind;
}

export interface IntegrityCheckResult {
  valid: boolean;
  actualSize: number;
  expectedSize: number;
  actualSha256?: string;
  expectedSha256?: string;
  error?: string;
}

export interface DirectStagingOpfsWritableLike {
  write: (
    data: { type: 'write'; position: number; data: Uint8Array } | Uint8Array | ArrayBuffer
  ) => Promise<void>;
  close: () => Promise<void>;
  abort?: () => Promise<void>;
}

export interface DirectStagingOpfsFileHandleLike {
  createWritable?: (options?: { keepExistingData?: boolean }) => Promise<DirectStagingOpfsWritableLike>;
  getFile: () => Promise<Blob>;
}

export interface DirectStagingOpfsDirLike {
  getDirectoryHandle: (name: string, options?: { create?: boolean }) => Promise<DirectStagingOpfsDirLike>;
  getFileHandle: (name: string, options?: { create?: boolean }) => Promise<DirectStagingOpfsFileHandleLike>;
  removeEntry: (name: string, options?: { recursive?: boolean }) => Promise<void>;
  keys?: () => AsyncIterableIterator<string>;
}

export interface DirectStagingStorageLike {
  getDirectory?: () => Promise<DirectStagingOpfsDirLike>;
  estimate?: () => Promise<{ quota?: number; usage?: number }>;
}

export interface DirectDropStagingStoreOptions {
  ttlMs?: number;
  now?: () => number;
  storage?: DirectStagingStorageLike | null;
  indexedDBFactory?: IDBFactory | null;
  onStorageUnavailable?: (reason: string) => void;
}

function sanitizeStageFileName(key: string): string {
  const safe = key.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 96);
  return `dd_${safe || 'transfer'}.part`;
}

function toUint8Array(chunk: ArrayBuffer | Uint8Array): Uint8Array<ArrayBuffer> {
  if (chunk instanceof Uint8Array) {
    if (chunk.buffer instanceof ArrayBuffer) {
      return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    }
    const copy = new Uint8Array(chunk.byteLength);
    copy.set(chunk);
    return copy;
  }
  return new Uint8Array(chunk);
}

export async function computeSha256Hex(data: Blob | Uint8Array | ArrayBuffer): Promise<string | undefined> {
  if (typeof crypto === 'undefined' || !crypto.subtle || typeof crypto.subtle.digest !== 'function') {
    return undefined;
  }
  let buf: ArrayBuffer;
  if (data instanceof Blob) {
    buf = await data.arrayBuffer();
  } else if (data instanceof Uint8Array) {
    if (data.buffer instanceof ArrayBuffer && data.byteOffset === 0 && data.byteLength === data.buffer.byteLength) {
      buf = data.buffer;
    } else {
      const copy = new Uint8Array(data.byteLength);
      copy.set(data);
      buf = copy.buffer;
    }
  } else {
    buf = data;
  }
  const hashBuffer = await crypto.subtle.digest('SHA-256', buf);
  const hashBytes = new Uint8Array(hashBuffer);
  return Array.from(hashBytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function verifyTransferIntegrity(
  data: Blob | Uint8Array | ArrayBuffer,
  expectedSize: number,
  expectedSha256?: string
): Promise<IntegrityCheckResult> {
  const actualSize = data instanceof Blob ? data.size : data.byteLength;
  if (expectedSize > 0 && actualSize !== expectedSize) {
    return {
      valid: false,
      actualSize,
      expectedSize,
      expectedSha256,
      error: `Integrity check failed: expected ${expectedSize} bytes, got ${actualSize} bytes`,
    };
  }
  if (expectedSha256) {
    const actualSha256 = await computeSha256Hex(data);
    if (actualSha256 && actualSha256.toLowerCase() !== expectedSha256.toLowerCase()) {
      return {
        valid: false,
        actualSize,
        expectedSize,
        actualSha256,
        expectedSha256,
        error: 'Integrity check failed: SHA-256 hash mismatch',
      };
    }
    return {
      valid: true,
      actualSize,
      expectedSize,
      actualSha256,
      expectedSha256,
    };
  }
  return {
    valid: true,
    actualSize,
    expectedSize,
  };
}

function getDefaultStorage(): DirectStagingStorageLike | null {
  if (typeof navigator === 'undefined') return null;
  const s = (navigator as Navigator & { storage?: DirectStagingStorageLike }).storage;
  return s ?? null;
}

function getDefaultIndexedDB(): IDBFactory | null {
  if (typeof indexedDB === 'undefined') return null;
  return indexedDB;
}

function openStagingIdb(factory: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = factory.open(DIRECT_STAGING_IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(DIRECT_STAGING_META_STORE)) {
        db.createObjectStore(DIRECT_STAGING_META_STORE, { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains(DIRECT_STAGING_IDB_STORE)) {
        db.createObjectStore(DIRECT_STAGING_IDB_STORE, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB open failed'));
  });
}

function idbTxPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
  });
}

interface InternalEntry {
  checkpoint: StagedTransferCheckpoint;
  opfsFileName?: string;
  opfsHandle?: DirectStagingOpfsFileHandleLike;
  idbChunkCount: number;
  memoryChunks: Uint8Array<ArrayBuffer>[];
}

export class DirectDropStagingStore {
  private readonly ttlMs: number;
  private readonly nowFn: () => number;
  private readonly storage: DirectStagingStorageLike | null;
  private readonly idbFactory: IDBFactory | null;
  private readonly onStorageUnavailable?: (reason: string) => void;
  private readonly entries = new Map<string, InternalEntry>();
  private readonly pendingOpfsRemovals = new Map<string, ReturnType<typeof setTimeout>>();
  private opfsDirPromise: Promise<DirectStagingOpfsDirLike | null> | null = null;
  private idbPromise: Promise<IDBDatabase | null> | null = null;
  private storageUnavailableNotified = false;
  private resumeAvailable = true;

  constructor(options: DirectDropStagingStoreOptions = {}) {
    this.ttlMs = options.ttlMs ?? DIRECT_STAGING_TTL_MS;
    this.nowFn = options.now ?? (() => Date.now());
    this.storage = options.storage !== undefined ? options.storage : getDefaultStorage();
    this.idbFactory =
      options.indexedDBFactory !== undefined ? options.indexedDBFactory : getDefaultIndexedDB();
    this.onStorageUnavailable = options.onStorageUnavailable;
  }

  get isResumeAvailable(): boolean {
    return this.resumeAvailable;
  }

  private notifyStorageUnavailable(reason: string): void {
    this.resumeAvailable = false;
    if (!this.storageUnavailableNotified) {
      this.storageUnavailableNotified = true;
      this.onStorageUnavailable?.(reason);
    }
  }

  private async hasStorageHeadroom(expectedBytes: number): Promise<boolean> {
    if (!this.storage || typeof this.storage.estimate !== 'function') {
      return true;
    }
    try {
      const est = await this.storage.estimate();
      const quota = typeof est?.quota === 'number' && Number.isFinite(est.quota) ? est.quota : 0;
      const usage = typeof est?.usage === 'number' && Number.isFinite(est.usage) ? est.usage : 0;
      if (quota > 0) {
        const remaining = Math.max(0, quota - usage);
        if (remaining < expectedBytes + DIRECT_STAGING_MIN_HEADROOM_BYTES) {
          return false;
        }
      }
      return true;
    } catch {
      return false;
    }
  }

  private async getOpfsDir(expectedBytes: number): Promise<DirectStagingOpfsDirLike | null> {
    if (!this.storage || typeof this.storage.getDirectory !== 'function') {
      return null;
    }
    if (!(await this.hasStorageHeadroom(expectedBytes))) {
      return null;
    }
    if (!this.opfsDirPromise) {
      this.opfsDirPromise = (async () => {
        try {
          const root = await this.storage!.getDirectory!();
          return await root.getDirectoryHandle(DIRECT_STAGING_OPFS_DIR, { create: true });
        } catch {
          return null;
        }
      })();
    }
    return this.opfsDirPromise;
  }

  async hasPersistentCapacity(expectedBytes: number): Promise<boolean> {
    if (!(await this.hasStorageHeadroom(expectedBytes))) {
      return false;
    }
    const opfsDir = await this.getOpfsDir(expectedBytes);
    if (opfsDir) {
      return true;
    }
    const db = await this.getIdb();
    return db !== null;
  }

  private async getIdb(): Promise<IDBDatabase | null> {
    if (!this.idbFactory) return null;
    if (!this.idbPromise) {
      this.idbPromise = openStagingIdb(this.idbFactory).catch(() => null);
    }
    return this.idbPromise;
  }

  async begin(params: {
    key: string;
    name: string;
    size: number;
    mime: string;
    reset?: boolean;
  }): Promise<StagedTransferCheckpoint> {
    const { key, name, size, mime, reset = false } = params;
    const now = this.nowFn();
    const existing = this.entries.get(key);
    if (existing && !reset) {
      if (existing.checkpoint.expiresAt > now && existing.checkpoint.size === size) {
        existing.checkpoint.updatedAt = now;
        existing.checkpoint.expiresAt = now + this.ttlMs;
        return { ...existing.checkpoint };
      }
      await this.clear(key);
    } else if (existing && reset) {
      await this.clear(key);
    }

    const hasHeadroom = await this.hasStorageHeadroom(size);

    // Tier 1: OPFS
    const opfsDir = hasHeadroom ? await this.getOpfsDir(size) : null;
    if (opfsDir) {
      try {
        const opfsFileName = sanitizeStageFileName(key);
        const pendingRemoval = this.pendingOpfsRemovals.get(opfsFileName);
        if (pendingRemoval !== undefined) {
          clearTimeout(pendingRemoval);
          this.pendingOpfsRemovals.delete(opfsFileName);
        }
        const opfsHandle = await opfsDir.getFileHandle(opfsFileName, { create: true });
        if (typeof opfsHandle.createWritable === 'function') {
          const checkpoint: StagedTransferCheckpoint = {
            key,
            name,
            size,
            mime,
            receivedBytes: 0,
            updatedAt: now,
            expiresAt: now + this.ttlMs,
            backend: 'opfs',
          };
          this.entries.set(key, {
            checkpoint,
            opfsFileName,
            opfsHandle,
            idbChunkCount: 0,
            memoryChunks: [],
          });
          return { ...checkpoint };
        }
      } catch {
        // Fall through to IndexedDB
      }
    }

    // Tier 2: IndexedDB
    const db = hasHeadroom ? await this.getIdb() : null;
    if (db) {
      try {
        const checkpoint: StagedTransferCheckpoint = {
          key,
          name,
          size,
          mime,
          receivedBytes: 0,
          updatedAt: now,
          expiresAt: now + this.ttlMs,
          backend: 'indexeddb',
        };
        const tx = db.transaction(DIRECT_STAGING_META_STORE, 'readwrite');
        await idbTxPromise(tx.objectStore(DIRECT_STAGING_META_STORE).put(checkpoint));
        this.entries.set(key, {
          checkpoint,
          idbChunkCount: 0,
          memoryChunks: [],
        });
        return { ...checkpoint };
      } catch {
        // Fall through to memory fallback
      }
    }

    // Tier 3: Memory fallback (resume unavailable)
    this.notifyStorageUnavailable('Persistent staging storage is unavailable (quota or private mode)');
    const checkpoint: StagedTransferCheckpoint = {
      key,
      name,
      size,
      mime,
      receivedBytes: 0,
      updatedAt: now,
      expiresAt: now + this.ttlMs,
      backend: 'memory',
    };
    this.entries.set(key, {
      checkpoint,
      idbChunkCount: 0,
      memoryChunks: [],
    });
    return { ...checkpoint };
  }

  getCheckpoint(key: string): StagedTransferCheckpoint | null {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (entry.checkpoint.expiresAt <= this.nowFn()) {
      void this.clear(key);
      return null;
    }
    return { ...entry.checkpoint };
  }

  async appendChunk(key: string, chunk: ArrayBuffer | Uint8Array): Promise<number> {
    const entry = this.entries.get(key);
    if (!entry) {
      throw new Error(`No active staging entry for key: ${key}`);
    }
    const bytes = toUint8Array(chunk);
    if (bytes.byteLength === 0) {
      return entry.checkpoint.receivedBytes;
    }

    const now = this.nowFn();
    const pos = entry.checkpoint.receivedBytes;

    if (entry.checkpoint.backend === 'opfs' && entry.opfsHandle?.createWritable) {
      try {
        const writable = await entry.opfsHandle.createWritable({ keepExistingData: true });
        try {
          await writable.write({ type: 'write', position: pos, data: bytes });
          await writable.close();
        } catch (err) {
          try {
            await writable.abort?.();
          } catch {
            // ignore abort error
          }
          throw err;
        }
        entry.checkpoint.receivedBytes = pos + bytes.byteLength;
        entry.checkpoint.updatedAt = now;
        entry.checkpoint.expiresAt = now + this.ttlMs;
        return entry.checkpoint.receivedBytes;
      } catch (err) {
        // Quota exceeded or permission error mid-transfer: notify and degrade cleanly
        this.notifyStorageUnavailable(
          err instanceof Error && err.message ? err.message : 'OPFS write failed'
        );
        throw err;
      }
    }

    if (entry.checkpoint.backend === 'indexeddb') {
      const db = await this.getIdb();
      if (!db) {
        this.notifyStorageUnavailable('IndexedDB unavailable during staging');
        throw new Error('IndexedDB unavailable during staging');
      }
      try {
        const chunkIdx = entry.idbChunkCount;
        const tx = db.transaction([DIRECT_STAGING_IDB_STORE, DIRECT_STAGING_META_STORE], 'readwrite');
        await idbTxPromise(
          tx.objectStore(DIRECT_STAGING_IDB_STORE).put({
            id: `${key}:${chunkIdx}`,
            key,
            index: chunkIdx,
            data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
          })
        );
        entry.idbChunkCount += 1;
        entry.checkpoint.receivedBytes = pos + bytes.byteLength;
        entry.checkpoint.updatedAt = now;
        entry.checkpoint.expiresAt = now + this.ttlMs;
        await idbTxPromise(tx.objectStore(DIRECT_STAGING_META_STORE).put(entry.checkpoint));
        return entry.checkpoint.receivedBytes;
      } catch (err) {
        this.notifyStorageUnavailable(
          err instanceof Error && err.message ? err.message : 'IndexedDB write failed'
        );
        throw err;
      }
    }

    // Memory fallback
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    entry.memoryChunks.push(copy);
    entry.checkpoint.receivedBytes = pos + bytes.byteLength;
    entry.checkpoint.updatedAt = now;
    entry.checkpoint.expiresAt = now + this.ttlMs;
    return entry.checkpoint.receivedBytes;
  }

  async readBlob(key: string): Promise<Blob> {
    const entry = this.entries.get(key);
    if (!entry) {
      throw new Error(`No staging entry for key: ${key}`);
    }
    if (entry.checkpoint.backend === 'opfs' && entry.opfsHandle) {
      const fileBlob = await entry.opfsHandle.getFile();
      return fileBlob.type === entry.checkpoint.mime
        ? fileBlob
        : new Blob([fileBlob], { type: entry.checkpoint.mime });
    }
    if (entry.checkpoint.backend === 'indexeddb') {
      const db = await this.getIdb();
      if (!db) throw new Error('IndexedDB unavailable');
      const parts: BlobPart[] = [];
      const tx = db.transaction(DIRECT_STAGING_IDB_STORE, 'readonly');
      const store = tx.objectStore(DIRECT_STAGING_IDB_STORE);
      for (let i = 0; i < entry.idbChunkCount; i += 1) {
        const rec = (await idbTxPromise(store.get(`${key}:${i}`))) as
          | { data?: ArrayBuffer }
          | undefined;
        if (rec?.data) {
          parts.push(rec.data);
        }
      }
      return new Blob(parts, { type: entry.checkpoint.mime });
    }
    return new Blob(entry.memoryChunks, { type: entry.checkpoint.mime });
  }

  async verifyAndReadBlob(
    key: string,
    expectedSize: number,
    expectedSha256?: string
  ): Promise<{ blob: Blob; integrity: IntegrityCheckResult }> {
    const blob = await this.readBlob(key);
    const integrity = await verifyTransferIntegrity(blob, expectedSize, expectedSha256);
    if (!integrity.valid) {
      throw new Error(integrity.error || 'Transfer integrity verification failed');
    }
    return { blob, integrity };
  }

  async clear(key: string, options?: { deferFileRemovalMs?: number }): Promise<void> {
    const entry = this.entries.get(key);
    this.entries.delete(key);
    if (!entry) return;

    if (entry.checkpoint.backend === 'opfs' && entry.opfsFileName) {
      const fileName = entry.opfsFileName;
      const removeNow = async () => {
        try {
          const dir = await this.opfsDirPromise;
          if (dir) {
            await dir.removeEntry(fileName);
          }
        } catch {
          // ignore missing entry
        }
      };
      const deferMs = options?.deferFileRemovalMs ?? 0;
      if (deferMs > 0) {
        const existingTimer = this.pendingOpfsRemovals.get(fileName);
        if (existingTimer !== undefined) {
          clearTimeout(existingTimer);
        }
        const timer = setTimeout(() => {
          this.pendingOpfsRemovals.delete(fileName);
          void removeNow();
        }, deferMs);
        this.pendingOpfsRemovals.set(fileName, timer);
      } else {
        await removeNow();
      }
    } else if (entry.checkpoint.backend === 'indexeddb') {
      try {
        const db = await this.getIdb();
        if (db) {
          const tx = db.transaction([DIRECT_STAGING_IDB_STORE, DIRECT_STAGING_META_STORE], 'readwrite');
          const chunkStore = tx.objectStore(DIRECT_STAGING_IDB_STORE);
          for (let i = 0; i < entry.idbChunkCount; i += 1) {
            chunkStore.delete(`${key}:${i}`);
          }
          tx.objectStore(DIRECT_STAGING_META_STORE).delete(key);
        }
      } catch {
        // ignore cleanup error
      }
    }
    entry.memoryChunks = [];
  }

  async pruneExpired(): Promise<number> {
    const now = this.nowFn();
    let pruned = 0;
    for (const [key, entry] of [...this.entries.entries()]) {
      if (entry.checkpoint.expiresAt <= now) {
        await this.clear(key);
        pruned += 1;
      }
    }
    // Also clean any orphaned OPFS files from previous sessions when no active entries exist
    if (this.entries.size === 0 && this.storage?.getDirectory) {
      try {
        const root = await this.storage.getDirectory();
        const dir = await root.getDirectoryHandle(DIRECT_STAGING_OPFS_DIR, { create: false });
        if (dir && typeof dir.keys === 'function') {
          for await (const name of dir.keys()) {
            if (name.startsWith('dd_') && name.endsWith('.part')) {
              try {
                await dir.removeEntry(name);
                pruned += 1;
              } catch {
                // ignore
              }
            }
          }
        }
      } catch {
        // directory may not exist yet
      }
    }
    return pruned;
  }

  async clearAll(): Promise<void> {
    for (const key of [...this.entries.keys()]) {
      await this.clear(key);
    }
  }
}
