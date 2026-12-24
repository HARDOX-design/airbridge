import type {
  TransferBatchZipInput,
  TransferCompletedDownloadInput,
  TransferDownloadInput,
  TransferKind,
  TransferManager,
  TransferManagerCallbacks,
  TransferManagerDeps,
  TransferManagerSnapshot,
  TransferUploadInput,
} from './transferManager';

export interface TransferManagerModule {
  createTransferManager: (deps?: TransferManagerDeps) => TransferManager;
}

export interface LazyTransferManagerOptions {
  callbacks?: TransferManagerCallbacks;
  loadModule?: () => Promise<TransferManagerModule>;
}

export interface LazyTransferManager extends TransferManager {
  attach: () => () => void;
  isLoaded: () => boolean;
}

const IDLE_SNAPSHOT: TransferManagerSnapshot = Object.freeze({
  jobs: [],
  activeCount: 0,
  queuedCount: 0,
  pausedCount: 0,
  failedCount: 0,
  completedCount: 0,
});

const LOAD_ERROR_MESSAGE =
  'Failed to load transfer engine. Please check your connection and try again.';

type PendingOp =
  | { type: 'enqueueUpload'; input: TransferUploadInput; pendingId: string }
  | { type: 'enqueueDownload'; input: TransferDownloadInput; pendingId: string }
  | { type: 'enqueueBatchZipDownload'; input: TransferBatchZipInput; pendingId: string }
  | { type: 'recordCompletedDownload'; input: TransferCompletedDownloadInput; pendingId: string }
  | { type: 'setCallbacks'; callbacks: TransferManagerCallbacks }
  | { type: 'pauseTransfer'; id: string }
  | { type: 'resumeTransfer'; id: string }
  | { type: 'cancelTransfer'; id: string }
  | { type: 'retryTransfer'; id: string }
  | { type: 'retryTransferFile'; jobId: string; fileKey: string }
  | { type: 'skipTransferFile'; jobId: string; fileKey: string }
  | { type: 'redownloadTransfer'; id: string }
  | { type: 'dismissTransfer'; id: string }
  | { type: 'clearCompleted' };

let pendingIdSeq = 0;

function generatePendingTransferId(kind: TransferKind): string {
  pendingIdSeq += 1;
  return `pending_${kind}_${Date.now()}_${pendingIdSeq}`;
}

export function createLazyTransferManager(
  options: LazyTransferManagerOptions = {}
): LazyTransferManager {
  const loadModule = options.loadModule ?? (() => import('./transferManager'));

  let manager: TransferManager | null = null;
  let loadPromise: Promise<void> | null = null;
  let unsubscribeManager: (() => void) | null = null;
  let latestCallbacks: TransferManagerCallbacks | undefined = options.callbacks;
  let destroyed = false;

  const listeners = new Set<() => void>();
  const pendingOps: PendingOp[] = [];
  const pendingIdToRealId = new Map<string, string>();

  const notifyListeners = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  const resolveId = (id: string): string => pendingIdToRealId.get(id) ?? id;

  const ensureLoaded = () => {
    if (destroyed || manager || loadPromise) {
      return;
    }

    const initialCallbacks = latestCallbacks;
    loadPromise = loadModule().then(
      (mod) => {
        if (destroyed) {
          loadPromise = null;
          pendingOps.length = 0;
          pendingIdToRealId.clear();
          return;
        }

        const created = mod.createTransferManager({ callbacks: initialCallbacks });
        if (destroyed) {
          created.destroy();
          loadPromise = null;
          pendingOps.length = 0;
          pendingIdToRealId.clear();
          return;
        }

        manager = created;
        unsubscribeManager = created.subscribe(notifyListeners);

        const opsToReplay = pendingOps.splice(0, pendingOps.length);
        for (const op of opsToReplay) {
          if (destroyed) {
            break;
          }
          switch (op.type) {
            case 'enqueueUpload': {
              const realId = created.enqueueUpload(op.input);
              pendingIdToRealId.set(op.pendingId, realId);
              break;
            }
            case 'enqueueDownload': {
              const realId = created.enqueueDownload(op.input);
              pendingIdToRealId.set(op.pendingId, realId);
              break;
            }
            case 'enqueueBatchZipDownload': {
              const realId = created.enqueueBatchZipDownload(op.input);
              pendingIdToRealId.set(op.pendingId, realId);
              break;
            }
            case 'recordCompletedDownload': {
              const realId = created.recordCompletedDownload(op.input);
              pendingIdToRealId.set(op.pendingId, realId);
              break;
            }
            case 'setCallbacks': {
              created.setCallbacks(op.callbacks);
              break;
            }
            case 'pauseTransfer': {
              created.pauseTransfer(resolveId(op.id));
              break;
            }
            case 'resumeTransfer': {
              created.resumeTransfer(resolveId(op.id));
              break;
            }
            case 'cancelTransfer': {
              created.cancelTransfer(resolveId(op.id));
              break;
            }
            case 'retryTransfer': {
              created.retryTransfer(resolveId(op.id));
              break;
            }
            case 'retryTransferFile': {
              created.retryTransferFile(resolveId(op.jobId), op.fileKey);
              break;
            }
            case 'skipTransferFile': {
              created.skipTransferFile(resolveId(op.jobId), op.fileKey);
              break;
            }
            case 'redownloadTransfer': {
              created.redownloadTransfer(resolveId(op.id));
              break;
            }
            case 'dismissTransfer': {
              created.dismissTransfer(resolveId(op.id));
              break;
            }
            case 'clearCompleted': {
              created.clearCompleted();
              break;
            }
          }
        }

        if (!destroyed) {
          notifyListeners();
        }
      },
      () => {
        loadPromise = null;
        pendingOps.length = 0;
        pendingIdToRealId.clear();
        if (destroyed) {
          return;
        }
        latestCallbacks?.onToast?.(LOAD_ERROR_MESSAGE, 'error');
      }
    );
  };

  const enqueueUpload = (input: TransferUploadInput): string => {
    if (manager) {
      return manager.enqueueUpload(input);
    }
    const pendingId = generatePendingTransferId('upload');
    if (destroyed) {
      return pendingId;
    }
    pendingOps.push({ type: 'enqueueUpload', input, pendingId });
    ensureLoaded();
    return pendingId;
  };

  const enqueueDownload = (input: TransferDownloadInput): string => {
    if (manager) {
      return manager.enqueueDownload(input);
    }
    const pendingId = generatePendingTransferId('download');
    if (destroyed) {
      return pendingId;
    }
    pendingOps.push({ type: 'enqueueDownload', input, pendingId });
    ensureLoaded();
    return pendingId;
  };

  const enqueueBatchZipDownload = (input: TransferBatchZipInput): string => {
    if (manager) {
      return manager.enqueueBatchZipDownload(input);
    }
    const pendingId = generatePendingTransferId('download');
    if (destroyed) {
      return pendingId;
    }
    pendingOps.push({ type: 'enqueueBatchZipDownload', input, pendingId });
    ensureLoaded();
    return pendingId;
  };

  const recordCompletedDownload = (input: TransferCompletedDownloadInput): string => {
    if (manager) {
      return manager.recordCompletedDownload(input);
    }
    const pendingId = generatePendingTransferId('download');
    if (destroyed) {
      return pendingId;
    }
    pendingOps.push({ type: 'recordCompletedDownload', input, pendingId });
    ensureLoaded();
    return pendingId;
  };

  const setCallbacks = (callbacks: TransferManagerCallbacks) => {
    latestCallbacks = callbacks;
    if (manager) {
      manager.setCallbacks(callbacks);
      return;
    }
    if (loadPromise && !destroyed) {
      pendingOps.push({ type: 'setCallbacks', callbacks });
    }
  };

  const pauseTransfer = (id: string) => {
    if (manager) {
      manager.pauseTransfer(resolveId(id));
    } else if (loadPromise && !destroyed) {
      pendingOps.push({ type: 'pauseTransfer', id });
    }
  };

  const resumeTransfer = (id: string) => {
    if (manager) {
      manager.resumeTransfer(resolveId(id));
    } else if (loadPromise && !destroyed) {
      pendingOps.push({ type: 'resumeTransfer', id });
    }
  };

  const cancelTransfer = (id: string) => {
    if (manager) {
      manager.cancelTransfer(resolveId(id));
    } else if (loadPromise && !destroyed) {
      pendingOps.push({ type: 'cancelTransfer', id });
    }
  };

  const retryTransfer = (id: string) => {
    if (manager) {
      manager.retryTransfer(resolveId(id));
    } else if (loadPromise && !destroyed) {
      pendingOps.push({ type: 'retryTransfer', id });
    }
  };

  const retryTransferFile = (jobId: string, fileKey: string) => {
    if (manager) {
      manager.retryTransferFile(resolveId(jobId), fileKey);
    } else if (loadPromise && !destroyed) {
      pendingOps.push({ type: 'retryTransferFile', jobId, fileKey });
    }
  };

  const skipTransferFile = (jobId: string, fileKey: string) => {
    if (manager) {
      manager.skipTransferFile(resolveId(jobId), fileKey);
    } else if (loadPromise && !destroyed) {
      pendingOps.push({ type: 'skipTransferFile', jobId, fileKey });
    }
  };

  const redownloadTransfer = (id: string) => {
    if (manager) {
      manager.redownloadTransfer(resolveId(id));
    } else if (loadPromise && !destroyed) {
      pendingOps.push({ type: 'redownloadTransfer', id });
    }
  };

  const dismissTransfer = (id: string) => {
    if (manager) {
      manager.dismissTransfer(resolveId(id));
    } else if (loadPromise && !destroyed) {
      pendingOps.push({ type: 'dismissTransfer', id });
    }
  };

  const clearCompleted = () => {
    if (manager) {
      manager.clearCompleted();
    } else if (loadPromise && !destroyed) {
      pendingOps.push({ type: 'clearCompleted' });
    }
  };

  const getSnapshot = (): TransferManagerSnapshot => {
    return manager ? manager.getSnapshot() : IDLE_SNAPSHOT;
  };

  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const destroy = () => {
    destroyed = true;
    pendingOps.length = 0;
    pendingIdToRealId.clear();
    loadPromise = null;
    if (unsubscribeManager) {
      unsubscribeManager();
      unsubscribeManager = null;
    }
    if (manager) {
      manager.destroy();
      manager = null;
    }
  };

  const attach = (): (() => void) => {
    destroyed = false;
    return () => {
      destroy();
    };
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
    attach,
    isLoaded: () => manager !== null,
  };
}
