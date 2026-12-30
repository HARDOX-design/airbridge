import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { DirectBatchRow } from '../src/utils/directBatch.ts';
import {
  INITIAL_DIRECT_BATCH_STATE,
  type DirectBatchAction,
  type DirectBatchState,
} from '../src/utils/directBatchMachine.ts';
import type { DirectDropAction } from '../src/utils/directDropMachine.ts';
import {
  completeP2pReceiveTransfer,
  finalizePendingZipOnCancel,
  resolveBatchReceiveFinalization,
  type BatchReceiveSaverLike,
  type BatchReceiveToastDescriptor,
} from '../src/utils/directBatchReceiveCompletion.ts';

function makeRow(
  fileId: string,
  status: DirectBatchRow['status'],
  name = `${fileId}.txt`,
  size = 100
): DirectBatchRow {
  return {
    fileId,
    name,
    relativePath: `kit/${name}`,
    size,
    mime: 'text/plain',
    selected: true,
    status,
    transferred: status === 'done' ? size : 0,
  };
}

function makeReceivingBatchState(
  rows: DirectBatchRow[],
  folderName: string | null = 'design-kit'
): Exclude<DirectBatchState, { phase: 'idle' }> {
  return {
    phase: 'transferring',
    role: 'receiving',
    batchId: 'batch_1',
    sessionId: 'dd_1',
    peerId: 'peer_1',
    peerName: 'Studio Mac',
    folderName,
    receiverIsMobile: false,
    legacyFallback: false,
    autoAccepted: false,
    rows,
  };
}

function makeSaver(
  mode: BatchReceiveSaverLike['currentMode'],
  finalizeResult: ReturnType<BatchReceiveSaverLike['finalize']>,
  pendingZip = false
): { saver: BatchReceiveSaverLike; finalizeCalls: number } {
  const tracker = {
    finalizeCalls: 0,
    saver: {
      currentMode: mode,
      hasPendingZipEntries: () => pendingZip,
      finalize: () => {
        tracker.finalizeCalls += 1;
        return finalizeResult;
      },
    } satisfies BatchReceiveSaverLike,
  };
  return tracker;
}

describe('directBatchReceiveCompletion', () => {
  it('returns null without finalizing when rows are still queued or active', () => {
    const { saver, finalizeCalls } = makeSaver('zip', {
      downloadedZip: true,
      archiveName: 'design-kit.zip',
      entryCount: 1,
    });
    const rows = [makeRow('f1', 'done'), makeRow('f2', 'queued')];
    const toast = resolveBatchReceiveFinalization({
      rows,
      transport: 'p2p',
      fallbackFilename: 'f1.txt',
      saver,
      batchState: makeReceivingBatchState(rows),
      fallbackFolderLabel: 'Batch queue',
    });

    assert.equal(toast, null);
    assert.equal(finalizeCalls, 0);
  });

  it('finalizes ZIP saver and returns savedAsZipToast when all rows succeed', () => {
    const tracker = makeSaver('zip', {
      downloadedZip: true,
      archiveName: 'design-kit.zip',
      entryCount: 2,
    });
    const rows = [makeRow('f1', 'done'), makeRow('f2', 'done')];
    const toast = resolveBatchReceiveFinalization({
      rows,
      transport: 'relay',
      fallbackFilename: 'f2.txt',
      saver: tracker.saver,
      batchState: makeReceivingBatchState(rows),
      fallbackFolderLabel: 'Batch queue',
    });

    assert.equal(tracker.finalizeCalls, 1);
    assert.deepEqual(toast, {
      key: 'directDrop.savedAsZipToast',
      params: { count: 2, filename: 'design-kit.zip' },
      variant: 'success',
    });
  });

  it('finalizes directory saver and resolves folder label precedence', () => {
    const rows = [makeRow('f1', 'done'), makeRow('f2', 'done')];

    // 1. Explicit rootFolderName wins
    const t1 = makeSaver('directory', { downloadedZip: false, entryCount: 0 });
    assert.deepEqual(
      resolveBatchReceiveFinalization({
        rows,
        transport: 'p2p',
        fallbackFilename: 'f2.txt',
        saver: t1.saver,
        batchState: makeReceivingBatchState(rows, 'design-kit'),
        rootFolderName: 'Downloads',
        fallbackFolderLabel: 'Batch queue',
      }),
      {
        key: 'directDrop.savedToFolderToast',
        params: { count: 2, folder: 'Downloads' },
        variant: 'success',
      }
    );
    assert.equal(t1.finalizeCalls, 1);

    // 2. Falls back to batchState.folderName when rootFolderName is absent
    const t2 = makeSaver('directory', { downloadedZip: false, entryCount: 0 });
    assert.deepEqual(
      resolveBatchReceiveFinalization({
        rows,
        transport: 'relay',
        fallbackFilename: 'f2.txt',
        saver: t2.saver,
        batchState: makeReceivingBatchState(rows, 'design-kit'),
        rootFolderName: null,
        fallbackFolderLabel: 'Batch queue',
      }),
      {
        key: 'directDrop.savedToFolderToast',
        params: { count: 2, folder: 'design-kit' },
        variant: 'success',
      }
    );

    // 3. Falls back to fallbackFolderLabel when both are absent
    const t3 = makeSaver('directory', { downloadedZip: false, entryCount: 0 });
    assert.deepEqual(
      resolveBatchReceiveFinalization({
        rows,
        transport: 'relay',
        fallbackFilename: 'f2.txt',
        saver: t3.saver,
        batchState: makeReceivingBatchState(rows, null),
        rootFolderName: '',
        fallbackFolderLabel: 'Batch queue',
      }),
      {
        key: 'directDrop.savedToFolderToast',
        params: { count: 2, folder: 'Batch queue' },
        variant: 'success',
      }
    );
  });

  it('falls back to P2P single/multi-file toast when no structured saver finalizes or when rows failed', () => {
    const failedRows = [makeRow('f1', 'done'), makeRow('f2', 'failed')];
    const tracker = makeSaver('zip', {
      downloadedZip: true,
      archiveName: 'should-not-run.zip',
      entryCount: 1,
    });

    const p2pSingleToast = resolveBatchReceiveFinalization({
      rows: failedRows,
      transport: 'p2p',
      fallbackFilename: 'f1.txt',
      saver: tracker.saver,
      batchState: makeReceivingBatchState(failedRows),
      fallbackFolderLabel: 'Batch queue',
    });
    assert.equal(tracker.finalizeCalls, 0);
    assert.deepEqual(p2pSingleToast, {
      key: 'directDrop.receivedFileP2p',
      params: { filename: 'f1.txt' },
      variant: 'success',
    });

    const multiDoneRows = [makeRow('f1', 'done'), makeRow('f2', 'done')];
    const p2pMultiToast = resolveBatchReceiveFinalization({
      rows: multiDoneRows,
      transport: 'p2p',
      fallbackFilename: 'f2.txt',
      saver: null,
      batchState: makeReceivingBatchState(multiDoneRows),
      fallbackFolderLabel: 'Batch queue',
    });
    assert.deepEqual(p2pMultiToast, {
      key: 'directDrop.receivedFilesP2p',
      params: { count: 2 },
      variant: 'success',
    });

    const relayToast = resolveBatchReceiveFinalization({
      rows: failedRows,
      transport: 'relay',
      fallbackFilename: 'f1.txt',
      saver: null,
      batchState: makeReceivingBatchState(failedRows),
      fallbackFolderLabel: 'Batch queue',
    });
    assert.equal(relayToast, null);
  });

  it('finalizes pending ZIP entries on cancel only for receiving batches with pending entries', () => {
    const rows = [makeRow('f1', 'done'), makeRow('f2', 'receiving')];
    const receivingState = makeReceivingBatchState(rows);

    const activeTracker = makeSaver(
      'zip',
      { downloadedZip: true, archiveName: 'partial.zip', entryCount: 1 },
      true
    );
    assert.deepEqual(finalizePendingZipOnCancel(receivingState, activeTracker.saver), {
      key: 'directDrop.savedAsZipToast',
      params: { count: 1, filename: 'partial.zip' },
      variant: 'success',
    });
    assert.equal(activeTracker.finalizeCalls, 1);

    // Idle state or sending role or no pending entries -> no-op
    const unusedTracker = makeSaver(
      'zip',
      { downloadedZip: true, archiveName: 'unused.zip', entryCount: 1 },
      true
    );
    assert.equal(finalizePendingZipOnCancel(INITIAL_DIRECT_BATCH_STATE, unusedTracker.saver), null);
    assert.equal(
      finalizePendingZipOnCancel({ ...receivingState, role: 'sending' }, unusedTracker.saver),
      null
    );
    const emptyTracker = makeSaver('zip', { downloadedZip: false, entryCount: 0 }, false);
    assert.equal(finalizePendingZipOnCancel(receivingState, emptyTracker.saver), null);
    assert.equal(unusedTracker.finalizeCalls, 0);
    assert.equal(emptyTracker.finalizeCalls, 0);
  });

  it('preserves exact side-effect order in completeP2pReceiveTransfer for batch and single-file branches', () => {
    const events: string[] = [];
    const rows = [makeRow('f1', 'receiving')];
    const batchState = makeReceivingBatchState(rows);
    const completedState: DirectBatchState = {
      ...batchState,
      phase: 'completed',
      rows: [makeRow('f1', 'done')],
    };

    // 1. Active batch row completion
    completeP2pReceiveTransfer({
      transferId: 'tx_1',
      fileName: 'f1.txt',
      fileSize: 100,
      speedBps: 500,
      finishedFileId: 'f1',
      showSingleFileToastWhenNotBatch: false,
      getBatchState: () => batchState,
      dispatch: (action: DirectDropAction) => {
        events.push(`dispatch:${action.type}`);
      },
      dispatchBatch: (action: DirectBatchAction) => {
        events.push(`dispatchBatch:${action.type}`);
        return completedState;
      },
      finalizeBatchReceive: (_nextRows, transport, fallbackFilename) => {
        events.push(`finalize:${transport}:${fallbackFilename}`);
      },
      showToastDescriptor: (toast: BatchReceiveToastDescriptor) => {
        events.push(`toast:${toast.key}`);
      },
      teardownTransfer: (id: string) => {
        events.push(`teardown:${id}`);
      },
    });

    assert.deepEqual(events, [
      'dispatch:COMPLETE',
      'dispatchBatch:COMPLETE_ROW',
      'finalize:p2p:f1.txt',
      'teardown:tx_1',
    ]);

    // 2. Non-batch single-file fallback branch emits receivedFileP2p before teardown
    const fallbackEvents: string[] = [];
    completeP2pReceiveTransfer({
      transferId: 'tx_2',
      fileName: 'photo.jpg',
      fileSize: 2048,
      speedBps: 1024,
      finishedFileId: null,
      showSingleFileToastWhenNotBatch: true,
      getBatchState: () => INITIAL_DIRECT_BATCH_STATE,
      dispatch: (action) => fallbackEvents.push(`dispatch:${action.type}`),
      dispatchBatch: () => {
        fallbackEvents.push('dispatchBatch');
        return INITIAL_DIRECT_BATCH_STATE;
      },
      finalizeBatchReceive: () => {
        fallbackEvents.push('finalize');
      },
      showToastDescriptor: (toast) => fallbackEvents.push(`toast:${toast.key}`),
      teardownTransfer: (id) => fallbackEvents.push(`teardown:${id}`),
    });

    assert.deepEqual(fallbackEvents, [
      'dispatch:COMPLETE',
      'toast:directDrop.receivedFileP2p',
      'teardown:tx_2',
    ]);

    // 3. Structured-save branch does not emit single-file toast if batch is no longer transferring
    const structuredEvents: string[] = [];
    completeP2pReceiveTransfer({
      transferId: 'tx_3',
      fileName: 'photo.jpg',
      fileSize: 2048,
      speedBps: 1024,
      finishedFileId: 'f1',
      showSingleFileToastWhenNotBatch: false,
      getBatchState: () => INITIAL_DIRECT_BATCH_STATE,
      dispatch: (action) => structuredEvents.push(`dispatch:${action.type}`),
      dispatchBatch: () => {
        structuredEvents.push('dispatchBatch');
        return INITIAL_DIRECT_BATCH_STATE;
      },
      finalizeBatchReceive: () => {
        structuredEvents.push('finalize');
      },
      showToastDescriptor: (toast) => structuredEvents.push(`toast:${toast.key}`),
      teardownTransfer: (id) => structuredEvents.push(`teardown:${id}`),
    });

    assert.deepEqual(structuredEvents, ['dispatch:COMPLETE', 'teardown:tx_3']);
  });
});
