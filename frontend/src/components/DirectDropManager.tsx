import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { ArrowDownToLine, ArrowUpFromLine, Check, ShieldCheck, X, Zap } from 'lucide-react';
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

export interface DirectPipeOffer {
  pipeId: string;
  senderId: string;
  senderName: string;
  targetId: string;
  filename: string;
  size: number;
  contentType: string;
  expiresAt: number;
  batchId?: string;
  batchIndex?: number;
  batchTotal?: number;
}

type DirectRole = 'idle' | 'sending' | 'incoming' | 'receiving';
type DirectMode = 'negotiating' | 'p2p' | 'pipe' | 'done' | 'error';

interface SendQueueState {
  peerId: string;
  peerName: string;
  files: File[];
  index: number;
  batchId: string;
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
const QUEUE_ADVANCE_DELAY_MS = 250;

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

export interface DirectDropManagerProps {
  myDeviceName: string;
  inviteTimeoutMs?: number;
  sendDirectSignal: (targetId: string, signal: Record<string, unknown>) => boolean;
  pendingSend: { peerId: string; peerName: string; files: File[]; nonce: number } | null;
  onClearPendingSend: () => void;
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
  showToast,
}) => {
  const { t, locale } = useTranslation();
  const titleId = useId();
  const [state, setState] = useState<DirectState>(INITIAL_STATE);
  const [alwaysAcceptChecked, setAlwaysAcceptChecked] = useState(false);

  const pcRef = useRef<RTCPeerConnection | null>(null);
  const dcRef = useRef<RTCDataChannel | null>(null);
  const sendFileRef = useRef<File | null>(null);
  const queueRef = useRef<SendQueueState | null>(null);
  const activeSessionRef = useRef<string>('');
  const activePipeIdRef = useRef<string>('');
  const activePeerRef = useRef<string>('');
  const serverProgressSeenRef = useRef<boolean>(false);
  const acceptedBatchIdRef = useRef<string>('');
  const roleRef = useRef<DirectRole>('idle');
  const recvChunksRef = useRef<ArrayBuffer[]>([]);
  const recvBytesRef = useRef<number>(0);
  const recvStartRef = useRef<number>(0);
  const lastUiTickRef = useRef<number>(0);
  const recvMetaRef = useRef<{ name: string; size: number; mime: string }>({
    name: 'download.bin',
    size: 0,
    mime: 'application/octet-stream',
  });
  const inviteTimerRef = useRef<number | null>(null);
  const fallbackTimerRef = useRef<number | null>(null);
  const queueTimerRef = useRef<number | null>(null);
  const fallbackTriggeredRef = useRef<boolean>(false);
  const pipeXhrRef = useRef<XMLHttpRequest | null>(null);
  const pipeAbortRef = useRef<AbortController | null>(null);
  const lastHandledNonceRef = useRef<number>(0);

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
    activeSessionRef.current = '';
    activePipeIdRef.current = '';
    activePeerRef.current = '';
    fallbackTriggeredRef.current = false;
    setAlwaysAcceptChecked(false);
    setState(INITIAL_STATE);
  }, [cleanupTransport]);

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
    async (peerId: string, peerName: string, file: File) => {
      if (fallbackTriggeredRef.current) return;
      fallbackTriggeredRef.current = true;
      cleanupTransport();
      const q = queueRef.current;
      const hasBatch = Boolean(q && q.files.length > 1);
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
              size: file.size,
              contentType: file.type || 'application/octet-stream',
              senderName: myDeviceName,
              batchId: hasBatch ? q!.batchId : undefined,
              batchIndex: hasBatch ? q!.index + 1 : undefined,
              batchTotal: hasBatch ? q!.files.length : undefined,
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
        const queuedNext = advanceSendQueue();
        setState((prev) => ({
          ...prev,
          mode: 'done',
          transferred: file.size,
          speedBps: prev.speedBps > 0 && serverProgressSeenRef.current ? prev.speedBps : file.size / totalSec,
          etaSecs: 0,
        }));
        if (!queuedNext) {
          showToast(
            hasBatch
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
        queueRef.current = null;
        setState((prev) => ({ ...prev, mode: 'error', error: msg, errorLang }));
      }
    },
    [advanceSendQueue, cleanupTransport, locale, myDeviceName, showToast, t]
  );

  const streamFileOverDataChannel = useCallback(
    async (pc: RTCPeerConnection, dc: RTCDataChannel, file: File) => {
      const sctpMax = pc.sctp?.maxMessageSize ?? DEFAULT_CHUNK_BYTES;
      const chunkBytes = sctpMax >= MAX_CHUNK_BYTES ? MAX_CHUNK_BYTES : DEFAULT_CHUNK_BYTES;
      const startedAt = performance.now();
      lastUiTickRef.current = 0;

      dc.bufferedAmountLowThreshold = LOW_WATER_BYTES;
      dc.send(
        JSON.stringify({
          kind: 'meta',
          name: file.name,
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
            setState((prev) => ({
              ...prev,
              transferred: curOffset,
              speedBps,
              etaSecs: calcEta(file.size, curOffset, speedBps),
            }));
          }
        }
      }

      dc.send(JSON.stringify({ kind: 'eof' }));
      const totalSec = Math.max(0.001, (performance.now() - startedAt) / 1000);
      const q = queueRef.current;
      const queuedNext = advanceSendQueue();
      setState((prev) => ({
        ...prev,
        mode: 'done',
        transferred: file.size,
        speedBps: file.size / totalSec,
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
    [advanceSendQueue, showToast, t]
  );

  const beginSenderWebRTC = useCallback(
    async (sessionId: string, peerId: string, peerName: string, file: File) => {
      if (typeof RTCPeerConnection === 'undefined') {
        void startPipeFallbackSender(peerId, peerName, file);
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
          void startPipeFallbackSender(peerId, peerName, file);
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
          void startPipeFallbackSender(peerId, peerName, file);
        }
      };
      dc.onopen = () => {
        if (fallbackTimerRef.current !== null) {
          window.clearTimeout(fallbackTimerRef.current);
          fallbackTimerRef.current = null;
        }
        setState((prev) => ({ ...prev, mode: 'p2p', transferred: 0, speedBps: 0, etaSecs: 0 }));
        void withTransferGuard(() => streamFileOverDataChannel(pc, dc, file)).catch(() => {
          void startPipeFallbackSender(peerId, peerName, file);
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
            };
            if (msg.kind === 'meta') {
              recvStartRef.current = performance.now();
              recvMetaRef.current = {
                name: msg.name || 'download.bin',
                size: msg.size || 0,
                mime: msg.mime || 'application/octet-stream',
              };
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
    [cleanupTransport, showToast, t]
  );

  useEffect(() => {
    roleRef.current = state.role;
  }, [state.role]);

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

  useEffect(() => {
    const onDirectEvent = (e: Event) => {
      const data = (e as CustomEvent<Record<string, unknown>>).detail;
      if (!data || typeof data !== 'object') return;
      const type = String(data.type || '');

      if (type === 'direct_signal_error') {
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
            pipeOffer: offer,
            downloadToken,
          });
          return;
        }
        setAlwaysAcceptChecked(false);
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
          pipeOffer: offer,
          downloadToken,
        });
        return;
      }

      if (type === 'direct_pipe_declined') {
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

      if (kind === 'invite') {
        activeSessionRef.current = sessionId;
        activePeerRef.current = fromId;
        activePipeIdRef.current = '';
        const batchId = typeof sig.batchId === 'string' ? sig.batchId : '';
        const batchIndex = Number(sig.batchIndex) || 0;
        const batchTotal = Number(sig.batchTotal) || 0;
        const filename = String(sig.name || 'transfer.bin');
        const size = Number(sig.size) || 0;
        const mime = String(sig.mime || 'application/octet-stream');
        const trusted = isAutoAcceptPeer(fromId);
        const batchMatches = Boolean(batchId && batchId === acceptedBatchIdRef.current);

        if (trusted || batchMatches) {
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
        });
        return;
      }

      if (kind === 'decline' && sessionId === activeSessionRef.current) {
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
        if (receiverIsMobile || file.size >= PIPE_DIRECT_MIN_BYTES) {
          void startPipeFallbackSender(fromId, fromName, file);
        } else {
          void beginSenderWebRTC(sessionId, fromId, fromName, file);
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
  }, [attachReceiverChannel, beginSenderWebRTC, cleanupTransport, locale, sendDirectSignal, showToast, startPipeFallbackSender, t]);

  useEffect(() => () => cleanupTransport(), [cleanupTransport]);

  const handleAcceptIncoming = useCallback(() => {
    if (alwaysAcceptChecked && state.peerId) {
      setAutoAcceptPeer(state.peerId, state.peerName, true);
      showToast(t('directDrop.alwaysAcceptingToast', { peerName: state.peerName }), 'success');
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
  }, [alwaysAcceptChecked, sendDirectSignal, showToast, state, t]);

  const handleDeclineIncoming = useCallback(() => {
    if (state.pipeOffer) {
      void fetch(serverUrl(`/api/direct-pipe/${encodeURIComponent(state.pipeOffer.pipeId)}/decline`), {
        method: 'POST',
        headers: getAuthHeaders(),
      });
    } else if (state.peerId) {
      sendDirectSignal(state.peerId, { kind: 'decline', sessionId: state.sessionId });
    }
    resetAll();
  }, [resetAll, sendDirectSignal, state.peerId, state.pipeOffer, state.sessionId]);

  const handleDisableTrust = useCallback(() => {
    if (!state.peerId) return;
    setAutoAcceptPeer(state.peerId, state.peerName, false);
    setState((prev) => ({ ...prev, autoAccepted: false }));
    showToast(t('directDrop.autoAcceptOffToast', { peerName: state.peerName }), 'info');
  }, [showToast, state.peerId, state.peerName, t]);

  if (state.role === 'idle') return null;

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
