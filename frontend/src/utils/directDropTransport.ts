import { createAbortError } from './abortError.ts';

export const READ_SLAB_BYTES = 1024 * 1024;
export const DEFAULT_CHUNK_BYTES = 64 * 1024;
export const MAX_CHUNK_BYTES = 128 * 1024;
export const HIGH_WATER_BYTES = 4 * 1024 * 1024;
export const LOW_WATER_BYTES = 1024 * 1024;
export const PROGRESS_THROTTLE_MS = 100;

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
  highWaterBytes = HIGH_WATER_BYTES,
  lowWaterBytes = LOW_WATER_BYTES,
  channelClosedMessage = 'P2P channel closed during transfer',
  onProgress,
  now = () => performance.now(),
}: StreamFileOptions): Promise<{ speedBps: number }> {
  if (signal.aborted) {
    throw createAbortError('P2P transfer aborted');
  }
  if (dc.readyState !== 'open') {
    throw new Error(channelClosedMessage);
  }

  const sctpMax = pc.sctp?.maxMessageSize ?? DEFAULT_CHUNK_BYTES;
  const chunkBytes = sctpMax >= MAX_CHUNK_BYTES ? MAX_CHUNK_BYTES : DEFAULT_CHUNK_BYTES;
  const startedAt = now();
  let lastUiTick = 0;

  dc.bufferedAmountLowThreshold = lowWaterBytes;
  dc.send(
    JSON.stringify({
      kind: 'meta',
      name: file.name,
      ...(relativePath ? { relativePath } : {}),
      ...(fileId ? { fileId } : {}),
      size: file.size,
      mime: file.type || 'application/octet-stream',
    })
  );

  let offset = 0;
  while (offset < file.size) {
    if (signal.aborted) {
      throw createAbortError('P2P transfer aborted');
    }
    const slabEnd = Math.min(file.size, offset + READ_SLAB_BYTES);
    const slab = new Uint8Array(await file.slice(offset, slabEnd).arrayBuffer());
    for (let pos = 0; pos < slab.byteLength; pos += chunkBytes) {
      if (signal.aborted) {
        throw createAbortError('P2P transfer aborted');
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
      offset += sliceEnd - pos;

      const tick = now();
      if (onProgress && (tick - lastUiTick >= PROGRESS_THROTTLE_MS || offset >= file.size)) {
        lastUiTick = tick;
        const elapsedSec = Math.max(0.001, (tick - startedAt) / 1000);
        const speedBps = offset / elapsedSec;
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

  dc.send(JSON.stringify(fileId ? { kind: 'eof', fileId } : { kind: 'eof' }));
  const totalSec = Math.max(0.001, (now() - startedAt) / 1000);
  return { speedBps: file.size / totalSec };
}

export interface ReceiverMeta {
  name: string;
  size: number;
  mime: string;
  fileId?: string;
  relativePath?: string;
}

export interface AttachReceiverChannelOptions {
  dc: DataChannelLike;
  pc?: PeerConnectionLike | null;
  signal: AbortSignal;
  recvChunksRef: { current: ArrayBuffer[] };
  onOpen: () => void;
  onMeta: (meta: ReceiverMeta) => void;
  onProgress: (progress: { transferred: number; speedBps: number; etaSecs: number }) => void;
  onComplete: (result: { chunks: ArrayBuffer[]; meta: ReceiverMeta; speedBps: number }) => void;
  onTransportError: (error: string) => void;
  now?: () => number;
}

export function attachReceiverChannelHandlers({
  dc,
  pc,
  signal,
  recvChunksRef,
  onOpen,
  onMeta,
  onProgress,
  onComplete,
  onTransportError,
  now = () => performance.now(),
}: AttachReceiverChannelOptions): void {
  dc.binaryType = 'arraybuffer';
  recvChunksRef.current = [];
  let recvBytes = 0;
  let recvStart = now();
  let lastUiTick = 0;
  let settled = false;
  let meta: ReceiverMeta = {
    name: 'download.bin',
    size: 0,
    mime: 'application/octet-stream',
  };

  const failIfActive = (error: string) => {
    if (settled || signal.aborted) return;
    settled = true;
    recvChunksRef.current = [];
    recvBytes = 0;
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
        };
        if (msg.kind === 'meta') {
          recvStart = now();
          meta = {
            name: msg.name || 'download.bin',
            size: msg.size || 0,
            mime: msg.mime || 'application/octet-stream',
            fileId: msg.fileId,
            relativePath: msg.relativePath,
          };
          onMeta(meta);
        } else if (msg.kind === 'eof') {
          settled = true;
          const totalSec = Math.max(0.001, (now() - recvStart) / 1000);
          const chunks = recvChunksRef.current;
          recvChunksRef.current = [];
          recvBytes = 0;
          const completedMeta = msg.fileId ? { ...meta, fileId: msg.fileId } : meta;
          onComplete({
            chunks,
            meta: completedMeta,
            speedBps: meta.size / totalSec,
          });
        }
      } catch {
        // ignore malformed control frames
      }
      return;
    }

    if (ev.data instanceof ArrayBuffer) {
      recvChunksRef.current.push(ev.data);
      recvBytes += ev.data.byteLength;
      const tick = now();
      if (tick - lastUiTick >= PROGRESS_THROTTLE_MS) {
        lastUiTick = tick;
        const elapsedSec = Math.max(0.001, (tick - recvStart) / 1000);
        const speedBps = recvBytes / elapsedSec;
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

  teardownP2P(transferId: string): void {
    const handle = this.handles.get(transferId);
    if (!handle) return;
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
    this.recvChunksRef.current = [];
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
    if (handle.xhr) {
      try {
        handle.xhr.abort();
      } catch {
        // ignore abort errors
      }
      handle.xhr = null;
    }
    this.recvChunksRef.current = [];
  }

  teardownAll(): void {
    for (const id of [...this.handles.keys()]) {
      this.teardown(id);
    }
    this.recvChunksRef.current = [];
  }
}
