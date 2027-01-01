import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildBatchRowsFromComposerItems,
  buildIncomingBatchRows,
  findNextQueuedRow,
} from '../src/utils/directBatch.ts';
import {
  canReofferBatch,
  canRetryBatchRows,
  directBatchReducer,
  INITIAL_DIRECT_BATCH_STATE,
  isBatchCancellablePhase,
  isBatchWaitingForAccept,
  shouldScheduleNextBatchRowOnResume,
  type DirectBatchState,
} from '../src/utils/directBatchMachine.ts';

function makeFile(name: string, size: number, type = 'application/octet-stream'): File {
  return new File([new Uint8Array(size)], name, { type });
}

function makeSenderOffer(batchId = 'batch_1', sessionId = 'dd_1'): DirectBatchState {
  const built = buildBatchRowsFromComposerItems([
    { file: makeFile('logo.svg', 2048, 'image/svg+xml'), relativePath: 'kit/logo.svg' },
    { file: makeFile('deck.pdf', 4096, 'application/pdf'), relativePath: 'kit/deck.pdf' },
    { file: makeFile('notes.md', 1024, 'text/markdown'), relativePath: 'kit/notes.md' },
  ]);
  return directBatchReducer(INITIAL_DIRECT_BATCH_STATE, {
    type: 'START_OFFER',
    batchId,
    sessionId,
    peerId: 'peer-pixel',
    peerName: 'Pixel 9 Pro',
    folderName: built.folderName,
    rows: built.rows,
  });
}

describe('directBatchReducer', () => {
  it('transitions offering -> awaiting_accept on batch_ack and keeps waiting status', () => {
    const offering = makeSenderOffer('batch_1', 'dd_1');
    assert.equal(offering.phase, 'offering');
    assert.equal(isBatchWaitingForAccept(offering), true);
    assert.equal(isBatchCancellablePhase(offering.phase), true);

    // Mismatched batchId is ignored
    const ignored = directBatchReducer(offering, { type: 'RECEIVE_ACK', batchId: 'batch_other' });
    assert.equal(ignored, offering);

    const awaiting = directBatchReducer(offering, { type: 'RECEIVE_ACK', batchId: 'batch_1' });
    assert.equal(awaiting.phase, 'awaiting_accept');
    assert.equal(isBatchWaitingForAccept(awaiting), true);
    assert.equal(isBatchCancellablePhase(awaiting.phase), true);
    assert.equal(canRetryBatchRows(awaiting), false);
    assert.equal(canReofferBatch(awaiting), false);

    // Legacy fallback is ignored once awaiting_accept
    const ignoredFallback = directBatchReducer(awaiting, {
      type: 'LEGACY_FALLBACK',
      batchId: 'batch_1',
    });
    assert.equal(ignoredFallback, awaiting);
  });

  it('transitions awaiting_accept -> timed_out on acceptance timeout and allows full batch re-offer', () => {
    const awaiting = directBatchReducer(makeSenderOffer('batch_1', 'dd_1'), {
      type: 'RECEIVE_ACK',
      batchId: 'batch_1',
    });

    // Timeout on mismatched batchId is ignored
    const ignored = directBatchReducer(awaiting, {
      type: 'ACCEPT_TIMEOUT',
      batchId: 'batch_stale',
      error: 'Timed out',
    });
    assert.equal(ignored, awaiting);

    const timedOut = directBatchReducer(awaiting, {
      type: 'ACCEPT_TIMEOUT',
      batchId: 'batch_1',
      error: 'Pixel 9 Pro did not respond in time.',
    });
    assert.equal(timedOut.phase, 'timed_out');
    assert.equal(timedOut.error, 'Pixel 9 Pro did not respond in time.');
    assert.equal(isBatchWaitingForAccept(timedOut), false);
    assert.equal(isBatchCancellablePhase(timedOut.phase), false);
    assert.equal(canRetryBatchRows(timedOut), false);
    assert.equal(canReofferBatch(timedOut), true);

    // Per-row retry is rejected in timed_out
    assert.equal(
      directBatchReducer(timedOut, { type: 'RETRY_FAILED_ROWS' }),
      timedOut
    );

    // Full batch re-offer resets rows and assigns a new batchId
    const reoffered = directBatchReducer(timedOut, {
      type: 'REOFFER_BATCH',
      batchId: 'batch_2',
      sessionId: 'dd_2',
    });
    assert.equal(reoffered.phase, 'offering');
    assert.equal(reoffered.batchId, 'batch_2');
    assert.equal(reoffered.sessionId, 'dd_2');
    assert.equal(reoffered.error, undefined);
    assert.equal(reoffered.rows.every((r) => r.status === 'queued' && r.selected && r.transferred === 0), true);
  });

  it('transitions offering -> transferring on legacy fallback when no batch_ack arrives', () => {
    const offering = makeSenderOffer('batch_legacy', 'dd_legacy');
    const fallback = directBatchReducer(offering, {
      type: 'LEGACY_FALLBACK',
      batchId: 'batch_legacy',
    });
    assert.equal(fallback.phase, 'transferring');
    assert.equal(fallback.legacyFallback, true);
    assert.equal(isBatchWaitingForAccept(fallback), false);
  });

  it('transitions offering/awaiting_accept -> transferring on batch_accept and completes when 0 files accepted', () => {
    const awaiting = directBatchReducer(makeSenderOffer('batch_acc', 'dd_acc'), {
      type: 'RECEIVE_ACK',
      batchId: 'batch_acc',
    });
    const transferring = directBatchReducer(awaiting, {
      type: 'RECEIVE_ACCEPT',
      batchId: 'batch_acc',
      acceptedFileIds: ['f_1', 'f_3'],
      receiverIsMobile: true,
    });
    assert.equal(transferring.phase, 'transferring');
    assert.equal(transferring.receiverIsMobile, true);
    assert.equal(transferring.legacyFallback, false);
    assert.equal(transferring.rows[0].status, 'queued');
    assert.equal(transferring.rows[1].status, 'skipped');
    assert.equal(transferring.rows[2].status, 'queued');

    // Direct batch_accept from offering (without prior batch_ack) with 0 accepted files completes
    const skippedAll = directBatchReducer(makeSenderOffer('batch_zero', 'dd_zero'), {
      type: 'RECEIVE_ACCEPT',
      batchId: 'batch_zero',
      acceptedFileIds: [],
      receiverIsMobile: false,
    });
    assert.equal(skippedAll.phase, 'completed');
    assert.equal(skippedAll.rows.every((r) => r.status === 'skipped'), true);
  });

  it('transitions to declined on batch_decline, rejects per-row retry, and supports full batch re-offer', () => {
    const awaiting = directBatchReducer(makeSenderOffer('batch_dec', 'dd_dec'), {
      type: 'RECEIVE_ACK',
      batchId: 'batch_dec',
    });
    const declined = directBatchReducer(awaiting, {
      type: 'RECEIVE_DECLINE',
      batchId: 'batch_dec',
      error: 'Pixel 9 Pro declined',
    });
    assert.equal(declined.phase, 'declined');
    assert.equal(declined.error, 'Pixel 9 Pro declined');
    assert.equal(canRetryBatchRows(declined), false);
    assert.equal(canReofferBatch(declined), true);
    assert.equal(isBatchCancellablePhase(declined.phase), false);

    // Retry failed rows is rejected in declined
    assert.equal(
      directBatchReducer(declined, { type: 'RETRY_FAILED_ROWS', targetFileId: 'f_1' }),
      declined
    );

    // Full re-offer transitions back to offering with fresh batchId
    const reoffered = directBatchReducer(declined, {
      type: 'REOFFER_BATCH',
      batchId: 'batch_dec_2',
      sessionId: 'dd_dec_2',
    });
    assert.equal(reoffered.phase, 'offering');
    assert.equal(reoffered.batchId, 'batch_dec_2');
    assert.equal(reoffered.sessionId, 'dd_dec_2');
    assert.equal(reoffered.error, undefined);
  });

  it('handles transferring -> partial_failure -> single/all retry -> completed', () => {
    let state = directBatchReducer(makeSenderOffer('batch_pf', 'dd_pf'), {
      type: 'RECEIVE_ACCEPT',
      batchId: 'batch_pf',
      acceptedFileIds: ['f_1', 'f_2', 'f_3'],
      receiverIsMobile: true,
    });

    // f_1 succeeds
    state = directBatchReducer(state, { type: 'START_ROW_TRANSFER', fileId: 'f_1', sessionId: 'dd_f1' });
    state = directBatchReducer(state, { type: 'ROW_PROGRESS', fileId: 'f_1', transferred: 1024 });
    state = directBatchReducer(state, { type: 'COMPLETE_ROW', fileId: 'f_1' });
    assert.equal(state.phase, 'transferring');

    // f_2 fails, f_3 still queued -> stays transferring
    state = directBatchReducer(state, { type: 'START_ROW_TRANSFER', fileId: 'f_2', sessionId: 'dd_f2' });
    state = directBatchReducer(state, {
      type: 'FAIL_ROW',
      fileId: 'f_2',
      error: 'Transient network blip',
    });
    assert.equal(state.phase, 'transferring');

    // f_3 succeeds -> no queued/active rows remain, 1 failed -> partial_failure
    state = directBatchReducer(state, { type: 'START_ROW_TRANSFER', fileId: 'f_3', sessionId: 'dd_f3' });
    state = directBatchReducer(state, {
      type: 'COMPLETE_ROW',
      fileId: 'f_3',
      partialFailureError: '1 file failed. Retry failed items below.',
    });
    assert.equal(state.phase, 'partial_failure');
    assert.equal(canRetryBatchRows(state), true);
    assert.equal(canReofferBatch(state), false);
    assert.equal(state.error, '1 file failed. Retry failed items below.');

    // Re-offer is rejected in partial_failure
    assert.equal(
      directBatchReducer(state, { type: 'REOFFER_BATCH', batchId: 'b_x', sessionId: 's_x' }),
      state
    );

    // Retry f_2 -> back to transferring, done rows untouched
    state = directBatchReducer(state, { type: 'RETRY_FAILED_ROWS', targetFileId: 'f_2' });
    assert.equal(state.phase, 'transferring');
    assert.equal(state.rows[0].status, 'done');
    assert.equal(state.rows[1].status, 'queued');
    assert.equal(state.rows[2].status, 'done');

    // Complete f_2 -> completed
    state = directBatchReducer(state, { type: 'START_ROW_TRANSFER', fileId: 'f_2' });
    state = directBatchReducer(state, { type: 'COMPLETE_ROW', fileId: 'f_2' });
    assert.equal(state.phase, 'completed');
    assert.equal(state.error, undefined);
    assert.equal(isBatchCancellablePhase(state.phase), false);
  });

  it('transitions USER_CANCEL and PEER_CANCEL from offering, awaiting_accept, and transferring only', () => {
    // offering
    const offering = makeSenderOffer('b_c1', 's_c1');
    assert.equal(
      directBatchReducer(offering, { type: 'USER_CANCEL', batchId: 'b_c1' }).phase,
      'canceled'
    );

    // awaiting_accept
    const awaiting = directBatchReducer(offering, { type: 'RECEIVE_ACK', batchId: 'b_c1' });
    assert.equal(
      directBatchReducer(awaiting, { type: 'PEER_CANCEL', batchId: 'b_c1', peerId: 'peer-pixel' }).phase,
      'canceled'
    );

    // mismatched peerId or batchId ignored
    assert.equal(
      directBatchReducer(awaiting, { type: 'PEER_CANCEL', batchId: 'b_wrong', peerId: 'peer-pixel' }),
      awaiting
    );
    assert.equal(
      directBatchReducer(awaiting, { type: 'PEER_CANCEL', batchId: 'b_c1', peerId: 'peer-other' }),
      awaiting
    );

    // transferring (including inter-file gap)
    const transferring = directBatchReducer(awaiting, {
      type: 'RECEIVE_ACCEPT',
      batchId: 'b_c1',
      acceptedFileIds: ['f_1', 'f_2'],
      receiverIsMobile: false,
    });
    assert.equal(
      directBatchReducer(transferring, { type: 'USER_CANCEL' }).phase,
      'canceled'
    );

    // completed ignores cancel
    const completed = directBatchReducer(offering, {
      type: 'RECEIVE_ACCEPT',
      batchId: 'b_c1',
      acceptedFileIds: [],
      receiverIsMobile: false,
    });
    assert.equal(completed.phase, 'completed');
    assert.equal(directBatchReducer(completed, { type: 'USER_CANCEL' }), completed);
    assert.equal(directBatchReducer(completed, { type: 'PEER_CANCEL', batchId: 'b_c1' }), completed);
  });

  it('handles receiver incoming selective accept, auto-accept, and peer cancel', () => {
    const incomingBuilt = buildIncomingBatchRows([
      { fileId: 'f1', name: 'a.png', relativePath: 'kit/a.png', size: 100, mime: 'image/png' },
      { fileId: 'f2', name: 'b.pdf', relativePath: 'kit/b.pdf', size: 200, mime: 'application/pdf' },
    ]);

    let recv = directBatchReducer(INITIAL_DIRECT_BATCH_STATE, {
      type: 'RECEIVE_OFFER',
      batchId: 'batch_in',
      sessionId: 'sess_in',
      peerId: 'peer-mac',
      peerName: 'MacBook Pro',
      folderName: incomingBuilt.folderName,
      rows: incomingBuilt.rows,
      autoAccept: false,
    });
    assert.equal(recv.phase, 'awaiting_accept');
    assert.equal(recv.role, 'incoming');
    assert.equal(isBatchWaitingForAccept(recv), false);

    // Toggle f2 off
    recv = directBatchReducer(recv, { type: 'TOGGLE_ROW_SELECTION', fileId: 'f2' });
    assert.equal(recv.phase, 'awaiting_accept');
    assert.equal(recv.rows[1].selected, false);
    assert.equal(recv.rows[1].status, 'skipped');

    // Accept selected
    recv = directBatchReducer(recv, { type: 'ACCEPT_INCOMING', autoAccepted: true });
    assert.equal(recv.phase, 'transferring');
    assert.equal(recv.role, 'receiving');
    assert.equal(recv.autoAccepted, true);
    assert.equal(recv.rows[0].status, 'queued');
    assert.equal(recv.rows[1].status, 'skipped');

    // Receive f1 -> completed
    recv = directBatchReducer(recv, { type: 'START_ROW_TRANSFER', fileId: 'f1' });
    recv = directBatchReducer(recv, { type: 'COMPLETE_ROW', fileId: 'f1' });
    assert.equal(recv.phase, 'completed');

    // Auto-accept incoming offer transitions immediately to transferring
    const autoRecv = directBatchReducer(INITIAL_DIRECT_BATCH_STATE, {
      type: 'RECEIVE_OFFER',
      batchId: 'batch_auto',
      sessionId: 'sess_auto',
      peerId: 'peer-mac',
      peerName: 'MacBook Pro',
      folderName: incomingBuilt.folderName,
      rows: incomingBuilt.rows,
      autoAccept: true,
    });
    assert.equal(autoRecv.phase, 'transferring');
    assert.equal(autoRecv.role, 'receiving');
    assert.equal(autoRecv.autoAccepted, true);

    // Peer cancel on receiver transitions to canceled
    const canceledRecv = directBatchReducer(autoRecv, {
      type: 'PEER_CANCEL',
      batchId: 'batch_auto',
      peerId: 'peer-mac',
    });
    assert.equal(canceledRecv.phase, 'canceled');
  });

  it('supports PAUSE_BATCH / RESUME_BATCH and preserves resumeOffset on FAIL_ROW + RETRY_FAILED_ROWS', () => {
    let state = makeSenderOffer('batch_res', 'sess_res');
    state = directBatchReducer(state, {
      type: 'RECEIVE_ACCEPT',
      batchId: 'batch_res',
      acceptedFileIds: ['f_1', 'f_2'],
      receiverIsMobile: false,
    });
    state = directBatchReducer(state, { type: 'START_ROW_TRANSFER', fileId: 'f_1' });
    state = directBatchReducer(state, { type: 'ROW_PROGRESS', fileId: 'f_1', transferred: 512 });

    // Pause batch while f_1 is halfway through
    const paused = directBatchReducer(state, {
      type: 'PAUSE_BATCH',
      reason: 'offline',
      fileId: 'f_1',
      resumeOffset: 512,
    });
    assert.equal(paused.phase, 'paused');
    assert.equal(paused.pausedReason, 'offline');
    assert.equal(isBatchCancellablePhase(paused.phase), true);
    assert.equal(paused.rows[0].status, 'paused');
    assert.equal(paused.rows[0].resumeOffset, 512);

    // Resume batch
    const resumed = directBatchReducer(paused, { type: 'RESUME_BATCH', fileId: 'f_1' });
    assert.equal(resumed.phase, 'transferring');
    assert.equal(resumed.rows[0].status, 'sending');
    assert.equal(resumed.rows[0].transferred, 512);

    // Fail f_1 with checkpoint -> retry preserves resumeOffset instead of resetting to 0
    let failed = directBatchReducer(resumed, {
      type: 'FAIL_ROW',
      fileId: 'f_1',
      error: 'Network dropped',
      resumeOffset: 512,
    });
    assert.equal(failed.phase, 'transferring');
    assert.equal(failed.rows[0].status, 'failed');
    assert.equal(failed.rows[0].resumeOffset, 512);

    // Complete f_2 so batch enters partial_failure
    failed = directBatchReducer(failed, { type: 'START_ROW_TRANSFER', fileId: 'f_2' });
    failed = directBatchReducer(failed, { type: 'COMPLETE_ROW', fileId: 'f_2' });
    assert.equal(failed.phase, 'partial_failure');

    const retried = directBatchReducer(failed, {
      type: 'RETRY_FAILED_ROWS',
      targetFileId: 'f_1',
    });
    assert.equal(retried.phase, 'transferring');
    assert.equal(retried.rows[0].status, 'queued');
    assert.equal(retried.rows[0].resumeOffset, 512);
    assert.equal(retried.rows[0].transferred, 512);
  });

  it('schedules next queued row when a sending batch is paused in the idle gap between files and resumed', () => {
    let state = makeSenderOffer('batch_gap', 'sess_gap');
    state = directBatchReducer(state, {
      type: 'RECEIVE_ACCEPT',
      batchId: 'batch_gap',
      acceptedFileIds: ['f_1', 'f_2'],
      receiverIsMobile: false,
    });
    state = directBatchReducer(state, { type: 'START_ROW_TRANSFER', fileId: 'f_1' });
    state = directBatchReducer(state, { type: 'COMPLETE_ROW', fileId: 'f_1' });
    assert.equal(state.phase, 'transferring');
    assert.equal(state.rows[0].status, 'done');
    assert.equal(state.rows[1].status, 'queued');

    // Pause during the idle gap between f_1 completion and f_2 start (no activeBatchFileId)
    const paused = directBatchReducer(state, {
      type: 'PAUSE_BATCH',
      reason: 'user',
      fileId: undefined,
      resumeOffset: 0,
    });
    assert.equal(paused.phase, 'paused');
    assert.equal(shouldScheduleNextBatchRowOnResume(paused, ''), false);

    // Resume batch -> phase returns to transferring and scheduler must invoke sendNextBatchRow
    const resumed = directBatchReducer(paused, {
      type: 'RESUME_BATCH',
      fileId: undefined,
      resumeOffset: 0,
    });
    assert.equal(resumed.phase, 'transferring');
    assert.equal(shouldScheduleNextBatchRowOnResume(resumed, ''), true);
    assert.equal(shouldScheduleNextBatchRowOnResume(resumed, 'f_2'), false);
    const nextRow = findNextQueuedRow(resumed.rows);
    assert.equal(nextRow?.fileId, 'f_2');
  });
});
