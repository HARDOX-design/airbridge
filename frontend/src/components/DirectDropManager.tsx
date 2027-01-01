import React, { useCallback, useEffect, useId, useMemo, useReducer, useRef, useState } from 'react';
import {
  Archive,
  ArrowDownToLine,
  ArrowUpFromLine,
  Check,
  File as FileIcon,
  FileText,
  Film,
  Folder,
  FolderUp,
  HardDrive,
  Image as ImageIcon,
  Pause,
  Play,
  RotateCw,
  ShieldCheck,
  Upload,
  X,
  Zap,
} from 'lucide-react';
import { AccessibleModal } from './AccessibleModal';
import { LiveStatusRegion } from './LiveStatusRegion';
import { ProgressBar } from './ProgressBar';
import { ScrollableRegion } from './ScrollableRegion';
import { ShortcutKeyBadge } from './ShortcutKeyBadge';
import { useAnnouncer, type ProgressAnnouncer } from '../hooks/useAnnouncer';
import { useFocusTransition } from '../hooks/useFocusTransition';
import { getDeferredEnglishLang, useTranslation } from '../i18n';
import type { ShowToastOptions } from '../hooks/useWebSocket';
import { isAbortError } from '../utils/abortError';
import { getAuthHeaders, getDeviceId } from '../utils/device';
import { getDirectDropVerificationCode } from '../utils/verificationCode';
import {
  directDropReducer,
  INITIAL_DIRECT_DROP_STATE,
  isActiveTransferPhase,
  isAlreadyReceivingPipeFromPeer,
  isPausablePhase,
  resolveDirectPipeDone,
  resolveIncomingPipeAcceptMode,
  resolveLiveRelayFinalSpeed,
  resolveVerifiedResumeOffset,
} from '../utils/directDropMachine';
import type {
  DirectDropPauseReason,
  DirectDropState,
  DirectPipeOffer,
} from '../utils/directDropMachine';
import {
  attachReceiverChannelHandlers,
  calcEta,
  createPauseGate,
  DirectDropTransportRegistry,
  PROGRESS_THROTTLE_MS,
  sendDataChannelControlFrame,
  streamFileOverDataChannel,
} from '../utils/directDropTransport';
import {
  DirectDropStagingStore,
  verifyTransferIntegrity,
} from '../utils/directDropStaging';
import {
  isAutoAcceptPeer,
  setAutoAcceptPeer,
} from '../utils/directPrefs';
import { isMobileDevice } from '../utils/downloadCapabilities';
import { formatByteCount } from '../utils/formatDuration';
import {
  shouldIgnoreModalEnterTarget,
  shouldIgnoreModalShortcutEvent,
} from '../utils/modalShortcutGuards';
import { serverUrl } from '../utils/serverUrl';
import { withTransferGuard } from '../utils/transferGuard';
import {
  extractFilesFromList,
  scanDataTransferItems,
} from '../utils/folderUpload';
import {
  buildBatchRowsFromComposerItems,
  buildIncomingBatchRows,
  detectCommonRootFolder,
  findNextQueuedRow,
  getDisplayFolderSubpath,
  isFolderOrMultiFileBatch,
  mergeComposerItems,
  sanitizeRelativeDisplayPath,
  summarizeBatchProgress,
  summarizeBatchSelection,
  toBatchManifest,
  type DirectBatchComposerItem,
  type DirectBatchComposerRequest,
  type DirectBatchFileStatus,
  type DirectBatchManifestItem,
  type DirectBatchRow,
  type DirectDeliveryMode,
} from '../utils/directBatch';
import {
  decodeRelativePathHeader,
  DirectDropBatchSaver,
  getZipMemoryLimitBytes,
  supportsDirectoryPicker,
  type BatchSaveMode,
  type DirectoryHandleLike,
} from '../utils/directDropSaver';
import {
  canReofferBatch,
  canRetryBatchRows,
  directBatchReducer,
  INITIAL_DIRECT_BATCH_STATE,
  isBatchCancellablePhase,
  isBatchWaitingForAccept,
  shouldScheduleNextBatchRowOnResume,
  type DirectBatchAction,
  type DirectBatchRole,
  type DirectBatchState,
} from '../utils/directBatchMachine';
import {
  generateBatchThumbnails,
  generateDirectThumbnail,
  isThumbnailCandidateFile,
  sanitizeThumbnailDataUrl,
} from '../utils/directThumbnail';
import {
  completeP2pReceiveTransfer,
  finalizePendingZipOnCancel,
  resolveBatchReceiveFinalization,
  type BatchReceiveToastDescriptor,
} from '../utils/directBatchReceiveCompletion';

export type { DirectPipeOffer };

interface PipeBatchContext {
  batchId: string;
  fileId: string;
  relativePath: string;
  batchIndex: number;
  batchTotal: number;
}

interface SendQueueState {
  peerId: string;
  peerName: string;
  files: File[];
  index: number;
  batchId: string;
}

interface PipeUploadResponse {
  bytes?: number;
  transferred?: number;
  total?: number;
  speedBps?: number;
}

const INVITE_ACCEPT_TIMEOUT_MS = 30000;
const RTC_CONNECT_TIMEOUT_MS = 5000;
const PIPE_DIRECT_MIN_BYTES = 32 * 1024 * 1024;
const QUEUE_ADVANCE_DELAY_MS = 200;
const BATCH_OFFER_ACK_TIMEOUT_MS = 2500;

function formatSpeed(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return '';
  return `${(bps / (1024 * 1024)).toFixed(1)} MB/s`;
}

class LocalizedDirectDropError extends Error {}

function formatEta(
  secs: number,
  t: ReturnType<typeof useTranslation>['t']
): string {
  if (!Number.isFinite(secs) || secs <= 0.3) return '';
  if (secs < 60) return t('directDrop.etaSecondsLeft', { seconds: Math.ceil(secs) });
  const mins = Math.floor(secs / 60);
  const rem = Math.ceil(secs % 60);
  return rem > 0
    ? t('directDrop.etaMinutesSecondsLeft', { minutes: mins, seconds: rem })
    : t('directDrop.etaMinutesLeft', { minutes: mins });
}

function makeOpaqueId(prefix: string): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${prefix}_${Date.now()}_${hex}`;
}

function triggerDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename || 'download.bin';
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 10000);
}

function startNativePipeDownload(offer: DirectPipeOffer, downloadToken?: string): void {
  const qs = downloadToken ? `?tok=${encodeURIComponent(downloadToken)}` : '';
  const a = document.createElement('a');
  a.href = serverUrl(`/api/direct-pipe/${encodeURIComponent(offer.pipeId)}/download${qs}`);
  a.download = offer.filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function declineDirectPipe(pipeId: string, reason?: 'canceled'): void {
  const qs = reason === 'canceled' ? '?reason=canceled' : '';
  void fetch(serverUrl(`/api/direct-pipe/${encodeURIComponent(pipeId)}/decline${qs}`), {
    method: 'POST',
    headers: getAuthHeaders(),
  });
}

function renderFileTypeIcon(name: string, mime: string, muted: boolean): React.ReactNode {
  const lower = name.toLowerCase();
  const color = muted ? 'var(--text-tertiary)' : 'var(--accent)';
  const cls = 'w-4 h-4 shrink-0';
  if (mime.startsWith('image/') || /\.(png|jpe?g|gif|webp|svg|avif|heic)$/.test(lower)) {
    return <ImageIcon className={cls} style={{ color }} aria-hidden="true" />;
  }
  if (mime.startsWith('video/') || /\.(mp4|mov|webm|mkv|avi)$/.test(lower)) {
    return <Film className={cls} style={{ color }} aria-hidden="true" />;
  }
  if (mime === 'application/pdf' || /\.(pdf|md|txt|doc|docx|csv|json)$/.test(lower)) {
    return <FileText className={cls} style={{ color }} aria-hidden="true" />;
  }
  return <FileIcon className={cls} style={{ color }} aria-hidden="true" />;
}

function getStatusMeta(
  status: DirectBatchFileStatus,
  role: DirectBatchRole,
  t: ReturnType<typeof useTranslation>['t']
): { label: string; color: string } {
  switch (status) {
    case 'ready':
      return { label: t('directDrop.statusReady'), color: 'var(--status-success-text)' };
    case 'queued':
      return { label: t('directDrop.statusQueued'), color: 'var(--text-secondary)' };
    case 'sending':
      return { label: t('directDrop.statusSending'), color: 'var(--accent)' };
    case 'receiving':
      return {
        label: role === 'sending' ? t('directDrop.statusSending') : t('directDrop.statusReceiving'),
        color: 'var(--accent)',
      };
    case 'paused':
      return { label: t('directDrop.statusPaused'), color: 'var(--text-secondary)' };
    case 'done':
      return { label: t('directDrop.statusDone'), color: 'var(--status-success-text)' };
    case 'failed':
      return { label: t('directDrop.statusFailed'), color: 'var(--status-danger-text)' };
    case 'skipped':
    default:
      return { label: t('directDrop.statusSkipped'), color: 'var(--text-secondary)' };
  }
}

export interface DirectDropManagerProps {
  myDeviceName: string;
  myDeviceId?: string;
  sendDirectSignal: (targetId: string, signal: Record<string, unknown>) => boolean;
  pendingSend: { peerId: string; peerName: string; files: File[]; nonce: number } | null;
  onClearPendingSend: () => void;
  composerRequest?: DirectBatchComposerRequest | null;
  onClearComposerRequest?: () => void;
  onFallbackToVault?: (items: DirectBatchComposerItem[], targetPeerId: string) => void;
  consumeQueuedEvents?: () => Record<string, unknown>[];
  showToast: (
    msg: string,
    type?: 'info' | 'success' | 'error' | 'warning',
    options?: ShowToastOptions
  ) => void;
}

const DirectDropManagerImpl: React.FC<DirectDropManagerProps> = ({
  myDeviceName,
  myDeviceId,
  sendDirectSignal,
  pendingSend,
  onClearPendingSend,
  composerRequest = null,
  onClearComposerRequest,
  onFallbackToVault,
  consumeQueuedEvents,
  showToast,
}) => {
  const { t, locale } = useTranslation();
  const { createProgressTracker } = useAnnouncer();
  const { scheduleListRemovalFocus } = useFocusTransition();
  const titleId = useId();
  const [state, dispatch] = useReducer(directDropReducer, INITIAL_DIRECT_DROP_STATE);
  const [alwaysAcceptChecked, setAlwaysAcceptChecked] = useState(false);
  const [composerPeer, setComposerPeer] = useState<{ peerId: string; peerName: string } | null>(null);
  const [composerItems, setComposerItems] = useState<DirectBatchComposerItem[]>([]);
  const [deliveryMode, setDeliveryMode] = useState<DirectDeliveryMode>('direct');
  const [isComposerDragOver, setIsComposerDragOver] = useState(false);
  const [batchState, setBatchState] = useState<DirectBatchState>(INITIAL_DIRECT_BATCH_STATE);
  const [failedThumbnails, setFailedThumbnails] = useState<Record<string, true>>({});

  const composerFileInputRef = useRef<HTMLInputElement | null>(null);
  const composerFolderInputRef = useRef<HTMLInputElement | null>(null);
  const composerAddFilesBtnRef = useRef<HTMLButtonElement | null>(null);
  const composerRemoveBtnRefs = useRef<Map<DirectBatchComposerItem, HTMLButtonElement>>(new Map());
  const batchAcceptButtonRef = useRef<HTMLButtonElement | null>(null);
  const singleAcceptButtonRef = useRef<HTMLButtonElement | null>(null);
  const batchProgressTrackerRef = useRef<{
    key: string;
    tracker: ProgressAnnouncer;
    started: boolean;
    settled: boolean;
  } | null>(null);
  const stateRef = useRef(state);
  const batchStateRef = useRef<DirectBatchState>(INITIAL_DIRECT_BATCH_STATE);
  const sendFileRef = useRef<File | null>(null);
  const activeBatchCtxRef = useRef<PipeBatchContext | null>(null);
  const activeBatchFileIdRef = useRef<string>('');
  const acceptedBatchIdRef = useRef<string>('');
  const acceptedFileIdsRef = useRef<Set<string>>(new Set());
  const recvChunksRef = useRef<ArrayBuffer[]>([]);
  const queueTimerRef = useRef<number | null>(null);
  const batchAckTimerRef = useRef<number | null>(null);
  const batchAcceptTimerRef = useRef<number | null>(null);
  const lastHandledNonceRef = useRef<number>(0);
  const lastHandledComposerNonceRef = useRef<number>(0);
  const transportRegistryRef = useRef<DirectDropTransportRegistry | null>(null);
  const queueRef = useRef<SendQueueState | null>(null);
  const sendNextBatchRowRef = useRef<() => boolean>(() => false);
  const serverPipeSpeedRef = useRef<{ transferId: string; speedBps: number } | null>(null);
  const completedSenderTransferIdRef = useRef<string | null>(null);
  const batchReceiveSaverRef = useRef<DirectDropBatchSaver | null>(null);
  const batchReceiveRootNameRef = useRef<string>('');
  const activePipeFetchRef = useRef<string>('');
  const activePipeAbortRef = useRef<AbortController | null>(null);
  const stagingStoreRef = useRef<DirectDropStagingStore | null>(null);
  const storageWarningShownRef = useRef<boolean>(false);
  const resumeCheckpointsRef = useRef<Map<string, number>>(new Map());
  const offerSequenceRef = useRef<number>(0);
  const mountedRef = useRef<boolean>(true);

  const markThumbnailFailed = useCallback((key: string) => {
    setFailedThumbnails((prev) => (prev[key] ? prev : { ...prev, [key]: true }));
  }, []);

  const getStagingStore = useCallback(() => {
    if (!stagingStoreRef.current) {
      stagingStoreRef.current = new DirectDropStagingStore({
        onStorageUnavailable: () => {
          if (!storageWarningShownRef.current) {
            storageWarningShownRef.current = true;
            showToast(t('directDrop.resumeUnavailableToast'), 'warning');
          }
        },
      });
    }
    return stagingStoreRef.current;
  }, [showToast, t]);

  useEffect(() => {
    void getStagingStore().pruneExpired();
  }, [getStagingStore]);

  const computeVerifiedResumeOffset = useCallback(
    (params: {
      cur: DirectDropState;
      curBatch: DirectBatchState;
      checkpointKey: string;
      peerOffset?: number;
    }): number => {
      const { cur, curBatch, checkpointKey, peerOffset } = params;
      if (cur.phase === 'idle') return 0;
      const transport: 'p2p' | 'pipe' =
        cur.phase === 'transferring_pipe' || (cur.phase === 'paused' && cur.pausedFrom === 'pipe')
          ? 'pipe'
          : 'p2p';
      const stagedCheckpoint =
        cur.role === 'receiving' && checkpointKey
          ? getStagingStore().getCheckpoint(checkpointKey)
          : null;
      let structuredSaverPartialBytes = 0;
      if (cur.role === 'receiving') {
        const activeSaver = batchReceiveSaverRef.current;
        if (
          activeSaver &&
          (activeSaver.currentMode === 'directory' || activeSaver.currentMode === 'zip')
        ) {
          const activeFileId = activeBatchFileIdRef.current;
          const matchingRow =
            curBatch.phase !== 'idle' && activeFileId
              ? curBatch.rows.find((r) => r.fileId === activeFileId)
              : undefined;
          const relPath = sanitizeRelativeDisplayPath(
            cur.pipeOffer?.relativePath || matchingRow?.relativePath || cur.filename,
            cur.filename
          );
          structuredSaverPartialBytes = activeSaver.getPartialOffset(relPath);
        }
      }
      const verifiedCheckpointOffset = checkpointKey
        ? (resumeCheckpointsRef.current.get(checkpointKey) ?? 0)
        : 0;
      const fallbackP2pOffset = cur.phase === 'paused' ? cur.resumeOffset : cur.transferred;
      return resolveVerifiedResumeOffset({
        role: cur.role,
        transport,
        expectedSize: cur.size,
        stagedCheckpoint,
        structuredSaverPartialBytes,
        peerOffset,
        verifiedCheckpointOffset,
        fallbackP2pOffset,
      });
    },
    [getStagingStore]
  );

  const clearBatchReceiveSaver = useCallback(() => {
    if (activePipeAbortRef.current) {
      activePipeAbortRef.current.abort();
      activePipeAbortRef.current = null;
    }
    activePipeFetchRef.current = '';
    batchReceiveSaverRef.current?.clear();
    batchReceiveSaverRef.current = null;
    batchReceiveRootNameRef.current = '';
  }, []);

  const createBatchReceiveSaver = useCallback(
    (
      requestedMode: BatchSaveMode,
      rootDir: DirectoryHandleLike | null,
      folderName: string | null,
      selectedRows: readonly DirectBatchRow[]
    ): DirectDropBatchSaver => {
      let effectiveMode: BatchSaveMode = requestedMode;
      const limit = getZipMemoryLimitBytes(isMobileDevice());
      if (effectiveMode === 'zip') {
        const expectedBytes = selectedRows.reduce((sum, row) => sum + row.size, 0);
        if (expectedBytes > limit) {
          showToast(t('directDrop.zipMemoryFallbackToast'), 'warning');
          effectiveMode = 'direct';
        }
      }
      return new DirectDropBatchSaver({
        mode: effectiveMode,
        rootDir,
        folderName,
        expectedFileCount: selectedRows.length,
        zipMemoryLimitBytes: limit,
        triggerDownload,
        onZipMemoryFallback: () => {
          showToast(t('directDrop.zipMemoryFallbackToast'), 'warning');
        },
      });
    },
    [showToast, t]
  );

  const getTransportRegistry = useCallback(() => {
    if (!transportRegistryRef.current) {
      transportRegistryRef.current = new DirectDropTransportRegistry(recvChunksRef);
    }
    return transportRegistryRef.current;
  }, []);

  const clearQueueTimer = useCallback(() => {
    if (queueTimerRef.current !== null) {
      window.clearTimeout(queueTimerRef.current);
      queueTimerRef.current = null;
    }
  }, []);

  const clearBatchAckTimer = useCallback(() => {
    if (batchAckTimerRef.current !== null) {
      window.clearTimeout(batchAckTimerRef.current);
      batchAckTimerRef.current = null;
    }
  }, []);

  const clearBatchAcceptTimer = useCallback(() => {
    if (batchAcceptTimerRef.current !== null) {
      window.clearTimeout(batchAcceptTimerRef.current);
      batchAcceptTimerRef.current = null;
    }
  }, []);

  const dispatchBatch = useCallback((action: DirectBatchAction): DirectBatchState => {
    const next = directBatchReducer(batchStateRef.current, action);
    if (next !== batchStateRef.current) {
      batchStateRef.current = next;
      setBatchState(next);
    }
    return next;
  }, []);

  const showBatchReceiveToast = useCallback(
    (toast: BatchReceiveToastDescriptor | null) => {
      if (!toast) return;
      switch (toast.key) {
        case 'directDrop.savedAsZipToast':
          showToast(t('directDrop.savedAsZipToast', toast.params), toast.variant);
          break;
        case 'directDrop.savedToFolderToast':
          showToast(t('directDrop.savedToFolderToast', toast.params), toast.variant);
          break;
        case 'directDrop.receivedFilesP2p':
          showToast(t('directDrop.receivedFilesP2p', toast.params), toast.variant);
          break;
        case 'directDrop.receivedFileP2p':
          showToast(t('directDrop.receivedFileP2p', toast.params), toast.variant);
          break;
      }
    },
    [showToast, t]
  );

  const finalizeBatchReceiveIfComplete = useCallback(
    (
      nextRows: DirectBatchRow[],
      transport: 'p2p' | 'relay',
      fallbackFilename: string
    ) => {
      const toast = resolveBatchReceiveFinalization({
        rows: nextRows,
        transport,
        fallbackFilename,
        saver: batchReceiveSaverRef.current,
        batchState: batchStateRef.current,
        rootFolderName: batchReceiveRootNameRef.current,
        fallbackFolderLabel: t('directDrop.batchQueue'),
      });
      showBatchReceiveToast(toast);
    },
    [showBatchReceiveToast, t]
  );

  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  const activeTransferId =
    state.phase !== 'idle' && isActiveTransferPhase(state.phase) ? state.transferId : null;

  useEffect(() => {
    if (!activeTransferId) return;
    const registry = getTransportRegistry();
    registry.getOrCreate(activeTransferId);
    return () => {
      registry.teardown(activeTransferId);
    };
  }, [activeTransferId, getTransportRegistry]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      clearQueueTimer();
      mountedRef.current = false;
      offerSequenceRef.current += 1;
      clearBatchAckTimer();
      clearBatchAcceptTimer();
      clearBatchReceiveSaver();
      transportRegistryRef.current?.teardownAll();
      void stagingStoreRef.current?.clearAll();
    };
  }, [clearBatchAcceptTimer, clearBatchAckTimer, clearBatchReceiveSaver, clearQueueTimer]);

  const resetAll = useCallback(() => {
    offerSequenceRef.current += 1;
    clearQueueTimer();
    clearBatchAckTimer();
    clearBatchAcceptTimer();
    clearBatchReceiveSaver();
    transportRegistryRef.current?.teardownAll();
    void stagingStoreRef.current?.clearAll();
    resumeCheckpointsRef.current.clear();
    sendFileRef.current = null;
    queueRef.current = null;
    serverPipeSpeedRef.current = null;
    completedSenderTransferIdRef.current = null;
    activeBatchCtxRef.current = null;
    activeBatchFileIdRef.current = '';
    acceptedBatchIdRef.current = '';
    acceptedFileIdsRef.current = new Set();
    dispatchBatch({ type: 'RESET' });
    setAlwaysAcceptChecked(false);
    setComposerPeer(null);
    setComposerItems([]);
    setDeliveryMode('direct');
    setIsComposerDragOver(false);
    setFailedThumbnails({});
    dispatch({ type: 'RESET' });
  }, [clearBatchAcceptTimer, clearBatchAckTimer, clearBatchReceiveSaver, clearQueueTimer, dispatchBatch]);

  const scheduleInviteAcceptTimeout = useCallback(
    (
      transferId: string,
      peerName: string,
      options?: {
        beforeDispatch?: () => void;
        afterDispatch?: (timeoutMsg: string) => void;
      }
    ) => {
      const registry = getTransportRegistry();
      const handle = registry.getOrCreate(transferId);
      registry.clearInviteTimer(transferId);
      handle.inviteTimer = setTimeout(() => {
        handle.inviteTimer = null;
        if (handle.signal.aborted) return;
        const cur = stateRef.current;
        if (cur.phase !== 'negotiating' || cur.role !== 'sending' || cur.transferId !== transferId) {
          return;
        }
        options?.beforeDispatch?.();
        const timeoutMsg = t('directDrop.inviteTimeout', { peerName });
        dispatch({
          type: 'TRANSPORT_ERROR',
          transferId,
          error: timeoutMsg,
          errorLang: undefined,
        });
        options?.afterDispatch?.(timeoutMsg);
      }, INVITE_ACCEPT_TIMEOUT_MS);
    },
    [getTransportRegistry, t]
  );

  const cancelActiveTransferTransport = useCallback(
    (transferState: Exclude<DirectDropState, { phase: 'idle' }>) => {
      if (transferState.phase === 'transferring_pipe' || transferState.pipeId) {
        const pipeId = transferState.pipeId || transferState.pipeOffer?.pipeId;
        if (pipeId) {
          declineDirectPipe(pipeId, 'canceled');
        }
      } else if (transferState.peerId && transferState.sessionId) {
        sendDirectSignal(transferState.peerId, { kind: 'cancel', sessionId: transferState.sessionId });
      }
    },
    [sendDirectSignal]
  );

  const sendInviteForQueueItem = useCallback(
    (q: SendQueueState) => {
      const file = q.files[q.index];
      if (!file) {
        queueRef.current = null;
        return false;
      }

      const emitInvite = (thumbnailDataUrl?: string) => {
        if (!mountedRef.current || queueRef.current !== q) {
          return false;
        }
        const transferId = makeOpaqueId('tx');
        const sessionId = makeOpaqueId('dd');
        sendFileRef.current = file;

        const sent = sendDirectSignal(q.peerId, {
          kind: 'invite',
          sessionId,
          name: file.name,
          size: file.size,
          mime: file.type || 'application/octet-stream',
          ...(thumbnailDataUrl ? { thumbnailDataUrl } : {}),
          batchId: q.files.length > 1 ? q.batchId : undefined,
          batchIndex: q.files.length > 1 ? q.index + 1 : undefined,
          batchTotal: q.files.length > 1 ? q.files.length : undefined,
        });
        if (!sent) {
          showToast(t('directDrop.wsDisconnected'), 'error');
          sendFileRef.current = null;
          queueRef.current = null;
          if (stateRef.current.phase === 'advancing') {
            dispatch({ type: 'RESET' });
          }
          return false;
        }
        scheduleInviteAcceptTimeout(transferId, q.peerName, {
          beforeDispatch: () => {
            clearQueueTimer();
            sendFileRef.current = null;
            queueRef.current = null;
          },
        });
        dispatch({
          type: 'START_SEND',
          transferId,
          sessionId,
          peerId: q.peerId,
          peerName: q.peerName,
          filename: file.name,
          size: file.size,
          mime: file.type || 'application/octet-stream',
          batchId: q.files.length > 1 ? q.batchId : '',
          batchIndex: q.files.length > 1 ? q.index + 1 : 0,
          batchTotal: q.files.length > 1 ? q.files.length : 0,
        });
        return true;
      };

      const seq = ++offerSequenceRef.current;
      if (!isThumbnailCandidateFile(file)) {
        return emitInvite();
      }

      void generateDirectThumbnail(file)
        .then((thumbnailDataUrl) => {
          if (offerSequenceRef.current !== seq) return;
          emitInvite(thumbnailDataUrl);
        })
        .catch(() => {
          if (offerSequenceRef.current !== seq) return;
          emitInvite();
        });
      return true;
    },
    [clearQueueTimer, scheduleInviteAcceptTimeout, sendDirectSignal, showToast, t]
  );

  const advanceSendQueue = useCallback(() => {
    const q = queueRef.current;
    if (!q) return false;
    if (q.index + 1 >= q.files.length) {
      queueRef.current = null;
      return false;
    }
    const nextQueue: SendQueueState = { ...q, index: q.index + 1 };
    queueRef.current = nextQueue;
    clearQueueTimer();
    queueTimerRef.current = window.setTimeout(() => {
      queueTimerRef.current = null;
      if (queueRef.current === nextQueue) {
        sendInviteForQueueItem(nextQueue);
      }
    }, QUEUE_ADVANCE_DELAY_MS);
    return true;
  }, [clearQueueTimer, sendInviteForQueueItem]);

  const scheduleNextBatchRow = useCallback(() => {
    clearQueueTimer();
    queueTimerRef.current = window.setTimeout(() => {
      queueTimerRef.current = null;
      sendNextBatchRowRef.current();
    }, QUEUE_ADVANCE_DELAY_MS);
  }, [clearQueueTimer]);

  const completeBatchFileSend = useCallback(
    (fileId: string, transport: 'p2p' | 'relay') => {
      const curBatch = batchStateRef.current;
      if (curBatch.phase !== 'transferring') {
        activeBatchFileIdRef.current = '';
        activeBatchCtxRef.current = null;
        return false;
      }
      const remainingFailedCount = curBatch.rows.filter(
        (r) => r.fileId !== fileId && r.status === 'failed'
      ).length;
      const next = dispatchBatch({
        type: 'COMPLETE_ROW',
        fileId,
        partialFailureError:
          remainingFailedCount > 0
            ? `${remainingFailedCount} ${remainingFailedCount === 1 ? 'file' : 'files'} failed. Retry failed items below.`
            : undefined,
        partialFailureErrorLang:
          remainingFailedCount > 0 ? getDeferredEnglishLang(locale) : undefined,
      });
      activeBatchFileIdRef.current = '';
      activeBatchCtxRef.current = null;
      if (next.phase === 'transferring' && findNextQueuedRow(next.rows)) {
        scheduleNextBatchRow();
        return true;
      }
      if (next.phase === 'completed') {
        const prog = summarizeBatchProgress(next.rows);
        const filename =
          next.rows.find((r) => r.fileId === fileId)?.name || t('directDrop.defaultFile');
        showToast(
          transport === 'p2p'
            ? prog.doneCount > 1
              ? t('directDrop.sentFilesP2p', { count: prog.doneCount })
              : t('directDrop.sentFileP2p', { filename })
            : prog.doneCount > 1
              ? t('directDrop.sentFilesRelay', { count: prog.doneCount })
              : t('directDrop.sentFileRelay', { filename }),
          'success'
        );
      }
      return false;
    },
    [dispatchBatch, locale, scheduleNextBatchRow, showToast, t]
  );

  const failBatchFileSend = useCallback(
    (fileId: string, errMsg: string, errorLang?: 'en', explicitResumeOffset?: number) => {
      const curBatch = batchStateRef.current;
      if (curBatch.phase !== 'transferring' && curBatch.phase !== 'paused') {
        activeBatchFileIdRef.current = '';
        activeBatchCtxRef.current = null;
        return;
      }
      const failedCount = curBatch.rows.filter(
        (r) => r.fileId === fileId || r.status === 'failed'
      ).length;
      const resumeOffset =
        explicitResumeOffset !== undefined
          ? explicitResumeOffset
          : resumeCheckpointsRef.current.get(fileId);
      const next = dispatchBatch({
        type: 'FAIL_ROW',
        fileId,
        error: errMsg,
        errorLang,
        resumeOffset,
        multiFailureError: `${failedCount} files failed. Use Retry to re-send them.`,
        multiFailureErrorLang: getDeferredEnglishLang(locale),
      });
      activeBatchFileIdRef.current = '';
      activeBatchCtxRef.current = null;
      if (next.phase === 'transferring' && findNextQueuedRow(next.rows)) {
        scheduleNextBatchRow();
      }
    },
    [dispatchBatch, locale, scheduleNextBatchRow]
  );

  const completeSenderTransfer = useCallback(
    ({
      transferId,
      file,
      speedBps,
      transport,
      transferred,
      total,
      batchCtx,
    }: {
      transferId: string;
      file: File;
      speedBps: number;
      transport: 'pipe' | 'p2p';
      transferred?: number;
      total?: number;
      batchCtx?: PipeBatchContext | null;
    }): boolean => {
      if (completedSenderTransferIdRef.current === transferId) {
        return false;
      }
      const latest = stateRef.current;
      if (
        latest.phase === 'idle' ||
        !isActiveTransferPhase(latest.phase) ||
        latest.role !== 'sending' ||
        latest.transferId !== transferId
      ) {
        return false;
      }
      completedSenderTransferIdRef.current = transferId;
      if (serverPipeSpeedRef.current?.transferId === transferId) {
        serverPipeSpeedRef.current = null;
      }
      if (batchCtx && batchStateRef.current.phase === 'transferring') {
        const hasMore = completeBatchFileSend(
          batchCtx.fileId,
          transport === 'pipe' ? 'relay' : 'p2p'
        );
        dispatch({
          type: 'COMPLETE',
          transferId,
          transferred: transferred !== undefined && transferred >= 0 ? transferred : file.size,
          total: total !== undefined && total > 0 ? total : file.size,
          speedBps,
          hasMoreInBatch: hasMore,
        });
        return true;
      }
      const q = queueRef.current;
      const batchCount = q && q.files.length > 1 ? q.files.length : 0;
      const queuedNext = advanceSendQueue();
      dispatch({
        type: 'COMPLETE',
        transferId,
        transferred: transferred !== undefined && transferred >= 0 ? transferred : file.size,
        total: total !== undefined && total > 0 ? total : file.size,
        speedBps,
        hasMoreInBatch: queuedNext,
      });
      if (!queuedNext) {
        if (transport === 'pipe') {
          showToast(
            batchCount > 1
              ? t('directDrop.sentFilesRelay', { count: batchCount })
              : t('directDrop.sentFileRelay', { filename: file.name }),
            'success'
          );
        } else {
          showToast(
            batchCount > 1
              ? t('directDrop.sentFilesP2p', { count: batchCount })
              : t('directDrop.sentFileP2p', { filename: file.name }),
            'success'
          );
        }
      }
      return true;
    },
    [advanceSendQueue, completeBatchFileSend, showToast, t]
  );

  const pipeSenderTransferId =
    state.phase === 'transferring_pipe' && state.role === 'sending' ? state.transferId : null;

  useEffect(() => {
    if (!pipeSenderTransferId) return;
    const current = stateRef.current;
    const file = sendFileRef.current;
    if (
      !file ||
      current.phase !== 'transferring_pipe' ||
      current.role !== 'sending' ||
      current.transferId !== pipeSenderTransferId
    ) {
      return;
    }

    const registry = getTransportRegistry();
    registry.teardownP2P(pipeSenderTransferId);
    const handle = registry.getOrCreate(pipeSenderTransferId);
    const batchCtx = activeBatchCtxRef.current;
    const checkpointKey = batchCtx?.fileId || current.sessionId;
    const rawOffset = current.startOffset || 0;
    const startOffset =
      file.size > 0 && rawOffset > 0 && rawOffset < file.size ? Math.floor(rawOffset) : 0;
    const payload = startOffset > 0 ? file.slice(startOffset) : file;
    const startedAt = performance.now();
    let lastUiTick = 0;

    void (async () => {
      try {
        const uploadResult = await withTransferGuard(async () => {
          const offerRes = await fetch(serverUrl('/api/direct-pipe/offer'), {
            method: 'POST',
            headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({
              targetId: current.peerId,
              filename: file.name,
              relativePath: batchCtx?.relativePath || undefined,
              size: file.size,
              startOffset: startOffset > 0 ? startOffset : undefined,
              contentType: file.type || 'application/octet-stream',
              senderName: myDeviceName,
              batchId: batchCtx?.batchId || (current.batchTotal > 1 ? current.batchId : undefined),
              fileId: batchCtx?.fileId || undefined,
              batchIndex: batchCtx?.batchIndex || (current.batchTotal > 1 ? current.batchIndex : undefined),
              batchTotal: batchCtx?.batchTotal || (current.batchTotal > 1 ? current.batchTotal : undefined),
            }),
            signal: handle.signal,
          });
          if (!offerRes.ok) {
            throw new LocalizedDirectDropError(
              t('directDrop.relayOfferFailed', { status: offerRes.status })
            );
          }
          const offerData = (await offerRes.json()) as { offer?: DirectPipeOffer };
          const pipeId = offerData.offer?.pipeId;
          if (!pipeId) {
            throw new LocalizedDirectDropError(t('directDrop.missingRelayPipeId'));
          }
          if (handle.signal.aborted) {
            declineDirectPipe(pipeId, 'canceled');
            return {};
          }
          dispatch({ type: 'SET_PIPE_ID', transferId: pipeSenderTransferId, pipeId });

          return await new Promise<PipeUploadResponse>((resolve, reject) => {
            if (handle.signal.aborted) {
              reject(new Error('aborted'));
              return;
            }
            const xhr = new XMLHttpRequest();
            handle.xhr = xhr;
            xhr.open('POST', serverUrl(`/api/direct-pipe/${encodeURIComponent(pipeId)}/upload`), true);
            const headers = getAuthHeaders({
              'Content-Type': file.type || 'application/octet-stream',
            });
            for (const [k, v] of Object.entries(headers)) {
              xhr.setRequestHeader(k, v);
            }
            xhr.upload.onprogress = (ev) => {
              if (handle.signal.aborted || stateRef.current.phase === 'paused') return;
              const now = performance.now();
              const transferred = Math.min(file.size, startOffset + ev.loaded);
              if (now - lastUiTick < PROGRESS_THROTTLE_MS && transferred < file.size) {
                return;
              }
              lastUiTick = now;
              const elapsedSec = Math.max(0.001, (now - startedAt) / 1000);
              const speedBps = ev.loaded / elapsedSec;
              if (batchCtx && batchStateRef.current.phase === 'transferring') {
                dispatchBatch({
                  type: 'ROW_PROGRESS',
                  fileId: batchCtx.fileId,
                  transferred,
                });
              }
              dispatch({
                type: 'PROGRESS',
                transferId: pipeSenderTransferId,
                transferred,
                speedBps,
                etaSecs: calcEta(file.size, transferred, speedBps),
                source: 'client_pipe',
              });
            };
            xhr.onload = () => {
              if (handle.xhr === xhr) handle.xhr = null;
              if (xhr.status >= 200 && xhr.status < 300) {
                let parsed: PipeUploadResponse = {};
                if (xhr.responseText) {
                  try {
                    const data = JSON.parse(xhr.responseText) as Record<string, unknown>;
                    if (data && typeof data === 'object') {
                      parsed = {
                        bytes: typeof data.bytes === 'number' ? data.bytes : undefined,
                        transferred:
                          typeof data.transferred === 'number' ? data.transferred : undefined,
                        total: typeof data.total === 'number' ? data.total : undefined,
                        speedBps: typeof data.speedBps === 'number' ? data.speedBps : undefined,
                      };
                    }
                  } catch {
                    // ignore non-JSON body from legacy servers
                  }
                }
                resolve(parsed);
              } else {
                let serverError = '';
                if (xhr.responseText) {
                  try {
                    const data = JSON.parse(xhr.responseText) as { error?: unknown };
                    if (typeof data?.error === 'string' && data.error.trim()) {
                      serverError = data.error.trim();
                    }
                  } catch {
                    // ignore non-JSON error body
                  }
                }
                reject(
                  serverError
                    ? new Error(serverError)
                    : new LocalizedDirectDropError(
                        t('directDrop.relayStreamFailed', { status: xhr.status })
                      )
                );
              }
            };
            xhr.onerror = () => {
              if (handle.xhr === xhr) handle.xhr = null;
              reject(new LocalizedDirectDropError(t('directDrop.relayNetworkError')));
            };
            xhr.onabort = () => {
              if (handle.xhr === xhr) handle.xhr = null;
              reject(new Error('aborted'));
            };
            xhr.send(payload);
          });
        });

        if (handle.signal.aborted || stateRef.current.phase === 'paused') return;
        if (checkpointKey) {
          resumeCheckpointsRef.current.delete(checkpointKey);
        }
        const totalSec = Math.max(0.001, (performance.now() - startedAt) / 1000);
        const recordedSpeed =
          serverPipeSpeedRef.current?.transferId === pipeSenderTransferId
            ? serverPipeSpeedRef.current.speedBps
            : null;
        const speedBps =
          uploadResult.speedBps !== undefined && uploadResult.speedBps > 0
            ? uploadResult.speedBps
            : resolveLiveRelayFinalSpeed(
                stateRef.current,
                pipeSenderTransferId,
                recordedSpeed,
                payload.size / totalSec
              );
        completeSenderTransfer({
          transferId: pipeSenderTransferId,
          file,
          speedBps,
          transport: 'pipe',
          transferred: uploadResult.transferred,
          total: uploadResult.total,
          batchCtx,
        });
      } catch (err) {
        if (
          handle.signal.aborted ||
          stateRef.current.phase === 'paused' ||
          isAbortError(err) ||
          (err instanceof Error && err.message === 'aborted')
        ) {
          return;
        }
        const isLocalized = err instanceof LocalizedDirectDropError;
        const hasRawMessage = !isLocalized && err instanceof Error && err.message.trim().length > 0;
        const msg = isLocalized
          ? err.message
          : hasRawMessage
            ? err.message
            : t('directDrop.transferFailed');
        const errorLang = hasRawMessage ? getDeferredEnglishLang(locale) : undefined;
        dispatch({ type: 'TRANSPORT_ERROR', transferId: pipeSenderTransferId, error: msg, errorLang });
        if (batchCtx && batchStateRef.current.phase === 'transferring') {
          failBatchFileSend(batchCtx.fileId, msg, errorLang);
        } else {
          clearQueueTimer();
          sendFileRef.current = null;
          queueRef.current = null;
        }
      }
    })();
  }, [
    clearQueueTimer,
    completeSenderTransfer,
    dispatchBatch,
    failBatchFileSend,
    getTransportRegistry,
    locale,
    myDeviceName,
    pipeSenderTransferId,
    t,
  ]);

  const beginSenderWebRTC = useCallback(
    async (
      transferId: string,
      sessionId: string,
      peerId: string,
      file: File,
      batchCtx?: PipeBatchContext | null,
      initialStartOffset = 0
    ) => {
      const startOffset =
        file.size > 0 && initialStartOffset > 0 && initialStartOffset < file.size
          ? Math.floor(initialStartOffset)
          : 0;
      const checkpointKey = batchCtx?.fileId || sessionId;
      let lastTransferred = startOffset;

      if (typeof RTCPeerConnection === 'undefined') {
        dispatch({ type: 'FALLBACK_TO_PIPE', transferId, startOffset });
        return;
      }
      const registry = getTransportRegistry();
      registry.teardownP2P(transferId);
      const handle = registry.getOrCreate(transferId);
      if (handle.signal.aborted) return;

      const pauseGate = createPauseGate();
      handle.pauseGate = pauseGate;

      const pc = new RTCPeerConnection({ iceServers: [] });
      handle.pc = pc;
      const dc = pc.createDataChannel('airbridge-direct', { ordered: true });
      dc.binaryType = 'arraybuffer';
      handle.dc = dc;

      handle.fallbackTimer = window.setTimeout(() => {
        if (dc.readyState !== 'open' && !handle.signal.aborted) {
          dispatch({ type: 'FALLBACK_TO_PIPE', transferId, startOffset: lastTransferred });
        }
      }, RTC_CONNECT_TIMEOUT_MS);

      pc.onicecandidate = (ev) => {
        if (ev.candidate && !handle.signal.aborted) {
          sendDirectSignal(peerId, {
            kind: 'ice',
            sessionId,
            candidate: ev.candidate.toJSON(),
          });
        }
      };

      pc.oniceconnectionstatechange = () => {
        if (
          pc.iceConnectionState === 'failed' &&
          !handle.signal.aborted &&
          stateRef.current.phase !== 'paused'
        ) {
          dispatch({ type: 'FALLBACK_TO_PIPE', transferId, startOffset: lastTransferred });
        }
      };

      dc.onopen = () => {
        registry.clearFallbackTimer(transferId);
        if (handle.signal.aborted) return;
        dispatch({ type: 'P2P_OPEN', transferId, startOffset });
        void withTransferGuard(() =>
          streamFileOverDataChannel({
            pc,
            dc,
            file,
            signal: handle.signal,
            startOffset,
            pauseGate,
            fileId: batchCtx?.fileId,
            relativePath: batchCtx?.relativePath,
            channelClosedMessage: t('directDrop.p2pChannelClosed'),
            onPeerPause: (confirmedOffset) => {
              if (handle.signal.aborted) return;
              const offset = Math.max(lastTransferred, confirmedOffset || 0);
              dispatch({
                type: 'PAUSE',
                transferId,
                reason: 'peer',
                resumeOffset: offset,
              });
              if (batchCtx && batchStateRef.current.phase === 'transferring') {
                dispatchBatch({
                  type: 'PAUSE_BATCH',
                  reason: 'peer',
                  fileId: batchCtx.fileId,
                  resumeOffset: offset,
                });
              }
            },
            onPeerResume: (offset) => {
              if (handle.signal.aborted) return;
              if (offset > 0 && offset < file.size) {
                lastTransferred = Math.max(lastTransferred, offset);
              }
              dispatch({ type: 'RESUME', transferId, resumeOffset: lastTransferred });
              if (batchCtx && batchStateRef.current.phase === 'paused') {
                dispatchBatch({ type: 'RESUME_BATCH', fileId: batchCtx.fileId });
              }
            },
            onProgress: ({ transferred, speedBps, etaSecs }) => {
              if (handle.signal.aborted) return;
              lastTransferred = transferred;
              if (checkpointKey && transferred > 0 && transferred < file.size) {
                resumeCheckpointsRef.current.set(checkpointKey, transferred);
              }
              if (batchCtx && batchStateRef.current.phase === 'transferring') {
                dispatchBatch({
                  type: 'ROW_PROGRESS',
                  fileId: batchCtx.fileId,
                  transferred,
                });
              }
              dispatch({
                type: 'PROGRESS',
                transferId,
                transferred,
                speedBps,
                etaSecs,
                source: 'p2p',
              });
            },
          })
        )
          .then(({ speedBps }) => {
            if (handle.signal.aborted) return;
            if (checkpointKey) {
              resumeCheckpointsRef.current.delete(checkpointKey);
            }
            completeSenderTransfer({
              transferId,
              file,
              speedBps,
              transport: 'p2p',
              batchCtx,
            });
          })
          .catch((err) => {
            if (handle.signal.aborted || isAbortError(err) || stateRef.current.phase === 'paused') {
              return;
            }
            dispatch({ type: 'FALLBACK_TO_PIPE', transferId, startOffset: lastTransferred });
          });
      };

      try {
        const offer = await pc.createOffer();
        if (handle.signal.aborted) return;
        await pc.setLocalDescription(offer);
        if (handle.signal.aborted) return;
        sendDirectSignal(peerId, {
          kind: 'rtc_offer',
          sessionId,
          sdp: offer,
        });
      } catch {
        if (!handle.signal.aborted) {
          dispatch({ type: 'FALLBACK_TO_PIPE', transferId, startOffset: lastTransferred });
        }
      }
    },
    [completeSenderTransfer, dispatchBatch, getTransportRegistry, sendDirectSignal, t]
  );

  const sendNextBatchRow = useCallback(() => {
    const curBatch = batchStateRef.current;
    if (curBatch.phase !== 'transferring' || curBatch.role !== 'sending') return false;
    const nextRow = findNextQueuedRow(curBatch.rows);
    if (!nextRow || !nextRow.file) {
      return false;
    }

    const activeRows = curBatch.rows.filter((r) => r.status !== 'skipped');
    const batchIndex = Math.max(1, activeRows.findIndex((r) => r.fileId === nextRow.fileId) + 1);
    const batchTotal = Math.max(1, activeRows.length);
    const transferId = makeOpaqueId('tx');
    const sessionId = makeOpaqueId('dd');
    const rawResumeOffset =
      nextRow.resumeOffset ?? resumeCheckpointsRef.current.get(nextRow.fileId) ?? 0;
    const startOffset =
      nextRow.size > 0 && rawResumeOffset > 0 && rawResumeOffset < nextRow.size
        ? Math.floor(rawResumeOffset)
        : 0;
    const batchCtx: PipeBatchContext = {
      batchId: curBatch.batchId,
      fileId: nextRow.fileId,
      relativePath: nextRow.relativePath,
      batchIndex,
      batchTotal,
    };

    activeBatchFileIdRef.current = nextRow.fileId;
    activeBatchCtxRef.current = batchCtx;
    sendFileRef.current = nextRow.file;

    dispatchBatch({
      type: 'START_ROW_TRANSFER',
      fileId: nextRow.fileId,
      sessionId,
      startOffset,
    });

    dispatch({
      type: 'START_SEND',
      transferId,
      sessionId,
      peerId: curBatch.peerId,
      peerName: curBatch.peerName,
      filename: nextRow.name,
      size: nextRow.size,
      mime: nextRow.mime,
      batchId: curBatch.batchId,
      batchIndex,
      batchTotal,
      startOffset,
    });

    if (
      !curBatch.legacyFallback &&
      (curBatch.receiverIsMobile || nextRow.size >= PIPE_DIRECT_MIN_BYTES)
    ) {
      dispatch({ type: 'FALLBACK_TO_PIPE', transferId, startOffset });
      return true;
    }

    const sent = sendDirectSignal(curBatch.peerId, {
      kind: 'invite',
      sessionId,
      name: nextRow.name,
      relativePath: nextRow.relativePath,
      fileId: nextRow.fileId,
      size: nextRow.size,
      mime: nextRow.mime,
      ...(curBatch.legacyFallback && nextRow.thumbnailDataUrl
        ? { thumbnailDataUrl: nextRow.thumbnailDataUrl }
        : {}),
      batchId: curBatch.batchId,
      batchIndex,
      batchTotal,
      startOffset: startOffset > 0 ? startOffset : undefined,
    });
    if (!sent) {
      const wsErr = t('directDrop.wsDisconnected');
      dispatch({
        type: 'TRANSPORT_ERROR',
        transferId,
        error: wsErr,
        errorLang: undefined,
      });
      failBatchFileSend(nextRow.fileId, wsErr);
      return false;
    }

    scheduleInviteAcceptTimeout(transferId, curBatch.peerName, {
      afterDispatch: (timeoutMsg) => {
        failBatchFileSend(nextRow.fileId, timeoutMsg);
      },
    });
    return true;
  }, [
    dispatchBatch,
    failBatchFileSend,
    scheduleInviteAcceptTimeout,
    sendDirectSignal,
    t,
  ]);

  useEffect(() => {
    sendNextBatchRowRef.current = sendNextBatchRow;
  }, [sendNextBatchRow]);

  const armBatchOfferAckTimer = useCallback(
    (batchId: string) => {
      clearBatchAckTimer();
      // Backward compatibility: if an older peer does not send batch_ack / batch_accept / batch_decline,
      // automatically fall back to legacy single-file invite signals.
      batchAckTimerRef.current = window.setTimeout(() => {
        batchAckTimerRef.current = null;
        const next = dispatchBatch({ type: 'LEGACY_FALLBACK', batchId });
        if (next.phase === 'transferring' && next.batchId === batchId && next.legacyFallback) {
          sendNextBatchRowRef.current();
        }
      }, BATCH_OFFER_ACK_TIMEOUT_MS);
    },
    [clearBatchAckTimer, dispatchBatch]
  );

  const startBatchSend = useCallback(
    (peerId: string, peerName: string, items: DirectBatchComposerItem[]) => {
      const validItems = items.filter((item) => Boolean(item?.file));
      if (validItems.length === 0) return;

      clearQueueTimer();
      clearBatchAckTimer();
      clearBatchAcceptTimer();
      transportRegistryRef.current?.teardownAll();
      dispatch({ type: 'RESET' });

      const batchId = makeOpaqueId('batch');
      const sessionId = makeOpaqueId('dd');
      const { rows, folderName, totalSize } = buildBatchRowsFromComposerItems(validItems);

      activeBatchFileIdRef.current = '';
      activeBatchCtxRef.current = null;
      setComposerPeer(null);
      setComposerItems([]);
      setDeliveryMode('direct');
      setIsComposerDragOver(false);

      const emitBatchOffer = (offerRows: DirectBatchRow[]) => {
        if (!mountedRef.current) return;
        const sent = sendDirectSignal(peerId, {
          kind: 'batch_offer',
          batchId,
          sessionId,
          folderName: folderName || undefined,
          files: toBatchManifest(offerRows),
          totalSize,
        });
        if (!sent) {
          showToast(t('directDrop.wsDisconnected'), 'error');
          resetAll();
          return;
        }

        dispatchBatch({
          type: 'START_OFFER',
          batchId,
          sessionId,
          peerId,
          peerName,
          folderName,
          rows: offerRows,
        });
        armBatchOfferAckTimer(batchId);
      };

      const seq = ++offerSequenceRef.current;
      const hasThumbnailCandidates = rows.some((row) => isThumbnailCandidateFile(row.file));
      if (!hasThumbnailCandidates) {
        emitBatchOffer(rows);
        return;
      }

      void generateBatchThumbnails(rows.map((row) => row.file))
        .then((thumbnails) => {
          if (offerSequenceRef.current !== seq) return;
          const rowsWithThumbnails = rows.map((row, idx) =>
            thumbnails[idx] ? { ...row, thumbnailDataUrl: thumbnails[idx] } : row
          );
          emitBatchOffer(rowsWithThumbnails);
        })
        .catch(() => {
          if (offerSequenceRef.current !== seq) return;
          emitBatchOffer(rows);
        });
    },
    [
      armBatchOfferAckTimer,
      clearBatchAcceptTimer,
      clearBatchAckTimer,
      clearQueueTimer,
      dispatchBatch,
      resetAll,
      sendDirectSignal,
      showToast,
      t,
    ]
  );

  useEffect(() => {
    if (!composerRequest || composerRequest.nonce === lastHandledComposerNonceRef.current) {
      return;
    }
    lastHandledComposerNonceRef.current = composerRequest.nonce;
    const req = composerRequest;
    window.queueMicrotask(() => {
      clearQueueTimer();
      clearBatchAckTimer();
      clearBatchAcceptTimer();
      transportRegistryRef.current?.teardownAll();
      dispatch({ type: 'RESET' });
      activeBatchFileIdRef.current = '';
      activeBatchCtxRef.current = null;
      dispatchBatch({ type: 'RESET' });
      setComposerItems(req.items);
      setDeliveryMode('direct');
      setIsComposerDragOver(false);
      setComposerPeer({ peerId: req.peerId, peerName: req.peerName });
      onClearComposerRequest?.();
    });
  }, [
    clearBatchAcceptTimer,
    clearBatchAckTimer,
    clearQueueTimer,
    composerRequest,
    dispatchBatch,
    onClearComposerRequest,
  ]);

  useEffect(() => {
    if (!pendingSend || pendingSend.nonce === lastHandledNonceRef.current) {
      return;
    }
    lastHandledNonceRef.current = pendingSend.nonce;
    const files = pendingSend.files.filter(Boolean);
    if (files.length === 0) {
      onClearPendingSend();
      return;
    }
    const q: SendQueueState = {
      peerId: pendingSend.peerId,
      peerName: pendingSend.peerName,
      files,
      index: 0,
      batchId: makeOpaqueId('batch'),
    };
    queueRef.current = q;
    window.queueMicrotask(() => {
      sendInviteForQueueItem(q);
      onClearPendingSend();
    });
  }, [onClearPendingSend, pendingSend, sendInviteForQueueItem]);

  const startStagedPipeDownload = useCallback(
    (
      transferId: string,
      offer: DirectPipeOffer,
      downloadToken?: string,
      explicitStagingKey?: string
    ) => {
      if (activePipeAbortRef.current) {
        activePipeAbortRef.current.abort();
      }
      const fetchController = new AbortController();
      activePipeAbortRef.current = fetchController;
      const stagingKey =
        explicitStagingKey ||
        offer.fileId ||
        (stateRef.current.phase !== 'idle' ? stateRef.current.sessionId : offer.pipeId);
      const startedAt = performance.now();
      let lastUiTick = 0;

      const isPausedNow = () => stateRef.current.phase === 'paused';

      void (async () => {
        try {
          const store = getStagingStore();
          const hasPersistentCapacity = await store.hasPersistentCapacity(offer.size);
          if (fetchController.signal.aborted || isPausedNow()) {
            return;
          }
          if (!hasPersistentCapacity) {
            if (activePipeAbortRef.current === fetchController) {
              activePipeAbortRef.current = null;
            }
            if (activePipeFetchRef.current === offer.pipeId) {
              activePipeFetchRef.current = '';
            }
            startNativePipeDownload(offer, downloadToken);
            return;
          }

          activePipeFetchRef.current = offer.pipeId;
          const qs = downloadToken ? `?tok=${encodeURIComponent(downloadToken)}` : '';
          const resp = await fetch(
            serverUrl(`/api/direct-pipe/${encodeURIComponent(offer.pipeId)}/download${qs}`),
            {
              headers: getAuthHeaders(),
              signal: fetchController.signal,
            }
          );
          if (!resp.ok) {
            throw new LocalizedDirectDropError(
              t('directDrop.relayStreamFailed', { status: resp.status })
            );
          }
          const headerOffsetRaw = Number(resp.headers.get('X-AirBridge-Start-Offset'));
          const effectiveStartOffset =
            Number.isFinite(headerOffsetRaw) && headerOffsetRaw > 0
              ? Math.floor(headerOffsetRaw)
              : offer.startOffset && offer.startOffset > 0
                ? Math.floor(offer.startOffset)
                : 0;

          if (effectiveStartOffset === 0) {
            await store.clear(stagingKey);
          }
          await store.begin({
            key: stagingKey,
            name: offer.filename,
            size: offer.size,
            mime: offer.contentType || 'application/octet-stream',
            reset: effectiveStartOffset === 0,
          });

          let streamBytes = 0;
          if (resp.body) {
            const reader = resp.body.getReader();
            while (true) {
              if (fetchController.signal.aborted) {
                try {
                  await reader.cancel();
                } catch {
                  // ignore
                }
                return;
              }
              const { done, value } = await reader.read();
              if (done) break;
              if (!value || value.byteLength === 0) continue;
              const chunk = value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
              const totalStaged = await store.appendChunk(stagingKey, chunk);
              streamBytes += value.byteLength;
              const totalTransferred = Math.max(effectiveStartOffset + streamBytes, totalStaged);
              resumeCheckpointsRef.current.set(stagingKey, totalTransferred);

              const tick = performance.now();
              if (tick - lastUiTick >= PROGRESS_THROTTLE_MS || totalTransferred >= offer.size) {
                lastUiTick = tick;
                const elapsedSec = Math.max(0.001, (tick - startedAt) / 1000);
                const speedBps = streamBytes / elapsedSec;
                if (batchStateRef.current.phase === 'transferring' && offer.fileId) {
                  dispatchBatch({
                    type: 'ROW_PROGRESS',
                    fileId: offer.fileId,
                    transferred: totalTransferred,
                  });
                }
                dispatch({
                  type: 'PROGRESS',
                  transferId,
                  transferred: totalTransferred,
                  speedBps,
                  etaSecs: calcEta(offer.size, totalTransferred, speedBps),
                  source: 'client_pipe',
                });
              }
            }
          } else {
            const buf = await resp.arrayBuffer();
            await store.appendChunk(stagingKey, buf);
            streamBytes = buf.byteLength;
          }

          if (fetchController.signal.aborted || isPausedNow()) return;
          if (activePipeFetchRef.current === offer.pipeId) {
            activePipeFetchRef.current = '';
          }

          const stagedBlob = await store.readBlob(stagingKey);
          const integrity = stagedBlob
            ? await verifyTransferIntegrity(stagedBlob, offer.size)
            : { valid: false, actualSize: 0, reason: 'missing staged file' };
          if (!stagedBlob || !integrity.valid) {
            await store.clear(stagingKey);
            resumeCheckpointsRef.current.delete(stagingKey);
            throw new LocalizedDirectDropError(t('directDrop.integrityCheckFailed'));
          }

          triggerDownload(stagedBlob, offer.filename);
          await store.clear(stagingKey, { deferFileRemovalMs: 10000 });
          resumeCheckpointsRef.current.delete(stagingKey);

          const elapsedSec = Math.max(0.001, (performance.now() - startedAt) / 1000);
          dispatch({
            type: 'COMPLETE',
            transferId,
            transferred: stagedBlob.size,
            total: offer.size > 0 ? offer.size : stagedBlob.size,
            speedBps: streamBytes / elapsedSec,
          });
          if (
            batchStateRef.current.phase === 'transferring' &&
            batchStateRef.current.role === 'receiving' &&
            offer.fileId
          ) {
            const next = dispatchBatch({ type: 'COMPLETE_ROW', fileId: offer.fileId });
            if (next.phase !== 'idle') {
              finalizeBatchReceiveIfComplete(next.rows, 'relay', offer.filename);
            }
          }
        } catch (err) {
          if (
            fetchController.signal.aborted ||
            stateRef.current.phase === 'paused' ||
            isAbortError(err)
          ) {
            return;
          }
          if (activePipeFetchRef.current === offer.pipeId) {
            activePipeFetchRef.current = '';
          }
          const isLocalized = err instanceof LocalizedDirectDropError;
          const rawErr =
            !isLocalized && err instanceof Error && err.message.trim() ? err.message.trim() : '';
          const errMsg = isLocalized ? err.message : rawErr || t('directDrop.transferInterrupted');
          const errorLang = rawErr ? getDeferredEnglishLang(locale) : undefined;
          dispatch({
            type: 'TRANSPORT_ERROR',
            transferId,
            error: errMsg,
            errorLang,
          });
          if (
            batchStateRef.current.phase === 'transferring' &&
            batchStateRef.current.role === 'receiving' &&
            offer.fileId
          ) {
            dispatchBatch({
              type: 'FAIL_ROW',
              fileId: offer.fileId,
              error: errMsg,
              errorLang,
              resumeOffset: getStagingStore().getCheckpoint(stagingKey)?.receivedBytes ?? 0,
            });
          }
        }
      })();
    },
    [dispatchBatch, finalizeBatchReceiveIfComplete, getStagingStore, locale, t]
  );

  useEffect(() => {
    const handleDirectEventDetail = (data: Record<string, unknown>) => {
      const type = String(data.type || '');
      const cur = stateRef.current;
      const curBatch = batchStateRef.current;

      if (type === 'direct_signal_error') {
        clearQueueTimer();
        clearBatchAckTimer();
        clearBatchAcceptTimer();
        sendFileRef.current = null;
        queueRef.current = null;
        if (cur.phase !== 'idle' && isActiveTransferPhase(cur.phase)) {
          dispatch({
            type: 'TRANSPORT_ERROR',
            transferId: cur.transferId,
            error: t('directDrop.peerOffline'),
            errorLang: undefined,
          });
        }
        if (curBatch.phase === 'transferring' && activeBatchFileIdRef.current) {
          failBatchFileSend(activeBatchFileIdRef.current, t('directDrop.peerOffline'));
        } else if (curBatch.phase !== 'idle') {
          dispatchBatch({
            type: 'SIGNAL_ERROR',
            error: t('directDrop.peerOffline'),
            errorLang: undefined,
          });
        }
        return;
      }

      if (type === 'direct_pipe_progress') {
        const pipeId = String(data.pipeId || '');
        if (!pipeId || cur.phase !== 'transferring_pipe' || cur.pipeId !== pipeId) return;
        const transferred = Number(data.transferred) || 0;
        const total = Number(data.total) || 0;
        const speedBps = Number(data.speedBps) || 0;
        const etaSecs = Number(data.etaSecs) || calcEta(total, transferred, speedBps);
        const fileId = typeof data.fileId === 'string' ? data.fileId : activeBatchFileIdRef.current;
        if (curBatch.phase === 'transferring' && fileId) {
          dispatchBatch({ type: 'ROW_PROGRESS', fileId, transferred });
        }
        dispatch({
          type: 'PROGRESS',
          transferId: cur.transferId,
          transferred,
          total: total > 0 ? total : undefined,
          speedBps,
          etaSecs,
          source: 'server_pipe',
        });
        return;
      }

      if (type === 'direct_pipe_done') {
        const pipeId = String(data.pipeId || '');
        const transferred = Number(data.transferred) || 0;
        const total = Number(data.total) || 0;
        const speedBps = Number(data.speedBps) || 0;
        const fileId = typeof data.fileId === 'string' ? data.fileId : activeBatchFileIdRef.current;
        const resolution = resolveDirectPipeDone(cur, { pipeId, transferred, total, speedBps });
        if (resolution.kind === 'complete_receiver') {
          if (activePipeFetchRef.current === pipeId) {
            return;
          }
          dispatch(resolution.action);
          if (curBatch.phase === 'transferring' && curBatch.role === 'receiving' && fileId) {
            const next = dispatchBatch({ type: 'COMPLETE_ROW', fileId });
            if (next.phase !== 'idle') {
              finalizeBatchReceiveIfComplete(
                next.rows,
                'relay',
                cur.phase !== 'idle' ? cur.filename : t('directDrop.defaultFile')
              );
            }
          }
        } else if (resolution.kind === 'record_sender_speed') {
          serverPipeSpeedRef.current = {
            transferId: resolution.action.transferId,
            speedBps: resolution.speedBps,
          };
          dispatch(resolution.action);
        }
        return;
      }

      if (type === 'direct_pipe_error') {
        const pipeId = String(data.pipeId || '');
        if (!pipeId || cur.phase !== 'transferring_pipe' || cur.pipeId !== pipeId) return;
        const rawError = typeof data.error === 'string' ? data.error.trim() : '';
        const errMsg = rawError || t('directDrop.transferInterrupted');
        const errorLang = rawError ? getDeferredEnglishLang(locale) : undefined;
        const fileId = typeof data.fileId === 'string' ? data.fileId : activeBatchFileIdRef.current;
        dispatch({
          type: 'TRANSPORT_ERROR',
          transferId: cur.transferId,
          error: errMsg,
          errorLang,
        });
        if (curBatch.phase === 'transferring' && fileId) {
          if (curBatch.role === 'sending') {
            failBatchFileSend(fileId, errMsg, errorLang);
          } else {
            dispatchBatch({
              type: 'FAIL_ROW',
              fileId,
              error: errMsg,
              errorLang,
            });
          }
          return;
        }
        clearQueueTimer();
        sendFileRef.current = null;
        queueRef.current = null;
        return;
      }

      if (type === 'direct_pipe_offer') {
        const offer = data.offer as DirectPipeOffer | undefined;
        const downloadToken = typeof data.downloadToken === 'string' ? data.downloadToken : undefined;
        if (!offer?.pipeId) return;
        const batchMatches = Boolean(offer.batchId && offer.batchId === acceptedBatchIdRef.current);
        const trusted = isAutoAcceptPeer(offer.senderId);
        const senderName = offer.senderName || t('directDrop.lanDevice');
        const localizedOffer: DirectPipeOffer = { ...offer, senderName };

        if (batchMatches && curBatch.phase === 'transferring' && offer.fileId) {
          activeBatchFileIdRef.current = offer.fileId;
          dispatchBatch({ type: 'START_ROW_TRANSFER', fileId: offer.fileId });
          const alreadyReceivingFromPeer = isAlreadyReceivingPipeFromPeer(cur, localizedOffer);
          if (alreadyReceivingFromPeer) {
            getTransportRegistry().teardownP2P(cur.transferId);
          }
          const transferId = alreadyReceivingFromPeer ? cur.transferId : makeOpaqueId('tx');
          const activeSaver = batchReceiveSaverRef.current;
          const useStructuredFetch = Boolean(
            activeSaver &&
              (activeSaver.currentMode === 'directory' || activeSaver.currentMode === 'zip')
          );
          dispatch({
            type: 'RECEIVE_PIPE_OFFER',
            transferId,
            offer: localizedOffer,
            downloadToken,
            autoAccept: true,
            trusted: curBatch.autoAccepted || trusted,
          });
          if (useStructuredFetch && activeSaver) {
            if (activePipeAbortRef.current) {
              activePipeAbortRef.current.abort();
            }
            const fetchController = new AbortController();
            activePipeAbortRef.current = fetchController;
            activePipeFetchRef.current = localizedOffer.pipeId;
            const targetFileId = offer.fileId;
            const startedAt = performance.now();
            let lastUiTick = 0;

            void (async () => {
              try {
                const qs = downloadToken ? `?tok=${encodeURIComponent(downloadToken)}` : '';
                const resp = await fetch(
                  serverUrl(`/api/direct-pipe/${encodeURIComponent(localizedOffer.pipeId)}/download${qs}`),
                  {
                    headers: getAuthHeaders(),
                    signal: fetchController.signal,
                  }
                );
                if (!resp.ok) {
                  throw new LocalizedDirectDropError(
                    t('directDrop.relayStreamFailed', { status: resp.status })
                  );
                }
                const headerRelPath = decodeRelativePathHeader(
                  resp.headers.get('X-AirBridge-Relative-Path')
                );
                const headerOffsetRaw = Number(resp.headers.get('X-AirBridge-Start-Offset'));
                const effectiveStartOffset =
                  Number.isFinite(headerOffsetRaw) && headerOffsetRaw > 0
                    ? Math.floor(headerOffsetRaw)
                    : localizedOffer.startOffset && localizedOffer.startOffset > 0
                      ? Math.floor(localizedOffer.startOffset)
                      : 0;
                const curBatchForRow = batchStateRef.current;
                const matchingRow =
                  curBatchForRow.phase !== 'idle'
                    ? curBatchForRow.rows.find((r) => r.fileId === targetFileId)
                    : undefined;
                const resolvedRelPath = sanitizeRelativeDisplayPath(
                  headerRelPath ||
                    localizedOffer.relativePath ||
                    matchingRow?.relativePath ||
                    localizedOffer.filename,
                  localizedOffer.filename
                );
                let savedBytes = 0;
                if (resp.body) {
                  const res = await activeSaver.saveStream(resolvedRelPath, resp.body, {
                    mime: localizedOffer.contentType || 'application/octet-stream',
                    signal: fetchController.signal,
                    startOffset: effectiveStartOffset,
                    expectedSize: localizedOffer.size,
                    onProgress: (bytesRead) => {
                      resumeCheckpointsRef.current.set(targetFileId, bytesRead);
                      const tick = performance.now();
                      if (
                        tick - lastUiTick < PROGRESS_THROTTLE_MS &&
                        bytesRead < localizedOffer.size
                      ) {
                        return;
                      }
                      lastUiTick = tick;
                      const elapsedSec = Math.max(0.001, (tick - startedAt) / 1000);
                      const deltaBytes = Math.max(0, bytesRead - effectiveStartOffset);
                      const speedBps = deltaBytes / elapsedSec;
                      dispatchBatch({
                        type: 'ROW_PROGRESS',
                        fileId: targetFileId,
                        transferred: bytesRead,
                      });
                      dispatch({
                        type: 'PROGRESS',
                        transferId,
                        transferred: bytesRead,
                        speedBps,
                        etaSecs: calcEta(localizedOffer.size, bytesRead, speedBps),
                        source: 'client_pipe',
                      });
                    },
                  });
                  savedBytes = res.bytes;
                } else {
                  const buf = await resp.arrayBuffer();
                  if (effectiveStartOffset > 0) {
                    await activeSaver.appendPartialChunk(
                      resolvedRelPath,
                      buf,
                      localizedOffer.contentType || 'application/octet-stream'
                    );
                    const res = await activeSaver.commitPartialFile(
                      resolvedRelPath,
                      localizedOffer.size
                    );
                    savedBytes = res.bytes;
                  } else {
                    const res = await activeSaver.saveChunks(
                      resolvedRelPath,
                      [buf],
                      localizedOffer.contentType || 'application/octet-stream'
                    );
                    savedBytes = res.bytes;
                  }
                }
                if (
                  fetchController.signal.aborted ||
                  stateRef.current.phase === 'paused' ||
                  batchStateRef.current.phase === 'paused'
                ) {
                  return;
                }
                if (localizedOffer.size > 0 && savedBytes !== localizedOffer.size) {
                  await activeSaver.abortPartialFile(resolvedRelPath);
                  resumeCheckpointsRef.current.delete(targetFileId);
                  throw new LocalizedDirectDropError(t('directDrop.integrityCheckFailed'));
                }
                if (activePipeFetchRef.current === localizedOffer.pipeId) {
                  activePipeFetchRef.current = '';
                }
                resumeCheckpointsRef.current.delete(targetFileId);
                const elapsedSec = Math.max(0.001, (performance.now() - startedAt) / 1000);
                const finalBytes = savedBytes || localizedOffer.size;
                dispatch({
                  type: 'COMPLETE',
                  transferId,
                  transferred: finalBytes,
                  total: localizedOffer.size > 0 ? localizedOffer.size : finalBytes,
                  speedBps: Math.max(0, finalBytes - effectiveStartOffset) / elapsedSec,
                });
                const next = dispatchBatch({ type: 'COMPLETE_ROW', fileId: targetFileId });
                if (next.phase !== 'idle') {
                  finalizeBatchReceiveIfComplete(next.rows, 'relay', localizedOffer.filename);
                }
              } catch (err) {
                if (
                  fetchController.signal.aborted ||
                  stateRef.current.phase === 'paused' ||
                  batchStateRef.current.phase === 'paused' ||
                  isAbortError(err)
                ) {
                  return;
                }
                if (activePipeFetchRef.current === localizedOffer.pipeId) {
                  activePipeFetchRef.current = '';
                }
                const isLocalized = err instanceof LocalizedDirectDropError;
                const rawErr =
                  !isLocalized && err instanceof Error && err.message.trim()
                    ? err.message.trim()
                    : '';
                const errMsg = isLocalized
                  ? err.message
                  : rawErr || t('directDrop.transferInterrupted');
                const errorLang = rawErr ? getDeferredEnglishLang(locale) : undefined;
                dispatch({
                  type: 'TRANSPORT_ERROR',
                  transferId,
                  error: errMsg,
                  errorLang,
                });
                dispatchBatch({
                  type: 'FAIL_ROW',
                  fileId: targetFileId,
                  error: errMsg,
                  errorLang,
                  resumeOffset: resumeCheckpointsRef.current.get(targetFileId),
                });
              }
            })();
          } else {
            startStagedPipeDownload(transferId, localizedOffer, downloadToken, offer.fileId);
          }
          return;
        }

        // Legacy single-file direct_pipe_offer handling
        dispatchBatch({ type: 'RESET' });
        activeBatchFileIdRef.current = '';
        activeBatchCtxRef.current = null;

        const alreadyReceivingFromPeer = isAlreadyReceivingPipeFromPeer(cur, localizedOffer);
        const autoAccept = alreadyReceivingFromPeer || batchMatches || trusted;

        if (alreadyReceivingFromPeer) {
          getTransportRegistry().teardownP2P(cur.transferId);
        }

        const transferId = alreadyReceivingFromPeer ? cur.transferId : makeOpaqueId('tx');
        const stagingKey =
          localizedOffer.fileId ||
          (alreadyReceivingFromPeer ? cur.sessionId : localizedOffer.pipeId);
        if (autoAccept) {
          startStagedPipeDownload(transferId, localizedOffer, downloadToken, stagingKey);
          if (trusted && !alreadyReceivingFromPeer) {
            showToast(
              t('directDrop.autoAcceptingToast', { filename: offer.filename, peerName: senderName }),
              'info'
            );
          } else {
            showToast(t('directDrop.downloadingToDevice', { filename: offer.filename }), 'info');
          }
        } else {
          setAlwaysAcceptChecked(false);
        }
        dispatch({
          type: 'RECEIVE_PIPE_OFFER',
          transferId,
          offer: localizedOffer,
          downloadToken,
          autoAccept,
          trusted,
        });
        return;
      }

      if (type === 'direct_pipe_declined') {
        const pipeId = String(data.pipeId || '');
        const fileId = typeof data.fileId === 'string' ? data.fileId : activeBatchFileIdRef.current;
        if (cur.phase !== 'idle' && (!pipeId || !cur.pipeId || cur.pipeId === pipeId)) {
          getTransportRegistry().teardown(cur.transferId);
          const reason =
            data.reason === 'canceled' || data.reason === 'sender_canceled'
              ? t('directDrop.transferInterrupted')
              : t('directDrop.receiverDeclined');
          dispatch({
            type: 'PEER_CANCEL',
            transferId: cur.transferId,
            pipeId: pipeId || undefined,
            reason,
          });
          if (curBatch.phase === 'transferring' && fileId && curBatch.role === 'sending') {
            failBatchFileSend(fileId, reason);
            return;
          }
          clearQueueTimer();
          sendFileRef.current = null;
          showToast(reason, 'info');
          return;
        }
        if (curBatch.phase === 'transferring' && fileId && curBatch.role === 'sending') {
          failBatchFileSend(fileId, t('directDrop.receiverDeclined'));
        }
        return;
      }

      if (type !== 'direct_signal') return;
      const fromId = String(data.fromId || '');
      const fromName = String(data.fromName || t('directDrop.lanDevice'));
      const sig = data.signal as Record<string, unknown> | undefined;
      if (!sig || !fromId) return;
      const kind = String(sig.kind || '');
      const sessionId = String(sig.sessionId || '');

      if (kind === 'batch_offer') {
        const batchId = String(sig.batchId || makeOpaqueId('batch'));
        const rawFiles = Array.isArray(sig.files) ? (sig.files as DirectBatchManifestItem[]) : [];
        if (rawFiles.length === 0) return;

        // Immediately acknowledge batch capability so sender cancels legacy fallback timer.
        sendDirectSignal(fromId, { kind: 'batch_ack', batchId, sessionId });

        const built = buildIncomingBatchRows(rawFiles);
        const folderName =
          typeof sig.folderName === 'string' && sig.folderName.trim()
            ? sig.folderName.trim()
            : built.folderName;
        const trusted = isAutoAcceptPeer(fromId);

        clearQueueTimer();
        clearBatchAckTimer();
        clearBatchAcceptTimer();
        clearBatchReceiveSaver();
        transportRegistryRef.current?.teardownAll();
        dispatch({ type: 'RESET' });
        activeBatchFileIdRef.current = '';
        activeBatchCtxRef.current = null;
        setComposerPeer(null);

        if (trusted) {
          const allIds = built.rows.map((r) => r.fileId);
          acceptedBatchIdRef.current = batchId;
          acceptedFileIdsRef.current = new Set(allIds);
          const next = dispatchBatch({
            type: 'RECEIVE_OFFER',
            batchId,
            sessionId,
            peerId: fromId,
            peerName: fromName,
            folderName,
            rows: built.rows,
            autoAccept: true,
          });
          if (next.phase !== 'idle' && isFolderOrMultiFileBatch(next.rows)) {
            batchReceiveSaverRef.current = createBatchReceiveSaver(
              'zip',
              null,
              folderName,
              next.rows
            );
          }
          sendDirectSignal(fromId, {
            kind: 'batch_accept',
            batchId,
            sessionId,
            acceptedFileIds: allIds,
            mobile: isMobileDevice(),
          });
          showToast(
            t('directDrop.autoAcceptingBatchToast', {
              count: next.phase !== 'idle' ? next.rows.length : built.rows.length,
              peerName: fromName,
            }),
            'info'
          );
          return;
        }

        acceptedBatchIdRef.current = '';
        acceptedFileIdsRef.current = new Set();
        setAlwaysAcceptChecked(false);
        dispatchBatch({
          type: 'RECEIVE_OFFER',
          batchId,
          sessionId,
          peerId: fromId,
          peerName: fromName,
          folderName,
          rows: built.rows,
          autoAccept: false,
        });
        return;
      }

      if (kind === 'batch_ack') {
        const batchId = String(sig.batchId || '');
        const next = dispatchBatch({ type: 'RECEIVE_ACK', batchId });
        if (next.phase === 'awaiting_accept' && next.batchId === batchId) {
          clearBatchAckTimer();
          clearBatchAcceptTimer();
          batchAcceptTimerRef.current = window.setTimeout(() => {
            batchAcceptTimerRef.current = null;
            dispatchBatch({
              type: 'ACCEPT_TIMEOUT',
              batchId,
              error: t('directDrop.inviteTimeout', { peerName: next.peerName }),
              errorLang: undefined,
            });
          }, INVITE_ACCEPT_TIMEOUT_MS);
        }
        return;
      }

      if (kind === 'batch_accept') {
        const batchId = String(sig.batchId || '');
        const acceptedIds = Array.isArray(sig.acceptedFileIds)
          ? sig.acceptedFileIds.map((id) => String(id))
          : [];
        const next = dispatchBatch({
          type: 'RECEIVE_ACCEPT',
          batchId,
          acceptedFileIds: acceptedIds,
          receiverIsMobile: Boolean(sig.mobile),
        });
        if (next === curBatch) return;
        clearBatchAckTimer();
        clearBatchAcceptTimer();
        if (acceptedIds.length === 0) {
          showToast(t('directDrop.peerSkippedAllFiles', { peerName: fromName }), 'info');
          return;
        }
        sendNextBatchRowRef.current();
        return;
      }

      if (kind === 'batch_decline') {
        const batchId = String(sig.batchId || '');
        const declinedMsg = t('directDrop.peerDeclined', { peerName: fromName });
        const next = dispatchBatch({
          type: 'RECEIVE_DECLINE',
          batchId,
          error: declinedMsg,
          errorLang: undefined,
        });
        if (next.phase !== 'declined' || next.batchId !== batchId) return;
        clearBatchAckTimer();
        clearBatchAcceptTimer();
        clearQueueTimer();
        transportRegistryRef.current?.teardownAll();
        if (cur.phase !== 'idle') {
          dispatch({
            type: 'PEER_CANCEL',
            transferId: cur.transferId,
            reason: declinedMsg,
          });
        }
        return;
      }

      if (kind === 'batch_cancel') {
        const batchId = String(sig.batchId || '');
        const next = dispatchBatch({
          type: 'PEER_CANCEL',
          batchId: batchId || undefined,
          sessionId: sessionId || undefined,
          peerId: fromId,
        });
        if (next.phase === 'canceled') {
          resetAll();
          showToast(t('directDrop.transferInterrupted'), 'info');
        }
        return;
      }

      if (kind === 'invite') {
        const transferId = makeOpaqueId('tx');
        const batchId = typeof sig.batchId === 'string' ? sig.batchId : '';
        const fileId = typeof sig.fileId === 'string' ? sig.fileId : '';
        const batchIndex = Number(sig.batchIndex) || 0;
        const batchTotal = Number(sig.batchTotal) || 0;
        const filename = String(sig.name || 'transfer.bin');
        const size = Number(sig.size) || 0;
        const mime = String(sig.mime || 'application/octet-stream');
        const thumbnailDataUrl = sanitizeThumbnailDataUrl(sig.thumbnailDataUrl);
        const trusted = isAutoAcceptPeer(fromId);
        const batchMatches = Boolean(batchId && batchId === acceptedBatchIdRef.current);

        if (batchMatches && curBatch.phase === 'transferring' && fileId) {
          if (acceptedFileIdsRef.current.size > 0 && !acceptedFileIdsRef.current.has(fileId)) {
            sendDirectSignal(fromId, { kind: 'decline', sessionId, fileId });
            return;
          }
          activeBatchFileIdRef.current = fileId;
          dispatchBatch({ type: 'START_ROW_TRANSFER', fileId });
          dispatch({
            type: 'RECEIVE_INVITE',
            transferId,
            sessionId,
            peerId: fromId,
            peerName: fromName,
            filename,
            size,
            mime,
            batchId,
            batchIndex,
            batchTotal,
            autoAccept: true,
            trusted: curBatch.autoAccepted || trusted,
            thumbnailDataUrl,
          });
          sendDirectSignal(fromId, {
            kind: 'accept',
            sessionId,
            fileId,
            mobile: isMobileDevice(),
          });
          return;
        }

        // Legacy single-file invite
        dispatchBatch({ type: 'RESET' });
        activeBatchFileIdRef.current = '';
        activeBatchCtxRef.current = null;

        const autoAccept = trusted || batchMatches;
        if (!autoAccept) {
          setAlwaysAcceptChecked(false);
        }
        dispatch({
          type: 'RECEIVE_INVITE',
          transferId,
          sessionId,
          peerId: fromId,
          peerName: fromName,
          filename,
          size,
          mime,
          batchId,
          batchIndex,
          batchTotal,
          autoAccept,
          trusted,
          thumbnailDataUrl,
        });
        if (autoAccept) {
          sendDirectSignal(fromId, {
            kind: 'accept',
            sessionId,
            mobile: isMobileDevice(),
          });
          if (trusted) {
            showToast(t('directDrop.autoAcceptingToast', { filename, peerName: fromName }), 'info');
          }
        }
        return;
      }

      const matchesSingleSession = cur.phase !== 'idle' && cur.sessionId === sessionId;
      const matchesBatchSession =
        (kind === 'pause' || kind === 'resume') &&
        curBatch.phase !== 'idle' &&
        Boolean(sessionId) &&
        (curBatch.sessionId === sessionId ||
          (typeof sig.batchId === 'string' && Boolean(sig.batchId) && curBatch.batchId === sig.batchId));
      if (!matchesSingleSession && !matchesBatchSession) return;

      if (kind === 'cancel' || kind === 'decline') {
        if (!matchesSingleSession) return;
        getTransportRegistry().teardown(cur.transferId);
        const reason =
          kind === 'decline'
            ? t('directDrop.peerDeclined', { peerName: fromName })
            : t('directDrop.transferInterrupted');
        dispatch({
          type: 'PEER_CANCEL',
          transferId: cur.transferId,
          sessionId,
          reason,
        });
        if (
          kind === 'decline' &&
          curBatch.phase === 'transferring' &&
          activeBatchFileIdRef.current &&
          curBatch.role === 'sending'
        ) {
          failBatchFileSend(activeBatchFileIdRef.current, reason);
          return;
        }
        clearQueueTimer();
        sendFileRef.current = null;
        if (curBatch.phase !== 'idle') {
          dispatchBatch({ type: 'RESET' });
        }
        showToast(reason, 'info');
        return;
      }

      if (kind === 'pause') {
        const reason: DirectDropPauseReason =
          sig.reason === 'offline' ? 'offline' : sig.reason === 'disconnect' ? 'disconnect' : 'peer';
        const peerOffset =
          typeof sig.offset === 'number' && Number.isFinite(sig.offset) && sig.offset >= 0
            ? Math.floor(sig.offset)
            : undefined;
        const checkpointKey =
          activeBatchFileIdRef.current || (matchesSingleSession ? cur.sessionId : '');
        const resumeOffset = matchesSingleSession
          ? computeVerifiedResumeOffset({ cur, curBatch, checkpointKey, peerOffset })
          : 0;
        if (checkpointKey) {
          if (resumeOffset > 0) {
            resumeCheckpointsRef.current.set(checkpointKey, resumeOffset);
          } else {
            resumeCheckpointsRef.current.delete(checkpointKey);
          }
        }
        if (matchesSingleSession) {
          dispatch({
            type: 'PAUSE',
            transferId: cur.transferId,
            reason,
            resumeOffset,
          });
        }
        if (curBatch.phase === 'transferring') {
          clearQueueTimer();
          dispatchBatch({
            type: 'PAUSE_BATCH',
            reason,
            fileId: activeBatchFileIdRef.current || undefined,
            resumeOffset,
          });
        }
        if (matchesSingleSession) {
          const handle = getTransportRegistry().get(cur.transferId);
          handle?.pauseGate?.pause();
          if (cur.phase === 'transferring_pipe') {
            if (handle?.xhr) {
              try {
                handle.xhr.abort();
              } catch {
                // ignore
              }
              handle.xhr = null;
            }
            if (activePipeAbortRef.current) {
              activePipeAbortRef.current.abort();
              activePipeAbortRef.current = null;
            }
            activePipeFetchRef.current = '';
          }
        }
        return;
      }

      if (kind === 'resume') {
        const peerOffset =
          typeof sig.offset === 'number' && Number.isFinite(sig.offset) && sig.offset >= 0
            ? Math.floor(sig.offset)
            : undefined;
        const checkpointKey =
          activeBatchFileIdRef.current || (matchesSingleSession ? cur.sessionId : '');
        const resumeOffset = matchesSingleSession
          ? computeVerifiedResumeOffset({ cur, curBatch, checkpointKey, peerOffset })
          : 0;
        if (checkpointKey) {
          if (resumeOffset > 0) {
            resumeCheckpointsRef.current.set(checkpointKey, resumeOffset);
          } else {
            resumeCheckpointsRef.current.delete(checkpointKey);
          }
        }
        const handle = matchesSingleSession ? getTransportRegistry().get(cur.transferId) : undefined;
        if (matchesSingleSession && cur.phase === 'paused') {
          dispatch({ type: 'RESUME', transferId: cur.transferId, resumeOffset });
        }
        if (curBatch.phase === 'paused') {
          const nextBatch = dispatchBatch({
            type: 'RESUME_BATCH',
            fileId: activeBatchFileIdRef.current || undefined,
            resumeOffset,
          });
          if (shouldScheduleNextBatchRowOnResume(nextBatch, activeBatchFileIdRef.current)) {
            sendNextBatchRowRef.current();
          }
        }
        if (handle?.dc && handle.dc.readyState === 'open' && handle.pauseGate) {
          sendDataChannelControlFrame(handle.dc, { kind: 'resume_ack', offset: resumeOffset });
          handle.pauseGate.resume(resumeOffset);
        } else if (
          matchesSingleSession &&
          cur.phase === 'paused' &&
          cur.role === 'sending' &&
          cur.pausedFrom === 'p2p'
        ) {
          dispatch({ type: 'FALLBACK_TO_PIPE', transferId: cur.transferId, startOffset: resumeOffset });
        }
        return;
      }

      if (!matchesSingleSession) return;

      if (kind === 'resume_ack') {
        const ackOffset = typeof sig.offset === 'number' && sig.offset >= 0 ? Math.floor(sig.offset) : undefined;
        const checkpointKey = activeBatchFileIdRef.current || cur.sessionId;
        if (checkpointKey && ackOffset !== undefined && ackOffset > 0) {
          resumeCheckpointsRef.current.set(checkpointKey, ackOffset);
        }
        return;
      }

      if (kind === 'accept' && cur.phase === 'negotiating' && cur.role === 'sending' && sendFileRef.current) {
        getTransportRegistry().clearInviteTimer(cur.transferId);
        const file = sendFileRef.current;
        const receiverIsMobile = Boolean(sig.mobile);
        const batchCtx = activeBatchCtxRef.current;
        const startOffset = cur.startOffset || 0;
        if (receiverIsMobile || file.size >= PIPE_DIRECT_MIN_BYTES) {
          dispatch({ type: 'FALLBACK_TO_PIPE', transferId: cur.transferId, startOffset });
        } else {
          void beginSenderWebRTC(cur.transferId, sessionId, fromId, file, batchCtx, startOffset);
        }
        return;
      }

      if (kind === 'rtc_offer' && cur.phase === 'negotiating' && cur.role === 'receiving') {
        const sdp = sig.sdp as RTCSessionDescriptionInit | undefined;
        if (!sdp || typeof RTCPeerConnection === 'undefined') return;
        const registry = getTransportRegistry();
        registry.teardownP2P(cur.transferId);
        const handle = registry.getOrCreate(cur.transferId);
        const transferId = cur.transferId;
        const stagingKey = activeBatchFileIdRef.current || sessionId;

        const pc = new RTCPeerConnection({ iceServers: [] });
        handle.pc = pc;
        pc.onicecandidate = (ev) => {
          if (ev.candidate && !handle.signal.aborted) {
            sendDirectSignal(fromId, { kind: 'ice', sessionId, candidate: ev.candidate.toJSON() });
          }
        };
        pc.oniceconnectionstatechange = () => {
          if (
            !handle.signal.aborted &&
            (pc.iceConnectionState === 'failed' ||
              pc.iceConnectionState === 'disconnected' ||
              pc.iceConnectionState === 'closed')
          ) {
            const latestState = stateRef.current;
            if (
              latestState.phase === 'completed' ||
              latestState.phase === 'paused' ||
              latestState.phase === 'canceled'
            ) {
              return;
            }
            const checkpoint = resumeCheckpointsRef.current.get(stagingKey) ?? 0;
            if (latestState.phase === 'transferring_p2p' && checkpoint > 0) {
              dispatch({
                type: 'PAUSE',
                transferId,
                reason: 'disconnect',
                resumeOffset: checkpoint,
              });
              if (batchStateRef.current.phase === 'transferring') {
                dispatchBatch({
                  type: 'PAUSE_BATCH',
                  reason: 'disconnect',
                  fileId: activeBatchFileIdRef.current || undefined,
                  resumeOffset: checkpoint,
                });
              }
              sendDirectSignal(fromId, {
                kind: 'pause',
                sessionId,
                reason: 'disconnect',
                offset: checkpoint,
              });
              return;
            }
            recvChunksRef.current = [];
            const interruptedMsg = t('directDrop.transferInterrupted');
            dispatch({
              type: 'TRANSPORT_ERROR',
              transferId,
              error: interruptedMsg,
              errorLang: undefined,
            });
            if (batchStateRef.current.phase === 'transferring' && activeBatchFileIdRef.current) {
              const targetFileId = activeBatchFileIdRef.current;
              dispatchBatch({
                type: 'FAIL_ROW',
                fileId: targetFileId,
                error: interruptedMsg,
                errorLang: undefined,
                resumeOffset: checkpoint > 0 ? checkpoint : undefined,
              });
            }
          }
        };
        pc.ondatachannel = (ev) => {
          handle.dc = ev.channel;
          attachReceiverChannelHandlers({
            dc: ev.channel,
            pc,
            signal: handle.signal,
            recvChunksRef,
            stagingStore: getStagingStore(),
            stagingKey,
            preserveOnDisconnect: true,
            onOpen: () => {
              dispatch({ type: 'P2P_OPEN', transferId });
            },
            onMeta: (meta) => {
              const targetFileId = meta.fileId || activeBatchFileIdRef.current || undefined;
              if (targetFileId && batchStateRef.current.phase === 'transferring') {
                activeBatchFileIdRef.current = targetFileId;
                dispatchBatch({
                  type: 'START_ROW_TRANSFER',
                  fileId: targetFileId,
                  startOffset: meta.startOffset,
                });
              }
              dispatch({
                type: 'UPDATE_META',
                transferId,
                filename: meta.name,
                size: meta.size,
                mime: meta.mime,
              });
            },
            onPeerPause: (confirmedOffset) => {
              const checkpoint = Math.max(
                confirmedOffset || 0,
                resumeCheckpointsRef.current.get(stagingKey) ?? 0
              );
              dispatch({
                type: 'PAUSE',
                transferId,
                reason: 'peer',
                resumeOffset: checkpoint,
              });
              if (batchStateRef.current.phase === 'transferring') {
                dispatchBatch({
                  type: 'PAUSE_BATCH',
                  reason: 'peer',
                  fileId: activeBatchFileIdRef.current || undefined,
                  resumeOffset: checkpoint,
                });
              }
            },
            onPeerResume: (offset) => {
              if (offset > 0) {
                resumeCheckpointsRef.current.set(stagingKey, offset);
              }
              dispatch({ type: 'RESUME', transferId, resumeOffset: offset });
              if (batchStateRef.current.phase === 'paused') {
                dispatchBatch({
                  type: 'RESUME_BATCH',
                  fileId: activeBatchFileIdRef.current || undefined,
                });
              }
            },
            onDisconnectWithCheckpoint: ({ confirmedOffset }) => {
              resumeCheckpointsRef.current.set(stagingKey, confirmedOffset);
              dispatch({
                type: 'PAUSE',
                transferId,
                reason: 'disconnect',
                resumeOffset: confirmedOffset,
              });
              if (batchStateRef.current.phase === 'transferring') {
                dispatchBatch({
                  type: 'PAUSE_BATCH',
                  reason: 'disconnect',
                  fileId: activeBatchFileIdRef.current || undefined,
                  resumeOffset: confirmedOffset,
                });
              }
              sendDirectSignal(fromId, {
                kind: 'pause',
                sessionId,
                reason: 'disconnect',
                offset: confirmedOffset,
              });
            },
            onProgress: ({ transferred, speedBps, etaSecs }) => {
              const targetFileId = activeBatchFileIdRef.current;
              resumeCheckpointsRef.current.set(targetFileId || stagingKey, transferred);
              if (targetFileId && batchStateRef.current.phase === 'transferring') {
                dispatchBatch({ type: 'ROW_PROGRESS', fileId: targetFileId, transferred });
              }
              dispatch({
                type: 'PROGRESS',
                transferId,
                transferred,
                speedBps,
                etaSecs,
                source: 'p2p',
              });
            },
            onComplete: ({ chunks, stagedBlob, meta, speedBps }) => {
              const finishedFileId = meta.fileId || activeBatchFileIdRef.current;
              resumeCheckpointsRef.current.delete(finishedFileId || stagingKey);
              const activeSaver = batchReceiveSaverRef.current;
              const curBatchForP2p = batchStateRef.current;
              const useStructuredSave = Boolean(
                activeSaver &&
                  (activeSaver.currentMode === 'directory' || activeSaver.currentMode === 'zip') &&
                  curBatchForP2p.phase === 'transferring'
              );

              if (useStructuredSave && activeSaver) {
                const matchingRow =
                  finishedFileId && curBatchForP2p.phase !== 'idle'
                    ? curBatchForP2p.rows.find((r) => r.fileId === finishedFileId)
                    : undefined;
                const resolvedRelPath = sanitizeRelativeDisplayPath(
                  meta.relativePath || matchingRow?.relativePath || meta.name,
                  meta.name
                );
                const savePromise = stagedBlob
                  ? stagedBlob
                      .arrayBuffer()
                      .then((buf) => activeSaver.saveChunks(resolvedRelPath, [buf], meta.mime))
                  : activeSaver.saveChunks(resolvedRelPath, chunks, meta.mime);
                void savePromise
                  .then(() => {
                    void getStagingStore().clear(stagingKey);
                    completeP2pReceiveTransfer({
                      transferId,
                      fileName: meta.name,
                      fileSize: meta.size,
                      speedBps,
                      finishedFileId,
                      showSingleFileToastWhenNotBatch: false,
                      getBatchState: () => batchStateRef.current,
                      dispatch,
                      dispatchBatch,
                      finalizeBatchReceive: finalizeBatchReceiveIfComplete,
                      showToastDescriptor: showBatchReceiveToast,
                      teardownTransfer: (id) => registry.teardown(id),
                    });
                  })
                  .catch((err) => {
                    const rawErr =
                      err instanceof Error && err.message.trim() ? err.message.trim() : '';
                    const errMsg = rawErr || t('directDrop.transferFailed');
                    const errorLang = rawErr ? getDeferredEnglishLang(locale) : undefined;
                    dispatch({
                      type: 'TRANSPORT_ERROR',
                      transferId,
                      error: errMsg,
                      errorLang,
                    });
                    if (finishedFileId && batchStateRef.current.phase === 'transferring') {
                      dispatchBatch({
                        type: 'FAIL_ROW',
                        fileId: finishedFileId,
                        error: errMsg,
                        errorLang,
                      });
                    }
                    registry.teardown(transferId);
                  });
                return;
              }

              const blob = stagedBlob ?? new Blob(chunks, { type: meta.mime });
              triggerDownload(blob, meta.name);
              void getStagingStore().clear(stagingKey);
              completeP2pReceiveTransfer({
                transferId,
                fileName: meta.name,
                fileSize: meta.size,
                speedBps,
                finishedFileId,
                showSingleFileToastWhenNotBatch: true,
                getBatchState: () => batchStateRef.current,
                dispatch,
                dispatchBatch,
                finalizeBatchReceive: finalizeBatchReceiveIfComplete,
                showToastDescriptor: showBatchReceiveToast,
                teardownTransfer: (id) => registry.teardown(id),
              });
            },
            onTransportError: (error) => {
              const errorLang = getDeferredEnglishLang(locale);
              dispatch({
                type: 'TRANSPORT_ERROR',
                transferId,
                error,
                errorLang,
              });
              if (batchStateRef.current.phase === 'transferring' && activeBatchFileIdRef.current) {
                const targetFileId = activeBatchFileIdRef.current;
                dispatchBatch({
                  type: 'FAIL_ROW',
                  fileId: targetFileId,
                  error,
                  errorLang,
                  resumeOffset: resumeCheckpointsRef.current.get(targetFileId),
                });
              }
            },
          });
        };

        void pc
          .setRemoteDescription(sdp)
          .then(() => pc.createAnswer())
          .then(async (ans) => {
            if (handle.signal.aborted) return;
            await pc.setLocalDescription(ans);
            if (handle.signal.aborted) return;
            sendDirectSignal(fromId, { kind: 'rtc_answer', sessionId, sdp: ans });
          })
          .catch(() => {
            if (!handle.signal.aborted) {
              recvChunksRef.current = [];
              dispatch({
                type: 'TRANSPORT_ERROR',
                transferId,
                error: t('directDrop.transferFailed'),
                errorLang: undefined,
              });
            }
          });
        return;
      }

      if (kind === 'rtc_answer') {
        const sdp = sig.sdp as RTCSessionDescriptionInit | undefined;
        const handle = getTransportRegistry().get(cur.transferId);
        if (sdp && handle?.pc) {
          void (handle.pc as RTCPeerConnection).setRemoteDescription(sdp).catch(() => {});
        }
        return;
      }

      if (kind === 'ice') {
        const cand = sig.candidate as RTCIceCandidateInit | undefined;
        const handle = getTransportRegistry().get(cur.transferId);
        if (cand && handle?.pc) {
          void (handle.pc as RTCPeerConnection).addIceCandidate(cand).catch(() => {});
        }
      }
    };

    const onDirectEvent = (e: Event) => {
      const data = (e as CustomEvent<Record<string, unknown>>).detail;
      if (!data || typeof data !== 'object') return;
      handleDirectEventDetail(data);
    };

    window.addEventListener('airbridge_direct_event', onDirectEvent);
    const queuedEvents = consumeQueuedEvents?.() ?? [];
    for (const queuedDetail of queuedEvents) {
      if (queuedDetail && typeof queuedDetail === 'object') {
        handleDirectEventDetail(queuedDetail);
      }
    }
    return () => window.removeEventListener('airbridge_direct_event', onDirectEvent);
  }, [
    beginSenderWebRTC,
    clearBatchAcceptTimer,
    clearBatchAckTimer,
    clearBatchReceiveSaver,
    clearQueueTimer,
    computeVerifiedResumeOffset,
    consumeQueuedEvents,
    createBatchReceiveSaver,
    dispatchBatch,
    failBatchFileSend,
    finalizeBatchReceiveIfComplete,
    getStagingStore,
    getTransportRegistry,
    locale,
    resetAll,
    sendDirectSignal,
    showBatchReceiveToast,
    showToast,
    startStagedPipeDownload,
    t,
  ]);

  const handleAcceptIncoming = useCallback(
    async (preferredMode: 'folder' | 'zip' = 'folder') => {
      const curBatch = batchStateRef.current;
      if (
        curBatch.phase === 'awaiting_accept' &&
        curBatch.role === 'incoming' &&
        curBatch.rows.length > 0
      ) {
        const selectedRows = curBatch.rows.filter((r) => r.selected);
        if (selectedRows.length === 0) return;

        const needsStructuredSave = isFolderOrMultiFileBatch(selectedRows);
        let saver: DirectDropBatchSaver | null = null;
        let rootDirName = '';

        if (needsStructuredSave) {
          if (preferredMode !== 'zip' && supportsDirectoryPicker()) {
            try {
              const picker = (
                window as unknown as {
                  showDirectoryPicker: (options: {
                    mode: 'readwrite';
                  }) => Promise<DirectoryHandleLike>;
                }
              ).showDirectoryPicker;
              const pickedDir = await picker({ mode: 'readwrite' });
              rootDirName = pickedDir.name || '';
              saver = createBatchReceiveSaver(
                'directory',
                pickedDir,
                curBatch.folderName,
                selectedRows
              );
            } catch (err) {
              if (isAbortError(err)) {
                return;
              }
              showToast(t('directDrop.folderPickerFallbackToast'), 'info');
              saver = createBatchReceiveSaver('zip', null, curBatch.folderName, selectedRows);
            }
          } else {
            saver = createBatchReceiveSaver('zip', null, curBatch.folderName, selectedRows);
          }
        }

        // Re-check batch session in case it was dismissed while the picker was open
        const latestBatch = batchStateRef.current;
        if (
          latestBatch.phase !== 'awaiting_accept' ||
          latestBatch.batchId !== curBatch.batchId ||
          latestBatch.role !== 'incoming'
        ) {
          saver?.clear();
          return;
        }

        if (alwaysAcceptChecked && latestBatch.peerId) {
          setAutoAcceptPeer(latestBatch.peerId, latestBatch.peerName, true);
          showToast(
            t('directDrop.alwaysAcceptingToast', { peerName: latestBatch.peerName }),
            'success'
          );
        }

        clearBatchReceiveSaver();
        batchReceiveSaverRef.current = saver;
        batchReceiveRootNameRef.current = rootDirName;

        const selectedIds = selectedRows.map((r) => r.fileId);
        acceptedBatchIdRef.current = latestBatch.batchId;
        acceptedFileIdsRef.current = new Set(selectedIds);
        dispatchBatch({
          type: 'ACCEPT_INCOMING',
          autoAccepted: alwaysAcceptChecked,
        });
        sendDirectSignal(latestBatch.peerId, {
          kind: 'batch_accept',
          batchId: latestBatch.batchId,
          sessionId: latestBatch.sessionId,
          acceptedFileIds: selectedIds,
          mobile: isMobileDevice(),
        });
        return;
      }

      if (state.phase !== 'incoming') return;
      if (alwaysAcceptChecked && state.peerId) {
        setAutoAcceptPeer(state.peerId, state.peerName, true);
        showToast(t('directDrop.alwaysAcceptingToast', { peerName: state.peerName }), 'success');
      }
      if (state.batchId) {
        acceptedBatchIdRef.current = state.batchId;
      }
      if (state.pipeOffer) {
        const stagingKey = state.pipeOffer.fileId || state.sessionId || state.pipeOffer.pipeId;
        const checkpoint = getStagingStore().getCheckpoint(stagingKey);
        const acceptMode = resolveIncomingPipeAcceptMode(state.pipeOffer, checkpoint);
        if (acceptMode === 'reject_unverified_offset') {
          declineDirectPipe(state.pipeOffer.pipeId, 'canceled');
          dispatch({ type: 'RESET' });
          showToast(t('directDrop.transferInterrupted'), 'error');
          return;
        }
        dispatch({
          type: 'ACCEPT_INCOMING',
          transferId: state.transferId,
          autoAccepted: alwaysAcceptChecked,
        });
        startStagedPipeDownload(state.transferId, state.pipeOffer, state.downloadToken, stagingKey);
        return;
      }
      dispatch({
        type: 'ACCEPT_INCOMING',
        transferId: state.transferId,
        autoAccepted: alwaysAcceptChecked,
      });
      sendDirectSignal(state.peerId, {
        kind: 'accept',
        sessionId: state.sessionId,
        mobile: isMobileDevice(),
      });
    },
    [
      alwaysAcceptChecked,
      clearBatchReceiveSaver,
      createBatchReceiveSaver,
      dispatchBatch,
      getStagingStore,
      sendDirectSignal,
      showToast,
      startStagedPipeDownload,
      state,
      t,
    ]
  );

  const handleDeclineIncoming = useCallback(() => {
    const curBatch = batchStateRef.current;
    if (curBatch.phase === 'awaiting_accept' && curBatch.role === 'incoming') {
      if (curBatch.peerId) {
        sendDirectSignal(curBatch.peerId, {
          kind: 'batch_decline',
          batchId: curBatch.batchId,
          sessionId: curBatch.sessionId,
        });
      }
      resetAll();
      return;
    }
    if (state.phase !== 'incoming') return;
    if (state.pipeOffer) {
      declineDirectPipe(state.pipeOffer.pipeId);
    } else if (state.peerId) {
      sendDirectSignal(state.peerId, { kind: 'decline', sessionId: state.sessionId });
    }
    getTransportRegistry().teardown(state.transferId);
    setAlwaysAcceptChecked(false);
    dispatch({ type: 'USER_CANCEL', transferId: state.transferId, reason: 'declined' });
  }, [getTransportRegistry, resetAll, sendDirectSignal, state]);

  const handleCancelOrClose = useCallback(() => {
    clearQueueTimer();
    clearBatchAckTimer();
    clearBatchAcceptTimer();
    const curBatch = batchStateRef.current;

    if (curBatch.phase !== 'idle') {
      if (curBatch.role === 'incoming' && curBatch.phase === 'awaiting_accept') {
        handleDeclineIncoming();
        return;
      }
      showBatchReceiveToast(finalizePendingZipOnCancel(curBatch, batchReceiveSaverRef.current));
      if (isBatchCancellablePhase(curBatch.phase)) {
        if (curBatch.peerId) {
          sendDirectSignal(curBatch.peerId, {
            kind: 'batch_cancel',
            batchId: curBatch.batchId,
            sessionId: curBatch.sessionId,
          });
        }
        if (state.phase !== 'idle' && isActiveTransferPhase(state.phase)) {
          cancelActiveTransferTransport(state);
        }
      }
      resetAll();
      return;
    }

    if (state.phase === 'idle' || state.phase === 'canceled') {
      return;
    }
    if (state.phase === 'completed' || state.phase === 'failed') {
      sendFileRef.current = null;
      queueRef.current = null;
      serverPipeSpeedRef.current = null;
      setAlwaysAcceptChecked(false);
      dispatch({ type: 'RESET' });
      return;
    }
    if (state.phase === 'incoming') {
      handleDeclineIncoming();
      return;
    }

    sendFileRef.current = null;
    queueRef.current = null;
    serverPipeSpeedRef.current = null;

    if (activePipeAbortRef.current) {
      activePipeAbortRef.current.abort();
      activePipeAbortRef.current = null;
    }
    activePipeFetchRef.current = '';
    const cancelStagingKey = activeBatchFileIdRef.current || state.sessionId || state.pipeId;
    if (cancelStagingKey) {
      void stagingStoreRef.current?.clear(cancelStagingKey);
      resumeCheckpointsRef.current.delete(cancelStagingKey);
    }

    cancelActiveTransferTransport(state);

    getTransportRegistry().teardown(state.transferId);
    setAlwaysAcceptChecked(false);
    dispatch({ type: 'USER_CANCEL', transferId: state.transferId, reason: 'user_canceled' });
  }, [
    cancelActiveTransferTransport,
    clearBatchAcceptTimer,
    clearBatchAckTimer,
    clearQueueTimer,
    getTransportRegistry,
    handleDeclineIncoming,
    resetAll,
    sendDirectSignal,
    showBatchReceiveToast,
    state,
  ]);

  const handleDisableTrust = useCallback(() => {
    const curBatch = batchStateRef.current;
    const isBatch = curBatch.phase !== 'idle' && Boolean(curBatch.peerId);
    const target =
      curBatch.phase !== 'idle' && curBatch.peerId
        ? { peerId: curBatch.peerId, peerName: curBatch.peerName }
        : state.phase !== 'idle' && state.peerId
          ? { peerId: state.peerId, peerName: state.peerName }
          : null;
    if (!target) return;
    setAutoAcceptPeer(target.peerId, target.peerName, false);
    if (isBatch) {
      dispatchBatch({ type: 'DISABLE_TRUST' });
    }
    dispatch({ type: 'DISABLE_TRUST' });
    showToast(t('directDrop.autoAcceptOffToast', { peerName: target.peerName }), 'info');
  }, [dispatchBatch, showToast, state, t]);

  const handlePauseTransfer = useCallback(
    (reason: DirectDropPauseReason = 'user') => {
      const cur = stateRef.current;
      const curBatch = batchStateRef.current;
      const canPauseSingle = cur.phase !== 'idle' && isPausablePhase(cur.phase);
      const canPauseBatch = curBatch.phase === 'transferring';
      if (!canPauseSingle && !canPauseBatch) return;

      const checkpointKey =
        activeBatchFileIdRef.current || (cur.phase !== 'idle' ? cur.sessionId : '');
      const resumeOffset = computeVerifiedResumeOffset({
        cur,
        curBatch,
        checkpointKey,
      });
      if (checkpointKey) {
        if (resumeOffset > 0) {
          resumeCheckpointsRef.current.set(checkpointKey, resumeOffset);
        } else {
          resumeCheckpointsRef.current.delete(checkpointKey);
        }
      }

      if (canPauseSingle) {
        dispatch({
          type: 'PAUSE',
          transferId: cur.transferId,
          reason,
          resumeOffset,
        });
      }
      if (canPauseBatch) {
        clearQueueTimer();
        dispatchBatch({
          type: 'PAUSE_BATCH',
          reason,
          fileId: activeBatchFileIdRef.current || undefined,
          resumeOffset,
        });
      }

      if (canPauseSingle) {
        const handle = getTransportRegistry().get(cur.transferId);
        handle?.pauseGate?.pause();
        if (handle?.dc && handle.dc.readyState === 'open') {
          sendDataChannelControlFrame(handle.dc, { kind: 'pause', offset: resumeOffset });
        }
        if (cur.phase === 'transferring_pipe') {
          if (handle?.xhr) {
            try {
              handle.xhr.abort();
            } catch {
              // ignore
            }
            handle.xhr = null;
          }
          if (activePipeAbortRef.current) {
            activePipeAbortRef.current.abort();
            activePipeAbortRef.current = null;
          }
          activePipeFetchRef.current = '';
        }
        if (cur.peerId && cur.sessionId) {
          sendDirectSignal(cur.peerId, {
            kind: 'pause',
            sessionId: cur.sessionId,
            reason,
            offset: resumeOffset,
          });
        }
      } else if (canPauseBatch && curBatch.peerId && curBatch.sessionId) {
        sendDirectSignal(curBatch.peerId, {
          kind: 'pause',
          sessionId: curBatch.sessionId,
          batchId: curBatch.batchId,
          reason,
          offset: 0,
        });
      }
    },
    [clearQueueTimer, computeVerifiedResumeOffset, dispatchBatch, getTransportRegistry, sendDirectSignal]
  );

  const handleResumeTransfer = useCallback(() => {
    const cur = stateRef.current;
    const curBatch = batchStateRef.current;
    const isSinglePaused = cur.phase === 'paused';
    const isBatchPaused = curBatch.phase === 'paused';
    if (!isSinglePaused && !isBatchPaused) return;

    const checkpointKey =
      activeBatchFileIdRef.current || (cur.phase !== 'idle' ? cur.sessionId : '');
    const resumeOffset = isSinglePaused
      ? computeVerifiedResumeOffset({ cur, curBatch, checkpointKey })
      : 0;
    if (checkpointKey) {
      if (resumeOffset > 0) {
        resumeCheckpointsRef.current.set(checkpointKey, resumeOffset);
      } else {
        resumeCheckpointsRef.current.delete(checkpointKey);
      }
    }

    if (isSinglePaused) {
      dispatch({ type: 'RESUME', transferId: cur.transferId, resumeOffset });
    }
    if (isBatchPaused) {
      const nextBatch = dispatchBatch({
        type: 'RESUME_BATCH',
        fileId: activeBatchFileIdRef.current || undefined,
        resumeOffset,
      });
      if (shouldScheduleNextBatchRowOnResume(nextBatch, activeBatchFileIdRef.current)) {
        sendNextBatchRow();
      }
    }

    if (isSinglePaused) {
      const handle = getTransportRegistry().get(cur.transferId);
      if (handle?.dc && handle.dc.readyState === 'open' && handle.pauseGate) {
        sendDataChannelControlFrame(handle.dc, { kind: 'resume', offset: resumeOffset });
        handle.pauseGate.resume(resumeOffset);
      } else if (cur.role === 'sending' && cur.pausedFrom === 'p2p') {
        dispatch({ type: 'FALLBACK_TO_PIPE', transferId: cur.transferId, startOffset: resumeOffset });
      }
      if (cur.peerId && cur.sessionId) {
        sendDirectSignal(cur.peerId, {
          kind: 'resume',
          sessionId: cur.sessionId,
          offset: resumeOffset,
        });
      }
    } else if (isBatchPaused && curBatch.peerId && curBatch.sessionId) {
      sendDirectSignal(curBatch.peerId, {
        kind: 'resume',
        sessionId: curBatch.sessionId,
        batchId: curBatch.batchId,
        offset: 0,
      });
    }
  }, [
    computeVerifiedResumeOffset,
    dispatchBatch,
    getTransportRegistry,
    sendDirectSignal,
    sendNextBatchRow,
  ]);

  // Auto-pause on browser offline and auto-resume on online (mirrors transferManager.ts).
  useEffect(() => {
    const handleOffline = () => {
      const cur = stateRef.current;
      const curBatch = batchStateRef.current;
      if ((cur.phase !== 'idle' && isPausablePhase(cur.phase)) || curBatch.phase === 'transferring') {
        handlePauseTransfer('offline');
      }
    };
    const handleOnline = () => {
      const cur = stateRef.current;
      const curBatch = batchStateRef.current;
      const singlePausedOffline = cur.phase === 'paused' && cur.pausedReason === 'offline';
      const batchPausedOffline = curBatch.phase === 'paused' && curBatch.pausedReason === 'offline';
      if (singlePausedOffline || batchPausedOffline) {
        handleResumeTransfer();
      }
    };
    window.addEventListener('offline', handleOffline);
    window.addEventListener('online', handleOnline);
    return () => {
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('online', handleOnline);
    };
  }, [handlePauseTransfer, handleResumeTransfer]);

  const handleRetryBatch = useCallback(
    (targetFileId?: string) => {
      const curBatch = batchStateRef.current;
      if (!canRetryBatchRows(curBatch)) return;
      const next = dispatchBatch({ type: 'RETRY_FAILED_ROWS', targetFileId });
      if (next.phase !== 'transferring') return;
      if (!activeBatchFileIdRef.current) {
        sendNextBatchRow();
      }
    },
    [dispatchBatch, sendNextBatchRow]
  );

  const handleResendBatch = useCallback(() => {
    const curBatch = batchStateRef.current;
    if (!canReofferBatch(curBatch) || curBatch.phase === 'idle') return;

    clearQueueTimer();
    clearBatchAckTimer();
    clearBatchAcceptTimer();
    transportRegistryRef.current?.teardownAll();
    dispatch({ type: 'RESET' });
    activeBatchFileIdRef.current = '';
    activeBatchCtxRef.current = null;

    const batchId = makeOpaqueId('batch');
    const sessionId = makeOpaqueId('dd');
    const next = dispatchBatch({
      type: 'REOFFER_BATCH',
      batchId,
      sessionId,
    });
    if (next.phase !== 'offering') return;

    const totalSize = next.rows.reduce((sum, row) => sum + row.size, 0);
    const sent = sendDirectSignal(next.peerId, {
      kind: 'batch_offer',
      batchId,
      sessionId,
      folderName: next.folderName || undefined,
      files: toBatchManifest(next.rows),
      totalSize,
    });
    if (!sent) {
      showToast(t('directDrop.wsDisconnected'), 'error');
      resetAll();
      return;
    }
    armBatchOfferAckTimer(batchId);
  }, [
    armBatchOfferAckTimer,
    clearBatchAcceptTimer,
    clearBatchAckTimer,
    clearQueueTimer,
    dispatchBatch,
    resetAll,
    sendDirectSignal,
    showToast,
    t,
  ]);

  const handleComposerAddFiles = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      const extracted = extractFilesFromList(e.target.files);
      setComposerItems((prev) => mergeComposerItems(prev, extracted));
      e.target.value = '';
    }
  }, []);

  const handleComposerPickFolder = useCallback(() => {
    const input = composerFolderInputRef.current;
    if (!input) return;
    input.value = '';
    const dirInput = input as HTMLInputElement & { webkitdirectory?: boolean; directory?: boolean };
    dirInput.webkitdirectory = true;
    dirInput.directory = true;
    input.setAttribute('webkitdirectory', '');
    input.setAttribute('directory', '');
    input.click();
  }, []);

  const handleComposerDrop = useCallback(
    async (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setIsComposerDragOver(false);
      try {
        const scanned = await scanDataTransferItems(e.dataTransfer.items);
        if (scanned.length > 0) {
          setComposerItems((prev) => mergeComposerItems(prev, scanned));
          return;
        }
        if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
          setComposerItems((prev) => mergeComposerItems(prev, extractFilesFromList(e.dataTransfer.files)));
        }
      } catch (err) {
        const rawErr = err instanceof Error && err.message.trim() ? err.message : '';
        showToast(
          rawErr || t('directDrop.couldNotReadDroppedFiles'),
          'error',
          rawErr ? { lang: getDeferredEnglishLang(locale) } : undefined
        );
      }
    },
    [locale, showToast, t]
  );

  const handleSubmitComposer = useCallback(() => {
    if (composerItems.length === 0 || !composerPeer) return;
    if (deliveryMode === 'vault' && onFallbackToVault) {
      const itemsToUpload = [...composerItems];
      const targetId = composerPeer.peerId;
      resetAll();
      onFallbackToVault(itemsToUpload, targetId);
      return;
    }
    startBatchSend(composerPeer.peerId, composerPeer.peerName, composerItems);
  }, [composerItems, composerPeer, deliveryMode, onFallbackToVault, resetAll, startBatchSend]);

  const handleRemoveComposerItem = useCallback(
    (item: DirectBatchComposerItem, idx: number) => {
      scheduleListRemovalFocus({
        orderedKeys: composerItems,
        removedKey: item,
        getElement: (entry) => composerRemoveBtnRefs.current.get(entry),
        fallback: () => composerAddFilesBtnRef.current,
      });
      setComposerItems((prev) => prev.filter((_, itemIdx) => itemIdx !== idx));
    },
    [composerItems, scheduleListRemovalFocus]
  );

  const composerSummary = useMemo(() => {
    let totalBytes = 0;
    for (const item of composerItems) {
      totalBytes += item.file.size;
    }
    const folderName = detectCommonRootFolder(composerItems.map((i) => i.relativePath));
    return { count: composerItems.length, totalBytes, folderName };
  }, [composerItems]);

  const batchProgressSummary = useMemo(() => {
    if (
      batchState.phase === 'idle' ||
      batchState.phase === 'canceled' ||
      batchState.rows.length === 0
    ) {
      return null;
    }
    const isIncoming = batchState.role === 'incoming' && batchState.phase === 'awaiting_accept';
    const prog = summarizeBatchProgress(batchState.rows);
    const overallPct =
      prog.expectedBytes > 0
        ? Math.min(100, Math.round((prog.transferredBytes / prog.expectedBytes) * 100))
        : prog.doneCount > 0 && prog.doneCount === prog.activeTotalCount
          ? 100
          : 0;
    const isAllFinished =
      !isIncoming &&
      (batchState.phase === 'completed' || (prog.activeCount === 0 && prog.queuedCount === 0));
    const hasBatchError =
      Boolean(batchState.error) ||
      batchState.phase === 'partial_failure' ||
      batchState.phase === 'declined' ||
      batchState.phase === 'timed_out' ||
      (isAllFinished && prog.failedCount > 0);
    const label =
      batchState.folderName ||
      (batchState.rows.length === 1
        ? batchState.rows[0].name
        : t('directDrop.batchItemsCount', { count: batchState.rows.length }));
    return {
      batchId: batchState.batchId,
      role: batchState.role,
      isIncoming,
      prog,
      overallPct,
      isAllFinished,
      hasBatchError,
      error: batchState.error,
      label,
    };
  }, [batchState, t]);

  useEffect(() => {
    if (!batchProgressSummary || batchProgressSummary.isIncoming) {
      batchProgressTrackerRef.current = null;
      return;
    }

    const { batchId, role, overallPct, isAllFinished, hasBatchError, error, label } =
      batchProgressSummary;
    const trackerKey = `${batchId}:${role}`;
    let entry = batchProgressTrackerRef.current;

    if (
      !entry ||
      entry.key !== trackerKey ||
      (entry.settled && !hasBatchError && !isAllFinished)
    ) {
      entry = {
        key: trackerKey,
        tracker: createProgressTracker(role === 'sending' ? 'upload' : 'download', label),
        started: false,
        settled: false,
      };
      batchProgressTrackerRef.current = entry;
    }

    if (hasBatchError) {
      if (!entry.settled) {
        entry.settled = true;
        entry.tracker.fail(error);
      }
      return;
    }

    if (isAllFinished) {
      if (!entry.settled) {
        entry.settled = true;
        entry.tracker.complete();
      }
      return;
    }

    if (!entry.started) {
      entry.started = true;
      entry.tracker.start();
    }
    if (overallPct > 0) {
      entry.tracker.update(overallPct);
    }
  }, [batchProgressSummary, createProgressTracker]);

  const isBatchModalVisible =
    batchState.phase !== 'idle' && batchState.phase !== 'canceled' && batchState.rows.length > 0;
  const isIncomingBatchOffer =
    !composerPeer &&
    isBatchModalVisible &&
    batchState.role === 'incoming' &&
    batchState.phase === 'awaiting_accept';
  const isIncomingSingleOffer =
    !composerPeer && !isBatchModalVisible && state.phase === 'incoming';
  const incomingBatchSelectedCount = isIncomingBatchOffer
    ? summarizeBatchSelection(batchState.rows).selectedCount
    : 0;

  useEffect(() => {
    if (!isIncomingBatchOffer && !isIncomingSingleOffer) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Enter') return;
      if (shouldIgnoreModalShortcutEvent(e)) return;

      const activeAcceptBtn = isIncomingBatchOffer
        ? batchAcceptButtonRef.current
        : singleAcceptButtonRef.current;
      if (shouldIgnoreModalEnterTarget(e.target, activeAcceptBtn)) return;

      if (isIncomingBatchOffer) {
        if (incomingBatchSelectedCount === 0) return;
        e.preventDefault();
        void handleAcceptIncoming('folder');
        return;
      }

      e.preventDefault();
      void handleAcceptIncoming();
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [
    handleAcceptIncoming,
    incomingBatchSelectedCount,
    isIncomingBatchOffer,
    isIncomingSingleOffer,
  ]);

  // ── 1. Peer-targeted Direct Drop Batch Composer ──
  if (composerPeer) {
    return (
      <AccessibleModal
        isOpen
        onClose={resetAll}
        focusTransitionKey={`composer:${composerPeer.peerId}`}
        role="dialog"
        ariaLabelledBy={titleId}
        wrapperClassName="fixed inset-0 z-50 flex items-center justify-center p-4"
        className="max-w-[540px] w-full p-0 overflow-hidden"
      >
        <input
          ref={composerFileInputRef}
          type="file"
          multiple
          className="hidden"
          onChange={handleComposerAddFiles}
        />
        <input
          ref={(el) => {
            composerFolderInputRef.current = el;
            if (el) {
              const dirInput = el as HTMLInputElement & { webkitdirectory?: boolean; directory?: boolean };
              dirInput.webkitdirectory = true;
              dirInput.directory = true;
              el.setAttribute('webkitdirectory', '');
              el.setAttribute('directory', '');
            }
          }}
          type="file"
          multiple
          className="hidden"
          onChange={handleComposerAddFiles}
        />

        {/* Header */}
        <div className="px-6 pt-5 pb-4 flex items-start justify-between gap-3">
          <div className="flex items-start gap-3 min-w-0">
            <span
              className="w-10 h-10 rounded-xl inline-flex items-center justify-center shrink-0"
              style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
            >
              <Zap className="w-5 h-5" aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <h3 id={titleId} className="text-base font-semibold truncate" style={{ color: 'var(--text-primary)' }}>
                {t('directDrop.composerHeading', { peerName: composerPeer.peerName })}
              </h3>
              <p
                className="text-xs font-mono tabular-nums mt-0.5"
                style={{ color: 'var(--text-secondary)' }}
                data-testid="direct-composer-summary"
              >
                {composerSummary.count > 0
                  ? composerSummary.count === 1
                    ? t('directDrop.composerSummaryOne', {
                        count: composerSummary.count,
                        size: formatByteCount(composerSummary.totalBytes),
                      })
                    : t('directDrop.composerSummaryMany', {
                        count: composerSummary.count,
                        size: formatByteCount(composerSummary.totalBytes),
                      })
                  : t('directDrop.composerSummaryEmpty')}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={resetAll}
            aria-label={t('common.close')}
            className="apple-press w-8 h-8 rounded-full inline-flex items-center justify-center shrink-0"
            style={{ background: 'var(--surface-alt)', color: 'var(--text-secondary)' }}
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        {/* Body */}
        <div
          className="px-6 pb-4"
          onDragOver={(e) => {
            e.preventDefault();
            setIsComposerDragOver(true);
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
              setIsComposerDragOver(false);
            }
          }}
          onDrop={(e) => void handleComposerDrop(e)}
        >
          {/* Delivery Mode Switch */}
          <div
            className="grid grid-cols-2 gap-1.5 p-1 rounded-xl mb-3.5"
            style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
            data-testid="direct-composer-mode-switch"
          >
            <button
              type="button"
              aria-pressed={deliveryMode === 'direct'}
              onClick={() => setDeliveryMode('direct')}
              className="apple-press min-h-[34px] px-3 py-1.5 rounded-lg text-xs font-semibold inline-flex items-center justify-center gap-1.5 transition-colors"
              style={
                deliveryMode === 'direct'
                  ? { background: 'var(--accent)', color: 'var(--accent-on)' }
                  : { background: 'transparent', color: 'var(--text-secondary)' }
              }
            >
              <Zap className="w-3.5 h-3.5" aria-hidden="true" />
              <span>{t('directDrop.modeDirectDropNoDisk')}</span>
            </button>
            <button
              type="button"
              aria-pressed={deliveryMode === 'vault'}
              onClick={() => setDeliveryMode('vault')}
              disabled={!onFallbackToVault}
              className="apple-press min-h-[34px] px-3 py-1.5 rounded-lg text-xs font-semibold inline-flex items-center justify-center gap-1.5 transition-colors disabled:opacity-50"
              style={
                deliveryMode === 'vault'
                  ? { background: 'var(--accent)', color: 'var(--accent-on)' }
                  : { background: 'transparent', color: 'var(--text-secondary)' }
              }
            >
              <HardDrive className="w-3.5 h-3.5" aria-hidden="true" />
              <span>{t('directDrop.roomVault')}</span>
            </button>
          </div>

          {/* Picker Toolbar */}
          <div className="flex items-center justify-between gap-2 mb-2.5">
            <div className="flex items-center gap-1.5 min-w-0 text-xs font-mono" style={{ color: 'var(--text-primary)' }}>
              {composerSummary.folderName ? (
                <>
                  <Folder className="w-4 h-4 shrink-0" style={{ color: 'var(--accent)' }} aria-hidden="true" />
                  <span className="truncate font-medium">{composerSummary.folderName}/</span>
                </>
              ) : (
                <span style={{ color: 'var(--text-secondary)' }}>{t('directDrop.batchQueue')}</span>
              )}
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                ref={composerAddFilesBtnRef}
                type="button"
                onClick={() => composerFileInputRef.current?.click()}
                className="apple-press min-h-[30px] px-2.5 py-1 rounded-lg text-xs font-medium inline-flex items-center gap-1.5 border"
                style={{
                  background: 'var(--surface)',
                  borderColor: 'var(--border)',
                  color: 'var(--text-primary)',
                }}
              >
                <Upload className="w-3.5 h-3.5" aria-hidden="true" />
                <span>{t('directDrop.sendFiles')}</span>
              </button>
              <button
                type="button"
                onClick={handleComposerPickFolder}
                className="apple-press min-h-[30px] px-2.5 py-1 rounded-lg text-xs font-medium inline-flex items-center gap-1.5 border"
                style={{
                  background: 'var(--surface)',
                  borderColor: 'var(--border)',
                  color: 'var(--text-primary)',
                }}
              >
                <FolderUp className="w-3.5 h-3.5" aria-hidden="true" />
                <span>{t('directDrop.sendFolder')}</span>
              </button>
            </div>
          </div>

          {/* File List or Drop Empty State */}
          {composerItems.length === 0 ? (
            <div
              className="rounded-xl p-6 text-center transition-colors"
              style={{
                background: 'var(--surface-alt)',
                border: `1.5px dashed ${isComposerDragOver ? 'var(--accent)' : 'var(--border)'}`,
              }}
            >
              <p className="text-xs font-medium" style={{ color: 'var(--text-primary)' }}>
                {t('directDrop.dropFilesOrFolder')}
              </p>
              <p className="text-[11px] mt-1" style={{ color: 'var(--text-tertiary)' }}>
                {t('directDrop.dropFilesOrFolderHint')}
              </p>
            </div>
          ) : (
            <ScrollableRegion
              role="region"
              aria-label={t('directDrop.stagedFilesListAria')}
              className="rounded-xl overflow-y-auto max-h-[240px] divide-y"
              style={{
                background: 'var(--surface-alt)',
                border: `1px solid ${isComposerDragOver ? 'var(--accent)' : 'var(--border)'}`,
                borderColor: isComposerDragOver ? 'var(--accent)' : 'var(--border)',
              }}
              data-testid="direct-composer-list"
            >
              {composerItems.map((item, idx) => {
                const subpath = getDisplayFolderSubpath(item.relativePath, composerSummary.folderName);
                return (
                  <div
                    key={`${item.relativePath}-${item.file.size}-${idx}`}
                    className="flex items-center justify-between gap-3 px-3.5 py-2.5"
                    style={{ borderColor: 'var(--border)' }}
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      {renderFileTypeIcon(item.file.name, item.file.type || '', false)}
                      <div className="min-w-0">
                        <p className="text-xs font-medium truncate" style={{ color: 'var(--text-primary)' }}>
                          {item.file.name}
                        </p>
                        {subpath && (
                          <p className="text-[11px] font-mono truncate" style={{ color: 'var(--text-tertiary)' }}>
                            {subpath}/
                          </p>
                        )}
                      </div>
                    </div>
                    <div className="flex items-center gap-2.5 shrink-0">
                      <span className="text-xs font-mono tabular-nums" style={{ color: 'var(--text-secondary)' }}>
                        {formatByteCount(item.file.size)}
                      </span>
                      <button
                        ref={(el) => {
                          if (el) {
                            composerRemoveBtnRefs.current.set(item, el);
                          } else {
                            composerRemoveBtnRefs.current.delete(item);
                          }
                        }}
                        type="button"
                        onClick={() => handleRemoveComposerItem(item, idx)}
                        aria-label={t('directDrop.removeStagedFileAria', { name: item.file.name })}
                        className="apple-press w-7 h-7 rounded-lg inline-flex items-center justify-center"
                        style={{ color: 'var(--text-tertiary)' }}
                      >
                        <X className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </ScrollableRegion>
          )}
        </div>

        {/* Footer */}
        <div
          className="px-6 py-3.5 flex items-center justify-between gap-3 border-t"
          style={{ background: 'var(--surface-alt)', borderColor: 'var(--border)' }}
        >
          <button
            type="button"
            onClick={resetAll}
            className="apple-press min-h-[36px] px-4 rounded-xl text-xs font-semibold border"
            style={{
              background: 'var(--surface)',
              borderColor: 'var(--border)',
              color: 'var(--text-primary)',
            }}
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            disabled={composerSummary.count === 0}
            onClick={handleSubmitComposer}
            className="apple-press min-h-[36px] px-4 rounded-xl text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-50"
            style={{ background: 'var(--accent)', color: 'var(--accent-on)' }}
            data-testid="direct-composer-submit"
          >
            {deliveryMode === 'direct' ? (
              <Zap className="w-3.5 h-3.5" aria-hidden="true" />
            ) : (
              <HardDrive className="w-3.5 h-3.5" aria-hidden="true" />
            )}
            <span className="tabular-nums">
              {deliveryMode === 'direct'
                ? composerSummary.count > 0
                  ? t('directDrop.sendViaDirectDropWithSummary', {
                      count: composerSummary.count,
                      size: formatByteCount(composerSummary.totalBytes),
                    })
                  : t('directDrop.sendViaDirectDrop')
                : composerSummary.count > 0
                  ? t('directDrop.uploadToRoomVaultWithSummary', {
                      count: composerSummary.count,
                      size: formatByteCount(composerSummary.totalBytes),
                    })
                  : t('directDrop.uploadToRoomVault')}
            </span>
          </button>
        </div>
      </AccessibleModal>
    );
  }

  // ── 2. Interactive Multi-Row Batch Session Modal (matches Stitch Design) ──
  if (batchState.phase !== 'idle' && batchState.phase !== 'canceled' && batchState.rows.length > 0) {
    const isIncoming = batchState.role === 'incoming' && batchState.phase === 'awaiting_accept';
    const isSender = batchState.role === 'sending';
    const showBatchVerify =
      isIncoming ||
      batchState.phase === 'offering' ||
      (batchState.phase === 'awaiting_accept' && isSender);
    const batchTotalOfferedBytes = batchState.rows.reduce((sum, row) => sum + row.size, 0);
    const batchVerifyCode = showBatchVerify
      ? getDirectDropVerificationCode({
          sessionId: batchState.sessionId || batchState.batchId,
          myDeviceId: myDeviceId || getDeviceId(),
          peerId: batchState.peerId,
          itemLabel: batchState.folderName || String(batchState.rows.length),
          totalBytes: batchTotalOfferedBytes,
          kind: 'batch',
        })
      : '';
    const sel = summarizeBatchSelection(batchState.rows);
    const selectedRows = batchState.rows.filter((r) => r.selected);
    const showZipChoice =
      isIncoming && isFolderOrMultiFileBatch(selectedRows) && supportsDirectoryPicker();
    const prog = summarizeBatchProgress(batchState.rows);
    const overallPct =
      prog.expectedBytes > 0
        ? Math.min(100, Math.round((prog.transferredBytes / prog.expectedBytes) * 100))
        : prog.doneCount > 0 && prog.doneCount === prog.activeTotalCount
          ? 100
          : 0;
    const isTransferActive = isBatchCancellablePhase(batchState.phase);
    const isBatchPaused = batchState.phase === 'paused';
    const canPauseBatch =
      batchState.phase === 'transferring' &&
      (state.phase === 'idle' || state.phase === 'advancing' || isPausablePhase(state.phase));
    const showPerRowRetry = canRetryBatchRows(batchState);
    const showReoffer = canReofferBatch(batchState);
    const headingText = isIncoming
      ? batchState.folderName
        ? t('directDrop.wantsToSendFolder', { peerName: batchState.peerName })
        : batchState.rows.length === 1
          ? t('directDrop.wantsToSendFileOne', {
              peerName: batchState.peerName,
              count: batchState.rows.length,
            })
          : t('directDrop.wantsToSendFileMany', {
              peerName: batchState.peerName,
              count: batchState.rows.length,
            })
      : isSender
        ? t('directDrop.sendingTo', { peerName: batchState.peerName })
        : t('directDrop.receivingFrom', { peerName: batchState.peerName });

    const subtitleText = isIncoming
      ? t('directDrop.batchSubtitleIncoming', {
          selected: sel.selectedCount,
          total: sel.totalCount,
          size: formatByteCount(sel.selectedBytes),
        })
      : isBatchWaitingForAccept(batchState)
        ? batchState.rows.length === 1
          ? t('directDrop.batchSubtitleWaitingOne', {
              peerName: batchState.peerName,
              count: batchState.rows.length,
            })
          : t('directDrop.batchSubtitleWaitingMany', {
              peerName: batchState.peerName,
              count: batchState.rows.length,
            })
        : batchState.phase === 'partial_failure'
          ? t('directDrop.batchSubtitleFailed', {
              failed: prog.failedCount,
              done: prog.doneCount,
            })
          : batchState.phase === 'declined' || batchState.phase === 'timed_out'
            ? t('directDrop.modeFailed')
            : batchState.phase === 'completed'
              ? t('directDrop.batchSubtitleComplete', {
                  done: prog.doneCount,
                  total: prog.activeTotalCount,
                  size: formatByteCount(prog.expectedBytes),
                })
              : batchState.phase === 'paused'
                ? batchState.pausedReason === 'offline'
                  ? t('directDrop.batchSubtitlePausedOffline', {
                      done: prog.doneCount,
                      total: prog.activeTotalCount,
                      percent: overallPct,
                    })
                  : t('directDrop.batchSubtitlePaused', {
                      done: prog.doneCount,
                      total: prog.activeTotalCount,
                      percent: overallPct,
                    })
              : state.phase === 'transferring_p2p'
                ? t('directDrop.batchSubtitleP2p', {
                    done: prog.doneCount,
                    total: prog.activeTotalCount,
                    percent: overallPct,
                  })
                : state.phase === 'transferring_pipe'
                  ? t('directDrop.batchSubtitleRelay', {
                      done: prog.doneCount,
                      total: prog.activeTotalCount,
                      percent: overallPct,
                    })
                  : t('directDrop.batchSubtitleConnecting', {
                      done: prog.doneCount,
                      total: prog.activeTotalCount,
                    });

    return (
      <AccessibleModal
        isOpen
        onClose={isIncoming ? handleDeclineIncoming : handleCancelOrClose}
        initialFocusRef={isIncoming ? batchAcceptButtonRef : undefined}
        focusTransitionKey={`batch:${batchState.batchId}:${batchState.role}`}
        role="dialog"
        ariaLabelledBy={titleId}
        wrapperClassName="fixed inset-0 z-50 flex items-center justify-center p-4"
        className="max-w-[540px] w-full p-0 overflow-hidden"
      >
        {/* Modal Header */}
        <div className="px-6 pt-5 pb-4 flex items-start justify-between gap-3">
          <div className="flex items-start gap-3 min-w-0">
            <span
              className="w-10 h-10 rounded-xl inline-flex items-center justify-center shrink-0"
              style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
            >
              {isSender ? (
                <ArrowUpFromLine className="w-5 h-5" aria-hidden="true" />
              ) : (
                <ArrowDownToLine className="w-5 h-5" aria-hidden="true" />
              )}
            </span>
            <div className="min-w-0">
              <h3 id={titleId} className="text-base font-semibold truncate" style={{ color: 'var(--text-primary)' }}>
                {headingText}
              </h3>
              <p
                role="status"
                aria-live="polite"
                aria-atomic="true"
                className="text-xs font-mono tabular-nums mt-0.5"
                style={{ color: 'var(--text-secondary)' }}
                data-testid="direct-drop-status"
              >
                {subtitleText}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={isIncoming ? handleDeclineIncoming : handleCancelOrClose}
            aria-label={t('common.close')}
            className="apple-press w-8 h-8 rounded-full inline-flex items-center justify-center shrink-0"
            style={{ background: 'var(--surface-alt)', color: 'var(--text-secondary)' }}
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        {/* Modal Body */}
        <div className="px-6 pb-4">
          {batchVerifyCode && (
            <div
              data-testid="direct-drop-batch-sas"
              className="mb-3 px-3 py-2 rounded-xl border flex items-center justify-between gap-2 text-xs"
              style={{ background: 'var(--surface-alt)', borderColor: 'var(--border)' }}
              title={t('pairing.verifyCodeHint')}
            >
              <span style={{ color: 'var(--text-secondary)' }}>{t('pairing.verifyCodeLabel')}</span>
              <span
                className="font-mono font-bold tracking-[0.14em] tabular-nums"
                style={{ color: 'var(--accent)' }}
              >
                {batchVerifyCode}
              </span>
            </div>
          )}
          {/* Folder Selection Toolbar */}
          <div className="flex items-center justify-between gap-2 mb-2 px-0.5">
            <div className="flex items-center gap-1.5 min-w-0" style={{ color: 'var(--text-primary)' }}>
              <Folder className="w-4 h-4 shrink-0" style={{ color: 'var(--accent)' }} aria-hidden="true" />
              <span className="text-xs font-mono font-medium truncate">
                {batchState.folderName
                  ? `${batchState.folderName}/`
                  : t('directDrop.batchItemsCount', { count: batchState.rows.length })}
              </span>
            </div>
            {isIncoming ? (
              <button
                type="button"
                onClick={() => dispatchBatch({ type: 'TOGGLE_ALL_SELECTIONS' })}
                className="ab-target-min text-xs font-medium px-1.5 py-0.5 rounded-md transition-colors"
                style={{ color: 'var(--accent)' }}
                data-testid="batch-toggle-all"
              >
                {sel.allSelected ? t('directDrop.deselectAll') : t('directDrop.selectAll')}
              </button>
            ) : (
              <span className="text-xs font-mono tabular-nums" style={{ color: 'var(--text-tertiary)' }}>
                {formatByteCount(prog.transferredBytes)} / {formatByteCount(prog.expectedBytes)}
              </span>
            )}
          </div>

          {/* Interactive File Table */}
          <ScrollableRegion
            role="region"
            aria-label={t('directDrop.batchFilesListAria')}
            className="rounded-xl border overflow-y-auto max-h-[260px] divide-y"
            style={{
              background: 'var(--surface-alt)',
              borderColor: 'var(--border)',
            }}
            data-testid="direct-batch-list"
          >
            {batchState.rows.map((row) => {
              const isMuted = isIncoming ? !row.selected : row.status === 'skipped';
              const subpath = getDisplayFolderSubpath(row.relativePath, batchState.folderName);
              const statusMeta = getStatusMeta(row.status, batchState.role, t);
              const rowPct =
                row.size > 0 ? Math.min(100, Math.round((row.transferred / row.size) * 100)) : 0;

              if (isIncoming) {
                const thumbKey = `${batchState.batchId}:${row.fileId}`;
                const validThumbnail = sanitizeThumbnailDataUrl(row.thumbnailDataUrl);
                const showThumbnail = Boolean(validThumbnail && !failedThumbnails[thumbKey]);
                return (
                  <label
                    key={row.fileId}
                    className="flex items-center justify-between gap-3 px-4 py-2.5 cursor-pointer transition-colors"
                    style={{
                      borderColor: 'var(--border)',
                      background: isMuted ? 'var(--surface)' : undefined,
                    }}
                    data-testid={`batch-row-${row.fileId}`}
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <input
                        type="checkbox"
                        checked={row.selected}
                        onChange={() =>
                          dispatchBatch({ type: 'TOGGLE_ROW_SELECTION', fileId: row.fileId })
                        }
                        className="w-4 h-4 rounded border accent-blue-600 shrink-0"
                      />
                      {showThumbnail ? (
                        <div
                          className="w-9 h-9 rounded-lg overflow-hidden shrink-0 border flex items-center justify-center"
                          style={{
                            borderColor: 'var(--border)',
                            background: 'var(--surface)',
                          }}
                        >
                          <img
                            src={validThumbnail}
                            alt=""
                            className={`w-full h-full object-cover ${isMuted ? 'opacity-50' : ''}`}
                            data-testid={`batch-row-thumb-${row.fileId}`}
                            onError={() => markThumbnailFailed(thumbKey)}
                          />
                        </div>
                      ) : (
                        renderFileTypeIcon(row.name, row.mime, isMuted)
                      )}
                      <div className="min-w-0">
                        <span
                          className="block text-sm truncate"
                          style={{ color: isMuted ? 'var(--text-secondary)' : 'var(--text-primary)' }}
                        >
                          {row.name}
                        </span>
                        {subpath && (
                          <span className="block text-[11px] font-mono truncate" style={{ color: 'var(--text-secondary)' }}>
                            {subpath}/
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="flex items-center gap-4 shrink-0">
                      <span className="text-xs font-mono tabular-nums" style={{ color: 'var(--text-secondary)' }}>
                        {formatByteCount(row.size)}
                      </span>
                      <span
                        className="text-xs font-medium min-w-[56px] text-end whitespace-nowrap"
                        style={{ color: statusMeta.color }}
                      >
                        {statusMeta.label}
                      </span>
                    </div>
                  </label>
                );
              }

              return (
                <div
                  key={row.fileId}
                  className="px-4 py-2.5 transition-colors"
                  style={{
                    borderColor: 'var(--border)',
                    background: isMuted ? 'var(--surface)' : undefined,
                  }}
                  data-testid={`batch-row-${row.fileId}`}
                >
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2.5 min-w-0">
                      {renderFileTypeIcon(row.name, row.mime, isMuted)}
                      <div className="min-w-0">
                        <p
                          className="text-sm truncate"
                          style={{ color: isMuted ? 'var(--text-secondary)' : 'var(--text-primary)' }}
                        >
                          {row.name}
                        </p>
                        {subpath && (
                          <p className="text-[11px] font-mono truncate" style={{ color: 'var(--text-tertiary)' }}>
                            {subpath}/
                          </p>
                        )}
                        {row.status === 'failed' && row.error && (
                          <p
                            lang={row.errorLang}
                            className="text-[11px] truncate mt-0.5"
                            style={{ color: 'var(--status-danger-text)' }}
                          >
                            {row.error}
                          </p>
                        )}
                      </div>
                    </div>
                    <div className="flex items-center gap-3 shrink-0">
                      <span className="text-xs font-mono tabular-nums" style={{ color: 'var(--text-secondary)' }}>
                        {row.status === 'sending' ||
                        row.status === 'receiving' ||
                        row.status === 'paused'
                          ? `${rowPct}%`
                          : formatByteCount(row.size)}
                      </span>
                      {(row.status === 'sending' || row.status === 'receiving') && canPauseBatch ? (
                        <button
                          type="button"
                          onClick={() => handlePauseTransfer('user')}
                          className="apple-press min-h-[28px] px-2.5 py-1 rounded-lg text-xs font-semibold inline-flex items-center gap-1 border"
                          style={{
                            background: 'var(--surface)',
                            borderColor: 'var(--border)',
                            color: 'var(--text-primary)',
                          }}
                          data-testid={`batch-row-pause-${row.fileId}`}
                        >
                          <Pause className="w-3 h-3" aria-hidden="true" />
                          <span>{t('transferTray.pause')}</span>
                        </button>
                      ) : row.status === 'paused' && isBatchPaused ? (
                        <button
                          type="button"
                          onClick={handleResumeTransfer}
                          className="apple-press min-h-[28px] px-2.5 py-1 rounded-lg text-xs font-semibold inline-flex items-center gap-1 border"
                          style={{
                            background: 'var(--surface)',
                            borderColor: 'var(--border)',
                            color: 'var(--accent)',
                          }}
                          data-testid={`batch-row-resume-${row.fileId}`}
                        >
                          <Play className="w-3 h-3" aria-hidden="true" />
                          <span>{t('transferTray.resume')}</span>
                        </button>
                      ) : showPerRowRetry && row.status === 'failed' ? (
                        <button
                          type="button"
                          onClick={() => handleRetryBatch(row.fileId)}
                          className="apple-press min-h-[28px] px-2.5 py-1 rounded-lg text-xs font-semibold inline-flex items-center gap-1 border"
                          style={{
                            background: 'var(--surface)',
                            borderColor: 'var(--border)',
                            color: 'var(--accent)',
                          }}
                          data-testid={`batch-retry-${row.fileId}`}
                        >
                          <RotateCw className="w-3 h-3" aria-hidden="true" />
                          <span>{t('common.retry')}</span>
                        </button>
                      ) : (
                        <span
                          className="text-xs font-medium min-w-[56px] text-end whitespace-nowrap"
                          style={{ color: statusMeta.color }}
                        >
                          {statusMeta.label}
                        </span>
                      )}
                    </div>
                  </div>
                  {(row.status === 'sending' ||
                    row.status === 'receiving' ||
                    row.status === 'paused') && (
                    <ProgressBar
                      value={rowPct}
                      label={t('directDrop.progressLabel', { filename: row.name || t('directDrop.defaultFile') })}
                      valueText={`${rowPct}%`}
                      trackClassName="w-full h-1 rounded-full mt-2 overflow-hidden"
                      trackStyle={{ background: 'var(--border)' }}
                      fillClassName="h-full rounded-full transition-all duration-150"
                      fillStyle={{
                        background: row.status === 'paused' ? 'var(--text-tertiary)' : 'var(--accent)',
                      }}
                    />
                  )}
                </div>
              );
            })}
          </ScrollableRegion>

          {/* Assertive error region (persistently mounted for screen readers) */}
          <LiveStatusRegion
            politeness="assertive"
            active={Boolean(batchState.error)}
            lang={batchState.errorLang}
            className="text-xs mt-2.5"
            style={{ color: 'var(--danger)' }}
            data-testid="direct-drop-error"
          >
            {batchState.error}
          </LiveStatusRegion>

          {/* Always accept checkbox */}
          {isIncoming && batchState.peerId && (
            <label
              className="flex items-center gap-2.5 text-sm mt-3.5 px-0.5 cursor-pointer select-none"
              style={{ color: 'var(--text-primary)' }}
            >
              <input
                type="checkbox"
                checked={alwaysAcceptChecked}
                onChange={(e) => setAlwaysAcceptChecked(e.target.checked)}
                className="w-4 h-4 rounded border accent-blue-600"
              />
              <ShieldCheck className="w-4 h-4 shrink-0" style={{ color: 'var(--accent)' }} aria-hidden="true" />
              <span className="truncate">{t('directDrop.alwaysAcceptFrom', { peerName: batchState.peerName })}</span>
            </label>
          )}

          {!isIncoming && batchState.autoAccepted && batchState.peerId && (
            <button
              type="button"
              onClick={handleDisableTrust}
              className="ab-target-min mt-2 w-full text-center text-[11px] underline underline-offset-2"
              style={{ color: 'var(--text-tertiary)' }}
            >
              {t('directDrop.stopAutoAccepting', { peerName: batchState.peerName })}
            </button>
          )}
        </div>

        {/* Modal Footer */}
        <div
          className="px-6 py-3.5 border-t flex items-center justify-between gap-3"
          style={{ background: 'var(--surface-alt)', borderColor: 'var(--border)' }}
        >
          {isIncoming ? (
            <>
              <button
                type="button"
                onClick={handleDeclineIncoming}
                aria-keyshortcuts="Escape"
                className="apple-press min-h-[38px] px-4 rounded-xl text-sm font-medium border shrink-0 inline-flex items-center gap-2"
                style={{
                  background: 'var(--surface)',
                  borderColor: 'var(--border)',
                  color: 'var(--text-primary)',
                }}
              >
                <span>{t('incomingTransfer.decline')}</span>
                <ShortcutKeyBadge
                  style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
                >
                  Esc
                </ShortcutKeyBadge>
              </button>
              <div className="flex items-center gap-2 min-w-0">
                {showZipChoice && (
                  <button
                    type="button"
                    disabled={sel.selectedCount === 0}
                    onClick={() => void handleAcceptIncoming('zip')}
                    className="apple-press min-h-[38px] px-3 rounded-xl text-sm font-medium border inline-flex items-center gap-1.5 disabled:opacity-50 shrink-0"
                    style={{
                      background: 'var(--surface)',
                      borderColor: 'var(--border)',
                      color: 'var(--text-primary)',
                    }}
                    data-testid="batch-accept-zip-btn"
                  >
                    <Archive className="w-4 h-4 shrink-0" aria-hidden="true" />
                    <span className="whitespace-nowrap">{t('directDrop.saveAsZip')}</span>
                  </button>
                )}
                <button
                  ref={batchAcceptButtonRef}
                  type="button"
                  disabled={sel.selectedCount === 0}
                  onClick={() => void handleAcceptIncoming('folder')}
                  aria-keyshortcuts="Enter"
                  className="apple-press min-h-[38px] px-4 rounded-xl text-sm font-medium inline-flex items-center gap-1.5 disabled:opacity-50 min-w-0"
                  style={{ background: 'var(--accent)', color: 'var(--accent-on)' }}
                  data-testid="batch-accept-btn"
                >
                  <Check className="w-4 h-4 shrink-0" aria-hidden="true" />
                  <span className="tabular-nums truncate">
                    {t('directDrop.acceptSelected', {
                      count: sel.selectedCount,
                      size: formatByteCount(sel.selectedBytes),
                    })}
                  </span>
                  <ShortcutKeyBadge className="border-current/25 shrink-0">Enter</ShortcutKeyBadge>
                </button>
              </div>
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={handleCancelOrClose}
                className="apple-press min-h-[38px] px-4 rounded-xl text-sm font-medium border"
                style={{
                  background: 'var(--surface)',
                  borderColor: 'var(--border)',
                  color: 'var(--text-primary)',
                }}
                data-testid="batch-cancel-or-done-btn"
              >
                {isTransferActive ? t('common.cancel') : t('common.done')}
              </button>
              {isBatchPaused ? (
                <button
                  type="button"
                  onClick={handleResumeTransfer}
                  className="apple-press min-h-[38px] px-4 rounded-xl text-sm font-medium inline-flex items-center gap-1.5"
                  style={{ background: 'var(--accent)', color: 'var(--accent-on)' }}
                  data-testid="batch-resume-btn"
                >
                  <Play className="w-4 h-4" aria-hidden="true" />
                  <span>{t('transferTray.resume')}</span>
                </button>
              ) : canPauseBatch ? (
                <button
                  type="button"
                  onClick={() => handlePauseTransfer('user')}
                  className="apple-press min-h-[38px] px-4 rounded-xl text-sm font-medium inline-flex items-center gap-1.5 border"
                  style={{
                    background: 'var(--surface)',
                    borderColor: 'var(--border)',
                    color: 'var(--text-primary)',
                  }}
                  data-testid="batch-pause-btn"
                >
                  <Pause className="w-4 h-4" aria-hidden="true" />
                  <span>{t('transferTray.pause')}</span>
                </button>
              ) : showPerRowRetry && prog.failedCount > 0 ? (
                <button
                  type="button"
                  onClick={() => handleRetryBatch()}
                  className="apple-press min-h-[38px] px-4 rounded-xl text-sm font-medium inline-flex items-center gap-1.5"
                  style={{ background: 'var(--accent)', color: 'var(--accent-on)' }}
                  data-testid="batch-retry-failed-btn"
                >
                  <RotateCw className="w-4 h-4" aria-hidden="true" />
                  <span className="tabular-nums truncate">
                    {t('directDrop.retryFailed', { count: prog.failedCount })}
                  </span>
                </button>
              ) : showReoffer ? (
                <button
                  type="button"
                  onClick={handleResendBatch}
                  className="apple-press min-h-[38px] px-4 rounded-xl text-sm font-medium inline-flex items-center gap-1.5"
                  style={{ background: 'var(--accent)', color: 'var(--accent-on)' }}
                  data-testid="batch-resend-btn"
                >
                  <RotateCw className="w-4 h-4" aria-hidden="true" />
                  <span className="truncate">{t('directDrop.resendBatch')}</span>
                </button>
              ) : null}
            </>
          )}
        </div>
      </AccessibleModal>
    );
  }

  // ── 3. Legacy Single-File Direct Drop Card (100% backward compatible) ──
  if (state.phase === 'idle' || state.phase === 'canceled') return null;

  const pct = state.size > 0 ? Math.min(100, Math.round((state.transferred / state.size) * 100)) : 0;
  const remainingBytes = Math.max(0, state.size - state.transferred);
  const speedText = formatSpeed(state.speedBps);
  const isDone = state.phase === 'completed';
  const isAdvancing = state.phase === 'advancing';
  const isError = state.phase === 'failed';
  const isIncoming = state.phase === 'incoming';
  const isPaused = state.phase === 'paused';
  const canPause = isPausablePhase(state.phase);
  const showSingleVerify =
    Boolean(state.sessionId) &&
    (isIncoming || (state.phase === 'negotiating' && state.role === 'sending'));
  const singleVerifyCode = showSingleVerify
    ? getDirectDropVerificationCode({
        sessionId: state.sessionId,
        myDeviceId: myDeviceId || getDeviceId(),
        peerId: state.peerId,
        itemLabel: state.filename,
        totalBytes: state.size,
        kind: 'single',
      })
    : '';
  const isTransferring = state.phase === 'transferring_p2p' || state.phase === 'transferring_pipe';
  const etaText = isDone || isAdvancing || isError || isPaused ? '' : formatEta(state.etaSecs, t);
  const errorMessage = state.phase === 'failed' ? state.error : '';
  const batchLabel = state.batchTotal > 1 ? ` · ${state.batchIndex}/${state.batchTotal}` : '';
  const modeLabel = isIncoming
    ? `${state.incomingTransport === 'pipe' ? t('directDrop.modeLiveRelayNoDisk') : t('directDrop.modeDirectDropNoDisk')}${batchLabel}`
    : isPaused
      ? `${state.pausedReason === 'offline' ? t('transferTray.pausedOffline') : t('transferTray.paused')}${batchLabel}`
      : state.phase === 'transferring_p2p'
        ? `${t('directDrop.modeDirectLanP2p')}${batchLabel}`
        : state.phase === 'transferring_pipe'
          ? `${t('directDrop.modeLiveRelayNative')}${batchLabel}`
          : isDone
            ? `${t('directDrop.modeComplete')}${batchLabel}`
            : isError
              ? t('directDrop.modeFailed')
              : `${t('directDrop.modeConnecting')}${batchLabel}`;

  return (
    <AccessibleModal
      isOpen
      onClose={isIncoming ? handleDeclineIncoming : handleCancelOrClose}
      initialFocusRef={isIncoming ? singleAcceptButtonRef : undefined}
      focusTransitionKey={`single:${state.transferId}:${isIncoming ? 'incoming' : 'active'}`}
      role="dialog"
      ariaLabelledBy={titleId}
      wrapperClassName="fixed inset-0 z-50 flex items-center justify-center p-4"
      className="max-w-sm w-full p-6"
    >
      <div className="flex items-start justify-between gap-3 mb-4">
        <div className="flex items-center gap-2.5 min-w-0">
          <span
            className="w-9 h-9 rounded-xl inline-flex items-center justify-center flex-shrink-0"
            style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
          >
            {state.role === 'sending' ? (
              <ArrowUpFromLine className="w-4 h-4" aria-hidden="true" />
            ) : isIncoming || state.role === 'receiving' ? (
              <ArrowDownToLine className="w-4 h-4" aria-hidden="true" />
            ) : (
              <Zap className="w-4 h-4" aria-hidden="true" />
            )}
          </span>
          <div className="min-w-0">
            <h3 id={titleId} className="text-sm font-bold truncate" style={{ color: 'var(--text-primary)' }}>
              {isIncoming
                ? t('directDrop.wantsToSend', { peerName: state.peerName })
                : state.role === 'receiving'
                  ? t('directDrop.receivingFrom', { peerName: state.peerName })
                  : t('directDrop.sendingTo', { peerName: state.peerName })}
            </h3>
            <LiveStatusRegion
              politeness="polite"
              className="text-xs font-mono"
              style={{ color: 'var(--text-tertiary)' }}
              data-testid="direct-drop-status"
            >
              {modeLabel}
            </LiveStatusRegion>
          </div>
        </div>
        <button
          type="button"
          onClick={isIncoming ? handleDeclineIncoming : handleCancelOrClose}
          aria-label={t('common.close')}
          className="apple-press w-7 h-7 rounded-full inline-flex items-center justify-center"
          style={{ background: 'var(--surface-alt)', color: 'var(--text-secondary)' }}
        >
          <X className="w-3.5 h-3.5" aria-hidden="true" />
        </button>
      </div>

      <div
        className="rounded-xl p-3 mb-4"
        style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
      >
        {isIncoming && (() => {
          const singleThumb = sanitizeThumbnailDataUrl(state.thumbnailDataUrl);
          if (!singleThumb || failedThumbnails[state.transferId]) return null;
          return (
            <div className="mb-2.5 flex justify-center">
              <img
                src={singleThumb}
                alt=""
                className="max-h-32 max-w-full rounded-lg object-contain border"
                style={{ borderColor: 'var(--border)', background: 'var(--surface)' }}
                data-testid="direct-drop-incoming-thumb"
                onError={() => markThumbnailFailed(state.transferId)}
              />
            </div>
          );
        })()}
        <p className="text-sm font-semibold truncate" style={{ color: 'var(--text-primary)' }}>
          {state.filename}
        </p>
        <p className="text-xs font-mono mt-0.5 tabular-nums" style={{ color: 'var(--text-secondary)' }}>
          {isIncoming || state.phase === 'negotiating'
            ? formatByteCount(state.size)
            : isDone
              ? `${formatByteCount(state.size)} · 100%${speedText ? ` · ${speedText}` : ''}`
              : `${formatByteCount(state.transferred)} / ${formatByteCount(state.size)} · ${pct}%`}
        </p>
        {!isIncoming && isTransferring && (
          <p className="text-[11px] font-mono mt-0.5 tabular-nums" style={{ color: 'var(--text-tertiary)' }}>
            {[
              speedText,
              etaText,
              remainingBytes > 0 ? t('directDrop.bytesLeft', { size: formatByteCount(remainingBytes) }) : '',
            ]
              .filter(Boolean)
              .join(' · ') || t('directDrop.startingStream')}
          </p>
        )}
        {!isIncoming && !isError && (
          <ProgressBar
            value={isDone ? 100 : pct}
            label={t('directDrop.progressLabel', { filename: state.filename || t('directDrop.defaultFile') })}
            valueText={isDone ? t('directDrop.progressComplete') : `${pct}%`}
            trackClassName="w-full h-1.5 rounded-full mt-2.5 overflow-hidden"
            trackStyle={{ background: 'var(--border)' }}
            fillClassName="h-full rounded-full transition-all duration-150"
            fillStyle={{ background: isDone ? 'var(--success)' : 'var(--accent)' }}
            data-testid="direct-drop-progress"
          />
        )}
        <LiveStatusRegion
          politeness="assertive"
          active={Boolean(errorMessage)}
          lang={state.errorLang}
          className="text-xs mt-2"
          style={{ color: 'var(--danger)' }}
          data-testid="direct-drop-error"
        >
          {errorMessage}
        </LiveStatusRegion>
        {singleVerifyCode && (
          <div
            data-testid="direct-drop-single-sas"
            className="mt-2.5 pt-2.5 border-t flex items-center justify-between gap-2 text-xs"
            style={{ borderColor: 'var(--border)' }}
            title={t('pairing.verifyCodeHint')}
          >
            <span style={{ color: 'var(--text-secondary)' }}>{t('pairing.verifyCodeLabel')}</span>
            <span
              className="font-mono font-bold tracking-[0.14em] tabular-nums"
              style={{ color: 'var(--accent)' }}
            >
              {singleVerifyCode}
            </span>
          </div>
        )}
      </div>

      {isIncoming && state.peerId && (
        <label
          className="flex items-center gap-2 text-xs mb-3.5 cursor-pointer select-none"
          style={{ color: 'var(--text-secondary)' }}
        >
          <input
            type="checkbox"
            checked={alwaysAcceptChecked}
            onChange={(e) => setAlwaysAcceptChecked(e.target.checked)}
            className="rounded border accent-blue-500"
          />
          <ShieldCheck className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent)' }} aria-hidden="true" />
          <span className="truncate">{t('directDrop.alwaysAcceptFrom', { peerName: state.peerName })}</span>
        </label>
      )}

      {!isIncoming && state.autoAccepted && state.peerId && (
        <button
          type="button"
          onClick={handleDisableTrust}
          className="ab-target-min mb-2 w-full text-center text-[11px] underline underline-offset-2"
          style={{ color: 'var(--text-tertiary)' }}
        >
          {t('directDrop.stopAutoAccepting', { peerName: state.peerName })}
        </button>
      )}

      {isIncoming ? (
        <div className="flex gap-2">
          <button
            type="button"
            onClick={handleDeclineIncoming}
            aria-keyshortcuts="Escape"
            className="apple-press flex-1 h-9 rounded-xl text-xs font-semibold border inline-flex items-center justify-center gap-1.5"
            style={{
              background: 'var(--surface)',
              borderColor: 'var(--border)',
              color: 'var(--text-secondary)',
            }}
          >
            <span>{t('incomingTransfer.decline')}</span>
            <ShortcutKeyBadge
              style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
            >
              Esc
            </ShortcutKeyBadge>
          </button>
          <button
            ref={singleAcceptButtonRef}
            type="button"
            onClick={() => void handleAcceptIncoming()}
            aria-keyshortcuts="Enter"
            className="apple-press flex-1 h-9 rounded-xl text-xs font-semibold inline-flex items-center justify-center gap-1.5"
            style={{ background: 'var(--accent)', color: 'var(--accent-on)' }}
          >
            <Check className="w-3.5 h-3.5" aria-hidden="true" />
            <span>{t('common.accept')}</span>
            <ShortcutKeyBadge className="border-current/25 shrink-0">Enter</ShortcutKeyBadge>
          </button>
        </div>
      ) : canPause || isPaused ? (
        <div className="flex gap-2">
          <button
            type="button"
            onClick={handleCancelOrClose}
            className="apple-press flex-1 h-9 rounded-xl text-xs font-semibold border"
            style={{
              background: 'var(--surface)',
              borderColor: 'var(--border)',
              color: 'var(--text-primary)',
            }}
          >
            {t('common.cancel')}
          </button>
          {isPaused ? (
            <button
              type="button"
              onClick={handleResumeTransfer}
              className="apple-press flex-1 h-9 rounded-xl text-xs font-semibold inline-flex items-center justify-center gap-1.5"
              style={{ background: 'var(--accent)', color: 'var(--accent-on)' }}
              data-testid="direct-drop-resume-btn"
            >
              <Play className="w-3.5 h-3.5" aria-hidden="true" />
              <span>{t('transferTray.resume')}</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => handlePauseTransfer('user')}
              className="apple-press flex-1 h-9 rounded-xl text-xs font-semibold inline-flex items-center justify-center gap-1.5 border"
              style={{
                background: 'var(--surface)',
                borderColor: 'var(--border)',
                color: 'var(--text-primary)',
              }}
              data-testid="direct-drop-pause-btn"
            >
              <Pause className="w-3.5 h-3.5" aria-hidden="true" />
              <span>{t('transferTray.pause')}</span>
            </button>
          )}
        </div>
      ) : (
        <button
          type="button"
          onClick={handleCancelOrClose}
          className="apple-press w-full h-9 rounded-xl text-xs font-semibold border"
          style={{
            background: 'var(--surface)',
            borderColor: 'var(--border)',
            color: 'var(--text-primary)',
          }}
        >
          {isDone || isError ? t('common.done') : t('common.cancel')}
        </button>
      )}
    </AccessibleModal>
  );
};

export const DirectDropManager = React.memo(DirectDropManagerImpl);
DirectDropManager.displayName = 'DirectDropManager';
