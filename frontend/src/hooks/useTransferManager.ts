import { createContext, use, useContext, useSyncExternalStore } from 'react';
import type {
  TransferBatchZipInput,
  TransferCompletedDownloadInput,
  TransferDownloadInput,
  TransferJob,
  TransferManager,
  TransferManagerCallbacks,
  TransferManagerSnapshot,
  TransferUploadInput,
} from '../utils/transferManager';

export interface TransferManagerActions {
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
}

export interface TransferManagerContextValue
  extends TransferManagerSnapshot,
    TransferManagerActions {
  getActiveDownloadForKey: (trackingKey: string) => TransferJob | undefined;
}

export interface TransferManagerStore extends TransferManagerActions {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => TransferManagerSnapshot;
  getActiveDownloadForKey: (trackingKey: string) => TransferJob | undefined;
}

/**
 * Builds an O(1) lookup map of active/queued download jobs keyed by `trackingKey`,
 * preserving first-match semantics equivalent to `jobs.find(...)`.
 */
export function buildActiveDownloadIndex(
  jobs: readonly TransferJob[]
): Map<string, TransferJob> {
  const index = new Map<string, TransferJob>();
  for (let i = 0; i < jobs.length; i += 1) {
    const job = jobs[i];
    if (
      job.kind === 'download' &&
      job.trackingKey !== undefined &&
      (job.status === 'active' || job.status === 'queued') &&
      !index.has(job.trackingKey)
    ) {
      index.set(job.trackingKey, job);
    }
  }
  return index;
}

/**
 * Wraps a TransferManager with a stable store interface that caches the
 * active-download index once per snapshot reference.
 */
export function createTransferManagerStore(
  manager: Pick<
    TransferManager,
    | 'subscribe'
    | 'getSnapshot'
    | 'enqueueUpload'
    | 'enqueueDownload'
    | 'enqueueBatchZipDownload'
    | 'recordCompletedDownload'
    | 'pauseTransfer'
    | 'resumeTransfer'
    | 'cancelTransfer'
    | 'retryTransfer'
    | 'retryTransferFile'
    | 'skipTransferFile'
    | 'redownloadTransfer'
    | 'dismissTransfer'
    | 'clearCompleted'
    | 'setCallbacks'
  >
): TransferManagerStore {
  let cachedSnapshot: TransferManagerSnapshot | null = null;
  let cachedActiveDownloads: Map<string, TransferJob> = new Map();

  const getActiveDownloadForKey = (trackingKey: string): TransferJob | undefined => {
    const currentSnapshot = manager.getSnapshot();
    if (currentSnapshot !== cachedSnapshot) {
      cachedSnapshot = currentSnapshot;
      cachedActiveDownloads = buildActiveDownloadIndex(currentSnapshot.jobs);
    }
    return cachedActiveDownloads.get(trackingKey);
  };

  return {
    subscribe: manager.subscribe,
    getSnapshot: manager.getSnapshot,
    getActiveDownloadForKey,
    enqueueUpload: manager.enqueueUpload,
    enqueueDownload: manager.enqueueDownload,
    enqueueBatchZipDownload: manager.enqueueBatchZipDownload,
    recordCompletedDownload: manager.recordCompletedDownload,
    pauseTransfer: manager.pauseTransfer,
    resumeTransfer: manager.resumeTransfer,
    cancelTransfer: manager.cancelTransfer,
    retryTransfer: manager.retryTransfer,
    retryTransferFile: manager.retryTransferFile,
    skipTransferFile: manager.skipTransferFile,
    redownloadTransfer: manager.redownloadTransfer,
    dismissTransfer: manager.dismissTransfer,
    clearCompleted: manager.clearCompleted,
    setCallbacks: manager.setCallbacks,
  };
}

export const TransferManagerContext = createContext<TransferManagerContextValue | null>(null);
export const TransferManagerStoreContext = createContext<TransferManagerStore | null>(null);

export function useTransferManager(): TransferManagerContextValue {
  const ctx = useContext(TransferManagerContext);
  if (!ctx) {
    throw new Error('useTransferManager must be used within a TransferManagerProvider');
  }
  return ctx;
}

/**
 * Returns stable transfer action methods without subscribing to volatile
 * transfer snapshot updates when rendered inside `TransferManagerProvider`.
 * Falls back cleanly to `TransferManagerContext` in mocked tests.
 */
export function useTransferActions(): TransferManagerActions {
  const store = useContext(TransferManagerStoreContext);
  if (store) {
    return store;
  }
  const legacyCtx = use(TransferManagerContext);
  if (legacyCtx) {
    return legacyCtx;
  }
  throw new Error('useTransferActions must be used within a TransferManagerProvider');
}

const noopSubscribe = () => () => {};

/**
 * Subscribes only to the active/queued download job matching `trackingKey`.
 * Falls back to `fallbackGetActiveDownload` or `TransferManagerContext` when
 * rendered outside `TransferManagerProvider`.
 */
export function useActiveDownloadForKey(
  trackingKey: string | null | undefined,
  fallbackGetActiveDownload?: (trackingKey: string) => TransferJob | undefined
): TransferJob | undefined {
  const store = useContext(TransferManagerStoreContext);
  const hasKey = trackingKey !== null && trackingKey !== undefined;

  const activeFromStore = useSyncExternalStore(
    store ? store.subscribe : noopSubscribe,
    () => (store && hasKey ? store.getActiveDownloadForKey(trackingKey) : undefined),
    () => (store && hasKey ? store.getActiveDownloadForKey(trackingKey) : undefined)
  );

  if (store) {
    return activeFromStore;
  }

  if (fallbackGetActiveDownload) {
    return hasKey ? fallbackGetActiveDownload(trackingKey) : undefined;
  }

  const legacyCtx = use(TransferManagerContext);
  if (legacyCtx && hasKey) {
    return legacyCtx.getActiveDownloadForKey(trackingKey);
  }

  return undefined;
}
