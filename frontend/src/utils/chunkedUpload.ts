import { serverUrl } from './serverUrl';
import type { TraversedFile } from './folderUpload';
import { withTransferGuard } from './transferGuard';
import { getAuthHeaders } from './device';
import {
  type AsyncSemaphore,
  createAbortError,
  getSharedTransferSocketSemaphore,
  isAbortError,
  sleepWithSignal,
} from './download';

export interface UploadProgressInfo {
  percent: number;
  currentFileName: string;
  fileIndex: number;
  totalFiles: number;
  speedMBs?: number;
  elapsedSecs?: number;
  etaSecs?: number;
}

export type UploadOutcomeStatus = 'completed' | 'partial' | 'failed' | 'cancelled';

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
const LARGE_FILE_THRESHOLD = 16 * 1024 * 1024; // 16MB - switch to chunked streaming
const MAX_CONCURRENT_BATCHES = isMobileUpload ? 3 : 4;
const MAX_CONCURRENT_LARGE_FILES = isMobileUpload ? 2 : 2;
const UPLOAD_IDLE_TIMEOUT_MS = 60000;

class UploadHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'UploadHttpError';
    this.status = status;
  }
}

function uploadError(xhr: XMLHttpRequest, fallback: string): UploadHttpError {
  let detail = '';
  try { detail = JSON.parse(xhr.responseText)?.error || ''; } catch {}
  return new UploadHttpError(xhr.status, detail || `${fallback} (HTTP ${xhr.status})`);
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

function watchUploadActivity(
  xhr: XMLHttpRequest,
  reject: (error: Error) => void,
  signal?: AbortSignal
): { markActivity: () => void; cleanup: () => void } {
  let timer: ReturnType<typeof setTimeout>;
  const clear = () => clearTimeout(timer);
  const reset = () => {
    clear();
    if (signal?.aborted) return;
    timer = setTimeout(() => {
      xhr.abort();
      reject(new Error('Upload stopped responding for 60 seconds'));
    }, UPLOAD_IDLE_TIMEOUT_MS);
  };
  xhr.addEventListener('loadend', clear);
  reset();
  return { markActivity: reset, cleanup: clear };
}

export interface UploadOptions {
  recipients?: string[];
  maxDownloads?: number;
  expiresMinutes?: number;
  signal?: AbortSignal;
  socketSemaphore?: AsyncSemaphore;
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
  options?: UploadOptions
): Promise<any> {
  const signal = options?.signal;
  const socketSemaphore = options?.socketSemaphore ?? getSharedTransferSocketSemaphore();
  const start = chunkIndex * chunkSize;
  const end = Math.min(file.size, start + chunkSize);
  const chunkBlob = file.slice(start, end);

  let attempts = 0;

  const tryOnce = async (): Promise<any> => {
    if (signal?.aborted) throw createAbortError();
    await socketSemaphore.acquire(signal);
    try {
      if (signal?.aborted) throw createAbortError();
      return await new Promise<any>((resolve, reject) => {
        attempts++;
        const formData = new FormData();
        formData.append('fileId', fileId);
        formData.append('chunkIndex', String(chunkIndex));
        formData.append('totalChunks', String(totalChunks));
        formData.append('chunkSize', String(chunkSize));
        formData.append('filename', file.name);
        formData.append('relativePath', relativePath);
        formData.append('sender', sender);
        formData.append('fileSize', String(file.size));
        appendUploadOptions(formData, options);
        formData.append('chunk', chunkBlob, file.name);

        const xhr = new XMLHttpRequest();
        let settled = false;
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

        xhr.open('POST', serverUrl('/api/upload-parallel'));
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
            onChunkProgress(Math.min(chunkBlob.size, e.loaded));
          }
        };

        xhr.onload = () => {
          if (signal?.aborted) {
            done(() => reject(createAbortError()));
            return;
          }
          if (xhr.status >= 200 && xhr.status < 300) {
            try {
              done(() => resolve(JSON.parse(xhr.responseText)));
            } catch {
              done(() => resolve({ success: true }));
            }
          } else {
            done(() => reject(uploadError(xhr, 'Chunk upload failed')));
          }
        };

        xhr.onabort = () => done(() => reject(createAbortError()));
        xhr.onerror = () => done(() => reject(new Error('Network error during chunk upload')));
        xhr.ontimeout = () => done(() => reject(new Error('Chunk upload timed out')));

        Object.entries(getAuthHeaders()).forEach(([key, val]) => {
          xhr.setRequestHeader(key, val);
        });

        xhr.send(formData);
      });
    } finally {
      socketSemaphore.release();
    }
  };

  const attempt = async (): Promise<any> => {
    try {
      return await tryOnce();
    } catch (err) {
      onChunkProgress(0);
      if (isAbortError(err) || signal?.aborted) {
        throw createAbortError();
      }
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

function generateTransferFileId(): string {
  if (typeof crypto !== 'undefined') {
    if (typeof crypto.randomUUID === 'function') {
      return `chunk_${crypto.randomUUID()}`;
    }
    if (typeof crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
      return `chunk_${hex}`;
    }
  }
  return `chunk_${Date.now()}_${Math.random().toString(36).substring(2, 11)}`;
}

/**
 * Uploads a single large file using adaptive chunk sizing and a concurrent worker pool.
 */
async function uploadSingleFileChunked(
  item: TraversedFile,
  sender: string,
  onChunkProgress: (totalLoadedBytes: number, totalChunks: number) => void,
  options?: UploadOptions
): Promise<any> {
  const signal = options?.signal;
  if (signal?.aborted) throw createAbortError();

  const file = item.file;
  const chunkSize = getOptimalChunkSize(file.size);
  const totalChunks = Math.max(1, Math.ceil(file.size / chunkSize));
  const fileId = generateTransferFileId();

  const chunkLoaded = new Float64Array(totalChunks);
  let loadedBytes = 0;
  let cursor = 0;
  let completedResponse: any = null;
  let abortedNotified = false;

  const notifyAbortOnce = () => {
    if (abortedNotified) return;
    abortedNotified = true;
    void notifyServerAbortChunkedUpload(fileId);
  };

  const onAbort = () => {
    notifyAbortOnce();
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  const worker = async (): Promise<void> => {
    while (cursor < totalChunks) {
      if (signal?.aborted) throw createAbortError();
      const idx = cursor++;
      const res = await uploadOneChunk(
        file,
        item.relativePath || file.name,
        sender,
        fileId,
        idx,
        totalChunks,
        chunkSize,
        (loaded) => {
          loadedBytes += loaded - chunkLoaded[idx];
          chunkLoaded[idx] = loaded;
          onChunkProgress(loadedBytes, totalChunks);
        },
        options
      );
      const thisChunkSize = Math.min(chunkSize, file.size - idx * chunkSize);
      loadedBytes += thisChunkSize - chunkLoaded[idx];
      chunkLoaded[idx] = thisChunkSize;
      if (res?.completed === true) completedResponse = res;
    }
  };

  try {
    const workerCount = Math.min(MAX_PARALLEL_CHUNKS, totalChunks);
    const workers: Promise<void>[] = [];
    for (let w = 0; w < workerCount; w++) {
      workers.push(worker());
    }
    const workerResults = await Promise.allSettled(workers);
    const failedWorker = workerResults.find((result) => result.status === 'rejected');
    if (failedWorker?.status === 'rejected') {
      if (isAbortError(failedWorker.reason) || signal?.aborted) {
        notifyAbortOnce();
        throw createAbortError();
      }
      throw failedWorker.reason;
    }

    if (signal?.aborted) {
      notifyAbortOnce();
      throw createAbortError();
    }

    if (!completedResponse) throw new Error(`Server did not confirm completion of ${file.name}`);
    if (completedResponse.file?.size !== file.size) {
      throw new Error(`Server received an unexpected size for ${file.name}. Expected ${file.size} bytes.`);
    }
    return completedResponse;
  } finally {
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
  const socketSemaphore = options?.socketSemaphore ?? getSharedTransferSocketSemaphore();

  if (signal?.aborted) throw createAbortError();
  await socketSemaphore.acquire(signal);

  try {
    if (signal?.aborted) throw createAbortError();
    await new Promise<void>((resolve, reject) => {
      const formData = new FormData();
      const paths = batch.map((item) => item.relativePath);
      formData.append('paths', JSON.stringify(paths));
      formData.append('sender', sender);
      appendUploadOptions(formData, options);
      batch.forEach(({ file, relativePath }) => {
        formData.append('files', file, relativePath);
      });

      const xhr = new XMLHttpRequest();
      let settled = false;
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

      xhr.open('POST', serverUrl('/api/upload'));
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
          onProgress(e.loaded);
        }
      };

      xhr.onload = () => {
        if (signal?.aborted) {
          done(() => reject(createAbortError()));
          return;
        }
        if (xhr.status >= 200 && xhr.status < 300) {
          done(() => resolve());
        } else {
          done(() => reject(uploadError(xhr, 'Batch upload failed')));
        }
      };

      xhr.onabort = () => done(() => reject(createAbortError()));
      xhr.onerror = () => done(() => reject(new Error('Network error during batch upload')));
      xhr.ontimeout = () => done(() => reject(new Error('Batch upload timed out')));

      Object.entries(getAuthHeaders()).forEach(([key, val]) => {
        xhr.setRequestHeader(key, val);
      });

      xhr.send(formData);
    });
  } finally {
    socketSemaphore.release();
  }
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
      status: 'cancelled',
      durationMs: 0,
      totalBytes: 0,
      avgSpeedMBs: 0,
      uploadedCount: 0,
      failedItems: [...items],
      failures: [],
    };
  }

  return withTransferGuard(async () => {
    const totalBytesAll = items.reduce((acc, curr) => acc + (curr.file.size || 0), 0);
    const startTime = performance.now();

    // Fast path: Single small file (< 16MB)
    if (items.length === 1 && items[0].file.size < LARGE_FILE_THRESHOLD) {
      let loadedBytes = 0;
      try {
        await uploadSmallBatch(items, sender, (loaded) => {
          loadedBytes = loaded;
          const percent = totalBytesAll > 0 ? Math.min(99, Math.round((loadedBytes / totalBytesAll) * 100)) : 50;
          const elapsedSecs = (performance.now() - startTime) / 1000;
          const bytesPerSec = elapsedSecs > 0.05 ? loadedBytes / elapsedSecs : 0;
          const speedMBs = bytesPerSec > 0 ? parseFloat((bytesPerSec / (1024 * 1024)).toFixed(1)) : 0;
          const etaSecs = bytesPerSec > 0 && totalBytesAll > loadedBytes
            ? (totalBytesAll - loadedBytes) / bytesPerSec
            : undefined;
          onProgress?.({
            percent,
            currentFileName: items[0].file.name,
            fileIndex: 1,
            totalFiles: 1,
            speedMBs,
            elapsedSecs,
            etaSecs,
          });
        }, options);
      } catch (err) {
        const durationMs = Math.max(1, performance.now() - startTime);
        if (isAbortError(err) || signal?.aborted) {
          return {
            ok: false,
            status: 'cancelled',
            durationMs,
            totalBytes: 0,
            avgSpeedMBs: 0,
            uploadedCount: 0,
            failedItems: [...items],
            failures: [],
          };
        }
        const message = err instanceof Error ? err.message : 'Upload failed';
        return {
          ok: false,
          status: 'failed',
          durationMs,
          totalBytes: 0,
          avgSpeedMBs: 0,
          uploadedCount: 0,
          failedItems: [...items],
          failures: [{ item: items[0], error: message }],
          error: message,
        };
      }

      const durationMs = Math.max(1, performance.now() - startTime);
      const elapsedSecs = durationMs / 1000;
      const avgSpeedMBs = totalBytesAll > 0 ? parseFloat((totalBytesAll / (1024 * 1024 * elapsedSecs)).toFixed(1)) : 0;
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
        totalBytes: totalBytesAll,
        avgSpeedMBs,
        uploadedCount: 1,
        failedItems: [],
        failures: [],
      };
    }

    // Partition files: large files stream chunked; small files are batched together
    const largeFiles: TraversedFile[] = [];
    const smallFiles: TraversedFile[] = [];

    for (const item of items) {
      if (item.file.size >= LARGE_FILE_THRESHOLD) {
        largeFiles.push(item);
      } else {
        smallFiles.push(item);
      }
    }

    // Group small files into efficient bundles
    const batches: TraversedFile[][] = [];
    let currentBatch: TraversedFile[] = [];
    let currentBatchBytes = 0;

    const batchMaxFiles = isMobileUpload ? 80 : 200;
    const batchMaxBytes = isMobileUpload ? 32 * 1024 * 1024 : 100 * 1024 * 1024;
    for (const item of smallFiles) {
      const size = item.file.size || 0;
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
    let uploadedCount = 0;
    const failedItems: TraversedFile[] = [];
    const failures: UploadFailureItem[] = [];
    let firstFailure = '';
    const activeBytes = new Map<string, number>();

    const updateProgress = (key: string, extraLoaded: number, label: string, index: number) => {
      if (signal?.aborted) return;
      activeBytes.set(key, extraLoaded);
      const totalSoFar = cumulativeLoadedBytes + Array.from(activeBytes.values()).reduce((sum, bytes) => sum + bytes, 0);
      const percent = totalBytesAll > 0 ? Math.min(99, Math.round((totalSoFar / totalBytesAll) * 100)) : 50;
      const elapsedSecs = (performance.now() - startTime) / 1000;
      const bytesPerSec = elapsedSecs > 0.05 ? totalSoFar / elapsedSecs : 0;
      const speedMBs = bytesPerSec > 0 ? parseFloat((bytesPerSec / (1024 * 1024)).toFixed(1)) : 0;
      const etaSecs = bytesPerSec > 0 && totalBytesAll > totalSoFar
        ? (totalBytesAll - totalSoFar) / bytesPerSec
        : undefined;

      onProgress?.({
        percent,
        currentFileName: label,
        fileIndex: index,
        totalFiles: items.length,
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
          try {
            await uploadSingleFileChunked(item, sender, (loadedBytes, totalChunks) => {
              updateProgress(key, Math.min(item.file.size, loadedBytes), `${item.file.name} (${totalChunks} parallel chunks)`, completedLargeCount + 1);
            }, options);
          } catch (err) {
            activeBytes.delete(key);
            if (isAbortError(err) || signal?.aborted) {
              return;
            }
            console.warn(`Failed to upload ${item.file.name}, continuing rest of batch:`, err);
            const message = err instanceof Error ? err.message : 'Upload failed';
            failedItems.push(item);
            failures.push({ item, error: message });
            if (!firstFailure) firstFailure = message;
            completedLargeCount++;
            continue;
          }
          cumulativeLoadedBytes += (item.file.size || 0);
          uploadedCount++;
          activeBytes.delete(key);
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
          const batchSize = batch.reduce((acc, curr) => acc + (curr.file.size || 0), 0);
          const key = `batch:${id}`;
          let batchLoaded = 0;

          let batchAttempts = 0;
          let uploaded = false;
          let batchErrorMessage = 'Batch upload failed';
          let lastError: unknown = null;
          while (batchAttempts < 3 && !signal?.aborted) {
            try {
              batchAttempts++;
              await uploadSmallBatch(batch, sender, (loaded) => {
                batchLoaded = loaded;
                const display = batch.length === 1 ? batch[0].file.name : `Batch (${batch.length} files)`;
                updateProgress(
                  key,
                  Math.min(batchSize, batchLoaded),
                  display,
                  Math.min(items.length, largeFiles.length + uploadedCount + 1),
                );
              }, options);
              uploaded = true;
              break;
            } catch (err) {
              activeBytes.delete(key);
              if (isAbortError(err) || signal?.aborted) {
                return;
              }
              lastError = err;
              batchErrorMessage = err instanceof Error ? err.message : 'Batch upload failed';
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

          if (signal?.aborted) return;

          if (!uploaded) {
            if (batch.length > 1 && isBatchBisectableError(lastError)) {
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
            for (const item of batch) {
              failedItems.push(item);
              failures.push({ item, error: batchErrorMessage });
            }
            continue;
          }
          cumulativeLoadedBytes += batchSize;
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
        status: 'cancelled',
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
  });
}
