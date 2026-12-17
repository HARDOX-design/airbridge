import { serverUrl } from './serverUrl';
import type { TraversedFile } from './folderUpload';
import { withTransferGuard } from './transferGuard';

export interface UploadProgressInfo {
  percent: number;
  currentFileName: string;
  fileIndex: number;
  totalFiles: number;
  speedMBs?: number;
  elapsedSecs?: number;
  etaSecs?: number;
}

export interface UploadResult {
  ok: boolean;
  durationMs: number;
  totalBytes: number;
  avgSpeedMBs: number;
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

const MAX_PARALLEL_CHUNKS = isMobileUpload ? 3 : 6;
const LARGE_FILE_THRESHOLD = 16 * 1024 * 1024; // 16MB - switch to chunked streaming
const MAX_CONCURRENT_BATCHES = isMobileUpload ? 4 : 8;
const MAX_CONCURRENT_LARGE_FILES = isMobileUpload ? 2 : 3;
const UPLOAD_IDLE_TIMEOUT_MS = 60000;

class UploadHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

function uploadError(xhr: XMLHttpRequest, fallback: string): UploadHttpError {
  let detail = '';
  try { detail = JSON.parse(xhr.responseText)?.error || ''; } catch {}
  return new UploadHttpError(xhr.status, detail || `${fallback} (HTTP ${xhr.status})`);
}

function isRetryableUploadError(err: unknown): boolean {
  return !(err instanceof UploadHttpError) || err.status === 408 || err.status === 429 || err.status >= 500;
}

function watchUploadActivity(xhr: XMLHttpRequest, reject: (error: Error) => void): () => void {
  let timer: ReturnType<typeof setTimeout>;
  const reset = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      xhr.abort();
      reject(new Error('Upload stopped responding for 60 seconds'));
    }, UPLOAD_IDLE_TIMEOUT_MS);
  };
  xhr.addEventListener('loadend', () => clearTimeout(timer));
  reset();
  return reset;
}

import { getAuthHeaders } from './device';

export interface UploadOptions {
  recipients?: string[];
  maxDownloads?: number;
  expiresMinutes?: number;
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
 * Uploads a single chunk via XHR with automatic retry logic.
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
  const start = chunkIndex * chunkSize;
  const end = Math.min(file.size, start + chunkSize);
  const chunkBlob = file.slice(start, end);

  let attempts = 0;

  const tryOnce = (): Promise<any> =>
    new Promise<any>((resolve, reject) => {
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
      xhr.open('POST', serverUrl('/api/upload-parallel'));
      const markActivity = watchUploadActivity(xhr, reject);

      xhr.upload.onprogress = (e) => {
        markActivity();
        if (e.lengthComputable) {
          onChunkProgress(Math.min(chunkBlob.size, e.loaded));
        }
      };

      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          try {
            resolve(JSON.parse(xhr.responseText));
          } catch {
            resolve({ success: true });
          }
        } else {
          reject(uploadError(xhr, 'Chunk upload failed'));
        }
      };

      xhr.onerror = () => reject(new Error('Network error during chunk upload'));
      xhr.ontimeout = () => reject(new Error('Chunk upload timed out'));

      Object.entries(getAuthHeaders()).forEach(([key, val]) => {
        xhr.setRequestHeader(key, val);
      });

      xhr.send(formData);
    });

  const attempt = async (): Promise<any> => {
    try {
      return await tryOnce();
    } catch (err) {
      onChunkProgress(0);
      console.warn(`Retry chunk ${chunkIndex + 1}/${totalChunks} (attempt ${attempts}):`, err);
      if (!isRetryableUploadError(err)) throw err;
      if (attempts >= 3) {
        throw new Error(`Failed to upload ${file.name} at chunk ${chunkIndex + 1}/${totalChunks}: ${err instanceof Error ? err.message : 'network error'}`);
      }
      await new Promise((r) => setTimeout(r, Math.min(3000, 200 * Math.pow(1.4, attempts))));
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
  const file = item.file;
  const chunkSize = getOptimalChunkSize(file.size);
  const totalChunks = Math.max(1, Math.ceil(file.size / chunkSize));
  const fileId = generateTransferFileId();

  const chunkLoaded = new Float64Array(totalChunks);
  let loadedBytes = 0;
  let cursor = 0;
  let completedResponse: any = null;

  const worker = async (): Promise<void> => {
    while (cursor < totalChunks) {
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

  const workerCount = Math.min(MAX_PARALLEL_CHUNKS, totalChunks);
  const workers: Promise<void>[] = [];
  for (let w = 0; w < workerCount; w++) {
    workers.push(worker());
  }
  const workerResults = await Promise.allSettled(workers);
  const failedWorker = workerResults.find((result) => result.status === 'rejected');
  if (failedWorker?.status === 'rejected') throw failedWorker.reason;

  if (!completedResponse) throw new Error(`Server did not confirm completion of ${file.name}`);
  if (completedResponse.file?.size !== file.size) {
    throw new Error(`Server received an unexpected size for ${file.name}. Expected ${file.size} bytes.`);
  }
  return completedResponse;
}

/**
 * Uploads a batch of small/medium files in a single fast multipart POST.
 */
function uploadSmallBatch(
  batch: TraversedFile[],
  sender: string,
  onProgress: (loaded: number) => void,
  options?: UploadOptions
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const formData = new FormData();
    const paths = batch.map((item) => item.relativePath);
    formData.append('paths', JSON.stringify(paths));
    formData.append('sender', sender);
    appendUploadOptions(formData, options);
    batch.forEach(({ file, relativePath }) => {
      formData.append('files', file, relativePath);
    });

    const xhr = new XMLHttpRequest();
    xhr.open('POST', serverUrl('/api/upload'));
    const markActivity = watchUploadActivity(xhr, reject);

    xhr.upload.onprogress = (e) => {
      markActivity();
      if (e.lengthComputable) {
        onProgress(e.loaded);
      }
    };

    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve();
      } else {
        reject(uploadError(xhr, 'Batch upload failed'));
      }
    };

    xhr.onerror = () => reject(new Error('Network error during batch upload'));
    xhr.ontimeout = () => reject(new Error('Batch upload timed out'));

    Object.entries(getAuthHeaders()).forEach(([key, val]) => {
      xhr.setRequestHeader(key, val);
    });

    xhr.send(formData);
  });
}

/**
 * High-End Parallel Multi-File Uploader.
 * - Massive files (>= 16MB) use adaptive 8-32MB parallel chunk streaming.
 * - Small/medium files are batched and uploaded concurrently across multiple workers.
 * - Zero CPU thrashing, zero unnecessary disk reads, saturates full Wi-Fi bandwidth.
 */
export async function uploadFilesSmartly(
  items: TraversedFile[],
  sender: string,
  onProgress: (info: UploadProgressInfo) => void,
  options?: UploadOptions
): Promise<UploadResult> {
  if (!items || items.length === 0) {
    return { ok: false, durationMs: 0, totalBytes: 0, avgSpeedMBs: 0 };
  }

  return withTransferGuard(async () => {
  const totalBytesAll = items.reduce((acc, curr) => acc + (curr.file.size || 0), 0);
  const startTime = performance.now();

  // Fast path: Single small file (< 16MB)
  if (items.length === 1 && items[0].file.size < LARGE_FILE_THRESHOLD) {
    let loadedBytes = 0;
    await uploadSmallBatch(items, sender, (loaded) => {
      loadedBytes = loaded;
      const percent = totalBytesAll > 0 ? Math.min(99, Math.round((loadedBytes / totalBytesAll) * 100)) : 50;
      const elapsedSecs = (performance.now() - startTime) / 1000;
      const bytesPerSec = elapsedSecs > 0.05 ? loadedBytes / elapsedSecs : 0;
      const speedMBs = bytesPerSec > 0 ? parseFloat((bytesPerSec / (1024 * 1024)).toFixed(1)) : 0;
      const etaSecs = bytesPerSec > 0 && totalBytesAll > loadedBytes
        ? (totalBytesAll - loadedBytes) / bytesPerSec
        : undefined;
      onProgress({
        percent,
        currentFileName: items[0].file.name,
        fileIndex: 1,
        totalFiles: 1,
        speedMBs,
        elapsedSecs,
        etaSecs,
      });
    }, options);

    const durationMs = Math.max(1, performance.now() - startTime);
    const elapsedSecs = durationMs / 1000;
    const avgSpeedMBs = totalBytesAll > 0 ? parseFloat((totalBytesAll / (1024 * 1024 * elapsedSecs)).toFixed(1)) : 0;
    onProgress({
      percent: 100,
      currentFileName: 'Complete',
      fileIndex: 1,
      totalFiles: 1,
      speedMBs: avgSpeedMBs,
      elapsedSecs,
      etaSecs: 0,
    });
    return { ok: true, durationMs, totalBytes: totalBytesAll, avgSpeedMBs };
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

  // Group small files into efficient bundles (up to 200 files or 100MB total per bundle for LAN speed)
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
  const failedFiles: string[] = [];
  let firstFailure = '';
  const activeBytes = new Map<string, number>();

  const updateProgress = (key: string, extraLoaded: number, label: string, index: number) => {
    activeBytes.set(key, extraLoaded);
    const totalSoFar = cumulativeLoadedBytes + Array.from(activeBytes.values()).reduce((sum, bytes) => sum + bytes, 0);
    const percent = totalBytesAll > 0 ? Math.min(99, Math.round((totalSoFar / totalBytesAll) * 100)) : 50;
    const elapsedSecs = (performance.now() - startTime) / 1000;
    const bytesPerSec = elapsedSecs > 0.05 ? totalSoFar / elapsedSecs : 0;
    const speedMBs = bytesPerSec > 0 ? parseFloat((bytesPerSec / (1024 * 1024)).toFixed(1)) : 0;
    const etaSecs = bytesPerSec > 0 && totalBytesAll > totalSoFar
      ? (totalBytesAll - totalSoFar) / bytesPerSec
      : undefined;

    onProgress({
      percent,
      currentFileName: label,
      fileIndex: index,
      totalFiles: items.length,
      speedMBs,
      elapsedSecs,
      etaSecs,
    });
  };

  // 1. Process Large Files with Parallel Chunking (pipeline multiple large files simultaneously)
  if (largeFiles.length > 0) {
    const largeQueue = largeFiles.map((item) => ({ item }));
    let completedLargeCount = 0;

    const largeWorker = async (): Promise<void> => {
      while (largeQueue.length > 0) {
        const { item } = largeQueue.shift()!;
        const key = `large:${item.relativePath}`;
        try {
          await uploadSingleFileChunked(item, sender, (loadedBytes, totalChunks) => {
            updateProgress(key, Math.min(item.file.size, loadedBytes), `${item.file.name} (${totalChunks} parallel chunks)`, completedLargeCount + 1);
          }, options);
        } catch (err) {
          console.warn(`Failed to upload ${item.file.name}, continuing rest of batch:`, err);
          failedFiles.push(item.relativePath || item.file.name);
          if (!firstFailure && err instanceof Error) firstFailure = err.message;
          activeBytes.delete(key);
          completedLargeCount++;
          continue;
        }
        cumulativeLoadedBytes += (item.file.size || 0);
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

  // 2. Process Small File Batches in Parallel with Retry Guards
  if (batches.length > 0) {
    const batchQueue = batches.map((b, idx) => ({ batch: b, id: idx }));
    const batchWorker = async (): Promise<void> => {
      while (batchQueue.length > 0) {
        const { batch, id } = batchQueue.shift()!;
        const batchSize = batch.reduce((acc, curr) => acc + (curr.file.size || 0), 0);
        const key = `batch:${id}`;
        let batchLoaded = 0;

        let batchAttempts = 0;
        let uploaded = false;
        while (batchAttempts < 5) {
          try {
            batchAttempts++;
            await uploadSmallBatch(batch, sender, (loaded) => {
              batchLoaded = loaded;
              const display = batch.length === 1 ? batch[0].file.name : `Batch ${id + 1} (${batch.length} files)`;
              updateProgress(key, Math.min(batchSize, batchLoaded), display, largeFiles.length + id + 1);
            }, options);
            uploaded = true;
            break;
          } catch (err) {
            activeBytes.delete(key);
            console.warn(`Batch ${id + 1} attempt ${batchAttempts} failed:`, err);
            if (!isRetryableUploadError(err) || batchAttempts >= 3) {
              if (!firstFailure && err instanceof Error) firstFailure = err.message;
              console.error(`Batch ${id + 1} failed, continuing next batch:`, err);
              break;
            }
            await new Promise((r) => setTimeout(r, 1200));
          }
        }

        if (!uploaded) {
          failedFiles.push(...batch.map((item) => item.relativePath || item.file.name));
          continue;
        }
        cumulativeLoadedBytes += batchSize;
        activeBytes.delete(key);
        updateProgress(key, 0, `Batch ${id + 1} completed`, largeFiles.length + id + 1);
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

  if (failedFiles.length > 0) {
    const names = failedFiles.slice(0, 3).join(', ');
    throw new Error(`Failed to upload ${failedFiles.length} file(s): ${names}${failedFiles.length > 3 ? ', …' : ''}. ${firstFailure ? `${firstFailure}. ` : ''}Other files may have uploaded.`);
  }

  const durationMs = Math.max(1, performance.now() - startTime);
  const elapsedSecs = durationMs / 1000;
  const avgSpeedMBs = totalBytesAll > 0 ? parseFloat((totalBytesAll / (1024 * 1024 * elapsedSecs)).toFixed(1)) : 0;

  onProgress({
    percent: 100,
    currentFileName: 'Complete',
    fileIndex: items.length,
    totalFiles: items.length,
    speedMBs: avgSpeedMBs,
    elapsedSecs,
    etaSecs: 0,
  });

  return { ok: true, durationMs, totalBytes: totalBytesAll, avgSpeedMBs };
  });
}
