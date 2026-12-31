import { createAbortError } from './abortError.ts';
import {
  verifyTransferIntegrity,
  type DirectDropStagingStore,
} from './directDropStaging.ts';

export const READ_SLAB_BYTES = 1024 * 1024;
export const DEFAULT_CHUNK_BYTES = 64 * 1024;
export const MAX_CHUNK_BYTES = 128 * 1024;
export const HIGH_WATER_BYTES = 4 * 1024 * 1024;
export const LOW_WATER_BYTES = 1024 * 1024;
export const PROGRESS_THROTTLE_MS = 100;

export interface PauseGate {
  isPaused: () => boolean;
  pause: () => void;
  resume: (confirmedOffset?: number) => void;
  waitIfPaused: (
    signal?: AbortSignal,
    dc?: Pick<DataChannelLike, 'readyState' | 'addEventListener' | 'removeEventListener'>,
    channelClosedMessage?: string
  ) => Promise<number | undefined>;
}

export function createPauseGate(initiallyPaused = false): PauseGate {
  let paused = initiallyPaused;
  let pendingOffset: number | undefined;
  let waiters: Array<{
    resolve: (offset?: number) => void;
    reject: (err: unknown) => void;
  }> = [];

  const flush = (offset?: number) => {
    const list = waiters;
    waiters = [];
    for (const w of list) {
      w.resolve(offset);
    }
  };

  return {
    isPaused: () => paused,
    pause: () => {
      paused = true;
    },
    resume: (confirmedOffset?: number) => {
      paused = false;
      pendingOffset = confirmedOffset;
      flush(confirmedOffset);
    },
    waitIfPaused: (
      signal?: AbortSignal,
      dc?: Pick<DataChannelLike, 'readyState' | 'addEventListener' | 'removeEventListener'>,
      channelClosedMessage = 'P2P channel closed during transfer'
    ): Promise<number | undefined> => {
      if (signal?.aborted) {
        return Promise.reject(createAbortError('P2P transfer aborted'));
      }
      if (!paused) {
        const offset = pendingOffset;
        pendingOffset = undefined;
        return Promise.resolve(offset);
      }
      if (dc && dc.readyState !== 'open') {
        return Promise.reject(new Error(channelClosedMessage));
      }
      return new Promise<number | undefined>((resolve, reject) => {
        const cleanup = () => {
          signal?.removeEventListener('abort', onAbort);
          dc?.removeEventListener('close', onClose);
          dc?.removeEventListener('error', onError);
          const idx = waiters.indexOf(entry);
          if (idx >= 0) waiters.splice(idx, 1);
        };
        const entry = {
          resolve: (offset?: number) => {
            cleanup();
            pendingOffset = undefined;
            resolve(offset);
          },
          reject: (err: unknown) => {
            cleanup();
            reject(err);
          },
        };
        const onAbort = () => entry.reject(createAbortError('P2P transfer aborted'));
        const onClose = () => entry.reject(new Error(channelClosedMessage));
        const onError = () => entry.reject(new Error('P2P channel error during transfer'));

        waiters.push(entry);
        signal?.addEventListener('abort', onAbort, { once: true });
        dc?.addEventListener('close', onClose);
        dc?.addEventListener('error', onError);
      });
    },
  };
}

export type DirectDropControlFrame =
  | { kind: 'pause'; fileId?: string; offset?: number }
  | { kind: 'resume'; fileId?: string; offset?: number }
  | { kind: 'resume_ack'; fileId?: string; offset: number };

export function sendDataChannelControlFrame(
  dc: Pick<DataChannelLike, 'readyState' | 'send'> | null | undefined,
  frame: DirectDropControlFrame
): boolean {
  if (!dc || dc.readyState !== 'open') return false;
  try {
    dc.send(JSON.stringify(frame));
    return true;
  } catch {
    return false;
  }
}

export interface DataChannelLike {
  readyState: RTCDataChannelState;
  bufferedAmount: number;
  bufferedAmountLowThreshold: number;
  binaryType: BinaryType;
  send: {
    (data: string): void;
    (data: ArrayBufferView<ArrayBuffer>): void;
  };
  close: () => void;
  addEventListener: (type: string, listener: EventListenerOrEventListenerObject) => void;
  removeEventListener: (type: string, listener: EventListenerOrEventListenerObject) => void;
  onopen: ((ev: Event) => unknown) | null;
  onmessage: ((ev: MessageEvent) => unknown) | null;
  onclose: ((ev: Event) => unknown) | null;
  onerror: ((ev: RTCErrorEvent) => unknown) | null;
}

export interface PeerConnectionLike {
  iceConnectionState: RTCIceConnectionState;
  sctp?: { maxMessageSize?: number } | null;
  close: () => void;
  onicecandidate: ((ev: RTCPeerConnectionIceEvent) => unknown) | null;
  oniceconnectionstatechange: ((ev: Event) => unknown) | null;
  ondatachannel: ((ev: RTCDataChannelEvent) => unknown) | null;
}

export interface FileLike {
  name: string;
  size: number;
  type: string;
  slice: (start?: number, end?: number) => { arrayBuffer: () => Promise<ArrayBuffer> };
}

export function calcEta(total: number, transferred: number, speedBps: number): number {
  if (speedBps <= 0 || total <= transferred) return 0;
  return (total - transferred) / speedBps;
}

/**
 * Awaits `bufferedamountlow` while racing against `dc` `close`, `dc` `error`,
 * and `signal` `abort` so wrapped `withTransferGuard` tasks always settle.
 */
export function waitForDataChannelDrain(
  dc: Pick<DataChannelLike, 'readyState' | 'bufferedAmount' | 'addEventListener' | 'removeEventListener'>,
  highWaterBytes: number = HIGH_WATER_BYTES,
  signal?: AbortSignal,
  channelClosedMessage: string = 'P2P channel closed during transfer'
): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError('P2P transfer aborted'));
  }
  if (dc.readyState !== 'open') {
    return Promise.reject(new Error(channelClosedMessage));
  }
  if (dc.bufferedAmount <= highWaterBytes) {
    return Promise.resolve();
  }

  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      dc.removeEventListener('bufferedamountlow', onLow);
      dc.removeEventListener('close', onClose);
      dc.removeEventListener('error', onError);
      signal?.removeEventListener('abort', onAbort);
    };
    const onLow = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      reject(new Error(channelClosedMessage));
    };
    const onError = () => {
      cleanup();
      reject(new Error('P2P channel error during transfer'));
    };
    const onAbort = () => {
      cleanup();
      reject(createAbortError('P2P transfer aborted'));
    };

    dc.addEventListener('bufferedamountlow', onLow);
    dc.addEventListener('close', onClose);
    dc.addEventListener('error', onError);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface StreamFileOptions {
  pc: Pick<PeerConnectionLike, 'sctp'>;
  dc: DataChannelLike;
  file: FileLike;
  signal: AbortSignal;
  fileId?: string;
  relativePath?: string;
  startOffset?: number;
  pauseGate?: PauseGate;
  eofSha256?: string;
  onPeerPause?: (offset: number) => void;
  onPeerResume?: (offset: number) => void;
  onResumeAck?: (offset: number) => void;
  highWaterBytes?: number;
  lowWaterBytes?: number;
  channelClosedMessage?: string;
  onProgress?: (progress: { transferred: number; speedBps: number; etaSecs: number }) => void;
  now?: () => number;
}

export async function streamFileOverDataChannel({
  pc,
  dc,
  file,
  signal,
  fileId,
  relativePath,
  startOffset = 0,
  pauseGate,
  eofSha256,
  onPeerPause,
  onPeerResume,
  onResumeAck,
  highWaterBytes = HIGH_WATER_BYTES,
  lowWaterBytes = LOW_WATER_BYTES,
  channelClosedMessage = 'P2P channel closed during transfer',
  onProgress,
  now = () => performance.now(),
}: StreamFileOptions): Promise<{ speedBps: number; bytesSent: number }> {
  if (signal.aborted) {
    throw createAbortError('P2P transfer aborted');
  }
  if (dc.readyState !== 'open') {
    throw new Error(channelClosedMessage);
  }

  const safeStartOffset =
    Number.isFinite(startOffset) && startOffset > 0
      ? Math.min(file.size, Math.floor(startOffset))
      : 0;

  const sctpMax = pc.sctp?.maxMessageSize ?? DEFAULT_CHUNK_BYTES;
  const chunkBytes = sctpMax >= MAX_CHUNK_BYTES ? MAX_CHUNK_BYTES : DEFAULT_CHUNK_BYTES;
  const startedAt = now();
  let lastUiTick = 0;
  let offset = safeStartOffset;
  let bytesSent = 0;

  const onControlMessage = (ev: Event) => {
    const msgEv = ev as MessageEvent;
    if (typeof msgEv.data !== 'string') return;
    try {
      const msg = JSON.parse(msgEv.data) as {
        kind?: string;
        offset?: number;
      };
      if (msg.kind === 'pause') {
        pauseGate?.pause();
        onPeerPause?.(
          typeof msg.offset === 'number' && Number.isFinite(msg.offset)
            ? Math.max(0, Math.min(file.size, Math.floor(msg.offset)))
            : offset
        );
      } else if (msg.kind === 'resume') {
        const nextOffset =
          typeof msg.offset === 'number' && Number.isFinite(msg.offset)
            ? Math.max(0, Math.min(file.size, Math.floor(msg.offset)))
            : offset;
        sendDataChannelControlFrame(dc, {
          kind: 'resume_ack',
          ...(fileId ? { fileId } : {}),
          offset: nextOffset,
        });
        pauseGate?.resume(nextOffset);
        onPeerResume?.(nextOffset);
      } else if (msg.kind === 'resume_ack') {
        const ackOffset =
          typeof msg.offset === 'number' && Number.isFinite(msg.offset)
            ? Math.max(0, Math.min(file.size, Math.floor(msg.offset)))
            : offset;
        pauseGate?.resume(ackOffset);
        onResumeAck?.(ackOffset);
      }
    } catch {
      // ignore malformed control frames
    }
  };

  dc.addEventListener('message', onControlMessage);
  try {
    dc.bufferedAmountLowThreshold = lowWaterBytes;
    dc.send(
      JSON.stringify({
        kind: 'meta',
        name: file.name,
        ...(relativePath ? { relativePath } : {}),
        ...(fileId ? { fileId } : {}),
        ...(safeStartOffset > 0 ? { startOffset: safeStartOffset } : {}),
        size: file.size,
        mime: file.type || 'application/octet-stream',
      })
    );

    while (offset < file.size) {
      if (signal.aborted) {
        throw createAbortError('P2P transfer aborted');
      }
      if (pauseGate?.isPaused()) {
        const resumedOffset = await pauseGate.waitIfPaused(signal, dc, channelClosedMessage);
        if (
          typeof resumedOffset === 'number' &&
          Number.isFinite(resumedOffset) &&
          resumedOffset >= 0 &&
          resumedOffset <= file.size
        ) {
          offset = Math.floor(resumedOffset);
        }
        continue;
      }
      const slabEnd = Math.min(file.size, offset + READ_SLAB_BYTES);
      const slab = new Uint8Array(await file.slice(offset, slabEnd).arrayBuffer());
      for (let pos = 0; pos < slab.byteLength; pos += chunkBytes) {
        if (signal.aborted) {
          throw createAbortError('P2P transfer aborted');
        }
        if (pauseGate?.isPaused()) {
          const resumedOffset = await pauseGate.waitIfPaused(signal, dc, channelClosedMessage);
          if (
            typeof resumedOffset === 'number' &&
            Number.isFinite(resumedOffset) &&
            resumedOffset >= 0 &&
            resumedOffset <= file.size &&
            Math.floor(resumedOffset) !== offset
          ) {
            offset = Math.floor(resumedOffset);
            break;
          }
        }
        if (dc.readyState !== 'open') {
          throw new Error(channelClosedMessage);
        }
        if (dc.bufferedAmount > highWaterBytes) {
          await waitForDataChannelDrain(dc, highWaterBytes, signal, channelClosedMessage);
        }
        if (signal.aborted) {
          throw createAbortError('P2P transfer aborted');
        }
        if (dc.readyState !== 'open') {
          throw new Error(channelClosedMessage);
        }
        const sliceEnd = Math.min(slab.byteLength, pos + chunkBytes);
        dc.send(slab.subarray(pos, sliceEnd));
        const sentLen = sliceEnd - pos;
        offset += sentLen;
        bytesSent += sentLen;

        const tick = now();
        if (onProgress && (tick - lastUiTick >= PROGRESS_THROTTLE_MS || offset >= file.size)) {
          lastUiTick = tick;
          const elapsedSec = Math.max(0.001, (tick - startedAt) / 1000);
          const speedBps = bytesSent / elapsedSec;
          onProgress({
            transferred: offset,
            speedBps,
            etaSecs: calcEta(file.size, offset, speedBps),
          });
        }
      }
    }

    if (signal.aborted) {
      throw createAbortError('P2P transfer aborted');
    }
    if (dc.readyState !== 'open') {
      throw new Error(channelClosedMessage);
    }

    dc.send(
      JSON.stringify({
        kind: 'eof',
        ...(fileId ? { fileId } : {}),
        size: file.size,
        ...(eofSha256 ? { sha256: eofSha256 } : {}),
      })
    );
    const totalSec = Math.max(0.001, (now() - startedAt) / 1000);
    return { speedBps: bytesSent / totalSec, bytesSent };
  } finally {
    dc.removeEventListener('message', onControlMessage);
  }
}

export interface ReceiverMeta {
  name: string;
  size: number;
  mime: string;
  fileId?: string;
  relativePath?: string;
  startOffset?: number;
}

export interface AttachReceiverChannelOptions {
  dc: DataChannelLike;
  pc?: PeerConnectionLike | null;
  signal: AbortSignal;
  recvChunksRef: { current: ArrayBuffer[] };
  stagingStore?: DirectDropStagingStore | null;
  stagingKey?: string;
  preserveOnDisconnect?: boolean;
  onOpen: () => void;
  onMeta: (meta: ReceiverMeta) => void;
  onProgress: (progress: { transferred: number; speedBps: number; etaSecs: number }) => void;
  onComplete: (result: {
    chunks: ArrayBuffer[];
    stagedBlob?: Blob;
    meta: ReceiverMeta;
    speedBps: number;
  }) => void;
  onTransportError: (error: string) => void;
  onDisconnectWithCheckpoint?: (info: { error: string; confirmedOffset: number }) => void;
  onPeerPause?: (confirmedOffset: number) => void;
  onPeerResume?: (confirmedOffset: number) => void;
  now?: () => number;
}

export function attachReceiverChannelHandlers({
  dc,
  pc,
  signal,
  recvChunksRef,
  stagingStore,
  stagingKey,
  preserveOnDisconnect = false,
  onOpen,
  onMeta,
  onProgress,
  onComplete,
  onTransportError,
  onDisconnectWithCheckpoint,
  onPeerPause,
  onPeerResume,
  now = () => performance.now(),
}: AttachReceiverChannelOptions): void {
  dc.binaryType = 'arraybuffer';
  const useStaging = Boolean(stagingStore && stagingKey);
  if (!preserveOnDisconnect && !useStaging) {
    recvChunksRef.current = [];
  }
  let recvBytes = useStaging && stagingKey ? (stagingStore?.getCheckpoint(stagingKey)?.receivedBytes ?? 0) : 0;
  if (!useStaging && preserveOnDisconnect) {
    for (const c of recvChunksRef.current) {
      recvBytes += c.byteLength;
    }
  }
  let sessionBytes = 0;
  let recvStart = now();
  let lastUiTick = 0;
  let settled = false;
  let writeChain: Promise<void> = Promise.resolve();
  let meta: ReceiverMeta = {
    name: 'download.bin',
    size: 0,
    mime: 'application/octet-stream',
  };

  const failIfActive = (error: string) => {
    if (settled || signal.aborted) return;
    settled = true;
    if ((preserveOnDisconnect || useStaging) && recvBytes > 0 && onDisconnectWithCheckpoint) {
      onDisconnectWithCheckpoint({ error, confirmedOffset: recvBytes });
      return;
    }
    if (!preserveOnDisconnect && !useStaging) {
      recvChunksRef.current = [];
      recvBytes = 0;
    }
    onTransportError(error);
  };

  dc.onopen = () => {
    if (settled || signal.aborted) return;
    recvStart = now();
    onOpen();
  };

  dc.onclose = () => {
    failIfActive('Connection closed before transfer finished');
  };

  dc.onerror = () => {
    failIfActive('P2P connection error during transfer');
  };

  if (pc) {
    pc.oniceconnectionstatechange = () => {
      if (
        pc.iceConnectionState === 'failed' ||
        pc.iceConnectionState === 'disconnected' ||
        pc.iceConnectionState === 'closed'
      ) {
        failIfActive('Peer disconnected during transfer');
      }
    };
  }

  dc.onmessage = (ev: MessageEvent) => {
    if (settled || signal.aborted) return;
    if (typeof ev.data === 'string') {
      try {
        const msg = JSON.parse(ev.data) as {
          kind?: string;
          name?: string;
          size?: number;
          mime?: string;
          fileId?: string;
          relativePath?: string;
          startOffset?: number;
          offset?: number;
          sha256?: string;
        };
        if (msg.kind === 'meta') {
          recvStart = now();
          sessionBytes = 0;
          const incomingStartOffset =
            typeof msg.startOffset === 'number' && Number.isFinite(msg.startOffset) && msg.startOffset > 0
              ? Math.floor(msg.startOffset)
              : 0;
          meta = {
            name: msg.name || 'download.bin',
            size: msg.size || 0,
            mime: msg.mime || 'application/octet-stream',
            fileId: msg.fileId,
            relativePath: msg.relativePath,
            startOffset: incomingStartOffset,
          };
          if (useStaging && stagingStore && stagingKey) {
            const shouldReset = incomingStartOffset === 0 && recvBytes === 0;
            if (incomingStartOffset > 0 && recvBytes === 0) {
              recvBytes = incomingStartOffset;
            }
            writeChain = writeChain.then(async () => {
              const cp = await stagingStore.begin({
                key: stagingKey,
                name: meta.name,
                size: meta.size,
                mime: meta.mime,
                reset: shouldReset,
              });
              recvBytes = Math.max(recvBytes, cp.receivedBytes + sessionBytes);
              if (incomingStartOffset > 0 && cp.receivedBytes !== incomingStartOffset) {
                sendDataChannelControlFrame(dc, {
                  kind: 'resume_ack',
                  ...(meta.fileId ? { fileId: meta.fileId } : {}),
                  offset: cp.receivedBytes,
                });
              }
            });
          } else if (incomingStartOffset === 0 && !preserveOnDisconnect) {
            recvChunksRef.current = [];
            recvBytes = 0;
          }
          onMeta(meta);
        } else if (msg.kind === 'pause') {
          onPeerPause?.(recvBytes);
        } else if (msg.kind === 'resume') {
          sendDataChannelControlFrame(dc, {
            kind: 'resume_ack',
            ...(meta.fileId ? { fileId: meta.fileId } : {}),
            offset: recvBytes,
          });
          onPeerResume?.(recvBytes);
        } else if (msg.kind === 'eof') {
          settled = true;
          const completedMeta = msg.fileId ? { ...meta, fileId: msg.fileId } : meta;
          const expectedSize =
            typeof msg.size === 'number' && msg.size > 0 ? msg.size : completedMeta.size;
          const expectedSha256 = typeof msg.sha256 === 'string' && msg.sha256 ? msg.sha256 : undefined;
          const finishComplete = async () => {
            await writeChain;
            if (signal.aborted) return;
            const totalSec = Math.max(0.001, (now() - recvStart) / 1000);
            const effectiveBytes = sessionBytes > 0 ? sessionBytes : completedMeta.size;
            if (useStaging && stagingStore && stagingKey) {
              const { blob } = await stagingStore.verifyAndReadBlob(
                stagingKey,
                expectedSize,
                expectedSha256
              );
              await stagingStore.clear(stagingKey);
              recvBytes = 0;
              onComplete({
                chunks: [],
                stagedBlob: blob,
                meta: completedMeta,
                speedBps: effectiveBytes / totalSec,
              });
              return;
            }
            const chunks = recvChunksRef.current;
            if (expectedSize > 0 && recvBytes !== expectedSize) {
              throw new Error(
                `Integrity check failed: expected ${expectedSize} bytes, got ${recvBytes} bytes`
              );
            }
            if (expectedSha256) {
              const check = await verifyTransferIntegrity(
                new Blob(chunks, { type: completedMeta.mime }),
                expectedSize,
                expectedSha256
              );
              if (!check.valid) {
                throw new Error(check.error || 'Integrity check failed: SHA-256 hash mismatch');
              }
            }
            recvChunksRef.current = [];
            recvBytes = 0;
            onComplete({
              chunks,
              meta: completedMeta,
              speedBps: effectiveBytes / totalSec,
            });
          };
          if (!useStaging && !expectedSha256 && (expectedSize <= 0 || recvBytes === expectedSize)) {
            // Fast synchronous path for non-staged, non-hashed transfers (preserves synchronous unit tests)
            const totalSec = Math.max(0.001, (now() - recvStart) / 1000);
            const chunks = recvChunksRef.current;
            recvChunksRef.current = [];
            recvBytes = 0;
            onComplete({
              chunks,
              meta: completedMeta,
              speedBps: completedMeta.size / totalSec,
            });
          } else {
            void finishComplete().catch((err) => {
              const errMsg =
                err instanceof Error && err.message
                  ? err.message
                  : 'Transfer integrity check failed';
              onTransportError(errMsg);
            });
          }
        }
      } catch {
        // ignore malformed control frames
      }
      return;
    }

    if (ev.data instanceof ArrayBuffer) {
      const chunkBuf = ev.data;
      recvBytes += chunkBuf.byteLength;
      sessionBytes += chunkBuf.byteLength;
      if (useStaging && stagingStore && stagingKey) {
        writeChain = writeChain.then(async () => {
          try {
            await stagingStore.appendChunk(stagingKey, chunkBuf);
          } catch {
            // Staging write failed (e.g. quota); fall back to in-memory chunk buffer
            recvChunksRef.current.push(chunkBuf);
          }
        });
      } else {
        recvChunksRef.current.push(chunkBuf);
      }
      const tick = now();
      if (tick - lastUiTick >= PROGRESS_THROTTLE_MS) {
        lastUiTick = tick;
        const elapsedSec = Math.max(0.001, (tick - recvStart) / 1000);
        const speedBps = sessionBytes / elapsedSec;
        onProgress({
          transferred: recvBytes,
          speedBps,
          etaSecs: calcEta(meta.size, recvBytes, speedBps),
        });
      }
    }
  };
}

export interface TransferTransportHandle {
  transferId: string;
  controller: AbortController;
  signal: AbortSignal;
  pc: PeerConnectionLike | null;
  dc: DataChannelLike | null;
  xhr: XMLHttpRequest | null;
  pauseGate: PauseGate | null;
  inviteTimer: ReturnType<typeof setTimeout> | null;
  fallbackTimer: ReturnType<typeof setTimeout> | null;
}

/**
 * Keyed by `transferId`, owns all imperative transport handles for a transfer so
 * leaving an active phase or switching transfers deterministically tears down every resource.
 */
export class DirectDropTransportRegistry {
  private readonly handles = new Map<string, TransferTransportHandle>();
  private readonly recvChunksRef: { current: ArrayBuffer[] };

  constructor(recvChunksRef: { current: ArrayBuffer[] }) {
    this.recvChunksRef = recvChunksRef;
  }

  get(transferId: string): TransferTransportHandle | undefined {
    return this.handles.get(transferId);
  }

  getOrCreate(transferId: string): TransferTransportHandle {
    const existing = this.handles.get(transferId);
    if (existing && !existing.signal.aborted) {
      return existing;
    }
    const controller = new AbortController();
    const handle: TransferTransportHandle = {
      transferId,
      controller,
      signal: controller.signal,
      pc: null,
      dc: null,
      xhr: null,
      pauseGate: null,
      inviteTimer: null,
      fallbackTimer: null,
    };
    this.handles.set(transferId, handle);
    return handle;
  }

  clearInviteTimer(transferId: string): void {
    const handle = this.handles.get(transferId);
    if (!handle || handle.inviteTimer === null) return;
    clearTimeout(handle.inviteTimer);
    handle.inviteTimer = null;
  }

  clearFallbackTimer(transferId: string): void {
    const handle = this.handles.get(transferId);
    if (!handle || handle.fallbackTimer === null) return;
    clearTimeout(handle.fallbackTimer);
    handle.fallbackTimer = null;
  }

  private teardownP2PHandle(handle: TransferTransportHandle, preserveRecvChunks = false): void {
    if (handle.fallbackTimer !== null) {
      clearTimeout(handle.fallbackTimer);
      handle.fallbackTimer = null;
    }
    if (handle.dc) {
      handle.dc.onopen = null;
      handle.dc.onmessage = null;
      handle.dc.onclose = null;
      handle.dc.onerror = null;
      try {
        handle.dc.close();
      } catch {
        // ignore close errors
      }
      handle.dc = null;
    }
    if (handle.pc) {
      handle.pc.onicecandidate = null;
      handle.pc.oniceconnectionstatechange = null;
      handle.pc.ondatachannel = null;
      try {
        handle.pc.close();
      } catch {
        // ignore close errors
      }
      handle.pc = null;
    }
    if (!preserveRecvChunks) {
      this.recvChunksRef.current = [];
    }
  }

  teardownP2P(transferId: string, preserveRecvChunks = false): void {
    const handle = this.handles.get(transferId);
    if (!handle) return;
    this.teardownP2PHandle(handle, preserveRecvChunks);
  }

  teardown(transferId: string): void {
    const handle = this.handles.get(transferId);
    if (!handle) return;
    this.handles.delete(transferId);
    if (!handle.controller.signal.aborted) {
      handle.controller.abort();
    }
    if (handle.inviteTimer !== null) {
      clearTimeout(handle.inviteTimer);
      handle.inviteTimer = null;
    }
    this.teardownP2PHandle(handle);
    if (handle.xhr) {
      try {
        handle.xhr.abort();
      } catch {
        // ignore abort errors
      }
      handle.xhr = null;
    }
  }

  teardownAll(): void {
    for (const id of [...this.handles.keys()]) {
      this.teardown(id);
    }
    this.recvChunksRef.current = [];
  }
}
