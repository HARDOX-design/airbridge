import { serverUrl } from './serverUrl';
import type { TraversedFile } from './folderUpload';
import { withTransferGuard } from './transferGuard';
import { getAuthHeaders, getDeviceId } from './device';
import {
  AsyncSemaphore,
  createAbortError,
  getSharedTransferSocketSemaphore,
  isAbortError,
  sleepWithSignal,
} from './download';
import {
  createAbenc2EncryptionSession,
  encryptAbenc2Range,
  encryptFileAesGcm,
  getEncryptedFileSize,
  isEncryptedPayloadFilename,
  type Abenc2EncryptionSession,
} from './e2ee';
import {
  getBrowserLanguages,
  getSavedLanguagePreference,
  resolveLocale,
  translate,
  translatePreflightError,
} from '../i18n/locale';
import { computeFileSha256, sha256HexSync, getSha256WorkerPoolConcurrency } from './sha256';
import {
  computeServerPacedResponseTimeoutMs,
  watchUploadActivity,
} from './uploadActivityWatchdog';

export { computeServerPacedResponseTimeoutMs, watchUploadActivity };

export type UploadFileStatus =
  | 'queued'
  | 'encrypting'
  | 'uploading'
  | 'completed'
  | 'failed'
  | 'skipped';

export interface UploadFileProgressUpdate {
  fileKey: string;
  name: string;
  relativePath: string;
  size: number;
  status: UploadFileStatus;
  percent: number;
  loadedBytes: number;
  error?: string;
}

export function getUploadFileKey(item: TraversedFile): string {
  return (item.relativePath || item.file.name || '').replace(/\\/g, '/');
}

function getActiveLocale() {
  return resolveLocale(getSavedLanguagePreference(), getBrowserLanguages());
}

export interface UploadProgressInfo {
  percent: number;
  currentFileName: string;
  fileIndex: number;
  totalFiles: number;
  loadedBytes?: number;
  totalBytes?: number;
  speedMBs?: number;
  elapsedSecs?: number;
  etaSecs?: number;
}

export type UploadOutcomeStatus = 'completed' | 'partial' | 'failed' | 'cancelled' | 'paused';

export interface UploadFailureItem {
  item: TraversedFile;
  error: string;
}

export interface UploadResult {
  ok: boolean;
  status: UploadOutcomeStatus;
  durationMs: number;
  totalBytes: number;
  avgSpeedMBs: number;
  uploadedCount: number;
  failedItems: TraversedFile[];
  failures: UploadFailureItem[];
  error?: string;
}

const isMobileUpload =
  typeof navigator !== 'undefined' && /android|iphone|ipad|ipod|mobile/i.test(navigator.userAgent);

/**
 * Adaptive chunk sizing for maximum LAN Wi-Fi throughput.
 * Massive 1GB+ files on Desktop use 32MB chunks; mobile caps at 8MB to prevent RAM spikes and Wi-Fi stalls.
 */
export function getOptimalChunkSize(fileSize: number): number {
  if (isMobileUpload) {
    if (fileSize >= 256 * 1024 * 1024) return 8 * 1024 * 1024;
    if (fileSize >= 64 * 1024 * 1024) return 4 * 1024 * 1024;
    return 2 * 1024 * 1024;
  }
  if (fileSize >= 1024 * 1024 * 1024) return 32 * 1024 * 1024; // 32MB chunks (>= 1GB)
  if (fileSize >= 256 * 1024 * 1024) return 16 * 1024 * 1024;  // 16MB chunks (>= 256MB)
  if (fileSize >= 64 * 1024 * 1024) return 8 * 1024 * 1024;   // 8MB chunks (>= 64MB)
  return 4 * 1024 * 1024; // 4MB chunks for smaller files
}

const MAX_PARALLEL_CHUNKS = isMobileUpload ? 3 : 4;
export const LARGE_FILE_THRESHOLD = 16 * 1024 * 1024; // 16MB - switch to chunked streaming
const MAX_CONCURRENT_BATCHES = isMobileUpload ? 3 : 4;
const MAX_CONCURRENT_LARGE_FILES = isMobileUpload ? 2 : 2;
const MAX_CONCURRENT_ENCRYPTIONS = 2;
const MAX_THROTTLE_RETRIES = 6;
const MAX_THROTTLE_WAIT_MS = 30000;
const FILE_PROGRESS_FLUSH_MS = 80;

let sharedEncryptionSemaphore: AsyncSemaphore | null = null;

export function getSharedEncryptionSemaphore(): AsyncSemaphore {
  if (!sharedEncryptionSemaphore) {
    sharedEncryptionSemaphore = new AsyncSemaphore(MAX_CONCURRENT_ENCRYPTIONS);
  }
  return sharedEncryptionSemaphore;
}

class UploadHttpError extends Error {
  readonly status: number;
  readonly retryAfterMs?: number;
  constructor(status: number, message: string, retryAfterMs?: number) {
    super(message);
    this.name = 'UploadHttpError';
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

function parseRetryAfterMs(xhr: XMLHttpRequest): number | undefined {
  if (typeof xhr.getResponseHeader !== 'function') return undefined;
  const raw = xhr.getResponseHeader('Retry-After');
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(MAX_THROTTLE_WAIT_MS, Math.max(250, Math.ceil(seconds * 1000)));
  }
  const targetMs = Date.parse(trimmed);
  if (Number.isFinite(targetMs)) {
    const delta = targetMs - Date.now();
    if (delta > 0) {
      return Math.min(MAX_THROTTLE_WAIT_MS, Math.max(250, delta));
    }
  }
  return undefined;
}

function isThrottleHttpError(err: unknown): err is UploadHttpError {
  return err instanceof UploadHttpError && (err.status === 429 || err.status === 503);
}

function computeThrottleWaitMs(throttleAttempt: number, retryAfterMs?: number): number {
  const jitter = Math.floor(Math.random() * 250);
  if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    return Math.min(MAX_THROTTLE_WAIT_MS, Math.max(250, retryAfterMs + jitter));
  }
  return Math.min(12000, 1000 * Math.pow(2, Math.max(0, throttleAttempt - 1)) + jitter);
}

interface ThrottleCoordinator {
  waitIfThrottled: (signal?: AbortSignal) => Promise<void>;
  scheduleCooldown: (waitMs: number) => void;
}

function createThrottleCoordinator(): ThrottleCoordinator {
  let cooldownUntilMs = 0;
  return {
    async waitIfThrottled(signal?: AbortSignal) {
      const remaining = cooldownUntilMs - Date.now();
      if (remaining > 0) {
        await sleepWithSignal(remaining, signal);
      }
    },
    scheduleCooldown(waitMs: number) {
      const until = Date.now() + Math.max(0, waitMs);
      if (until > cooldownUntilMs) {
        cooldownUntilMs = until;
      }
    },
  };
}

async function sleepForThrottleError(
  err: UploadHttpError,
  throttleAttempt: number,
  options?: UploadOptions
): Promise<void> {
  const waitMs = computeThrottleWaitMs(throttleAttempt, err.retryAfterMs);
  options?.throttle?.scheduleCooldown(waitMs);
  await sleepWithSignal(waitMs, options?.signal);
}

const CHECKSUM_MISMATCH_USER_MESSAGE =
  'Integrity check failed: file was corrupted in transit. Please retry the upload.';

function isChecksumMismatchError(status: number, detail: string): boolean {
  return status === 400 && /checksum mismatch/i.test(detail);
}

function uploadError(xhr: XMLHttpRequest, fallback: string): UploadHttpError {
  let detail = '';
  try { detail = JSON.parse(xhr.responseText)?.error || ''; } catch {}
  if (isChecksumMismatchError(xhr.status, detail)) {
    return new UploadHttpError(xhr.status, CHECKSUM_MISMATCH_USER_MESSAGE, parseRetryAfterMs(xhr));
  }
  return new UploadHttpError(xhr.status, detail || `${fallback} (HTTP ${xhr.status})`, parseRetryAfterMs(xhr));
}

function isRetryableUploadError(err: unknown): boolean {
  if (isAbortError(err)) return false;
  return !(err instanceof UploadHttpError) || err.status === 408 || err.status === 429 || err.status >= 500;
}

function isBatchBisectableError(err: unknown): boolean {
  if (!(err instanceof UploadHttpError)) return false;
  if (err.status < 400 || err.status >= 500) return false;
  if (err.status === 401 || err.status === 408 || err.status === 429) return false;
  return !/uploads are disabled|pin|locked|session|unlock/i.test(err.message);
}

interface SendXhrFormDataParams<T> {
  endpoint: string;
  formData: FormData;
  options?: UploadOptions;
  onProgress: (loaded: number) => void;
  parseResponse: (xhr: XMLHttpRequest) => T;
  httpErrorFallback: string;
  networkErrorMessage: string;
  timeoutErrorMessage: string;
}

async function sendXhrFormData<T>({
  endpoint,
  formData,
  options,
  onProgress,
  parseResponse,
  httpErrorFallback,
  networkErrorMessage,
  timeoutErrorMessage,
}: SendXhrFormDataParams<T>): Promise<T> {
  const signal = options?.signal;
  const socketSemaphore = options?.socketSemaphore ?? getSharedTransferSocketSemaphore();

  if (signal?.aborted) throw createAbortError();
  await options?.throttle?.waitIfThrottled(signal);
  if (signal?.aborted) throw createAbortError();
  await socketSemaphore.acquire(signal);

  try {
    if (signal?.aborted) throw createAbortError();
    return await new Promise<T>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      let settled = false;
      let lastUploadedBytes = 0;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        activity.cleanup();
        fn();
      };

      const onAbort = () => {
        try { xhr.abort(); } catch {}
        done(() => reject(createAbortError()));
      };

      xhr.open('POST', serverUrl(endpoint));
      const activity = watchUploadActivity(xhr, (err) => done(() => reject(err)), signal);

      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      xhr.upload.onprogress = (e) => {
        activity.markActivity();
        if (e.lengthComputable) {
          lastUploadedBytes = Math.max(lastUploadedBytes, e.loaded);
          onProgress(e.loaded);
        } else if (e.loaded > 0) {
          lastUploadedBytes = Math.max(lastUploadedBytes, e.loaded);
        }
      };

      xhr.upload.onload = (e) => {
        const flushedBytes = Math.max(lastUploadedBytes, e.loaded || e.total || 0);
        activity.markUploadComplete(flushedBytes);
      };

      xhr.onprogress = () => {
        activity.markActivity();
      };

      xhr.onreadystatechange = () => {
        if (xhr.readyState >= 2) {
          activity.markActivity();
        }
      };

      xhr.onload = () => {
        if (signal?.aborted) {
          done(() => reject(createAbortError()));
          return;
        }
        if (xhr.status >= 200 && xhr.status < 300) {
          done(() => resolve(parseResponse(xhr)));
        } else {
          done(() => reject(uploadError(xhr, httpErrorFallback)));
        }
      };

      xhr.onabort = () => done(() => reject(createAbortError()));
      xhr.onerror = () => done(() => reject(new Error(networkErrorMessage)));
      xhr.ontimeout = () => done(() => reject(new Error(timeoutErrorMessage)));

      Object.entries(getAuthHeaders()).forEach(([key, val]) => {
        xhr.setRequestHeader(key, val);
      });
      if (options?.preflightToken) {
        xhr.setRequestHeader('X-Airbridge-Preflight-Token', options.preflightToken);
      }

      xhr.send(formData);
    });
  } finally {
    socketSemaphore.release();
  }
}

export interface UploadE2eeOptions {
  passphrase: string;
  encryptFile?: typeof encryptFileAesGcm;
}

export interface UploadOptions {
  recipients?: string[];
  maxDownloads?: number;
  expiresMinutes?: number;
  signal?: AbortSignal;
  isPaused?: () => boolean;
  onChunkedFileId?: (fileId: string) => void;
  encryptionSessionNonce?: string;
  preparedFilesCache?: Map<string, TraversedFile>;
  abenc2SessionCache?: Map<string, Abenc2EncryptionSession>;
  digestCache?: Map<string, string>;
  socketSemaphore?: AsyncSemaphore;
  encryptionSemaphore?: AsyncSemaphore;
  e2ee?: UploadE2eeOptions;
  throttle?: ThrottleCoordinator;
  preflightToken?: string;
  onFileProgress?: (updates: UploadFileProgressUpdate[]) => void;
  fileKeyResolver?: (item: TraversedFile) => string;
}

export interface ChunkedUploadStatus {
  exists: boolean;
  completed: boolean;
  aborted?: boolean;
  receivedChunks: number[];
  totalChunks: number;
  chunkSize: number;
  fileSize: number | null;
  paused: boolean;
  pausedAt?: number | null;
  file?: any;
}

function isPauseAbort(signal?: AbortSignal, options?: UploadOptions): boolean {
  return Boolean(options?.isPaused?.() || (signal?.aborted && signal.reason === 'pause'));
}

interface PreflightResult {
  proceed: boolean;
  transferToken?: string;
  skippedPaths: Set<string>;
  outcomeStatus?: 'cancelled' | 'failed';
  error?: string;
}

function getEffectiveManifestRelPath(item: TraversedFile, e2ee?: UploadE2eeOptions): string {
  const baseRel = (item.relativePath || item.file.name || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!e2ee || isEncryptedPayloadFilename(baseRel)) {
    return baseRel;
  }
  return `${baseRel}.abenc`;
}

async function requestUploadPreflight(
  items: TraversedFile[],
  sender: string,
  onProgress?: (info: UploadProgressInfo) => void,
  options?: UploadOptions
): Promise<PreflightResult> {
  if (typeof fetch !== 'function' || items.length === 0) {
    return { proceed: true, skippedPaths: new Set() };
  }
  const signal = options?.signal;
  if (signal?.aborted) {
    return { proceed: false, skippedPaths: new Set(), outcomeStatus: 'cancelled' };
  }

  const manifestFiles = items.map((item) => ({
    relativePath: getEffectiveManifestRelPath(item, options?.e2ee),
    name: item.file.name,
    size: getPlannedItemSize(item, options?.e2ee),
  }));

  try {
    const res = await fetch(serverUrl('/api/upload-preflight'), {
      method: 'POST',
      headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ sender, files: manifestFiles }),
      signal,
    });
    if (res.status === 404 || res.status === 501) {
      return { proceed: true, skippedPaths: new Set() };
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        proceed: false,
        skippedPaths: new Set(),
        outcomeStatus: 'failed',
        error: translatePreflightError(
          getActiveLocale(),
          typeof data.errorCode === 'string' ? data.errorCode : undefined,
          data.error || `Upload preflight failed (HTTP ${res.status})`
        ),
      };
    }

    if (data.status === 'approved') {
      return {
        proceed: true,
        transferToken: typeof data.transferToken === 'string' ? data.transferToken : undefined,
        skippedPaths: new Set(),
      };
    }

    if (data.status === 'pending' && typeof data.sessionId === 'string') {
      const sessionId = data.sessionId;
      onProgress?.({
        percent: 0,
        currentFileName: translate(getActiveLocale(), 'app.waitingApproval'),
        fileIndex: 0,
        totalFiles: items.length,
        speedMBs: 0,
        elapsedSecs: 0,
      });

      while (!signal?.aborted) {
        const statusRes = await fetch(
          serverUrl(`/api/upload-preflight/${encodeURIComponent(sessionId)}/status?waitMs=5000`),
          {
            method: 'GET',
            headers: getAuthHeaders(),
            signal,
          }
        );
        const statusData = await statusRes.json().catch(() => ({}));
        if (!statusRes.ok) {
          return {
            proceed: false,
            skippedPaths: new Set(),
            outcomeStatus: 'failed',
            error: translatePreflightError(
              getActiveLocale(),
              typeof statusData.errorCode === 'string' ? statusData.errorCode : undefined,
              statusData.error || 'Failed to check host transfer approval'
            ),
          };
        }

        if (statusData.status === 'approved') {
          const skippedPaths = new Set<string>();
          if (statusData.conflictActions && typeof statusData.conflictActions === 'object') {
            for (const [relPath, action] of Object.entries(statusData.conflictActions)) {
              if (action === 'skip') {
                skippedPaths.add(relPath);
              }
            }
          }
          return {
            proceed: true,
            transferToken: typeof statusData.transferToken === 'string' ? statusData.transferToken : undefined,
            skippedPaths,
          };
        }

        if (statusData.status === 'declined') {
          return {
            proceed: false,
            skippedPaths: new Set(),
            outcomeStatus: 'cancelled',
            error: translatePreflightError(
              getActiveLocale(),
              typeof statusData.errorCode === 'string' ? statusData.errorCode : 'PREFLIGHT_TRANSFER_DECLINED',
              statusData.error || 'Transfer declined by host'
            ),
          };
        }

        if (statusData.status === 'expired') {
          return {
            proceed: false,
            skippedPaths: new Set(),
            outcomeStatus: 'failed',
            error: translatePreflightError(
              getActiveLocale(),
              typeof statusData.errorCode === 'string' ? statusData.errorCode : 'PREFLIGHT_TRANSFER_TIMED_OUT',
              statusData.error || 'Host did not respond before the transfer review timed out'
            ),
          };
        }
      }

      return { proceed: false, skippedPaths: new Set(), outcomeStatus: 'cancelled' };
    }

    return { proceed: true, skippedPaths: new Set() };
  } catch (err) {
    if (isAbortError(err) || signal?.aborted) {
      return { proceed: false, skippedPaths: new Set(), outcomeStatus: 'cancelled' };
    }
    return {
      proceed: false,
      skippedPaths: new Set(),
      outcomeStatus: 'failed',
      error: err instanceof Error ? err.message : 'Upload preflight failed',
    };
  }
}

function getPlannedItemSize(item: TraversedFile, e2ee?: UploadE2eeOptions): number {
  if (!e2ee) return item.file.size || 0;
  return getEncryptedFileSize(item.file);
}

async function prepareAbenc2SessionForUpload(
  item: TraversedFile,
  options?: UploadOptions
): Promise<Abenc2EncryptionSession> {
  const e2ee = options?.e2ee;
  if (!e2ee) {
    throw new Error('E2EE options required to initialize ABENC2 session');
  }
  const cacheKey = item.relativePath || item.file.name;
  const cached = options?.abenc2SessionCache?.get(cacheKey);
  if (cached) {
    return cached;
  }

  const signal = options?.signal;
  if (signal?.aborted) {
    throw createAbortError();
  }

  const encryptionSemaphore = options?.encryptionSemaphore ?? getSharedEncryptionSemaphore();
  await encryptionSemaphore.acquire(signal);
  try {
    if (signal?.aborted) {
      throw createAbortError();
    }
    const session = await createAbenc2EncryptionSession(item.file, e2ee.passphrase);
    if (signal?.aborted) {
      throw createAbortError();
    }
    options?.abenc2SessionCache?.set(cacheKey, session);
    return session;
  } finally {
    encryptionSemaphore.release();
  }
}

async function prepareItemForUpload(
  item: TraversedFile,
  options?: UploadOptions,
  useCache = false
): Promise<TraversedFile> {
  const e2ee = options?.e2ee;
  if (!e2ee || isEncryptedPayloadFilename(item.file.name)) {
    return item;
  }

  const cacheKey = item.relativePath || item.file.name;
  if (useCache) {
    const cached = options?.preparedFilesCache?.get(cacheKey);
    if (cached) {
      return cached;
    }
  }

  const signal = options?.signal;
  if (signal?.aborted) {
    throw createAbortError();
  }

  const encryptionSemaphore = options?.encryptionSemaphore ?? getSharedEncryptionSemaphore();
  await encryptionSemaphore.acquire(signal);
  try {
    if (signal?.aborted) {
      throw createAbortError();
    }
    const encryptFn = e2ee.encryptFile ?? encryptFileAesGcm;
    const encryptedFile = await encryptFn(item.file, e2ee.passphrase);
    if (signal?.aborted) {
      throw createAbortError();
    }
    const nextRel = item.relativePath
      ? (isEncryptedPayloadFilename(item.relativePath) ? item.relativePath : `${item.relativePath}.abenc`)
      : encryptedFile.name;
    const prepared: TraversedFile = {
      file: encryptedFile,
      relativePath: nextRel,
    };
    if (useCache) {
      options?.preparedFilesCache?.set(cacheKey, prepared);
    }
    return prepared;
  } finally {
    encryptionSemaphore.release();
  }
}

function appendUploadOptions(formData: FormData, options?: UploadOptions) {
  if (!options) return;
  if (Array.isArray(options.recipients) && options.recipients.length > 0) {
    formData.append('recipients', JSON.stringify(options.recipients));
  }
  if (options.maxDownloads && options.maxDownloads > 0) {
    formData.append('maxDownloads', String(options.maxDownloads));
  }
  if (options.expiresMinutes && options.expiresMinutes > 0) {
    formData.append('expiresMinutes', String(options.expiresMinutes));
  }
}

/**
 * Notifies the server to delete temporary chunk/.part files for an aborted chunked upload.
 */
export async function notifyServerAbortChunkedUpload(fileId: string): Promise<void> {
  if (!fileId || typeof fetch !== 'function') return;
  try {
    await fetch(serverUrl('/api/upload-parallel/abort'), {
      method: 'POST',
      headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ fileId }),
      keepalive: true,
    });
  } catch {
    // Best-effort immediate cleanup; periodic server chunk reaper remains the safety net.
  }
}

/**
 * Notifies the server to mark an active chunked upload as paused and extend its idle TTL.
 */
async function notifyServerPauseChunkedUpload(fileId: string): Promise<void> {
  if (!fileId || typeof fetch !== 'function') return;
  try {
    await fetch(serverUrl(`/api/upload-parallel/${encodeURIComponent(fileId)}/pause`), {
      method: 'POST',
      headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
      keepalive: true,
    });
  } catch {
    // Best-effort pause notification; chunks remain on server until idle timeout.
  }
}

/**
 * Queries the server for already-persisted chunks of a resumable chunked upload.
 */
async function fetchChunkedUploadStatus(
  fileId: string,
  signal?: AbortSignal
): Promise<ChunkedUploadStatus | null> {
  if (!fileId || typeof fetch !== 'function') return null;
  if (signal?.aborted) throw createAbortError();
  try {
    const res = await fetch(serverUrl(`/api/upload-parallel/${encodeURIComponent(fileId)}/status`), {
      method: 'GET',
      headers: getAuthHeaders(),
      signal,
    });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    if (!data || typeof data !== 'object') return null;
    return {
      exists: Boolean(data.exists),
      completed: Boolean(data.completed),
      aborted: Boolean(data.aborted),
      receivedChunks: Array.isArray(data.receivedChunks) ? data.receivedChunks : [],
      totalChunks: Number(data.totalChunks) || 0,
      chunkSize: Number(data.chunkSize) || 0,
      fileSize: typeof data.fileSize === 'number' ? data.fileSize : null,
      paused: Boolean(data.paused),
      pausedAt: typeof data.pausedAt === 'number' ? data.pausedAt : null,
      file: data.file,
    };
  } catch (err) {
    if (isAbortError(err) || signal?.aborted) {
      throw createAbortError();
    }
    return null;
  }
}

/**
 * Uploads a single chunk via XHR with AbortSignal support and automatic retry logic.
 */
function uploadOneChunk(
  file: File,
  relativePath: string,
  sender: string,
  fileId: string,
  chunkIndex: number,
  totalChunks: number,
  chunkSize: number,
  onChunkProgress: (loaded: number) => void,
  options?: UploadOptions,
  expectedSha256?: string | null,
  abenc2Session?: Abenc2EncryptionSession
): Promise<any> {
  const signal = options?.signal;
  const effectiveFileSize = abenc2Session ? abenc2Session.totalEncryptedSize : file.size;
  const effectiveFileName = abenc2Session ? abenc2Session.encryptedName : file.name;
  const start = chunkIndex * chunkSize;
  const end = Math.min(effectiveFileSize, start + chunkSize);

  let attempts = 0;
  let throttleAttempts = 0;

  const tryOnce = async (): Promise<any> => {
    if (signal?.aborted) throw createAbortError();
    const chunkBlob = abenc2Session
      ? await encryptAbenc2Range(file, abenc2Session, start, end)
      : file.slice(start, end);
    if (signal?.aborted) throw createAbortError();
    const formData = new FormData();
    formData.append('fileId', fileId);
    formData.append('chunkIndex', String(chunkIndex));
    formData.append('totalChunks', String(totalChunks));
    formData.append('chunkSize', String(chunkSize));
    formData.append('filename', effectiveFileName);
    formData.append('relativePath', relativePath);
    formData.append('sender', sender);
    formData.append('fileSize', String(effectiveFileSize));
    if (expectedSha256) {
      formData.append('expectedSha256', expectedSha256);
    }
    appendUploadOptions(formData, options);
    formData.append('chunk', chunkBlob, effectiveFileName);

    return sendXhrFormData<any>({
      endpoint: '/api/upload-parallel',
      formData,
      options,
      onProgress: (loaded) => onChunkProgress(Math.min(chunkBlob.size, loaded)),
      parseResponse: (xhr) => {
        try {
          return JSON.parse(xhr.responseText);
        } catch {
          return { success: true };
        }
      },
      httpErrorFallback: 'Chunk upload failed',
      networkErrorMessage: 'Network error during chunk upload',
      timeoutErrorMessage: 'Chunk upload timed out',
    });
  };

  const attempt = async (): Promise<any> => {
    try {
      return await tryOnce();
    } catch (err) {
      onChunkProgress(0);
      if (isAbortError(err) || signal?.aborted) {
        throw createAbortError();
      }
      if (isThrottleHttpError(err)) {
        throttleAttempts++;
        console.warn(`Rate-limited chunk ${chunkIndex + 1}/${totalChunks} (retry ${throttleAttempts}/${MAX_THROTTLE_RETRIES}):`, err);
        if (throttleAttempts >= MAX_THROTTLE_RETRIES) {
          throw new Error(`Failed to upload ${file.name} at chunk ${chunkIndex + 1}/${totalChunks}: ${err.message}`);
        }
        await sleepForThrottleError(err, throttleAttempts, options);
        return attempt();
      }
      attempts++;
      console.warn(`Retry chunk ${chunkIndex + 1}/${totalChunks} (attempt ${attempts}):`, err);
      if (!isRetryableUploadError(err)) throw err;
      if (attempts >= 3) {
        throw new Error(`Failed to upload ${file.name} at chunk ${chunkIndex + 1}/${totalChunks}: ${err instanceof Error ? err.message : 'network error'}`);
      }
      await sleepWithSignal(Math.min(3000, 200 * Math.pow(1.4, attempts)), signal);
      return attempt();
    }
  };

  return attempt();
}

function generateShortRandomHex(byteLength = 4): string {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(byteLength);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }
  return Math.random().toString(16).slice(2, 2 + byteLength * 2).padEnd(byteLength * 2, '0');
}

export interface TransferFileIdParams {
  sender: string;
  relativePath: string;
  fileSize: number;
  lastModified: number;
  chunkSize: number;
  deviceId?: string;
  encryptionSessionNonce?: string;
}

/**
 * Computes a deterministic upload fingerprint matching STRICT_FILE_ID_RE (/^[a-zA-Z0-9_-]{4,128}$/).
 * Works identically on non-HTTPS LAN origins and HTTPS origins.
 */
export function generateTransferFileId(params: TransferFileIdParams): string {
  const normalizedRelPath = String(params.relativePath || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');
  const senderIdentity = `${params.deviceId ?? getDeviceId()}|${params.sender || ''}`;
  const parts = [
    'ab-v1',
    senderIdentity,
    normalizedRelPath,
    String(params.fileSize),
    String(params.lastModified || 0),
    String(params.chunkSize),
  ];
  if (params.encryptionSessionNonce) {
    parts.push(`e2ee:${params.encryptionSessionNonce}`);
  }
  const digest = sha256HexSync(parts.join('\u001f')).slice(0, 32);
  return `chunk_${digest}`;
}

function getFileDigestCacheKey(item: TraversedFile): string {
  const relPath = item.relativePath || item.file.name || '';
  return `${relPath}\u001f${item.file.size}\u001f${item.file.lastModified}`;
}

/**
 * Uploads a single large file using adaptive chunk sizing, server resume discovery, and a concurrent worker pool.
 */
async function uploadSingleFileChunked(
  item: TraversedFile,
  sender: string,
  onChunkProgress: (totalLoadedBytes: number, totalChunks: number, resumedBytes?: number) => void,
  options?: UploadOptions,
  abenc2Session?: Abenc2EncryptionSession
): Promise<any> {
  const signal = options?.signal;
  if (signal?.aborted) throw createAbortError();

  const file = item.file;
  const effectiveFileSize = abenc2Session ? abenc2Session.totalEncryptedSize : file.size;
  const effectiveFileName = abenc2Session ? abenc2Session.encryptedName : file.name;
  const rawRelPath = item.relativePath || file.name;
  const relPath = abenc2Session
    ? (isEncryptedPayloadFilename(rawRelPath) ? rawRelPath : `${rawRelPath}.abenc`)
    : rawRelPath;
  const chunkSize = getOptimalChunkSize(effectiveFileSize);
  const totalChunks = Math.max(1, Math.ceil(effectiveFileSize / chunkSize));
  const encryptionSessionNonce = options?.e2ee
    ? (options.encryptionSessionNonce || generateShortRandomHex(8))
    : undefined;

  let fileId = generateTransferFileId({
    sender,
    relativePath: relPath,
    fileSize: effectiveFileSize,
    lastModified: file.lastModified,
    chunkSize,
    encryptionSessionNonce,
  });

  const chunkLoaded = new Float64Array(totalChunks);
  let loadedBytes = 0;
  let resumedBytes = 0;
  const receivedSet = new Set<number>();

  // Query server for already-persisted chunks before dispatching workers
  const status = await fetchChunkedUploadStatus(fileId, signal);
  if (status?.completed && status.file) {
    onChunkProgress(effectiveFileSize, totalChunks, effectiveFileSize);
    return { success: true, completed: true, file: status.file };
  }
  if (status?.aborted) {
    // Previous transfer with this fingerprint was explicitly cancelled and tombstoned; use a fresh suffix.
    fileId = `${fileId}_${generateShortRandomHex(4)}`;
  } else if (
    status?.exists &&
    !status.completed &&
    status.totalChunks === totalChunks &&
    status.chunkSize === chunkSize &&
    (status.fileSize === null || status.fileSize === effectiveFileSize)
  ) {
    for (const idx of status.receivedChunks) {
      if (Number.isInteger(idx) && idx >= 0 && idx < totalChunks && !receivedSet.has(idx)) {
        receivedSet.add(idx);
        const thisChunkSize = Math.min(chunkSize, effectiveFileSize - idx * chunkSize);
        chunkLoaded[idx] = thisChunkSize;
        loadedBytes += thisChunkSize;
      }
    }
    resumedBytes = loadedBytes;
    if (loadedBytes > 0) {
      onChunkProgress(loadedBytes, totalChunks, resumedBytes);
    }
  }

  options?.onChunkedFileId?.(fileId);

  const remainingIndices: number[] = [];
  for (let i = 0; i < totalChunks; i++) {
    if (!receivedSet.has(i)) {
      remainingIndices.push(i);
    }
  }
  // If all chunks were already persisted but transfer wasn't finalized yet, re-send the last chunk to trigger finalization.
  if (remainingIndices.length === 0) {
    remainingIndices.push(totalChunks - 1);
  }

  let cursor = 0;
  let completedResponse: any = null;
  let abortedNotified = false;
  let pausedNotified = false;

  const digestCacheKey = getFileDigestCacheKey(item);
  const cachedSha256 = abenc2Session ? null : (options?.digestCache?.get(digestCacheKey) ?? null);
  const hashAbortController = new AbortController();
  let resolvedSha256: string | null = cachedSha256;
  const hashPromise = abenc2Session
    ? Promise.resolve(null)
    : cachedSha256
      ? Promise.resolve(cachedSha256)
      : computeFileSha256(file, hashAbortController.signal).then((hash) => {
          resolvedSha256 = hash;
          options?.digestCache?.set(digestCacheKey, hash);
          return hash;
        });
  // Avoid unhandled rejection if a chunk fails or upload is cancelled before hashPromise is awaited.
  hashPromise.catch(() => {});

  const notifyAbortOnce = () => {
    if (abortedNotified) return;
    abortedNotified = true;
    hashAbortController.abort();
    void notifyServerAbortChunkedUpload(fileId);
  };

  const notifyPauseOnce = () => {
    if (pausedNotified) return;
    pausedNotified = true;
    void notifyServerPauseChunkedUpload(fileId);
  };

  const onAbort = () => {
    if (isPauseAbort(signal, options)) {
      notifyPauseOnce();
    } else {
      notifyAbortOnce();
    }
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  const worker = async (): Promise<void> => {
    while (cursor < remainingIndices.length) {
      if (signal?.aborted) throw createAbortError();
      const idx = remainingIndices[cursor++];
      const chunkExpectedSha256 =
        idx === totalChunks - 1 ? await hashPromise : resolvedSha256;
      const res = await uploadOneChunk(
        file,
        relPath,
        sender,
        fileId,
        idx,
        totalChunks,
        chunkSize,
        (loaded) => {
          loadedBytes += loaded - chunkLoaded[idx];
          chunkLoaded[idx] = loaded;
          onChunkProgress(loadedBytes, totalChunks, resumedBytes);
        },
        options,
        chunkExpectedSha256,
        abenc2Session
      );
      const thisChunkSize = Math.min(chunkSize, effectiveFileSize - idx * chunkSize);
      loadedBytes += thisChunkSize - chunkLoaded[idx];
      chunkLoaded[idx] = thisChunkSize;
      if (res?.completed === true) completedResponse = res;
    }
  };

  try {
    const workerCount = Math.min(MAX_PARALLEL_CHUNKS, remainingIndices.length);
    const workers: Promise<void>[] = [];
    for (let w = 0; w < workerCount; w++) {
      workers.push(worker());
    }
    const workerResults = await Promise.allSettled(workers);
    const failedWorker = workerResults.find((result) => result.status === 'rejected');
    if (failedWorker?.status === 'rejected') {
      if (isAbortError(failedWorker.reason) || signal?.aborted) {
        if (isPauseAbort(signal, options)) {
          notifyPauseOnce();
        } else {
          notifyAbortOnce();
        }
        throw createAbortError();
      }
      throw failedWorker.reason;
    }

    if (signal?.aborted) {
      if (isPauseAbort(signal, options)) {
        notifyPauseOnce();
      } else {
        notifyAbortOnce();
      }
      throw createAbortError();
    }

    if (!completedResponse) throw new Error(`Server did not confirm completion of ${effectiveFileName}`);
    if (completedResponse.file?.size !== effectiveFileSize) {
      throw new Error(`Server received an unexpected size for ${effectiveFileName}. Expected ${effectiveFileSize} bytes.`);
    }
    return completedResponse;
  } finally {
    hashAbortController.abort();
    signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * Uploads a batch of small/medium files in a single fast multipart POST with AbortSignal support.
 */
async function uploadSmallBatch(
  batch: TraversedFile[],
  sender: string,
  onProgress: (loaded: number) => void,
  options?: UploadOptions
): Promise<void> {
  const signal = options?.signal;

  if (signal?.aborted) throw createAbortError();
  const expectedSha256s = new Array<string>(batch.length);
  const uncachedEntries: Array<{ index: number; item: TraversedFile; cacheKey: string }> = [];

  for (let i = 0; i < batch.length; i++) {
    const item = batch[i];
    const cacheKey = getFileDigestCacheKey(item);
    const cachedDigest = options?.digestCache?.get(cacheKey);
    if (cachedDigest) {
      expectedSha256s[i] = cachedDigest;
    } else {
      uncachedEntries.push({ index: i, item, cacheKey });
    }
  }

  if (uncachedEntries.length > 0) {
    let nextIdx = 0;
    const hashWorkerCount = Math.min(
      uncachedEntries.length,
      Math.max(1, getSha256WorkerPoolConcurrency())
    );
    const hashWorker = async (): Promise<void> => {
      while (nextIdx < uncachedEntries.length) {
        if (signal?.aborted) throw createAbortError();
        const entry = uncachedEntries[nextIdx++];
        const digest = await computeFileSha256(entry.item.file, signal);
        expectedSha256s[entry.index] = digest;
        options?.digestCache?.set(entry.cacheKey, digest);
      }
    };
    const hashWorkers: Promise<void>[] = [];
    for (let w = 0; w < hashWorkerCount; w++) {
      hashWorkers.push(hashWorker());
    }
    await Promise.all(hashWorkers);
  }
  if (signal?.aborted) throw createAbortError();
  const formData = new FormData();
  const paths = batch.map((item) => item.relativePath);
  formData.append('paths', JSON.stringify(paths));
  formData.append('expectedSha256s', JSON.stringify(expectedSha256s));
  formData.append('sender', sender);
  appendUploadOptions(formData, options);
  batch.forEach(({ file, relativePath }) => {
    formData.append('files', file, relativePath);
  });

  await sendXhrFormData<void>({
    endpoint: '/api/upload',
    formData,
    options,
    onProgress,
    parseResponse: () => undefined,
    httpErrorFallback: 'Batch upload failed',
    networkErrorMessage: 'Network error during batch upload',
    timeoutErrorMessage: 'Batch upload timed out',
  });
}

/**
 * High-End Parallel Multi-File Uploader with AbortSignal cancellation and structured UploadResult outcomes.
 * - Massive files (>= 16MB) use adaptive 8-32MB parallel chunk streaming.
 * - Small/medium files are batched and uploaded concurrently across multiple workers.
 * - Preserves failed TraversedFile items for surgical per-item retry.
 */
export async function uploadFilesSmartly(
  items: TraversedFile[],
  sender: string,
  onProgress?: (info: UploadProgressInfo) => void,
  options?: UploadOptions
): Promise<UploadResult> {
  const signal = options?.signal;
  if (!items || items.length === 0) {
    return {
      ok: false,
      status: 'failed',
      durationMs: 0,
      totalBytes: 0,
      avgSpeedMBs: 0,
      uploadedCount: 0,
      failedItems: [],
      failures: [],
      error: 'No files to upload',
    };
  }

  if (signal?.aborted) {
    return {
      ok: false,
      status: isPauseAbort(signal, options) ? 'paused' : 'cancelled',
      durationMs: 0,
      totalBytes: 0,
      avgSpeedMBs: 0,
      uploadedCount: 0,
      failedItems: [...items],
      failures: [],
    };
  }

  return withTransferGuard(async () => {
    const startTime = performance.now();
    const resolveFileKey = options?.fileKeyResolver ?? getUploadFileKey;
    const onFileProgress = options?.onFileProgress;
    const pendingFileUpdates = new Map<string, UploadFileProgressUpdate>();
    const lastFileStatuses = new Map<string, UploadFileStatus>();
    let fileProgressTimer: ReturnType<typeof globalThis.setTimeout> | undefined;
    let fileProgressMicrotaskScheduled = false;
    let lastFileFlushAt = 0;

    const flushFileProgress = () => {
      fileProgressMicrotaskScheduled = false;
      if (fileProgressTimer !== undefined) {
        globalThis.clearTimeout(fileProgressTimer);
        fileProgressTimer = undefined;
      }
      if (signal?.aborted) {
        pendingFileUpdates.clear();
        return;
      }
      if (!onFileProgress || pendingFileUpdates.size === 0) return;
      const updates = Array.from(pendingFileUpdates.values());
      pendingFileUpdates.clear();
      lastFileFlushAt = performance.now();
      onFileProgress(updates);
    };

    const scheduleFileProgressMicrotask = () => {
      if (fileProgressMicrotaskScheduled) return;
      fileProgressMicrotaskScheduled = true;
      queueMicrotask(() => {
        if (!fileProgressMicrotaskScheduled) return;
        flushFileProgress();
      });
    };

    const emitFileProgress = (
      item: TraversedFile,
      status: UploadFileStatus,
      percent: number,
      loadedBytes: number,
      optionsPatch?: { error?: string; size?: number; immediate?: boolean }
    ) => {
      if (!onFileProgress) return;
      const fileKey = resolveFileKey(item);
      const prevStatus = lastFileStatuses.get(fileKey);
      lastFileStatuses.set(fileKey, status);
      const size = optionsPatch?.size ?? getPlannedItemSize(item, options?.e2ee);
      const clampedPercent = Math.min(100, Math.max(0, Math.round(percent)));
      pendingFileUpdates.set(fileKey, {
        fileKey,
        name: item.file.name,
        relativePath: item.relativePath || item.file.name,
        size,
        status,
        percent: clampedPercent,
        loadedBytes: Math.min(size, Math.max(0, loadedBytes)),
        ...(optionsPatch?.error !== undefined ? { error: optionsPatch.error } : {}),
      });

      const isStatusTransition = prevStatus !== status;
      const shouldFlushNow =
        optionsPatch?.immediate === true ||
        status === 'completed' ||
        status === 'failed' ||
        status === 'skipped' ||
        status === 'encrypting' ||
        isStatusTransition ||
        performance.now() - lastFileFlushAt >= FILE_PROGRESS_FLUSH_MS;

      if (shouldFlushNow) {
        scheduleFileProgressMicrotask();
      } else if (!fileProgressMicrotaskScheduled && fileProgressTimer === undefined) {
        const delayMs = Math.max(10, FILE_PROGRESS_FLUSH_MS - (performance.now() - lastFileFlushAt));
        fileProgressTimer = globalThis.setTimeout(() => {
          fileProgressTimer = undefined;
          flushFileProgress();
        }, delayMs);
      }
    };

    try {
    const preflight = await requestUploadPreflight(items, sender, onProgress, options);
    if (!preflight.proceed) {
      const durationMs = Math.max(1, performance.now() - startTime);
      const outcomeStatus = preflight.outcomeStatus === 'cancelled' && isPauseAbort(signal, options)
        ? 'paused'
        : (preflight.outcomeStatus ?? 'failed');
      if (outcomeStatus === 'failed' && preflight.error) {
        for (const item of items) {
          emitFileProgress(item, 'failed', 0, 0, { error: preflight.error });
        }
      }
      flushFileProgress();
      return {
        ok: false,
        status: outcomeStatus,
        durationMs,
        totalBytes: 0,
        avgSpeedMBs: 0,
        uploadedCount: 0,
        failedItems: [...items],
        failures: outcomeStatus === 'failed' && preflight.error
          ? items.map((item) => ({ item, error: preflight.error! }))
          : [],
        error: preflight.error,
      };
    }

    if (preflight.skippedPaths.size > 0) {
      for (const item of items) {
        if (preflight.skippedPaths.has(getEffectiveManifestRelPath(item, options?.e2ee))) {
          emitFileProgress(item, 'skipped', 0, 0);
        }
      }
    }

    const activeItems = preflight.skippedPaths.size > 0
      ? items.filter((item) => !preflight.skippedPaths.has(getEffectiveManifestRelPath(item, options?.e2ee)))
      : items;

    if (activeItems.length === 0) {
      const durationMs = Math.max(1, performance.now() - startTime);
      onProgress?.({
        percent: 100,
        currentFileName: 'Complete',
        fileIndex: 0,
        totalFiles: 0,
        speedMBs: 0,
        elapsedSecs: durationMs / 1000,
        etaSecs: 0,
      });
      flushFileProgress();
      return {
        ok: true,
        status: 'completed',
        durationMs,
        totalBytes: 0,
        avgSpeedMBs: 0,
        uploadedCount: 0,
        failedItems: [],
        failures: [],
      };
    }

    const uploadOptions: UploadOptions = {
      ...options,
      digestCache: options?.digestCache ?? new Map<string, string>(),
      throttle: options?.throttle ?? createThrottleCoordinator(),
      preflightToken: preflight.transferToken ?? options?.preflightToken,
    };
    let totalBytesAll = activeItems.reduce((acc, curr) => acc + getPlannedItemSize(curr, uploadOptions.e2ee), 0);

    // Fast path: Single small file (< 16MB)
    if (activeItems.length === 1 && getPlannedItemSize(activeItems[0], uploadOptions.e2ee) < LARGE_FILE_THRESHOLD) {
      let loadedBytes = 0;
      let effectiveTotalBytes = totalBytesAll;
      let preparedItem: TraversedFile | null = null;
      try {
        if (uploadOptions.e2ee && !isEncryptedPayloadFilename(activeItems[0].file.name)) {
          emitFileProgress(activeItems[0], 'encrypting', 0, 0);
          onProgress?.({
            percent: 0,
            currentFileName: `Encrypting ${activeItems[0].file.name}...`,
            fileIndex: 1,
            totalFiles: 1,
            speedMBs: 0,
            elapsedSecs: (performance.now() - startTime) / 1000,
          });
        }
        preparedItem = await prepareItemForUpload(activeItems[0], uploadOptions);
        effectiveTotalBytes = preparedItem.file.size || 0;
        emitFileProgress(activeItems[0], 'uploading', 0, 0, { size: effectiveTotalBytes });
        let singleThrottleAttempts = 0;
        while (true) {
          try {
            await uploadSmallBatch([preparedItem], sender, (loaded) => {
              loadedBytes = Math.min(effectiveTotalBytes, loaded);
              const percent = effectiveTotalBytes > 0 ? Math.min(99, Math.round((loadedBytes / effectiveTotalBytes) * 100)) : 50;
              emitFileProgress(activeItems[0], 'uploading', percent, loadedBytes, { size: effectiveTotalBytes });
              const elapsedSecs = (performance.now() - startTime) / 1000;
              const bytesPerSec = elapsedSecs > 0.05 ? loadedBytes / elapsedSecs : 0;
              const speedMBs = bytesPerSec > 0 ? parseFloat((bytesPerSec / (1024 * 1024)).toFixed(1)) : 0;
              const etaSecs = bytesPerSec > 0 && effectiveTotalBytes > loadedBytes
                ? (effectiveTotalBytes - loadedBytes) / bytesPerSec
                : undefined;
              onProgress?.({
                percent,
                currentFileName: activeItems[0].file.name,
                fileIndex: 1,
                totalFiles: 1,
                loadedBytes,
                totalBytes: effectiveTotalBytes,
                speedMBs,
                elapsedSecs,
                etaSecs,
              });
            }, uploadOptions);
            uploadOptions.digestCache?.delete(getFileDigestCacheKey(preparedItem));
            break;
          } catch (err) {
            if (!isThrottleHttpError(err) || signal?.aborted || isAbortError(err)) {
              throw err;
            }
            singleThrottleAttempts++;
            if (singleThrottleAttempts >= MAX_THROTTLE_RETRIES) {
              throw err;
            }
            await sleepForThrottleError(err, singleThrottleAttempts, uploadOptions);
          }
        }
      } catch (err) {
        const durationMs = Math.max(1, performance.now() - startTime);
        if (isAbortError(err) || signal?.aborted) {
          return {
            ok: false,
            status: isPauseAbort(signal, uploadOptions) ? 'paused' : 'cancelled',
            durationMs,
            totalBytes: 0,
            avgSpeedMBs: 0,
            uploadedCount: 0,
            failedItems: [...activeItems],
            failures: [],
          };
        }
        const message = err instanceof Error ? err.message : 'Upload failed';
        emitFileProgress(activeItems[0], 'failed', 0, 0, {
          size: effectiveTotalBytes,
          error: message,
        });
        return {
          ok: false,
          status: 'failed',
          durationMs,
          totalBytes: 0,
          avgSpeedMBs: 0,
          uploadedCount: 0,
          failedItems: [...activeItems],
          failures: [{ item: activeItems[0], error: message }],
          error: message,
        };
      } finally {
        preparedItem = null;
      }

      emitFileProgress(activeItems[0], 'completed', 100, effectiveTotalBytes, { size: effectiveTotalBytes });
      const durationMs = Math.max(1, performance.now() - startTime);
      const elapsedSecs = durationMs / 1000;
      const avgSpeedMBs = effectiveTotalBytes > 0 ? parseFloat((effectiveTotalBytes / (1024 * 1024 * elapsedSecs)).toFixed(1)) : 0;
      onProgress?.({
        percent: 100,
        currentFileName: 'Complete',
        fileIndex: 1,
        totalFiles: 1,
        speedMBs: avgSpeedMBs,
        elapsedSecs,
        etaSecs: 0,
      });
      return {
        ok: true,
        status: 'completed',
        durationMs,
        totalBytes: effectiveTotalBytes,
        avgSpeedMBs,
        uploadedCount: 1,
        failedItems: [],
        failures: [],
      };
    }

    // Partition files: large files stream chunked; small files are batched together
    const largeFiles: TraversedFile[] = [];
    const smallFiles: TraversedFile[] = [];

    for (const item of activeItems) {
      if (getPlannedItemSize(item, options?.e2ee) >= LARGE_FILE_THRESHOLD) {
        largeFiles.push(item);
      } else {
        smallFiles.push(item);
      }
    }

    // Group small files into efficient bundles.
    // When E2EE is enabled, pipeline 1 file per slot so the first file starts uploading immediately
    // after encrypting and encrypted buffers are released as soon as each upload completes.
    const batches: TraversedFile[][] = [];
    let currentBatch: TraversedFile[] = [];
    let currentBatchBytes = 0;

    const batchMaxFiles = options?.e2ee ? 1 : (isMobileUpload ? 80 : 200);
    const batchMaxBytes = isMobileUpload ? 32 * 1024 * 1024 : 100 * 1024 * 1024;
    for (const item of smallFiles) {
      const size = getPlannedItemSize(item, options?.e2ee);
      if (currentBatch.length >= batchMaxFiles || (currentBatchBytes + size > batchMaxBytes && currentBatch.length > 0)) {
        batches.push(currentBatch);
        currentBatch = [];
        currentBatchBytes = 0;
      }
      currentBatch.push(item);
      currentBatchBytes += size;
    }
    if (currentBatch.length > 0) {
      batches.push(currentBatch);
    }

    // Track progress atomically across all work items
    let cumulativeLoadedBytes = 0;
    let cumulativeResumedBytes = 0;
    let uploadedCount = 0;
    const failedItems: TraversedFile[] = [];
    const failures: UploadFailureItem[] = [];
    let firstFailure = '';
    const activeBytes = new Map<string, number>();
    const activeResumedBytes = new Map<string, number>();

    const updateProgress = (key: string, extraLoaded: number, label: string, index: number, resumedForKey?: number) => {
      if (signal?.aborted) return;
      activeBytes.set(key, extraLoaded);
      if (typeof resumedForKey === 'number') {
        activeResumedBytes.set(key, resumedForKey);
      }
      const totalSoFar = cumulativeLoadedBytes + Array.from(activeBytes.values()).reduce((sum, bytes) => sum + bytes, 0);
      const totalResumedSoFar = cumulativeResumedBytes + Array.from(activeResumedBytes.values()).reduce((sum, bytes) => sum + bytes, 0);
      const newlyTransferred = Math.max(0, totalSoFar - totalResumedSoFar);
      const percent = totalBytesAll > 0 ? Math.min(99, Math.round((totalSoFar / totalBytesAll) * 100)) : 50;
      const elapsedSecs = (performance.now() - startTime) / 1000;
      const bytesPerSec = elapsedSecs > 0.05 ? newlyTransferred / elapsedSecs : 0;
      const speedMBs = bytesPerSec > 0 ? parseFloat((bytesPerSec / (1024 * 1024)).toFixed(1)) : 0;
      const etaSecs = bytesPerSec > 0 && totalBytesAll > totalSoFar
        ? (totalBytesAll - totalSoFar) / bytesPerSec
        : undefined;

      onProgress?.({
        percent,
        currentFileName: label,
        fileIndex: index,
        totalFiles: items.length,
        loadedBytes: Math.min(totalBytesAll, totalSoFar),
        totalBytes: totalBytesAll,
        speedMBs,
        elapsedSecs,
        etaSecs,
      });
    };

    // 1. Process Large Files with Parallel Chunking
    if (largeFiles.length > 0 && !signal?.aborted) {
      const largeQueue = largeFiles.map((item) => ({ item }));
      let completedLargeCount = 0;

      const largeWorker = async (): Promise<void> => {
        while (largeQueue.length > 0 && !signal?.aborted) {
          const { item } = largeQueue.shift()!;
          const key = `large:${item.relativePath}`;
          const plannedSize = getPlannedItemSize(item, options?.e2ee);
          let actualSize = plannedSize;
          let preparedItem: TraversedFile | null = null;
          let abenc2Session: Abenc2EncryptionSession | undefined;
          const useStreamingAbenc2 = Boolean(
            options?.e2ee &&
              !isEncryptedPayloadFilename(item.file.name) &&
              !options.e2ee.encryptFile
          );
          try {
            if (useStreamingAbenc2) {
              emitFileProgress(item, 'encrypting', 0, 0, { size: plannedSize });
              updateProgress(key, 0, `Encrypting ${item.file.name}...`, completedLargeCount + 1);
              abenc2Session = await prepareAbenc2SessionForUpload(item, uploadOptions);
              actualSize = abenc2Session.totalEncryptedSize;
              if (actualSize !== plannedSize) {
                totalBytesAll += actualSize - plannedSize;
              }
              emitFileProgress(item, 'uploading', 0, 0, { size: actualSize });
              await uploadSingleFileChunked(item, sender, (loadedBytes, totalChunks, resumedBytes) => {
                const clampedLoaded = Math.min(actualSize, loadedBytes);
                const filePercent = actualSize > 0 ? Math.min(99, Math.round((clampedLoaded / actualSize) * 100)) : 50;
                emitFileProgress(item, 'uploading', filePercent, clampedLoaded, { size: actualSize });
                updateProgress(key, clampedLoaded, `${item.file.name} (${totalChunks} parallel chunks)`, completedLargeCount + 1, resumedBytes);
              }, uploadOptions, abenc2Session);
              uploadOptions.abenc2SessionCache?.delete(item.relativePath || item.file.name);
            } else {
              if (options?.e2ee && !isEncryptedPayloadFilename(item.file.name)) {
                emitFileProgress(item, 'encrypting', 0, 0, { size: plannedSize });
                updateProgress(key, 0, `Encrypting ${item.file.name}...`, completedLargeCount + 1);
              }
              preparedItem = await prepareItemForUpload(item, uploadOptions, true);
              actualSize = preparedItem.file.size || 0;
              if (actualSize !== plannedSize) {
                totalBytesAll += actualSize - plannedSize;
              }
              emitFileProgress(item, 'uploading', 0, 0, { size: actualSize });
              await uploadSingleFileChunked(preparedItem, sender, (loadedBytes, totalChunks, resumedBytes) => {
                const clampedLoaded = Math.min(actualSize, loadedBytes);
                const filePercent = actualSize > 0 ? Math.min(99, Math.round((clampedLoaded / actualSize) * 100)) : 50;
                emitFileProgress(item, 'uploading', filePercent, clampedLoaded, { size: actualSize });
                updateProgress(key, clampedLoaded, `${item.file.name} (${totalChunks} parallel chunks)`, completedLargeCount + 1, resumedBytes);
              }, uploadOptions);
              uploadOptions.preparedFilesCache?.delete(item.relativePath || item.file.name);
              uploadOptions.digestCache?.delete(getFileDigestCacheKey(preparedItem));
            }
          } catch (err) {
            activeBytes.delete(key);
            activeResumedBytes.delete(key);
            if (isAbortError(err) || signal?.aborted) {
              return;
            }
            console.warn(`Failed to upload ${item.file.name}, continuing rest of batch:`, err);
            const message = err instanceof Error ? err.message : 'Upload failed';
            emitFileProgress(item, 'failed', 0, 0, { size: actualSize, error: message });
            failedItems.push(item);
            failures.push({ item, error: message });
            if (!firstFailure) firstFailure = message;
            completedLargeCount++;
            continue;
          } finally {
            preparedItem = null;
          }
          emitFileProgress(item, 'completed', 100, actualSize, { size: actualSize });
          cumulativeLoadedBytes += actualSize;
          cumulativeResumedBytes += activeResumedBytes.get(key) || 0;
          uploadedCount++;
          activeBytes.delete(key);
          activeResumedBytes.delete(key);
          completedLargeCount++;
          updateProgress(key, 0, item.file.name, completedLargeCount);
          activeBytes.delete(key);
        }
      };

      const largeWorkerCount = Math.min(MAX_CONCURRENT_LARGE_FILES, largeFiles.length);
      const largeWorkers: Promise<void>[] = [];
      for (let w = 0; w < largeWorkerCount; w++) {
        largeWorkers.push(largeWorker());
      }
      await Promise.all(largeWorkers);
    }

    // 2. Process Small File Batches in Parallel with Retry & Per-File Bisection Guards
    if (batches.length > 0 && !signal?.aborted) {
      let nextBatchId = batches.length;
      const batchQueue = batches.map((b, idx) => ({ batch: b, id: idx }));
      const batchWorker = async (): Promise<void> => {
        while (batchQueue.length > 0 && !signal?.aborted) {
          const { batch, id } = batchQueue.shift()!;
          const plannedBatchSize = batch.reduce((acc, curr) => acc + getPlannedItemSize(curr, options?.e2ee), 0);
          let actualBatchSize = plannedBatchSize;
          const key = `batch:${id}`;
          let batchLoaded = 0;
          let preparedBatch: TraversedFile[] | null = null;

          try {
            if (options?.e2ee) {
              const displayName = batch.length === 1 ? batch[0].file.name : `Batch ${id + 1} (${batch.length} files)`;
              if (batch.some((item) => !isEncryptedPayloadFilename(item.file.name))) {
                updateProgress(key, 0, `Encrypting ${displayName}...`, largeFiles.length + id + 1);
              }
              const nextBatch: TraversedFile[] = [];
              for (const item of batch) {
                if (!isEncryptedPayloadFilename(item.file.name)) {
                  emitFileProgress(item, 'encrypting', 0, 0);
                }
                nextBatch.push(await prepareItemForUpload(item, uploadOptions));
              }
              preparedBatch = nextBatch;
              actualBatchSize = preparedBatch.reduce((acc, curr) => acc + (curr.file.size || 0), 0);
              if (actualBatchSize !== plannedBatchSize) {
                totalBytesAll += actualBatchSize - plannedBatchSize;
              }
            } else {
              preparedBatch = batch;
            }
          } catch (err) {
            activeBytes.delete(key);
            if (isAbortError(err) || signal?.aborted) {
              return;
            }
            const encErrorMessage = err instanceof Error ? err.message : 'Client-side encryption failed';
            if (!firstFailure) firstFailure = encErrorMessage;
            for (const item of batch) {
              emitFileProgress(item, 'failed', 0, 0, { error: encErrorMessage });
              failedItems.push(item);
              failures.push({ item, error: encErrorMessage });
            }
            continue;
          }

          const batchItemSizes = preparedBatch.map((entry) => entry.file.size || 0);
          for (let i = 0; i < batch.length; i++) {
            emitFileProgress(batch[i], 'uploading', 0, 0, { size: batchItemSizes[i] });
          }

          let batchAttempts = 0;
          let batchThrottleAttempts = 0;
          let uploaded = false;
          let batchErrorMessage = 'Batch upload failed';
          let lastError: unknown = null;
          try {
            while (!signal?.aborted) {
              try {
                await uploadSmallBatch(preparedBatch, sender, (loaded) => {
                  batchLoaded = loaded;
                  const clampedBatchLoaded = Math.min(actualBatchSize, batchLoaded);
                  const batchRatio = actualBatchSize > 0 ? clampedBatchLoaded / actualBatchSize : 0.5;
                  const filePercent = Math.min(99, Math.round(batchRatio * 100));
                  for (let i = 0; i < batch.length; i++) {
                    const itemSize = batchItemSizes[i];
                    const itemLoaded = Math.min(itemSize, Math.round(itemSize * batchRatio));
                    emitFileProgress(batch[i], 'uploading', filePercent, itemLoaded, { size: itemSize });
                  }
                  const display = batch.length === 1 ? batch[0].file.name : `Batch (${batch.length} files)`;
                  updateProgress(
                    key,
                    clampedBatchLoaded,
                    display,
                    Math.min(items.length, largeFiles.length + uploadedCount + 1),
                  );
                }, uploadOptions);
                uploaded = true;
                for (const item of preparedBatch) {
                  uploadOptions.digestCache?.delete(getFileDigestCacheKey(item));
                }
                break;
              } catch (err) {
                activeBytes.delete(key);
                if (isAbortError(err) || signal?.aborted) {
                  return;
                }
                lastError = err;
                batchErrorMessage = err instanceof Error ? err.message : 'Batch upload failed';
                if (isThrottleHttpError(err)) {
                  batchThrottleAttempts++;
                  console.warn(`Batch ${id + 1} rate-limited (retry ${batchThrottleAttempts}/${MAX_THROTTLE_RETRIES}):`, err);
                  if (batchThrottleAttempts >= MAX_THROTTLE_RETRIES) {
                    if (!firstFailure) firstFailure = batchErrorMessage;
                    console.error(`Batch ${id + 1} failed after rate-limit retries, continuing next batch:`, err);
                    break;
                  }
                  try {
                    await sleepForThrottleError(err, batchThrottleAttempts, uploadOptions);
                  } catch {
                    return;
                  }
                  continue;
                }
                batchAttempts++;
                console.warn(`Batch ${id + 1} attempt ${batchAttempts} failed:`, err);
                if (!isRetryableUploadError(err) || batchAttempts >= 3) {
                  if (batch.length > 1 && isBatchBisectableError(err)) {
                    break;
                  }
                  if (!firstFailure) firstFailure = batchErrorMessage;
                  console.error(`Batch ${id + 1} failed, continuing next batch:`, err);
                  break;
                }
                try {
                  await sleepWithSignal(1200, signal);
                } catch {
                  return;
                }
              }
            }
          } finally {
            preparedBatch = null;
          }

          if (signal?.aborted) return;

          if (!uploaded) {
            if (batch.length > 1 && isBatchBisectableError(lastError)) {
              for (let i = 0; i < batch.length; i++) {
                emitFileProgress(batch[i], 'queued', 0, 0, { size: batchItemSizes[i] });
              }
              const mid = Math.ceil(batch.length / 2);
              const firstHalf = batch.slice(0, mid);
              const secondHalf = batch.slice(mid);
              batchQueue.push(
                { batch: firstHalf, id: nextBatchId++ },
                { batch: secondHalf, id: nextBatchId++ },
              );
              continue;
            }
            if (!firstFailure) firstFailure = batchErrorMessage;
            for (let i = 0; i < batch.length; i++) {
              emitFileProgress(batch[i], 'failed', 0, 0, {
                size: batchItemSizes[i],
                error: batchErrorMessage,
              });
              failedItems.push(batch[i]);
              failures.push({ item: batch[i], error: batchErrorMessage });
            }
            continue;
          }
          for (let i = 0; i < batch.length; i++) {
            emitFileProgress(batch[i], 'completed', 100, batchItemSizes[i], { size: batchItemSizes[i] });
          }
          cumulativeLoadedBytes += actualBatchSize;
          uploadedCount += batch.length;
          activeBytes.delete(key);
          updateProgress(
            key,
            0,
            batch.length === 1 ? batch[0].file.name : `Uploaded ${batch.length} files`,
            Math.min(items.length, largeFiles.length + uploadedCount),
          );
          activeBytes.delete(key);
        }
      };

      const workerCount = Math.min(MAX_CONCURRENT_BATCHES, batches.length);
      const workers: Promise<void>[] = [];
      for (let w = 0; w < workerCount; w++) {
        workers.push(batchWorker());
      }
      await Promise.all(workers);
    }

    const durationMs = Math.max(1, performance.now() - startTime);
    const elapsedSecs = durationMs / 1000;
    const avgSpeedMBs = cumulativeLoadedBytes > 0
      ? parseFloat((cumulativeLoadedBytes / (1024 * 1024 * elapsedSecs)).toFixed(1))
      : 0;

    if (signal?.aborted) {
      return {
        ok: false,
        status: isPauseAbort(signal, uploadOptions) ? 'paused' : 'cancelled',
        durationMs,
        totalBytes: cumulativeLoadedBytes,
        avgSpeedMBs,
        uploadedCount,
        failedItems: failedItems.length > 0 ? failedItems : [...items],
        failures,
      };
    }

    if (failedItems.length > 0) {
      const names = failedItems.slice(0, 3).map((item) => item.relativePath || item.file.name).join(', ');
      const status: UploadOutcomeStatus = uploadedCount > 0 ? 'partial' : 'failed';
      const summaryError = uploadedCount > 0
        ? `${failedItems.length} of ${items.length} file(s) failed (${names}${failedItems.length > 3 ? ', …' : ''})${firstFailure ? `: ${firstFailure}` : ''}`
        : `Failed to upload ${failedItems.length} file(s) (${names}${failedItems.length > 3 ? ', …' : ''})${firstFailure ? `: ${firstFailure}` : ''}`;

      return {
        ok: false,
        status,
        durationMs,
        totalBytes: cumulativeLoadedBytes,
        avgSpeedMBs,
        uploadedCount,
        failedItems,
        failures,
        error: summaryError,
      };
    }

    onProgress?.({
      percent: 100,
      currentFileName: 'Complete',
      fileIndex: items.length,
      totalFiles: items.length,
      speedMBs: avgSpeedMBs,
      elapsedSecs,
      etaSecs: 0,
    });

    return {
      ok: true,
      status: 'completed',
      durationMs,
      totalBytes: totalBytesAll,
      avgSpeedMBs,
      uploadedCount: items.length,
      failedItems: [],
      failures: [],
    };
    } finally {
      flushFileProgress();
    }
  });
}
