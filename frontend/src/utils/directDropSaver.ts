import { createAbortError } from './abortError.ts';
import { sanitizeRelativeDisplayPath } from './directBatch.ts';
import { isMobileDevice } from './downloadCapabilities.ts';
import { getOrCreateSubdir } from './directoryHandle.ts';
import { splitFileNameForCollision, StoreZipBuilder } from './storeZip.ts';

export const ZIP_MEMORY_LIMIT_DESKTOP_BYTES = 512 * 1024 * 1024; // 512 MiB
export const ZIP_MEMORY_LIMIT_MOBILE_BYTES = 128 * 1024 * 1024; // 128 MiB

export type BatchSaveMode = 'directory' | 'zip' | 'direct';

export interface WritableFileStreamLike {
  write: (
    data:
      | BufferSource
      | Blob
      | string
      | { type: 'write'; position: number; data: BufferSource | Blob | string }
  ) => Promise<void>;
  close: () => Promise<void>;
  abort?: () => Promise<void>;
}

export interface FileHandleLike {
  name?: string;
  createWritable: (options?: { keepExistingData?: boolean }) => Promise<WritableFileStreamLike>;
}

export interface DirectoryHandleLike {
  name?: string;
  getDirectoryHandle: (name: string, options?: { create?: boolean }) => Promise<DirectoryHandleLike>;
  getFileHandle: (name: string, options?: { create?: boolean }) => Promise<FileHandleLike>;
}

export function supportsDirectoryPicker(): boolean {
  if (typeof window === 'undefined') return false;
  if (isMobileDevice()) return false;
  return typeof (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker === 'function';
}

export function getZipMemoryLimitBytes(mobile: boolean = isMobileDevice()): number {
  return mobile ? ZIP_MEMORY_LIMIT_MOBILE_BYTES : ZIP_MEMORY_LIMIT_DESKTOP_BYTES;
}

export function decodeRelativePathHeader(raw: string | null | undefined): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.includes('%')) {
    try {
      return decodeURIComponent(trimmed);
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

export function formatArchiveFilename(folderName: string | null | undefined, fileCount: number): string {
  const cleanFolder = sanitizeRelativeDisplayPath(folderName || '', '')
    .split('/')
    .filter(Boolean)
    .pop();
  if (cleanFolder) {
    return cleanFolder.toLowerCase().endsWith('.zip') ? cleanFolder : `${cleanFolder}.zip`;
  }
  return fileCount > 1 ? `AirBridge-${fileCount}-files.zip` : 'AirBridge-Transfer.zip';
}

async function fileExistsInDirectory(dir: DirectoryHandleLike, name: string): Promise<boolean> {
  try {
    await dir.getFileHandle(name, { create: false });
    return true;
  } catch (err: unknown) {
    const errName =
      err && typeof err === 'object' && 'name' in err ? String((err as { name?: unknown }).name) : '';
    if (errName === 'NotFoundError') {
      return false;
    }
    return false;
  }
}

/**
 * Resolves a non-colliding file handle inside `parentDir`, auto-numbering duplicates
 * (e.g., `photo.jpg` -> `photo (1).jpg`) instead of overwriting existing files.
 */
export async function resolveUniqueFileHandle(
  parentDir: DirectoryHandleLike,
  dirKey: string,
  fileName: string,
  claimedLowerPaths: Set<string>
): Promise<{ handle: FileHandleLike; finalName: string }> {
  const safeName = sanitizeRelativeDisplayPath(fileName, 'file').split('/').pop() || 'file';
  const { stem, ext } = splitFileNameForCollision(safeName);

  for (let counter = 0; counter < 10000; counter += 1) {
    const candidate = counter === 0 ? safeName : `${stem} (${counter})${ext}`;
    const claimKey = (dirKey ? `${dirKey}/${candidate}` : candidate).toLowerCase();
    if (claimedLowerPaths.has(claimKey)) {
      continue;
    }
    const exists = await fileExistsInDirectory(parentDir, candidate);
    if (exists) {
      claimedLowerPaths.add(claimKey);
      continue;
    }
    claimedLowerPaths.add(claimKey);
    const handle = await parentDir.getFileHandle(candidate, { create: true });
    return { handle, finalName: candidate };
  }

  const fallback = `${stem} (${Date.now()})${ext}`;
  const fallbackKey = (dirKey ? `${dirKey}/${fallback}` : fallback).toLowerCase();
  claimedLowerPaths.add(fallbackKey);
  const handle = await parentDir.getFileHandle(fallback, { create: true });
  return { handle, finalName: fallback };
}

export interface DirectDropBatchSaverOptions {
  mode: BatchSaveMode;
  rootDir?: DirectoryHandleLike | null;
  folderName?: string | null;
  expectedFileCount?: number;
  zipMemoryLimitBytes?: number;
  triggerDownload: (blob: Blob, filename: string) => void;
  onZipMemoryFallback?: () => void;
}

export interface SaveStreamOptions {
  mime?: string;
  signal?: AbortSignal;
  startOffset?: number;
  expectedSize?: number;
  onProgress?: (transferred: number) => void;
}

interface PartialDirectoryFile {
  savedPath: string;
  writable: WritableFileStreamLike;
  writtenBytes: number;
  mime: string;
}

interface PartialMemoryFile {
  savedPath: string;
  chunks: Uint8Array<ArrayBuffer>[];
  writtenBytes: number;
  mime: string;
}

function toArrayBufferBytes(chunk: ArrayBuffer | Uint8Array): Uint8Array<ArrayBuffer> {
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

export class DirectDropBatchSaver {
  private mode: BatchSaveMode;
  private readonly rootDir: DirectoryHandleLike | null;
  private readonly folderName: string | null;
  private readonly expectedFileCount: number;
  private readonly zipMemoryLimitBytes: number;
  private readonly triggerDownload: (blob: Blob, filename: string) => void;
  private readonly onZipMemoryFallback?: () => void;
  private readonly dirCache = new Map<string, Promise<DirectoryHandleLike>>();
  private readonly claimedLowerPaths = new Set<string>();
  private readonly zipBuilder = new StoreZipBuilder();
  private readonly partialDirFiles = new Map<string, PartialDirectoryFile>();
  private readonly partialMemFiles = new Map<string, PartialMemoryFile>();
  private memoryFallbackNotified = false;
  private savedCount = 0;
  private finalized = false;

  constructor(options: DirectDropBatchSaverOptions) {
    this.mode = options.mode;
    this.rootDir = options.rootDir ?? null;
    this.folderName = options.folderName ?? null;
    this.expectedFileCount = options.expectedFileCount ?? 0;
    this.zipMemoryLimitBytes = options.zipMemoryLimitBytes ?? getZipMemoryLimitBytes();
    this.triggerDownload = options.triggerDownload;
    this.onZipMemoryFallback = options.onZipMemoryFallback;
  }

  get currentMode(): BatchSaveMode {
    return this.mode;
  }

  get savedFileCount(): number {
    return this.savedCount;
  }

  hasPendingZipEntries(): boolean {
    return !this.finalized && this.zipBuilder.entryCount > 0;
  }

  private switchFromZipToDirect(): void {
    if (this.zipBuilder.entryCount > 0 && !this.finalized) {
      const archiveName = formatArchiveFilename(this.folderName, this.zipBuilder.entryCount);
      const blob = this.zipBuilder.buildBlob();
      this.zipBuilder.clear();
      this.triggerDownload(blob, archiveName);
    }
    this.mode = 'direct';
    if (!this.memoryFallbackNotified) {
      this.memoryFallbackNotified = true;
      this.onZipMemoryFallback?.();
    }
  }

  private async writeToDirectory(
    cleanPath: string,
    writeSource: (writeChunk: (chunk: ArrayBuffer | Uint8Array) => Promise<void>) => Promise<number>
  ): Promise<{ savedPath: string; bytes: number }> {
    const rootDir = this.rootDir;
    if (!rootDir) {
      throw new Error('Directory root handle is not configured');
    }
    const segments = cleanPath.split('/').filter(Boolean);
    const fileName = segments.pop() || 'download.bin';
    const parentDir =
      segments.length > 0
        ? ((await getOrCreateSubdir(rootDir, segments, this.dirCache)) as DirectoryHandleLike)
        : rootDir;
    const dirKey = segments.join('/');
    const { handle, finalName } = await resolveUniqueFileHandle(
      parentDir,
      dirKey,
      fileName,
      this.claimedLowerPaths
    );
    const writable = await handle.createWritable();
    let writtenBytes = 0;
    try {
      writtenBytes = await writeSource(async (chunk) => {
        if (chunk.byteLength > 0) {
          await writable.write(toArrayBufferBytes(chunk));
        }
      });
      await writable.close();
    } catch (err) {
      try {
        await writable.abort?.();
      } catch {
        // ignore abort cleanup errors
      }
      throw err;
    }
    this.savedCount += 1;
    return {
      savedPath: dirKey ? `${dirKey}/${finalName}` : finalName,
      bytes: writtenBytes,
    };
  }

  async saveChunks(
    relativePath: string,
    chunks: readonly (ArrayBuffer | Uint8Array)[],
    mime = 'application/octet-stream'
  ): Promise<{ savedPath: string; bytes: number }> {
    const cleanPath = sanitizeRelativeDisplayPath(relativePath, 'download.bin');
    let totalBytes = 0;
    for (const chunk of chunks) {
      totalBytes += chunk.byteLength;
    }

    if (this.mode === 'directory' && this.rootDir) {
      return this.writeToDirectory(cleanPath, async (writeChunk) => {
        for (const chunk of chunks) {
          await writeChunk(chunk);
        }
        return totalBytes;
      });
    }

    if (this.mode === 'zip') {
      if (this.zipBuilder.totalBytes + totalBytes > this.zipMemoryLimitBytes) {
        this.switchFromZipToDirect();
      } else {
        const { entryPath, size } = this.zipBuilder.addChunks(cleanPath, chunks);
        this.savedCount += 1;
        return { savedPath: entryPath, bytes: size };
      }
    }

    // Direct single-file download fallback
    const baseName = cleanPath.split('/').pop() || 'download.bin';
    const parts: BlobPart[] = chunks.map((c) => {
      if (c instanceof Uint8Array) {
        if (c.buffer instanceof ArrayBuffer) {
          return new Uint8Array(c.buffer, c.byteOffset, c.byteLength);
        }
        const copy = new Uint8Array(c.byteLength);
        copy.set(c);
        return copy;
      }
      return c;
    });
    this.triggerDownload(new Blob(parts, { type: mime }), baseName);
    this.savedCount += 1;
    return { savedPath: baseName, bytes: totalBytes };
  }

  getPartialOffset(relativePath: string): number {
    const cleanPath = sanitizeRelativeDisplayPath(relativePath, 'download.bin');
    const dirPartial = this.partialDirFiles.get(cleanPath);
    if (dirPartial) return dirPartial.writtenBytes;
    const memPartial = this.partialMemFiles.get(cleanPath);
    if (memPartial) return memPartial.writtenBytes;
    return 0;
  }

  private async getOrCreatePartialDirectoryFile(
    cleanPath: string,
    mime: string
  ): Promise<PartialDirectoryFile> {
    const existing = this.partialDirFiles.get(cleanPath);
    if (existing) return existing;
    const rootDir = this.rootDir;
    if (!rootDir) {
      throw new Error('Directory root handle is not configured');
    }
    const segments = cleanPath.split('/').filter(Boolean);
    const fileName = segments.pop() || 'download.bin';
    const parentDir =
      segments.length > 0
        ? ((await getOrCreateSubdir(rootDir, segments, this.dirCache)) as DirectoryHandleLike)
        : rootDir;
    const dirKey = segments.join('/');
    const { handle, finalName } = await resolveUniqueFileHandle(
      parentDir,
      dirKey,
      fileName,
      this.claimedLowerPaths
    );
    const writable = await handle.createWritable({ keepExistingData: true });
    const entry: PartialDirectoryFile = {
      savedPath: dirKey ? `${dirKey}/${finalName}` : finalName,
      writable,
      writtenBytes: 0,
      mime,
    };
    this.partialDirFiles.set(cleanPath, entry);
    return entry;
  }

  async appendPartialChunk(
    relativePath: string,
    chunk: ArrayBuffer | Uint8Array,
    mime = 'application/octet-stream'
  ): Promise<number> {
    const cleanPath = sanitizeRelativeDisplayPath(relativePath, 'download.bin');
    const bytes = toArrayBufferBytes(chunk);
    if (this.mode === 'directory' && this.rootDir) {
      const entry = await this.getOrCreatePartialDirectoryFile(cleanPath, mime);
      if (bytes.byteLength > 0) {
        await entry.writable.write(bytes);
        entry.writtenBytes += bytes.byteLength;
      }
      return entry.writtenBytes;
    }
    let mem = this.partialMemFiles.get(cleanPath);
    if (!mem) {
      mem = { savedPath: cleanPath, chunks: [], writtenBytes: 0, mime };
      this.partialMemFiles.set(cleanPath, mem);
    }
    if (bytes.byteLength > 0) {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      mem.chunks.push(copy);
      mem.writtenBytes += bytes.byteLength;
    }
    return mem.writtenBytes;
  }

  async appendPartialStream(
    relativePath: string,
    stream: ReadableStream<Uint8Array>,
    options: SaveStreamOptions = {}
  ): Promise<{ savedPath: string; bytes: number }> {
    const cleanPath = sanitizeRelativeDisplayPath(relativePath, 'download.bin');
    const { mime = 'application/octet-stream', signal, onProgress } = options;
    const reader = stream.getReader();
    try {
      while (true) {
        if (signal?.aborted) {
          throw createAbortError('Direct transfer aborted');
        }
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          const total = await this.appendPartialChunk(cleanPath, value, mime);
          onProgress?.(total);
        }
      }
    } catch (err) {
      try {
        await reader.cancel();
      } catch {
        // ignore reader cancel error
      }
      throw err;
    } finally {
      reader.releaseLock();
    }
    return this.commitPartialFile(cleanPath, options.expectedSize);
  }

  async commitPartialFile(
    relativePath: string,
    expectedSize?: number
  ): Promise<{ savedPath: string; bytes: number }> {
    const cleanPath = sanitizeRelativeDisplayPath(relativePath, 'download.bin');
    const dirPartial = this.partialDirFiles.get(cleanPath);
    if (dirPartial) {
      if (expectedSize && expectedSize > 0 && dirPartial.writtenBytes !== expectedSize) {
        throw new Error(
          `Integrity check failed: expected ${expectedSize} bytes, got ${dirPartial.writtenBytes} bytes`
        );
      }
      this.partialDirFiles.delete(cleanPath);
      await dirPartial.writable.close();
      this.savedCount += 1;
      return { savedPath: dirPartial.savedPath, bytes: dirPartial.writtenBytes };
    }
    const memPartial = this.partialMemFiles.get(cleanPath);
    if (memPartial) {
      if (expectedSize && expectedSize > 0 && memPartial.writtenBytes !== expectedSize) {
        throw new Error(
          `Integrity check failed: expected ${expectedSize} bytes, got ${memPartial.writtenBytes} bytes`
        );
      }
      this.partialMemFiles.delete(cleanPath);
      return this.saveChunks(cleanPath, memPartial.chunks, memPartial.mime);
    }
    throw new Error(`No staged partial file for ${cleanPath}`);
  }

  async abortPartialFile(relativePath: string): Promise<void> {
    const cleanPath = sanitizeRelativeDisplayPath(relativePath, 'download.bin');
    const dirPartial = this.partialDirFiles.get(cleanPath);
    if (dirPartial) {
      this.partialDirFiles.delete(cleanPath);
      try {
        await dirPartial.writable.abort?.();
      } catch {
        // ignore abort error
      }
    }
    this.partialMemFiles.delete(cleanPath);
  }

  async saveStream(
    relativePath: string,
    stream: ReadableStream<Uint8Array>,
    options: SaveStreamOptions = {}
  ): Promise<{ savedPath: string; bytes: number }> {
    if ((options.startOffset ?? 0) > 0 || this.getPartialOffset(relativePath) > 0) {
      return this.appendPartialStream(relativePath, stream, options);
    }
    const cleanPath = sanitizeRelativeDisplayPath(relativePath, 'download.bin');
    const { mime = 'application/octet-stream', signal, onProgress } = options;

    if (this.mode === 'directory' && this.rootDir) {
      return this.writeToDirectory(cleanPath, async (writeChunk) => {
        const reader = stream.getReader();
        let transferred = 0;
        try {
          while (true) {
            if (signal?.aborted) {
              throw createAbortError('Direct transfer aborted');
            }
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
              await writeChunk(value);
              transferred += value.byteLength;
              onProgress?.(transferred);
            }
          }
          return transferred;
        } catch (err) {
          try {
            await reader.cancel();
          } catch {
            // ignore reader cancel error
          }
          throw err;
        } finally {
          reader.releaseLock();
        }
      });
    }

    // Collect stream chunks for ZIP or direct fallback
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let transferred = 0;
    try {
      while (true) {
        if (signal?.aborted) {
          throw createAbortError('Direct transfer aborted');
        }
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          chunks.push(value);
          transferred += value.byteLength;
          onProgress?.(transferred);
        }
      }
    } catch (err) {
      try {
        await reader.cancel();
      } catch {
        // ignore reader cancel error
      }
      throw err;
    } finally {
      reader.releaseLock();
    }

    return this.saveChunks(cleanPath, chunks, mime);
  }

  finalize(): { downloadedZip: boolean; archiveName?: string; entryCount: number } {
    if (this.finalized) {
      return { downloadedZip: false, entryCount: 0 };
    }
    this.finalized = true;
    if (this.mode === 'zip' && this.zipBuilder.entryCount > 0) {
      const entryCount = this.zipBuilder.entryCount;
      const archiveName = formatArchiveFilename(
        this.folderName,
        this.expectedFileCount > 0 ? this.expectedFileCount : entryCount
      );
      const blob = this.zipBuilder.buildBlob();
      this.zipBuilder.clear();
      this.triggerDownload(blob, archiveName);
      return { downloadedZip: true, archiveName, entryCount };
    }
    this.zipBuilder.clear();
    return { downloadedZip: false, entryCount: 0 };
  }

  clear(): void {
    this.finalized = true;
    for (const partial of this.partialDirFiles.values()) {
      void partial.writable.abort?.().catch(() => {});
    }
    this.partialDirFiles.clear();
    this.partialMemFiles.clear();
    this.zipBuilder.clear();
    this.dirCache.clear();
    this.claimedLowerPaths.clear();
  }
}
