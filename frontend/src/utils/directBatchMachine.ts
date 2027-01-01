import {
  applyAcceptedFileIds,
  findNextQueuedRow,
  markRowsForRetry,
  summarizeBatchProgress,
  toggleAllRowSelections,
  toggleRowSelection,
  type DirectBatchRow,
} from './directBatch.ts';

import type { DirectDropPauseReason } from './directDropMachine.ts';

export type DirectBatchRole = 'incoming' | 'sending' | 'receiving';

export type DirectBatchPhase =
  | 'idle'
  | 'offering'
  | 'awaiting_accept'
  | 'transferring'
  | 'paused'
  | 'partial_failure'
  | 'declined'
  | 'timed_out'
  | 'canceled'
  | 'completed';

export type DirectBatchActivePhase = Exclude<DirectBatchPhase, 'idle'>;

export interface DirectBatchSessionData {
  role: DirectBatchRole;
  batchId: string;
  sessionId: string;
  peerId: string;
  peerName: string;
  folderName: string | null;
  receiverIsMobile: boolean;
  legacyFallback: boolean;
  autoAccepted: boolean;
  pausedReason?: DirectDropPauseReason;
  rows: DirectBatchRow[];
  error?: string;
  errorLang?: 'en';
}

export type DirectBatchState =
  | { phase: 'idle' }
  | ({ phase: DirectBatchActivePhase } & DirectBatchSessionData);

export const INITIAL_DIRECT_BATCH_STATE: DirectBatchState = { phase: 'idle' };

export type DirectBatchAction =
  | {
      type: 'START_OFFER';
      batchId: string;
      sessionId: string;
      peerId: string;
      peerName: string;
      folderName: string | null;
      rows: DirectBatchRow[];
    }
  | {
      type: 'RECEIVE_OFFER';
      batchId: string;
      sessionId: string;
      peerId: string;
      peerName: string;
      folderName: string | null;
      rows: DirectBatchRow[];
      autoAccept: boolean;
    }
  | {
      type: 'RECEIVE_ACK';
      batchId: string;
    }
  | {
      type: 'LEGACY_FALLBACK';
      batchId: string;
    }
  | {
      type: 'ACCEPT_TIMEOUT';
      batchId: string;
      error: string;
      errorLang?: 'en';
    }
  | {
      type: 'RECEIVE_ACCEPT';
      batchId: string;
      acceptedFileIds: readonly string[];
      receiverIsMobile: boolean;
    }
  | {
      type: 'ACCEPT_INCOMING';
      autoAccepted: boolean;
    }
  | {
      type: 'TOGGLE_ROW_SELECTION';
      fileId: string;
    }
  | {
      type: 'TOGGLE_ALL_SELECTIONS';
    }
  | {
      type: 'RECEIVE_DECLINE';
      batchId: string;
      error: string;
      errorLang?: 'en';
    }
  | {
      type: 'START_ROW_TRANSFER';
      fileId: string;
      sessionId?: string;
      startOffset?: number;
    }
  | {
      type: 'ROW_PROGRESS';
      fileId: string;
      transferred: number;
    }
  | {
      type: 'PAUSE_BATCH';
      reason: DirectDropPauseReason;
      fileId?: string;
      resumeOffset?: number;
    }
  | {
      type: 'RESUME_BATCH';
      fileId?: string;
      resumeOffset?: number;
    }
  | {
      type: 'COMPLETE_ROW';
      fileId: string;
      partialFailureError?: string;
      partialFailureErrorLang?: 'en';
    }
  | {
      type: 'FAIL_ROW';
      fileId: string;
      error: string;
      errorLang?: 'en';
      resumeOffset?: number;
      multiFailureError?: string;
      multiFailureErrorLang?: 'en';
    }
  | {
      type: 'RETRY_FAILED_ROWS';
      targetFileId?: string;
    }
  | {
      type: 'REOFFER_BATCH';
      batchId: string;
      sessionId: string;
    }
  | {
      type: 'SIGNAL_ERROR';
      error: string;
      errorLang?: 'en';
    }
  | {
      type: 'DISABLE_TRUST';
    }
  | {
      type: 'USER_CANCEL';
      batchId?: string;
    }
  | {
      type: 'PEER_CANCEL';
      batchId?: string;
      sessionId?: string;
      peerId?: string;
    }
  | {
      type: 'RESET';
    };

export function isBatchCancellablePhase(phase: DirectBatchPhase): boolean {
  return (
    phase === 'offering' ||
    phase === 'awaiting_accept' ||
    phase === 'transferring' ||
    phase === 'paused'
  );
}

export function isBatchWaitingForAccept(state: DirectBatchState): boolean {
  return (
    state.phase === 'offering' ||
    (state.phase === 'awaiting_accept' && state.role === 'sending')
  );
}

export function canRetryBatchRows(state: DirectBatchState): boolean {
  return state.phase === 'partial_failure' && state.role === 'sending';
}

export function shouldScheduleNextBatchRowOnResume(
  state: DirectBatchState,
  activeBatchFileId: string
): boolean {
  return state.phase === 'transferring' && state.role === 'sending' && !activeBatchFileId;
}

export function canReofferBatch(state: DirectBatchState): boolean {
  return (state.phase === 'declined' || state.phase === 'timed_out') && state.role === 'sending';
}

export function directBatchReducer(
  state: DirectBatchState,
  action: DirectBatchAction
): DirectBatchState {
  switch (action.type) {
    case 'START_OFFER': {
      return {
        phase: 'offering',
        role: 'sending',
        batchId: action.batchId,
        sessionId: action.sessionId,
        peerId: action.peerId,
        peerName: action.peerName,
        folderName: action.folderName,
        receiverIsMobile: false,
        legacyFallback: false,
        autoAccepted: false,
        rows: action.rows,
        error: undefined,
        errorLang: undefined,
      };
    }

    case 'RECEIVE_OFFER': {
      if (action.autoAccept) {
        const allIds = action.rows.map((r) => r.fileId);
        return {
          phase: 'transferring',
          role: 'receiving',
          batchId: action.batchId,
          sessionId: action.sessionId,
          peerId: action.peerId,
          peerName: action.peerName,
          folderName: action.folderName,
          receiverIsMobile: false,
          legacyFallback: false,
          autoAccepted: true,
          rows: applyAcceptedFileIds(action.rows, allIds),
          error: undefined,
          errorLang: undefined,
        };
      }
      return {
        phase: 'awaiting_accept',
        role: 'incoming',
        batchId: action.batchId,
        sessionId: action.sessionId,
        peerId: action.peerId,
        peerName: action.peerName,
        folderName: action.folderName,
        receiverIsMobile: false,
        legacyFallback: false,
        autoAccepted: false,
        rows: action.rows,
        error: undefined,
        errorLang: undefined,
      };
    }

    case 'RECEIVE_ACK': {
      if (
        state.phase !== 'offering' ||
        state.role !== 'sending' ||
        state.batchId !== action.batchId
      ) {
        return state;
      }
      return {
        ...state,
        phase: 'awaiting_accept',
      };
    }

    case 'LEGACY_FALLBACK': {
      if (
        state.phase !== 'offering' ||
        state.role !== 'sending' ||
        state.batchId !== action.batchId
      ) {
        return state;
      }
      return {
        ...state,
        phase: 'transferring',
        legacyFallback: true,
      };
    }

    case 'ACCEPT_TIMEOUT': {
      if (
        state.phase !== 'awaiting_accept' ||
        state.role !== 'sending' ||
        state.batchId !== action.batchId
      ) {
        return state;
      }
      return {
        ...state,
        phase: 'timed_out',
        error: action.error,
        errorLang: action.errorLang,
      };
    }

    case 'RECEIVE_ACCEPT': {
      if (
        (state.phase !== 'offering' && state.phase !== 'awaiting_accept') ||
        state.role !== 'sending' ||
        state.batchId !== action.batchId
      ) {
        return state;
      }
      const nextRows = applyAcceptedFileIds(state.rows, action.acceptedFileIds);
      const hasQueued = Boolean(findNextQueuedRow(nextRows));
      return {
        ...state,
        phase: hasQueued ? 'transferring' : 'completed',
        receiverIsMobile: action.receiverIsMobile,
        legacyFallback: false,
        rows: nextRows,
        error: undefined,
        errorLang: undefined,
      };
    }

    case 'ACCEPT_INCOMING': {
      if (state.phase !== 'awaiting_accept' || state.role !== 'incoming') {
        return state;
      }
      const selectedIds = state.rows.filter((r) => r.selected).map((r) => r.fileId);
      if (selectedIds.length === 0) {
        return state;
      }
      return {
        ...state,
        phase: 'transferring',
        role: 'receiving',
        autoAccepted: action.autoAccepted,
        rows: applyAcceptedFileIds(state.rows, selectedIds),
        error: undefined,
        errorLang: undefined,
      };
    }

    case 'TOGGLE_ROW_SELECTION': {
      if (state.phase !== 'awaiting_accept' || state.role !== 'incoming') {
        return state;
      }
      return {
        ...state,
        rows: toggleRowSelection(state.rows, action.fileId),
      };
    }

    case 'TOGGLE_ALL_SELECTIONS': {
      if (state.phase !== 'awaiting_accept' || state.role !== 'incoming') {
        return state;
      }
      return {
        ...state,
        rows: toggleAllRowSelections(state.rows),
      };
    }

    case 'RECEIVE_DECLINE': {
      if (
        (state.phase !== 'offering' &&
          state.phase !== 'awaiting_accept' &&
          state.phase !== 'transferring') ||
        state.role !== 'sending' ||
        state.batchId !== action.batchId
      ) {
        return state;
      }
      return {
        ...state,
        phase: 'declined',
        error: action.error,
        errorLang: action.errorLang,
      };
    }

    case 'START_ROW_TRANSFER': {
      if (state.phase !== 'transferring' && state.phase !== 'paused') {
        return state;
      }
      const activeStatus = state.role === 'sending' ? 'sending' : 'receiving';
      return {
        ...state,
        phase: 'transferring',
        pausedReason: undefined,
        sessionId: action.sessionId ?? state.sessionId,
        rows: state.rows.map((row) => {
          if (row.fileId !== action.fileId) return row;
          const nextOffset =
            action.startOffset !== undefined
              ? Math.max(0, Math.floor(action.startOffset))
              : (row.resumeOffset ?? 0);
          return {
            ...row,
            status: activeStatus,
            transferred: nextOffset,
            resumeOffset: nextOffset > 0 ? nextOffset : undefined,
            error: undefined,
            errorLang: undefined,
          };
        }),
        error: undefined,
        errorLang: undefined,
      };
    }

    case 'PAUSE_BATCH': {
      if (state.phase !== 'transferring') {
        return state;
      }
      return {
        ...state,
        phase: 'paused',
        pausedReason: action.reason,
        rows: state.rows.map((row) => {
          const isTarget = action.fileId
            ? row.fileId === action.fileId
            : row.status === 'sending' || row.status === 'receiving';
          if (!isTarget) return row;
          const checkpoint = Math.max(
            0,
            Math.floor(action.resumeOffset ?? row.transferred)
          );
          return {
            ...row,
            status: 'paused' as const,
            transferred: checkpoint,
            resumeOffset: checkpoint > 0 ? checkpoint : undefined,
          };
        }),
      };
    }

    case 'RESUME_BATCH': {
      if (state.phase !== 'paused') {
        return state;
      }
      const activeStatus = state.role === 'sending' ? 'sending' : 'receiving';
      return {
        ...state,
        phase: 'transferring',
        pausedReason: undefined,
        rows: state.rows.map((row) => {
          const isTarget = action.fileId ? row.fileId === action.fileId : row.status === 'paused';
          if (!isTarget || row.status !== 'paused') return row;
          const checkpoint = Math.max(
            0,
            Math.floor(action.resumeOffset ?? row.resumeOffset ?? row.transferred)
          );
          return {
            ...row,
            status: activeStatus,
            transferred: checkpoint,
            resumeOffset: checkpoint > 0 ? checkpoint : undefined,
          };
        }),
      };
    }

    case 'ROW_PROGRESS': {
      if (state.phase !== 'transferring') {
        return state;
      }
      return {
        ...state,
        rows: state.rows.map((row) =>
          row.fileId === action.fileId ? { ...row, transferred: action.transferred } : row
        ),
      };
    }

    case 'COMPLETE_ROW': {
      if (state.phase !== 'transferring') {
        return state;
      }
      const nextRows = state.rows.map((row) =>
        row.fileId === action.fileId
          ? {
              ...row,
              status: 'done' as const,
              transferred: row.size,
              resumeOffset: undefined,
              error: undefined,
              errorLang: undefined,
            }
          : row
      );
      const prog = summarizeBatchProgress(nextRows);
      if (prog.queuedCount > 0 || prog.activeCount > 0) {
        return {
          ...state,
          phase: 'transferring',
          rows: nextRows,
        };
      }
      if (prog.failedCount > 0) {
        return {
          ...state,
          phase: 'partial_failure',
          rows: nextRows,
          error: action.partialFailureError ?? state.error,
          errorLang:
            action.partialFailureError !== undefined
              ? action.partialFailureErrorLang
              : state.errorLang,
        };
      }
      return {
        ...state,
        phase: 'completed',
        rows: nextRows,
        error: undefined,
        errorLang: undefined,
      };
    }

    case 'FAIL_ROW': {
      if (state.phase !== 'transferring' && state.phase !== 'paused') {
        return state;
      }
      const nextRows = state.rows.map((row) => {
        if (row.fileId !== action.fileId) return row;
        const checkpoint =
          action.resumeOffset !== undefined
            ? Math.max(0, Math.floor(action.resumeOffset))
            : row.resumeOffset;
        return {
          ...row,
          status: 'failed' as const,
          resumeOffset:
            checkpoint !== undefined && checkpoint > 0 && checkpoint < row.size
              ? checkpoint
              : undefined,
          error: action.error,
          errorLang: action.errorLang,
        };
      });
      const prog = summarizeBatchProgress(nextRows);
      if (state.role === 'sending') {
        if (findNextQueuedRow(nextRows)) {
          return {
            ...state,
            phase: 'transferring',
            rows: nextRows,
            error: undefined,
            errorLang: undefined,
          };
        }
        return {
          ...state,
          phase: 'partial_failure',
          rows: nextRows,
          error:
            prog.failedCount === 1
              ? action.error
              : (action.multiFailureError ?? action.error),
          errorLang:
            prog.failedCount === 1 ? action.errorLang : action.multiFailureErrorLang,
        };
      }
      if (prog.queuedCount > 0 || prog.activeCount > 0) {
        return {
          ...state,
          phase: 'transferring',
          rows: nextRows,
          error: action.error,
          errorLang: action.errorLang,
        };
      }
      return {
        ...state,
        phase: 'partial_failure',
        rows: nextRows,
        error: action.error,
        errorLang: action.errorLang,
      };
    }

    case 'RETRY_FAILED_ROWS': {
      if (!canRetryBatchRows(state) || state.phase === 'idle') {
        return state;
      }
      const nextRows = markRowsForRetry(state.rows, action.targetFileId);
      if (!findNextQueuedRow(nextRows)) {
        return state;
      }
      return {
        ...state,
        phase: 'transferring',
        rows: nextRows,
        error: undefined,
        errorLang: undefined,
      };
    }

    case 'REOFFER_BATCH': {
      if (!canReofferBatch(state) || state.phase === 'idle') {
        return state;
      }
      return {
        ...state,
        phase: 'offering',
        batchId: action.batchId,
        sessionId: action.sessionId,
        receiverIsMobile: false,
        legacyFallback: false,
        rows: state.rows.map((row) => ({
          ...row,
          selected: true,
          status: 'queued' as const,
          transferred: 0,
          error: undefined,
          errorLang: undefined,
        })),
        error: undefined,
        errorLang: undefined,
      };
    }

    case 'SIGNAL_ERROR': {
      if (state.phase === 'idle') {
        return state;
      }
      if (
        (state.phase === 'offering' || state.phase === 'awaiting_accept') &&
        state.role === 'sending'
      ) {
        return {
          ...state,
          phase: 'timed_out',
          error: action.error,
          errorLang: action.errorLang,
        };
      }
      return {
        ...state,
        error: action.error,
        errorLang: action.errorLang,
      };
    }

    case 'DISABLE_TRUST': {
      if (state.phase === 'idle') {
        return state;
      }
      return {
        ...state,
        autoAccepted: false,
      };
    }

    case 'USER_CANCEL': {
      if (state.phase === 'idle' || !isBatchCancellablePhase(state.phase)) {
        return state;
      }
      if (action.batchId && state.batchId !== action.batchId) {
        return state;
      }
      return {
        ...state,
        phase: 'canceled',
      };
    }

    case 'PEER_CANCEL': {
      if (state.phase === 'idle' || !isBatchCancellablePhase(state.phase)) {
        return state;
      }
      if (action.batchId && state.batchId !== action.batchId) {
        return state;
      }
      if (!action.batchId && action.sessionId && state.sessionId !== action.sessionId) {
        return state;
      }
      if (action.peerId && state.peerId && state.peerId !== action.peerId) {
        return state;
      }
      return {
        ...state,
        phase: 'canceled',
      };
    }

    case 'RESET': {
      return INITIAL_DIRECT_BATCH_STATE;
    }

    default:
      return state;
  }
}
