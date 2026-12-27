import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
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
  RotateCw,
  ShieldCheck,
  Upload,
  X,
  Zap,
} from 'lucide-react';
import { AccessibleModal } from './AccessibleModal';
import { LiveStatusRegion } from './LiveStatusRegion';
import { ProgressBar } from './ProgressBar';
import { getDeferredEnglishLang, useTranslation } from '../i18n';
import type { ShowToastOptions } from '../hooks/useWebSocket';
import { getAuthHeaders } from '../utils/device';
import { serverUrl } from '../utils/serverUrl';
import { withTransferGuard } from '../utils/transferGuard';
import {
  isAutoAcceptPeer,
  setAutoAcceptPeer,
} from '../utils/directPrefs';
import {
  extractFilesFromList,
  scanDataTransferItems,
} from '../utils/folderUpload';
import {
  applyAcceptedFileIds,
  buildBatchRowsFromComposerItems,
  buildIncomingBatchRows,
  detectCommonRootFolder,
  findNextQueuedRow,
  getDisplayFolderSubpath,
  markRowsForRetry,
  mergeComposerItems,
  summarizeBatchProgress,
  summarizeBatchSelection,
  toBatchManifest,
  toggleAllRowSelections,
  toggleRowSelection,
  type DirectBatchComposerItem,
  type DirectBatchComposerRequest,
  type DirectBatchFileStatus,
  type DirectBatchManifestItem,
  type DirectBatchRow,
  type DirectDeliveryMode,
} from '../utils/directBatch';

export interface DirectPipeOffer {
  pipeId: string;
  senderId: string;
  senderName: string;
  targetId: string;
  filename: string;
  relativePath?: string;
  size: number;
  contentType: string;
  expiresAt: number;
  batchId?: string;
  fileId?: string;
  batchIndex?: number;
  batchTotal?: number;
}

type DirectRole = 'idle' | 'composing' | 'sending' | 'incoming' | 'receiving';
type DirectMode = 'negotiating' | 'p2p' | 'pipe' | 'done' | 'error';

interface SendQueueState {
  peerId: string;
  peerName: string;
  files: File[];
  index: number;
  batchId: string;
}

interface BatchSessionMeta {
  batchId: string;
  sessionId: string;
  peerId: string;
  peerName: string;
  folderName: string | null;
  negotiated: boolean;
  receiverIsMobile: boolean;
  legacyFallback: boolean;
}

interface PipeBatchContext {
  batchId: string;
  fileId: string;
  relativePath: string;
  batchIndex: number;
  batchTotal: number;
}

interface DirectState {
  role: DirectRole;
  mode: DirectMode;
  sessionId: string;
  peerId: string;
  peerName: string;
  filename: string;
  size: number;
  mime: string;
  transferred: number;
  speedBps: number;
  etaSecs: number;
  batchId: string;
  batchIndex: number;
  batchTotal: number;
  autoAccepted: boolean;
  isBatchSession: boolean;
  batchNegotiated: boolean;
  folderName: string | null;
  batchRows: DirectBatchRow[];
  error?: string;
  errorLang?: 'en';
  pipeOffer?: DirectPipeOffer;
  downloadToken?: string;
}

const INITIAL_STATE: DirectState = {
  role: 'idle',
  mode: 'negotiating',
  sessionId: '',
  peerId: '',
  peerName: '',
  filename: '',
  size: 0,
  mime: 'application/octet-stream',
  transferred: 0,
  speedBps: 0,
  etaSecs: 0,
  batchId: '',
  batchIndex: 0,
  batchTotal: 0,
  autoAccepted: false,
  isBatchSession: false,
  batchNegotiated: false,
  folderName: null,
  batchRows: [],
};

const READ_SLAB_BYTES = 1024 * 1024;
const DEFAULT_CHUNK_BYTES = 64 * 1024;
const MAX_CHUNK_BYTES = 128 * 1024;
const HIGH_WATER_BYTES = 4 * 1024 * 1024;
const LOW_WATER_BYTES = 1024 * 1024;
const PROGRESS_THROTTLE_MS = 100;
const INVITE_ACCEPT_TIMEOUT_MS = 30000;
const RTC_CONNECT_TIMEOUT_MS = 5000;
const PIPE_DIRECT_MIN_BYTES = 32 * 1024 * 1024;
const QUEUE_ADVANCE_DELAY_MS = 200;
const BATCH_OFFER_ACK_TIMEOUT_MS = 2500;

function isMobileBrowser(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || '');
}

function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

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

function calcEta(total: number, transferred: number, speedBps: number): number {
  if (speedBps <= 0 || total <= transferred) return 0;
  return (total - transferred) / speedBps;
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

function getStatusMeta(status: DirectBatchFileStatus, role: DirectRole): { label: string; color: string } {
  switch (status) {
    case 'ready':
      return { label: 'Ready', color: 'var(--status-success-text)' };
    case 'queued':
      return { label: 'Queued', color: 'var(--text-secondary)' };
    case 'sending':
      return { label: 'Sending', color: 'var(--accent)' };
    case 'receiving':
      return { label: role === 'sending' ? 'Sending' : 'Receiving', color: 'var(--accent)' };
    case 'done':
      return { label: 'Done', color: 'var(--status-success-text)' };
    case 'failed':
      return { label: 'Failed', color: 'var(--status-danger-text)' };
    case 'skipped':
    default:
      return { label: 'Skipped', color: 'var(--text-secondary)' };
  }
}

export interface DirectDropManagerProps {
  myDeviceName: string;
  inviteTimeoutMs?: number;
  sendDirectSignal: (targetId: string, signal: Record<string, unknown>) => boolean;
  pendingSend: { peerId: string; peerName: string; files: File[]; nonce: number } | null;
  onClearPendingSend: () => void;
  composerRequest?: DirectBatchComposerRequest | null;
  onClearComposerRequest?: () => void;
  onFallbackToVault?: (items: DirectBatchComposerItem[], targetPeerId: string) => void;
  showToast: (
    msg: string,
    type?: 'info' | 'success' | 'error' | 'warning',
    options?: ShowToastOptions
  ) => void;
}

export const DirectDropManager: React.FC<DirectDropManagerProps> = ({
  myDeviceName,
  inviteTimeoutMs = INVITE_ACCEPT_TIMEOUT_MS,
  sendDirectSignal,
  pendingSend,
  onClearPendingSend,
  composerRequest = null,
  onClearComposerRequest,
  onFallbackToVault,
  showToast,
}) => {
  const { t, locale } = useTranslation();
  const titleId = useId();
  const [state, setState] = useState<DirectState>(INITIAL_STATE);
  const [alwaysAcceptChecked, setAlwaysAcceptChecked] = useState(false);
  const [composerItems, setComposerItems] = useState<DirectBatchComposerItem[]>([]);
  const [deliveryMode, setDeliveryMode] = useState<DirectDeliveryMode>('direct');
  const [isComposerDragOver, setIsComposerDragOver] = useState(false);

  const composerFileInputRef = useRef<HTMLInputElement | null>(null);
  const composerFolderInputRef = useRef<HTMLInputElement | null>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const dcRef = useRef<RTCDataChannel | null>(null);
  const sendFileRef = useRef<File | null>(null);
  const queueRef = useRef<SendQueueState | null>(null);
  const batchRowsRef = useRef<DirectBatchRow[]>([]);
  const batchMetaRef = useRef<BatchSessionMeta | null>(null);
  const activeBatchFileIdRef = useRef<string>('');
  const isBatchSessionRef = useRef<boolean>(false);
  const acceptedBatchIdRef = useRef<string>('');
  const acceptedFileIdsRef = useRef<Set<string>>(new Set());
  const activeSessionRef = useRef<string>('');
  const activePipeIdRef = useRef<string>('');
  const activePeerRef = useRef<string>('');
  const serverProgressSeenRef = useRef<boolean>(false);
  const roleRef = useRef<DirectRole>('idle');
  const recvChunksRef = useRef<ArrayBuffer[]>([]);
  const recvBytesRef = useRef<number>(0);
  const recvStartRef = useRef<number>(0);
  const lastUiTickRef = useRef<number>(0);
  const recvMetaRef = useRef<{ name: string; size: number; mime: string; fileId?: string }>({
    name: 'download.bin',
    size: 0,
    mime: 'application/octet-stream',
  });
  const inviteTimerRef = useRef<number | null>(null);
  const fallbackTimerRef = useRef<number | null>(null);
  const queueTimerRef = useRef<number | null>(null);
  const batchAckTimerRef = useRef<number | null>(null);
  const fallbackTriggeredRef = useRef<boolean>(false);
  const pipeXhrRef = useRef<XMLHttpRequest | null>(null);
  const pipeAbortRef = useRef<AbortController | null>(null);
  const lastHandledNonceRef = useRef<number>(0);
  const lastHandledComposerNonceRef = useRef<number>(0);

  const syncBatchRows = useCallback((updater: (prev: DirectBatchRow[]) => DirectBatchRow[]) => {
    const next = updater(batchRowsRef.current);
    batchRowsRef.current = next;
    setState((prev) => ({ ...prev, batchRows: next }));
    return next;
  }, []);

  const cleanupTransport = useCallback(() => {
    if (inviteTimerRef.current !== null) {
      window.clearTimeout(inviteTimerRef.current);
      inviteTimerRef.current = null;
    }
    if (fallbackTimerRef.current !== null) {
      window.clearTimeout(fallbackTimerRef.current);
      fallbackTimerRef.current = null;
    }
    if (queueTimerRef.current !== null) {
      window.clearTimeout(queueTimerRef.current);
      queueTimerRef.current = null;
    }
    if (batchAckTimerRef.current !== null) {
      window.clearTimeout(batchAckTimerRef.current);
      batchAckTimerRef.current = null;
    }
    try {
      dcRef.current?.close();
    } catch {
      // ignore close errors
    }
    dcRef.current = null;
    try {
      pcRef.current?.close();
    } catch {
      // ignore close errors
    }
    pcRef.current = null;
    if (pipeXhrRef.current) {
      try {
        pipeXhrRef.current.abort();
      } catch {
        // ignore abort errors
      }
      pipeXhrRef.current = null;
    }
    if (pipeAbortRef.current) {
      pipeAbortRef.current.abort();
      pipeAbortRef.current = null;
    }
    recvChunksRef.current = [];
    recvBytesRef.current = 0;
    serverProgressSeenRef.current = false;
  }, []);

  const resetAll = useCallback(() => {
    cleanupTransport();
    sendFileRef.current = null;
    queueRef.current = null;
    batchRowsRef.current = [];
    batchMetaRef.current = null;
    activeBatchFileIdRef.current = '';
    isBatchSessionRef.current = false;
    acceptedFileIdsRef.current = new Set();
    activeSessionRef.current = '';
    activePipeIdRef.current = '';
    activePeerRef.current = '';
    fallbackTriggeredRef.current = false;
    setAlwaysAcceptChecked(false);
    setComposerItems([]);
    setDeliveryMode('direct');
    setIsComposerDragOver(false);
    setState(INITIAL_STATE);
  }, [cleanupTransport]);

  const sendNextBatchRowRef = useRef<() => boolean>(() => false);

  const scheduleNextBatchRow = useCallback(() => {
    if (queueTimerRef.current !== null) {
      window.clearTimeout(queueTimerRef.current);
    }
    queueTimerRef.current = window.setTimeout(() => {
      queueTimerRef.current = null;
      sendNextBatchRowRef.current();
    }, QUEUE_ADVANCE_DELAY_MS);
  }, []);

  const completeBatchFileSend = useCallback(
    (fileId: string, fileSize: number, speedBps: number, transport: 'p2p' | 'relay') => {
      const nextRows = syncBatchRows((prev) =>
        prev.map((row) =>
          row.fileId === fileId
            ? { ...row, status: 'done', transferred: row.size, error: undefined }
            : row
        )
      );
      activeBatchFileIdRef.current = '';
      const hasMore = Boolean(findNextQueuedRow(nextRows));
      if (hasMore) {
        setState((prev) => ({
          ...prev,
          transferred: fileSize,
          speedBps,
          etaSecs: 0,
        }));
        scheduleNextBatchRow();
        return true;
      }

      const prog = summarizeBatchProgress(nextRows);
      if (prog.failedCount > 0) {
        setState((prev) => ({
          ...prev,
          mode: 'error',
          transferred: fileSize,
          speedBps,
          etaSecs: 0,
          error: `${prog.failedCount} ${prog.failedCount === 1 ? 'file' : 'files'} failed. Retry failed items below.`,
        }));
      } else {
        setState((prev) => ({
          ...prev,
          mode: 'done',
          transferred: fileSize,
          speedBps,
          etaSecs: 0,
          error: undefined,
        }));
        const filename = nextRows.find((r) => r.fileId === fileId)?.name || t('directDrop.defaultFile');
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
    [scheduleNextBatchRow, showToast, syncBatchRows, t]
  );

  const failBatchFileSend = useCallback(
    (fileId: string, errMsg: string) => {
      cleanupTransport();
      const nextRows = syncBatchRows((prev) =>
        prev.map((row) =>
          row.fileId === fileId ? { ...row, status: 'failed', error: errMsg } : row
        )
      );
      activeBatchFileIdRef.current = '';
      const hasMore = Boolean(findNextQueuedRow(nextRows));
      if (hasMore) {
        setState((prev) => ({ ...prev, error: undefined }));
        scheduleNextBatchRow();
        return;
      }
      const prog = summarizeBatchProgress(nextRows);
      setState((prev) => ({
        ...prev,
        mode: 'error',
        error:
          prog.failedCount === 1
            ? errMsg
            : `${prog.failedCount} files failed. Use Retry to re-send them.`,
      }));
    },
    [cleanupTransport, scheduleNextBatchRow, syncBatchRows]
  );

  const sendInviteForQueueItem = useCallback(
    (q: SendQueueState) => {
      const file = q.files[q.index];
      if (!file) {
        queueRef.current = null;
        return false;
      }
      const sessionId = makeOpaqueId('dd');
      sendFileRef.current = file;
      activeSessionRef.current = sessionId;
      activePipeIdRef.current = '';
      activePeerRef.current = q.peerId;
      fallbackTriggeredRef.current = false;
      serverProgressSeenRef.current = false;

      const sent = sendDirectSignal(q.peerId, {
        kind: 'invite',
        sessionId,
        name: file.name,
        size: file.size,
        mime: file.type || 'application/octet-stream',
        batchId: q.files.length > 1 ? q.batchId : undefined,
        batchIndex: q.files.length > 1 ? q.index + 1 : undefined,
        batchTotal: q.files.length > 1 ? q.files.length : undefined,
      });
      if (!sent) {
        showToast(t('directDrop.wsDisconnected'), 'error');
        queueRef.current = null;
        return false;
      }
      if (inviteTimerRef.current !== null) {
        window.clearTimeout(inviteTimerRef.current);
        inviteTimerRef.current = null;
      }
      const timeoutMs =
        Number.isFinite(inviteTimeoutMs) && inviteTimeoutMs > 0
          ? inviteTimeoutMs
          : INVITE_ACCEPT_TIMEOUT_MS;
      inviteTimerRef.current = window.setTimeout(() => {
        inviteTimerRef.current = null;
        if (activeSessionRef.current !== sessionId) return;
        cleanupTransport();
        sendFileRef.current = null;
        queueRef.current = null;
        activeSessionRef.current = '';
        setState((prev) =>
          prev.role === 'sending' && prev.mode === 'negotiating' && prev.sessionId === sessionId
            ? {
                ...prev,
                mode: 'error',
                error: t('directDrop.inviteTimeout', { peerName: q.peerName }),
                errorLang: undefined,
              }
            : prev
        );
      }, timeoutMs);
      setState({
        role: 'sending',
        mode: 'negotiating',
        sessionId,
        peerId: q.peerId,
        peerName: q.peerName,
        filename: file.name,
        size: file.size,
        mime: file.type || 'application/octet-stream',
        transferred: 0,
        speedBps: 0,
        etaSecs: 0,
        batchId: q.files.length > 1 ? q.batchId : '',
        batchIndex: q.files.length > 1 ? q.index + 1 : 0,
        batchTotal: q.files.length > 1 ? q.files.length : 0,
        autoAccepted: false,
        isBatchSession: false,
        batchNegotiated: false,
        folderName: null,
        batchRows: [],
      });
      return true;
    },
    [cleanupTransport, inviteTimeoutMs, sendDirectSignal, showToast, t]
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
    queueTimerRef.current = window.setTimeout(() => {
      queueTimerRef.current = null;
      if (queueRef.current === nextQueue) {
        sendInviteForQueueItem(nextQueue);
      }
    }, QUEUE_ADVANCE_DELAY_MS);
    return true;
  }, [sendInviteForQueueItem]);

  const startPipeFallbackSender = useCallback(
    async (peerId: string, peerName: string, file: File, batchCtx?: PipeBatchContext) => {
      if (fallbackTriggeredRef.current) return;
      fallbackTriggeredRef.current = true;
      cleanupTransport();
      const q = queueRef.current;
      const hasLegacyBatch = Boolean(!batchCtx && q && q.files.length > 1);
      const startedAt = performance.now();
      lastUiTickRef.current = 0;
      serverProgressSeenRef.current = false;
      setState((prev) => ({
        ...prev,
        role: 'sending',
        mode: 'pipe',
        peerId,
        peerName,
        filename: file.name,
        size: file.size,
        transferred: 0,
        speedBps: 0,
        etaSecs: 0,
      }));
      const ac = new AbortController();
      pipeAbortRef.current = ac;
      try {
        await withTransferGuard(async () => {
          const offerRes = await fetch(serverUrl('/api/direct-pipe/offer'), {
            method: 'POST',
            headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({
              targetId: peerId,
              filename: file.name,
              relativePath: batchCtx?.relativePath || undefined,
              size: file.size,
              contentType: file.type || 'application/octet-stream',
              senderName: myDeviceName,
              batchId: batchCtx ? batchCtx.batchId : hasLegacyBatch ? q!.batchId : undefined,
              fileId: batchCtx?.fileId || undefined,
              batchIndex: batchCtx ? batchCtx.batchIndex : hasLegacyBatch ? q!.index + 1 : undefined,
              batchTotal: batchCtx ? batchCtx.batchTotal : hasLegacyBatch ? q!.files.length : undefined,
            }),
            signal: ac.signal,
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
          activePipeIdRef.current = pipeId;

          await new Promise<void>((resolve, reject) => {
            const xhr = new XMLHttpRequest();
            pipeXhrRef.current = xhr;
            xhr.open('POST', serverUrl(`/api/direct-pipe/${encodeURIComponent(pipeId)}/upload`), true);
            const headers = getAuthHeaders({
              'Content-Type': file.type || 'application/octet-stream',
            });
            for (const [k, v] of Object.entries(headers)) {
              xhr.setRequestHeader(k, v);
            }
            xhr.upload.onprogress = (ev) => {
              if (serverProgressSeenRef.current) return;
              const now = performance.now();
              if (now - lastUiTickRef.current < PROGRESS_THROTTLE_MS && ev.loaded < file.size) {
                return;
              }
              lastUiTickRef.current = now;
              const elapsedSec = Math.max(0.001, (now - startedAt) / 1000);
              const transferred = Math.min(file.size, ev.loaded);
              const speedBps = ev.loaded / elapsedSec;
              if (batchCtx) {
                syncBatchRows((prev) =>
                  prev.map((row) =>
                    row.fileId === batchCtx.fileId ? { ...row, transferred } : row
                  )
                );
              }
              setState((prev) => ({
                ...prev,
                transferred,
                speedBps,
                etaSecs: calcEta(file.size, transferred, speedBps),
              }));
            };
            xhr.onload = () => {
              pipeXhrRef.current = null;
              if (xhr.status >= 200 && xhr.status < 300) {
                resolve();
              } else {
                reject(
                  new LocalizedDirectDropError(
                    t('directDrop.relayStreamFailed', { status: xhr.status })
                  )
                );
              }
            };
            xhr.onerror = () => {
              pipeXhrRef.current = null;
              reject(new LocalizedDirectDropError(t('directDrop.relayNetworkError')));
            };
            xhr.onabort = () => {
              pipeXhrRef.current = null;
              reject(new Error('aborted'));
            };
            xhr.send(file);
          });
        });

        const totalSec = Math.max(0.001, (performance.now() - startedAt) / 1000);
        const finalSpeed = file.size / totalSec;
        if (batchCtx && isBatchSessionRef.current) {
          completeBatchFileSend(batchCtx.fileId, file.size, finalSpeed, 'relay');
          return;
        }
        const queuedNext = advanceSendQueue();
        setState((prev) => ({
          ...prev,
          mode: 'done',
          transferred: file.size,
          speedBps: prev.speedBps > 0 && serverProgressSeenRef.current ? prev.speedBps : finalSpeed,
          etaSecs: 0,
        }));
        if (!queuedNext) {
          showToast(
            hasLegacyBatch
              ? t('directDrop.sentFilesRelay', { count: q!.files.length })
              : t('directDrop.sentFileRelay', { filename: file.name }),
            'success'
          );
        }
      } catch (err) {
        if (ac.signal.aborted || (err instanceof Error && err.message === 'aborted')) return;
        const isLocalized = err instanceof LocalizedDirectDropError;
        const hasRawMessage = !isLocalized && err instanceof Error && err.message.trim().length > 0;
        const msg = isLocalized
          ? err.message
          : hasRawMessage
            ? err.message
            : t('directDrop.transferFailed');
        const errorLang = hasRawMessage ? getDeferredEnglishLang(locale) : undefined;
        if (batchCtx && isBatchSessionRef.current) {
          failBatchFileSend(batchCtx.fileId, msg);
          return;
        }
        queueRef.current = null;
        setState((prev) => ({ ...prev, mode: 'error', error: msg, errorLang }));
      }
    },
    [
      advanceSendQueue,
      cleanupTransport,
      completeBatchFileSend,
      failBatchFileSend,
      locale,
      myDeviceName,
      showToast,
      syncBatchRows,
      t,
    ]
  );

  const streamFileOverDataChannel = useCallback(
    async (pc: RTCPeerConnection, dc: RTCDataChannel, file: File, batchCtx?: PipeBatchContext) => {
      const sctpMax = pc.sctp?.maxMessageSize ?? DEFAULT_CHUNK_BYTES;
      const chunkBytes = sctpMax >= MAX_CHUNK_BYTES ? MAX_CHUNK_BYTES : DEFAULT_CHUNK_BYTES;
      const startedAt = performance.now();
      lastUiTickRef.current = 0;

      dc.bufferedAmountLowThreshold = LOW_WATER_BYTES;
      dc.send(
        JSON.stringify({
          kind: 'meta',
          name: file.name,
          relativePath: batchCtx?.relativePath || undefined,
          fileId: batchCtx?.fileId || undefined,
          size: file.size,
          mime: file.type || 'application/octet-stream',
        })
      );

      let offset = 0;
      while (offset < file.size) {
        const slabEnd = Math.min(file.size, offset + READ_SLAB_BYTES);
        const slab = new Uint8Array(await file.slice(offset, slabEnd).arrayBuffer());
        for (let pos = 0; pos < slab.byteLength; pos += chunkBytes) {
          if (dc.readyState !== 'open') {
            throw new LocalizedDirectDropError(t('directDrop.p2pChannelClosed'));
          }
          if (dc.bufferedAmount > HIGH_WATER_BYTES) {
            await new Promise<void>((resolve) => {
              const onLow = () => {
                dc.removeEventListener('bufferedamountlow', onLow);
                resolve();
              };
              dc.addEventListener('bufferedamountlow', onLow);
            });
          }
          const sliceEnd = Math.min(slab.byteLength, pos + chunkBytes);
          dc.send(slab.subarray(pos, sliceEnd));
          offset += sliceEnd - pos;

          const now = performance.now();
          if (now - lastUiTickRef.current >= PROGRESS_THROTTLE_MS || offset >= file.size) {
            lastUiTickRef.current = now;
            const elapsedSec = Math.max(0.001, (now - startedAt) / 1000);
            const curOffset = offset;
            const speedBps = curOffset / elapsedSec;
            if (batchCtx) {
              syncBatchRows((prev) =>
                prev.map((row) =>
                  row.fileId === batchCtx.fileId ? { ...row, transferred: curOffset } : row
                )
              );
            }
            setState((prev) => ({
              ...prev,
              transferred: curOffset,
              speedBps,
              etaSecs: calcEta(file.size, curOffset, speedBps),
            }));
          }
        }
      }

      dc.send(JSON.stringify({ kind: 'eof', fileId: batchCtx?.fileId || undefined }));
      const totalSec = Math.max(0.001, (performance.now() - startedAt) / 1000);
      const speedBps = file.size / totalSec;
      if (batchCtx && isBatchSessionRef.current) {
        completeBatchFileSend(batchCtx.fileId, file.size, speedBps, 'p2p');
        return;
      }
      const q = queueRef.current;
      const queuedNext = advanceSendQueue();
      setState((prev) => ({
        ...prev,
        mode: 'done',
        transferred: file.size,
        speedBps,
        etaSecs: 0,
      }));
      if (!queuedNext) {
        showToast(
          q && q.files.length > 1
            ? t('directDrop.sentFilesP2p', { count: q.files.length })
            : t('directDrop.sentFileP2p', { filename: file.name }),
          'success'
        );
      }
    },
    [advanceSendQueue, completeBatchFileSend, showToast, syncBatchRows, t]
  );

  const beginSenderWebRTC = useCallback(
    async (
      sessionId: string,
      peerId: string,
      peerName: string,
      file: File,
      batchCtx?: PipeBatchContext
    ) => {
      if (typeof RTCPeerConnection === 'undefined') {
        void startPipeFallbackSender(peerId, peerName, file, batchCtx);
        return;
      }
      cleanupTransport();
      fallbackTriggeredRef.current = false;
      const pc = new RTCPeerConnection({ iceServers: [] });
      pcRef.current = pc;
      const dc = pc.createDataChannel('airbridge-direct', { ordered: true });
      dc.binaryType = 'arraybuffer';
      dcRef.current = dc;

      fallbackTimerRef.current = window.setTimeout(() => {
        if (dc.readyState !== 'open') {
          void startPipeFallbackSender(peerId, peerName, file, batchCtx);
        }
      }, RTC_CONNECT_TIMEOUT_MS);

      pc.onicecandidate = (ev) => {
        if (ev.candidate) {
          sendDirectSignal(peerId, {
            kind: 'ice',
            sessionId,
            candidate: ev.candidate.toJSON(),
          });
        }
      };
      pc.oniceconnectionstatechange = () => {
        if (pc.iceConnectionState === 'failed') {
          void startPipeFallbackSender(peerId, peerName, file, batchCtx);
        }
      };
      dc.onopen = () => {
        if (fallbackTimerRef.current !== null) {
          window.clearTimeout(fallbackTimerRef.current);
          fallbackTimerRef.current = null;
        }
        setState((prev) => ({ ...prev, mode: 'p2p', transferred: 0, speedBps: 0, etaSecs: 0 }));
        void withTransferGuard(() => streamFileOverDataChannel(pc, dc, file, batchCtx)).catch(() => {
          void startPipeFallbackSender(peerId, peerName, file, batchCtx);
        });
      };

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      sendDirectSignal(peerId, {
        kind: 'rtc_offer',
        sessionId,
        sdp: offer,
      });
    },
    [cleanupTransport, sendDirectSignal, startPipeFallbackSender, streamFileOverDataChannel]
  );

  const sendNextBatchRow = useCallback(() => {
    const meta = batchMetaRef.current;
    if (!meta || !isBatchSessionRef.current) return false;
    const nextRow = findNextQueuedRow(batchRowsRef.current);
    if (!nextRow || !nextRow.file) {
      const prog = summarizeBatchProgress(batchRowsRef.current);
      if (prog.failedCount > 0) {
        setState((prev) => ({
          ...prev,
          mode: 'error',
          error: `${prog.failedCount} ${prog.failedCount === 1 ? 'file' : 'files'} failed. Retry failed items below.`,
        }));
      } else {
        setState((prev) => ({ ...prev, mode: 'done', error: undefined }));
      }
      return false;
    }

    const activeRows = batchRowsRef.current.filter((r) => r.status !== 'skipped');
    const batchIndex = Math.max(1, activeRows.findIndex((r) => r.fileId === nextRow.fileId) + 1);
    const batchTotal = Math.max(1, activeRows.length);
    const sessionId = makeOpaqueId('dd');
    const batchCtx: PipeBatchContext = {
      batchId: meta.batchId,
      fileId: nextRow.fileId,
      relativePath: nextRow.relativePath,
      batchIndex,
      batchTotal,
    };

    activeBatchFileIdRef.current = nextRow.fileId;
    sendFileRef.current = nextRow.file;
    activeSessionRef.current = sessionId;
    activePipeIdRef.current = '';
    activePeerRef.current = meta.peerId;
    fallbackTriggeredRef.current = false;
    serverProgressSeenRef.current = false;

    syncBatchRows((prev) =>
      prev.map((row) =>
        row.fileId === nextRow.fileId
          ? { ...row, status: 'sending', transferred: 0, error: undefined }
          : row
      )
    );

    setState((prev) => ({
      ...prev,
      role: 'sending',
      mode: meta.receiverIsMobile || nextRow.size >= PIPE_DIRECT_MIN_BYTES ? 'pipe' : 'negotiating',
      sessionId,
      filename: nextRow.name,
      size: nextRow.size,
      mime: nextRow.mime,
      transferred: 0,
      speedBps: 0,
      etaSecs: 0,
      batchIndex,
      batchTotal,
      error: undefined,
    }));

    if (meta.negotiated && (meta.receiverIsMobile || nextRow.size >= PIPE_DIRECT_MIN_BYTES)) {
      void startPipeFallbackSender(meta.peerId, meta.peerName, nextRow.file, batchCtx);
      return true;
    }

    const sent = sendDirectSignal(meta.peerId, {
      kind: 'invite',
      sessionId,
      name: nextRow.name,
      relativePath: nextRow.relativePath,
      fileId: nextRow.fileId,
      size: nextRow.size,
      mime: nextRow.mime,
      batchId: meta.batchId,
      batchIndex,
      batchTotal,
    });
    if (!sent) {
      failBatchFileSend(nextRow.fileId, 'WebSocket disconnected');
      return false;
    }
    return true;
  }, [failBatchFileSend, sendDirectSignal, startPipeFallbackSender, syncBatchRows]);

  useEffect(() => {
    sendNextBatchRowRef.current = sendNextBatchRow;
  }, [sendNextBatchRow]);

  const startBatchSend = useCallback(
    (peerId: string, peerName: string, items: DirectBatchComposerItem[]) => {
      const validItems = items.filter((item) => Boolean(item?.file));
      if (validItems.length === 0) return;

      cleanupTransport();
      const batchId = makeOpaqueId('batch');
      const sessionId = makeOpaqueId('dd');
      const { rows, folderName, totalSize } = buildBatchRowsFromComposerItems(validItems);

      isBatchSessionRef.current = true;
      batchRowsRef.current = rows;
      batchMetaRef.current = {
        batchId,
        sessionId,
        peerId,
        peerName,
        folderName,
        negotiated: false,
        receiverIsMobile: false,
        legacyFallback: false,
      };
      activeBatchFileIdRef.current = '';
      activeSessionRef.current = sessionId;
      activePeerRef.current = peerId;
      activePipeIdRef.current = '';
      fallbackTriggeredRef.current = false;

      const sent = sendDirectSignal(peerId, {
        kind: 'batch_offer',
        batchId,
        sessionId,
        folderName: folderName || undefined,
        files: toBatchManifest(rows),
        totalSize,
      });
      if (!sent) {
        showToast(t('directDrop.wsDisconnected'), 'error');
        resetAll();
        return;
      }

      setState({
        role: 'sending',
        mode: 'negotiating',
        sessionId,
        peerId,
        peerName,
        filename: rows[0]?.name || 'batch',
        size: totalSize,
        mime: rows[0]?.mime || 'application/octet-stream',
        transferred: 0,
        speedBps: 0,
        etaSecs: 0,
        batchId,
        batchIndex: 0,
        batchTotal: rows.length,
        autoAccepted: false,
        isBatchSession: true,
        batchNegotiated: false,
        folderName,
        batchRows: rows,
      });

      // Backward compatibility: if an older peer does not send batch_ack / batch_accept / batch_decline,
      // automatically fall back to legacy single-file invite signals.
      batchAckTimerRef.current = window.setTimeout(() => {
        batchAckTimerRef.current = null;
        const meta = batchMetaRef.current;
        if (!meta || meta.batchId !== batchId || meta.negotiated) return;
        meta.legacyFallback = true;
        sendNextBatchRowRef.current();
      }, BATCH_OFFER_ACK_TIMEOUT_MS);
    },
    [cleanupTransport, resetAll, sendDirectSignal, showToast, t]
  );

  const attachReceiverChannel = useCallback(
    (dc: RTCDataChannel) => {
      dc.binaryType = 'arraybuffer';
      dcRef.current = dc;
      recvChunksRef.current = [];
      recvBytesRef.current = 0;
      lastUiTickRef.current = 0;
      dc.onopen = () => {
        recvStartRef.current = performance.now();
        setState((prev) => ({
          ...prev,
          role: 'receiving',
          mode: 'p2p',
          transferred: 0,
          speedBps: 0,
          etaSecs: 0,
        }));
      };
      dc.onmessage = (ev) => {
        if (typeof ev.data === 'string') {
          try {
            const msg = JSON.parse(ev.data) as {
              kind?: string;
              name?: string;
              size?: number;
              mime?: string;
              fileId?: string;
            };
            if (msg.kind === 'meta') {
              recvStartRef.current = performance.now();
              const targetFileId = msg.fileId || activeBatchFileIdRef.current || undefined;
              recvMetaRef.current = {
                name: msg.name || 'download.bin',
                size: msg.size || 0,
                mime: msg.mime || 'application/octet-stream',
                fileId: targetFileId,
              };
              if (targetFileId && isBatchSessionRef.current) {
                activeBatchFileIdRef.current = targetFileId;
                syncBatchRows((prev) =>
                  prev.map((row) =>
                    row.fileId === targetFileId
                      ? { ...row, status: 'receiving', transferred: 0 }
                      : row
                  )
                );
              }
              setState((prev) => ({
                ...prev,
                filename: recvMetaRef.current.name,
                size: recvMetaRef.current.size,
                mime: recvMetaRef.current.mime,
                transferred: 0,
                speedBps: 0,
                etaSecs: 0,
              }));
            } else if (msg.kind === 'eof') {
              const totalSec = Math.max(0.001, (performance.now() - recvStartRef.current) / 1000);
              const blob = new Blob(recvChunksRef.current, { type: recvMetaRef.current.mime });
              triggerDownload(blob, recvMetaRef.current.name);
              const finishedFileId = msg.fileId || recvMetaRef.current.fileId;
              if (finishedFileId && isBatchSessionRef.current) {
                const nextRows = syncBatchRows((prev) =>
                  prev.map((row) =>
                    row.fileId === finishedFileId
                      ? { ...row, status: 'done', transferred: row.size }
                      : row
                  )
                );
                const prog = summarizeBatchProgress(nextRows);
                const allComplete = prog.queuedCount === 0 && prog.activeCount === 0;
                setState((prev) => ({
                  ...prev,
                  mode: allComplete ? (prog.failedCount > 0 ? 'error' : 'done') : 'p2p',
                  transferred: recvMetaRef.current.size,
                  speedBps: recvMetaRef.current.size / totalSec,
                  etaSecs: 0,
                }));
                if (allComplete) {
                  showToast(
                    prog.doneCount > 1
                      ? t('directDrop.receivedFilesP2p', { count: prog.doneCount })
                      : t('directDrop.receivedFileP2p', { filename: recvMetaRef.current.name }),
                    'success'
                  );
                }
              } else {
                setState((prev) => ({
                  ...prev,
                  mode: 'done',
                  transferred: recvMetaRef.current.size,
                  speedBps: recvMetaRef.current.size / totalSec,
                  etaSecs: 0,
                }));
                showToast(
                  t('directDrop.receivedFileP2p', { filename: recvMetaRef.current.name }),
                  'success'
                );
              }
              cleanupTransport();
            }
          } catch {
            // ignore malformed control frames
          }
          return;
        }
        if (ev.data instanceof ArrayBuffer) {
          recvChunksRef.current.push(ev.data);
          recvBytesRef.current += ev.data.byteLength;
          const now = performance.now();
          if (now - lastUiTickRef.current >= PROGRESS_THROTTLE_MS) {
            lastUiTickRef.current = now;
            const total = recvBytesRef.current;
            const elapsedSec = Math.max(0.001, (now - recvStartRef.current) / 1000);
            const speedBps = total / elapsedSec;
            if (recvMetaRef.current.fileId && isBatchSessionRef.current) {
              const targetFileId = recvMetaRef.current.fileId;
              syncBatchRows((prev) =>
                prev.map((row) =>
                  row.fileId === targetFileId ? { ...row, transferred: total } : row
                )
              );
            }
            setState((prev) => ({
              ...prev,
              transferred: total,
              speedBps,
              etaSecs: calcEta(recvMetaRef.current.size, total, speedBps),
            }));
          }
        }
      };
    },
    [cleanupTransport, showToast, syncBatchRows, t]
  );

  useEffect(() => {
    roleRef.current = state.role;
  }, [state.role]);

  useEffect(() => {
    if (!composerRequest || composerRequest.nonce === lastHandledComposerNonceRef.current) {
      return;
    }
    lastHandledComposerNonceRef.current = composerRequest.nonce;
    const req = composerRequest;
    window.queueMicrotask(() => {
      cleanupTransport();
      isBatchSessionRef.current = false;
      batchRowsRef.current = [];
      batchMetaRef.current = null;
      setComposerItems(req.items);
      setDeliveryMode('direct');
      setIsComposerDragOver(false);
      setState({
        ...INITIAL_STATE,
        role: 'composing',
        peerId: req.peerId,
        peerName: req.peerName,
      });
      onClearComposerRequest?.();
    });
  }, [cleanupTransport, composerRequest, onClearComposerRequest]);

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
    const items: DirectBatchComposerItem[] = files.map((file) => ({
      file,
      relativePath:
        (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name,
    }));
    window.queueMicrotask(() => {
      startBatchSend(pendingSend.peerId, pendingSend.peerName, items);
      onClearPendingSend();
    });
  }, [onClearPendingSend, pendingSend, startBatchSend]);

  useEffect(() => {
    const onDirectEvent = (e: Event) => {
      const data = (e as CustomEvent<Record<string, unknown>>).detail;
      if (!data || typeof data !== 'object') return;
      const type = String(data.type || '');

      if (type === 'direct_signal_error') {
        if (isBatchSessionRef.current && activeBatchFileIdRef.current) {
          failBatchFileSend(activeBatchFileIdRef.current, t('directDrop.peerOffline'));
          return;
        }
        cleanupTransport();
        sendFileRef.current = null;
        queueRef.current = null;
        activeSessionRef.current = '';
        setState((prev) =>
          prev.role === 'idle'
            ? prev
            : { ...prev, mode: 'error', error: t('directDrop.peerOffline'), errorLang: undefined }
        );
        return;
      }

      if (type === 'direct_pipe_progress') {
        const pipeId = String(data.pipeId || '');
        if (!pipeId || pipeId !== activePipeIdRef.current) return;
        serverProgressSeenRef.current = true;
        const transferred = Number(data.transferred) || 0;
        const total = Number(data.total) || 0;
        const speedBps = Number(data.speedBps) || 0;
        const etaSecs = Number(data.etaSecs) || calcEta(total, transferred, speedBps);
        const fileId = typeof data.fileId === 'string' ? data.fileId : activeBatchFileIdRef.current;
        if (isBatchSessionRef.current && fileId) {
          syncBatchRows((prev) =>
            prev.map((row) => (row.fileId === fileId ? { ...row, transferred } : row))
          );
        }
        setState((prev) => ({
          ...prev,
          mode: prev.mode === 'done' ? 'done' : 'pipe',
          size: total > 0 ? total : prev.size,
          transferred,
          speedBps,
          etaSecs,
        }));
        return;
      }

      if (type === 'direct_pipe_done') {
        const pipeId = String(data.pipeId || '');
        if (!pipeId || pipeId !== activePipeIdRef.current) return;
        const transferred = Number(data.transferred) || 0;
        const total = Number(data.total) || 0;
        const speedBps = Number(data.speedBps) || 0;
        const fileId = typeof data.fileId === 'string' ? data.fileId : activeBatchFileIdRef.current;
        if (isBatchSessionRef.current && roleRef.current === 'receiving' && fileId) {
          const nextRows = syncBatchRows((prev) =>
            prev.map((row) =>
              row.fileId === fileId ? { ...row, status: 'done', transferred: row.size } : row
            )
          );
          const prog = summarizeBatchProgress(nextRows);
          const allDone = prog.queuedCount === 0 && prog.activeCount === 0;
          setState((prev) => ({
            ...prev,
            mode: allDone ? (prog.failedCount > 0 ? 'error' : 'done') : 'pipe',
            size: total > 0 ? total : prev.size,
            transferred: total > 0 ? total : transferred,
            speedBps: speedBps > 0 ? speedBps : prev.speedBps,
            etaSecs: 0,
          }));
          return;
        }
        setState((prev) => ({
          ...prev,
          mode: 'done',
          size: total > 0 ? total : prev.size,
          transferred: total > 0 ? total : transferred,
          speedBps: speedBps > 0 ? speedBps : prev.speedBps,
          etaSecs: 0,
        }));
        return;
      }

      if (type === 'direct_pipe_error') {
        const pipeId = String(data.pipeId || '');
        if (!pipeId || pipeId !== activePipeIdRef.current) return;
        const errMsg = String(data.error || 'Transfer interrupted');
        const fileId = typeof data.fileId === 'string' ? data.fileId : activeBatchFileIdRef.current;
        if (isBatchSessionRef.current && fileId) {
          if (roleRef.current === 'sending') {
            failBatchFileSend(fileId, errMsg);
          } else {
            syncBatchRows((prev) =>
              prev.map((row) => (row.fileId === fileId ? { ...row, status: 'failed', error: errMsg } : row))
            );
            setState((prev) => ({ ...prev, mode: 'error', error: errMsg }));
          }
          return;
        }
        queueRef.current = null;
        const rawError = typeof data.error === 'string' ? data.error.trim() : '';
        setState((prev) => ({
          ...prev,
          mode: 'error',
          error: rawError || t('directDrop.transferInterrupted'),
          errorLang: rawError ? getDeferredEnglishLang(locale) : undefined,
        }));
        return;
      }

      if (type === 'direct_pipe_offer') {
        const offer = data.offer as DirectPipeOffer | undefined;
        const downloadToken = typeof data.downloadToken === 'string' ? data.downloadToken : undefined;
        if (!offer?.pipeId) return;
        activePipeIdRef.current = offer.pipeId;
        const batchMatches = Boolean(offer.batchId && offer.batchId === acceptedBatchIdRef.current);
        const trusted = isAutoAcceptPeer(offer.senderId);
        const senderName = offer.senderName || t('directDrop.lanDevice');

        if (batchMatches && isBatchSessionRef.current && offer.fileId) {
          activeBatchFileIdRef.current = offer.fileId;
          syncBatchRows((prev) =>
            prev.map((row) =>
              row.fileId === offer.fileId
                ? { ...row, status: 'receiving', transferred: 0, error: undefined }
                : row
            )
          );
          startNativePipeDownload(offer, downloadToken);
          setState((prev) => ({
            ...prev,
            role: 'receiving',
            mode: 'pipe',
            sessionId: offer.pipeId,
            filename: offer.filename,
            size: offer.size,
            mime: offer.contentType || 'application/octet-stream',
            transferred: 0,
            speedBps: 0,
            etaSecs: 0,
            batchIndex: offer.batchIndex || prev.batchIndex,
            batchTotal: offer.batchTotal || prev.batchTotal,
            pipeOffer: offer,
            downloadToken,
          }));
          return;
        }

        // Legacy single-file direct_pipe_offer handling
        // Auto-start native download if receiver already accepted this sender's invite, batch, or trusted this peer.
        if (
          (activePeerRef.current === offer.senderId && roleRef.current === 'receiving') ||
          batchMatches ||
          trusted
        ) {
          startNativePipeDownload(offer, downloadToken);
          if (trusted && roleRef.current !== 'receiving') {
            showToast(
              t('directDrop.autoAcceptingToast', { filename: offer.filename, peerName: senderName }),
              'info'
            );
          } else {
            showToast(t('directDrop.downloadingToDevice', { filename: offer.filename }), 'info');
          }
          isBatchSessionRef.current = false;
          batchRowsRef.current = [];
          setState({
            role: 'receiving',
            mode: 'pipe',
            sessionId: offer.pipeId,
            peerId: offer.senderId,
            peerName: senderName,
            filename: offer.filename,
            size: offer.size,
            mime: offer.contentType || 'application/octet-stream',
            transferred: 0,
            speedBps: 0,
            etaSecs: 0,
            batchId: offer.batchId || '',
            batchIndex: offer.batchIndex || 0,
            batchTotal: offer.batchTotal || 0,
            autoAccepted: trusted,
            isBatchSession: false,
            batchNegotiated: false,
            folderName: null,
            batchRows: [],
            pipeOffer: offer,
            downloadToken,
          });
          return;
        }
        setAlwaysAcceptChecked(false);
        isBatchSessionRef.current = false;
        batchRowsRef.current = [];
        setState({
          role: 'incoming',
          mode: 'pipe',
          sessionId: offer.pipeId,
          peerId: offer.senderId,
          peerName: senderName,
          filename: offer.filename,
          size: offer.size,
          mime: offer.contentType || 'application/octet-stream',
          transferred: 0,
          speedBps: 0,
          etaSecs: 0,
          batchId: offer.batchId || '',
          batchIndex: offer.batchIndex || 0,
          batchTotal: offer.batchTotal || 0,
          autoAccepted: false,
          isBatchSession: false,
          batchNegotiated: false,
          folderName: null,
          batchRows: [],
          pipeOffer: offer,
          downloadToken,
        });
        return;
      }

      if (type === 'direct_pipe_declined') {
        const fileId = typeof data.fileId === 'string' ? data.fileId : activeBatchFileIdRef.current;
        if (isBatchSessionRef.current && fileId) {
          failBatchFileSend(fileId, 'Receiver declined this file');
          return;
        }
        cleanupTransport();
        queueRef.current = null;
        setState((prev) => ({
          ...prev,
          mode: 'error',
          error: t('directDrop.receiverDeclined'),
          errorLang: undefined,
        }));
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

        isBatchSessionRef.current = true;
        activeSessionRef.current = sessionId;
        activePeerRef.current = fromId;
        activePipeIdRef.current = '';
        activeBatchFileIdRef.current = '';

        if (trusted) {
          const allIds = built.rows.map((r) => r.fileId);
          const acceptedRows = applyAcceptedFileIds(built.rows, allIds);
          batchRowsRef.current = acceptedRows;
          acceptedBatchIdRef.current = batchId;
          acceptedFileIdsRef.current = new Set(allIds);
          setState({
            role: 'receiving',
            mode: 'negotiating',
            sessionId,
            peerId: fromId,
            peerName: fromName,
            filename: acceptedRows[0]?.name || 'batch',
            size: built.totalSize,
            mime: acceptedRows[0]?.mime || 'application/octet-stream',
            transferred: 0,
            speedBps: 0,
            etaSecs: 0,
            batchId,
            batchIndex: 0,
            batchTotal: acceptedRows.length,
            autoAccepted: true,
            isBatchSession: true,
            batchNegotiated: true,
            folderName,
            batchRows: acceptedRows,
          });
          sendDirectSignal(fromId, {
            kind: 'batch_accept',
            batchId,
            sessionId,
            acceptedFileIds: allIds,
            mobile: isMobileBrowser(),
          });
          showToast(
            t('directDrop.autoAcceptingBatchToast', { count: acceptedRows.length, peerName: fromName }),
            'info'
          );
          return;
        }

        batchRowsRef.current = built.rows;
        setAlwaysAcceptChecked(false);
        setState({
          role: 'incoming',
          mode: 'negotiating',
          sessionId,
          peerId: fromId,
          peerName: fromName,
          filename: built.rows[0]?.name || 'batch',
          size: built.totalSize,
          mime: built.rows[0]?.mime || 'application/octet-stream',
          transferred: 0,
          speedBps: 0,
          etaSecs: 0,
          batchId,
          batchIndex: 0,
          batchTotal: built.rows.length,
          autoAccepted: false,
          isBatchSession: true,
          batchNegotiated: true,
          folderName,
          batchRows: built.rows,
        });
        return;
      }

      if (kind === 'batch_ack') {
        const batchId = String(sig.batchId || '');
        if (batchMetaRef.current && batchMetaRef.current.batchId === batchId) {
          batchMetaRef.current.negotiated = true;
          if (batchAckTimerRef.current !== null) {
            window.clearTimeout(batchAckTimerRef.current);
            batchAckTimerRef.current = null;
          }
          setState((prev) => ({ ...prev, batchNegotiated: true }));
        }
        return;
      }

      if (kind === 'batch_accept') {
        const batchId = String(sig.batchId || '');
        const meta = batchMetaRef.current;
        if (!meta || meta.batchId !== batchId) return;
        if (batchAckTimerRef.current !== null) {
          window.clearTimeout(batchAckTimerRef.current);
          batchAckTimerRef.current = null;
        }
        meta.negotiated = true;
        meta.receiverIsMobile = Boolean(sig.mobile);
        setState((prev) => ({ ...prev, batchNegotiated: true }));
        const acceptedIds = Array.isArray(sig.acceptedFileIds)
          ? sig.acceptedFileIds.map((id) => String(id))
          : [];
        const updatedRows = syncBatchRows((prev) => applyAcceptedFileIds(prev, acceptedIds));
        if (acceptedIds.length === 0) {
          setState((prev) => ({
            ...prev,
            mode: 'done',
            error: undefined,
            batchRows: updatedRows,
          }));
          showToast(t('directDrop.peerSkippedAllFiles', { peerName: fromName }), 'info');
          return;
        }
        sendNextBatchRowRef.current();
        return;
      }

      if (kind === 'batch_decline') {
        const batchId = String(sig.batchId || '');
        const meta = batchMetaRef.current;
        if (!meta || meta.batchId !== batchId) return;
        cleanupTransport();
        syncBatchRows((prev) =>
          prev.map((row) =>
            row.status === 'done' || row.status === 'skipped'
              ? row
              : { ...row, status: 'failed', error: `${fromName} declined` }
          )
        );
        setState((prev) => ({
          ...prev,
          mode: 'error',
          error: `${fromName} declined the batch transfer`,
        }));
        return;
      }

      if (kind === 'invite') {
        activeSessionRef.current = sessionId;
        activePeerRef.current = fromId;
        activePipeIdRef.current = '';
        const batchId = typeof sig.batchId === 'string' ? sig.batchId : '';
        const fileId = typeof sig.fileId === 'string' ? sig.fileId : '';
        const batchIndex = Number(sig.batchIndex) || 0;
        const batchTotal = Number(sig.batchTotal) || 0;
        const filename = String(sig.name || 'transfer.bin');
        const size = Number(sig.size) || 0;
        const mime = String(sig.mime || 'application/octet-stream');
        const trusted = isAutoAcceptPeer(fromId);
        const batchMatches = Boolean(batchId && batchId === acceptedBatchIdRef.current);

        if (batchMatches && isBatchSessionRef.current && fileId) {
          if (acceptedFileIdsRef.current.size > 0 && !acceptedFileIdsRef.current.has(fileId)) {
            sendDirectSignal(fromId, { kind: 'decline', sessionId, fileId });
            return;
          }
          activeBatchFileIdRef.current = fileId;
          syncBatchRows((prev) =>
            prev.map((row) =>
              row.fileId === fileId
                ? { ...row, status: 'receiving', transferred: 0, error: undefined }
                : row
            )
          );
          setState((prev) => ({
            ...prev,
            role: 'receiving',
            mode: 'negotiating',
            sessionId,
            filename,
            size,
            mime,
            transferred: 0,
            speedBps: 0,
            etaSecs: 0,
            batchIndex,
            batchTotal,
          }));
          sendDirectSignal(fromId, {
            kind: 'accept',
            sessionId,
            fileId,
            mobile: isMobileBrowser(),
          });
          return;
        }

        if (trusted || batchMatches) {
          isBatchSessionRef.current = false;
          batchRowsRef.current = [];
          setState({
            role: 'receiving',
            mode: 'negotiating',
            sessionId,
            peerId: fromId,
            peerName: fromName,
            filename,
            size,
            mime,
            transferred: 0,
            speedBps: 0,
            etaSecs: 0,
            batchId,
            batchIndex,
            batchTotal,
            autoAccepted: trusted,
            isBatchSession: false,
            batchNegotiated: false,
            folderName: null,
            batchRows: [],
          });
          sendDirectSignal(fromId, {
            kind: 'accept',
            sessionId,
            mobile: isMobileBrowser(),
          });
          if (trusted) {
            showToast(t('directDrop.autoAcceptingToast', { filename, peerName: fromName }), 'info');
          }
          return;
        }

        setAlwaysAcceptChecked(false);
        isBatchSessionRef.current = false;
        batchRowsRef.current = [];
        setState({
          role: 'incoming',
          mode: 'negotiating',
          sessionId,
          peerId: fromId,
          peerName: fromName,
          filename,
          size,
          mime,
          transferred: 0,
          speedBps: 0,
          etaSecs: 0,
          batchId,
          batchIndex,
          batchTotal,
          autoAccepted: false,
          isBatchSession: false,
          batchNegotiated: false,
          folderName: null,
          batchRows: [],
        });
        return;
      }

      if (kind === 'decline' && sessionId === activeSessionRef.current) {
        if (isBatchSessionRef.current && activeBatchFileIdRef.current) {
          failBatchFileSend(activeBatchFileIdRef.current, `${fromName} declined`);
          return;
        }
        cleanupTransport();
        queueRef.current = null;
        setState((prev) => ({
          ...prev,
          mode: 'error',
          error: t('directDrop.peerDeclined', { peerName: fromName }),
          errorLang: undefined,
        }));
        return;
      }

      if (kind === 'accept' && sessionId === activeSessionRef.current && sendFileRef.current) {
        if (inviteTimerRef.current !== null) {
          window.clearTimeout(inviteTimerRef.current);
          inviteTimerRef.current = null;
        }
        const file = sendFileRef.current;
        const receiverIsMobile = Boolean(sig.mobile);
        let batchCtx: PipeBatchContext | undefined;
        if (isBatchSessionRef.current && batchMetaRef.current && activeBatchFileIdRef.current) {
          const row = batchRowsRef.current.find((r) => r.fileId === activeBatchFileIdRef.current);
          const activeRows = batchRowsRef.current.filter((r) => r.status !== 'skipped');
          if (row) {
            batchCtx = {
              batchId: batchMetaRef.current.batchId,
              fileId: row.fileId,
              relativePath: row.relativePath,
              batchIndex: Math.max(1, activeRows.findIndex((r) => r.fileId === row.fileId) + 1),
              batchTotal: Math.max(1, activeRows.length),
            };
          }
        }
        if (receiverIsMobile || file.size >= PIPE_DIRECT_MIN_BYTES) {
          void startPipeFallbackSender(fromId, fromName, file, batchCtx);
        } else {
          void beginSenderWebRTC(sessionId, fromId, fromName, file, batchCtx);
        }
        return;
      }

      if (kind === 'rtc_offer' && sessionId === activeSessionRef.current) {
        const sdp = sig.sdp as RTCSessionDescriptionInit | undefined;
        if (!sdp || typeof RTCPeerConnection === 'undefined') return;
        const pc = new RTCPeerConnection({ iceServers: [] });
        pcRef.current = pc;
        pc.onicecandidate = (ev) => {
          if (ev.candidate) {
            sendDirectSignal(fromId, { kind: 'ice', sessionId, candidate: ev.candidate.toJSON() });
          }
        };
        pc.ondatachannel = (ev) => attachReceiverChannel(ev.channel);
        void pc
          .setRemoteDescription(sdp)
          .then(() => pc.createAnswer())
          .then(async (ans) => {
            await pc.setLocalDescription(ans);
            sendDirectSignal(fromId, { kind: 'rtc_answer', sessionId, sdp: ans });
          });
        return;
      }

      if (kind === 'rtc_answer' && sessionId === activeSessionRef.current) {
        const sdp = sig.sdp as RTCSessionDescriptionInit | undefined;
        if (sdp && pcRef.current) {
          void pcRef.current.setRemoteDescription(sdp);
        }
        return;
      }

      if (kind === 'ice' && sessionId === activeSessionRef.current) {
        const cand = sig.candidate as RTCIceCandidateInit | undefined;
        if (cand && pcRef.current) {
          void pcRef.current.addIceCandidate(cand).catch(() => {});
        }
      }
    };

    window.addEventListener('airbridge_direct_event', onDirectEvent);
    return () => window.removeEventListener('airbridge_direct_event', onDirectEvent);
  }, [
    attachReceiverChannel,
    beginSenderWebRTC,
    cleanupTransport,
    failBatchFileSend,
    locale,
    sendDirectSignal,
    showToast,
    startPipeFallbackSender,
    syncBatchRows,
    t,
  ]);

  useEffect(() => () => cleanupTransport(), [cleanupTransport]);

  const handleAcceptIncoming = useCallback(() => {
    if (alwaysAcceptChecked && state.peerId) {
      setAutoAcceptPeer(state.peerId, state.peerName, true);
      showToast(t('directDrop.alwaysAcceptingToast', { peerName: state.peerName }), 'success');
    }
    if (state.isBatchSession && state.batchRows.length > 0) {
      const selectedIds = state.batchRows.filter((r) => r.selected).map((r) => r.fileId);
      if (selectedIds.length === 0) return;
      acceptedBatchIdRef.current = state.batchId;
      acceptedFileIdsRef.current = new Set(selectedIds);
      const nextRows = syncBatchRows((prev) => applyAcceptedFileIds(prev, selectedIds));
      setState((prev) => ({
        ...prev,
        role: 'receiving',
        mode: 'negotiating',
        autoAccepted: alwaysAcceptChecked,
        batchRows: nextRows,
      }));
      sendDirectSignal(state.peerId, {
        kind: 'batch_accept',
        batchId: state.batchId,
        sessionId: state.sessionId,
        acceptedFileIds: selectedIds,
        mobile: isMobileBrowser(),
      });
      return;
    }

    if (state.batchId) {
      acceptedBatchIdRef.current = state.batchId;
    }
    if (state.pipeOffer) {
      activePipeIdRef.current = state.pipeOffer.pipeId;
      startNativePipeDownload(state.pipeOffer, state.downloadToken);
      setState((prev) => ({
        ...prev,
        role: 'receiving',
        mode: 'pipe',
        transferred: 0,
        speedBps: 0,
        etaSecs: 0,
        autoAccepted: alwaysAcceptChecked,
      }));
      return;
    }
    setState((prev) => ({
      ...prev,
      role: 'receiving',
      mode: 'negotiating',
      autoAccepted: alwaysAcceptChecked,
    }));
    sendDirectSignal(state.peerId, {
      kind: 'accept',
      sessionId: state.sessionId,
      mobile: isMobileBrowser(),
    });
  }, [alwaysAcceptChecked, sendDirectSignal, showToast, state, syncBatchRows, t]);

  const handleDeclineIncoming = useCallback(() => {
    if (state.isBatchSession && state.peerId) {
      sendDirectSignal(state.peerId, {
        kind: 'batch_decline',
        batchId: state.batchId,
        sessionId: state.sessionId,
      });
      resetAll();
      return;
    }
    if (state.pipeOffer) {
      void fetch(serverUrl(`/api/direct-pipe/${encodeURIComponent(state.pipeOffer.pipeId)}/decline`), {
        method: 'POST',
        headers: getAuthHeaders(),
      });
    } else if (state.peerId) {
      sendDirectSignal(state.peerId, { kind: 'decline', sessionId: state.sessionId });
    }
    resetAll();
  }, [resetAll, sendDirectSignal, state.batchId, state.isBatchSession, state.peerId, state.pipeOffer, state.sessionId]);

  const handleDisableTrust = useCallback(() => {
    if (!state.peerId) return;
    setAutoAcceptPeer(state.peerId, state.peerName, false);
    setState((prev) => ({ ...prev, autoAccepted: false }));
    showToast(t('directDrop.autoAcceptOffToast', { peerName: state.peerName }), 'info');
  }, [showToast, state.peerId, state.peerName, t]);

  const handleRetryBatch = useCallback(
    (targetFileId?: string) => {
      if (!isBatchSessionRef.current || roleRef.current !== 'sending') return;
      const nextRows = syncBatchRows((prev) => markRowsForRetry(prev, targetFileId));
      const hasQueued = Boolean(findNextQueuedRow(nextRows));
      if (!hasQueued) return;
      setState((prev) => ({
        ...prev,
        mode: 'negotiating',
        error: undefined,
      }));
      if (!activeBatchFileIdRef.current) {
        sendNextBatchRow();
      }
    },
    [sendNextBatchRow, syncBatchRows]
  );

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
    if (composerItems.length === 0 || !state.peerId) return;
    if (deliveryMode === 'vault' && onFallbackToVault) {
      const itemsToUpload = [...composerItems];
      const targetId = state.peerId;
      resetAll();
      onFallbackToVault(itemsToUpload, targetId);
      return;
    }
    startBatchSend(state.peerId, state.peerName, composerItems);
  }, [composerItems, deliveryMode, onFallbackToVault, resetAll, startBatchSend, state.peerId, state.peerName]);

  const composerSummary = useMemo(() => {
    let totalBytes = 0;
    for (const item of composerItems) {
      totalBytes += item.file.size;
    }
    const folderName = detectCommonRootFolder(composerItems.map((i) => i.relativePath));
    return { count: composerItems.length, totalBytes, folderName };
  }, [composerItems]);

  if (state.role === 'idle') return null;

  // ── 1. Peer-targeted Direct Drop Batch Composer ──
  if (state.role === 'composing') {
    return (
      <AccessibleModal
        isOpen
        onClose={resetAll}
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
                Send to {state.peerName}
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
                        size: formatBytes(composerSummary.totalBytes),
                      })
                    : t('directDrop.composerSummaryMany', {
                        count: composerSummary.count,
                        size: formatBytes(composerSummary.totalBytes),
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
            <div
              tabIndex={0}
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
                        {formatBytes(item.file.size)}
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          setComposerItems((prev) => prev.filter((_, itemIdx) => itemIdx !== idx))
                        }
                        aria-label={t('common.close')}
                        className="apple-press w-7 h-7 rounded-lg inline-flex items-center justify-center"
                        style={{ color: 'var(--text-tertiary)' }}
                      >
                        <X className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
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
                      size: formatBytes(composerSummary.totalBytes),
                    })
                  : t('directDrop.sendViaDirectDrop')
                : composerSummary.count > 0
                  ? t('directDrop.uploadToRoomVaultWithSummary', {
                      count: composerSummary.count,
                      size: formatBytes(composerSummary.totalBytes),
                    })
                  : t('directDrop.uploadToRoomVault')}
            </span>
          </button>
        </div>
      </AccessibleModal>
    );
  }

  // ── 2. Interactive Multi-Row Batch Session Modal (matches Stitch Design) ──
  if (state.isBatchSession && state.batchRows.length > 0) {
    const isIncoming = state.role === 'incoming';
    const isSender = state.role === 'sending';
    const sel = summarizeBatchSelection(state.batchRows);
    const prog = summarizeBatchProgress(state.batchRows);
    const overallPct =
      prog.expectedBytes > 0
        ? Math.min(100, Math.round((prog.transferredBytes / prog.expectedBytes) * 100))
        : prog.doneCount > 0 && prog.doneCount === prog.activeTotalCount
          ? 100
          : 0;
    const isTransferActive =
      prog.activeCount > 0 ||
      (prog.queuedCount > 0 && state.mode !== 'error' && state.mode !== 'done') ||
      (state.mode === 'negotiating' && !isIncoming);
    const headingText = isIncoming
      ? state.folderName
        ? `${state.peerName} wants to send a folder`
        : `${state.peerName} wants to send ${state.batchRows.length} ${state.batchRows.length === 1 ? 'file' : 'files'}`
      : isSender
        ? `Direct Drop to ${state.peerName}`
        : `Receiving from ${state.peerName}`;

    const subtitleText = isIncoming
      ? `Direct Drop Session · ${sel.selectedCount} of ${sel.totalCount} selected · ${formatBytes(sel.selectedBytes)}`
      : state.mode === 'done'
        ? `Complete · ${prog.doneCount} of ${prog.activeTotalCount} transferred · ${formatBytes(prog.expectedBytes)}`
        : state.mode === 'error'
          ? `Failed · ${prog.failedCount} failed · ${prog.doneCount} done`
          : state.mode === 'p2p'
            ? `Direct LAN P2P · ${prog.doneCount}/${prog.activeTotalCount} · ${overallPct}%`
            : state.mode === 'pipe'
              ? `Live Relay · ${prog.doneCount}/${prog.activeTotalCount} · ${overallPct}%`
              : isSender && !state.batchNegotiated
                ? `Waiting for ${state.peerName} to accept · ${state.batchRows.length} files`
                : `Connecting... · ${prog.doneCount}/${prog.activeTotalCount}`;

    return (
      <AccessibleModal
        isOpen
        onClose={isIncoming ? handleDeclineIncoming : resetAll}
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
              <LiveStatusRegion
                politeness="polite"
                className="text-xs font-mono tabular-nums mt-0.5"
                style={{ color: 'var(--text-secondary)' }}
                data-testid="direct-drop-status"
              >
                {subtitleText}
              </LiveStatusRegion>
            </div>
          </div>
          <button
            type="button"
            onClick={isIncoming ? handleDeclineIncoming : resetAll}
            aria-label={t('common.close')}
            className="apple-press w-8 h-8 rounded-full inline-flex items-center justify-center shrink-0"
            style={{ background: 'var(--surface-alt)', color: 'var(--text-secondary)' }}
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        {/* Modal Body */}
        <div className="px-6 pb-4">
          {/* Folder Selection Toolbar */}
          <div className="flex items-center justify-between gap-2 mb-2 px-0.5">
            <div className="flex items-center gap-1.5 min-w-0" style={{ color: 'var(--text-primary)' }}>
              <Folder className="w-4 h-4 shrink-0" style={{ color: 'var(--accent)' }} aria-hidden="true" />
              <span className="text-xs font-mono font-medium truncate">
                {state.folderName
                  ? `${state.folderName}/`
                  : t('directDrop.batchItemsCount', { count: state.batchRows.length })}
              </span>
            </div>
            {isIncoming ? (
              <button
                type="button"
                onClick={() => syncBatchRows((prev) => toggleAllRowSelections(prev))}
                className="ab-target-min text-xs font-medium px-1.5 py-0.5 rounded-md transition-colors"
                style={{ color: 'var(--accent)' }}
                data-testid="batch-toggle-all"
              >
                {sel.allSelected ? t('directDrop.deselectAll') : t('directDrop.selectAll')}
              </button>
            ) : (
              <span className="text-xs font-mono tabular-nums" style={{ color: 'var(--text-tertiary)' }}>
                {formatBytes(prog.transferredBytes)} / {formatBytes(prog.expectedBytes)}
              </span>
            )}
          </div>

          {/* Interactive File Table */}
          <div
            tabIndex={0}
            className="rounded-xl border overflow-y-auto max-h-[260px] divide-y"
            style={{
              background: 'var(--surface-alt)',
              borderColor: 'var(--border)',
            }}
            data-testid="direct-batch-list"
          >
            {state.batchRows.map((row) => {
              const isMuted = isIncoming ? !row.selected : row.status === 'skipped';
              const subpath = getDisplayFolderSubpath(row.relativePath, state.folderName);
              const statusMeta = getStatusMeta(row.status, state.role);
              const rowPct =
                row.size > 0 ? Math.min(100, Math.round((row.transferred / row.size) * 100)) : 0;

              if (isIncoming) {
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
                        onChange={() => syncBatchRows((prev) => toggleRowSelection(prev, row.fileId))}
                        className="w-4 h-4 rounded border accent-blue-600 shrink-0"
                      />
                      {renderFileTypeIcon(row.name, row.mime, isMuted)}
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
                        {formatBytes(row.size)}
                      </span>
                      <span
                        className="text-xs font-medium w-14 text-right"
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
                          <p className="text-[11px] truncate mt-0.5" style={{ color: 'var(--status-danger-text)' }}>
                            {row.error}
                          </p>
                        )}
                      </div>
                    </div>
                    <div className="flex items-center gap-3 shrink-0">
                      <span className="text-xs font-mono tabular-nums" style={{ color: 'var(--text-secondary)' }}>
                        {row.status === 'sending' || row.status === 'receiving'
                          ? `${rowPct}%`
                          : formatBytes(row.size)}
                      </span>
                      {isSender && row.status === 'failed' ? (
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
                          className="text-xs font-medium min-w-[56px] text-right"
                          style={{ color: statusMeta.color }}
                        >
                          {statusMeta.label}
                        </span>
                      )}
                    </div>
                  </div>
                  {(row.status === 'sending' || row.status === 'receiving') && (
                    <ProgressBar
                      value={rowPct}
                      label={`Transfer progress for ${row.name}`}
                      valueText={`${rowPct}%`}
                      trackClassName="w-full h-1 rounded-full mt-2 overflow-hidden"
                      trackStyle={{ background: 'var(--border)' }}
                      fillClassName="h-full rounded-full transition-all duration-150"
                      fillStyle={{ background: 'var(--accent)' }}
                    />
                  )}
                </div>
              );
            })}
          </div>

          {/* Assertive error region (persistently mounted for screen readers) */}
          <LiveStatusRegion
            politeness="assertive"
            active={Boolean(state.error)}
            className="text-xs mt-2.5"
            style={{ color: 'var(--danger)' }}
            data-testid="direct-drop-error"
          >
            {state.error}
          </LiveStatusRegion>

          {/* Always accept checkbox */}
          {isIncoming && state.peerId && (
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
              <span className="truncate">Always accept from {state.peerName}</span>
            </label>
          )}

          {!isIncoming && state.autoAccepted && state.peerId && (
            <button
              type="button"
              onClick={handleDisableTrust}
              className="ab-target-min mt-2 w-full text-center text-[11px] underline underline-offset-2"
              style={{ color: 'var(--text-tertiary)' }}
            >
              Stop auto-accepting from {state.peerName}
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
                className="apple-press min-h-[38px] px-4 rounded-xl text-sm font-medium border"
                style={{
                  background: 'var(--surface)',
                  borderColor: 'var(--border)',
                  color: 'var(--text-primary)',
                }}
              >
                {t('incomingTransfer.decline')}
              </button>
              <button
                type="button"
                disabled={sel.selectedCount === 0}
                onClick={handleAcceptIncoming}
                className="apple-press min-h-[38px] px-4 rounded-xl text-sm font-medium inline-flex items-center gap-1.5 disabled:opacity-50"
                style={{ background: 'var(--accent)', color: 'var(--accent-on)' }}
                data-testid="batch-accept-btn"
              >
                <Check className="w-4 h-4" aria-hidden="true" />
                <span className="tabular-nums">
                  Accept selected ({sel.selectedCount} · {formatBytes(sel.selectedBytes)})
                </span>
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={resetAll}
                className="apple-press min-h-[38px] px-4 rounded-xl text-sm font-medium border"
                style={{
                  background: 'var(--surface)',
                  borderColor: 'var(--border)',
                  color: 'var(--text-primary)',
                }}
              >
                {isTransferActive ? t('common.cancel') : t('common.done')}
              </button>
              {isSender && prog.failedCount > 0 && !isTransferActive && (
                <button
                  type="button"
                  onClick={() => handleRetryBatch()}
                  className="apple-press min-h-[38px] px-4 rounded-xl text-sm font-medium inline-flex items-center gap-1.5"
                  style={{ background: 'var(--accent)', color: 'var(--accent-on)' }}
                  data-testid="batch-retry-failed-btn"
                >
                  <RotateCw className="w-4 h-4" aria-hidden="true" />
                  <span className="tabular-nums">Retry failed ({prog.failedCount})</span>
                </button>
              )}
            </>
          )}
        </div>
      </AccessibleModal>
    );
  }

  // ── 3. Legacy Single-File Direct Drop Card (100% backward compatible) ──
  const pct = state.size > 0 ? Math.min(100, Math.round((state.transferred / state.size) * 100)) : 0;
  const remainingBytes = Math.max(0, state.size - state.transferred);
  const speedText = formatSpeed(state.speedBps);
  const etaText = state.mode === 'done' || state.mode === 'error' ? '' : formatEta(state.etaSecs, t);
  const isIncoming = state.role === 'incoming';
  const batchLabel = state.batchTotal > 1 ? ` · ${state.batchIndex}/${state.batchTotal}` : '';
  const modeLabel = isIncoming
    ? `${state.mode === 'pipe' ? t('directDrop.modeLiveRelayNoDisk') : t('directDrop.modeDirectDropNoDisk')}${batchLabel}`
    : state.mode === 'p2p'
      ? `${t('directDrop.modeDirectLanP2p')}${batchLabel}`
      : state.mode === 'pipe'
        ? `${t('directDrop.modeLiveRelayNative')}${batchLabel}`
        : state.mode === 'done'
          ? `${t('directDrop.modeComplete')}${batchLabel}`
          : state.mode === 'error'
            ? t('directDrop.modeFailed')
            : `${t('directDrop.modeConnecting')}${batchLabel}`;

  return (
    <AccessibleModal
      isOpen
      onClose={isIncoming ? handleDeclineIncoming : resetAll}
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
          onClick={isIncoming ? handleDeclineIncoming : resetAll}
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
        <p className="text-sm font-semibold truncate" style={{ color: 'var(--text-primary)' }}>
          {state.filename}
        </p>
        <p className="text-xs font-mono mt-0.5 tabular-nums" style={{ color: 'var(--text-secondary)' }}>
          {isIncoming || state.mode === 'negotiating'
            ? formatBytes(state.size)
            : state.mode === 'done'
              ? `${formatBytes(state.size)} · 100%${speedText ? ` · ${speedText}` : ''}`
              : `${formatBytes(state.transferred)} / ${formatBytes(state.size)} · ${pct}%`}
        </p>
        {!isIncoming && (state.mode === 'p2p' || state.mode === 'pipe') && (
          <p className="text-[11px] font-mono mt-0.5 tabular-nums" style={{ color: 'var(--text-tertiary)' }}>
            {[
              speedText,
              etaText,
              remainingBytes > 0 ? t('directDrop.bytesLeft', { size: formatBytes(remainingBytes) }) : '',
            ]
              .filter(Boolean)
              .join(' · ') || t('directDrop.startingStream')}
          </p>
        )}
        {!isIncoming && state.mode !== 'error' && (
          <ProgressBar
            value={state.mode === 'done' ? 100 : pct}
            label={t('directDrop.progressLabel', { filename: state.filename || t('directDrop.defaultFile') })}
            valueText={state.mode === 'done' ? t('directDrop.progressComplete') : `${pct}%`}
            trackClassName="w-full h-1.5 rounded-full mt-2.5 overflow-hidden"
            trackStyle={{ background: 'var(--border)' }}
            fillClassName="h-full rounded-full transition-all duration-150"
            fillStyle={{ background: state.mode === 'done' ? 'var(--success)' : 'var(--accent)' }}
            data-testid="direct-drop-progress"
          />
        )}
        <LiveStatusRegion
          politeness="assertive"
          active={Boolean(state.error)}
          lang={state.errorLang}
          className="text-xs mt-2"
          style={{ color: 'var(--danger)' }}
          data-testid="direct-drop-error"
        >
          {state.error}
        </LiveStatusRegion>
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
            className="apple-press flex-1 h-9 rounded-xl text-xs font-semibold border"
            style={{
              background: 'var(--surface)',
              borderColor: 'var(--border)',
              color: 'var(--text-secondary)',
            }}
          >
            {t('incomingTransfer.decline')}
          </button>
          <button
            type="button"
            onClick={handleAcceptIncoming}
            className="apple-press flex-1 h-9 rounded-xl text-xs font-semibold inline-flex items-center justify-center gap-1.5"
            style={{ background: 'var(--accent)', color: 'var(--accent-on)' }}
          >
            <Check className="w-3.5 h-3.5" aria-hidden="true" />
            {t('common.accept')}
          </button>
        </div>
      ) : (
        <button
          type="button"
          onClick={resetAll}
          className="apple-press w-full h-9 rounded-xl text-xs font-semibold border"
          style={{
            background: 'var(--surface)',
            borderColor: 'var(--border)',
            color: 'var(--text-primary)',
          }}
        >
          {state.mode === 'done' || state.mode === 'error' ? t('common.done') : t('common.cancel')}
        </button>
      )}
    </AccessibleModal>
  );
};
