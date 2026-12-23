/**
 * Dedicated Web Worker providing Safari-compatible OPFS random-access writes
 * via FileSystemSyncAccessHandle when FileSystemFileHandle.createWritable is unavailable.
 */

export type OpfsWorkerRequest =
  | {
      type: 'open';
      id: number;
      dirName: string;
      fileName: string;
      keepExistingData: boolean;
    }
  | {
      type: 'write';
      id: number;
      position: number;
      data: ArrayBuffer;
    }
  | {
      type: 'close';
      id: number;
    }
  | {
      type: 'remove';
      id: number;
      dirName: string;
      fileName: string;
    };

export type OpfsWorkerResponse =
  | {
      type: 'ok';
      id: number;
    }
  | {
      type: 'error';
      id: number;
      name: string;
      message: string;
    };

interface SyncAccessHandleLike {
  write: (buffer: ArrayBufferView, options?: { at?: number }) => number;
  truncate?: (newSize: number) => void;
  flush: () => void;
  close: () => void;
}

interface OpfsFileHandleLike {
  createSyncAccessHandle: () => Promise<SyncAccessHandleLike>;
}

interface OpfsDirectoryHandleLike {
  getDirectoryHandle: (name: string, options?: { create?: boolean }) => Promise<OpfsDirectoryHandleLike>;
  getFileHandle: (name: string, options?: { create?: boolean }) => Promise<OpfsFileHandleLike>;
  removeEntry: (name: string) => Promise<void>;
}

interface WorkerGlobalLike {
  location?: {
    origin?: string;
  };
  navigator?: {
    storage?: {
      getDirectory?: () => Promise<OpfsDirectoryHandleLike>;
    };
  };
  addEventListener: (type: 'message', listener: (event: MessageEvent<OpfsWorkerRequest>) => void) => void;
  postMessage: (message: OpfsWorkerResponse) => void;
}

const workerScope = self as unknown as WorkerGlobalLike;
let activeHandle: SyncAccessHandleLike | null = null;
let operationQueue: Promise<void> = Promise.resolve();

function closeActiveHandle(): void {
  if (!activeHandle) return;
  const handle = activeHandle;
  activeHandle = null;
  try {
    handle.flush();
  } catch {
    // Ignore flush error during teardown
  }
  try {
    handle.close();
  } catch {
    // Ignore close error during teardown
  }
}

async function handleRequest(msg: OpfsWorkerRequest): Promise<void> {
  try {
    if (msg.type === 'open') {
      closeActiveHandle();
      const getDirectory = workerScope.navigator?.storage?.getDirectory;
      if (typeof getDirectory !== 'function') {
        throw new Error('OPFS storage.getDirectory is unavailable in worker');
      }
      const root = await getDirectory.call(workerScope.navigator?.storage);
      const dir = await root.getDirectoryHandle(msg.dirName, { create: true });
      const fileHandle = await dir.getFileHandle(msg.fileName, { create: !msg.keepExistingData });
      if (typeof fileHandle.createSyncAccessHandle !== 'function') {
        throw new Error('OPFS createSyncAccessHandle is unavailable in worker');
      }
      const syncHandle = await fileHandle.createSyncAccessHandle();
      if (!msg.keepExistingData && typeof syncHandle.truncate === 'function') {
        syncHandle.truncate(0);
      }
      activeHandle = syncHandle;
      workerScope.postMessage({ type: 'ok', id: msg.id });
      return;
    }

    if (msg.type === 'write') {
      if (!activeHandle) {
        throw new Error('OPFS sync access handle is not open');
      }
      const view = new Uint8Array(msg.data);
      const written = activeHandle.write(view, { at: msg.position });
      if (written !== view.byteLength) {
        throw new Error(`Incomplete OPFS write: expected ${view.byteLength} bytes, wrote ${written}`);
      }
      workerScope.postMessage({ type: 'ok', id: msg.id });
      return;
    }

    if (msg.type === 'close') {
      closeActiveHandle();
      workerScope.postMessage({ type: 'ok', id: msg.id });
      return;
    }

    if (msg.type === 'remove') {
      closeActiveHandle();
      const getDirectory = workerScope.navigator?.storage?.getDirectory;
      if (typeof getDirectory === 'function') {
        try {
          const root = await getDirectory.call(workerScope.navigator?.storage);
          const dir = await root.getDirectoryHandle(msg.dirName, { create: false });
          await dir.removeEntry(msg.fileName);
        } catch {
          // File or directory already removed
        }
      }
      workerScope.postMessage({ type: 'ok', id: msg.id });
    }
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err || 'OPFS worker error'));
    workerScope.postMessage({
      type: 'error',
      id: msg.id,
      name: error.name || 'Error',
      message: error.message || 'OPFS worker error',
    });
  }
}

workerScope.addEventListener('message', (event: MessageEvent<OpfsWorkerRequest>) => {
  if (event.origin && event.origin !== workerScope.location?.origin) return;
  const msg = event.data;
  if (!msg || typeof msg !== 'object') return;
  operationQueue = operationQueue.then(() => handleRequest(msg));
});
