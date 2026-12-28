import React, { useCallback, useEffect, useId, useReducer, useRef, useState } from 'react';
import { ArrowDownToLine, ArrowUpFromLine, Check, ShieldCheck, X, Zap } from 'lucide-react';
import { AccessibleModal } from './AccessibleModal';
import { LiveStatusRegion } from './LiveStatusRegion';
import { ProgressBar } from './ProgressBar';
import { getDeferredEnglishLang, useTranslation } from '../i18n';
import type { ShowToastOptions } from '../hooks/useWebSocket';
import { isAbortError } from '../utils/abortError';
import { getAuthHeaders } from '../utils/device';
import {
  directDropReducer,
  INITIAL_DIRECT_DROP_STATE,
  isActiveTransferPhase,
  resolveDirectPipeDone,
  resolveLiveRelayFinalSpeed,
} from '../utils/directDropMachine';
import type { DirectPipeOffer } from '../utils/directDropMachine';
import {
  attachReceiverChannelHandlers,
  calcEta,
  DirectDropTransportRegistry,
  PROGRESS_THROTTLE_MS,
  streamFileOverDataChannel,
} from '../utils/directDropTransport';
import {
  isAutoAcceptPeer,
  setAutoAcceptPeer,
} from '../utils/directPrefs';
import { isMobileDevice } from '../utils/downloadCapabilities';
import { formatByteCount } from '../utils/formatDuration';
import { serverUrl } from '../utils/serverUrl';
import { withTransferGuard } from '../utils/transferGuard';

export type { DirectPipeOffer };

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
const QUEUE_ADVANCE_DELAY_MS = 250;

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
  const [state, dispatch] = useReducer(directDropReducer, INITIAL_DIRECT_DROP_STATE);
  const [alwaysAcceptChecked, setAlwaysAcceptChecked] = useState(false);

  const stateRef = useRef(state);
  const sendFileRef = useRef<File | null>(null);
  const queueRef = useRef<SendQueueState | null>(null);
  const acceptedBatchIdRef = useRef<string>('');
  const recvChunksRef = useRef<ArrayBuffer[]>([]);
  const queueTimerRef = useRef<number | null>(null);
  const lastHandledNonceRef = useRef<number>(0);
  const transportRegistryRef = useRef<DirectDropTransportRegistry | null>(null);
  const serverPipeSpeedRef = useRef<{ transferId: string; speedBps: number } | null>(null);
  const completedSenderTransferIdRef = useRef<string | null>(null);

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
    return () => {
      clearQueueTimer();
      transportRegistryRef.current?.teardownAll();
    };
  }, [clearQueueTimer]);

  const sendInviteForQueueItem = useCallback(
    (q: SendQueueState) => {
      const file = q.files[q.index];
      if (!file) {
        queueRef.current = null;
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
      const registry = getTransportRegistry();
      const handle = registry.getOrCreate(transferId);
      registry.clearInviteTimer(transferId);
      const timeoutMs =
        Number.isFinite(inviteTimeoutMs) && inviteTimeoutMs > 0
          ? inviteTimeoutMs
          : INVITE_ACCEPT_TIMEOUT_MS;
      handle.inviteTimer = setTimeout(() => {
        handle.inviteTimer = null;
        if (handle.signal.aborted) return;
        const cur = stateRef.current;
        if (cur.phase !== 'negotiating' || cur.role !== 'sending' || cur.transferId !== transferId) {
          return;
        }
        clearQueueTimer();
        sendFileRef.current = null;
        queueRef.current = null;
        dispatch({
          type: 'TRANSPORT_ERROR',
          transferId,
          error: t('directDrop.inviteTimeout', { peerName: q.peerName }),
          errorLang: undefined,
        });
      }, timeoutMs);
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
    },
    [clearQueueTimer, getTransportRegistry, inviteTimeoutMs, sendDirectSignal, showToast, t]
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

  const completeSenderTransfer = useCallback(
    ({
      transferId,
      file,
      speedBps,
      transport,
      transferred,
      total,
    }: {
      transferId: string;
      file: File;
      speedBps: number;
      transport: 'pipe' | 'p2p';
      transferred?: number;
      total?: number;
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
    [advanceSendQueue, showToast, t]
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
    const q = queueRef.current;
    const hasBatch = Boolean(q && q.files.length > 1);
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
              size: file.size,
              contentType: file.type || 'application/octet-stream',
              senderName: myDeviceName,
              batchId: hasBatch ? q!.batchId : undefined,
              batchIndex: hasBatch ? q!.index + 1 : undefined,
              batchTotal: hasBatch ? q!.files.length : undefined,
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
            void fetch(serverUrl(`/api/direct-pipe/${encodeURIComponent(pipeId)}/decline?reason=canceled`), {
              method: 'POST',
              headers: getAuthHeaders(),
            });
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
              if (handle.signal.aborted) return;
              const now = performance.now();
              if (now - lastUiTick < PROGRESS_THROTTLE_MS && ev.loaded < file.size) {
                return;
              }
              lastUiTick = now;
              const elapsedSec = Math.max(0.001, (now - startedAt) / 1000);
              const transferred = Math.min(file.size, ev.loaded);
              const speedBps = ev.loaded / elapsedSec;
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
            xhr.send(file);
          });
        });

        if (handle.signal.aborted) return;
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
                file.size / totalSec
              );
        completeSenderTransfer({
          transferId: pipeSenderTransferId,
          file,
          speedBps,
          transport: 'pipe',
          transferred: uploadResult.transferred,
          total: uploadResult.total,
        });
      } catch (err) {
        if (handle.signal.aborted || isAbortError(err) || (err instanceof Error && err.message === 'aborted')) {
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
        queueRef.current = null;
        dispatch({ type: 'TRANSPORT_ERROR', transferId: pipeSenderTransferId, error: msg, errorLang });
      }
    })();
  }, [completeSenderTransfer, getTransportRegistry, locale, myDeviceName, pipeSenderTransferId, t]);

  const beginSenderWebRTC = useCallback(
    async (transferId: string, sessionId: string, peerId: string, file: File) => {
      if (typeof RTCPeerConnection === 'undefined') {
        dispatch({ type: 'FALLBACK_TO_PIPE', transferId });
        return;
      }
      const registry = getTransportRegistry();
      registry.teardownP2P(transferId);
      const handle = registry.getOrCreate(transferId);
      if (handle.signal.aborted) return;

      const pc = new RTCPeerConnection({ iceServers: [] });
      handle.pc = pc;
      const dc = pc.createDataChannel('airbridge-direct', { ordered: true });
      dc.binaryType = 'arraybuffer';
      handle.dc = dc;

      handle.fallbackTimer = window.setTimeout(() => {
        if (dc.readyState !== 'open' && !handle.signal.aborted) {
          dispatch({ type: 'FALLBACK_TO_PIPE', transferId });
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
        if (pc.iceConnectionState === 'failed' && !handle.signal.aborted) {
          dispatch({ type: 'FALLBACK_TO_PIPE', transferId });
        }
      };

      dc.onopen = () => {
        registry.clearFallbackTimer(transferId);
        if (handle.signal.aborted) return;
        dispatch({ type: 'P2P_OPEN', transferId });
        void withTransferGuard(() =>
          streamFileOverDataChannel({
            pc,
            dc,
            file,
            signal: handle.signal,
            channelClosedMessage: t('directDrop.p2pChannelClosed'),
            onProgress: ({ transferred, speedBps, etaSecs }) => {
              if (handle.signal.aborted) return;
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
            completeSenderTransfer({
              transferId,
              file,
              speedBps,
              transport: 'p2p',
            });
          })
          .catch((err) => {
            if (handle.signal.aborted || isAbortError(err)) return;
            dispatch({ type: 'FALLBACK_TO_PIPE', transferId });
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
          dispatch({ type: 'FALLBACK_TO_PIPE', transferId });
        }
      }
    },
    [completeSenderTransfer, getTransportRegistry, sendDirectSignal, t]
  );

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
      const cur = stateRef.current;

      if (type === 'direct_signal_error') {
        clearQueueTimer();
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
        return;
      }

      if (type === 'direct_pipe_progress') {
        const pipeId = String(data.pipeId || '');
        if (!pipeId || cur.phase !== 'transferring_pipe' || cur.pipeId !== pipeId) return;
        const transferred = Number(data.transferred) || 0;
        const total = Number(data.total) || 0;
        const speedBps = Number(data.speedBps) || 0;
        const etaSecs = Number(data.etaSecs) || calcEta(total, transferred, speedBps);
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
        const resolution = resolveDirectPipeDone(cur, { pipeId, transferred, total, speedBps });
        if (resolution.kind === 'complete_receiver') {
          dispatch(resolution.action);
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
        clearQueueTimer();
        queueRef.current = null;
        const rawError = typeof data.error === 'string' ? data.error.trim() : '';
        dispatch({
          type: 'TRANSPORT_ERROR',
          transferId: cur.transferId,
          error: rawError || t('directDrop.transferInterrupted'),
          errorLang: rawError ? getDeferredEnglishLang(locale) : undefined,
        });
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
        const alreadyReceivingFromPeer =
          (cur.phase === 'negotiating' || cur.phase === 'transferring_p2p') &&
          cur.role === 'receiving' &&
          cur.peerId === offer.senderId;
        const autoAccept = alreadyReceivingFromPeer || batchMatches || trusted;

        if (alreadyReceivingFromPeer) {
          getTransportRegistry().teardownP2P(cur.transferId);
        }

        const transferId = alreadyReceivingFromPeer ? cur.transferId : makeOpaqueId('tx');
        if (autoAccept) {
          startNativePipeDownload(localizedOffer, downloadToken);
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
        if (cur.phase === 'idle') return;
        if (pipeId && cur.pipeId && cur.pipeId !== pipeId) return;
        clearQueueTimer();
        queueRef.current = null;
        sendFileRef.current = null;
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
        showToast(reason, 'info');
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
        const transferId = makeOpaqueId('tx');
        const batchId = typeof sig.batchId === 'string' ? sig.batchId : '';
        const batchIndex = Number(sig.batchIndex) || 0;
        const batchTotal = Number(sig.batchTotal) || 0;
        const filename = String(sig.name || 'transfer.bin');
        const size = Number(sig.size) || 0;
        const mime = String(sig.mime || 'application/octet-stream');
        const trusted = isAutoAcceptPeer(fromId);
        const batchMatches = Boolean(batchId && batchId === acceptedBatchIdRef.current);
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

      if (cur.phase === 'idle' || cur.sessionId !== sessionId) return;

      if (kind === 'cancel' || kind === 'decline') {
        clearQueueTimer();
        queueRef.current = null;
        sendFileRef.current = null;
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
        showToast(reason, 'info');
        return;
      }

      if (kind === 'accept' && cur.phase === 'negotiating' && cur.role === 'sending' && sendFileRef.current) {
        getTransportRegistry().clearInviteTimer(cur.transferId);
        const file = sendFileRef.current;
        const receiverIsMobile = Boolean(sig.mobile);
        if (receiverIsMobile || file.size >= PIPE_DIRECT_MIN_BYTES) {
          dispatch({ type: 'FALLBACK_TO_PIPE', transferId: cur.transferId });
        } else {
          void beginSenderWebRTC(cur.transferId, sessionId, fromId, file);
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
            recvChunksRef.current = [];
            dispatch({
              type: 'TRANSPORT_ERROR',
              transferId,
              error: t('directDrop.transferInterrupted'),
              errorLang: undefined,
            });
          }
        };
        pc.ondatachannel = (ev) => {
          handle.dc = ev.channel;
          attachReceiverChannelHandlers({
            dc: ev.channel,
            pc,
            signal: handle.signal,
            recvChunksRef,
            onOpen: () => {
              dispatch({ type: 'P2P_OPEN', transferId });
            },
            onMeta: (meta) => {
              dispatch({
                type: 'UPDATE_META',
                transferId,
                filename: meta.name,
                size: meta.size,
                mime: meta.mime,
              });
            },
            onProgress: ({ transferred, speedBps, etaSecs }) => {
              dispatch({
                type: 'PROGRESS',
                transferId,
                transferred,
                speedBps,
                etaSecs,
                source: 'p2p',
              });
            },
            onComplete: ({ chunks, meta, speedBps }) => {
              const blob = new Blob(chunks, { type: meta.mime });
              triggerDownload(blob, meta.name);
              dispatch({
                type: 'COMPLETE',
                transferId,
                transferred: meta.size,
                total: meta.size,
                speedBps,
              });
              showToast(t('directDrop.receivedFileP2p', { filename: meta.name }), 'success');
              registry.teardown(transferId);
            },
            onTransportError: (error) => {
              dispatch({
                type: 'TRANSPORT_ERROR',
                transferId,
                error,
                errorLang: getDeferredEnglishLang(locale),
              });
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

    window.addEventListener('airbridge_direct_event', onDirectEvent);
    return () => window.removeEventListener('airbridge_direct_event', onDirectEvent);
  }, [beginSenderWebRTC, clearQueueTimer, getTransportRegistry, locale, sendDirectSignal, showToast, t]);

  const handleAcceptIncoming = useCallback(() => {
    if (state.phase !== 'incoming') return;
    if (alwaysAcceptChecked && state.peerId) {
      setAutoAcceptPeer(state.peerId, state.peerName, true);
      showToast(t('directDrop.alwaysAcceptingToast', { peerName: state.peerName }), 'success');
    }
    if (state.batchId) {
      acceptedBatchIdRef.current = state.batchId;
    }
    if (state.pipeOffer) {
      startNativePipeDownload(state.pipeOffer, state.downloadToken);
      dispatch({
        type: 'ACCEPT_INCOMING',
        transferId: state.transferId,
        autoAccepted: alwaysAcceptChecked,
      });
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
  }, [alwaysAcceptChecked, sendDirectSignal, showToast, state, t]);

  const handleDeclineIncoming = useCallback(() => {
    if (state.phase !== 'incoming') return;
    if (state.pipeOffer) {
      void fetch(serverUrl(`/api/direct-pipe/${encodeURIComponent(state.pipeOffer.pipeId)}/decline`), {
        method: 'POST',
        headers: getAuthHeaders(),
      });
    } else if (state.peerId) {
      sendDirectSignal(state.peerId, { kind: 'decline', sessionId: state.sessionId });
    }
    getTransportRegistry().teardown(state.transferId);
    setAlwaysAcceptChecked(false);
    dispatch({ type: 'USER_CANCEL', transferId: state.transferId, reason: 'declined' });
  }, [getTransportRegistry, sendDirectSignal, state]);

  const handleCancelOrClose = useCallback(() => {
    clearQueueTimer();
    if (state.phase === 'idle' || state.phase === 'canceled') {
      return;
    }
    if (state.phase === 'completed' || state.phase === 'failed') {
      sendFileRef.current = null;
      queueRef.current = null;
      setAlwaysAcceptChecked(false);
      dispatch({ type: 'RESET' });
      return;
    }
    if (state.phase === 'incoming') {
      handleDeclineIncoming();
      return;
    }

    queueRef.current = null;
    sendFileRef.current = null;

    if (state.phase === 'transferring_pipe' || state.pipeId) {
      const pipeId = state.pipeId || state.pipeOffer?.pipeId;
      if (pipeId) {
        void fetch(serverUrl(`/api/direct-pipe/${encodeURIComponent(pipeId)}/decline?reason=canceled`), {
          method: 'POST',
          headers: getAuthHeaders(),
        });
      }
    } else if (state.peerId && state.sessionId) {
      sendDirectSignal(state.peerId, { kind: 'cancel', sessionId: state.sessionId });
    }

    getTransportRegistry().teardown(state.transferId);
    setAlwaysAcceptChecked(false);
    dispatch({ type: 'USER_CANCEL', transferId: state.transferId, reason: 'user_canceled' });
  }, [clearQueueTimer, getTransportRegistry, handleDeclineIncoming, sendDirectSignal, state]);

  const handleDisableTrust = useCallback(() => {
    if (state.phase === 'idle' || !state.peerId) return;
    setAutoAcceptPeer(state.peerId, state.peerName, false);
    dispatch({ type: 'DISABLE_TRUST' });
    showToast(t('directDrop.autoAcceptOffToast', { peerName: state.peerName }), 'info');
  }, [showToast, state, t]);

  if (state.phase === 'idle' || state.phase === 'canceled') return null;

  const pct = state.size > 0 ? Math.min(100, Math.round((state.transferred / state.size) * 100)) : 0;
  const remainingBytes = Math.max(0, state.size - state.transferred);
  const speedText = formatSpeed(state.speedBps);
  const isDone = state.phase === 'completed';
  const isAdvancing = state.phase === 'advancing';
  const isError = state.phase === 'failed';
  const isIncoming = state.phase === 'incoming';
  const isTransferring = state.phase === 'transferring_p2p' || state.phase === 'transferring_pipe';
  const etaText = isDone || isAdvancing || isError ? '' : formatEta(state.etaSecs, t);
  const errorMessage = state.phase === 'failed' ? state.error : '';
  const batchLabel = state.batchTotal > 1 ? ` · ${state.batchIndex}/${state.batchTotal}` : '';
  const modeLabel = isIncoming
    ? `${state.incomingTransport === 'pipe' ? t('directDrop.modeLiveRelayNoDisk') : t('directDrop.modeDirectDropNoDisk')}${batchLabel}`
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
