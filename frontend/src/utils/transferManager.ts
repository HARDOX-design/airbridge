import type { TraversedFile } from './folderUpload';
import {
  getSharedEncryptionSemaphore,
  getUploadFileKey,
  LARGE_FILE_THRESHOLD,
  notifyServerAbortChunkedUpload,
  notifyServerPauseChunkedUpload,
  uploadFilesSmartly,
  type UploadFileProgressUpdate,
  type UploadFileStatus,
  type UploadOptions,
  type UploadProgressInfo,
  type UploadResult,
} from './chunkedUpload';
import { getEncryptedFileSize, type Abenc2EncryptionSession } from './e2ee';
import {
  canDownloadPause,
  clearDownloadCheckpoint,
  createDownloadCheckpoint,
  downloadBatchZipSafely,
  downloadFileSafely,
  getMobileSaveHint,
  getSharedTransferSocketSemaphore,
  isMobileDevice,
  type AsyncSemaphore,
  type DownloadOptions,
  type DownloadProgressInfo,
  type DownloadResult,
  type DownloadSessionCheckpoint,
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
export type TransferPauseReason = 'manual' | 'offline' | 'background';

const BACKGROUND_FAILURE_GRACE_MS = 10_000;
const MAX_BACKGROUND_AUTO_RESUMES = 5;
const BACKGROUND_RESUME_DELAY_MS = 150;

function isLikelyBackgroundNetworkFailure(message: string | undefined): boolean {
  if (!message) return false;
  const lower = message.toLowerCase();
  if (
    lower.includes('forbidden') ||
    lower.includes('unauthorized') ||
    lower.includes('disk full') ||
    lower.includes('insufficient storage') ||
    lower.includes('too large') ||
    lower.includes('access denied')
  ) {
    return false;
  }
  return (
    lower.includes('network error') ||
    lower.includes('timed out') ||
    lower.includes('timeout') ||
    lower.includes('failed to fetch') ||
    lower.includes('load failed') ||
    lower.includes('connection') ||
    lower.includes('socket') ||
    lower.includes('err_network') ||
    lower.includes('aborted')
  );
}

export type TransferFileStatus = UploadFileStatus;

export interface TransferFileEntry {
  fileKey: string;
  name: string;
  relativePath: string;
  size: number;
  status: TransferFileStatus;
  percent: number;
  loadedBytes: number;
  error?: string;
  canRetry: boolean;
}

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
  skippedCount?: number;
  files?: TransferFileEntry[];
  canPause?: boolean;
  hasCheckpoint?: boolean;
  pausedReason?: TransferPauseReason;
  waitingApproval?: boolean;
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
  abenc2SessionCache?: Map<string, Abenc2EncryptionSession>;
  digestCache?: Map<string, string>;
  fileByKey?: Map<string, TraversedFile>;
  keyByItem?: WeakMap<TraversedFile, string>;
  fileIndexByKey?: Map<string, number>;
  queuedRetryKeys?: Set<string>;
  originalTotalBytes?: number;
  downloadCheckpoint?: DownloadSessionCheckpoint;
  backgroundedDuringRun?: boolean;
  lastBackgroundAt?: number;
  backgroundAutoResumes?: number;
  highWaterBytes?: number;
  backgroundResumeTimer?: ReturnType<typeof setTimeout>;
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
  retryTransferFile: (jobId: string, fileKey: string) => void;
  skipTransferFile: (jobId: string, fileKey: string) => void;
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

function buildUploadFileRegistry(
  items: TraversedFile[],
  options?: Omit<UploadOptions, 'signal' | 'socketSemaphore' | 'encryptionSemaphore'>
): {
  files: TransferFileEntry[];
  fileByKey: Map<string, TraversedFile>;
  keyByItem: WeakMap<TraversedFile, string>;
  fileIndexByKey: Map<string, number>;
} {
  const hasE2ee = Boolean(options?.e2ee);
  const files: TransferFileEntry[] = [];
  const fileByKey = new Map<string, TraversedFile>();
  const keyByItem = new WeakMap<TraversedFile, string>();
  const fileIndexByKey = new Map<string, number>();
  const seenCounts = new Map<string, number>();

  for (const item of items) {
    const baseKey = getUploadFileKey(item) || item.file.name || 'file';
    const nextCount = (seenCounts.get(baseKey) ?? 0) + 1;
    seenCounts.set(baseKey, nextCount);
    const fileKey = nextCount === 1 ? baseKey : `${baseKey}::${nextCount}`;
    const size = hasE2ee ? getEncryptedFileSize(item.file) : (item.file.size || 0);

    fileByKey.set(fileKey, item);
    keyByItem.set(item, fileKey);
    fileIndexByKey.set(fileKey, files.length);
    files.push({
      fileKey,
      name: item.file.name,
      relativePath: item.relativePath || item.file.name,
      size,
      status: 'queued',
      percent: 0,
      loadedBytes: 0,
      canRetry: false,
    });
  }

  return { files, fileByKey, keyByItem, fileIndexByKey };
}

function summarizeUploadFailures(files: TransferFileEntry[]): string | undefined {
  const failed = files.filter((entry) => entry.status === 'failed');
  if (failed.length === 0) return undefined;
  const firstError = failed.find((entry) => entry.error)?.error;
  if (failed.length === 1) {
    const label = failed[0].relativePath || failed[0].name;
    return firstError ? `${label}: ${firstError}` : `${label} failed to upload`;
  }
  const uploadedCount = files.filter((entry) => entry.status === 'completed').length;
  const prefix =
    uploadedCount > 0
      ? `${failed.length} of ${files.length} file(s) failed`
      : `Failed to upload ${failed.length} file(s)`;
  return firstError ? `${prefix}: ${firstError}` : prefix;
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

  const releaseRetainedFile = (
    state: InternalJobState | undefined,
    fileKey: string,
    relativePath?: string
  ) => {
    if (!state) return;
    state.fileByKey?.delete(fileKey);
    if (relativePath) {
      state.preparedFilesCache?.delete(relativePath);
      state.abenc2SessionCache?.delete(relativePath);
    }
  };

  const syncRetryItemsFromFiles = (
    state: InternalJobState,
    files: TransferFileEntry[],
    includeStatuses: ReadonlySet<TransferFileStatus> = new Set<TransferFileStatus>(['failed'])
  ): TraversedFile[] => {
    if (state.retryMeta.kind !== 'upload') return [];
    const nextItems: TraversedFile[] = [];
    for (const entry of files) {
      if (!includeStatuses.has(entry.status)) continue;
      const item = state.fileByKey?.get(entry.fileKey);
      if (item) {
        nextItems.push(item);
      }
    }
    state.retryMeta = {
      ...state.retryMeta,
      items: nextItems,
    };
    return nextItems;
  };

  const clearSensitiveState = (state: InternalJobState | undefined) => {
    if (!state) return;
    state.preparedFilesCache?.clear();
    state.abenc2SessionCache?.clear();
    state.digestCache?.clear();
    state.chunkedFileIds?.clear();
    state.fileByKey?.clear();
    state.fileIndexByKey?.clear();
    state.queuedRetryKeys?.clear();
    if (state.downloadCheckpoint) {
      clearDownloadCheckpoint(state.downloadCheckpoint);
      state.downloadCheckpoint = undefined;
    }
    if (state.retryMeta.kind === 'upload') {
      state.retryMeta.items = [];
      if (state.retryMeta.options?.e2ee) {
        state.retryMeta.options.e2ee.passphrase = '';
        state.retryMeta.options = {
          ...state.retryMeta.options,
          e2ee: undefined,
        };
      }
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

  const clearBackgroundResumeTimer = (state: InternalJobState) => {
    if (state.backgroundResumeTimer !== undefined) {
      clearTimeout(state.backgroundResumeTimer);
      state.backgroundResumeTimer = undefined;
    }
  };

  const pauseToastMessage = (reason: TransferPauseReason, jobLabel: string): string => {
    if (reason === 'offline') return `Connection lost: paused ${jobLabel}`;
    if (reason === 'background') return `Screen locked: paused ${jobLabel} (auto-resumes on return)`;
    return `Paused ${jobLabel}`;
  };

  const shouldAutoPauseForBackground = (
    job: TransferJob | undefined,
    state: InternalJobState,
    errorMessage: string | undefined
  ): boolean => {
    if (!job || job.kind !== 'upload' || !job.canPause || state.pauseRequested) return false;
    if (!state.backgroundedDuringRun) return false;
    if ((state.backgroundAutoResumes ?? 0) >= MAX_BACKGROUND_AUTO_RESUMES) return false;
    const isHidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
    const withinGrace =
      state.lastBackgroundAt !== undefined &&
      Date.now() - state.lastBackgroundAt <= BACKGROUND_FAILURE_GRACE_MS;
    if (!isHidden && !withinGrace) return false;
    return isLikelyBackgroundNetworkFailure(errorMessage);
  };

  const applyBackgroundAutoPause = (
    id: string,
    state: InternalJobState,
    myController: AbortController,
    meta: Extract<RetryMetadata, { kind: 'upload' }>,
    label: string,
    reconciledFiles: TransferFileEntry[] | undefined,
    originalTotalBytes: number
  ) => {
    state.backgroundAutoResumes = (state.backgroundAutoResumes ?? 0) + 1;
    state.backgroundedDuringRun = false;
    state.lastBackgroundAt = undefined;
    clearBackgroundResumeTimer(state);

    const liveJob = jobs.find((j) => j.id === id);
    let nextFiles = reconciledFiles;
    if (nextFiles) {
      nextFiles = nextFiles.map((entry) =>
        entry.status === 'failed' || entry.status === 'uploading' || entry.status === 'encrypting'
          ? {
              ...entry,
              status: 'queued' as const,
              percent: 0,
              loadedBytes: 0,
              error: undefined,
              canRetry: false,
            }
          : entry
      );
      const retryItems = syncRetryItemsFromFiles(
        state,
        nextFiles,
        new Set<TransferFileStatus>(['queued', 'failed'])
      );
      state.retryMeta = {
        ...meta,
        items: retryItems.length > 0 ? retryItems : meta.items,
      };
    }

    if (state.chunkedFileIds && state.chunkedFileIds.size > 0) {
      for (const fileId of state.chunkedFileIds) {
        void notifyServerPauseChunkedUpload(fileId);
      }
    }

    const completedBytes = nextFiles
      ? nextFiles.reduce(
          (sum, entry) => (entry.status === 'completed' ? sum + entry.size : sum),
          0
        )
      : undefined;
    const preservedLoadedBytes =
      completedBytes !== undefined
        ? Math.min(originalTotalBytes || Number.MAX_SAFE_INTEGER, Math.max(completedBytes, liveJob?.loadedBytes ?? 0))
        : liveJob?.loadedBytes;

    updateJob(id, {
      status: 'paused',
      pausedReason: 'background',
      speedMBs: undefined,
      etaSecs: undefined,
      error: undefined,
      canRetry: false,
      ...(nextFiles
        ? {
            files: nextFiles,
            loadedBytes: preservedLoadedBytes,
            percent: liveJob?.percent ?? 0,
            totalBytes: originalTotalBytes,
            uploadedCount: nextFiles.filter((f) => f.status === 'completed').length,
            failedCount: nextFiles.filter((f) => f.status === 'failed').length,
            skippedCount: nextFiles.filter((f) => f.status === 'skipped').length,
          }
        : {}),
    });

    callbacks.onToast?.(pauseToastMessage('background', label), 'info');

    // If the phone unlocked just as the suspended socket threw, resume cleanly right away.
    const isVisibleNow = typeof document !== 'undefined' && document.visibilityState === 'visible';
    if (isVisibleNow && state.controller === myController) {
      state.backgroundResumeTimer = setTimeout(() => {
        state.backgroundResumeTimer = undefined;
        const latest = jobs.find((j) => j.id === id);
        if (latest && latest.status === 'paused' && latest.pausedReason === 'background') {
          resumeTransfer(id);
        }
      }, BACKGROUND_RESUME_DELAY_MS);
    }
  };

  const runUploadJob = async (id: string, state: InternalJobState) => {
    const meta = state.retryMeta;
    if (meta.kind !== 'upload') return;

    const myController = state.controller;
    const runItems = [...meta.items];
    const resolveKeyForItem = (item: TraversedFile): string =>
      state.keyByItem?.get(item) ?? getUploadFileKey(item);
    const runItemKeys = new Set(runItems.map((item) => resolveKeyForItem(item)));

    const currentJob = jobs.find((j) => j.id === id);
    const label = currentJob?.label || deriveUploadLabel(runItems);
    state.backgroundedDuringRun = false;
    state.lastBackgroundAt = undefined;
    clearBackgroundResumeTimer(state);
    const preservedPercent = currentJob?.percent ?? 0;
    const totalFilesCount = currentJob?.files?.length || runItems.length;
    const originalTotalBytes = state.originalTotalBytes ?? currentJob?.totalBytes ?? estimateUploadBytes(runItems, meta.options);
    const previouslyCompletedBytes = (currentJob?.files ?? []).reduce(
      (sum, entry) => (entry.status === 'completed' ? sum + entry.size : sum),
      0
    );
    const previouslyCompletedCount = (currentJob?.files ?? []).filter(
      (entry) => entry.status === 'completed'
    ).length;
    const tracker = callbacks.createProgressTracker?.('upload', label);
    tracker?.start();

    const initialFiles = currentJob?.files?.map((entry) =>
      runItemKeys.has(entry.fileKey) && entry.status === 'failed'
        ? {
            ...entry,
            status: 'queued' as const,
            percent: 0,
            loadedBytes: 0,
            error: undefined,
            canRetry: false,
          }
        : entry
    );

    updateJob(id, {
      status: 'active',
      percent: preservedPercent,
      currentFileName: runItems[0]?.file.name,
      fileIndex: Math.min(totalFilesCount, previouslyCompletedCount + 1),
      totalFiles: totalFilesCount,
      totalBytes: originalTotalBytes,
      error: undefined,
      pausedReason: undefined,
      ...(initialFiles
        ? {
            files: initialFiles,
            uploadedCount: initialFiles.filter((f) => f.status === 'completed').length,
            failedCount: initialFiles.filter((f) => f.status === 'failed').length,
            skippedCount: initialFiles.filter((f) => f.status === 'skipped').length,
          }
        : { failedCount: 0 }),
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
      abenc2SessionCache: state.abenc2SessionCache,
      digestCache: state.digestCache,
      socketSemaphore,
      encryptionSemaphore,
      fileKeyResolver: resolveKeyForItem,
      onFileProgress: (updates: UploadFileProgressUpdate[]) => {
        if (state.controller !== myController || myController.signal.aborted || updates.length === 0) {
          return;
        }
        const liveJob = jobs.find((j) => j.id === id);
        if (!liveJob?.files || liveJob.files.length === 0) return;

        const updateByKey = new Map<string, UploadFileProgressUpdate>();
        for (const update of updates) {
          updateByKey.set(update.fileKey, update);
        }

        let fileIndexByKey = state.fileIndexByKey;
        if (!fileIndexByKey || fileIndexByKey.size !== liveJob.files.length) {
          fileIndexByKey = new Map<string, number>();
          for (let i = 0; i < liveJob.files.length; i++) {
            fileIndexByKey.set(liveJob.files[i].fileKey, i);
          }
          state.fileIndexByKey = fileIndexByKey;
        }

        let uploadedCount = liveJob.uploadedCount;
        let failedCount = liveJob.failedCount;
        let skippedCount = liveJob.skippedCount;
        if (uploadedCount === undefined || failedCount === undefined || skippedCount === undefined) {
          uploadedCount = 0;
          failedCount = 0;
          skippedCount = 0;
          for (const entry of liveJob.files) {
            if (entry.status === 'completed') uploadedCount++;
            else if (entry.status === 'failed') failedCount++;
            else if (entry.status === 'skipped') skippedCount++;
          }
        }

        let nextFiles: TransferFileEntry[] | null = null;

        for (const [fileKey, update] of updateByKey) {
          const index = fileIndexByKey.get(fileKey);
          if (index === undefined) continue;
          const sourceFiles = nextFiles ?? liveJob.files;
          const entry = sourceFiles[index];
          if (!entry || entry.fileKey !== fileKey) continue;
          if (entry.status === 'skipped' && update.status !== 'skipped') {
            continue;
          }
          if (update.status === 'completed' || update.status === 'skipped') {
            releaseRetainedFile(state, entry.fileKey, entry.relativePath);
          }
          if (!nextFiles) {
            nextFiles = liveJob.files.slice();
          }
          if (entry.status !== update.status) {
            if (entry.status === 'completed') uploadedCount--;
            else if (entry.status === 'failed') failedCount--;
            else if (entry.status === 'skipped') skippedCount--;

            if (update.status === 'completed') uploadedCount++;
            else if (update.status === 'failed') failedCount++;
            else if (update.status === 'skipped') skippedCount++;
          }
          nextFiles[index] = {
            ...entry,
            size: update.size > 0 ? update.size : entry.size,
            status: update.status,
            percent: update.percent,
            loadedBytes: update.loadedBytes,
            error: update.status === 'failed' ? update.error : undefined,
            canRetry: update.status === 'failed' && Boolean(state.fileByKey?.has(entry.fileKey)),
          };
        }

        if (!nextFiles) return;

        updateJob(id, {
          files: nextFiles,
          uploadedCount,
          failedCount,
          skippedCount,
        });
      },
    };

    try {
      const result = await uploadFn(
        runItems,
        meta.sender,
        (info: UploadProgressInfo) => {
          if (state.controller !== myController || myController.signal.aborted) return;
          const liveJob = jobs.find((j) => j.id === id);
          const batchTotalFiles = liveJob?.files?.length || info.totalFiles;
          const isSubsetRun = Boolean(liveJob?.files && runItems.length < liveJob.files.length);
          const effectiveLoadedBytes = isSubsetRun
            ? Math.min(originalTotalBytes, previouslyCompletedBytes + (info.loadedBytes ?? 0))
            : info.loadedBytes;
          const effectivePercent = isSubsetRun && originalTotalBytes > 0 && effectiveLoadedBytes !== undefined
            ? Math.min(99, Math.round((effectiveLoadedBytes / originalTotalBytes) * 100))
            : info.percent;
          const effectiveFileIndex = isSubsetRun
            ? Math.min(batchTotalFiles, previouslyCompletedCount + info.fileIndex)
            : info.fileIndex;
          tracker?.update(effectivePercent);
          if (
            effectiveLoadedBytes !== undefined &&
            effectiveLoadedBytes > (state.highWaterBytes ?? 0)
          ) {
            state.highWaterBytes = effectiveLoadedBytes;
            state.backgroundAutoResumes = 0;
          }
          updateJob(id, {
            percent: effectivePercent,
            currentFileName: info.currentFileName,
            fileIndex: effectiveFileIndex,
            totalFiles: batchTotalFiles,
            loadedBytes: effectiveLoadedBytes,
            ...(isSubsetRun
              ? { totalBytes: originalTotalBytes }
              : info.totalBytes !== undefined
                ? { totalBytes: info.totalBytes }
                : {}),
            speedMBs: info.speedMBs,
            elapsedSecs: info.elapsedSecs,
            etaSecs: info.etaSecs,
            waitingApproval: Boolean(info.waitingApproval),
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
          waitingApproval: false,
          speedMBs: undefined,
          etaSecs: undefined,
          error: undefined,
          canRetry: false,
        });
        callbacks.onToast?.(pauseToastMessage(pauseReason, label), 'info');
        return;
      }

      if (result.status === 'cancelled' || myController.signal.aborted) {
        state.chunkedFileIds?.clear();
        state.preparedFilesCache?.clear();
        state.abenc2SessionCache?.clear();
        state.digestCache?.clear();
        state.queuedRetryKeys?.clear();
        const liveJob = jobs.find((j) => j.id === id);
        let nextFiles = liveJob?.files;
        let canRetry = true;
        if (nextFiles) {
          nextFiles = nextFiles.map((entry) =>
            entry.status === 'uploading' || entry.status === 'encrypting'
              ? {
                  ...entry,
                  status: 'queued' as const,
                  percent: 0,
                  loadedBytes: 0,
                  canRetry: false,
                }
              : entry
          );
          const retryableItems = syncRetryItemsFromFiles(
            state,
            nextFiles,
            new Set<TransferFileStatus>(['queued', 'failed'])
          );
          canRetry = retryableItems.length > 0;
        }
        updateJob(id, {
          status: 'cancelled',
          speedMBs: undefined,
          etaSecs: undefined,
          pausedReason: undefined,
          waitingApproval: false,
          error: undefined,
          canRetry,
          ...(nextFiles
            ? {
                files: nextFiles,
                uploadedCount: nextFiles.filter((f) => f.status === 'completed').length,
                failedCount: nextFiles.filter((f) => f.status === 'failed').length,
                skippedCount: nextFiles.filter((f) => f.status === 'skipped').length,
              }
            : {}),
        });
        tracker?.fail(`Cancelled ${label}`);
        callbacks.onToast?.(`Upload cancelled: ${label}`, 'info');
        return;
      }

      // Reconcile per-file entries with UploadResult
      const failureErrorByKey = new Map<string, string>();
      for (const failure of result.failures ?? []) {
        failureErrorByKey.set(resolveKeyForItem(failure.item), failure.error || 'Upload failed');
      }
      for (const failedItem of result.failedItems ?? []) {
        const failedKey = resolveKeyForItem(failedItem);
        if (!failureErrorByKey.has(failedKey)) {
          failureErrorByKey.set(failedKey, result.error || 'Upload failed');
        }
      }

      const liveJob = jobs.find((j) => j.id === id);
      let reconciledFiles = liveJob?.files;
      if (reconciledFiles) {
        const markAllRunItemsFailed =
          (result.status === 'failed' || !result.ok) &&
          result.status !== 'partial' &&
          failureErrorByKey.size === 0;

        reconciledFiles = reconciledFiles.map((entry) => {
          if (!runItemKeys.has(entry.fileKey)) {
            return entry;
          }
          if (entry.status === 'skipped') {
            releaseRetainedFile(state, entry.fileKey, entry.relativePath);
            return entry;
          }
          const explicitError = failureErrorByKey.get(entry.fileKey);
          if (explicitError !== undefined || markAllRunItemsFailed) {
            return {
              ...entry,
              status: 'failed' as const,
              percent: 0,
              loadedBytes: 0,
              error: explicitError ?? result.error ?? 'Upload failed',
              canRetry: Boolean(state.fileByKey?.has(entry.fileKey)),
            };
          }
          releaseRetainedFile(state, entry.fileKey, entry.relativePath);
          return {
            ...entry,
            status: 'completed' as const,
            percent: 100,
            loadedBytes: entry.size,
            error: undefined,
            canRetry: false,
          };
        });
      }

      // If the user queued additional per-file retries while this run was active, run them next
      if (reconciledFiles && state.queuedRetryKeys && state.queuedRetryKeys.size > 0) {
        const queuedKeys = Array.from(state.queuedRetryKeys);
        state.queuedRetryKeys.clear();
        const nextRunItems: TraversedFile[] = [];
        for (const key of queuedKeys) {
          const item = state.fileByKey?.get(key);
          if (item) {
            nextRunItems.push(item);
          }
        }
        if (nextRunItems.length > 0) {
          state.retryMeta = {
            ...meta,
            items: nextRunItems,
          };
          clearBackgroundResumeTimer(state);
          state.backgroundedDuringRun = false;
          state.lastBackgroundAt = undefined;
          state.controller = new AbortController();
          state.started = false;
          updateJob(id, {
            status: 'queued',
            files: reconciledFiles,
            uploadedCount: reconciledFiles.filter((f) => f.status === 'completed').length,
            failedCount: reconciledFiles.filter((f) => f.status === 'failed').length,
            skippedCount: reconciledFiles.filter((f) => f.status === 'skipped').length,
            speedMBs: undefined,
            etaSecs: undefined,
            canRetry: false,
          });
          return;
        }
      }

      if (reconciledFiles) {
        const completedCount = reconciledFiles.filter((f) => f.status === 'completed').length;
        const skippedCount = reconciledFiles.filter((f) => f.status === 'skipped').length;
        const failedFiles = reconciledFiles.filter((f) => f.status === 'failed');

        if (failedFiles.length > 0) {
          const fallbackMsg =
            summarizeUploadFailures(reconciledFiles) ||
            `${failedFiles.length} file(s) failed to upload`;
          const msg =
            result.error && failedFiles.length === (result.failedItems?.length ?? 0)
              ? result.error
              : fallbackMsg;
          const allFailuresLookTransient = failedFiles.every((entry) =>
            isLikelyBackgroundNetworkFailure(entry.error ?? result.error)
          );
          if (
            allFailuresLookTransient &&
            shouldAutoPauseForBackground(liveJob, state, msg)
          ) {
            applyBackgroundAutoPause(
              id,
              state,
              myController,
              meta,
              label,
              reconciledFiles,
              originalTotalBytes
            );
            return;
          }
          const remainingRetryItems = syncRetryItemsFromFiles(state, reconciledFiles);
          const nextStatus: TransferStatus = completedCount > 0 ? 'partial' : 'failed';
          const completedBytes = reconciledFiles.reduce(
            (sum, entry) => (entry.status === 'completed' ? sum + entry.size : sum),
            0
          );
          updateJob(id, {
            status: nextStatus,
            files: reconciledFiles,
            loadedBytes: completedBytes,
            totalBytes: originalTotalBytes,
            durationMs: result.durationMs,
            avgSpeedMBs: result.avgSpeedMBs,
            uploadedCount: completedCount,
            failedCount: failedFiles.length,
            skippedCount,
            error: msg,
            canRetry: remainingRetryItems.length > 0,
            speedMBs: undefined,
            etaSecs: undefined,
            waitingApproval: false,
          });
          tracker?.fail(msg);
          callbacks.onToast?.(msg, nextStatus === 'partial' ? 'warning' : 'error');
          return;
        }

        const completedBytes = reconciledFiles.reduce(
          (sum, entry) => (entry.status === 'completed' ? sum + entry.size : sum),
          0
        );
        const finalBytes = completedBytes > 0 ? completedBytes : result.totalBytes;

        updateJob(id, {
          status: 'completed',
          percent: 100,
          currentFileName: 'Complete',
          waitingApproval: false,
          files: reconciledFiles,
          loadedBytes: finalBytes,
          totalBytes: originalTotalBytes > 0 ? originalTotalBytes : finalBytes,
          durationMs: result.durationMs,
          avgSpeedMBs: result.avgSpeedMBs,
          uploadedCount: completedCount,
          failedCount: 0,
          skippedCount,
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
            items: runItems,
            targetIds: meta.targetIds,
          });
        }

        const privateSuffix =
          meta.targetIds.length > 0
            ? ` privately to ${meta.targetIds.length} peer${meta.targetIds.length > 1 ? 's' : ''}`
            : '';
        const timingSuffix = ` (${formatByteCount(finalBytes)}) in ${formatDurationMs(result.durationMs)}${
          result.avgSpeedMBs > 0 ? ` · ${result.avgSpeedMBs} MB/s` : ''
        }`;
        const completionMessage = `Beamed ${label}${privateSuffix}${timingSuffix}`;
        tracker?.complete(completionMessage);
        callbacks.onToast?.(completionMessage, 'success');
        clearSensitiveState(state);
        return;
      }

      if (result.status === 'partial') {
        const msg = result.error || `${result.failedItems.length} file(s) failed to upload`;
        const failureList =
          result.failures && result.failures.length > 0
            ? result.failures
            : [{ error: result.error }];
        const allFailuresLookTransient = failureList.every((f) =>
          isLikelyBackgroundNetworkFailure(f.error || result.error)
        );
        if (
          allFailuresLookTransient &&
          shouldAutoPauseForBackground(jobs.find((j) => j.id === id), state, msg)
        ) {
          state.retryMeta = {
            ...meta,
            items: result.failedItems,
          };
          applyBackgroundAutoPause(
            id,
            state,
            myController,
            meta,
            label,
            undefined,
            originalTotalBytes
          );
          return;
        }
        state.retryMeta = {
          ...meta,
          items: result.failedItems,
        };
        updateJob(id, {
          status: 'partial',
          waitingApproval: false,
          durationMs: result.durationMs,
          avgSpeedMBs: result.avgSpeedMBs,
          uploadedCount: result.uploadedCount,
          failedCount: result.failedItems.length,
          error: msg,
          canRetry: result.failedItems.length > 0,
          speedMBs: undefined,
          etaSecs: undefined,
        });
        tracker?.fail(msg);
        callbacks.onToast?.(msg, 'warning');
        return;
      }

      if (result.status === 'failed' || !result.ok) {
        const msg = result.error || 'Upload failed';
        if (shouldAutoPauseForBackground(jobs.find((j) => j.id === id), state, msg)) {
          if (result.failedItems.length > 0) {
            state.retryMeta = {
              ...meta,
              items: result.failedItems,
            };
          }
          applyBackgroundAutoPause(
            id,
            state,
            myController,
            meta,
            label,
            undefined,
            originalTotalBytes
          );
          return;
        }
        if (result.failedItems.length > 0) {
          state.retryMeta = {
            ...meta,
            items: result.failedItems,
          };
        }
        updateJob(id, {
          status: 'failed',
          waitingApproval: false,
          durationMs: result.durationMs,
          uploadedCount: result.uploadedCount,
          failedCount: result.failedItems.length || runItems.length,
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
        waitingApproval: false,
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
          items: runItems,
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
          waitingApproval: false,
          speedMBs: undefined,
          etaSecs: undefined,
          error: undefined,
          canRetry: false,
        });
        callbacks.onToast?.(pauseToastMessage(pauseReason, label), 'info');
        return;
      }
      if (myController.signal.aborted) {
        state.chunkedFileIds?.clear();
        state.preparedFilesCache?.clear();
        state.abenc2SessionCache?.clear();
        state.digestCache?.clear();
        state.queuedRetryKeys?.clear();
        updateJob(id, {
          status: 'cancelled',
          speedMBs: undefined,
          etaSecs: undefined,
          pausedReason: undefined,
          waitingApproval: false,
          canRetry: true,
        });
        tracker?.fail(`Cancelled ${label}`);
        callbacks.onToast?.(`Upload cancelled: ${label}`, 'info');
        return;
      }
      const message = err?.message || 'Upload failed';
      const liveJob = jobs.find((j) => j.id === id);
      if (shouldAutoPauseForBackground(liveJob, state, message)) {
        applyBackgroundAutoPause(
          id,
          state,
          myController,
          meta,
          label,
          liveJob?.files,
          originalTotalBytes
        );
        return;
      }
      const failedFiles = liveJob?.files?.map((entry) =>
        runItemKeys.has(entry.fileKey) && entry.status !== 'completed' && entry.status !== 'skipped'
          ? {
              ...entry,
              status: 'failed' as const,
              percent: 0,
              loadedBytes: 0,
              error: message,
              canRetry: Boolean(state.fileByKey?.has(entry.fileKey)),
            }
          : entry
      );
      if (failedFiles) {
        syncRetryItemsFromFiles(state, failedFiles);
      }
      const completedCount = failedFiles?.filter((f) => f.status === 'completed').length ?? 0;
      const failedCount = failedFiles?.filter((f) => f.status === 'failed').length;
      const nextStatus: TransferStatus = completedCount > 0 ? 'partial' : 'failed';
      updateJob(id, {
        status: nextStatus,
        waitingApproval: false,
        error: message,
        canRetry: true,
        speedMBs: undefined,
        etaSecs: undefined,
        ...(failedFiles
          ? {
              files: failedFiles,
              uploadedCount: completedCount,
              failedCount,
              skippedCount: failedFiles.filter((f) => f.status === 'skipped').length,
            }
          : {}),
      });
      tracker?.fail(message);
      callbacks.onToast?.(message, nextStatus === 'partial' ? 'warning' : 'error');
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
    const state = internals.get(id);

    if (result.status === 'cancelled') {
      if (state?.downloadCheckpoint) {
        clearDownloadCheckpoint(state.downloadCheckpoint);
        state.downloadCheckpoint = undefined;
      }
      updateJob(id, {
        status: 'cancelled',
        percent: 0,
        loadedBytes: 0,
        hasCheckpoint: false,
        pausedReason: undefined,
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
      if (result.staleCheckpoint && state?.downloadCheckpoint) {
        clearDownloadCheckpoint(state.downloadCheckpoint);
        state.downloadCheckpoint = undefined;
      }
      const hasValidCheckpoint = Boolean(
        !result.staleCheckpoint &&
          state?.downloadCheckpoint &&
          state.downloadCheckpoint.completedRanges.size > 0
      );
      updateJob(id, {
        status: 'failed',
        httpStatus: result.httpStatus,
        error: errorMsg,
        canRetry: true,
        hasCheckpoint: hasValidCheckpoint,
        ...(result.staleCheckpoint ? { percent: 0, loadedBytes: 0 } : {}),
        speedMBs: undefined,
        etaSecs: undefined,
      });
      tracker?.fail(errorMsg);
      callbacks.onToast?.(errorMsg, result.staleCheckpoint ? 'warning' : 'error');
      return;
    }

    if (result.status === 'started_native') {
      if (state?.downloadCheckpoint) {
        clearDownloadCheckpoint(state.downloadCheckpoint);
        state.downloadCheckpoint = undefined;
      }
      const hint = result.saveHint || (isMobile ? mobileSaveHint : 'Browser Downloads folder');
      updateJob(id, {
        status: 'started_native',
        percent: 100,
        mode: 'native',
        canPause: false,
        hasCheckpoint: false,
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
    if (state?.downloadCheckpoint) {
      clearDownloadCheckpoint(state.downloadCheckpoint);
      state.downloadCheckpoint = undefined;
    }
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
      loadedBytes: extra.fileSize ?? existingJob.totalBytes,
      hasCheckpoint: false,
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

    const myController = state.controller;
    const currentJob = jobs.find((j) => j.id === id);
    const hasExistingCheckpoint = Boolean(
      state.downloadCheckpoint && state.downloadCheckpoint.completedRanges.size > 0
    );
    if (currentJob?.canPause && !state.downloadCheckpoint) {
      state.downloadCheckpoint = createDownloadCheckpoint(meta.fileSize ?? 0);
    }

    const tracker = callbacks.createProgressTracker?.('download', meta.filename);
    tracker?.start();

    updateJob(id, {
      status: 'active',
      percent: hasExistingCheckpoint ? (currentJob?.percent ?? 0) : 0,
      loadedBytes: hasExistingCheckpoint
        ? (state.downloadCheckpoint?.loadedBytes ?? currentJob?.loadedBytes ?? 0)
        : 0,
      pausedReason: undefined,
      error: undefined,
      httpStatus: undefined,
    });

    const downloadOptions: DownloadOptions = {
      mobileTurboParallel: meta.mobileTurboParallel,
      signal: myController.signal,
      socketSemaphore,
      deferBlobRevocation: true,
      checkpoint: state.downloadCheckpoint,
      isPauseAbort: () =>
        myController.signal.reason === 'pause' ||
        (state.controller === myController && Boolean(state.pauseRequested)),
      onCanPauseChange: (canPause: boolean) => {
        if (state.controller !== myController || myController.signal.aborted) return;
        if (!canPause) {
          if (state.downloadCheckpoint) {
            clearDownloadCheckpoint(state.downloadCheckpoint);
            state.downloadCheckpoint = undefined;
          }
          updateJob(id, { canPause: false, hasCheckpoint: false });
        } else {
          if (!state.downloadCheckpoint && downloadOptions.checkpoint) {
            state.downloadCheckpoint = downloadOptions.checkpoint;
          }
          updateJob(id, { canPause: true });
        }
      },
    };

    const applyPausedDownloadState = () => {
      const pauseReason = state.pauseReason || 'manual';
      const hasCheckpoint = Boolean(
        state.downloadCheckpoint && state.downloadCheckpoint.completedRanges.size > 0
      );
      const preservedLoaded = hasCheckpoint ? (state.downloadCheckpoint?.loadedBytes ?? 0) : 0;
      const preservedPercent =
        hasCheckpoint && preservedLoaded > 0 && meta.fileSize && meta.fileSize > 0
          ? Math.min(99, Math.round((preservedLoaded / meta.fileSize) * 100))
          : 0;
      updateJob(id, {
        status: 'paused',
        pausedReason: pauseReason,
        percent: preservedPercent,
        loadedBytes: preservedLoaded,
        hasCheckpoint,
        speedMBs: undefined,
        etaSecs: undefined,
        error: undefined,
        canRetry: false,
      });
      callbacks.onToast?.(
        pauseReason === 'offline' ? `Connection lost: paused ${meta.filename}` : `Paused ${meta.filename}`,
        'info'
      );
    };

    try {
      const result = await downloadFn(
        meta.path,
        meta.filename,
        meta.fileSize,
        (info: DownloadProgressInfo) => {
          if (state.controller !== myController || myController.signal.aborted) return;
          tracker?.update(info.percent);
          const resolvedLoadedBytes =
            info.loadedBytes !== undefined
              ? info.loadedBytes
              : meta.fileSize && meta.fileSize > 0
                ? Math.round((meta.fileSize * info.percent) / 100)
                : undefined;
          updateJob(id, {
            percent: info.percent,
            ...(resolvedLoadedBytes !== undefined ? { loadedBytes: resolvedLoadedBytes } : {}),
            speedMBs: info.speedMBs,
            elapsedSecs: info.elapsedSecs,
            etaSecs: info.etaSecs,
          });
        },
        undefined,
        downloadOptions
      );

      if (state.controller !== myController) {
        return;
      }

      if (state.pauseRequested) {
        applyPausedDownloadState();
        return;
      }

      handleDownloadOutcome(id, meta.filename, result, tracker, {
        path: meta.path,
        trackingKey: meta.trackingKey,
        fileSize: meta.fileSize,
      });
    } catch (err: any) {
      if (state.controller !== myController) {
        return;
      }
      if (state.pauseRequested) {
        applyPausedDownloadState();
        return;
      }
      const result: DownloadResult = myController.signal.aborted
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

    const { files, fileByKey, keyByItem, fileIndexByKey } = buildUploadFileRegistry(input.items, clonedOptions);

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
      uploadedCount: 0,
      failedCount: 0,
      skippedCount: 0,
      files,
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
      preparedFilesCache: canPause && clonedOptions?.e2ee?.encryptFile ? new Map() : undefined,
      abenc2SessionCache: canPause && clonedOptions?.e2ee ? new Map() : undefined,
      digestCache: new Map(),
      fileByKey,
      keyByItem,
      fileIndexByKey,
      queuedRetryKeys: new Set(),
      originalTotalBytes: totalBytes,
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
    const canPause = canDownloadPause(
      input.path,
      input.fileSize,
      input.mobileTurboParallel
    );

    const job: TransferJob = {
      id,
      kind: 'download',
      label,
      trackingKey,
      status: 'queued',
      percent: 0,
      loadedBytes: 0,
      totalBytes: input.fileSize,
      canPause,
      hasCheckpoint: false,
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
      pauseRequested: false,
      downloadCheckpoint: canPause ? createDownloadCheckpoint(input.fileSize ?? 0) : undefined,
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
    if ((job.kind !== 'upload' && job.kind !== 'download') || !job.canPause) return;
    if (job.status !== 'active' && job.status !== 'queued') return;

    clearBackgroundResumeTimer(state);
    state.pauseRequested = true;
    state.pauseReason = reason;

    if (job.status === 'active') {
      state.controller.abort('pause');
      const downloadPausePatch: Partial<TransferJob> = {};
      if (job.kind === 'download') {
        const hasCheckpoint = Boolean(
          state.downloadCheckpoint && state.downloadCheckpoint.completedRanges.size > 0
        );
        const preservedLoaded = hasCheckpoint ? (state.downloadCheckpoint?.loadedBytes ?? 0) : 0;
        const fileSize = state.retryMeta.kind === 'download' ? state.retryMeta.fileSize : job.totalBytes;
        const preservedPercent =
          hasCheckpoint && preservedLoaded > 0 && fileSize && fileSize > 0
            ? Math.min(99, Math.round((preservedLoaded / fileSize) * 100))
            : 0;
        downloadPausePatch.hasCheckpoint = hasCheckpoint;
        downloadPausePatch.loadedBytes = preservedLoaded;
        downloadPausePatch.percent = preservedPercent;
      }
      updateJob(id, {
        status: 'paused',
        pausedReason: reason,
        ...downloadPausePatch,
        speedMBs: undefined,
        etaSecs: undefined,
        error: undefined,
        canRetry: false,
      });
      pumpQueue();
      return;
    }

    // Queued transfer paused before starting
    state.started = true;
    updateJob(id, {
      status: 'paused',
      pausedReason: reason,
      speedMBs: undefined,
      etaSecs: undefined,
      error: undefined,
      canRetry: false,
    });
    callbacks.onToast?.(pauseToastMessage(reason, job.label), 'info');
    pumpQueue();
  };

  const pauseTransfer = (id: string) => {
    pauseTransferInternal(id, 'manual');
  };

  const resumeTransfer = (id: string) => {
    const job = jobs.find((j) => j.id === id);
    const state = internals.get(id);
    if (!job || !state) return;
    if (job.kind !== 'upload' && !(job.kind === 'download' && job.canPause)) return;
    if (job.status !== 'paused' && job.status !== 'failed' && job.status !== 'partial') return;

    clearBackgroundResumeTimer(state);
    state.backgroundedDuringRun = false;
    state.lastBackgroundAt = undefined;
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
      if (job.files && job.files.length > 0) {
        patch.totalFiles = job.files.length;
        patch.totalBytes = state.originalTotalBytes ?? job.totalBytes;
        patch.currentFileName = state.retryMeta.items[0]?.file.name;
        patch.fileIndex = Math.min(
          job.files.length,
          job.files.filter((f) => f.status === 'completed').length + 1
        );
      } else {
        patch.totalFiles = state.retryMeta.items.length;
        patch.totalBytes = estimateUploadBytes(state.retryMeta.items, state.retryMeta.options);
        patch.currentFileName = state.retryMeta.items[0]?.file.name;
        patch.fileIndex = 1;
      }
    }

    updateJob(id, patch);
    pumpQueue();
  };

  const cancelTransfer = (id: string) => {
    const job = jobs.find((j) => j.id === id);
    const state = internals.get(id);
    if (!job || !state) return;
    if (job.status !== 'queued' && job.status !== 'active' && job.status !== 'paused') return;

    clearBackgroundResumeTimer(state);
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
      state.abenc2SessionCache?.clear();
      state.digestCache?.clear();
      if (state.downloadCheckpoint) {
        clearDownloadCheckpoint(state.downloadCheckpoint);
        state.downloadCheckpoint = undefined;
      }
      state.started = true;
      updateJob(id, {
        status: 'cancelled',
        percent: 0,
        loadedBytes: 0,
        hasCheckpoint: false,
        pausedReason: undefined,
        canRetry: true,
        speedMBs: undefined,
        etaSecs: undefined,
      });
      callbacks.onToast?.(
        job.kind === 'download' ? `Download cancelled: ${job.label}` : `Upload cancelled: ${job.label}`,
        'info'
      );
      pumpQueue();
      return;
    }

    state.controller.abort('cancel');
    if (job.status === 'queued') {
      state.digestCache?.clear();
      if (state.downloadCheckpoint) {
        clearDownloadCheckpoint(state.downloadCheckpoint);
        state.downloadCheckpoint = undefined;
      }
      state.started = true;
      updateJob(id, {
        status: 'cancelled',
        hasCheckpoint: false,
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
    clearBackgroundResumeTimer(state);
    state.backgroundedDuringRun = false;
    state.lastBackgroundAt = undefined;
    const nextController = new AbortController();
    state.controller = nextController;
    state.started = false;
    state.pauseRequested = false;
    state.pauseReason = undefined;

    if (job.kind === 'download' && job.status === 'cancelled' && state.downloadCheckpoint) {
      clearDownloadCheckpoint(state.downloadCheckpoint);
      state.downloadCheckpoint = undefined;
    }

    const preservePercent =
      Boolean(job.canPause) &&
      (job.status === 'failed' || job.status === 'partial') &&
      (job.kind === 'upload' ||
        (job.kind === 'download' &&
          Boolean(state.downloadCheckpoint && state.downloadCheckpoint.completedRanges.size > 0)));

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
      if (job.files && job.files.length > 0) {
        const retryStatuses =
          job.status === 'cancelled'
            ? new Set<TransferFileStatus>(['queued', 'failed'])
            : new Set<TransferFileStatus>(['failed']);
        const itemsToRetry = syncRetryItemsFromFiles(state, job.files, retryStatuses);
        if (itemsToRetry.length === 0) return;
        const retryKeys = new Set(
          itemsToRetry.map((item) => state.keyByItem?.get(item) ?? getUploadFileKey(item))
        );
        patch.files = job.files.map((entry) =>
          retryKeys.has(entry.fileKey)
            ? {
                ...entry,
                status: 'queued' as const,
                percent: 0,
                loadedBytes: 0,
                error: undefined,
                canRetry: false,
              }
            : entry
        );
        patch.totalFiles = job.files.length;
        patch.totalBytes = state.originalTotalBytes ?? job.totalBytes;
        patch.currentFileName = itemsToRetry[0]?.file.name;
        patch.fileIndex = Math.min(
          job.files.length,
          job.files.filter((f) => f.status === 'completed').length + 1
        );
        patch.failedCount = 0;
      } else {
        patch.totalFiles = state.retryMeta.items.length;
        patch.totalBytes = estimateUploadBytes(state.retryMeta.items, state.retryMeta.options);
        patch.currentFileName = state.retryMeta.items[0]?.file.name;
        patch.fileIndex = 1;
      }
    }

    updateJob(id, patch);
    pumpQueue();
  };

  const retryTransferFile = (jobId: string, fileKey: string) => {
    const job = jobs.find((j) => j.id === jobId);
    const state = internals.get(jobId);
    if (!job || !state) return;
    if (job.kind !== 'upload' || state.retryMeta.kind !== 'upload') return;
    if (!job.files || job.files.length === 0) return;

    const target = job.files.find((entry) => entry.fileKey === fileKey);
    if (!target || target.status !== 'failed') return;

    const item = state.fileByKey?.get(fileKey);
    if (!item) return;

    const nextFiles = job.files.map((entry) =>
      entry.fileKey === fileKey
        ? {
            ...entry,
            status: 'queued' as const,
            percent: 0,
            loadedBytes: 0,
            error: undefined,
            canRetry: false,
          }
        : entry
    );
    const remainingFailedCount = nextFiles.filter((f) => f.status === 'failed').length;

    if (job.status === 'active' || job.status === 'queued') {
      if (!state.queuedRetryKeys) {
        state.queuedRetryKeys = new Set();
      }
      state.queuedRetryKeys.add(fileKey);
      updateJob(jobId, {
        files: nextFiles,
        failedCount: remainingFailedCount,
      });
      return;
    }

    if (job.status !== 'partial' && job.status !== 'failed' && job.status !== 'cancelled') {
      return;
    }

    revokeStateBlobUrl(state);
    clearBackgroundResumeTimer(state);
    state.backgroundedDuringRun = false;
    state.lastBackgroundAt = undefined;
    state.controller = new AbortController();
    state.started = false;
    state.pauseRequested = false;
    state.pauseReason = undefined;
    state.retryMeta = {
      ...state.retryMeta,
      items: [item],
    };

    const completedBytes = nextFiles.reduce(
      (sum, entry) => (entry.status === 'completed' ? sum + entry.size : sum),
      0
    );
    const totalBytes = state.originalTotalBytes ?? job.totalBytes ?? 0;
    const completedPercent =
      totalBytes > 0 ? Math.min(99, Math.round((completedBytes / totalBytes) * 100)) : 0;

    updateJob(jobId, {
      status: 'queued',
      files: nextFiles,
      percent: completedPercent,
      loadedBytes: completedBytes,
      totalBytes,
      totalFiles: nextFiles.length,
      currentFileName: item.file.name,
      fileIndex: Math.min(
        nextFiles.length,
        nextFiles.filter((f) => f.status === 'completed').length + 1
      ),
      failedCount: remainingFailedCount,
      error: undefined,
      pausedReason: undefined,
      speedMBs: undefined,
      etaSecs: undefined,
      elapsedSecs: undefined,
      canRetry: false,
    });
    pumpQueue();
  };

  const skipTransferFile = (jobId: string, fileKey: string) => {
    const job = jobs.find((j) => j.id === jobId);
    const state = internals.get(jobId);
    if (!job || !state) return;
    if (job.kind !== 'upload' || state.retryMeta.kind !== 'upload') return;
    if (!job.files || job.files.length === 0) return;

    const target = job.files.find((entry) => entry.fileKey === fileKey);
    if (!target || target.status !== 'failed') return;

    releaseRetainedFile(state, fileKey, target.relativePath);
    state.queuedRetryKeys?.delete(fileKey);

    const nextFiles = job.files.map((entry) =>
      entry.fileKey === fileKey
        ? {
            ...entry,
            status: 'skipped' as const,
            percent: 0,
            loadedBytes: 0,
            error: undefined,
            canRetry: false,
          }
        : entry
    );

    const completedCount = nextFiles.filter((f) => f.status === 'completed').length;
    const skippedCount = nextFiles.filter((f) => f.status === 'skipped').length;
    const failedFiles = nextFiles.filter((f) => f.status === 'failed');
    const inFlightCount = nextFiles.filter(
      (f) => f.status === 'queued' || f.status === 'encrypting' || f.status === 'uploading'
    ).length;

    if (job.status === 'active' || job.status === 'queued' || job.status === 'paused') {
      updateJob(jobId, {
        files: nextFiles,
        uploadedCount: completedCount,
        failedCount: failedFiles.length,
        skippedCount,
      });
      return;
    }

    const remainingRetryItems = syncRetryItemsFromFiles(state, nextFiles);

    if (failedFiles.length === 0 && inFlightCount === 0) {
      const completedBytes = nextFiles.reduce(
        (sum, entry) => (entry.status === 'completed' ? sum + entry.size : sum),
        0
      );
      updateJob(jobId, {
        status: 'completed',
        percent: 100,
        currentFileName: 'Complete',
        files: nextFiles,
        loadedBytes: completedBytes,
        uploadedCount: completedCount,
        failedCount: 0,
        skippedCount,
        error: undefined,
        pausedReason: undefined,
        canRetry: false,
        speedMBs: undefined,
        etaSecs: 0,
      });
      clearSensitiveState(state);
      return;
    }

    const nextStatus: TransferStatus = completedCount > 0 ? 'partial' : 'failed';
    updateJob(jobId, {
      status: nextStatus,
      files: nextFiles,
      uploadedCount: completedCount,
      failedCount: failedFiles.length,
      skippedCount,
      error: summarizeUploadFailures(nextFiles),
      canRetry: remainingRetryItems.length > 0,
    });
  };

  const redownloadTransfer = (id: string) => {
    const job = jobs.find((j) => j.id === id);
    const state = internals.get(id);
    if (!job || !state) return;
    if (job.kind !== 'download' || job.isEncryptedSource) return;
    if (state.retryMeta.kind !== 'download' && state.retryMeta.kind !== 'batch_zip') return;
    if (job.status === 'active' || job.status === 'queued') return;

    revokeStateBlobUrl(state);
    clearBackgroundResumeTimer(state);
    state.backgroundedDuringRun = false;
    state.lastBackgroundAt = undefined;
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
      if ((job.kind === 'upload' || job.kind === 'download') && job.canPause && job.status === 'active') {
        pauseTransferInternal(job.id, 'offline');
      }
    }
  };

  const handleOnline = () => {
    for (const job of [...jobs]) {
      if (
        (job.kind === 'upload' || job.kind === 'download') &&
        job.status === 'paused' &&
        (job.pausedReason === 'offline' || (job.kind === 'upload' && job.pausedReason === 'background'))
      ) {
        resumeTransfer(job.id);
      }
    }
  };

  const handlePageHidden = () => {
    const now = Date.now();
    for (const job of [...jobs]) {
      if (job.kind !== 'upload' || !job.canPause || job.status !== 'active') continue;
      const state = internals.get(job.id);
      if (!state) continue;
      state.backgroundedDuringRun = true;
      state.lastBackgroundAt = now;
      // Extend server chunk TTL before iOS Safari suspends the tab.
      if (state.chunkedFileIds && state.chunkedFileIds.size > 0) {
        for (const fileId of state.chunkedFileIds) {
          void notifyServerPauseChunkedUpload(fileId);
        }
      }
    }
  };

  const handlePageVisible = () => {
    const now = Date.now();
    for (const job of [...jobs]) {
      const state = internals.get(job.id);
      if (!state) continue;
      if (job.kind === 'upload' && job.status === 'active' && state.backgroundedDuringRun) {
        // Refresh grace window so sockets that fail immediately upon screen unlock still auto-recover.
        state.lastBackgroundAt = now;
      }
      if (
        job.kind === 'upload' &&
        job.status === 'paused' &&
        (job.pausedReason === 'background' || job.pausedReason === 'offline')
      ) {
        resumeTransfer(job.id);
      }
    }
  };

  const handleVisibilityChange = () => {
    if (typeof document === 'undefined') return;
    if (document.visibilityState === 'hidden') {
      handlePageHidden();
    } else if (document.visibilityState === 'visible') {
      handlePageVisible();
    }
  };

  const hasWindowEvents =
    typeof window !== 'undefined' &&
    typeof window.addEventListener === 'function' &&
    typeof window.removeEventListener === 'function';

  const hasDocumentEvents =
    typeof document !== 'undefined' &&
    typeof document.addEventListener === 'function' &&
    typeof document.removeEventListener === 'function';

  if (hasWindowEvents) {
    window.addEventListener('offline', handleOffline);
    window.addEventListener('online', handleOnline);
    window.addEventListener('pagehide', handlePageHidden);
    window.addEventListener('pageshow', handlePageVisible);
  }

  if (hasDocumentEvents) {
    document.addEventListener('visibilitychange', handleVisibilityChange);
  }

  const destroy = () => {
    for (const state of internals.values()) {
      clearBackgroundResumeTimer(state);
    }
    if (hasWindowEvents) {
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('pagehide', handlePageHidden);
      window.removeEventListener('pageshow', handlePageVisible);
    }
    if (hasDocumentEvents) {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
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
    retryTransferFile,
    skipTransferFile,
    redownloadTransfer,
    dismissTransfer,
    clearCompleted,
    setCallbacks,
    getSnapshot,
    subscribe,
    destroy,
  };
}
