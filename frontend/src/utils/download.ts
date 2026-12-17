import { isLoopbackServer, serverUrl } from './serverUrl';
import { appendAuthQueryParams, getAuthHeaders, getDownloadToken, ensureDownloadToken } from './device';
import { withTransferGuard } from './transferGuard';

export interface DownloadProgressInfo {
  percent: number;
  speedMBs?: number;
  elapsedSecs?: number;
  etaSecs?: number;
}

export interface DownloadStats {
  durationMs: number;
  avgSpeedMBs?: number;
  mode: 'parallel' | 'disk' | 'native';
  blobUrl?: string;
  mimeType?: string;
  saveHint?: string;
}

export interface DownloadOptions {
  mobileTurboParallel?: boolean;
}

const isMobile =
  typeof navigator !== 'undefined' && /android|iphone|ipad|ipod|mobile/i.test(navigator.userAgent);
const isIos =
  typeof navigator !== 'undefined' &&
  (/iphone|ipad|ipod/i.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1));

export function isMobileDevice(): boolean {
  return isMobile;
}

export function isIosDevice(): boolean {
  return isIos;
}

export function getMobileSaveHint(): string {
  if (isIos) {
    return 'Safari Downloads (tap ↓ in address bar, or open Files app > Downloads)';
  }
  if (isMobile) {
    return 'Phone Downloads folder (notification bar or Files app > Downloads)';
  }
  return 'Browser Downloads folder';
}

const MIME_BY_EXT: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  heic: 'image/heic',
  svg: 'image/svg+xml',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  mkv: 'video/x-matroska',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  wav: 'audio/wav',
  pdf: 'application/pdf',
  zip: 'application/zip',
  apk: 'application/vnd.android.package-archive',
  txt: 'text/plain',
  json: 'application/json',
};

function getMimeTypeForFilename(filename: string): string {
  const ext = filename.split('.').pop()?.toLowerCase() || '';
  return MIME_BY_EXT[ext] || 'application/octet-stream';
}

function getOptimalDownloadChunkSize(fileSize: number, mobileMode = isMobile): number {
  if (mobileMode) {
    if (fileSize >= 32 * 1024 * 1024) return 4 * 1024 * 1024; // 4MB slices avoid mobile RAM/GC thrash
    return 2 * 1024 * 1024; // 2MB slices
  }
  if (fileSize >= 2 * 1024 * 1024 * 1024) return 64 * 1024 * 1024; // 64MB slices for multi-GB transfers
  if (fileSize >= 512 * 1024 * 1024) return 32 * 1024 * 1024;      // 32MB slices
  if (fileSize >= 128 * 1024 * 1024) return 16 * 1024 * 1024;      // 16MB slices
  if (fileSize >= 32 * 1024 * 1024) return 8 * 1024 * 1024;        // 8MB slices
  return 4 * 1024 * 1024; // 4MB slices
}

const MAX_PARALLEL_RANGES = 6; // Exact HTTP/1.1 per-origin socket cap for Desktop
const MAX_QUEUED_DISK_WRITES = 3; // Bound queued SSD write slices across a transfer
const MOBILE_PARALLEL_RANGES = 4; // Balanced parallelism for mobile Wi-Fi radios and RAM
const MOBILE_PARALLEL_MIN_SIZE = 2 * 1024 * 1024;   // 2MB threshold for mobile range fallback/turbo
const MOBILE_MAX_BLOB_SIZE = 128 * 1024 * 1024;     // 128MB cap prevents mobile WebKit/Chrome OOM
const DESKTOP_PARALLEL_MIN_SIZE = 4 * 1024 * 1024;  // 4MB threshold for desktop LAN acceleration
const DESKTOP_DISK_MIN_SIZE = 64 * 1024 * 1024;     // 64MB threshold for direct disk write when available
const DESKTOP_MAX_BLOB_SIZE = 768 * 1024 * 1024;    // 768MB incremental Blob cap when save picker unavailable

function toCompressedRangeUrl(url: string): string {
  const isArchive = url.includes('/api/download-folder/') || url.includes('/api/download-zip');
  if (isArchive) {
    return url.includes('compress=') ? url : `${url}${url.includes('?') ? '&' : '?'}compress=0`;
  }
  const ranged = url.replace('/api/files/', '/api/files-ranged/');
  return ranged.includes('compress=')
    ? ranged
    : `${ranged}${ranged.includes('?') ? '&' : '?'}compress=1`;
}

async function resolveRangedArchiveSize(url: string): Promise<{ size: number; acceptsRanges: boolean } | null> {
  try {
    const rangedUrl = toCompressedRangeUrl(url);
    const res = await fetch(rangedUrl, {
      method: 'HEAD',
      headers: getAuthHeaders({ Accept: '*/*' }),
    });
    if (!res.ok) return null;
    const len = Number(res.headers.get('content-length'));
    const acceptRanges = (res.headers.get('accept-ranges') || '').toLowerCase() === 'bytes';
    if (!Number.isFinite(len) || len <= 0 || !acceptRanges) return null;
    return { size: len, acceptsRanges: true };
  } catch {
    return null;
  }
}

function concatUint8Arrays(chunks: Uint8Array[], totalLength: number): ArrayBuffer {
  if (chunks.length === 1 && chunks[0].byteOffset === 0 && chunks[0].byteLength === chunks[0].buffer.byteLength) {
    return chunks[0].buffer as ArrayBuffer;
  }
  const merged = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged.buffer;
}

/**
 * Downloads a single byte-range as streamed Uint8Array chunks (using lossless HTTP compression when supported).
 */
async function fetchRangePartsStreamed(
  rangedUrl: string,
  start: number,
  end: number,
  authHeaders: Record<string, string>,
  onBytesLoaded?: (bytesInRange: number) => void
): Promise<{ parts: Uint8Array[]; totalLength: number }> {
  let attempts = 0;
  const maxAttempts = 3;

  while (true) {
    attempts++;
    try {
      const response = await fetch(rangedUrl, {
        headers: {
          ...authHeaders,
          Range: `bytes=${start}-${end}`,
        },
      });

      if (response.status !== 206) {
        throw new Error(`Range request failed with status ${response.status}`);
      }

      const contentRange = response.headers.get('Content-Range');
      const expectedRange = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(contentRange || '');
      if (!expectedRange || Number(expectedRange[1]) !== start || Number(expectedRange[2]) !== end) {
        throw new Error('Server returned an unexpected byte range');
      }

      // Use native C++ response.arrayBuffer() on mobile or <=32MB slices to avoid JS reader microtask overhead
      const expectedLen = end - start + 1;
      if (!isMobile && expectedLen > 32 * 1024 * 1024 && response.body && typeof response.body.getReader === 'function') {
        const reader = response.body.getReader();
        // Copy each received chunk directly into its destination, releasing
        // network buffers sooner and avoiding a later range-sized allocation.
        const buffer = new Uint8Array(expectedLen);
        let received = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            if (received + value.byteLength > expectedLen) throw new Error('Server returned too many bytes');
            buffer.set(value, received);
            received += value.byteLength;
            if (onBytesLoaded) onBytesLoaded(received);
          }
        }
        if (received !== expectedLen) throw new Error('Server returned an incomplete byte range');
        return { parts: [buffer], totalLength: received };
      }

      const buf = new Uint8Array(await response.arrayBuffer());
      if (buf.byteLength !== expectedLen) throw new Error('Server returned an incomplete byte range');
      if (onBytesLoaded) onBytesLoaded(buf.byteLength);
      return { parts: [buf], totalLength: buf.byteLength };
    } catch (err) {
      if (onBytesLoaded) onBytesLoaded(0);
      console.warn(`Range ${start}-${end} attempt ${attempts} failed:`, err);
      if (attempts >= maxAttempts) {
        throw new Error(`Failed to download range ${start}-${end} after ${maxAttempts} attempts`);
      }
      await new Promise((r) => setTimeout(r, 300));
    }
  }
}

function createProgressReporter(
  rangeLoaded: Float64Array,
  fileSize: number,
  onProgress?: (info: DownloadProgressInfo) => void
) {
  const startTime = performance.now();
  let lastEmitAt = 0;
  let totalLoaded = 0;

  return (index: number, loaded: number, force = false) => {
    totalLoaded += loaded - rangeLoaded[index];
    rangeLoaded[index] = loaded;
    if (!onProgress) return;
    const now = performance.now();
    if (!force && now - lastEmitAt < 100) return;
    lastEmitAt = now;

    const percent = Math.min(99, Math.round((totalLoaded / fileSize) * 100));
    const elapsedSecs = (now - startTime) / 1000;
    const bytesPerSec = elapsedSecs > 0.05 ? totalLoaded / elapsedSecs : 0;
    const speedMBs =
      bytesPerSec > 0
        ? parseFloat((bytesPerSec / (1024 * 1024)).toFixed(1))
        : undefined;
    const etaSecs =
      bytesPerSec > 0 && fileSize > totalLoaded
        ? (fileSize - totalLoaded) / bytesPerSec
        : undefined;
    onProgress({ percent, speedMBs, elapsedSecs, etaSecs });
  };
}

interface DownloadRange {
  index: number;
  start: number;
  end: number;
}

function buildRanges(fileSize: number): DownloadRange[] {
  const chunkSize = getOptimalDownloadChunkSize(fileSize);
  const totalRanges = Math.ceil(fileSize / chunkSize);
  const ranges: DownloadRange[] = [];
  for (let i = 0; i < totalRanges; i++) {
    const start = i * chunkSize;
    const end = Math.min(fileSize - 1, start + chunkSize - 1);
    ranges.push({ index: i, start, end });
  }
  return ranges;
}

export class AsyncSemaphore {
  private available: number;
  private readonly waiters: Array<() => void> = [];

  constructor(permits: number) {
    if (!Number.isInteger(permits) || permits < 1) {
      throw new RangeError('Semaphore permits must be a positive integer');
    }
    this.available = permits;
  }

  async acquire(): Promise<void> {
    if (this.available > 0) {
      this.available--;
      return;
    }
    await new Promise<void>((resolve) => {
      this.waiters.push(resolve);
    });
  }

  release(): void {
    const next = this.waiters.shift();
    if (next) {
      next();
    } else {
      this.available++;
    }
  }
}

async function runParallelRangeDownloads(
  url: string,
  fileSize: number,
  onRangeComplete: (
    range: DownloadRange,
    parts: Uint8Array[],
    totalLength: number
  ) => Promise<void> | void,
  onProgress?: (info: DownloadProgressInfo) => void,
  transferSemaphore?: AsyncSemaphore
): Promise<void> {
  const authHeaders: Record<string, string> = getAuthHeaders({ Accept: '*/*' });
  const rangedUrl = toCompressedRangeUrl(url);
  const ranges = buildRanges(fileSize);
  const rangeLoaded = new Float64Array(ranges.length);
  const emitProgress = createProgressReporter(rangeLoaded, fileSize, onProgress);

  let cursor = 0;
  let aborted = false;
  const worker = async (): Promise<void> => {
    while (!aborted) {
      const idx = cursor++;
      if (idx >= ranges.length) break;
      const range = ranges[idx];
      if (transferSemaphore) {
        await transferSemaphore.acquire();
      }
      try {
        if (aborted) break;
        const { parts, totalLength } = await fetchRangePartsStreamed(
          rangedUrl,
          range.start,
          range.end,
          authHeaders,
          (loaded) => {
            emitProgress(range.index, loaded);
          }
        );
        if (aborted) break;
        emitProgress(range.index, range.end - range.start + 1);
        await onRangeComplete(range, parts, totalLength);
      } catch (err) {
        aborted = true;
        throw err;
      } finally {
        transferSemaphore?.release();
      }
    }
  };

  const maxWorkers = isMobile ? MOBILE_PARALLEL_RANGES : MAX_PARALLEL_RANGES;
  const workerCount = Math.min(maxWorkers, ranges.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
}

/**
 * Parallel 6-channel downloader streaming directly into a FileSystemWritableFileStream on disk.
 * Keeps peak JS heap bounded to at most 6 active fetches + 3 queued writes across the transfer.
 */
export async function downloadParallelToDisk(
  url: string,
  handle: any,
  fileSize: number,
  onProgress?: (info: DownloadProgressInfo) => void,
  transferSemaphore?: AsyncSemaphore,
  writeSemaphore?: AsyncSemaphore
): Promise<boolean> {
  const writable = await handle.createWritable();
  const activeWriteSemaphore = writeSemaphore ?? new AsyncSemaphore(MAX_QUEUED_DISK_WRITES);
  let writeChain: Promise<void> = Promise.resolve();
  let writeError: unknown = null;
  const queueDiskWrite = async (position: number, data: ArrayBuffer) => {
    if (writeError) throw writeError;
    const view = new Uint8Array(data);
    await activeWriteSemaphore.acquire();
    if (writeError) {
      activeWriteSemaphore.release();
      throw writeError;
    }
    const p = (writeChain = writeChain.then(
      async () => {
        try {
          await writable.write({ type: 'write', position, data: view });
        } catch (err) {
          writeError = err;
          throw err;
        } finally {
          activeWriteSemaphore.release();
        }
      },
      (prevErr) => {
        activeWriteSemaphore.release();
        throw prevErr;
      }
    ));
    // Prevent unhandled rejection warnings while other workers are still settling;
    // the error is still observed by `await writeChain` and subsequent `queueDiskWrite` calls.
    p.catch(() => {});
  };

  try {
    await runParallelRangeDownloads(
      url,
      fileSize,
      (range, parts, totalLength) =>
        queueDiskWrite(range.start, concatUint8Arrays(parts, totalLength)),
      onProgress,
      transferSemaphore
    );
    await writeChain;
    await writable.close();
    if (onProgress) onProgress({ percent: 100 });
    return true;
  } catch (err) {
    try { await writable.abort?.(); } catch {}
    throw err;
  }
}

interface ManifestFile {
  relativePath: string;
  size: number;
  url: string;
}

export async function getOrCreateSubdir(
  rootDir: any,
  parts: string[],
  dirCache?: Map<string, Promise<any>>
): Promise<any> {
  let curr = rootDir;
  let prefix = '';
  for (const part of parts) {
    if (!part || part === '.' || part === '..') continue;
    prefix = prefix ? `${prefix}/${part}` : part;
    let nextPromise = dirCache?.get(prefix);
    if (!nextPromise) {
      const parent = curr;
      const cacheKey = prefix;
      const created = Promise.resolve()
        .then(() => parent.getDirectoryHandle(part, { create: true }))
        .catch((err) => {
          if (dirCache?.get(cacheKey) === created) {
            dirCache.delete(cacheKey);
          }
          throw err;
        });
      dirCache?.set(cacheKey, created);
      nextPromise = created;
    }
    curr = await nextPromise;
  }
  return curr;
}

/**
 * LocalSend-style direct folder download via File System Access showDirectoryPicker:
 * streams individual files straight into their local folder hierarchy with zero ZIP/unzip overhead.
 */
async function downloadFolderDirect(
  archiveUrl: string,
  onProgress?: (info: DownloadProgressInfo) => void
): Promise<{ status: 'done' | 'cancelled' | 'unsupported'; totalBytes: number }> {
  if (typeof window === 'undefined' || !('showDirectoryPicker' in window)) {
    return { status: 'unsupported', totalBytes: 0 };
  }

  const manifestPath = archiveUrl.includes('/api/download-folder/')
    ? archiveUrl.replace('/api/download-folder/', '/api/folder-manifest/')
    : archiveUrl.replace('/api/download-zip', '/api/folder-manifest');

  const manifestRes = await fetch(manifestPath, { headers: getAuthHeaders({ Accept: 'application/json' }) });
  if (!manifestRes.ok) {
    return { status: 'unsupported', totalBytes: 0 };
  }
  const manifest = await manifestRes.json() as { folderName: string; totalBytes: number; files: ManifestFile[] };
  if (!manifest || !Array.isArray(manifest.files) || manifest.files.length === 0) {
    return { status: 'unsupported', totalBytes: 0 };
  }

  let pickedDir: any;
  try {
    pickedDir = await (window as any).showDirectoryPicker({ mode: 'readwrite' });
  } catch (err: any) {
    if (err?.name === 'AbortError') return { status: 'cancelled', totalBytes: 0 };
    return { status: 'unsupported', totalBytes: 0 };
  }

  const targetRoot = await pickedDir.getDirectoryHandle(manifest.folderName || 'AirBridge_Files', { create: true });
  const totalBytes = Math.max(1, Number(manifest.totalBytes) || 0);
  const loadedPerFile = new Float64Array(manifest.files.length);
  const emitProgress = createProgressReporter(loadedPerFile, totalBytes, onProgress);

  const authHeaders = getAuthHeaders({ Accept: '*/*' });
  const transferSemaphore = new AsyncSemaphore(MAX_PARALLEL_RANGES);
  const writeSemaphore = new AsyncSemaphore(MAX_QUEUED_DISK_WRITES);
  const dirCache = new Map<string, Promise<any>>();
  let cursor = 0;
  let aborted = false;
  const worker = async () => {
    while (!aborted) {
      const idx = cursor++;
      if (idx >= manifest.files.length) break;
      const entry = manifest.files[idx];
      const segments = entry.relativePath.split('/').filter(Boolean);
      const fileName = segments.pop() || `file_${idx}`;
      try {
        const parentDir =
          segments.length > 0 ? await getOrCreateSubdir(targetRoot, segments, dirCache) : targetRoot;
        const fileHandle = await parentDir.getFileHandle(fileName, { create: true });

        if (entry.size >= 16 * 1024 * 1024) {
          await downloadParallelToDisk(
            serverUrl(entry.url),
            fileHandle,
            entry.size,
            (p) => {
              emitProgress(idx, Math.round((p.percent / 100) * entry.size));
            },
            transferSemaphore,
            writeSemaphore
          );
          emitProgress(idx, entry.size, true);
        } else {
          const writable = await fileHandle.createWritable();
          try {
            if (entry.size > 0) {
              await transferSemaphore.acquire();
              try {
                const resp = await fetch(serverUrl(entry.url), { headers: authHeaders });
                if (!resp.ok) throw new Error(`Failed to fetch ${entry.relativePath}`);
                if (resp.body && typeof resp.body.pipeTo === 'function') {
                  await resp.body.pipeTo(writable);
                } else {
                  const buf = await resp.arrayBuffer();
                  await writable.write(buf);
                  await writable.close();
                }
              } finally {
                transferSemaphore.release();
              }
            } else {
              await writable.close();
            }
          } catch (err) {
            try { await writable.abort?.(); } catch {}
            throw err;
          }
          emitProgress(idx, entry.size, true);
        }
      } catch (err) {
        aborted = true;
        throw err;
      }
    }
  };

  const workers = Math.min(MAX_PARALLEL_RANGES, manifest.files.length);
  await Promise.all(Array.from({ length: workers }, () => worker()));
  if (onProgress) onProgress({ percent: 100 });
  return { status: 'done', totalBytes: manifest.totalBytes };
}

/**
 * Downloads a file using 6 parallel HTTP Range sockets with lossless range compression
 * and incremental per-range Blob slicing (freeing raw Uint8Arrays immediately).
 */
async function downloadFileParallel(
  url: string,
  filename: string,
  fileSize: number,
  onProgress?: (info: DownloadProgressInfo) => void
): Promise<{ blobUrl: string; mimeType: string } | null> {
  const rangeBlobs: Blob[] = [];

  await runParallelRangeDownloads(
    url,
    fileSize,
    (range, parts) => {
      rangeBlobs[range.index] = new Blob(parts as unknown as BlobPart[]);
    },
    onProgress
  );

  const mimeType = getMimeTypeForFilename(filename);
  const blob = new Blob(rangeBlobs, { type: mimeType });
  const blobUrl = window.URL.createObjectURL(blob);

  // Allow 120s before revocation so mobile flash storage finishes flushing and manual Save/Share works
  triggerNativeDownload(blobUrl, filename, 120000, () => {
    try { window.URL.revokeObjectURL(blobUrl); } catch {}
  });

  if (onProgress) onProgress({ percent: 100 });
  return { blobUrl, mimeType };
}

function triggerNativeDownload(
  fullOrRelUrl: string,
  filename: string,
  cleanupDelayMs = 5000,
  onCleanup?: () => void
): boolean {
  const link = document.createElement('a');
  link.href = fullOrRelUrl;
  link.download = filename;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  setTimeout(() => {
    try { document.body.removeChild(link); } catch {}
    onCleanup?.();
  }, cleanupDelayMs);
  return true;
}

/**
 * Resilient high-throughput multi-tier file downloader:
 * - Same-host loopback: native browser C++ streaming directly to OS storage (zero JS heap).
 * - Mobile (2MB-256MB): 6-channel parallel compressed range acceleration + incremental Blobs.
 * - Desktop LAN >= 256MB (with File System Access API): 6-channel parallel compressed range writes to disk.
 * - Desktop LAN (4MB-768MB): 6-channel parallel compressed range acceleration with live MB/s progress.
 * - Folders, ZIP archives & massive HTTP fallbacks: selective lossless DEFLATE ZIP / native stream.
 */
export async function downloadFileSafely(
  path: string,
  filename: string,
  fileSize?: number,
  onProgress?: (info: DownloadProgressInfo) => void,
  onComplete?: (stats: DownloadStats) => void,
  options?: DownloadOptions
): Promise<boolean> {
  const startedAt = performance.now();
  const reportDone = (
    mode: DownloadStats['mode'],
    extra?: { blobUrl?: string; mimeType?: string; saveHint?: string }
  ) => {
    if (!onComplete) return;
    const durationMs = Math.max(1, performance.now() - startedAt);
    const secs = durationMs / 1000;
    const avgSpeedMBs =
      mode !== 'native' && fileSize && fileSize > 0
        ? parseFloat((fileSize / (1024 * 1024 * secs)).toFixed(1))
        : undefined;
    onComplete({
      durationMs,
      avgSpeedMBs,
      mode,
      blobUrl: extra?.blobUrl,
      mimeType: extra?.mimeType,
      saveHint: extra?.saveHint,
    });
  };

  const url = serverUrl(path);
  const dlToken = getDownloadToken();
  let authedUrl = appendAuthQueryParams(url);

  // On Same-Host Loopback: native browser C++ streaming runs directly at >1.3 GB/s without JS copies.
  if (isLoopbackServer()) {
    const ok = triggerNativeDownload(authedUrl, filename);
    if (ok) reportDone('native');
    return ok;
  }

  const isSingleFileUrl = url.includes('/api/files/');
  const isArchiveUrl = url.includes('/api/download-folder/') || url.includes('/api/download-zip');
  let rangedTargetSize = fileSize;
  let archiveRangeReady = false;

  // Fast synchronous mobile path: over HTTP (and always on iOS), invoke OS download manager immediately
  // inside the user tap gesture so downloads show native progress notifications and save straight to Downloads.
  const isHttpsPage = typeof window !== 'undefined' && window.location.protocol === 'https:';
  const wantsMobileParallel =
    isMobile &&
    !isIos &&
    (Boolean(options?.mobileTurboParallel) || isHttpsPage) &&
    (!fileSize || (fileSize >= MOBILE_PARALLEL_MIN_SIZE && fileSize <= MOBILE_MAX_BLOB_SIZE));

  if (isMobile && !wantsMobileParallel) {
    const ok = triggerNativeDownload(authedUrl, filename);
    if (ok) reportDone('native', { saveHint: getMobileSaveHint() });
    return ok;
  }

  // Refresh short-lived scoped dlToken for non-synchronous fallback paths if needed
  if (!dlToken) {
    const freshDlToken = await ensureDownloadToken();
    if (freshDlToken) {
      authedUrl = appendAuthQueryParams(authedUrl);
    }
  }

  // Desktop LocalSend-style fast path for folders: write files directly to a chosen directory with zero ZIP overhead
  if (isArchiveUrl && !isMobile && typeof window !== 'undefined' && 'showDirectoryPicker' in window) {
    try {
      const directRes = await withTransferGuard(() => downloadFolderDirect(url, onProgress));
      if (directRes.status === 'done') {
        if (onComplete) {
          const durationMs = Math.max(1, performance.now() - startedAt);
          const avgSpeedMBs = directRes.totalBytes > 0
            ? parseFloat((directRes.totalBytes / (1024 * 1024 * (durationMs / 1000))).toFixed(1))
            : undefined;
          onComplete({ durationMs, avgSpeedMBs, mode: 'disk', saveHint: 'Selected folder on your computer' });
        }
        return true;
      }
      if (directRes.status === 'cancelled') return true;
    } catch (directErr) {
      console.warn('Direct folder download failed, falling back to ZIP:', directErr);
    }
  }

  if (isArchiveUrl && (!fileSize || fileSize >= MOBILE_PARALLEL_MIN_SIZE)) {
    const probed = await resolveRangedArchiveSize(url);
    if (probed) {
      rangedTargetSize = probed.size;
      archiveRangeReady = true;
    }
  }
  const supportsParallel = isSingleFileUrl || (isArchiveUrl && archiveRangeReady);

  if (isMobile) {
    if (
      rangedTargetSize &&
      rangedTargetSize >= MOBILE_PARALLEL_MIN_SIZE &&
      rangedTargetSize <= MOBILE_MAX_BLOB_SIZE &&
      supportsParallel
    ) {
      try {
        const result = await withTransferGuard(() =>
          downloadFileParallel(url, filename, rangedTargetSize!, onProgress)
        );
        if (result) {
          reportDone('parallel', {
            blobUrl: result.blobUrl,
            mimeType: result.mimeType,
            saveHint: getMobileSaveHint(),
          });
          return true;
        }
      } catch (mobileParallelErr) {
        console.warn('Mobile parallel download failed, falling back to OS download manager:', mobileParallelErr);
      }
    }
    const ok = triggerNativeDownload(authedUrl, filename);
    if (ok) reportDone('native', { saveHint: getMobileSaveHint() });
    return ok;
  }

  // Tier 1 (Desktop LAN >= 64MB): 6-channel parallel writes directly to disk via File System Access API
  if (
    typeof window !== 'undefined' &&
    'showSaveFilePicker' in window &&
    rangedTargetSize &&
    rangedTargetSize >= DESKTOP_DISK_MIN_SIZE &&
    supportsParallel
  ) {
    try {
      const handle = await (window as any).showSaveFilePicker({
        suggestedName: filename,
      });
      const ok = await withTransferGuard(() =>
        downloadParallelToDisk(url, handle, rangedTargetSize!, onProgress)
      );
      if (ok) {
        reportDone('disk', { saveHint: 'Selected file location on disk' });
        return true;
      }
    } catch (pickerErr: any) {
      if (pickerErr?.name === 'AbortError') return true;
      console.warn('Parallel disk write failed, falling back:', pickerErr);
    }
  }

  // Tier 2 (Desktop LAN 4MB - 768MB): 6-channel parallel range acceleration with incremental Blobs
  if (
    rangedTargetSize &&
    rangedTargetSize >= DESKTOP_PARALLEL_MIN_SIZE &&
    rangedTargetSize <= DESKTOP_MAX_BLOB_SIZE &&
    supportsParallel
  ) {
    try {
      const result = await withTransferGuard(() =>
        downloadFileParallel(url, filename, rangedTargetSize!, onProgress)
      );
      if (result) {
        reportDone('parallel', {
          blobUrl: result.blobUrl,
          mimeType: result.mimeType,
          saveHint: 'Downloads folder',
        });
        return true;
      }
    } catch (parallelErr) {
      console.warn('Parallel range download failed, falling back:', parallelErr);
    }
  }

  // Tier 3: Direct Native Browser Stream
  try {
    const ok = triggerNativeDownload(authedUrl, filename);
    if (ok) reportDone('native', { saveHint: 'Downloads folder' });
    return ok;
  } catch (linkErr) {
    console.error('All download mechanisms failed:', linkErr);
    return false;
  }
}

/**
 * Downloads a specific batch of vault-relative paths as a single store-only ZIP archive
 * via POST /api/download-batch-zip, avoiding browser multi-download blocks.
 */
export async function downloadBatchZipSafely(
  relativePaths: string[],
  filename: string,
  estimatedBytes?: number,
  onComplete?: (stats: DownloadStats) => void
): Promise<boolean> {
  const cleanPaths = relativePaths.filter((p) => typeof p === 'string' && p.trim().length > 0);
  if (cleanPaths.length === 0) return false;

  const startedAt = performance.now();
  const res = await fetch(serverUrl('/api/download-batch-zip'), {
    method: 'POST',
    headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      paths: cleanPaths,
      filename,
    }),
  });

  if (!res.ok) {
    throw new Error(`Batch archive download failed (${res.status})`);
  }

  const blob = await res.blob();
  const blobUrl = window.URL.createObjectURL(blob);
  const ok = triggerNativeDownload(blobUrl, filename, 120000, () => {
    try { window.URL.revokeObjectURL(blobUrl); } catch {}
  });

  if (ok && onComplete) {
    const durationMs = Math.max(1, performance.now() - startedAt);
    const bytes = blob.size || estimatedBytes || 0;
    const avgSpeedMBs = bytes > 0
      ? parseFloat((bytes / (1024 * 1024 * (durationMs / 1000))).toFixed(1))
      : undefined;
    onComplete({
      durationMs,
      avgSpeedMBs,
      mode: 'native',
      blobUrl,
      mimeType: 'application/zip',
      saveHint: getMobileSaveHint(),
    });
  }

  return ok;
}
