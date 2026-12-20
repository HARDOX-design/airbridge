import type { TraversedFile } from './folderUpload';
import {
  getSharedEncryptionSemaphore,
  LARGE_FILE_THRESHOLD,
  notifyServerAbortChunkedUpload,
  uploadFilesSmartly,
  type UploadOptions,
  type UploadProgressInfo,
  type UploadResult,
} from './chunkedUpload';
import { getEncryptedFileSize } from './e2ee';
import {
  downloadBatchZipSafely,
  downloadFileSafely,
  getMobileSaveHint,
  getSharedTransferSocketSemaphore,
  isMobileDevice,
  type AsyncSemaphore,
  type DownloadOptions,
  type DownloadProgressInfo,
  type DownloadResult,
  type DownloadStats,
} from './download';
import { formatByteCount, formatDurationMs } from './formatDuration';

export type TransferKind = 'upload' | 'download';

export type TransferStatus =
  | 'queued'
  | 'active'
  | 'paused'
  | 'completed'
  | 'started_native'
  | 'partial'
  | 'failed'
  | 'cancelled';

export interface TransferEncryptedSource {
  path: string;
  name: string;
  size?: number;
}
export type TransferPauseReason = 'manual' | 'offline';

export interface TransferJob {
  id: string;
  kind: TransferKind;
  label: string;
  trackingKey?: string;
  status: TransferStatus;
  percent: number;
  currentFileName?: string;
  fileIndex?: number;
  totalFiles?: number;
  loadedBytes?: number;
  totalBytes?: number;
  speedMBs?: number;
  elapsedSecs?: number;
  etaSecs?: number;
  durationMs?: number;
  avgSpeedMBs?: number;
  mode?: DownloadStats['mode'];
  saveHint?: string;
  blobUrl?: string;
  blobUrlExpired?: boolean;
  mimeType?: string;
  isEncryptedSource?: boolean;
  encryptedSource?: TransferEncryptedSource;
  canRedownload?: boolean;
  error?: string;
  httpStatus?: number;
  uploadedCount?: number;
  failedCount?: number;
  canPause?: boolean;
  pausedReason?: TransferPauseReason;
  canRetry: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface TransferUploadInput {
  items: TraversedFile[];
  sender: string;
  label?: string;
  targetIds?: string[];
  options?: Omit<UploadOptions, 'signal' | 'socketSemaphore' | 'encryptionSemaphore'>;
}

export interface TransferDownloadInput {
  path: string;
  filename: string;
  fileSize?: number;
  trackingKey?: string;
  mobileTurboParallel?: boolean;
  label?: string;
}

export interface TransferBatchZipInput {
  relativePaths: string[];
  filename: string;
  estimatedBytes?: number;
  label?: string;
}

export interface TransferCompletedDownloadInput {
  filename: string;
  label?: string;
  trackingKey?: string;
  totalBytes?: number;
  durationMs?: number;
  avgSpeedMBs?: number;
  mode?: DownloadStats['mode'];
  saveHint?: string;
  blobUrl?: string;
  mimeType?: string;
  isEncryptedSource?: boolean;
  encryptedSource?: TransferEncryptedSource;
}

export interface TransferManagerTiming {
  kind: TransferKind;
  durationMs: number;
  speedMBs?: number;
}

export interface TransferUploadCompleteEvent {
  job: TransferJob;
  result: UploadResult;
  items: TraversedFile[];
  targetIds: string[];
}

export interface TransferDownloadCompleteEvent {
  job: TransferJob;
  result: DownloadResult;
  path?: string;
  filename: string;
  trackingKey?: string;
  fileSize?: number;
}

export interface TransferProgressTracker {
  start: () => void;
  update: (percent: number) => void;
  complete: (message: string) => void;
  fail: (message: string) => void;
}

export interface TransferManagerCallbacks {
  onToast?: (message: string, type?: 'info' | 'success' | 'error' | 'warning') => void;
  onRecordTiming?: (key: string, timing: TransferManagerTiming) => void;
  onUploadComplete?: (event: TransferUploadCompleteEvent) => void;
  onDownloadComplete?: (event: TransferDownloadCompleteEvent) => void;
  createProgressTracker?: (kind: TransferKind, label: string) => TransferProgressTracker;
}

export interface TransferManagerDeps {
  uploadFn?: typeof uploadFilesSmartly;
  downloadFn?: typeof downloadFileSafely;
  batchZipDownloadFn?: typeof downloadBatchZipSafely;
  socketSemaphore?: AsyncSemaphore;
  encryptionSemaphore?: AsyncSemaphore;
  maxConcurrentJobs?: number;
  blobUrlTtlMs?: number;
  revokeObjectUrl?: (url: string) => void;
  callbacks?: TransferManagerCallbacks;
}

type RetryMetadata =
  | {
      kind: 'upload';
      items: TraversedFile[];
      sender: string;
      targetIds: string[];
      options?: Omit<UploadOptions, 'signal' | 'socketSemaphore' | 'encryptionSemaphore'>;
    }
  | {
      kind: 'download';
      path: string;
      filename: string;
      fileSize?: number;
      trackingKey?: string;
      mobileTurboParallel?: boolean;
    }
  | {
      kind: 'batch_zip';
      relativePaths: string[];
      filename: string;
      estimatedBytes?: number;
    }
  | {
      kind: 'encrypted';
      encryptedSource?: TransferEncryptedSource;
    };

interface InternalJobState {
  controller: AbortController;
  retryMeta: RetryMetadata;
  started: boolean;
  activeBlobUrl?: string;
  blobUrlTimer?: ReturnType<typeof setTimeout>;
  pauseRequested?: boolean;
  pauseReason?: TransferPauseReason;
  chunkedFileIds?: Set<string>;
  encryptionSessionNonce?: string;
  preparedFilesCache?: Map<string, TraversedFile>;
  digestCache?: Map<string, string>;
}

export interface TransferManagerSnapshot {
  jobs: TransferJob[];
  activeCount: number;
  queuedCount: number;
  pausedCount: number;
  failedCount: number;
  completedCount: number;
}

export interface TransferManager {
  enqueueUpload: (input: TransferUploadInput) => string;
  enqueueDownload: (input: TransferDownloadInput) => string;
  enqueueBatchZipDownload: (input: TransferBatchZipInput) => string;
  recordCompletedDownload: (input: TransferCompletedDownloadInput) => string;
  pauseTransfer: (id: string) => void;
  resumeTransfer: (id: string) => void;
  cancelTransfer: (id: string) => void;
  retryTransfer: (id: string) => void;
  redownloadTransfer: (id: string) => void;
  dismissTransfer: (id: string) => void;
  clearCompleted: () => void;
  setCallbacks: (callbacks: TransferManagerCallbacks) => void;
  getSnapshot: () => TransferManagerSnapshot;
  subscribe: (listener: () => void) => () => void;
  destroy: () => void;
}

const MAX_RECENT_JOBS = 40;
const DEFAULT_MAX_CONCURRENT_JOBS = 3;
const DEFAULT_BLOB_URL_TTL_MS = 120_000;

function isTerminalStatus(status: TransferStatus): boolean {
  return (
    status === 'completed' ||
    status === 'started_native' ||
    status === 'partial' ||
    status === 'failed' ||
    status === 'cancelled'
  );
}

function isClearableStatus(status: TransferStatus): boolean {
  return status === 'completed' || status === 'started_native' || status === 'cancelled';
}

function deriveUploadLabel(items: TraversedFile[]): string {
  const hasFolder = items.some((item) => item.relativePath.includes('/'));
  const rootFolder = hasFolder ? items[0].relativePath.split('/')[0] : '';
  if (hasFolder) {
    return `${rootFolder || 'folder'} (${items.length.toLocaleString()} files)`;
  }
  if (items.length === 1) {
    return items[0].file.name;
  }
  return `${items.length} files`;
}

function estimateUploadBytes(
  items: TraversedFile[],
  options?: Omit<UploadOptions, 'signal' | 'socketSemaphore' | 'encryptionSemaphore'>
): number {
  const hasE2ee = Boolean(options?.e2ee);
  return items.reduce(
    (sum, item) => sum + (hasE2ee ? getEncryptedFileSize(item.file) : (item.file.size || 0)),
    0
  );
}

function hasChunkedUploadItem(
  items: TraversedFile[],
  options?: Omit<UploadOptions, 'signal' | 'socketSemaphore' | 'encryptionSemaphore'>
): boolean {
  const hasE2ee = Boolean(options?.e2ee);
  return items.some((item) => {
    const plannedSize = hasE2ee ? getEncryptedFileSize(item.file) : (item.file.size || 0);
    return plannedSize >= LARGE_FILE_THRESHOLD;
  });
}

function generateEncryptionSessionNonce(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(8);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }
  return `${Date.now().toString(16)}${Math.random().toString(16).slice(2, 10)}`;
}

let transferSeq = 0;

function generateTransferId(kind: TransferKind): string {
  transferSeq += 1;
  return `${kind}_${Date.now()}_${transferSeq}`;
}

export function createTransferManager(deps: TransferManagerDeps = {}): TransferManager {
  const uploadFn = deps.uploadFn ?? uploadFilesSmartly;
  const downloadFn = deps.downloadFn ?? downloadFileSafely;
  const batchZipDownloadFn = deps.batchZipDownloadFn ?? downloadBatchZipSafely;
  const socketSemaphore = deps.socketSemaphore ?? getSharedTransferSocketSemaphore();
  const encryptionSemaphore = deps.encryptionSemaphore ?? getSharedEncryptionSemaphore();
  const maxConcurrentJobs = deps.maxConcurrentJobs ?? DEFAULT_MAX_CONCURRENT_JOBS;
  const blobUrlTtlMs = deps.blobUrlTtlMs ?? DEFAULT_BLOB_URL_TTL_MS;
  const revokeObjectUrl =
    deps.revokeObjectUrl ??
    ((url: string) => {
      try {
        if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
          URL.revokeObjectURL(url);
        }
      } catch {}
    });
  let callbacks: TransferManagerCallbacks = deps.callbacks ?? {};

  let jobs: TransferJob[] = [];
  const internals = new Map<string, InternalJobState>();
  const listeners = new Set<() => void>();

  let cachedSnapshot: TransferManagerSnapshot = {
    jobs: [],
    activeCount: 0,
    queuedCount: 0,
    pausedCount: 0,
    failedCount: 0,
    completedCount: 0,
  };

  const rebuildSnapshot = () => {
    let activeCount = 0;
    let queuedCount = 0;
    let pausedCount = 0;
    let failedCount = 0;
    let completedCount = 0;
    for (const job of jobs) {
      if (job.status === 'active') activeCount++;
      else if (job.status === 'queued') queuedCount++;
      else if (job.status === 'paused') pausedCount++;
      else if (job.status === 'failed' || job.status === 'partial') failedCount++;
      else if (job.status === 'completed' || job.status === 'started_native') completedCount++;
    }
    cachedSnapshot = {
      jobs,
      activeCount,
      queuedCount,
      pausedCount,
      failedCount,
      completedCount,
    };
  };

  const emit = () => {
    rebuildSnapshot();
    for (const listener of listeners) {
      listener();
    }
  };

  const updateJob = (id: string, patch: Partial<TransferJob>) => {
    const idx = jobs.findIndex((j) => j.id === id);
    if (idx === -1) return;
    const next = [...jobs];
    next[idx] = {
      ...next[idx],
      ...patch,
      updatedAt: Date.now(),
    };
    jobs = next;
    emit();
  };

  const clearSensitiveState = (state: InternalJobState | undefined) => {
    if (!state) return;
    state.preparedFilesCache?.clear();
    state.digestCache?.clear();
    state.chunkedFileIds?.clear();
    if (state.retryMeta.kind === 'upload' && state.retryMeta.options?.e2ee) {
      state.retryMeta.options.e2ee.passphrase = '';
      state.retryMeta.options = {
        ...state.retryMeta.options,
        e2ee: undefined,
      };
    }
  };

  const revokeStateBlobUrl = (state: InternalJobState | undefined) => {
    if (!state) return;
    if (state.blobUrlTimer !== undefined) {
      clearTimeout(state.blobUrlTimer);
      state.blobUrlTimer = undefined;
    }
    if (state.activeBlobUrl) {
      const urlToRevoke = state.activeBlobUrl;
      state.activeBlobUrl = undefined;
      revokeObjectUrl(urlToRevoke);
    }
  };

  const scheduleBlobUrlExpiry = (id: string, blobUrl: string) => {
    const state = internals.get(id);
    if (!state) {
      revokeObjectUrl(blobUrl);
      return;
    }
    revokeStateBlobUrl(state);
    state.activeBlobUrl = blobUrl;
    state.blobUrlTimer = setTimeout(() => {
      state.blobUrlTimer = undefined;
      if (state.activeBlobUrl === blobUrl) {
        state.activeBlobUrl = undefined;
        revokeObjectUrl(blobUrl);
      }
      const current = jobs.find((j) => j.id === id);
      if (current && current.blobUrl === blobUrl) {
        updateJob(id, {
          blobUrl: undefined,
          blobUrlExpired: true,
        });
      }
    }, blobUrlTtlMs);
  };

  const deleteInternalState = (id: string) => {
    const state = internals.get(id);
    revokeStateBlobUrl(state);
    clearSensitiveState(state);
    internals.delete(id);
  };

  const pruneHistory = () => {
    if (jobs.length <= MAX_RECENT_JOBS) return;
    const kept: TransferJob[] = [];
    let dropped = 0;
    const maxToDrop = jobs.length - MAX_RECENT_JOBS;
    for (let i = jobs.length - 1; i >= 0; i--) {
      const job = jobs[i];
      if (dropped < maxToDrop && isClearableStatus(job.status)) {
        deleteInternalState(job.id);
        dropped++;
        continue;
      }
      kept.unshift(job);
    }
    if (dropped > 0) {
      jobs = kept;
    }
  };

  const getActiveJobCount = () => jobs.filter((j) => j.status === 'active').length;

  const pumpQueue = () => {
    while (getActiveJobCount() < maxConcurrentJobs) {
      // Oldest queued job starts first (jobs array is newest-first)
      let nextQueued: TransferJob | undefined;
      for (let i = jobs.length - 1; i >= 0; i--) {
        if (jobs[i].status === 'queued') {
          nextQueued = jobs[i];
          break;
        }
      }
      if (!nextQueued) break;
      const state = internals.get(nextQueued.id);
      if (!state || state.started) break;
      state.started = true;
      void runJob(nextQueued.id, state);
    }
  };

  const runUploadJob = async (id: string, state: InternalJobState) => {
    const meta = state.retryMeta;
    if (meta.kind !== 'upload') return;

    const myController = state.controller;
    const currentJob = jobs.find((j) => j.id === id);
    const label = currentJob?.label || deriveUploadLabel(meta.items);
    const preservedPercent = currentJob?.percent ?? 0;
    const tracker = callbacks.createProgressTracker?.('upload', label);
    tracker?.start();

    updateJob(id, {
      status: 'active',
      percent: preservedPercent,
      currentFileName: meta.items[0]?.file.name,
      fileIndex: 1,
      totalFiles: meta.items.length,
      error: undefined,
      pausedReason: undefined,
      failedCount: 0,
    });

    const uploadOptions: UploadOptions = {
      ...meta.options,
      ...(meta.targetIds.length > 0 ? { recipients: meta.targetIds } : {}),
      signal: myController.signal,
      isPaused: () => Boolean(state.pauseRequested),
      onChunkedFileId: (fileId: string) => {
        if (!state.chunkedFileIds) {
          state.chunkedFileIds = new Set();
        }
        state.chunkedFileIds.add(fileId);
      },
      encryptionSessionNonce: state.encryptionSessionNonce,
      preparedFilesCache: state.preparedFilesCache,
      digestCache: state.digestCache,
      socketSemaphore,
      encryptionSemaphore,
    };

    try {
      const result = await uploadFn(
        meta.items,
        meta.sender,
        (info: UploadProgressInfo) => {
          if (state.controller !== myController || myController.signal.aborted) return;
          tracker?.update(info.percent);
          updateJob(id, {
            percent: info.percent,
            currentFileName: info.currentFileName,
            fileIndex: info.fileIndex,
            totalFiles: info.totalFiles,
            loadedBytes: info.loadedBytes,
            ...(info.totalBytes !== undefined ? { totalBytes: info.totalBytes } : {}),
            speedMBs: info.speedMBs,
            elapsedSecs: info.elapsedSecs,
            etaSecs: info.etaSecs,
          });
        },
        uploadOptions
      );

      if (state.controller !== myController) {
        return;
      }

      if (result.status === 'paused' || state.pauseRequested) {
        const pauseReason = state.pauseReason || 'manual';
        updateJob(id, {
          status: 'paused',
          pausedReason: pauseReason,
          speedMBs: undefined,
          etaSecs: undefined,
          error: undefined,
          canRetry: false,
        });
        callbacks.onToast?.(
          pauseReason === 'offline' ? `Connection lost: paused ${label}` : `Paused ${label}`,
          'info'
        );
        return;
      }

      if (result.status === 'cancelled' || myController.signal.aborted) {
        state.chunkedFileIds?.clear();
        state.preparedFilesCache?.clear();
        state.digestCache?.clear();
        updateJob(id, {
          status: 'cancelled',
          speedMBs: undefined,
          etaSecs: undefined,
          pausedReason: undefined,
          error: undefined,
          canRetry: true,
        });
        tracker?.fail(`Cancelled ${label}`);
        callbacks.onToast?.(`Upload cancelled: ${label}`, 'info');
        return;
      }

      if (result.status === 'partial') {
        // Update retry metadata so Retry re-runs ONLY the failed items
        state.retryMeta = {
          ...meta,
          items: result.failedItems,
        };
        updateJob(id, {
          status: 'partial',
          durationMs: result.durationMs,
          avgSpeedMBs: result.avgSpeedMBs,
          uploadedCount: result.uploadedCount,
          failedCount: result.failedItems.length,
          error: result.error || `${result.failedItems.length} file(s) failed to upload`,
          canRetry: result.failedItems.length > 0,
          speedMBs: undefined,
          etaSecs: undefined,
        });
        const msg = result.error || `${result.failedItems.length} file(s) failed to upload`;
        tracker?.fail(msg);
        callbacks.onToast?.(msg, 'warning');
        return;
      }

      if (result.status === 'failed' || !result.ok) {
        if (result.failedItems.length > 0) {
          state.retryMeta = {
            ...meta,
            items: result.failedItems,
          };
        }
        const msg = result.error || 'Upload failed';
        updateJob(id, {
          status: 'failed',
          durationMs: result.durationMs,
          uploadedCount: result.uploadedCount,
          failedCount: result.failedItems.length || meta.items.length,
          error: msg,
          canRetry: true,
          speedMBs: undefined,
          etaSecs: undefined,
        });
        tracker?.fail(msg);
        callbacks.onToast?.(msg, 'error');
        return;
      }

      updateJob(id, {
        status: 'completed',
        percent: 100,
        currentFileName: 'Complete',
        loadedBytes: result.totalBytes,
        totalBytes: result.totalBytes,
        durationMs: result.durationMs,
        avgSpeedMBs: result.avgSpeedMBs,
        uploadedCount: result.uploadedCount,
        failedCount: 0,
        error: undefined,
        pausedReason: undefined,
        canRetry: false,
        speedMBs: undefined,
        etaSecs: 0,
      });

      const finishedJob = jobs.find((j) => j.id === id);
      if (finishedJob) {
        callbacks.onUploadComplete?.({
          job: finishedJob,
          result,
          items: meta.items,
          targetIds: meta.targetIds,
        });
      }

      const privateSuffix =
        meta.targetIds.length > 0
          ? ` privately to ${meta.targetIds.length} peer${meta.targetIds.length > 1 ? 's' : ''}`
          : '';
      const timingSuffix = ` (${formatByteCount(result.totalBytes)}) in ${formatDurationMs(result.durationMs)}${
        result.avgSpeedMBs > 0 ? ` · ${result.avgSpeedMBs} MB/s` : ''
      }`;
      const completionMessage = `Beamed ${label}${privateSuffix}${timingSuffix}`;
      tracker?.complete(completionMessage);
      callbacks.onToast?.(completionMessage, 'success');
      clearSensitiveState(state);
    } catch (err: any) {
      if (state.controller !== myController) {
        return;
      }
      if (state.pauseRequested) {
        const pauseReason = state.pauseReason || 'manual';
        updateJob(id, {
          status: 'paused',
          pausedReason: pauseReason,
          speedMBs: undefined,
          etaSecs: undefined,
          error: undefined,
          canRetry: false,
        });
        callbacks.onToast?.(
          pauseReason === 'offline' ? `Connection lost: paused ${label}` : `Paused ${label}`,
          'info'
        );
        return;
      }
      if (myController.signal.aborted) {
        state.chunkedFileIds?.clear();
        state.preparedFilesCache?.clear();
        state.digestCache?.clear();
        updateJob(id, {
          status: 'cancelled',
          speedMBs: undefined,
          etaSecs: undefined,
          pausedReason: undefined,
          canRetry: true,
        });
        tracker?.fail(`Cancelled ${label}`);
        callbacks.onToast?.(`Upload cancelled: ${label}`, 'info');
        return;
      }
      const message = err?.message || 'Upload failed';
      updateJob(id, {
        status: 'failed',
        error: message,
        canRetry: true,
        speedMBs: undefined,
        etaSecs: undefined,
      });
      tracker?.fail(message);
      callbacks.onToast?.(message, 'error');
    }
  };

  const handleDownloadOutcome = (
    id: string,
    filename: string,
    result: DownloadResult,
    tracker: TransferProgressTracker | undefined,
    extra: { path?: string; trackingKey?: string; fileSize?: number }
  ) => {
    const isMobile = isMobileDevice();
    const mobileSaveHint = getMobileSaveHint();

    if (result.status === 'cancelled') {
      updateJob(id, {
        status: 'cancelled',
        speedMBs: undefined,
        etaSecs: undefined,
        error: undefined,
        canRetry: true,
      });
      tracker?.fail(`Download cancelled: ${filename}`);
      callbacks.onToast?.(`Download cancelled: ${filename}`, 'info');
      return;
    }

    if (result.status === 'failed' || !result.ok) {
      const errorMsg = result.error || 'Download failed';
      updateJob(id, {
        status: 'failed',
        httpStatus: result.httpStatus,
        error: errorMsg,
        canRetry: true,
        speedMBs: undefined,
        etaSecs: undefined,
      });
      tracker?.fail(errorMsg);
      callbacks.onToast?.(errorMsg, 'error');
      return;
    }

    if (result.status === 'started_native') {
      const hint = result.saveHint || (isMobile ? mobileSaveHint : 'Browser Downloads folder');
      updateJob(id, {
        status: 'started_native',
        percent: 100,
        mode: 'native',
        durationMs: result.durationMs,
        saveHint: hint,
        error: undefined,
        canRetry: false,
        speedMBs: undefined,
        etaSecs: undefined,
      });
      const startedMsg = `Started in browser: ${filename} -> ${hint}`;
      tracker?.complete(startedMsg);
      callbacks.onToast?.(startedMsg, 'info');
      const finishedJob = jobs.find((j) => j.id === id);
      if (finishedJob) {
        callbacks.onDownloadComplete?.({
          job: finishedJob,
          result,
          path: extra.path,
          filename,
          trackingKey: extra.trackingKey,
          fileSize: extra.fileSize,
        });
      }
      return;
    }

    // status === 'saved'
    const hint = result.saveHint || (isMobile ? mobileSaveHint : 'Browser Downloads folder');
    const existingJob = jobs.find((j) => j.id === id);
    if (!existingJob) {
      if (result.blobUrl) {
        revokeObjectUrl(result.blobUrl);
      }
      return;
    }

    if (result.blobUrl) {
      scheduleBlobUrlExpiry(id, result.blobUrl);
    } else {
      revokeStateBlobUrl(internals.get(id));
    }

    updateJob(id, {
      status: 'completed',
      percent: 100,
      mode: result.mode,
      durationMs: result.durationMs,
      avgSpeedMBs: result.avgSpeedMBs,
      blobUrl: result.blobUrl,
      blobUrlExpired: false,
      mimeType: result.mimeType,
      saveHint: hint,
      canRedownload: true,
      error: undefined,
      canRetry: false,
      speedMBs: undefined,
      etaSecs: 0,
    });

    if (result.durationMs !== undefined) {
      const timingKey = extra.trackingKey || filename;
      callbacks.onRecordTiming?.(timingKey, {
        kind: 'download',
        durationMs: result.durationMs,
        speedMBs: result.avgSpeedMBs,
      });
    }

    const timeStr = result.durationMs ? formatDurationMs(result.durationMs) : '';
    const speedStr = result.avgSpeedMBs ? ` (${result.avgSpeedMBs} MB/s)` : '';
    const locationNote = isMobile ? ` -> ${hint}` : '';
    const completeMessage = `Saved ${filename}${timeStr ? ` in ${timeStr}` : ''}${speedStr}${locationNote}`;
    tracker?.complete(completeMessage);
    callbacks.onToast?.(completeMessage, 'success');

    const finishedJob = jobs.find((j) => j.id === id);
    if (finishedJob) {
      callbacks.onDownloadComplete?.({
        job: finishedJob,
        result,
        path: extra.path,
        filename,
        trackingKey: extra.trackingKey,
        fileSize: extra.fileSize,
      });
    }
  };

  const runDownloadJob = async (id: string, state: InternalJobState) => {
    const meta = state.retryMeta;
    if (meta.kind !== 'download') return;

    const tracker = callbacks.createProgressTracker?.('download', meta.filename);
    tracker?.start();

    updateJob(id, {
      status: 'active',
      percent: 0,
      error: undefined,
      httpStatus: undefined,
    });

    const downloadOptions: DownloadOptions = {
      mobileTurboParallel: meta.mobileTurboParallel,
      signal: state.controller.signal,
      socketSemaphore,
      deferBlobRevocation: true,
    };

    try {
      const result = await downloadFn(
        meta.path,
        meta.filename,
        meta.fileSize,
        (info: DownloadProgressInfo) => {
          if (state.controller.signal.aborted) return;
          tracker?.update(info.percent);
          updateJob(id, {
            percent: info.percent,
            speedMBs: info.speedMBs,
            elapsedSecs: info.elapsedSecs,
            etaSecs: info.etaSecs,
          });
        },
        undefined,
        downloadOptions
      );

      handleDownloadOutcome(id, meta.filename, result, tracker, {
        path: meta.path,
        trackingKey: meta.trackingKey,
        fileSize: meta.fileSize,
      });
    } catch (err: any) {
      const result: DownloadResult = state.controller.signal.aborted
        ? { ok: false, status: 'cancelled' }
        : { ok: false, status: 'failed', error: err?.message || 'Download failed' };
      handleDownloadOutcome(id, meta.filename, result, tracker, {
        path: meta.path,
        trackingKey: meta.trackingKey,
        fileSize: meta.fileSize,
      });
    }
  };

  const runBatchZipJob = async (id: string, state: InternalJobState) => {
    const meta = state.retryMeta;
    if (meta.kind !== 'batch_zip') return;

    const tracker = callbacks.createProgressTracker?.('download', meta.filename);
    tracker?.start();

    updateJob(id, {
      status: 'active',
      percent: 0,
      error: undefined,
      httpStatus: undefined,
    });

    try {
      const result = await batchZipDownloadFn(
        meta.relativePaths,
        meta.filename,
        meta.estimatedBytes,
        undefined,
        { signal: state.controller.signal, deferBlobRevocation: true }
      );
      handleDownloadOutcome(id, meta.filename, result, tracker, {
        trackingKey: meta.filename,
        fileSize: meta.estimatedBytes,
      });
    } catch (err: any) {
      const result: DownloadResult = state.controller.signal.aborted
        ? { ok: false, status: 'cancelled' }
        : { ok: false, status: 'failed', error: err?.message || 'Batch archive download failed' };
      handleDownloadOutcome(id, meta.filename, result, tracker, {
        trackingKey: meta.filename,
        fileSize: meta.estimatedBytes,
      });
    }
  };

  const runJob = async (id: string, state: InternalJobState) => {
    try {
      if (state.controller.signal.aborted) {
        updateJob(id, { status: 'cancelled', canRetry: true });
        return;
      }
      if (state.retryMeta.kind === 'upload') {
        await runUploadJob(id, state);
      } else if (state.retryMeta.kind === 'download') {
        await runDownloadJob(id, state);
      } else {
        await runBatchZipJob(id, state);
      }
    } finally {
      pruneHistory();
      pumpQueue();
    }
  };

  const enqueueUpload = (input: TransferUploadInput): string => {
    const id = generateTransferId('upload');
    const now = Date.now();
    const label = input.label || deriveUploadLabel(input.items);
    const totalBytes = estimateUploadBytes(input.items, input.options);
    const canPause = hasChunkedUploadItem(input.items, input.options);
    const clonedOptions = input.options
      ? {
          ...input.options,
          ...(input.options.e2ee ? { e2ee: { ...input.options.e2ee } } : {}),
        }
      : undefined;

    const job: TransferJob = {
      id,
      kind: 'upload',
      label,
      status: 'queued',
      percent: 0,
      currentFileName: input.items[0]?.file.name,
      fileIndex: 1,
      totalFiles: input.items.length,
      loadedBytes: 0,
      totalBytes,
      canPause,
      canRetry: false,
      createdAt: now,
      updatedAt: now,
    };

    internals.set(id, {
      controller: new AbortController(),
      retryMeta: {
        kind: 'upload',
        items: [...input.items],
        sender: input.sender,
        targetIds: input.targetIds ? [...input.targetIds] : [],
        options: clonedOptions,
      },
      started: false,
      pauseRequested: false,
      chunkedFileIds: new Set(),
      encryptionSessionNonce: canPause && clonedOptions?.e2ee ? generateEncryptionSessionNonce() : undefined,
      preparedFilesCache: canPause && clonedOptions?.e2ee ? new Map() : undefined,
      digestCache: new Map(),
    });

    jobs = [job, ...jobs];
    pruneHistory();
    emit();
    pumpQueue();
    return id;
  };

  const enqueueDownload = (input: TransferDownloadInput): string => {
    const id = generateTransferId('download');
    const now = Date.now();
    const label = input.label || input.filename;
    const trackingKey = input.trackingKey || input.filename;

    const job: TransferJob = {
      id,
      kind: 'download',
      label,
      trackingKey,
      status: 'queued',
      percent: 0,
      totalBytes: input.fileSize,
      canRetry: false,
      createdAt: now,
      updatedAt: now,
    };

    internals.set(id, {
      controller: new AbortController(),
      retryMeta: {
        kind: 'download',
        path: input.path,
        filename: input.filename,
        fileSize: input.fileSize,
        trackingKey,
        mobileTurboParallel: input.mobileTurboParallel,
      },
      started: false,
    });

    jobs = [job, ...jobs];
    pruneHistory();
    emit();
    pumpQueue();
    return id;
  };

  const enqueueBatchZipDownload = (input: TransferBatchZipInput): string => {
    const id = generateTransferId('download');
    const now = Date.now();
    const label = input.label || input.filename;

    const job: TransferJob = {
      id,
      kind: 'download',
      label,
      trackingKey: input.filename,
      status: 'queued',
      percent: 0,
      totalBytes: input.estimatedBytes,
      canRetry: false,
      createdAt: now,
      updatedAt: now,
    };

    internals.set(id, {
      controller: new AbortController(),
      retryMeta: {
        kind: 'batch_zip',
        relativePaths: [...input.relativePaths],
        filename: input.filename,
        estimatedBytes: input.estimatedBytes,
      },
      started: false,
    });

    jobs = [job, ...jobs];
    pruneHistory();
    emit();
    pumpQueue();
    return id;
  };

  const recordCompletedDownload = (input: TransferCompletedDownloadInput): string => {
    const id = generateTransferId('download');
    const now = Date.now();
    const label = input.label || input.filename;
    const isEncrypted = Boolean(input.isEncryptedSource || input.encryptedSource);

    const job: TransferJob = {
      id,
      kind: 'download',
      label,
      trackingKey: input.trackingKey || input.filename,
      status: 'completed',
      percent: 100,
      totalBytes: input.totalBytes,
      durationMs: input.durationMs,
      avgSpeedMBs: input.avgSpeedMBs,
      mode: input.mode ?? 'parallel',
      saveHint: input.saveHint || (isMobileDevice() ? getMobileSaveHint() : 'Browser Downloads folder'),
      blobUrl: input.blobUrl,
      blobUrlExpired: false,
      mimeType: input.mimeType,
      isEncryptedSource: isEncrypted,
      encryptedSource: input.encryptedSource ? { ...input.encryptedSource } : undefined,
      canRedownload: !isEncrypted,
      canRetry: false,
      createdAt: now,
      updatedAt: now,
    };

    internals.set(id, {
      controller: new AbortController(),
      retryMeta: {
        kind: 'encrypted',
        encryptedSource: input.encryptedSource ? { ...input.encryptedSource } : undefined,
      },
      started: true,
    });

    jobs = [job, ...jobs];
    if (input.blobUrl) {
      scheduleBlobUrlExpiry(id, input.blobUrl);
    }
    pruneHistory();
    emit();
    return id;
  };

  const pauseTransferInternal = (id: string, reason: TransferPauseReason = 'manual') => {
    const job = jobs.find((j) => j.id === id);
    const state = internals.get(id);
    if (!job || !state) return;
    if (job.kind !== 'upload' || !job.canPause) return;
    if (job.status !== 'active' && job.status !== 'queued') return;

    state.pauseRequested = true;
    state.pauseReason = reason;

    if (job.status === 'active') {
      state.controller.abort('pause');
      updateJob(id, {
        status: 'paused',
        pausedReason: reason,
        speedMBs: undefined,
        etaSecs: undefined,
        error: undefined,
        canRetry: false,
      });
      pumpQueue();
      return;
    }

    // Queued upload paused before starting
    state.started = true;
    updateJob(id, {
      status: 'paused',
      pausedReason: reason,
      speedMBs: undefined,
      etaSecs: undefined,
      error: undefined,
      canRetry: false,
    });
    callbacks.onToast?.(
      reason === 'offline' ? `Connection lost: paused ${job.label}` : `Paused ${job.label}`,
      'info'
    );
    pumpQueue();
  };

  const pauseTransfer = (id: string) => {
    pauseTransferInternal(id, 'manual');
  };

  const resumeTransfer = (id: string) => {
    const job = jobs.find((j) => j.id === id);
    const state = internals.get(id);
    if (!job || !state) return;
    if (job.kind !== 'upload') return;
    if (job.status !== 'paused' && job.status !== 'failed' && job.status !== 'partial') return;

    state.controller = new AbortController();
    state.started = false;
    state.pauseRequested = false;
    state.pauseReason = undefined;

    const patch: Partial<TransferJob> = {
      status: 'queued',
      // Preserve saved progress percentage & loadedBytes for seamless resume
      percent: job.percent,
      loadedBytes: job.loadedBytes,
      pausedReason: undefined,
      error: undefined,
      httpStatus: undefined,
      speedMBs: undefined,
      etaSecs: undefined,
      elapsedSecs: undefined,
      canRetry: false,
    };

    if (state.retryMeta.kind === 'upload') {
      patch.totalFiles = state.retryMeta.items.length;
      patch.totalBytes = estimateUploadBytes(state.retryMeta.items, state.retryMeta.options);
      patch.currentFileName = state.retryMeta.items[0]?.file.name;
      patch.fileIndex = 1;
    }

    updateJob(id, patch);
    pumpQueue();
  };

  const cancelTransfer = (id: string) => {
    const job = jobs.find((j) => j.id === id);
    const state = internals.get(id);
    if (!job || !state) return;
    if (job.status !== 'queued' && job.status !== 'active' && job.status !== 'paused') return;

    state.pauseRequested = false;
    state.pauseReason = undefined;

    if (job.status === 'paused') {
      if (state.chunkedFileIds && state.chunkedFileIds.size > 0) {
        for (const fileId of state.chunkedFileIds) {
          void notifyServerAbortChunkedUpload(fileId);
        }
        state.chunkedFileIds.clear();
      }
      state.preparedFilesCache?.clear();
      state.digestCache?.clear();
      state.started = true;
      updateJob(id, {
        status: 'cancelled',
        percent: 0,
        loadedBytes: 0,
        pausedReason: undefined,
        canRetry: true,
        speedMBs: undefined,
        etaSecs: undefined,
      });
      callbacks.onToast?.(`Upload cancelled: ${job.label}`, 'info');
      pumpQueue();
      return;
    }

    state.controller.abort('cancel');
    if (job.status === 'queued') {
      state.digestCache?.clear();
      state.started = true;
      updateJob(id, {
        status: 'cancelled',
        canRetry: true,
        speedMBs: undefined,
        etaSecs: undefined,
      });
      callbacks.onToast?.(`Cancelled ${job.label}`, 'info');
      pumpQueue();
    }
  };

  const retryTransfer = (id: string) => {
    const job = jobs.find((j) => j.id === id);
    const state = internals.get(id);
    if (!job || !state) return;
    if (job.status !== 'failed' && job.status !== 'partial' && job.status !== 'cancelled') return;
    if (state.retryMeta.kind === 'encrypted') return;

    revokeStateBlobUrl(state);
    const nextController = new AbortController();
    state.controller = nextController;
    state.started = false;
    state.pauseRequested = false;
    state.pauseReason = undefined;

    const preservePercent =
      job.kind === 'upload' &&
      Boolean(job.canPause) &&
      (job.status === 'failed' || job.status === 'partial');

    const patch: Partial<TransferJob> = {
      status: 'queued',
      percent: preservePercent ? job.percent : 0,
      loadedBytes: preservePercent ? job.loadedBytes : 0,
      pausedReason: undefined,
      blobUrl: undefined,
      blobUrlExpired: false,
      error: undefined,
      httpStatus: undefined,
      speedMBs: undefined,
      etaSecs: undefined,
      elapsedSecs: undefined,
      canRetry: false,
    };

    if (state.retryMeta.kind === 'upload') {
      patch.totalFiles = state.retryMeta.items.length;
      patch.totalBytes = estimateUploadBytes(state.retryMeta.items, state.retryMeta.options);
      patch.currentFileName = state.retryMeta.items[0]?.file.name;
      patch.fileIndex = 1;
    }

    updateJob(id, patch);
    pumpQueue();
  };

  const redownloadTransfer = (id: string) => {
    const job = jobs.find((j) => j.id === id);
    const state = internals.get(id);
    if (!job || !state) return;
    if (job.kind !== 'download' || job.isEncryptedSource) return;
    if (state.retryMeta.kind !== 'download' && state.retryMeta.kind !== 'batch_zip') return;
    if (job.status === 'active' || job.status === 'queued') return;

    revokeStateBlobUrl(state);
    state.controller = new AbortController();
    state.started = false;

    updateJob(id, {
      status: 'queued',
      percent: 0,
      blobUrl: undefined,
      blobUrlExpired: false,
      error: undefined,
      httpStatus: undefined,
      speedMBs: undefined,
      etaSecs: undefined,
      elapsedSecs: undefined,
      canRetry: false,
    });
    pumpQueue();
  };

  const dismissTransfer = (id: string) => {
    const job = jobs.find((j) => j.id === id);
    if (!job) return;
    if (!isTerminalStatus(job.status)) {
      cancelTransfer(id);
    }
    deleteInternalState(id);
    jobs = jobs.filter((j) => j.id !== id);
    emit();
  };

  const clearCompleted = () => {
    const remaining: TransferJob[] = [];
    let removed = false;
    for (const job of jobs) {
      if (isClearableStatus(job.status)) {
        deleteInternalState(job.id);
        removed = true;
      } else {
        remaining.push(job);
      }
    }
    if (removed) {
      jobs = remaining;
      emit();
    }
  };

  const setCallbacks = (next: TransferManagerCallbacks) => {
    callbacks = next;
  };

  const getSnapshot = () => cachedSnapshot;

  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const handleOffline = () => {
    for (const job of [...jobs]) {
      if (job.kind === 'upload' && job.canPause && job.status === 'active') {
        pauseTransferInternal(job.id, 'offline');
      }
    }
  };

  const handleOnline = () => {
    for (const job of [...jobs]) {
      if (job.kind === 'upload' && job.status === 'paused' && job.pausedReason === 'offline') {
        resumeTransfer(job.id);
      }
    }
  };

  const hasWindowEvents =
    typeof window !== 'undefined' &&
    typeof window.addEventListener === 'function' &&
    typeof window.removeEventListener === 'function';

  if (hasWindowEvents) {
    window.addEventListener('offline', handleOffline);
    window.addEventListener('online', handleOnline);
  }

  const destroy = () => {
    if (hasWindowEvents) {
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('online', handleOnline);
    }
  };

  return {
    enqueueUpload,
    enqueueDownload,
    enqueueBatchZipDownload,
    recordCompletedDownload,
    pauseTransfer,
    resumeTransfer,
    cancelTransfer,
    retryTransfer,
    redownloadTransfer,
    dismissTransfer,
    clearCompleted,
    setCallbacks,
    getSnapshot,
    subscribe,
    destroy,
  };
}
