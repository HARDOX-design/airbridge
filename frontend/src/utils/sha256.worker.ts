import { Sha256Hasher, STREAM_SHA256_CHUNK_SIZE } from './sha256';

export type Sha256WorkerRequest =
  | {
      type: 'hash';
      id: number;
      file: Blob;
      chunkSize?: number;
    }
  | {
      type: 'init';
      id: number;
    }
  | {
      type: 'update';
      id: number;
      seq: number;
      data: ArrayBuffer;
      byteOffset?: number;
      byteLength?: number;
    }
  | {
      type: 'digest';
      id: number;
    }
  | {
      type: 'abort';
      id: number;
    };

export type Sha256WorkerResponse =
  | {
      type: 'ack';
      id: number;
      seq: number;
    }
  | {
      type: 'result';
      id: number;
      digest: string;
    }
  | {
      type: 'error';
      id: number;
      name: string;
      message: string;
    };

interface WorkerGlobalLike {
  location?: { origin: string };
  addEventListener: (type: 'message', listener: (event: MessageEvent<Sha256WorkerRequest>) => void) => void;
  postMessage: (message: Sha256WorkerResponse) => void;
}

const workerScope = self as unknown as WorkerGlobalLike;
const abortedIds = new Set<number>();
const streamingSessions = new Map<number, Sha256Hasher>();
let activeTaskId: number | null = null;

async function handleHashRequest(id: number, file: Blob, rawChunkSize?: number): Promise<void> {
  const chunkSize = rawChunkSize ? Math.max(64 * 1024, rawChunkSize) : STREAM_SHA256_CHUNK_SIZE;
  activeTaskId = id;

  try {
    const hasher = new Sha256Hasher();
    for (let offset = 0; offset < file.size; offset += chunkSize) {
      if (abortedIds.has(id)) {
        workerScope.postMessage({
          type: 'error',
          id,
          name: 'AbortError',
          message: 'Transfer aborted',
        });
        return;
      }
      const slice = file.slice(offset, Math.min(file.size, offset + chunkSize));
      const buffer = await slice.arrayBuffer();
      if (abortedIds.has(id)) {
        workerScope.postMessage({
          type: 'error',
          id,
          name: 'AbortError',
          message: 'Transfer aborted',
        });
        return;
      }
      hasher.update(new Uint8Array(buffer));
    }

    if (abortedIds.has(id)) {
      workerScope.postMessage({
        type: 'error',
        id,
        name: 'AbortError',
        message: 'Transfer aborted',
      });
      return;
    }

    workerScope.postMessage({
      type: 'result',
      id,
      digest: hasher.digestHex(),
    });
  } catch (err) {
    const name = err instanceof Error ? err.name : 'Error';
    const message = err instanceof Error ? err.message : String(err);
    workerScope.postMessage({
      type: 'error',
      id,
      name,
      message,
    });
  } finally {
    if (activeTaskId === id) {
      activeTaskId = null;
    }
    abortedIds.delete(id);
  }
}

workerScope.addEventListener('message', (event: MessageEvent<Sha256WorkerRequest>) => {
  // Dedicated Workers receive empty origin from their owning context per HTML spec
  if (event.origin && workerScope.location && event.origin !== workerScope.location.origin) return;
  const data = event.data;
  if (!data) return;

  if (data.type === 'abort') {
    streamingSessions.delete(data.id);
    if (activeTaskId === data.id) {
      abortedIds.add(data.id);
    }
    return;
  }

  if (data.type === 'init') {
    streamingSessions.set(data.id, new Sha256Hasher());
    workerScope.postMessage({
      type: 'ack',
      id: data.id,
      seq: 0,
    });
    return;
  }

  if (data.type === 'update') {
    const hasher = streamingSessions.get(data.id);
    if (!hasher) {
      workerScope.postMessage({
        type: 'error',
        id: data.id,
        name: 'Error',
        message: 'Unknown SHA-256 streaming session',
      });
      return;
    }
    try {
      const byteOffset = data.byteOffset ?? 0;
      const byteLength = data.byteLength ?? data.data.byteLength - byteOffset;
      if (byteLength > 0) {
        hasher.update(new Uint8Array(data.data, byteOffset, byteLength));
      }
      workerScope.postMessage({
        type: 'ack',
        id: data.id,
        seq: data.seq,
      });
    } catch (err) {
      streamingSessions.delete(data.id);
      const name = err instanceof Error ? err.name : 'Error';
      const message = err instanceof Error ? err.message : String(err);
      workerScope.postMessage({
        type: 'error',
        id: data.id,
        name,
        message,
      });
    }
    return;
  }

  if (data.type === 'digest') {
    const hasher = streamingSessions.get(data.id);
    if (!hasher) {
      workerScope.postMessage({
        type: 'error',
        id: data.id,
        name: 'Error',
        message: 'Unknown SHA-256 streaming session',
      });
      return;
    }
    streamingSessions.delete(data.id);
    try {
      workerScope.postMessage({
        type: 'result',
        id: data.id,
        digest: hasher.digestHex(),
      });
    } catch (err) {
      const name = err instanceof Error ? err.name : 'Error';
      const message = err instanceof Error ? err.message : String(err);
      workerScope.postMessage({
        type: 'error',
        id: data.id,
        name,
        message,
      });
    }
    return;
  }

  if (data.type === 'hash') {
    void handleHashRequest(data.id, data.file, data.chunkSize);
  }
});
