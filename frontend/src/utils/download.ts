import { isLoopbackServer, serverUrl } from './serverUrl';
import { appendAuthQueryParams, getAuthHeaders, getDownloadToken, ensureDownloadToken } from './device';
import { withTransferGuard } from './transferGuard';
import {
  computeBufferSha256,
  computeFileSha256,
  createStreamingSha256Session,
  type StreamingSha256Session,
} from './sha256';
import type { OpfsStagingWriter } from './opfsStaging';

function loadOpfsStaging() {
  return import('./opfsStaging');
}

export function supportsOpfsStaging(): boolean {
  if (typeof navigator === 'undefined') return false;
  const storage = (navigator as Navigator & { storage?: { getDirectory?: unknown; estimate?: unknown } }).storage;
  return Boolean(
    storage &&
      typeof storage.getDirectory === 'function' &&
      typeof storage.estimate === 'function'
  );
}

export async function canStageDownloadInOpfs(fileSize: number): Promise<boolean> {
  if (!supportsOpfsStaging()) return false;
  const mod = await loadOpfsStaging();
  return mod.canStageDownloadInOpfs(fileSize);
}

export async function deleteOpfsStagingFile(fileName?: string | null): Promise<boolean> {
  if (!fileName || !supportsOpfsStaging()) return false;
  const mod = await loadOpfsStaging();
  return mod.deleteOpfsStagingFile(fileName);
}

export async function cleanupOrphanedOpfsStagingFiles(): Promise<number> {
  if (!supportsOpfsStaging()) return 0;
  const mod = await loadOpfsStaging();
  return mod.cleanupOrphanedOpfsStagingFiles();
}

export interface DownloadProgressInfo {
  percent: number;
  loadedBytes?: number;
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

export type DownloadOutcomeStatus = 'saved' | 'started_native' | 'cancelled' | 'failed';

export interface DownloadResult {
  ok: boolean;
  status: DownloadOutcomeStatus;
  mode?: DownloadStats['mode'];
  durationMs?: number;
  avgSpeedMBs?: number;
  blobUrl?: string;
  mimeType?: string;
  saveHint?: string;
  error?: string;
  httpStatus?: number;
  staleCheckpoint?: boolean;
}

export interface DownloadSessionCheckpoint {
  fileSize: number;
  chunkSize: number;
  totalRanges: number;
  completedRanges: Set<number>;
  loadedBytes: number;
  expectedSha256: string | null;
  resumeToken: string | null;
  mode: 'disk' | 'parallel' | 'opfs' | null;
  fileHandle?: any;
  rangeBlobs?: Array<Blob | undefined>;
  opfsFileName?: string;
}

export function createDownloadCheckpoint(fileSize = 0): DownloadSessionCheckpoint {
  return {
    fileSize,
    chunkSize: fileSize > 0 ? getOptimalDownloadChunkSize(fileSize) : 0,
    totalRanges: 0,
    completedRanges: new Set<number>(),
    loadedBytes: 0,
    expectedSha256: null,
    resumeToken: null,
    mode: null,
  };
}

export function clearDownloadCheckpoint(checkpoint?: DownloadSessionCheckpoint): void {
  if (!checkpoint) return;
  const stagedFileName = checkpoint.opfsFileName;
  checkpoint.completedRanges.clear();
  checkpoint.loadedBytes = 0;
  checkpoint.expectedSha256 = null;
  checkpoint.resumeToken = null;
  checkpoint.mode = null;
  checkpoint.fileHandle = undefined;
  checkpoint.opfsFileName = undefined;
  if (checkpoint.rangeBlobs) {
    checkpoint.rangeBlobs.length = 0;
    checkpoint.rangeBlobs = undefined;
  }
  if (stagedFileName) {
    void deleteOpfsStagingFile(stagedFileName);
  }
}

export interface DownloadOptions {
  mobileTurboParallel?: boolean;
  signal?: AbortSignal;
  socketSemaphore?: AsyncSemaphore;
  deferBlobRevocation?: boolean;
  checkpoint?: DownloadSessionCheckpoint;
  isPauseAbort?: () => boolean;
  onCanPauseChange?: (canPause: boolean) => void;
}

const TERMINAL_DOWNLOAD_HTTP_STATUSES = new Set([401, 403, 404, 410]);

function isTerminalDownloadHttpStatus(status: number): boolean {
  return TERMINAL_DOWNLOAD_HTTP_STATUSES.has(status);
}

class DownloadHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'DownloadHttpError';
    this.status = status;
  }
}

export class DownloadChecksumError extends Error {
  readonly expectedSha256?: string;
  readonly actualSha256?: string;
  readonly staleCheckpoint?: boolean;
  constructor(
    message = 'Download integrity check failed: file checksum mismatch',
    expectedSha256?: string,
    actualSha256?: string,
    staleCheckpoint = false
  ) {
    super(message);
    this.name = 'DownloadChecksumError';
    this.expectedSha256 = expectedSha256;
    this.actualSha256 = actualSha256;
    this.staleCheckpoint = staleCheckpoint;
  }
}

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

function normalizeSha256Header(value: string | null | undefined): string | null {
  if (!value) return null;
  const normalized = value.trim().toLowerCase();
  return SHA256_HEX_RE.test(normalized) ? normalized : null;
}

export function createAbortError(message = 'Transfer cancelled'): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException(message, 'AbortError');
  }
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

export function isAbortError(err: unknown): boolean {
  return Boolean(
    err &&
      typeof err === 'object' &&
      'name' in err &&
      (err as { name?: string }).name === 'AbortError'
  );
}

export function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function formatHttpErrorMessage(status: number, fallback: string): string {
  switch (status) {
    case 401:
      return 'Authentication required. Unlock the room and try again.';
    case 403:
      return 'Access denied for this file.';
    case 404:
      return 'File not found. It may have been removed.';
    case 410:
      return 'This file is no longer available or has expired.';
    default:
      return fallback;
  }
}

export function isMobileDevice(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    /android|iphone|ipad|ipod|mobile/i.test(navigator.userAgent || '')
  );
}

export function isIosDevice(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    (/iphone|ipad|ipod/i.test(navigator.userAgent || '') ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1))
  );
}

const isMobile = isMobileDevice();

export function getMobileSaveHint(): string {
  if (isIosDevice()) {
    return 'Safari Downloads (tap ↓ in address bar, or open Files app > Downloads)';
  }
  if (isMobileDevice()) {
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
    if (fileSize >= 512 * 1024 * 1024) return 16 * 1024 * 1024; // 16MB slices (64 reqs for 1GB)
    if (fileSize >= 128 * 1024 * 1024) return 8 * 1024 * 1024;  // 8MB slices cut HTTP overhead
    if (fileSize >= 32 * 1024 * 1024) return 4 * 1024 * 1024;   // 4MB slices avoid mobile RAM/GC thrash
    return 2 * 1024 * 1024; // 2MB slices
  }
  if (fileSize >= 2 * 1024 * 1024 * 1024) return 64 * 1024 * 1024; // 64MB slices for multi-GB transfers
  if (fileSize >= 512 * 1024 * 1024) return 32 * 1024 * 1024;      // 32MB slices
  if (fileSize >= 128 * 1024 * 1024) return 16 * 1024 * 1024;      // 16MB slices
  if (fileSize >= 32 * 1024 * 1024) return 8 * 1024 * 1024;        // 8MB slices
  return 4 * 1024 * 1024; // 4MB slices
}

const MAX_PARALLEL_RANGES = 6; // Exact HTTP/1.1 per-origin socket cap for Desktop
const SHARED_TRANSFER_SOCKETS = isMobile ? 4 : 6; // Full HTTP parallel socket utilization on mobile (4) and desktop (6)
const MAX_QUEUED_DISK_WRITES = 3; // Bound queued SSD write slices across a transfer
const MOBILE_PARALLEL_RANGES = 4; // Balanced parallelism for mobile Wi-Fi radios and RAM
const MOBILE_PARALLEL_MIN_SIZE = 2 * 1024 * 1024;     // 2MB threshold for mobile range fallback/turbo
const MOBILE_MAX_BLOB_SIZE = 128 * 1024 * 1024;       // 128MB cap prevents mobile WebKit/Chrome OOM
const DESKTOP_PARALLEL_MIN_SIZE = 4 * 1024 * 1024;    // 4MB threshold for desktop LAN acceleration
const DESKTOP_DISK_MIN_SIZE = 64 * 1024 * 1024;       // 64MB threshold for direct disk write when available
const DIRECT_FOLDER_PARALLEL_MIN_SIZE = 32 * 1024 * 1024; // Use single GET when folder workers already saturate sockets
const DESKTOP_MAX_BLOB_SIZE = 1280 * 1024 * 1024;     // 1.25 GiB Blob cap so 1GB HTTP transfers run 6x parallel
const SW_STREAM_REGISTER_TIMEOUT_MS = 500;
const SW_STREAM_START_TIMEOUT_MS = 6000;
const OPFS_EXPORT_CHUNK_SIZE = 2 * 1024 * 1024; // 2 MiB bounded slices when streaming staged OPFS file to SW

export function canDownloadUseParallelRanges(
  path: string,
  fileSize?: number,
  mobileTurboParallel?: boolean
): boolean {
  if (isLoopbackServer()) return false;
  const url = serverUrl(path);
  const isSingleFileUrl = url.includes('/api/files/');
  if (!isSingleFileUrl) return false;
  if (typeof fileSize !== 'number' || !Number.isFinite(fileSize) || fileSize <= 0) return false;

  const mobile = isMobileDevice();
  const canSwStream = supportsServiceWorkerStream();
  if (mobile) {
    if (isIosDevice() || !mobileTurboParallel) return false;
    if (fileSize < MOBILE_PARALLEL_MIN_SIZE) return false;
    if (canSwStream) {
      return supportsOpfsStaging();
    }
    return fileSize <= MOBILE_MAX_BLOB_SIZE;
  }

  const hasSaveFilePicker = typeof window !== 'undefined' && 'showSaveFilePicker' in window;
  if (hasSaveFilePicker && fileSize >= DESKTOP_DISK_MIN_SIZE) {
    return true;
  }
  if (canSwStream && fileSize >= DESKTOP_DISK_MIN_SIZE) {
    return supportsOpfsStaging();
  }
  return fileSize >= DESKTOP_PARALLEL_MIN_SIZE && fileSize <= DESKTOP_MAX_BLOB_SIZE;
}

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

async function resolveRangedArchiveSize(
  url: string,
  signal?: AbortSignal
): Promise<{ size: number; acceptsRanges: boolean } | null> {
  if (signal?.aborted) throw createAbortError();
  try {
    const rangedUrl = toCompressedRangeUrl(url);
    const res = await fetch(rangedUrl, {
      method: 'HEAD',
      headers: getAuthHeaders({ Accept: '*/*' }),
      signal,
    });
    if (!res.ok) {
      if (isTerminalDownloadHttpStatus(res.status)) {
        throw new DownloadHttpError(
          res.status,
          formatHttpErrorMessage(res.status, `Download failed (HTTP ${res.status})`)
        );
      }
      return null;
    }
    const len = Number(res.headers.get('content-length'));
    const acceptRanges = (res.headers.get('accept-ranges') || '').toLowerCase() === 'bytes';
    if (!Number.isFinite(len) || len <= 0 || !acceptRanges) return null;
    return { size: len, acceptsRanges: true };
  } catch (err) {
    if (err instanceof DownloadHttpError || isAbortError(err) || signal?.aborted) {
      throw err;
    }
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
  onBytesLoaded?: (bytesInRange: number) => void,
  signal?: AbortSignal,
  resumeToken?: string | null
): Promise<{
  parts: Uint8Array[];
  totalLength: number;
  contentSha256: string | null;
  resumeToken: string | null;
}> {
  let attempts = 0;
  const maxAttempts = 3;

  while (true) {
    if (signal?.aborted) {
      throw createAbortError();
    }
    attempts++;
    try {
      const requestHeaders: Record<string, string> = {
        ...authHeaders,
        Range: `bytes=${start}-${end}`,
        'X-Request-Content-SHA256': '1',
      };
      if (resumeToken) {
        requestHeaders['X-AirBridge-Resume-Token'] = resumeToken;
      }
      const response = await fetch(rangedUrl, {
        headers: requestHeaders,
        signal,
      });

      if (response.status !== 206) {
        let serverDetail = '';
        if (isTerminalDownloadHttpStatus(response.status)) {
          try {
            const payload = await response.json();
            if (payload && typeof payload.error === 'string') {
              serverDetail = payload.error;
            }
          } catch {}
        }
        throw new DownloadHttpError(
          response.status,
          serverDetail || formatHttpErrorMessage(response.status, `Range request failed with status ${response.status}`)
        );
      }

      const contentRange = response.headers.get('Content-Range');
      const expectedRange = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(contentRange || '');
      if (!expectedRange || Number(expectedRange[1]) !== start || Number(expectedRange[2]) !== end) {
        throw new Error('Server returned an unexpected byte range');
      }
      const contentSha256 = normalizeSha256Header(response.headers.get('X-Content-SHA256'));
      const returnedResumeToken = response.headers.get('X-AirBridge-Resume-Token')?.trim() || null;

      // Use native C++ response.arrayBuffer() on mobile or <=32MB slices to avoid JS reader microtask overhead
      const expectedLen = end - start + 1;
      if (!isMobile && expectedLen > 32 * 1024 * 1024 && response.body && typeof response.body.getReader === 'function') {
        const reader = response.body.getReader();
        // Copy each received chunk directly into its destination, releasing
        // network buffers sooner and avoiding a later range-sized allocation.
        const buffer = new Uint8Array(expectedLen);
        let received = 0;
        const onAbort = () => {
          reader.cancel().catch(() => {});
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        try {
          while (true) {
            if (signal?.aborted) throw createAbortError();
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
              if (received + value.byteLength > expectedLen) throw new Error('Server returned too many bytes');
              buffer.set(value, received);
              received += value.byteLength;
              if (onBytesLoaded) onBytesLoaded(received);
            }
          }
        } finally {
          signal?.removeEventListener('abort', onAbort);
        }
        if (signal?.aborted) throw createAbortError();
        if (received !== expectedLen) throw new Error('Server returned an incomplete byte range');
        return { parts: [buffer], totalLength: received, contentSha256, resumeToken: returnedResumeToken };
      }

      const buf = new Uint8Array(await response.arrayBuffer());
      if (signal?.aborted) throw createAbortError();
      if (buf.byteLength !== expectedLen) throw new Error('Server returned an incomplete byte range');
      if (onBytesLoaded) onBytesLoaded(buf.byteLength);
      return { parts: [buf], totalLength: buf.byteLength, contentSha256, resumeToken: returnedResumeToken };
    } catch (err) {
      if (onBytesLoaded) onBytesLoaded(0);
      if (isAbortError(err) || signal?.aborted) {
        throw createAbortError();
      }
      if (err instanceof DownloadHttpError && isTerminalDownloadHttpStatus(err.status)) {
        throw err;
      }
      console.warn(`Range ${start}-${end} attempt ${attempts} failed:`, err);
      if (attempts >= maxAttempts) {
        throw err instanceof DownloadHttpError
          ? err
          : new Error(`Failed to download range ${start}-${end} after ${maxAttempts} attempts`);
      }
      await sleepWithSignal(300, signal);
    }
  }
}

function createProgressReporter(
  rangeLoaded: Float64Array,
  fileSize: number,
  onProgress?: (info: DownloadProgressInfo) => void,
  initialLoadedBytes = 0
) {
  const startTime = performance.now();
  let lastEmitAt = 0;
  let totalLoaded = initialLoadedBytes;

  return (index: number, loaded: number, force = false) => {
    totalLoaded += loaded - rangeLoaded[index];
    rangeLoaded[index] = loaded;
    if (!onProgress) return;
    const now = performance.now();
    if (!force && now - lastEmitAt < 100) return;
    lastEmitAt = now;

    const percent = Math.min(99, Math.round((totalLoaded / fileSize) * 100));
    const elapsedSecs = (now - startTime) / 1000;
    const sessionLoaded = Math.max(0, totalLoaded - initialLoadedBytes);
    const bytesPerSec = elapsedSecs > 0.05 ? sessionLoaded / elapsedSecs : 0;
    const speedMBs =
      bytesPerSec > 0
        ? parseFloat((bytesPerSec / (1024 * 1024)).toFixed(1))
        : undefined;
    const etaSecs =
      bytesPerSec > 0 && fileSize > totalLoaded
        ? (fileSize - totalLoaded) / bytesPerSec
        : undefined;
    onProgress({
      percent,
      loadedBytes: Math.min(fileSize, Math.max(0, Math.round(totalLoaded))),
      speedMBs,
      elapsedSecs,
      etaSecs,
    });
  };
}

interface DownloadRange {
  index: number;
  start: number;
  end: number;
}

function buildRanges(fileSize: number, chunkSizeOverride?: number): DownloadRange[] {
  const chunkSize =
    chunkSizeOverride && chunkSizeOverride > 0
      ? chunkSizeOverride
      : getOptimalDownloadChunkSize(fileSize);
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
  private readonly waiters: Array<{ resolve: () => void; cleanup?: () => void }> = [];

  constructor(permits: number) {
    if (!Number.isInteger(permits) || permits < 1) {
      throw new RangeError('Semaphore permits must be a positive integer');
    }
    this.available = permits;
  }

  async acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw createAbortError();
    }
    if (this.available > 0) {
      this.available--;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const waiter: { resolve: () => void; cleanup?: () => void } = {
        resolve: () => {
          waiter.cleanup?.();
          resolve();
        },
      };
      if (signal) {
        const onAbort = () => {
          const idx = this.waiters.indexOf(waiter);
          if (idx !== -1) {
            this.waiters.splice(idx, 1);
          }
          reject(createAbortError());
        };
        waiter.cleanup = () => signal.removeEventListener('abort', onAbort);
        signal.addEventListener('abort', onAbort, { once: true });
      }
      this.waiters.push(waiter);
    });
  }

  release(): void {
    const next = this.waiters.shift();
    if (next) {
      next.resolve();
    } else {
      this.available++;
    }
  }
}

let sharedTransferSocketSemaphore: AsyncSemaphore | null = null;

export function getSharedTransferSocketSemaphore(): AsyncSemaphore {
  if (!sharedTransferSocketSemaphore) {
    sharedTransferSocketSemaphore = new AsyncSemaphore(SHARED_TRANSFER_SOCKETS);
  }
  return sharedTransferSocketSemaphore;
}

async function runParallelRangeDownloads(
  url: string,
  fileSize: number,
  onRangeComplete: (
    range: DownloadRange,
    parts: Uint8Array[],
    totalLength: number,
    expectedSha256: string | null
  ) => Promise<void> | void,
  onProgress?: (info: DownloadProgressInfo) => void,
  transferSemaphore?: AsyncSemaphore,
  signal?: AbortSignal,
  beforeRangeFetch?: (range: DownloadRange) => Promise<void> | void,
  checkpoint?: DownloadSessionCheckpoint
): Promise<string | null> {
  if (signal?.aborted) throw createAbortError();

  const authHeaders: Record<string, string> = getAuthHeaders({ Accept: '*/*' });
  const rangedUrl = toCompressedRangeUrl(url);
  const chunkSize =
    checkpoint && checkpoint.fileSize === fileSize && checkpoint.chunkSize > 0
      ? checkpoint.chunkSize
      : getOptimalDownloadChunkSize(fileSize);
  const ranges = buildRanges(fileSize, chunkSize);
  if (checkpoint) {
    if (checkpoint.fileSize !== fileSize) {
      clearDownloadCheckpoint(checkpoint);
    }
    checkpoint.fileSize = fileSize;
    checkpoint.chunkSize = chunkSize;
    checkpoint.totalRanges = ranges.length;
  }

  const rangeLoaded = new Float64Array(ranges.length);
  let initialLoadedBytes = 0;
  if (checkpoint && checkpoint.completedRanges.size > 0) {
    for (const range of ranges) {
      if (checkpoint.completedRanges.has(range.index)) {
        const len = range.end - range.start + 1;
        rangeLoaded[range.index] = len;
        initialLoadedBytes += len;
      }
    }
    checkpoint.loadedBytes = initialLoadedBytes;
  }
  const emitProgress = createProgressReporter(rangeLoaded, fileSize, onProgress, initialLoadedBytes);

  const pendingRanges = checkpoint
    ? ranges.filter((range) => !checkpoint.completedRanges.has(range.index))
    : ranges;
  const resumingFromCheckpoint = Boolean(checkpoint && checkpoint.completedRanges.size > 0);

  let cursor = 0;
  let aborted = false;
  let expectedSha256: string | null = checkpoint?.expectedSha256 ?? null;
  let sha256Initialized = expectedSha256 !== null;
  let activeResumeToken: string | null = checkpoint?.resumeToken ?? null;
  const onExternalAbort = () => {
    aborted = true;
  };
  signal?.addEventListener('abort', onExternalAbort, { once: true });

  const worker = async (): Promise<void> => {
    while (!aborted && !signal?.aborted) {
      const idx = cursor++;
      if (idx >= pendingRanges.length) break;
      const range = pendingRanges[idx];
      let acquired = false;
      try {
        if (beforeRangeFetch) {
          await beforeRangeFetch(range);
        }
        if (transferSemaphore) {
          await transferSemaphore.acquire(signal);
          acquired = true;
        }
        if (aborted || signal?.aborted) {
          if (signal?.aborted) throw createAbortError();
          break;
        }
        const { parts, totalLength, contentSha256, resumeToken } = await fetchRangePartsStreamed(
          rangedUrl,
          range.start,
          range.end,
          authHeaders,
          (loaded) => {
            emitProgress(range.index, loaded);
          },
          signal,
          activeResumeToken
        );
        if (aborted || signal?.aborted) {
          if (signal?.aborted) throw createAbortError();
          break;
        }
        if (resumeToken) {
          activeResumeToken = resumeToken;
          if (checkpoint) {
            checkpoint.resumeToken = resumeToken;
          }
        }
        if (!sha256Initialized) {
          sha256Initialized = true;
          expectedSha256 = contentSha256;
          if (checkpoint) {
            checkpoint.expectedSha256 = contentSha256;
          }
        } else if (contentSha256 !== expectedSha256) {
          throw new DownloadChecksumError(
            resumingFromCheckpoint
              ? 'Source file changed on host during pause. Restart download from 0%.'
              : 'Download integrity check failed: file changed on server during transfer',
            expectedSha256 ?? undefined,
            contentSha256 ?? undefined,
            resumingFromCheckpoint
          );
        }
        const rangeBytes = range.end - range.start + 1;
        await onRangeComplete(range, parts, totalLength, expectedSha256);
        if (checkpoint) {
          checkpoint.completedRanges.add(range.index);
          checkpoint.loadedBytes = Math.min(fileSize, checkpoint.loadedBytes + rangeBytes);
        }
        emitProgress(range.index, rangeBytes, true);
      } catch (err) {
        aborted = true;
        throw err;
      } finally {
        if (acquired) {
          transferSemaphore?.release();
        }
      }
    }
  };

  try {
    const maxWorkers = isMobile ? MOBILE_PARALLEL_RANGES : MAX_PARALLEL_RANGES;
    const workerCount = Math.min(maxWorkers, pendingRanges.length);
    if (workerCount > 0) {
      await Promise.all(Array.from({ length: workerCount }, () => worker()));
    }
    if (signal?.aborted) throw createAbortError();
    return expectedSha256;
  } finally {
    signal?.removeEventListener('abort', onExternalAbort);
  }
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
  writeSemaphore?: AsyncSemaphore,
  signal?: AbortSignal,
  checkpoint?: DownloadSessionCheckpoint,
  isPauseAbort?: () => boolean
): Promise<boolean> {
  if (signal?.aborted) throw createAbortError();

  const internalAbort = new AbortController();
  const onExternalAbort = () => {
    internalAbort.abort();
  };
  signal?.addEventListener('abort', onExternalAbort, { once: true });
  const combinedSignal = internalAbort.signal;

  const wasResumed = Boolean(checkpoint && checkpoint.completedRanges.size > 0);
  const writable = wasResumed
    ? await handle.createWritable({ keepExistingData: true })
    : await handle.createWritable();
  if (checkpoint) {
    checkpoint.mode = 'disk';
    checkpoint.fileHandle = handle;
  }
  const activeWriteSemaphore = writeSemaphore ?? new AsyncSemaphore(MAX_QUEUED_DISK_WRITES);
  let writeChain: Promise<void> = Promise.resolve();
  let writeError: unknown = null;
  const queueDiskWrite = async (position: number, data: ArrayBuffer): Promise<{ writeDone: Promise<void> }> => {
    if (combinedSignal.aborted) throw createAbortError();
    if (writeError) throw writeError;
    const view = new Uint8Array(data);
    await activeWriteSemaphore.acquire(combinedSignal);
    if (combinedSignal.aborted) {
      activeWriteSemaphore.release();
      throw createAbortError();
    }
    if (writeError) {
      activeWriteSemaphore.release();
      throw writeError;
    }
    const p = (writeChain = writeChain.then(
      async () => {
        try {
          if (combinedSignal.aborted) {
            const abortErr = createAbortError();
            writeError = abortErr;
            throw abortErr;
          }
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
    return { writeDone: p };
  };

  const maxReorderWindow = isMobile ? MOBILE_PARALLEL_RANGES : MAX_PARALLEL_RANGES + 2;
  let hashingEnabled = false;
  let streamExpectedSha256: string | null = checkpoint?.expectedSha256 ?? null;
  let streamHashSession: StreamingSha256Session | null = null;
  let nextHashIdx = 0;
  const completedSlices = new Map<number, ArrayBuffer>();
  let activeHashFlush: Promise<void> | null = null;
  let activeHashFlushToken = 0;
  const reorderWaiters = new Set<() => void>();

  const notifyReorderWaiters = () => {
    for (const wake of Array.from(reorderWaiters)) {
      wake();
    }
  };

  const waitForReorderWindow = (range: DownloadRange): Promise<void> => {
    if (!hashingEnabled || range.index < nextHashIdx + maxReorderWindow) {
      return Promise.resolve();
    }
    if (combinedSignal.aborted) {
      return Promise.reject(createAbortError());
    }
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        combinedSignal.removeEventListener('abort', onAbort);
        reorderWaiters.delete(check);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(createAbortError());
      };
      const check = () => {
        if (settled) return;
        if (combinedSignal.aborted) {
          onAbort();
          return;
        }
        if (!hashingEnabled || range.index < nextHashIdx + maxReorderWindow) {
          settled = true;
          cleanup();
          resolve();
        }
      };
      combinedSignal.addEventListener('abort', onAbort, { once: true });
      reorderWaiters.add(check);
    });
  };

  const flushContiguousHash = async (): Promise<void> => {
    while (activeHashFlush) {
      await activeHashFlush;
    }
    if (!streamHashSession || !completedSlices.has(nextHashIdx) || combinedSignal.aborted) {
      return;
    }
    const myToken = ++activeHashFlushToken;
    activeHashFlush = (async () => {
      try {
        while (!combinedSignal.aborted && streamHashSession && completedSlices.has(nextHashIdx)) {
          const buf = completedSlices.get(nextHashIdx)!;
          completedSlices.delete(nextHashIdx);
          await streamHashSession.update(buf, { transfer: true });
          if (combinedSignal.aborted) break;
          nextHashIdx++;
          notifyReorderWaiters();
        }
      } finally {
        if (activeHashFlushToken === myToken) activeHashFlush = null;
      }
    })();
    await activeHashFlush;
  };

  let closed = false;
  try {
    const resolvedExpectedSha256 = await runParallelRangeDownloads(
      url,
      fileSize,
      async (range, parts, totalLength, expectedSha256) => {
        const buf = concatUint8Arrays(parts, totalLength);
        if (expectedSha256) {
          streamExpectedSha256 = expectedSha256;
        }
        if (!wasResumed && expectedSha256 && !streamHashSession) {
          hashingEnabled = true;
          streamHashSession = createStreamingSha256Session({ signal: combinedSignal });
        }
        const { writeDone } = await queueDiskWrite(range.start, buf);
        if (streamHashSession) {
          await writeDone;
          if (combinedSignal.aborted) throw createAbortError();
          completedSlices.set(range.index, buf);
          await flushContiguousHash();
        } else {
          // Ensure the range is flushed to disk before marking it completed in the checkpoint
          await writeDone;
        }
      },
      onProgress,
      transferSemaphore,
      combinedSignal,
      wasResumed ? undefined : waitForReorderWindow,
      checkpoint
    );
    if (resolvedExpectedSha256) {
      streamExpectedSha256 = resolvedExpectedSha256;
    }
    await writeChain;
    while (!combinedSignal.aborted && (activeHashFlush || completedSlices.has(nextHashIdx))) {
      await flushContiguousHash();
    }
    if (combinedSignal.aborted) throw createAbortError();
    const activeSession = streamHashSession as StreamingSha256Session | null;
    if (!wasResumed && streamExpectedSha256 && activeSession) {
      const actualSha256 = await activeSession.digest();
      if (combinedSignal.aborted) throw createAbortError();
      if (actualSha256 !== streamExpectedSha256) {
        throw new DownloadChecksumError(
          'Download integrity check failed: written file checksum mismatch',
          streamExpectedSha256,
          actualSha256
        );
      }
    }
    await writable.close();
    closed = true;
    if (wasResumed && streamExpectedSha256 && typeof handle.getFile === 'function') {
      const writtenFile = await handle.getFile();
      const actualSha256 = await computeFileSha256(writtenFile, { signal: combinedSignal });
      if (combinedSignal.aborted) throw createAbortError();
      if (actualSha256 !== streamExpectedSha256) {
        throw new DownloadChecksumError(
          'Download integrity check failed: written file checksum mismatch',
          streamExpectedSha256,
          actualSha256
        );
      }
    }
    if (onProgress) onProgress({ percent: 100, loadedBytes: fileSize });
    return true;
  } catch (err) {
    internalAbort.abort();
    (streamHashSession as StreamingSha256Session | null)?.abort();
    const isExplicitCancel = Boolean(signal?.aborted && !isPauseAbort?.());
    const isStaleChecksum = err instanceof DownloadChecksumError && Boolean(err.staleCheckpoint);
    const shouldKeepPartial = Boolean(
      checkpoint &&
        !isExplicitCancel &&
        !isStaleChecksum &&
        (isPauseAbort?.() || checkpoint.completedRanges.size > 0)
    );
    if (!closed) {
      if (shouldKeepPartial) {
        await writeChain.catch(() => {});
        try {
          await writable.close();
        } catch {}
      } else {
        try { await writable.abort?.(); } catch {}
      }
    }
    if (isExplicitCancel || isStaleChecksum) {
      clearDownloadCheckpoint(checkpoint);
    }
    throw err;
  } finally {
    signal?.removeEventListener('abort', onExternalAbort);
    (streamHashSession as StreamingSha256Session | null)?.abort();
    completedSlices.clear();
    reorderWaiters.clear();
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
  onProgress?: (info: DownloadProgressInfo) => void,
  signal?: AbortSignal,
  socketSemaphore?: AsyncSemaphore
): Promise<{ status: 'done' | 'cancelled' | 'unsupported'; totalBytes: number }> {
  if (signal?.aborted) return { status: 'cancelled', totalBytes: 0 };
  if (typeof window === 'undefined' || !('showDirectoryPicker' in window)) {
    return { status: 'unsupported', totalBytes: 0 };
  }

  const manifestPath = archiveUrl.includes('/api/download-folder/')
    ? archiveUrl.replace('/api/download-folder/', '/api/folder-manifest/')
    : archiveUrl.replace('/api/download-zip', '/api/folder-manifest');

  const manifestRes = await fetch(manifestPath, {
    headers: getAuthHeaders({ Accept: 'application/json' }),
    signal,
  });
  if (!manifestRes.ok) {
    if (isTerminalDownloadHttpStatus(manifestRes.status)) {
      let detail = '';
      try {
        const data = await manifestRes.json();
        if (data && typeof data.error === 'string') detail = data.error;
      } catch {}
      throw new DownloadHttpError(
        manifestRes.status,
        detail || formatHttpErrorMessage(manifestRes.status, `Folder download failed (HTTP ${manifestRes.status})`)
      );
    }
    return { status: 'unsupported', totalBytes: 0 };
  }
  const manifest = await manifestRes.json() as { folderName: string; totalBytes: number; files: ManifestFile[] };
  if (!manifest || !Array.isArray(manifest.files) || manifest.files.length === 0) {
    return { status: 'unsupported', totalBytes: 0 };
  }

  if (signal?.aborted) return { status: 'cancelled', totalBytes: 0 };

  let pickedDir: any;
  try {
    pickedDir = await (window as any).showDirectoryPicker({ mode: 'readwrite' });
  } catch (err: any) {
    if (err?.name === 'AbortError') return { status: 'cancelled', totalBytes: 0 };
    return { status: 'unsupported', totalBytes: 0 };
  }

  if (signal?.aborted) return { status: 'cancelled', totalBytes: 0 };

  const targetRoot = await pickedDir.getDirectoryHandle(manifest.folderName || 'AirBridge_Files', { create: true });
  const totalBytes = Math.max(1, Number(manifest.totalBytes) || 0);
  const loadedPerFile = new Float64Array(manifest.files.length);
  const emitProgress = createProgressReporter(loadedPerFile, totalBytes, onProgress);

  const authHeaders = getAuthHeaders({ Accept: '*/*' });
  const transferSemaphore = socketSemaphore ?? new AsyncSemaphore(MAX_PARALLEL_RANGES);
  const writeSemaphore = new AsyncSemaphore(MAX_QUEUED_DISK_WRITES);
  const dirCache = new Map<string, Promise<any>>();
  let cursor = 0;
  let aborted = false;
  const onExternalAbort = () => {
    aborted = true;
  };
  signal?.addEventListener('abort', onExternalAbort, { once: true });

  const worker = async () => {
    while (!aborted && !signal?.aborted) {
      const idx = cursor++;
      if (idx >= manifest.files.length) break;
      const entry = manifest.files[idx];
      const segments = entry.relativePath.split('/').filter(Boolean);
      const fileName = segments.pop() || `file_${idx}`;
      try {
        if (signal?.aborted) throw createAbortError();
        const parentDir =
          segments.length > 0 ? await getOrCreateSubdir(targetRoot, segments, dirCache) : targetRoot;
        const fileHandle = await parentDir.getFileHandle(fileName, { create: true });

        if (entry.size >= DIRECT_FOLDER_PARALLEL_MIN_SIZE) {
          await downloadParallelToDisk(
            serverUrl(entry.url),
            fileHandle,
            entry.size,
            (p) => {
              emitProgress(idx, Math.round((p.percent / 100) * entry.size));
            },
            transferSemaphore,
            writeSemaphore,
            signal
          );
          emitProgress(idx, entry.size, true);
        } else {
          const writable = await fileHandle.createWritable();
          try {
            if (entry.size > 0) {
              let transferHeld = false;
              await transferSemaphore.acquire(signal);
              transferHeld = true;
              try {
                const resp = await fetch(serverUrl(entry.url), {
                  headers: {
                    ...authHeaders,
                    'X-Request-Content-SHA256': '1',
                  },
                  signal,
                });
                if (!resp.ok) {
                  if (isTerminalDownloadHttpStatus(resp.status)) {
                    throw new DownloadHttpError(
                      resp.status,
                      formatHttpErrorMessage(resp.status, `Failed to fetch ${entry.relativePath} (HTTP ${resp.status})`)
                    );
                  }
                  throw new Error(`Failed to fetch ${entry.relativePath}`);
                }
                const expectedSha256 = normalizeSha256Header(resp.headers?.get?.('X-Content-SHA256'));
                if (entry.size > 4 * 1024 * 1024 && resp.body && typeof resp.body.pipeTo === 'function') {
                  if (expectedSha256) {
                    const hashSession = createStreamingSha256Session({ signal });
                    try {
                      if (typeof TransformStream !== 'undefined' && typeof resp.body.pipeThrough === 'function') {
                        const hashTransform = new TransformStream<Uint8Array, Uint8Array>({
                          async transform(chunk, controller) {
                            await hashSession.update(chunk);
                            controller.enqueue(chunk);
                          },
                        });
                        await resp.body
                          .pipeThrough(hashTransform)
                          .pipeTo(
                            writable,
                            signal ? { signal, preventClose: true } : { preventClose: true }
                          );
                      } else if (typeof resp.body.getReader === 'function') {
                        const reader = resp.body.getReader();
                        const onAbort = () => {
                          reader.cancel().catch(() => {});
                        };
                        signal?.addEventListener('abort', onAbort, { once: true });
                        try {
                          while (true) {
                            if (signal?.aborted) throw createAbortError();
                            const { done, value } = await reader.read();
                            if (done) break;
                            if (value && value.byteLength > 0) {
                              await hashSession.update(value);
                              await writable.write(value);
                            }
                          }
                        } finally {
                          signal?.removeEventListener('abort', onAbort);
                        }
                      } else {
                        const buf = await resp.arrayBuffer();
                        if (signal?.aborted) throw createAbortError();
                        await writable.write(buf);
                        await hashSession.update(buf, { transfer: true });
                      }
                      const actualSha256 = await hashSession.digest();
                      if (actualSha256 !== expectedSha256) {
                        throw new DownloadChecksumError(
                          `Download integrity check failed for ${entry.relativePath}: checksum mismatch`,
                          expectedSha256,
                          actualSha256
                        );
                      }
                    } catch (err) {
                      hashSession.abort();
                      throw err;
                    }
                  } else {
                    // Keep writable open across pipeTo so socket permits release before atomic swap-file close() flush
                    await resp.body.pipeTo(
                      writable,
                      signal ? { signal, preventClose: true } : { preventClose: true }
                    );
                  }
                } else {
                  const buf = await resp.arrayBuffer();
                  if (signal?.aborted) throw createAbortError();
                  transferSemaphore.release();
                  transferHeld = false;
                  if (expectedSha256) {
                    const actualSha256 = await computeBufferSha256(buf, { signal });
                    if (actualSha256 !== expectedSha256) {
                      throw new DownloadChecksumError(
                        `Download integrity check failed for ${entry.relativePath}: checksum mismatch`,
                        expectedSha256,
                        actualSha256
                      );
                    }
                  }
                  await writable.write(buf);
                }
              } finally {
                if (transferHeld) {
                  transferSemaphore.release();
                }
              }
            }
            await writable.close();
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

  try {
    const workers = Math.min(MAX_PARALLEL_RANGES + 2, manifest.files.length);
    await Promise.all(Array.from({ length: workers }, () => worker()));
    if (signal?.aborted) return { status: 'cancelled', totalBytes: 0 };
    if (onProgress) onProgress({ percent: 100 });
    return { status: 'done', totalBytes: manifest.totalBytes };
  } finally {
    signal?.removeEventListener('abort', onExternalAbort);
  }
}

/**
 * Downloads a file using parallel HTTP Range sockets with lossless range compression
 * and incremental per-range Blob slicing (freeing raw Uint8Arrays immediately).
 */
async function downloadFileParallel(
  url: string,
  filename: string,
  fileSize: number,
  onProgress?: (info: DownloadProgressInfo) => void,
  signal?: AbortSignal,
  socketSemaphore?: AsyncSemaphore,
  deferBlobRevocation = false,
  checkpoint?: DownloadSessionCheckpoint
): Promise<{ blobUrl: string; mimeType: string } | null> {
  if (signal?.aborted) throw createAbortError();
  const rangeBlobs: Array<Blob | undefined> = checkpoint?.rangeBlobs ?? [];
  if (checkpoint) {
    checkpoint.mode = 'parallel';
    checkpoint.rangeBlobs = rangeBlobs;
  }

  const expectedSha256 = await runParallelRangeDownloads(
    url,
    fileSize,
    (range, parts) => {
      rangeBlobs[range.index] = new Blob(parts as unknown as BlobPart[]);
    },
    onProgress,
    socketSemaphore,
    signal,
    undefined,
    checkpoint
  );

  if (signal?.aborted) throw createAbortError();

  const mimeType = getMimeTypeForFilename(filename);
  const blob = new Blob(rangeBlobs as Blob[], { type: mimeType });
  if (expectedSha256) {
    const actualSha256 = await computeFileSha256(blob, { signal });
    if (signal?.aborted) throw createAbortError();
    if (actualSha256 !== expectedSha256) {
      throw new DownloadChecksumError(
        `Download integrity check failed for ${filename}: checksum mismatch`,
        expectedSha256,
        actualSha256
      );
    }
  }
  const blobUrl = window.URL.createObjectURL(blob);

  if (deferBlobRevocation) {
    triggerNativeDownload(blobUrl, filename, 5000);
  } else {
    // Allow 120s before revocation so mobile flash storage finishes flushing and manual Save/Share works
    triggerNativeDownload(blobUrl, filename, 120000, () => {
      try { window.URL.revokeObjectURL(blobUrl); } catch {}
    });
  }

  if (onProgress) onProgress({ percent: 100, loadedBytes: fileSize });
  return { blobUrl, mimeType };
}

export function supportsServiceWorkerStream(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  return Boolean(
    'serviceWorker' in navigator &&
    navigator.serviceWorker?.controller &&
    typeof MessageChannel !== 'undefined' &&
    typeof ReadableStream !== 'undefined'
  );
}

function generateStreamId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().replace(/-/g, '');
  }
  return `sw_${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * Streams a finished OPFS-backed File/Blob once through the local Service Worker
 * `/sw-download/` endpoint in bounded chunks so peak JS heap stays low.
 */
async function streamBlobViaServiceWorker(
  blob: Blob,
  filename: string,
  fileSize: number,
  mimeType: string,
  signal?: AbortSignal
): Promise<{ ok: boolean; mimeType?: string }> {
  if (signal?.aborted) throw createAbortError();
  const controller = typeof navigator !== 'undefined' ? navigator.serviceWorker?.controller : null;
  if (!controller || typeof MessageChannel === 'undefined') {
    return { ok: false };
  }

  const streamId = generateStreamId();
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
    if (combinedSignal.aborted) return Promise.reject(createAbortError());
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
        reject(createAbortError());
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
    cleanupStreamFrame = triggerServiceWorkerDownload(swStreamUrl);

    for (let offset = 0; offset < fileSize; offset += OPFS_EXPORT_CHUNK_SIZE) {
      await waitUntil(() => swStarted && swCredits > 0, SW_STREAM_START_TIMEOUT_MS);
      if (combinedSignal.aborted) throw createAbortError();
      const end = Math.min(fileSize, offset + OPFS_EXPORT_CHUNK_SIZE);
      const chunkBuf = await blob.slice(offset, end).arrayBuffer();
      if (combinedSignal.aborted) throw createAbortError();
      swCredits--;
      port.postMessage({ type: 'chunk', data: chunkBuf }, [chunkBuf]);
      notifyWaiters();
    }

    if (combinedSignal.aborted) throw createAbortError();
    port.postMessage({ type: 'end' });
    await waitUntil(() => swDone, 3000).catch(() => {});
    return { ok: true, mimeType };
  } catch (err) {
    if (swCancelled || signal?.aborted || isAbortError(err)) {
      throw createAbortError();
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

/**
 * Stages parallel HTTP Range slices into Origin Private File System (OPFS) by byte offset
 * so pauses and offline drops preserve completed ranges with bounded RAM, then verifies
 * SHA-256 and streams the finished file once through the Service Worker into OS Downloads.
 */
export async function downloadParallelViaOpfsServiceWorker(
  url: string,
  filename: string,
  fileSize: number,
  onProgress?: (info: DownloadProgressInfo) => void,
  signal?: AbortSignal,
  socketSemaphore?: AsyncSemaphore,
  checkpoint?: DownloadSessionCheckpoint,
  isPauseAbort?: () => boolean
): Promise<{ ok: boolean; mimeType?: string }> {
  if (signal?.aborted) throw createAbortError();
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

  let wasResumed = Boolean(
    checkpoint && checkpoint.completedRanges.size > 0 && checkpoint.opfsFileName
  );
  let writer: OpfsStagingWriter | null = null;
  let stagingFileName = wasResumed ? checkpoint?.opfsFileName : undefined;

  try {
    const { openOpfsStagingWriter } = await loadOpfsStaging();
    if (wasResumed && stagingFileName) {
      try {
        writer = await openOpfsStagingWriter({
          fileName: stagingFileName,
          keepExistingData: true,
        });
      } catch {
        // Staging file was evicted or missing; reset checkpoint and start cleanly.
        wasResumed = false;
        stagingFileName = undefined;
        clearDownloadCheckpoint(checkpoint);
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

    const writeSemaphore = new AsyncSemaphore(MAX_QUEUED_DISK_WRITES);
    let writeChain: Promise<void> = Promise.resolve();
    let writeError: unknown = null;

    const queueOpfsWrite = async (position: number, data: ArrayBuffer): Promise<{ writeDone: Promise<void> }> => {
      if (combinedSignal.aborted) throw createAbortError();
      if (writeError) throw writeError;
      await writeSemaphore.acquire(combinedSignal);
      if (combinedSignal.aborted) {
        writeSemaphore.release();
        throw createAbortError();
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
              const abortErr = createAbortError();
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

    const resolvedExpectedSha256 = await runParallelRangeDownloads(
      url,
      fileSize,
      async (range, parts, totalLength) => {
        const buf = concatUint8Arrays(parts, totalLength);
        const { writeDone } = await queueOpfsWrite(range.start, buf);
        await writeDone;
      },
      onProgress,
      socketSemaphore,
      combinedSignal,
      undefined,
      checkpoint
    );

    await writeChain;
    if (combinedSignal.aborted) throw createAbortError();

    const stagedFile = await writer.getFile();
    if (combinedSignal.aborted) throw createAbortError();

    const expectedSha256 = resolvedExpectedSha256 ?? checkpoint?.expectedSha256 ?? null;
    if (expectedSha256) {
      const actualSha256 = await computeFileSha256(stagedFile, { signal: combinedSignal });
      if (combinedSignal.aborted) throw createAbortError();
      if (actualSha256 !== expectedSha256) {
        throw new DownloadChecksumError(
          `Download integrity check failed for ${filename}: checksum mismatch`,
          expectedSha256,
          actualSha256
        );
      }
    }

    const mimeType = getMimeTypeForFilename(filename);
    const swResult = await streamBlobViaServiceWorker(
      stagedFile,
      filename,
      fileSize,
      mimeType,
      combinedSignal
    );
    if (!swResult.ok) {
      throw new Error('Service worker export stream unavailable');
    }

    // Export finished cleanly: immediately reclaim OPFS staging space.
    await writer.deleteFile();
    writer = null;
    stagingFileName = undefined;
    clearDownloadCheckpoint(checkpoint);
    if (onProgress) onProgress({ percent: 100, loadedBytes: fileSize });
    return { ok: true, mimeType };
  } catch (err) {
    internalAbort.abort();
    const isExplicitCancel = Boolean(signal?.aborted && !isPauseAbort?.());
    const isChecksumErr = err instanceof DownloadChecksumError;
    const isTerminalHttp = err instanceof DownloadHttpError && isTerminalDownloadHttpStatus(err.status);
    const shouldKeepPartial = Boolean(
      checkpoint &&
        !isExplicitCancel &&
        !isChecksumErr &&
        !isTerminalHttp &&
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
      clearDownloadCheckpoint(checkpoint);
    }
    throw err;
  } finally {
    signal?.removeEventListener('abort', onExternalAbort);
  }
}

/**
 * Streams 4x-6x parallel HTTP Range fetches through the local Service Worker directly
 * into the OS Downloads manager so multi-GB downloads bypass JS Blob RAM caps offline.
 */
export async function downloadParallelViaServiceWorker(
  url: string,
  filename: string,
  fileSize: number,
  onProgress?: (info: DownloadProgressInfo) => void,
  signal?: AbortSignal,
  socketSemaphore?: AsyncSemaphore
): Promise<{ ok: boolean; mimeType?: string }> {
  if (signal?.aborted) throw createAbortError();
  const controller = typeof navigator !== 'undefined' ? navigator.serviceWorker?.controller : null;
  if (!controller || typeof MessageChannel === 'undefined') {
    return { ok: false };
  }

  const streamId = generateStreamId();
  const mimeType = getMimeTypeForFilename(filename);
  const channel = new MessageChannel();
  const port = channel.port1;

  const internalAbort = new AbortController();
  const onExternalAbort = () => {
    internalAbort.abort();
  };
  signal?.addEventListener('abort', onExternalAbort, { once: true });

  const combinedSignal = internalAbort.signal;
  const maxReorderWindow = isMobile ? MOBILE_PARALLEL_RANGES : MAX_PARALLEL_RANGES + 2;

  let swStarted = false;
  let swCancelled = false;
  let swCredits = 0;
  let nextFlushIdx = 0;
  const completedSlices = new Map<number, ArrayBuffer>();
  const waiters = new Set<() => void>();

  const notifyWaiters = () => {
    for (const wake of Array.from(waiters)) {
      wake();
    }
  };

  const waitUntil = (predicate: () => boolean, timeoutMs?: number): Promise<void> => {
    if (predicate()) return Promise.resolve();
    if (combinedSignal.aborted) return Promise.reject(createAbortError());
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
        reject(createAbortError());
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

  let readyReceived = false;
  let swDone = false;
  let activeFlush: Promise<void> | null = null;
  let activeFlushToken = 0;
  let cleanupStreamFrame: (() => void) | null = null;
  let streamExpectedSha256: string | null = null;
  let streamHashSession: StreamingSha256Session | null = null;

  const flushContiguous = async (): Promise<void> => {
    while (activeFlush) {
      await activeFlush;
    }
    if (!completedSlices.has(nextFlushIdx) || combinedSignal.aborted) return;
    const myToken = ++activeFlushToken;
    activeFlush = (async () => {
      try {
        while (!combinedSignal.aborted && completedSlices.has(nextFlushIdx)) {
          await waitUntil(() => swStarted && swCredits > 0, SW_STREAM_START_TIMEOUT_MS);
          if (combinedSignal.aborted) break;
          const buf = completedSlices.get(nextFlushIdx)!;
          completedSlices.delete(nextFlushIdx);
          if (streamHashSession) {
            await streamHashSession.update(buf);
            if (combinedSignal.aborted) break;
          }
          swCredits--;
          nextFlushIdx++;
          port.postMessage({ type: 'chunk', data: buf }, [buf]);
          notifyWaiters();
        }
      } finally {
        if (activeFlushToken === myToken) activeFlush = null;
      }
    })();
    await activeFlush;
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
    cleanupStreamFrame = triggerServiceWorkerDownload(swStreamUrl);

    await runParallelRangeDownloads(
      url,
      fileSize,
      async (range, parts, totalLength, expectedSha256) => {
        if (expectedSha256 && !streamHashSession) {
          streamExpectedSha256 = expectedSha256;
          streamHashSession = createStreamingSha256Session({ signal: combinedSignal });
        }
        const buf = concatUint8Arrays(parts, totalLength);
        completedSlices.set(range.index, buf);
        await flushContiguous();
      },
      onProgress,
      socketSemaphore,
      combinedSignal,
      (range) => waitUntil(() => range.index < nextFlushIdx + maxReorderWindow)
    );

    while (!combinedSignal.aborted && (activeFlush || completedSlices.has(nextFlushIdx))) {
      await flushContiguous();
    }
    if (combinedSignal.aborted) throw createAbortError();
    const activeSession = streamHashSession as StreamingSha256Session | null;
    if (streamExpectedSha256 && activeSession) {
      const actualSha256 = await activeSession.digest();
      if (combinedSignal.aborted) throw createAbortError();
      if (actualSha256 !== streamExpectedSha256) {
        throw new DownloadChecksumError(
          `Download integrity check failed for ${filename}: checksum mismatch`,
          streamExpectedSha256,
          actualSha256
        );
      }
    }
    port.postMessage({ type: 'end' });
    await waitUntil(() => swDone, 3000).catch(() => {});
    if (onProgress) onProgress({ percent: 100 });
    return { ok: true, mimeType };
  } catch (err) {
    (streamHashSession as StreamingSha256Session | null)?.abort();
    if (swCancelled || signal?.aborted || isAbortError(err)) {
      throw createAbortError();
    }
    if (swStarted) {
      try {
        port.postMessage({ type: 'error', message: err instanceof Error ? err.message : 'Download failed' });
      } catch {}
    }
    throw err;
  } finally {
    signal?.removeEventListener('abort', onExternalAbort);
    (streamHashSession as StreamingSha256Session | null)?.abort();
    waiters.clear();
    completedSlices.clear();
    try { cleanupStreamFrame?.(); } catch {}
    try { port.onmessage = null; } catch {}
    try { port.close(); } catch {}
  }
}

/**
 * Navigates a hidden same-origin iframe (never `<a download>`, which Chromium
 * routes past Service Worker `fetch` interception) so the Service Worker responds
 * with `Content-Disposition: attachment` directly into the OS Download Manager.
 */
function triggerServiceWorkerDownload(swUrl: string): () => void {
  const iframe = document.createElement('iframe');
  if (iframe.style) {
    iframe.style.display = 'none';
  }
  if (typeof iframe.setAttribute === 'function') {
    iframe.setAttribute('aria-hidden', 'true');
  }
  iframe.tabIndex = -1;
  iframe.src = swUrl;
  document.body.appendChild(iframe);
  let cleaned = false;
  return () => {
    if (cleaned) return;
    cleaned = true;
    try {
      iframe.src = 'about:blank';
    } catch {}
    try {
      if (typeof iframe.remove === 'function') {
        iframe.remove();
      } else {
        document.body.removeChild(iframe);
      }
    } catch {}
  };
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
 * Resilient high-throughput multi-tier file downloader with AbortSignal cancellation
 * and structured DownloadResult outcomes.
 */
export async function downloadFileSafely(
  path: string,
  filename: string,
  fileSize?: number,
  onProgress?: (info: DownloadProgressInfo) => void,
  onComplete?: (stats: DownloadStats) => void,
  options?: DownloadOptions
): Promise<DownloadResult> {
  const signal = options?.signal;
  const socketSemaphore = options?.socketSemaphore;
  const checkpoint = options?.checkpoint;
  const isPauseAbort = options?.isPauseAbort;

  if (signal?.aborted) {
    return { ok: false, status: 'cancelled' };
  }

  const startedAt = performance.now();
  const buildStats = (
    mode: DownloadStats['mode'],
    extra?: { blobUrl?: string; mimeType?: string; saveHint?: string; totalBytes?: number }
  ): DownloadStats => {
    const durationMs = Math.max(1, performance.now() - startedAt);
    const secs = durationMs / 1000;
    const bytesForSpeed = extra?.totalBytes ?? fileSize;
    const avgSpeedMBs =
      mode !== 'native' && bytesForSpeed && bytesForSpeed > 0
        ? parseFloat((bytesForSpeed / (1024 * 1024 * secs)).toFixed(1))
        : undefined;
    return {
      durationMs,
      avgSpeedMBs,
      mode,
      blobUrl: extra?.blobUrl,
      mimeType: extra?.mimeType,
      saveHint: extra?.saveHint,
    };
  };

  const reportDone = (
    mode: DownloadStats['mode'],
    extra?: { blobUrl?: string; mimeType?: string; saveHint?: string; totalBytes?: number }
  ): DownloadStats => {
    const stats = buildStats(mode, extra);
    onComplete?.(stats);
    return stats;
  };

  const url = serverUrl(path);
  const dlToken = getDownloadToken();
  let authedUrl = appendAuthQueryParams(url);
  const mobile = isMobileDevice();
  const ios = isIosDevice();
  const deferBlobRevocation = Boolean(options?.deferBlobRevocation);

  // On Same-Host Loopback: native browser C++ streaming runs directly at >1.3 GB/s without JS copies.
  if (isLoopbackServer()) {
    const saveHint = mobile ? getMobileSaveHint() : 'Browser Downloads folder';
    triggerNativeDownload(authedUrl, filename);
    const stats = reportDone('native', { saveHint });
    return {
      ok: true,
      status: 'started_native',
      mode: 'native',
      durationMs: stats.durationMs,
      saveHint,
    };
  }

  const isSingleFileUrl = url.includes('/api/files/');
  const isArchiveUrl = url.includes('/api/download-folder/') || url.includes('/api/download-zip');
  let rangedTargetSize = fileSize;
  let archiveRangeReady = false;

  // Fast synchronous mobile path: when Browser download is selected (and always on iOS), invoke OS download manager
  // immediately inside the user tap gesture so downloads show native progress notifications and save straight to Downloads.
  const canSwStream = supportsServiceWorkerStream();
  const wantsMobileParallel =
    mobile &&
    !ios &&
    Boolean(options?.mobileTurboParallel) &&
    (
      !fileSize ||
      (fileSize >= MOBILE_PARALLEL_MIN_SIZE && (canSwStream || fileSize <= MOBILE_MAX_BLOB_SIZE))
    );

  if (mobile && !wantsMobileParallel) {
    const saveHint = getMobileSaveHint();
    triggerNativeDownload(authedUrl, filename);
    const stats = reportDone('native', { saveHint });
    return {
      ok: true,
      status: 'started_native',
      mode: 'native',
      durationMs: stats.durationMs,
      saveHint,
    };
  }

  // Refresh short-lived scoped dlToken for non-synchronous fallback paths if needed
  if (!dlToken) {
    const freshDlToken = await ensureDownloadToken();
    if (signal?.aborted) {
      return { ok: false, status: 'cancelled' };
    }
    if (freshDlToken) {
      authedUrl = appendAuthQueryParams(authedUrl);
    }
  }

  // Desktop LocalSend-style fast path for folders: write files directly to a chosen directory with zero ZIP overhead
  if (isArchiveUrl && !mobile && typeof window !== 'undefined' && 'showDirectoryPicker' in window) {
    try {
      const directRes = await withTransferGuard(() =>
        downloadFolderDirect(url, onProgress, signal, socketSemaphore)
      );
      if (directRes.status === 'done') {
        const saveHint = 'Selected folder on your computer';
        const stats = reportDone('disk', { saveHint, totalBytes: directRes.totalBytes });
        return {
          ok: true,
          status: 'saved',
          mode: 'disk',
          durationMs: stats.durationMs,
          avgSpeedMBs: stats.avgSpeedMBs,
          saveHint,
        };
      }
      if (directRes.status === 'cancelled') {
        return { ok: false, status: 'cancelled' };
      }
    } catch (directErr) {
      if (isAbortError(directErr) || signal?.aborted) {
        return { ok: false, status: 'cancelled' };
      }
      if (directErr instanceof DownloadChecksumError) {
        return {
          ok: false,
          status: 'failed',
          error: directErr.message,
        };
      }
      if (directErr instanceof DownloadHttpError && isTerminalDownloadHttpStatus(directErr.status)) {
        return {
          ok: false,
          status: 'failed',
          httpStatus: directErr.status,
          error: directErr.message,
        };
      }
      console.warn('Direct folder download failed, falling back to ZIP:', directErr);
    }
  }

  if (isArchiveUrl && (!fileSize || fileSize >= MOBILE_PARALLEL_MIN_SIZE)) {
    try {
      const probed = await resolveRangedArchiveSize(url, signal);
      if (probed) {
        rangedTargetSize = probed.size;
        archiveRangeReady = true;
      }
    } catch (probeErr) {
      if (isAbortError(probeErr) || signal?.aborted) {
        return { ok: false, status: 'cancelled' };
      }
      if (probeErr instanceof DownloadHttpError && isTerminalDownloadHttpStatus(probeErr.status)) {
        return {
          ok: false,
          status: 'failed',
          httpStatus: probeErr.status,
          error: probeErr.message,
        };
      }
    }
  }
  const supportsParallel = isSingleFileUrl || (isArchiveUrl && archiveRangeReady);

  if (mobile) {
    if (rangedTargetSize && rangedTargetSize >= MOBILE_PARALLEL_MIN_SIZE && supportsParallel) {
      if (canSwStream) {
        const activeCheckpoint = isSingleFileUrl ? checkpoint : undefined;
        let useOpfsStaging = false;
        if (activeCheckpoint) {
          useOpfsStaging =
            Boolean(activeCheckpoint.opfsFileName) || (await canStageDownloadInOpfs(rangedTargetSize));
        }

        if (useOpfsStaging && activeCheckpoint) {
          options?.onCanPauseChange?.(true);
          try {
            const opfsSwResult = await withTransferGuard(() =>
              downloadParallelViaOpfsServiceWorker(
                url,
                filename,
                rangedTargetSize!,
                onProgress,
                signal,
                socketSemaphore,
                activeCheckpoint,
                isPauseAbort
              )
            );
            if (opfsSwResult.ok) {
              const saveHint = getMobileSaveHint();
              const stats = reportDone('parallel', {
                mimeType: opfsSwResult.mimeType,
                saveHint,
                totalBytes: rangedTargetSize,
              });
              return {
                ok: true,
                status: 'saved',
                mode: 'parallel',
                durationMs: stats.durationMs,
                avgSpeedMBs: stats.avgSpeedMBs,
                mimeType: opfsSwResult.mimeType,
                saveHint,
              };
            }
          } catch (mobileOpfsErr) {
            if (isAbortError(mobileOpfsErr) || signal?.aborted) {
              return { ok: false, status: 'cancelled' };
            }
            if (mobileOpfsErr instanceof DownloadChecksumError) {
              if (mobileOpfsErr.staleCheckpoint) {
                clearDownloadCheckpoint(activeCheckpoint);
              }
              return {
                ok: false,
                status: 'failed',
                error: mobileOpfsErr.message,
                staleCheckpoint: mobileOpfsErr.staleCheckpoint,
              };
            }
            if (mobileOpfsErr instanceof DownloadHttpError && isTerminalDownloadHttpStatus(mobileOpfsErr.status)) {
              return {
                ok: false,
                status: 'failed',
                httpStatus: mobileOpfsErr.status,
                error: mobileOpfsErr.message,
              };
            }
            if (activeCheckpoint.completedRanges.size > 0) {
              return {
                ok: false,
                status: 'failed',
                error: mobileOpfsErr instanceof Error ? mobileOpfsErr.message : 'Download interrupted',
              };
            }
            console.warn('Mobile OPFS SW staging failed before first range, falling back to direct SW stream:', mobileOpfsErr);
          }
        }

        // Direct non-checkpointed SW streaming fallback
        options?.onCanPauseChange?.(false);
        try {
          const swResult = await withTransferGuard(() =>
            downloadParallelViaServiceWorker(url, filename, rangedTargetSize!, onProgress, signal, socketSemaphore)
          );
          if (swResult.ok) {
            const saveHint = getMobileSaveHint();
            const stats = reportDone('parallel', {
              mimeType: swResult.mimeType,
              saveHint,
              totalBytes: rangedTargetSize,
            });
            return {
              ok: true,
              status: 'saved',
              mode: 'parallel',
              durationMs: stats.durationMs,
              avgSpeedMBs: stats.avgSpeedMBs,
              mimeType: swResult.mimeType,
              saveHint,
            };
          }
        } catch (mobileSwErr) {
          if (isAbortError(mobileSwErr) || signal?.aborted) {
            return { ok: false, status: 'cancelled' };
          }
          if (mobileSwErr instanceof DownloadChecksumError) {
            return {
              ok: false,
              status: 'failed',
              error: mobileSwErr.message,
            };
          }
          if (mobileSwErr instanceof DownloadHttpError && isTerminalDownloadHttpStatus(mobileSwErr.status)) {
            return {
              ok: false,
              status: 'failed',
              httpStatus: mobileSwErr.status,
              error: mobileSwErr.message,
            };
          }
          console.warn('Mobile SW stream download failed, falling back:', mobileSwErr);
        }
      }

      if (rangedTargetSize <= MOBILE_MAX_BLOB_SIZE) {
        try {
          const result = await withTransferGuard(() =>
            downloadFileParallel(
              url,
              filename,
              rangedTargetSize!,
              onProgress,
              signal,
              socketSemaphore,
              deferBlobRevocation,
              isSingleFileUrl ? checkpoint : undefined
            )
          );
          if (result) {
            const saveHint = getMobileSaveHint();
            const stats = reportDone('parallel', {
              blobUrl: result.blobUrl,
              mimeType: result.mimeType,
              saveHint,
              totalBytes: rangedTargetSize,
            });
            return {
              ok: true,
              status: 'saved',
              mode: 'parallel',
              durationMs: stats.durationMs,
              avgSpeedMBs: stats.avgSpeedMBs,
              blobUrl: result.blobUrl,
              mimeType: result.mimeType,
              saveHint,
            };
          }
        } catch (mobileParallelErr) {
          if (isAbortError(mobileParallelErr) || signal?.aborted) {
            return { ok: false, status: 'cancelled' };
          }
          if (mobileParallelErr instanceof DownloadChecksumError) {
            if (mobileParallelErr.staleCheckpoint) {
              clearDownloadCheckpoint(checkpoint);
            }
            return {
              ok: false,
              status: 'failed',
              error: mobileParallelErr.message,
              staleCheckpoint: mobileParallelErr.staleCheckpoint,
            };
          }
          if (mobileParallelErr instanceof DownloadHttpError && isTerminalDownloadHttpStatus(mobileParallelErr.status)) {
            return {
              ok: false,
              status: 'failed',
              httpStatus: mobileParallelErr.status,
              error: mobileParallelErr.message,
            };
          }
          if (isSingleFileUrl && checkpoint && checkpoint.completedRanges.size > 0) {
            return {
              ok: false,
              status: 'failed',
              error: mobileParallelErr instanceof Error ? mobileParallelErr.message : 'Download interrupted',
            };
          }
          console.warn('Mobile parallel download failed, falling back to OS download manager:', mobileParallelErr);
        }
      }
    }
    if (signal?.aborted) {
      return { ok: false, status: 'cancelled' };
    }
    const saveHint = getMobileSaveHint();
    triggerNativeDownload(authedUrl, filename);
    const stats = reportDone('native', { saveHint });
    return {
      ok: true,
      status: 'started_native',
      mode: 'native',
      durationMs: stats.durationMs,
      saveHint,
    };
  }

  // Tier 1 (Desktop LAN >= 64MB): parallel writes directly to disk via File System Access API
  if (
    typeof window !== 'undefined' &&
    ('showSaveFilePicker' in window || Boolean(isSingleFileUrl && checkpoint?.fileHandle)) &&
    rangedTargetSize &&
    rangedTargetSize >= DESKTOP_DISK_MIN_SIZE &&
    supportsParallel
  ) {
    try {
      const activeCheckpoint = isSingleFileUrl ? checkpoint : undefined;
      const handle =
        activeCheckpoint?.fileHandle ??
        (await (window as any).showSaveFilePicker({
          suggestedName: filename,
        }));
      if (signal?.aborted) {
        return { ok: false, status: 'cancelled' };
      }
      if (activeCheckpoint) {
        activeCheckpoint.fileHandle = handle;
        activeCheckpoint.mode = 'disk';
      }
      const ok = await withTransferGuard(() =>
        downloadParallelToDisk(
          url,
          handle,
          rangedTargetSize!,
          onProgress,
          socketSemaphore,
          undefined,
          signal,
          activeCheckpoint,
          isPauseAbort
        )
      );
      if (ok) {
        const saveHint = 'Selected file location on disk';
        const stats = reportDone('disk', { saveHint, totalBytes: rangedTargetSize });
        return {
          ok: true,
          status: 'saved',
          mode: 'disk',
          durationMs: stats.durationMs,
          avgSpeedMBs: stats.avgSpeedMBs,
          saveHint,
        };
      }
    } catch (pickerErr: any) {
      if (isAbortError(pickerErr) || signal?.aborted) {
        return { ok: false, status: 'cancelled' };
      }
      if (pickerErr instanceof DownloadChecksumError) {
        if (pickerErr.staleCheckpoint) {
          clearDownloadCheckpoint(checkpoint);
        }
        return {
          ok: false,
          status: 'failed',
          error: pickerErr.message,
          staleCheckpoint: pickerErr.staleCheckpoint,
        };
      }
      if (pickerErr instanceof DownloadHttpError && isTerminalDownloadHttpStatus(pickerErr.status)) {
        return {
          ok: false,
          status: 'failed',
          httpStatus: pickerErr.status,
          error: pickerErr.message,
        };
      }
      if (isSingleFileUrl && checkpoint && checkpoint.completedRanges.size > 0) {
        return {
          ok: false,
          status: 'failed',
          error: pickerErr instanceof Error ? pickerErr.message : 'Download interrupted',
        };
      }
      console.warn('Parallel disk write failed, falling back:', pickerErr);
    }
  }

  // Tier 2a (Desktop >= 64MB without save picker, e.g. Safari/Firefox/Auto-Save):
  // Stage in OPFS when supported with quota headroom for resumable pause, else direct SW stream.
  if (
    canSwStream &&
    rangedTargetSize &&
    rangedTargetSize >= DESKTOP_DISK_MIN_SIZE &&
    supportsParallel
  ) {
    const activeCheckpoint = isSingleFileUrl ? checkpoint : undefined;
    let useOpfsStaging = false;
    if (activeCheckpoint) {
      useOpfsStaging =
        Boolean(activeCheckpoint.opfsFileName) || (await canStageDownloadInOpfs(rangedTargetSize));
    }

    if (useOpfsStaging && activeCheckpoint) {
      options?.onCanPauseChange?.(true);
      try {
        const opfsSwResult = await withTransferGuard(() =>
          downloadParallelViaOpfsServiceWorker(
            url,
            filename,
            rangedTargetSize!,
            onProgress,
            signal,
            socketSemaphore,
            activeCheckpoint,
            isPauseAbort
          )
        );
        if (opfsSwResult.ok) {
          const saveHint = 'Downloads folder';
          const stats = reportDone('parallel', {
            mimeType: opfsSwResult.mimeType,
            saveHint,
            totalBytes: rangedTargetSize,
          });
          return {
            ok: true,
            status: 'saved',
            mode: 'parallel',
            durationMs: stats.durationMs,
            avgSpeedMBs: stats.avgSpeedMBs,
            mimeType: opfsSwResult.mimeType,
            saveHint,
          };
        }
      } catch (opfsSwErr) {
        if (isAbortError(opfsSwErr) || signal?.aborted) {
          return { ok: false, status: 'cancelled' };
        }
        if (opfsSwErr instanceof DownloadChecksumError) {
          if (opfsSwErr.staleCheckpoint) {
            clearDownloadCheckpoint(activeCheckpoint);
          }
          return {
            ok: false,
            status: 'failed',
            error: opfsSwErr.message,
            staleCheckpoint: opfsSwErr.staleCheckpoint,
          };
        }
        if (opfsSwErr instanceof DownloadHttpError && isTerminalDownloadHttpStatus(opfsSwErr.status)) {
          return {
            ok: false,
            status: 'failed',
            httpStatus: opfsSwErr.status,
            error: opfsSwErr.message,
          };
        }
        if (activeCheckpoint.completedRanges.size > 0) {
          return {
            ok: false,
            status: 'failed',
            error: opfsSwErr instanceof Error ? opfsSwErr.message : 'Download interrupted',
          };
        }
        console.warn('Desktop OPFS SW staging failed before first range, falling back to direct SW stream:', opfsSwErr);
      }
    }

    // Direct non-checkpointed SW streaming fallback
    options?.onCanPauseChange?.(false);
    try {
      const swResult = await withTransferGuard(() =>
        downloadParallelViaServiceWorker(url, filename, rangedTargetSize!, onProgress, signal, socketSemaphore)
      );
      if (swResult.ok) {
        const saveHint = 'Downloads folder';
        const stats = reportDone('parallel', {
          mimeType: swResult.mimeType,
          saveHint,
          totalBytes: rangedTargetSize,
        });
        return {
          ok: true,
          status: 'saved',
          mode: 'parallel',
          durationMs: stats.durationMs,
          avgSpeedMBs: stats.avgSpeedMBs,
          mimeType: swResult.mimeType,
          saveHint,
        };
      }
    } catch (swErr) {
      if (isAbortError(swErr) || signal?.aborted) {
        return { ok: false, status: 'cancelled' };
      }
      if (swErr instanceof DownloadChecksumError) {
        return {
          ok: false,
          status: 'failed',
          error: swErr.message,
        };
      }
      if (swErr instanceof DownloadHttpError && isTerminalDownloadHttpStatus(swErr.status)) {
        return {
          ok: false,
          status: 'failed',
          httpStatus: swErr.status,
          error: swErr.message,
        };
      }
      console.warn('Desktop SW parallel stream failed, falling back:', swErr);
    }
  }

  // Tier 2 (Desktop LAN 4MB - 768MB): parallel range acceleration with incremental Blobs
  if (
    rangedTargetSize &&
    rangedTargetSize >= DESKTOP_PARALLEL_MIN_SIZE &&
    rangedTargetSize <= DESKTOP_MAX_BLOB_SIZE &&
    supportsParallel
  ) {
    try {
      const result = await withTransferGuard(() =>
        downloadFileParallel(
          url,
          filename,
          rangedTargetSize!,
          onProgress,
          signal,
          socketSemaphore,
          deferBlobRevocation,
          isSingleFileUrl ? checkpoint : undefined
        )
      );
      if (result) {
        const saveHint = 'Downloads folder';
        const stats = reportDone('parallel', {
          blobUrl: result.blobUrl,
          mimeType: result.mimeType,
          saveHint,
        });
        return {
          ok: true,
          status: 'saved',
          mode: 'parallel',
          durationMs: stats.durationMs,
          avgSpeedMBs: stats.avgSpeedMBs,
          blobUrl: result.blobUrl,
          mimeType: result.mimeType,
          saveHint,
        };
      }
    } catch (parallelErr) {
      if (isAbortError(parallelErr) || signal?.aborted) {
        return { ok: false, status: 'cancelled' };
      }
      if (parallelErr instanceof DownloadChecksumError) {
        if (parallelErr.staleCheckpoint) {
          clearDownloadCheckpoint(checkpoint);
        }
        return {
          ok: false,
          status: 'failed',
          error: parallelErr.message,
          staleCheckpoint: parallelErr.staleCheckpoint,
        };
      }
      if (parallelErr instanceof DownloadHttpError && isTerminalDownloadHttpStatus(parallelErr.status)) {
        return {
          ok: false,
          status: 'failed',
          httpStatus: parallelErr.status,
          error: parallelErr.message,
        };
      }
      if (isSingleFileUrl && checkpoint && checkpoint.completedRanges.size > 0) {
        return {
          ok: false,
          status: 'failed',
          error: parallelErr instanceof Error ? parallelErr.message : 'Download interrupted',
        };
      }
      console.warn('Parallel range download failed, falling back:', parallelErr);
    }
  }

  if (signal?.aborted) {
    return { ok: false, status: 'cancelled' };
  }

  // Tier 3: Direct Native Browser Stream
  try {
    const saveHint = 'Browser Downloads folder';
    triggerNativeDownload(authedUrl, filename);
    const stats = reportDone('native', { saveHint });
    return {
      ok: true,
      status: 'started_native',
      mode: 'native',
      durationMs: stats.durationMs,
      saveHint,
    };
  } catch (linkErr: any) {
    console.error('All download mechanisms failed:', linkErr);
    return {
      ok: false,
      status: 'failed',
      error: linkErr?.message || 'Download failed',
    };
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
  onComplete?: (stats: DownloadStats) => void,
  options?: { signal?: AbortSignal; deferBlobRevocation?: boolean }
): Promise<DownloadResult> {
  const signal = options?.signal;
  if (signal?.aborted) {
    return { ok: false, status: 'cancelled' };
  }

  const cleanPaths = relativePaths.filter((p) => typeof p === 'string' && p.trim().length > 0);
  if (cleanPaths.length === 0) {
    return { ok: false, status: 'failed', error: 'No files selected for batch archive' };
  }

  const startedAt = performance.now();
  return withTransferGuard(async () => {
    try {
      const res = await fetch(serverUrl('/api/download-batch-zip'), {
        method: 'POST',
        headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          paths: cleanPaths,
          filename,
        }),
        signal,
      });

      if (!res.ok) {
        let detail = '';
        try {
          const data = await res.json();
          if (data && typeof data.error === 'string') detail = data.error;
        } catch {}
        return {
          ok: false,
          status: 'failed',
          httpStatus: res.status,
          error: detail || formatHttpErrorMessage(res.status, `Batch archive download failed (${res.status})`),
        };
      }

      const blob = await res.blob();
      if (signal?.aborted) {
        return { ok: false, status: 'cancelled' };
      }

      const blobUrl = window.URL.createObjectURL(blob);
      if (options?.deferBlobRevocation) {
        triggerNativeDownload(blobUrl, filename, 5000);
      } else {
        triggerNativeDownload(blobUrl, filename, 120000, () => {
          try { window.URL.revokeObjectURL(blobUrl); } catch {}
        });
      }

      const durationMs = Math.max(1, performance.now() - startedAt);
      const bytes = blob.size || estimatedBytes || 0;
      const avgSpeedMBs = bytes > 0
        ? parseFloat((bytes / (1024 * 1024 * (durationMs / 1000))).toFixed(1))
        : undefined;
      const saveHint = getMobileSaveHint();
      onComplete?.({
        durationMs,
        avgSpeedMBs,
        mode: 'parallel',
        blobUrl,
        mimeType: 'application/zip',
        saveHint,
      });

      return {
        ok: true,
        status: 'saved',
        mode: 'parallel',
        durationMs,
        avgSpeedMBs,
        blobUrl,
        mimeType: 'application/zip',
        saveHint,
      };
    } catch (err: any) {
      if (isAbortError(err) || signal?.aborted) {
        return { ok: false, status: 'cancelled' };
      }
      return {
        ok: false,
        status: 'failed',
        error: err?.message || 'Batch archive download failed',
      };
    }
  });
}
