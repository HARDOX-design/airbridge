import { summarizeBatchProgress, type DirectBatchRow } from './directBatch.ts';
import type { DirectBatchAction, DirectBatchState } from './directBatchMachine.ts';
import type { DirectDropAction } from './directDropMachine.ts';
import type { BatchSaveMode } from './directDropSaver.ts';

export type BatchReceiveToastDescriptor =
  | {
      key: 'directDrop.savedAsZipToast';
      params: { count: number; filename: string };
      variant: 'success';
    }
  | {
      key: 'directDrop.savedToFolderToast';
      params: { count: number; folder: string };
      variant: 'success';
    }
  | {
      key: 'directDrop.receivedFilesP2p';
      params: { count: number };
      variant: 'success';
    }
  | {
      key: 'directDrop.receivedFileP2p';
      params: { filename: string };
      variant: 'success';
    };

export interface BatchReceiveSaverLike {
  readonly currentMode: BatchSaveMode;
  hasPendingZipEntries: () => boolean;
  finalize: () => { downloadedZip: boolean; archiveName?: string; entryCount: number };
}

export interface ResolveBatchReceiveFinalizationOptions {
  rows: DirectBatchRow[];
  transport: 'p2p' | 'relay';
  fallbackFilename: string;
  saver: BatchReceiveSaverLike | null;
  batchState: DirectBatchState;
  rootFolderName?: string | null;
  fallbackFolderLabel: string;
}

export interface CompleteP2pReceiveTransferOptions {
  transferId: string;
  fileName: string;
  fileSize: number;
  speedBps: number;
  finishedFileId: string | null | undefined;
  showSingleFileToastWhenNotBatch: boolean;
  getBatchState: () => DirectBatchState;
  dispatch: (action: DirectDropAction) => void;
  dispatchBatch: (action: DirectBatchAction) => DirectBatchState;
  finalizeBatchReceive: (
    rows: DirectBatchRow[],
    transport: 'p2p' | 'relay',
    fallbackFilename: string
  ) => void;
  showToastDescriptor: (toast: BatchReceiveToastDescriptor) => void;
  teardownTransfer: (transferId: string) => void;
}

function finalizeZipAndBuildToast(
  saver: BatchReceiveSaverLike
): BatchReceiveToastDescriptor | null {
  const res = saver.finalize();
  if (res.downloadedZip && res.archiveName) {
    return {
      key: 'directDrop.savedAsZipToast',
      params: {
        count: res.entryCount,
        filename: res.archiveName,
      },
      variant: 'success',
    };
  }
  return null;
}

/**
 * Finalizes any pending ZIP entries when cancelling an active batch receive session
 * and returns the matching toast descriptor if an archive was downloaded.
 */
export function finalizePendingZipOnCancel(
  batchState: DirectBatchState,
  saver: BatchReceiveSaverLike | null
): BatchReceiveToastDescriptor | null {
  if (
    batchState.phase !== 'idle' &&
    batchState.role === 'receiving' &&
    saver?.hasPendingZipEntries()
  ) {
    return finalizeZipAndBuildToast(saver);
  }
  return null;
}

/**
 * Resolves batch receive finalization once all rows have settled:
 * finalizes ZIP or directory savers when no rows failed and returns the toast descriptor to display.
 */
export function resolveBatchReceiveFinalization({
  rows,
  transport,
  fallbackFilename,
  saver,
  batchState,
  rootFolderName,
  fallbackFolderLabel,
}: ResolveBatchReceiveFinalizationOptions): BatchReceiveToastDescriptor | null {
  const prog = summarizeBatchProgress(rows);
  const allSettled = prog.queuedCount === 0 && prog.activeCount === 0;
  if (!allSettled) {
    return null;
  }

  if (saver && prog.failedCount === 0) {
    if (saver.currentMode === 'zip') {
      const zipToast = finalizeZipAndBuildToast(saver);
      if (zipToast) {
        return zipToast;
      }
    } else if (saver.currentMode === 'directory') {
      saver.finalize();
      const folderLabel =
        rootFolderName ||
        (batchState.phase !== 'idle' ? batchState.folderName : null) ||
        fallbackFolderLabel;
      return {
        key: 'directDrop.savedToFolderToast',
        params: {
          count: prog.doneCount,
          folder: folderLabel,
        },
        variant: 'success',
      };
    }
  }

  if (transport === 'p2p') {
    return prog.doneCount > 1
      ? {
          key: 'directDrop.receivedFilesP2p',
          params: { count: prog.doneCount },
          variant: 'success',
        }
      : {
          key: 'directDrop.receivedFileP2p',
          params: { filename: fallbackFilename },
          variant: 'success',
        };
  }

  return null;
}

/**
 * Executes the shared P2P receive completion sequence in exact side-effect order:
 * 1. `dispatch(COMPLETE)`
 * 2. `dispatchBatch(COMPLETE_ROW)` + `finalizeBatchReceive` (or optional single-file fallback toast)
 * 3. `teardownTransfer(transferId)`
 */
export function completeP2pReceiveTransfer({
  transferId,
  fileName,
  fileSize,
  speedBps,
  finishedFileId,
  showSingleFileToastWhenNotBatch,
  getBatchState,
  dispatch,
  dispatchBatch,
  finalizeBatchReceive,
  showToastDescriptor,
  teardownTransfer,
}: CompleteP2pReceiveTransferOptions): void {
  dispatch({
    type: 'COMPLETE',
    transferId,
    transferred: fileSize,
    total: fileSize,
    speedBps,
  });
  if (finishedFileId && getBatchState().phase === 'transferring') {
    const next = dispatchBatch({ type: 'COMPLETE_ROW', fileId: finishedFileId });
    if (next.phase !== 'idle') {
      finalizeBatchReceive(next.rows, 'p2p', fileName);
    }
  } else if (showSingleFileToastWhenNotBatch) {
    showToastDescriptor({
      key: 'directDrop.receivedFileP2p',
      params: { filename: fileName },
      variant: 'success',
    });
  }
  teardownTransfer(transferId);
}
