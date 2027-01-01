import { sanitizeThumbnailDataUrl } from './directThumbnail.ts';
import type { StagedTransferCheckpoint } from './directDropStaging.ts';

export interface DirectPipeOffer {
  pipeId: string;
  senderId: string;
  senderName: string;
  targetId: string;
  filename: string;
  relativePath?: string;
  size: number;
  startOffset?: number;
  contentType: string;
  expiresAt: number;
  batchId?: string;
  fileId?: string;
  batchIndex?: number;
  batchTotal?: number;
}

export type DirectDropRole = 'sending' | 'receiving';

export type DirectDropPauseReason = 'user' | 'peer' | 'offline' | 'disconnect';

export type DirectDropPhase =
  | 'idle'
  | 'incoming'
  | 'negotiating'
  | 'transferring_p2p'
  | 'transferring_pipe'
  | 'paused'
  | 'advancing'
  | 'completed'
  | 'failed'
  | 'canceled';

export interface DirectDropTransferMeta {
  transferId: string;
  role: DirectDropRole;
  sessionId: string;
  pipeId: string;
  peerId: string;
  peerName: string;
  filename: string;
  size: number;
  startOffset?: number;
  mime: string;
  transferred: number;
  speedBps: number;
  etaSecs: number;
  batchId: string;
  batchIndex: number;
  batchTotal: number;
  autoAccepted: boolean;
  serverProgressSeen: boolean;
  errorLang?: 'en';
  pipeOffer?: DirectPipeOffer;
  downloadToken?: string;
  thumbnailDataUrl?: string;
}

export type DirectDropState =
  | { phase: 'idle' }
  | ({ phase: 'incoming'; incomingTransport: 'p2p' | 'pipe' } & DirectDropTransferMeta)
  | ({ phase: 'negotiating' } & DirectDropTransferMeta)
  | ({ phase: 'transferring_p2p' } & DirectDropTransferMeta)
  | ({ phase: 'transferring_pipe' } & DirectDropTransferMeta)
  | ({
      phase: 'paused';
      pausedFrom: 'p2p' | 'pipe';
      pausedReason: DirectDropPauseReason;
      resumeOffset: number;
    } & DirectDropTransferMeta)
  | ({ phase: 'advancing'; transport: 'p2p' | 'pipe' } & DirectDropTransferMeta)
  | ({ phase: 'completed'; transport: 'p2p' | 'pipe' } & DirectDropTransferMeta)
  | ({ phase: 'failed'; error: string } & DirectDropTransferMeta)
  | ({ phase: 'canceled'; reason?: string } & DirectDropTransferMeta);

export const INITIAL_DIRECT_DROP_STATE: DirectDropState = { phase: 'idle' };

export type DirectDropAction =
  | {
      type: 'START_SEND';
      transferId: string;
      sessionId: string;
      peerId: string;
      peerName: string;
      filename: string;
      size: number;
      startOffset?: number;
      mime: string;
      batchId: string;
      batchIndex: number;
      batchTotal: number;
    }
  | {
      type: 'RECEIVE_INVITE';
      transferId: string;
      sessionId: string;
      peerId: string;
      peerName: string;
      filename: string;
      size: number;
      startOffset?: number;
      mime: string;
      batchId: string;
      batchIndex: number;
      batchTotal: number;
      autoAccept: boolean;
      trusted: boolean;
      thumbnailDataUrl?: string;
    }
  | {
      type: 'RECEIVE_PIPE_OFFER';
      transferId: string;
      offer: DirectPipeOffer;
      downloadToken?: string;
      autoAccept: boolean;
      trusted: boolean;
    }
  | {
      type: 'ACCEPT_INCOMING';
      transferId: string;
      autoAccepted: boolean;
    }
  | {
      type: 'P2P_OPEN';
      transferId: string;
      startOffset?: number;
    }
  | {
      type: 'FALLBACK_TO_PIPE';
      transferId: string;
      startOffset?: number;
    }
  | {
      type: 'PAUSE';
      transferId: string;
      reason: DirectDropPauseReason;
      resumeOffset?: number;
    }
  | {
      type: 'RESUME';
      transferId: string;
      resumeOffset?: number;
      transport?: 'p2p' | 'pipe';
    }
  | {
      type: 'SET_PIPE_ID';
      transferId: string;
      pipeId: string;
    }
  | {
      type: 'UPDATE_META';
      transferId: string;
      filename: string;
      size: number;
      mime: string;
    }
  | {
      type: 'PROGRESS';
      transferId: string;
      transferred: number;
      total?: number;
      speedBps: number;
      etaSecs: number;
      source: 'p2p' | 'client_pipe' | 'server_pipe';
    }
  | {
      type: 'COMPLETE';
      transferId: string;
      transferred?: number;
      total?: number;
      speedBps?: number;
      hasMoreInBatch?: boolean;
    }
  | {
      type: 'TRANSPORT_ERROR';
      transferId: string;
      error: string;
      errorLang?: 'en';
    }
  | {
      type: 'TRANSPORT_CLOSED';
      transferId: string;
      error: string;
      errorLang?: 'en';
    }
  | {
      type: 'USER_CANCEL';
      transferId?: string;
      reason?: string;
    }
  | {
      type: 'PEER_CANCEL';
      transferId?: string;
      sessionId?: string;
      pipeId?: string;
      reason?: string;
    }
  | {
      type: 'DISABLE_TRUST';
    }
  | {
      type: 'RESET';
    };

export function isAlreadyReceivingPipeFromPeer(
  state: DirectDropState,
  offer: DirectPipeOffer
): state is Exclude<DirectDropState, { phase: 'idle' }> {
  if (
    state.phase !== 'negotiating' &&
    state.phase !== 'transferring_p2p' &&
    state.phase !== 'transferring_pipe' &&
    state.phase !== 'paused'
  ) {
    return false;
  }
  if (state.role !== 'receiving' || state.peerId !== offer.senderId) {
    return false;
  }
  if (state.phase === 'transferring_pipe' || state.phase === 'paused') {
    if (offer.pipeId && state.pipeId && offer.pipeId === state.pipeId) {
      return true;
    }
    const stateBatchId = state.batchId || state.pipeOffer?.batchId || '';
    const offerBatchId = offer.batchId || '';
    if (stateBatchId || offerBatchId) {
      if (!stateBatchId || stateBatchId !== offerBatchId) {
        return false;
      }
      const stateFileId = state.pipeOffer?.fileId || '';
      const offerFileId = offer.fileId || '';
      if (stateFileId && offerFileId) {
        return stateFileId === offerFileId;
      }
      return (
        offer.filename === state.filename &&
        offer.size === state.size &&
        (offer.batchIndex || 0) === state.batchIndex
      );
    }
    return offer.filename === state.filename && offer.size === state.size;
  }
  return true;
}

export interface VerifiedResumeOffsetParams {
  role: DirectDropRole;
  transport: 'p2p' | 'pipe';
  expectedSize?: number;
  stagedCheckpoint?: StagedTransferCheckpoint | null;
  structuredSaverPartialBytes?: number;
  peerOffset?: number;
  verifiedCheckpointOffset?: number;
  fallbackP2pOffset?: number;
}

/**
 * Computes a safe resume byte offset backed by verified staged bytes.
 *
 * - Receivers only report nonzero offsets backed by a matching DirectDropStagingStore
 *   checkpoint or active structured-saver partial write; unstaged native downloads
 *   always fall back to 0 so the sender restarts cleanly from byte 0.
 * - Senders honor explicit peer-reported offsets (including 0) and never synthesize a
 *   nonzero Direct Pipe resume offset from unverified local upload progress.
 */
export function resolveVerifiedResumeOffset(params: VerifiedResumeOffsetParams): number {
  const expectedSize =
    typeof params.expectedSize === 'number' && Number.isFinite(params.expectedSize) && params.expectedSize > 0
      ? Math.floor(params.expectedSize)
      : 0;

  if (params.role === 'receiving') {
    let stagedBytes = 0;
    const cp = params.stagedCheckpoint;
    if (
      cp &&
      Number.isFinite(cp.receivedBytes) &&
      cp.receivedBytes > 0 &&
      (expectedSize === 0 || cp.size === expectedSize)
    ) {
      stagedBytes = Math.floor(cp.receivedBytes);
    }
    const saverBytes =
      typeof params.structuredSaverPartialBytes === 'number' &&
      Number.isFinite(params.structuredSaverPartialBytes) &&
      params.structuredSaverPartialBytes > 0
        ? Math.floor(params.structuredSaverPartialBytes)
        : 0;
    const verified = Math.max(stagedBytes, saverBytes);
    if (verified <= 0) return 0;
    if (expectedSize > 0 && verified >= expectedSize) return 0;
    return verified;
  }

  // Sending role
  if (
    typeof params.peerOffset === 'number' &&
    Number.isFinite(params.peerOffset) &&
    params.peerOffset >= 0
  ) {
    const clamped = Math.floor(params.peerOffset);
    if (expectedSize > 0 && clamped >= expectedSize) return 0;
    return clamped;
  }

  if (
    typeof params.verifiedCheckpointOffset === 'number' &&
    Number.isFinite(params.verifiedCheckpointOffset) &&
    params.verifiedCheckpointOffset > 0
  ) {
    const clamped = Math.floor(params.verifiedCheckpointOffset);
    if (expectedSize > 0 && clamped >= expectedSize) return 0;
    return clamped;
  }

  if (
    params.transport === 'p2p' &&
    typeof params.fallbackP2pOffset === 'number' &&
    Number.isFinite(params.fallbackP2pOffset) &&
    params.fallbackP2pOffset > 0
  ) {
    const clamped = Math.floor(params.fallbackP2pOffset);
    if (expectedSize > 0 && clamped >= expectedSize) return 0;
    return clamped;
  }

  return 0;
}

export type IncomingPipeAcceptMode = 'native' | 'staged' | 'reject_unverified_offset';

/**
 * Determines how `handleAcceptIncoming` should handle an accepted Direct Pipe offer.
 * An offer with `startOffset > 0` must never use `startNativePipeDownload` (which would
 * write a truncated tail slice); it may only route to `startStagedPipeDownload` when a
 * matching staging checkpoint exists.
 */
export function resolveIncomingPipeAcceptMode(
  offer: DirectPipeOffer,
  checkpoint: StagedTransferCheckpoint | null
): IncomingPipeAcceptMode {
  const startOffset =
    offer.startOffset && Number.isFinite(offer.startOffset) && offer.startOffset > 0
      ? Math.floor(offer.startOffset)
      : 0;
  if (startOffset === 0) {
    return 'native';
  }
  if (
    checkpoint &&
    Number.isFinite(checkpoint.receivedBytes) &&
    Math.floor(checkpoint.receivedBytes) === startOffset &&
    (offer.size <= 0 || checkpoint.size === offer.size)
  ) {
    return 'staged';
  }
  return 'reject_unverified_offset';
}

export function isActiveTransferPhase(phase: DirectDropPhase): boolean {
  return (
    phase === 'negotiating' ||
    phase === 'transferring_p2p' ||
    phase === 'transferring_pipe' ||
    phase === 'paused'
  );
}

export function isPausablePhase(phase: DirectDropPhase): boolean {
  return phase === 'transferring_p2p' || phase === 'transferring_pipe';
}

export function isPausedPhase(phase: DirectDropPhase): boolean {
  return phase === 'paused';
}

export function isTerminalPhase(phase: DirectDropPhase): boolean {
  return phase === 'completed' || phase === 'failed' || phase === 'canceled';
}

export type DirectPipeDoneResolution =
  | { kind: 'ignore' }
  | {
      kind: 'complete_receiver';
      action: Extract<DirectDropAction, { type: 'COMPLETE' }>;
    }
  | {
      kind: 'record_sender_speed';
      speedBps: number;
      action: Extract<DirectDropAction, { type: 'PROGRESS' }>;
    };

export function resolveDirectPipeDone(
  state: DirectDropState,
  event: { pipeId: string; transferred: number; total: number; speedBps: number }
): DirectPipeDoneResolution {
  if (!event.pipeId || state.phase !== 'transferring_pipe' || state.pipeId !== event.pipeId) {
    return { kind: 'ignore' };
  }
  if (state.role === 'receiving') {
    return {
      kind: 'complete_receiver',
      action: {
        type: 'COMPLETE',
        transferId: state.transferId,
        transferred: event.transferred,
        total: event.total > 0 ? event.total : undefined,
        speedBps: event.speedBps > 0 ? event.speedBps : undefined,
      },
    };
  }
  if (event.speedBps > 0) {
    return {
      kind: 'record_sender_speed',
      speedBps: event.speedBps,
      action: {
        type: 'PROGRESS',
        transferId: state.transferId,
        transferred:
          event.transferred > 0
            ? event.transferred
            : event.total > 0
              ? event.total
              : state.transferred,
        total: event.total > 0 ? event.total : undefined,
        speedBps: event.speedBps,
        etaSecs: 0,
        source: 'server_pipe',
      },
    };
  }
  return { kind: 'ignore' };
}

export function resolveLiveRelayFinalSpeed(
  state: DirectDropState,
  transferId: string,
  recordedServerSpeedBps: number | null,
  fallbackSpeedBps: number
): number {
  if (recordedServerSpeedBps !== null && recordedServerSpeedBps > 0) {
    return recordedServerSpeedBps;
  }
  if (
    state.phase === 'transferring_pipe' &&
    state.transferId === transferId &&
    state.serverProgressSeen &&
    state.speedBps > 0
  ) {
    return state.speedBps;
  }
  return fallbackSpeedBps;
}

function matchesTransfer(state: DirectDropState, transferId: string): boolean {
  return state.phase !== 'idle' && state.transferId === transferId;
}

function extractMeta(state: Exclude<DirectDropState, { phase: 'idle' }>): DirectDropTransferMeta {
  return {
    transferId: state.transferId,
    role: state.role,
    sessionId: state.sessionId,
    pipeId: state.pipeId,
    peerId: state.peerId,
    peerName: state.peerName,
    filename: state.filename,
    size: state.size,
    startOffset: state.startOffset,
    mime: state.mime,
    transferred: state.transferred,
    speedBps: state.speedBps,
    etaSecs: state.etaSecs,
    batchId: state.batchId,
    batchIndex: state.batchIndex,
    batchTotal: state.batchTotal,
    autoAccepted: state.autoAccepted,
    serverProgressSeen: state.serverProgressSeen,
    pipeOffer: state.pipeOffer,
    downloadToken: state.downloadToken,
    thumbnailDataUrl: state.thumbnailDataUrl,
  };
}

export function directDropReducer(state: DirectDropState, action: DirectDropAction): DirectDropState {
  switch (action.type) {
    case 'START_SEND': {
      const startOffset =
        action.startOffset && action.startOffset > 0 ? Math.floor(action.startOffset) : 0;
      return {
        phase: 'negotiating',
        transferId: action.transferId,
        role: 'sending',
        sessionId: action.sessionId,
        pipeId: '',
        peerId: action.peerId,
        peerName: action.peerName,
        filename: action.filename,
        size: action.size,
        startOffset,
        mime: action.mime,
        transferred: startOffset,
        speedBps: 0,
        etaSecs: 0,
        batchId: action.batchId,
        batchIndex: action.batchIndex,
        batchTotal: action.batchTotal,
        autoAccepted: false,
        serverProgressSeen: false,
      };
    }

    case 'RECEIVE_INVITE': {
      const startOffset =
        action.startOffset && action.startOffset > 0 ? Math.floor(action.startOffset) : 0;
      const baseMeta: DirectDropTransferMeta = {
        transferId: action.transferId,
        role: 'receiving',
        sessionId: action.sessionId,
        pipeId: '',
        peerId: action.peerId,
        peerName: action.peerName,
        filename: action.filename,
        size: action.size,
        startOffset,
        mime: action.mime,
        transferred: startOffset,
        speedBps: 0,
        etaSecs: 0,
        batchId: action.batchId,
        batchIndex: action.batchIndex,
        batchTotal: action.batchTotal,
        autoAccepted: action.trusted,
        serverProgressSeen: false,
        thumbnailDataUrl: sanitizeThumbnailDataUrl(action.thumbnailDataUrl),
      };
      if (action.autoAccept) {
        return { phase: 'negotiating', ...baseMeta };
      }
      return { phase: 'incoming', incomingTransport: 'p2p', ...baseMeta };
    }

    case 'RECEIVE_PIPE_OFFER': {
      const { offer, downloadToken } = action;
      const alreadyReceivingFromPeer = isAlreadyReceivingPipeFromPeer(state, offer);
      const startOffset =
        offer.startOffset && offer.startOffset > 0 ? Math.floor(offer.startOffset) : 0;

      const baseMeta: DirectDropTransferMeta = {
        transferId: alreadyReceivingFromPeer ? state.transferId : action.transferId,
        role: 'receiving',
        sessionId: alreadyReceivingFromPeer ? state.sessionId : offer.pipeId,
        pipeId: offer.pipeId,
        peerId: offer.senderId,
        peerName: offer.senderName || 'LAN Device',
        filename: offer.filename,
        size: offer.size,
        startOffset,
        mime: offer.contentType || 'application/octet-stream',
        transferred: startOffset,
        speedBps: 0,
        etaSecs: 0,
        batchId: offer.batchId || '',
        batchIndex: offer.batchIndex || 0,
        batchTotal: offer.batchTotal || 0,
        autoAccepted: action.trusted || (alreadyReceivingFromPeer ? state.autoAccepted : false),
        serverProgressSeen: false,
        pipeOffer: offer,
        downloadToken,
      };

      if (alreadyReceivingFromPeer || action.autoAccept) {
        return { phase: 'transferring_pipe', ...baseMeta };
      }
      return { phase: 'incoming', incomingTransport: 'pipe', ...baseMeta };
    }

    case 'ACCEPT_INCOMING': {
      if (state.phase !== 'incoming' || state.transferId !== action.transferId) {
        return state;
      }
      const meta = extractMeta(state);
      const startOffset = meta.startOffset && meta.startOffset > 0 ? meta.startOffset : 0;
      if (state.pipeOffer) {
        return {
          phase: 'transferring_pipe',
          ...meta,
          pipeId: state.pipeOffer.pipeId,
          transferred: startOffset,
          speedBps: 0,
          etaSecs: 0,
          autoAccepted: action.autoAccepted,
        };
      }
      return {
        phase: 'negotiating',
        ...meta,
        autoAccepted: action.autoAccepted,
      };
    }

    case 'P2P_OPEN': {
      if (state.phase !== 'negotiating' || state.transferId !== action.transferId) {
        return state;
      }
      const startOffset =
        action.startOffset !== undefined
          ? Math.max(0, Math.floor(action.startOffset))
          : (state.startOffset ?? 0);
      return {
        phase: 'transferring_p2p',
        ...extractMeta(state),
        startOffset,
        transferred: startOffset,
        speedBps: 0,
        etaSecs: 0,
      };
    }

    case 'FALLBACK_TO_PIPE': {
      if (
        (state.phase !== 'negotiating' &&
          state.phase !== 'transferring_p2p' &&
          state.phase !== 'paused') ||
        state.transferId !== action.transferId
      ) {
        return state;
      }
      const nextOffset =
        action.startOffset !== undefined
          ? Math.max(0, Math.floor(action.startOffset))
          : state.phase === 'paused'
            ? state.resumeOffset
            : 0;
      return {
        phase: 'transferring_pipe',
        ...extractMeta(state),
        startOffset: nextOffset,
        transferred: nextOffset,
        speedBps: 0,
        etaSecs: 0,
        serverProgressSeen: false,
      };
    }

    case 'PAUSE': {
      if (
        (state.phase !== 'transferring_p2p' &&
          state.phase !== 'transferring_pipe' &&
          state.phase !== 'negotiating') ||
        state.transferId !== action.transferId
      ) {
        return state;
      }
      const pausedFrom: 'p2p' | 'pipe' =
        state.phase === 'transferring_pipe' ? 'pipe' : 'p2p';
      const resumeOffset = Math.max(
        0,
        Math.floor(action.resumeOffset ?? state.transferred)
      );
      return {
        phase: 'paused',
        pausedFrom,
        pausedReason: action.reason,
        resumeOffset,
        ...extractMeta(state),
        startOffset: resumeOffset,
        transferred: resumeOffset,
        speedBps: 0,
        etaSecs: 0,
      };
    }

    case 'RESUME': {
      if (state.phase !== 'paused' || state.transferId !== action.transferId) {
        return state;
      }
      const nextTransport = action.transport ?? state.pausedFrom;
      const resumeOffset = Math.max(
        0,
        Math.floor(action.resumeOffset ?? state.resumeOffset)
      );
      return {
        phase: nextTransport === 'pipe' ? 'transferring_pipe' : 'transferring_p2p',
        ...extractMeta(state),
        startOffset: resumeOffset,
        transferred: resumeOffset,
        speedBps: 0,
        etaSecs: 0,
        serverProgressSeen: false,
      };
    }

    case 'SET_PIPE_ID': {
      if (state.phase !== 'transferring_pipe' || state.transferId !== action.transferId) {
        return state;
      }
      return {
        ...state,
        pipeId: action.pipeId,
      };
    }

    case 'UPDATE_META': {
      if (
        (state.phase !== 'negotiating' && state.phase !== 'transferring_p2p') ||
        state.transferId !== action.transferId
      ) {
        return state;
      }
      return {
        ...state,
        filename: action.filename,
        size: action.size,
        mime: action.mime,
        transferred: 0,
        speedBps: 0,
        etaSecs: 0,
      };
    }

    case 'PROGRESS': {
      if (
        (state.phase !== 'transferring_p2p' && state.phase !== 'transferring_pipe') ||
        state.transferId !== action.transferId
      ) {
        return state;
      }
      if (action.source === 'client_pipe' && state.serverProgressSeen) {
        return state;
      }
      const nextSize = action.total && action.total > 0 ? action.total : state.size;
      return {
        ...state,
        size: nextSize,
        transferred: action.transferred,
        speedBps: action.speedBps,
        etaSecs: action.etaSecs,
        serverProgressSeen: action.source === 'server_pipe' ? true : state.serverProgressSeen,
      };
    }

    case 'COMPLETE': {
      if (
        (state.phase !== 'transferring_p2p' && state.phase !== 'transferring_pipe') ||
        state.transferId !== action.transferId
      ) {
        return state;
      }
      const transport = state.phase === 'transferring_pipe' ? 'pipe' : 'p2p';
      const nextSize = action.total && action.total > 0 ? action.total : state.size;
      const nextTransferred =
        action.total && action.total > 0
          ? action.total
          : action.transferred !== undefined
            ? action.transferred
            : nextSize;
      const nextSpeed =
        action.speedBps !== undefined && action.speedBps > 0 ? action.speedBps : state.speedBps;
      const hasMoreInBatch =
        action.hasMoreInBatch ??
        (state.batchTotal > 1 && state.batchIndex > 0 && state.batchIndex < state.batchTotal);
      return {
        phase: hasMoreInBatch ? 'advancing' : 'completed',
        transport,
        ...extractMeta(state),
        size: nextSize,
        transferred: nextTransferred,
        speedBps: nextSpeed,
        etaSecs: 0,
      };
    }

    case 'TRANSPORT_ERROR':
    case 'TRANSPORT_CLOSED': {
      if (!isActiveTransferPhase(state.phase) || !matchesTransfer(state, action.transferId)) {
        return state;
      }
      return {
        phase: 'failed',
        ...extractMeta(state as Exclude<DirectDropState, { phase: 'idle' }>),
        error: action.error,
        errorLang: action.errorLang,
        etaSecs: 0,
      };
    }

    case 'USER_CANCEL': {
      if (state.phase === 'idle' || isTerminalPhase(state.phase)) {
        return state;
      }
      if (action.transferId && state.transferId !== action.transferId) {
        return state;
      }
      return {
        phase: 'canceled',
        ...extractMeta(state),
        reason: action.reason,
        etaSecs: 0,
      };
    }

    case 'PEER_CANCEL': {
      if (state.phase === 'idle' || isTerminalPhase(state.phase)) {
        return state;
      }
      if (action.transferId && state.transferId !== action.transferId) {
        return state;
      }
      if (action.sessionId && state.sessionId && state.sessionId !== action.sessionId) {
        return state;
      }
      if (action.pipeId && state.pipeId && state.pipeId !== action.pipeId) {
        return state;
      }
      return {
        phase: 'canceled',
        ...extractMeta(state),
        reason: action.reason,
        etaSecs: 0,
      };
    }

    case 'DISABLE_TRUST': {
      if (state.phase === 'idle') return state;
      return {
        ...state,
        autoAccepted: false,
      };
    }

    case 'RESET': {
      return INITIAL_DIRECT_DROP_STATE;
    }

    default:
      return state;
  }
}
