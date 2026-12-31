import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { createServer, type ViteDevServer } from 'vite';

function sha256Hex(data: Uint8Array): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function makePatternBytes(size: number, seed = 17): Uint8Array<ArrayBuffer> {
  const buf = new Uint8Array(new ArrayBuffer(size));
  for (let i = 0; i < size; i += 65536) {
    buf[i] = ((i / 65536) + seed) & 0xff;
  }
  if (size > 0) {
    buf[0] = (seed + 5) & 0xff;
    buf[size - 1] = (seed + 13) & 0xff;
  }
  return buf;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for condition');
    }
    await delay(10);
  }
}

interface MockOpfsFileState {
  bytes: Uint8Array;
  writeCalls: number;
  closeCalls: number;
  abortCalls: number;
  keepExistingCalls: boolean[];
}

function createMockOpfsEnv(options: {
  quota?: number;
  usage?: number;
  supportCreateWritable?: boolean;
  rejectGetDirectory?: boolean;
} = {}) {
  const files = new Map<string, MockOpfsFileState>();
  const removedFiles: string[] = [];
  const supportCreateWritable = options.supportCreateWritable ?? true;

  const ensureFile = (name: string, create: boolean): MockOpfsFileState => {
    let existing = files.get(name);
    if (!existing) {
      if (!create) {
        const err = new Error(`OPFS file not found: ${name}`);
        err.name = 'NotFoundError';
        throw err;
      }
      existing = {
        bytes: new Uint8Array(0),
        writeCalls: 0,
        closeCalls: 0,
        abortCalls: 0,
        keepExistingCalls: [],
      };
      files.set(name, existing);
    }
    return existing;
  };

  const writeAt = (state: MockOpfsFileState, position: number, data: Uint8Array) => {
    const end = position + data.byteLength;
    if (end > state.bytes.byteLength) {
      const grown = new Uint8Array(end);
      grown.set(state.bytes, 0);
      state.bytes = grown;
    }
    state.bytes.set(data, position);
    state.writeCalls += 1;
  };

  const stagingDir = {
    async getFileHandle(name: string, opts?: { create?: boolean }) {
      const state = ensureFile(name, Boolean(opts?.create));
      const handle: Record<string, unknown> = {
        name,
        async getFile() {
          return new Blob([state.bytes.slice()]);
        },
      };
      if (supportCreateWritable) {
        handle.createWritable = async (wOpts?: { keepExistingData?: boolean }) => {
          const keepExisting = Boolean(wOpts?.keepExistingData);
          state.keepExistingCalls.push(keepExisting);
          if (!keepExisting) {
            state.bytes = new Uint8Array(0);
          }
          return {
            async write(chunk: { type: 'write'; position: number; data: Uint8Array }) {
              writeAt(state, chunk.position, chunk.data);
            },
            async close() {
              state.closeCalls += 1;
            },
            async abort() {
              state.abortCalls += 1;
            },
          };
        };
      }
      return handle;
    },
    async removeEntry(name: string) {
      if (!files.has(name)) {
        const err = new Error(`OPFS entry not found: ${name}`);
        err.name = 'NotFoundError';
        throw err;
      }
      files.delete(name);
      removedFiles.push(name);
    },
    async *entries() {
      for (const name of files.keys()) {
        yield [name, { kind: 'file', name }] as [string, { kind: string; name: string }];
      }
    },
  };

  const rootDir = {
    async getDirectoryHandle(name: string, opts?: { create?: boolean }) {
      assert.equal(name, 'airbridge-download-staging');
      if (!opts?.create && files.size === 0 && removedFiles.length === 0) {
        return stagingDir;
      }
      return stagingDir;
    },
  };

  const storage = {
    async estimate() {
      return {
        quota: options.quota ?? 1024 * 1024 * 1024, // 1 GiB default
        usage: options.usage ?? 0,
      };
    },
    async getDirectory() {
      if (options.rejectGetDirectory) {
        const err = new Error('OPFS unavailable in private browsing');
        err.name = 'SecurityError';
        throw err;
      }
      return rootDir;
    },
  };

  return {
    storage,
    files,
    removedFiles,
    writeAt,
    ensureFile,
    stagingDir,
  };
}

function createMockLocksEnv() {
  const heldLocks = new Set<string>();
  const locks = {
    async request(
      name: string,
      opts: { mode?: 'exclusive' | 'shared'; ifAvailable?: boolean },
      callback: (lock: unknown | null) => Promise<void> | void
    ) {
      if (heldLocks.has(name)) {
        if (opts.ifAvailable) {
          await callback(null);
          return;
        }
        throw new Error(`Lock already held: ${name}`);
      }
      heldLocks.add(name);
      try {
        await callback({ name, mode: opts.mode ?? 'exclusive' });
      } finally {
        heldLocks.delete(name);
      }
    },
  };
  return { locks, heldLocks };
}

describe('OPFS staging for resumable Service Worker downloads', () => {
  let vite: ViteDevServer;
  let downloadMod: typeof import('../src/utils/download.ts');
  let opfsMod: typeof import('../src/utils/opfsStaging.ts');
  let managerMod: typeof import('../src/utils/transferManager.ts');
  let shaMod: typeof import('../src/utils/sha256.ts');

  const originalWindow = (globalThis as any).window;
  const originalDocument = (globalThis as any).document;
  const originalFetch = globalThis.fetch;
  const originalWorker = (globalThis as any).Worker;
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  let windowListeners: Map<string, Set<() => void>>;

  before(async () => {
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Firefox/134.0',
        platform: 'MacIntel',
        maxTouchPoints: 0,
      },
      configurable: true,
      writable: true,
    });

    vite = await createServer({
      root: new URL('..', import.meta.url).pathname,
      server: { middlewareMode: true, hmr: false },
      appType: 'custom',
      logLevel: 'silent',
    });
    downloadMod = (await vite.ssrLoadModule('/src/utils/download.ts')) as typeof import('../src/utils/download.ts');
    opfsMod = (await vite.ssrLoadModule('/src/utils/opfsStaging.ts')) as typeof import('../src/utils/opfsStaging.ts');
    managerMod = (await vite.ssrLoadModule('/src/utils/transferManager.ts')) as typeof import('../src/utils/transferManager.ts');
    shaMod = (await vite.ssrLoadModule('/src/utils/sha256.ts')) as typeof import('../src/utils/sha256.ts');
  });

  after(async () => {
    await vite?.close();
    if (originalNavigator) {
      Object.defineProperty(globalThis, 'navigator', originalNavigator);
    }
  });

  beforeEach(() => {
    windowListeners = new Map();
  });

  afterEach(() => {
    shaMod.terminateSha256WorkerPool();
    globalThis.fetch = originalFetch;
    (globalThis as any).window = originalWindow;
    (globalThis as any).document = originalDocument;
    (globalThis as any).Worker = originalWorker;
    if (originalNavigator) {
      Object.defineProperty(globalThis, 'navigator', originalNavigator);
    }
  });

  function setupBrowserEnv(options: {
    userAgent?: string;
    platform?: string;
    maxTouchPoints?: number;
    storage?: ReturnType<typeof createMockOpfsEnv>['storage'];
    locks?: ReturnType<typeof createMockLocksEnv>['locks'];
    withServiceWorker?: boolean;
  } = {}) {
    const receivedChunks: Uint8Array[] = [];
    let swEnded = false;
    let swRegisterCount = 0;
    let swPort: MessagePort | null = null;
    let clickedHref = '';

    const controllerStub = {
      postMessage(msg: any, transfer?: Transferable[]) {
        assert.equal(msg.type, 'AIRBRIDGE_SW_DOWNLOAD_REGISTER');
        swRegisterCount += 1;
        swPort = transfer?.[0] as MessagePort;
        assert.ok(swPort);
        swPort.onmessage = (ev: MessageEvent) => {
          const item = ev.data;
          if (item.type === 'chunk') {
            receivedChunks.push(new Uint8Array(item.data));
            swPort?.postMessage({ type: 'pull' });
          } else if (item.type === 'end') {
            swEnded = true;
            swPort?.postMessage({ type: 'done' });
            swPort?.close();
          }
        };
        queueMicrotask(() => swPort?.postMessage({ type: 'ready', id: msg.id }));
      },
    };

    const navValue: Record<string, unknown> = {
      userAgent:
        options.userAgent ??
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:134.0) Gecko/20100101 Firefox/134.0',
      platform: options.platform ?? 'MacIntel',
      maxTouchPoints: options.maxTouchPoints ?? 0,
    };
    if (options.withServiceWorker !== false) {
      navValue.serviceWorker = { controller: controllerStub };
    }
    if (options.storage) {
      navValue.storage = options.storage;
    }
    if (options.locks) {
      navValue.locks = options.locks;
    }

    Object.defineProperty(globalThis, 'navigator', {
      value: navValue,
      configurable: true,
      writable: true,
    });

    (globalThis as any).window = {
      location: {
        origin: 'https://192.168.1.50:5443',
        hostname: '192.168.1.50',
        protocol: 'https:',
        pathname: '/',
      },
      addEventListener(event: string, fn: () => void) {
        if (!windowListeners.has(event)) windowListeners.set(event, new Set());
        windowListeners.get(event)!.add(fn);
      },
      removeEventListener(event: string, fn: () => void) {
        windowListeners.get(event)?.delete(fn);
      },
      URL: globalThis.URL,
    };

    (globalThis as any).document = {
      visibilityState: 'visible',
      addEventListener() {},
      removeEventListener() {},
      createElement(tag: string) {
        return {
          tagName: tag.toUpperCase(),
          src: '',
          href: '',
          download: '',
          tabIndex: 0,
          style: {},
          setAttribute() {},
          remove() {},
          click() {},
        };
      },
      body: {
        appendChild(el: { src?: string }) {
          if (el.src && el.src.startsWith('/sw-download/')) {
            clickedHref = el.src;
            queueMicrotask(() => swPort?.postMessage({ type: 'start' }));
          }
        },
        removeChild() {},
      },
    };

    return {
      receivedChunks,
      isSwEnded: () => swEnded,
      getSwRegisterCount: () => swRegisterCount,
      getClickedHref: () => clickedHref,
    };
  }

  it('stages Desktop Tier 2a (>= 64 MB) download in OPFS, preserves ranges across pause/resume, verifies SHA-256, exports once via SW, and deletes staging file', async () => {
    const fileSize = 64 * 1024 * 1024; // 64 MiB -> 8 ranges of 8 MiB
    const payload = makePatternBytes(fileSize, 31);
    const expectedSha = sha256Hex(payload);
    const opfs = createMockOpfsEnv({ quota: 512 * 1024 * 1024, usage: 0 });
    const locks = createMockLocksEnv();
    const env = setupBrowserEnv({ storage: opfs.storage, locks: locks.locks });

    assert.equal(downloadMod.canDownloadUseParallelRanges('/api/files/movie.mp4', fileSize), true);

    const requestedRangesFirstAttempt: string[] = [];
    const checkpoint = downloadMod.createDownloadCheckpoint(fileSize);
    const pauseController = new AbortController();
    let pauseRequested = false;
    let resolveRange0Done!: () => void;
    const range0Done = new Promise<void>((resolve) => {
      resolveRange0Done = resolve;
    });

    globalThis.fetch = (async (input: any, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : String(input?.url || '');
      if (url.includes('/api/office/download-token')) {
        return new Response(JSON.stringify({ token: 'tok', expiresInMs: 120000 }), { status: 200 });
      }
      const headers = new Headers(init?.headers);
      const rangeHdr = headers.get('Range') || '';
      requestedRangesFirstAttempt.push(rangeHdr);
      const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHdr)!;
      const start = Number(match[1]);
      const end = Number(match[2]);

      if (start > 0) {
        await range0Done;
        if (!pauseRequested) {
          pauseRequested = true;
          pauseController.abort('pause');
        }
        throw downloadMod.createAbortError('Paused');
      }

      return new Response(payload.subarray(start, end + 1), {
        status: 206,
        headers: {
          'Content-Range': `bytes ${start}-${end}/${fileSize}`,
          'X-Content-SHA256': expectedSha,
          'X-AirBridge-Resume-Token': 'opfs-lease-1',
        },
      });
    }) as typeof fetch;

    const firstAttempt = await downloadMod.downloadFileSafely(
      '/api/files/movie.mp4',
      'movie.mp4',
      fileSize,
      () => {
        if (checkpoint.completedRanges.has(0)) {
          resolveRange0Done();
        }
      },
      undefined,
      {
        signal: pauseController.signal,
        checkpoint,
        isPauseAbort: () => pauseRequested,
      }
    );

    assert.equal(firstAttempt.ok, false);
    assert.equal(firstAttempt.status, 'cancelled');
    assert.equal(checkpoint.mode, 'opfs');
    assert.equal(checkpoint.completedRanges.has(0), true);
    assert.equal(checkpoint.loadedBytes, 8 * 1024 * 1024);
    assert.ok(checkpoint.opfsFileName, 'Expected OPFS staging filename to be preserved on pause');
    assert.equal(opfs.files.size, 1, 'Expected staging file to remain in OPFS while paused');
    assert.equal(env.getSwRegisterCount(), 0, 'Service Worker export must not start until all ranges complete');

    // Resume: range 0 must NOT be re-fetched
    const requestedRangesResume: string[] = [];
    globalThis.fetch = (async (input: any, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : String(input?.url || '');
      if (url.includes('/api/office/download-token')) {
        return new Response(JSON.stringify({ token: 'tok', expiresInMs: 120000 }), { status: 200 });
      }
      const headers = new Headers(init?.headers);
      const rangeHdr = headers.get('Range') || '';
      requestedRangesResume.push(rangeHdr);
      const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHdr)!;
      const start = Number(match[1]);
      const end = Number(match[2]);
      return new Response(payload.subarray(start, end + 1), {
        status: 206,
        headers: {
          'Content-Range': `bytes ${start}-${end}/${fileSize}`,
          'X-Content-SHA256': expectedSha,
        },
      });
    }) as typeof fetch;

    const resumed = await downloadMod.downloadFileSafely(
      '/api/files/movie.mp4',
      'movie.mp4',
      fileSize,
      undefined,
      undefined,
      { checkpoint }
    );

    assert.equal(resumed.ok, true);
    assert.equal(resumed.status, 'saved');
    assert.equal(env.getSwRegisterCount(), 1, 'Expected exactly one SW export stream on completion');
    assert.equal(env.isSwEnded(), true);
    assert.match(env.getClickedHref(), /^\/sw-download\/[^/]+\/movie\.mp4$/);
    assert.equal(
      requestedRangesResume.some((r) => r.startsWith('bytes=0-')),
      false,
      `Range 0 should be skipped on resume; got ${JSON.stringify(requestedRangesResume)}`
    );
    assert.equal(opfs.files.size, 0, 'OPFS staging file must be deleted immediately after export completes');
    assert.equal(opfs.removedFiles.length, 1);

    // Verify reassembled SW stream matches original payload byte-for-byte
    const totalExported = env.receivedChunks.reduce((sum, c) => sum + c.byteLength, 0);
    assert.equal(totalExported, fileSize);
    const merged = new Uint8Array(fileSize);
    let off = 0;
    for (const chunk of env.receivedChunks) {
      merged.set(chunk, off);
      off += chunk.byteLength;
    }
    assert.equal(sha256Hex(merged), expectedSha);
  });

  it('auto-pauses OPFS-staged Mobile Turbo download on offline and resumes from checkpoint on online', async () => {
    const fileSize = 8 * 1024 * 1024; // 8 MiB -> 2 ranges of 4 MiB (or 2 MiB on mobile)
    const payload = makePatternBytes(fileSize, 47);
    const expectedSha = sha256Hex(payload);
    const opfs = createMockOpfsEnv({ quota: 256 * 1024 * 1024, usage: 0 });
    const env = setupBrowserEnv({
      userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36',
      platform: 'Linux armv8l',
      maxTouchPoints: 5,
      storage: opfs.storage,
    });

    assert.equal(downloadMod.canDownloadUseParallelRanges('/api/files/clip.mp4', fileSize, true), true);

    const requestedRanges: string[] = [];
    let attempt = 0;
    let firstRangeFinished = false;

    globalThis.fetch = (async (input: any, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : String(input?.url || '');
      if (url.includes('/api/office/download-token')) {
        return new Response(JSON.stringify({ token: 'tok', expiresInMs: 120000 }), { status: 200 });
      }
      const headers = new Headers(init?.headers);
      const rangeHdr = headers.get('Range') || '';
      requestedRanges.push(rangeHdr);
      const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHdr)!;
      const start = Number(match[1]);
      const end = Number(match[2]);

      if (attempt === 0 && start > 0) {
        // Hold non-zero ranges until range 0 completes and offline triggers pause
        await new Promise<void>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(downloadMod.createAbortError('Paused')), { once: true });
        });
      }

      if (start === 0) {
        firstRangeFinished = true;
      }

      return new Response(payload.subarray(start, end + 1), {
        status: 206,
        headers: {
          'Content-Range': `bytes ${start}-${end}/${fileSize}`,
          'X-Content-SHA256': expectedSha,
        },
      });
    }) as typeof fetch;

    const manager = managerMod.createTransferManager({
      downloadFn: downloadMod.downloadFileSafely,
    });

    try {
      const id = manager.enqueueDownload({
        path: '/api/files/clip.mp4',
        filename: 'clip.mp4',
        fileSize,
        mobileTurboParallel: true,
      });

      await waitFor(() => firstRangeFinished && (manager.getSnapshot().jobs.find((j) => j.id === id)?.loadedBytes ?? 0) > 0);
      // Allow range 0 OPFS write to settle into checkpoint
      await delay(30);

      // Fire offline event -> should auto-pause with checkpoint preserved
      for (const fn of windowListeners.get('offline') ?? []) fn();
      await waitFor(() => {
        const job = manager.getSnapshot().jobs.find((j) => j.id === id);
        return job?.status === 'paused' && job.pausedReason === 'offline';
      });

      const pausedJob = manager.getSnapshot().jobs.find((j) => j.id === id)!;
      assert.equal(pausedJob.hasCheckpoint, true);
      assert.ok((pausedJob.loadedBytes ?? 0) > 0);
      assert.equal(opfs.files.size, 1);

      // Fire online event -> auto-resumes without re-fetching range 0
      attempt = 1;
      requestedRanges.length = 0;
      for (const fn of windowListeners.get('online') ?? []) fn();

      await waitFor(() => manager.getSnapshot().jobs.find((j) => j.id === id)?.status === 'completed');
      assert.equal(
        requestedRanges.some((r) => r.startsWith('bytes=0-')),
        false,
        `Range 0 should not be re-fetched after online resume; got ${JSON.stringify(requestedRanges)}`
      );
      assert.equal(env.isSwEnded(), true);
      assert.equal(opfs.files.size, 0, 'Staging file must be deleted after completion');
    } finally {
      manager.destroy();
    }
  });

  it('uses dedicated Web Worker with FileSystemSyncAccessHandle semantics when createWritable is unavailable (Safari)', async () => {
    const fileSize = 64 * 1024 * 1024;
    const payload = makePatternBytes(fileSize, 73);
    const expectedSha = sha256Hex(payload);
    const opfs = createMockOpfsEnv({ quota: 512 * 1024 * 1024, usage: 0, supportCreateWritable: false });
    const env = setupBrowserEnv({
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
      storage: opfs.storage,
    });

    let workerSpawnCount = 0;
    let workerWriteCount = 0;
    let workerCloseCount = 0;

    class MockOpfsWorker {
      private listeners = new Map<string, Set<(ev: any) => void>>();
      private activeFileName: string | null = null;
      constructor(url: string | URL) {
        if (!String(url).includes('opfsStaging.worker')) {
          throw new Error('Not an OPFS staging worker');
        }
        workerSpawnCount += 1;
      }
      addEventListener(type: string, fn: (ev: any) => void) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type)!.add(fn);
      }
      postMessage(msg: any) {
        queueMicrotask(() => {
          try {
            if (msg.type === 'open') {
              const state = opfs.ensureFile(msg.fileName, !msg.keepExistingData);
              if (!msg.keepExistingData) {
                state.bytes = new Uint8Array(0);
              }
              this.activeFileName = msg.fileName;
              this.emit('message', { data: { type: 'ok', id: msg.id } });
            } else if (msg.type === 'write') {
              const state = opfs.files.get(this.activeFileName!)!;
              opfs.writeAt(state, msg.position, new Uint8Array(msg.data));
              workerWriteCount += 1;
              this.emit('message', { data: { type: 'ok', id: msg.id } });
            } else if (msg.type === 'close') {
              workerCloseCount += 1;
              this.emit('message', { data: { type: 'ok', id: msg.id } });
            } else if (msg.type === 'remove') {
              opfs.files.delete(msg.fileName);
              opfs.removedFiles.push(msg.fileName);
              this.emit('message', { data: { type: 'ok', id: msg.id } });
            }
          } catch (err: any) {
            this.emit('message', { data: { type: 'error', id: msg.id, name: err?.name || 'Error', message: err?.message || 'error' } });
          }
        });
      }
      terminate() {}
      private emit(type: string, ev: any) {
        for (const fn of this.listeners.get(type) ?? []) fn(ev);
      }
    }

    (globalThis as any).Worker = MockOpfsWorker;

    globalThis.fetch = (async (input: any, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : String(input?.url || '');
      if (url.includes('/api/office/download-token')) {
        return new Response(JSON.stringify({ token: 'tok', expiresInMs: 120000 }), { status: 200 });
      }
      const headers = new Headers(init?.headers);
      const match = /^bytes=(\d+)-(\d+)$/.exec(headers.get('Range') || '')!;
      const start = Number(match[1]);
      const end = Number(match[2]);
      return new Response(payload.subarray(start, end + 1), {
        status: 206,
        headers: {
          'Content-Range': `bytes ${start}-${end}/${fileSize}`,
          'X-Content-SHA256': expectedSha,
        },
      });
    }) as typeof fetch;

    const checkpoint = downloadMod.createDownloadCheckpoint(fileSize);
    const result = await downloadMod.downloadFileSafely(
      '/api/files/safari.bin',
      'safari.bin',
      fileSize,
      undefined,
      undefined,
      { checkpoint }
    );

    assert.equal(result.ok, true);
    assert.equal(result.status, 'saved');
    assert.equal(workerSpawnCount, 1, 'Expected Safari fallback to spawn OPFS SyncAccessHandle worker');
    assert.equal(workerWriteCount, 8);
    assert.equal(workerCloseCount, 1);
    assert.equal(env.isSwEnded(), true);
    assert.equal(opfs.files.size, 0, 'Staging file must be deleted after Safari worker export');
  });

  it('falls back to direct SW streaming with canPause=false when OPFS is unavailable or storage quota headroom is insufficient', async () => {
    const fileSize = 64 * 1024 * 1024;
    // Case 1: OPFS completely unavailable
    setupBrowserEnv({ storage: undefined });
    assert.equal(downloadMod.canDownloadUseParallelRanges('/api/files/big.bin', fileSize), true);
    assert.equal(downloadMod.canDownloadPause('/api/files/big.bin', fileSize), false);

    // Case 2: OPFS exists, but quota has insufficient headroom (65 MiB remaining < 64 MiB + 32 MiB min headroom)
    const lowQuotaOpfs = createMockOpfsEnv({ quota: 65 * 1024 * 1024, usage: 0 });
    const env = setupBrowserEnv({ storage: lowQuotaOpfs.storage });
    assert.equal(await opfsMod.canStageDownloadInOpfs(fileSize), false);

    let releaseFetch!: () => void;
    const fetchGate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    let firstFetchStarted = false;

    globalThis.fetch = (async (input: any, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : String(input?.url || '');
      if (url.includes('/api/office/download-token')) {
        return new Response(JSON.stringify({ token: 'tok', expiresInMs: 120000 }), { status: 200 });
      }
      firstFetchStarted = true;
      await fetchGate;
      const headers = new Headers(init?.headers);
      const match = /^bytes=(\d+)-(\d+)$/.exec(headers.get('Range') || '')!;
      const start = Number(match[1]);
      const end = Number(match[2]);
      return new Response(new Uint8Array(end - start + 1), {
        status: 206,
        headers: {
          'Content-Range': `bytes ${start}-${end}/${fileSize}`,
        },
      });
    }) as typeof fetch;

    const manager = managerMod.createTransferManager({
      downloadFn: downloadMod.downloadFileSafely,
    });

    try {
      const id = manager.enqueueDownload({
        path: '/api/files/big.bin',
        filename: 'big.bin',
        fileSize,
      });

      await waitFor(() => firstFetchStarted);
      const activeJob = manager.getSnapshot().jobs.find((j) => j.id === id)!;
      assert.equal(activeJob.canPause, false, 'canPause must flip to false when quota check falls back to direct SW stream');

      // Firing offline must NOT pause a non-checkpointed direct SW download
      for (const fn of windowListeners.get('offline') ?? []) fn();
      await delay(20);
      assert.equal(manager.getSnapshot().jobs.find((j) => j.id === id)?.status, 'active');

      releaseFetch();
      await waitFor(() => manager.getSnapshot().jobs.find((j) => j.id === id)?.status === 'completed');
      assert.equal(env.isSwEnded(), true);
      assert.equal(lowQuotaOpfs.files.size, 0);
    } finally {
      manager.destroy();
    }
  });

  it('sets hasCheckpoint=false and loadedBytes=0 when pausing a download with zero checkpointed ranges', async () => {
    const fileSize = 16 * 1024 * 1024;
    setupBrowserEnv({ withServiceWorker: false });

    const manager = managerMod.createTransferManager({
      downloadFn: async (_path, _filename, _size, onProgress, _onComplete, options) => {
        // Report transient in-flight progress without completing any range in checkpoint
        onProgress?.({ percent: 25, loadedBytes: 4 * 1024 * 1024, speedMBs: 20 });
        await new Promise<void>((resolve) => {
          options?.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        return { ok: false, status: 'cancelled' };
      },
    });

    try {
      const id = manager.enqueueDownload({
        path: '/api/files/zero-checkpoint.bin',
        filename: 'zero-checkpoint.bin',
        fileSize,
      });

      await waitFor(() => manager.getSnapshot().jobs.find((j) => j.id === id)?.percent === 25);
      manager.pauseTransfer(id);

      await waitFor(() => manager.getSnapshot().jobs.find((j) => j.id === id)?.status === 'paused');
      const pausedJob = manager.getSnapshot().jobs.find((j) => j.id === id)!;
      assert.equal(pausedJob.hasCheckpoint, false);
      assert.equal(pausedJob.loadedBytes, 0);
      assert.equal(pausedJob.percent, 0);
    } finally {
      manager.destroy();
    }
  });

  it('reclaims OPFS staging files on cancel, dismiss, and startup orphan cleanup while preserving locked files from other tabs', async () => {
    const opfs = createMockOpfsEnv({ quota: 512 * 1024 * 1024, usage: 0 });
    const locks = createMockLocksEnv();
    setupBrowserEnv({ storage: opfs.storage, locks: locks.locks });

    // Seed two orphaned files and one locked file owned by another tab
    opfs.ensureFile('airbridge-stage-orphan1.part', true);
    opfs.ensureFile('airbridge-stage-orphan2.part', true);
    opfs.ensureFile('airbridge-stage-livetab.part', true);
    locks.heldLocks.add('airbridge-opfs-stage:airbridge-stage-livetab.part');

    const cleaned = await opfsMod.cleanupOrphanedOpfsStagingFiles();
    assert.equal(cleaned, 2);
    assert.equal(opfs.files.has('airbridge-stage-orphan1.part'), false);
    assert.equal(opfs.files.has('airbridge-stage-orphan2.part'), false);
    assert.equal(opfs.files.has('airbridge-stage-livetab.part'), true);

    // Clearing a checkpoint deletes its OPFS staging file (covers cancel-while-paused and dismiss)
    opfs.ensureFile('airbridge-stage-cancelme.part', true);
    const checkpoint = downloadMod.createDownloadCheckpoint(64 * 1024 * 1024);
    checkpoint.opfsFileName = 'airbridge-stage-cancelme.part';
    checkpoint.completedRanges.add(0);
    downloadMod.clearDownloadCheckpoint(checkpoint);
    await waitFor(() => !opfs.files.has('airbridge-stage-cancelme.part'));
    assert.equal(checkpoint.opfsFileName, undefined);
  });

  it('throws OpfsExportError, deletes OPFS file, and clears checkpoint when SW export fails after staging completes', async () => {
    const fileSize = 8 * 1024 * 1024;
    const payload = makePatternBytes(fileSize, 61);
    const opfs = createMockOpfsEnv({ quota: 256 * 1024 * 1024, usage: 0 });
    setupBrowserEnv({ storage: opfs.storage });

    // Controller starts present so executeOpfsServiceWorkerDownload enters OPFS staging,
    // then postMessage throws during export after all ranges finish.
    let exportPostCount = 0;
    (globalThis.navigator as any).serviceWorker = {
      controller: {
        postMessage() {
          exportPostCount += 1;
          throw new Error('SW export channel disconnected');
        },
      },
    };

    const checkpoint = downloadMod.createDownloadCheckpoint(fileSize);
    await assert.rejects(
      () =>
        opfsMod.executeOpfsServiceWorkerDownload(
          'broken-export.bin',
          fileSize,
          'application/octet-stream',
          checkpoint,
          undefined,
          undefined,
          undefined,
          new downloadMod.AsyncSemaphore(2),
          async (onRange) => {
            await onRange({ start: 0 }, [payload], fileSize);
            checkpoint.completedRanges.add(0);
            checkpoint.loadedBytes = fileSize;
            return null;
          },
          (msg, expected, actual) => new downloadMod.DownloadChecksumError(msg, expected, actual),
          () => false,
          () => downloadMod.clearDownloadCheckpoint(checkpoint),
          () => () => {},
          async () => ''
        ),
      (err: unknown) => {
        assert.equal(opfsMod.isOpfsExportError(err), true);
        assert.ok(err instanceof opfsMod.OpfsExportError);
        assert.match(err.message, /SW export channel disconnected/);
        return true;
      }
    );

    assert.equal(exportPostCount, 1);
    assert.equal(opfs.files.size, 0, 'OPFS staging file must be deleted on OpfsExportError');
    assert.equal(opfs.removedFiles.length, 1);
    assert.equal(checkpoint.completedRanges.size, 0, 'Checkpoint ranges must be cleared on OpfsExportError');
    assert.equal(checkpoint.opfsFileName, undefined, 'Checkpoint opfsFileName must be cleared on OpfsExportError');
    assert.equal(checkpoint.mode, null);
  });

  it('catches OpfsExportError in downloadFileSafely, skips direct SW streaming, and falls back to parallel Blob download on Desktop', async () => {
    const fileSize = 64 * 1024 * 1024;
    const payload = makePatternBytes(fileSize, 83);
    const expectedSha = sha256Hex(payload);
    const opfs = createMockOpfsEnv({ quota: 512 * 1024 * 1024, usage: 0 });
    setupBrowserEnv({ storage: opfs.storage });

    let swRegisterAttempts = 0;
    (globalThis.navigator as any).serviceWorker = {
      controller: {
        postMessage() {
          swRegisterAttempts += 1;
          throw new Error('SW export channel unavailable');
        },
      },
    };

    const canPauseEvents: boolean[] = [];
    globalThis.fetch = (async (input: any, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : String(input?.url || '');
      if (url.includes('/api/office/download-token')) {
        return new Response(JSON.stringify({ token: 'tok', expiresInMs: 120000 }), { status: 200 });
      }
      const headers = new Headers(init?.headers);
      const match = /^bytes=(\d+)-(\d+)$/.exec(headers.get('Range') || '')!;
      const start = Number(match[1]);
      const end = Number(match[2]);
      return new Response(payload.subarray(start, end + 1), {
        status: 206,
        headers: {
          'Content-Range': `bytes ${start}-${end}/${fileSize}`,
          'X-Content-SHA256': expectedSha,
        },
      });
    }) as typeof fetch;

    const checkpoint = downloadMod.createDownloadCheckpoint(fileSize);
    const result = await downloadMod.downloadFileSafely(
      '/api/files/desktop-export-fallback.bin',
      'desktop-export-fallback.bin',
      fileSize,
      undefined,
      undefined,
      {
        checkpoint,
        deferBlobRevocation: true,
        onCanPauseChange: (canPause) => canPauseEvents.push(canPause),
      }
    );

    assert.equal(result.ok, true);
    assert.equal(result.status, 'saved');
    assert.equal(result.mode, 'parallel');
    assert.ok(result.blobUrl, 'Expected parallel Blob fallback to produce a blobUrl');
    assert.equal(swRegisterAttempts, 1, 'Direct SW streaming must be skipped after OpfsExportError');
    assert.equal(opfs.files.size, 0, 'OPFS staging file must be deleted before fallback');
    assert.equal(opfs.removedFiles.length, 1);
    assert.equal(canPauseEvents.includes(false), false, 'Must not disable pause for skipped direct SW');
    if (result.blobUrl) {
      globalThis.URL.revokeObjectURL(result.blobUrl);
    }
  });

  it('catches OpfsExportError on Mobile above MOBILE_MAX_BLOB_SIZE, skips direct SW, and falls back to native download', async () => {
    const fileSize = 132 * 1024 * 1024; // > 128 MiB MOBILE_MAX_BLOB_SIZE
    const opfsFiles = new Set<string>();
    const removedOpfsFiles: string[] = [];

    let opfsWriteCount = 0;
    // Lightweight OPFS mock that avoids allocating 132 MiB in RAM during the unit test
    const lightweightStorage = {
      async estimate() {
        return { quota: 1024 * 1024 * 1024, usage: 0 };
      },
      async getDirectory() {
        return {
          async getDirectoryHandle() {
            return {
              async getFileHandle(name: string, opts?: { create?: boolean }) {
                if (opts?.create) opfsFiles.add(name);
                return {
                  name,
                  async createWritable() {
                    return {
                      async write() {
                        opfsWriteCount += 1;
                      },
                      async close() {},
                      async abort() {},
                    };
                  },
                  async getFile() {
                    return new Blob([new Uint8Array(16)]);
                  },
                };
              },
              async removeEntry(name: string) {
                opfsFiles.delete(name);
                removedOpfsFiles.push(name);
              },
            };
          },
        };
      },
    };

    setupBrowserEnv({
      userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36',
      platform: 'Linux armv8l',
      maxTouchPoints: 5,
      storage: lightweightStorage as any,
    });

    let swRegisterAttempts = 0;
    (globalThis.navigator as any).serviceWorker = {
      controller: {
        postMessage() {
          swRegisterAttempts += 1;
          throw new Error('SW export unavailable on mobile');
        },
      },
    };

    const nativeClicks: Array<{ href: string; download: string }> = [];
    const origCreateElement = (globalThis as any).document.createElement;
    (globalThis as any).document.createElement = (tag: string) => {
      const el = origCreateElement(tag);
      if (tag === 'a') {
        el.click = () => {
          nativeClicks.push({ href: el.href, download: el.download });
        };
      }
      return el;
    };

    const reusableChunk = new Uint8Array(16 * 1024 * 1024);
    globalThis.fetch = (async (input: any, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : String(input?.url || '');
      if (url.includes('/api/office/download-token')) {
        return new Response(JSON.stringify({ token: 'tok', expiresInMs: 120000 }), { status: 200 });
      }
      const headers = new Headers(init?.headers);
      const match = /^bytes=(\d+)-(\d+)$/.exec(headers.get('Range') || '')!;
      const start = Number(match[1]);
      const end = Number(match[2]);
      const len = end - start + 1;
      return new Response(len === reusableChunk.byteLength ? reusableChunk : reusableChunk.subarray(0, len), {
        status: 206,
        headers: {
          'Content-Range': `bytes ${start}-${end}/${fileSize}`,
        },
      });
    }) as typeof fetch;

    const checkpoint = downloadMod.createDownloadCheckpoint(fileSize);
    const result = await downloadMod.downloadFileSafely(
      '/api/files/large-mobile-video.mp4',
      'large-mobile-video.mp4',
      fileSize,
      undefined,
      undefined,
      {
        mobileTurboParallel: true,
        checkpoint,
      }
    );

    assert.equal(result.ok, true);
    assert.equal(result.status, 'started_native');
    assert.equal(result.mode, 'native');
    assert.ok(opfsWriteCount > 0, 'Expected OPFS range writes to complete before SW export failed');
    assert.equal(swRegisterAttempts, 1, 'Direct SW streaming must be skipped after OpfsExportError');
    assert.equal(opfsFiles.size, 0, 'OPFS staging file must be deleted on OpfsExportError');
    assert.equal(removedOpfsFiles.length, 1);
    assert.equal(checkpoint.completedRanges.size, 0);
    assert.equal(nativeClicks.length, 1, 'Expected native browser download fallback to trigger');
    assert.equal(nativeClicks[0].download, 'large-mobile-video.mp4');
  });

  it('does not trap TransferTray in an OPFS Resume loop when parallel fallback fails mid-download and is resumed', async () => {
    const fileSize = 8 * 1024 * 1024; // Mobile Turbo OPFS -> parallel Blob fallback
    const payload = makePatternBytes(fileSize, 91);
    const expectedSha = sha256Hex(payload);
    const opfs = createMockOpfsEnv({ quota: 256 * 1024 * 1024, usage: 0 });
    setupBrowserEnv({
      userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36',
      platform: 'Linux armv8l',
      maxTouchPoints: 5,
      storage: opfs.storage,
    });

    let swExportAttempts = 0;
    (globalThis.navigator as any).serviceWorker = {
      controller: {
        postMessage() {
          swExportAttempts += 1;
          throw new Error('SW export broken');
        },
      },
    };

    let phase: 'opfs' | 'parallel-fail' | 'parallel-resume' = 'opfs';
    let parallelRange0Served = false;
    const resumeRequestedRanges: string[] = [];

    globalThis.fetch = (async (input: any, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : String(input?.url || '');
      if (url.includes('/api/office/download-token')) {
        return new Response(JSON.stringify({ token: 'tok', expiresInMs: 120000 }), { status: 200 });
      }
      const headers = new Headers(init?.headers);
      const rangeHdr = headers.get('Range') || '';
      const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHdr)!;
      const start = Number(match[1]);
      const end = Number(match[2]);

      if (phase === 'opfs' && swExportAttempts > 0) {
        phase = 'parallel-fail';
      }
      if (phase === 'parallel-fail') {
        if (start === 0 && !parallelRange0Served) {
          parallelRange0Served = true;
          return new Response(payload.subarray(start, end + 1), {
            status: 206,
            headers: {
              'Content-Range': `bytes ${start}-${end}/${fileSize}`,
              'X-Content-SHA256': expectedSha,
            },
          });
        }
        throw new TypeError('Simulated transient network drop during fallback');
      }
      if (phase === 'parallel-resume') {
        resumeRequestedRanges.push(rangeHdr);
      }
      return new Response(payload.subarray(start, end + 1), {
        status: 206,
        headers: {
          'Content-Range': `bytes ${start}-${end}/${fileSize}`,
          'X-Content-SHA256': expectedSha,
        },
      });
    }) as typeof fetch;

    const manager = managerMod.createTransferManager({
      downloadFn: downloadMod.downloadFileSafely,
      blobUrlTtlMs: 10,
    });

    try {
      const id = manager.enqueueDownload({
        path: '/api/files/no-loop.mp4',
        filename: 'no-loop.mp4',
        fileSize,
        mobileTurboParallel: true,
      });

      await waitFor(() => manager.getSnapshot().jobs.find((j) => j.id === id)?.status === 'failed');
      const failedJob = manager.getSnapshot().jobs.find((j) => j.id === id)!;
      assert.equal(swExportAttempts, 1, 'SW export must only have been attempted once');
      assert.equal(opfs.files.size, 0, 'Broken OPFS staging file must already be deleted');
      assert.equal(failedJob.hasCheckpoint, true, 'Healthy parallel fallback checkpoint should be preserved');
      assert.equal(failedJob.canPause, true);

      // Resuming must continue the healthy parallel Blob tier without re-entering OPFS/SW
      phase = 'parallel-resume';
      manager.resumeTransfer(id);
      await waitFor(() => manager.getSnapshot().jobs.find((j) => j.id === id)?.status === 'completed');

      assert.equal(swExportAttempts, 1, 'Resume must not re-enter broken OPFS SW export');
      assert.equal(opfs.files.size, 0);
      assert.equal(
        resumeRequestedRanges.some((r) => r.startsWith('bytes=0-')),
        false,
        `Range 0 should be skipped when resuming parallel fallback; got ${JSON.stringify(resumeRequestedRanges)}`
      );
    } finally {
      manager.destroy();
    }
  });

  it('restores onCanPauseChange(true) when direct SW fallback fails and enters checkpointed parallel download on Desktop and Mobile', async () => {
    const cases: Array<{
      label: string;
      fileSize: number;
      mobile: boolean;
      userAgent: string;
      platform: string;
      maxTouchPoints: number;
    }> = [
      {
        label: 'Desktop',
        fileSize: 64 * 1024 * 1024,
        mobile: false,
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:134.0) Gecko/20100101 Firefox/134.0',
        platform: 'MacIntel',
        maxTouchPoints: 0,
      },
      {
        label: 'Mobile',
        fileSize: 8 * 1024 * 1024,
        mobile: true,
        userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36',
        platform: 'Linux armv8l',
        maxTouchPoints: 5,
      },
    ];

    for (const tc of cases) {
      // OPFS fails before the first range (SecurityError in getDirectory) -> falls back to direct SW
      // -> direct SW fails (controller.postMessage throws) -> falls through to checkpointed downloadFileParallel
      const failingOpfs = createMockOpfsEnv({ quota: 512 * 1024 * 1024, usage: 0, rejectGetDirectory: true });
      setupBrowserEnv({
        userAgent: tc.userAgent,
        platform: tc.platform,
        maxTouchPoints: tc.maxTouchPoints,
        storage: failingOpfs.storage,
      });

      (globalThis.navigator as any).serviceWorker = {
        controller: {
          postMessage() {
            throw new Error('Direct SW stream unavailable');
          },
        },
      };

      let releaseParallelFetch!: () => void;
      const parallelFetchGate = new Promise<void>((resolve) => {
        releaseParallelFetch = resolve;
      });
      let parallelFetchStarted = false;
      const canPauseSequence: boolean[] = [];

      const reusableChunk = new Uint8Array(8 * 1024 * 1024);
      globalThis.fetch = (async (input: any, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : String(input?.url || '');
        if (url.includes('/api/office/download-token')) {
          return new Response(JSON.stringify({ token: 'tok', expiresInMs: 120000 }), { status: 200 });
        }
        parallelFetchStarted = true;
        await parallelFetchGate;
        const headers = new Headers(init?.headers);
        const match = /^bytes=(\d+)-(\d+)$/.exec(headers.get('Range') || '')!;
        const start = Number(match[1]);
        const end = Number(match[2]);
        const len = end - start + 1;
        return new Response(len === reusableChunk.byteLength ? reusableChunk : reusableChunk.subarray(0, len), {
          status: 206,
          headers: {
            'Content-Range': `bytes ${start}-${end}/${tc.fileSize}`,
          },
        });
      }) as typeof fetch;

      const manager = managerMod.createTransferManager({
        blobUrlTtlMs: 10,
        downloadFn: (path, filename, size, onProgress, onComplete, options) =>
          downloadMod.downloadFileSafely(path, filename, size, onProgress, onComplete, {
            ...options,
            onCanPauseChange: (canPause) => {
              canPauseSequence.push(canPause);
              options?.onCanPauseChange?.(canPause);
            },
          }),
      });

      try {
        const id = manager.enqueueDownload({
          path: `/api/files/pause-restore-${tc.label.toLowerCase()}.bin`,
          filename: `pause-restore-${tc.label.toLowerCase()}.bin`,
          fileSize: tc.fileSize,
          mobileTurboParallel: tc.mobile,
        });

        await waitFor(() => parallelFetchStarted);
        const activeJob = manager.getSnapshot().jobs.find((j) => j.id === id)!;
        assert.equal(
          activeJob.canPause,
          true,
          `${tc.label}: job.canPause must be restored to true when falling through to checkpointed downloadFileParallel`
        );
        assert.deepEqual(
          canPauseSequence,
          [false, true],
          `${tc.label}: expected onCanPauseChange sequence [false (direct SW), true (parallel Blob)]`
        );

        releaseParallelFetch();
        await waitFor(() => manager.getSnapshot().jobs.find((j) => j.id === id)?.status === 'completed');
      } finally {
        releaseParallelFetch();
        manager.destroy();
      }
    }
  });

  it('populates avgSpeedMBs on Desktop parallel Blob fallback when size is resolved via resolveRangedArchiveSize without fileSize', async () => {
    const archiveSize = 4 * 1024 * 1024; // 4 MiB (DESKTOP_PARALLEL_MIN_SIZE)
    const payload = makePatternBytes(archiveSize, 41);
    setupBrowserEnv({ withServiceWorker: false });

    let headProbeCount = 0;
    let rangeFetchCount = 0;
    globalThis.fetch = (async (input: any, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : String(input?.url || '');
      if (url.includes('/api/office/download-token')) {
        return new Response(JSON.stringify({ token: 'tok', expiresInMs: 120000 }), { status: 200 });
      }
      if ((init?.method || 'GET').toUpperCase() === 'HEAD') {
        headProbeCount += 1;
        return new Response(null, {
          status: 200,
          headers: {
            'Content-Length': String(archiveSize),
            'Accept-Ranges': 'bytes',
          },
        });
      }
      rangeFetchCount += 1;
      const headers = new Headers(init?.headers);
      const match = /^bytes=(\d+)-(\d+)$/.exec(headers.get('Range') || '')!;
      const start = Number(match[1]);
      const end = Number(match[2]);
      return new Response(payload.subarray(start, end + 1), {
        status: 206,
        headers: {
          'Content-Range': `bytes ${start}-${end}/${archiveSize}`,
        },
      });
    }) as typeof fetch;

    let completedStats: import('../src/utils/download.ts').DownloadStats | undefined;
    const canPauseEvents: boolean[] = [];
    const result = await downloadMod.downloadFileSafely(
      '/api/download-folder/project-archive',
      'project-archive.zip',
      undefined,
      undefined,
      (stats) => {
        completedStats = stats;
      },
      {
        deferBlobRevocation: true,
        onCanPauseChange: (canPause) => canPauseEvents.push(canPause),
      }
    );

    try {
      assert.equal(headProbeCount, 1, 'Expected resolveRangedArchiveSize HEAD probe');
      assert.ok(rangeFetchCount >= 1, 'Expected desktop parallel Blob range fetches');
      assert.equal(result.ok, true);
      assert.equal(result.status, 'saved');
      assert.equal(result.mode, 'parallel');
      assert.equal(result.saveHint, 'Downloads folder');
      assert.ok(
        typeof result.avgSpeedMBs === 'number' && Number.isFinite(result.avgSpeedMBs) && result.avgSpeedMBs > 0,
        `Expected result.avgSpeedMBs to be a positive finite number, got ${String(result.avgSpeedMBs)}`
      );
      assert.ok(completedStats, 'Expected onComplete callback to receive DownloadStats');
      assert.equal(completedStats?.avgSpeedMBs, result.avgSpeedMBs);
      assert.deepEqual(canPauseEvents, [], 'Archive parallel Blob download must not enable single-file pause');
    } finally {
      if (result.blobUrl) {
        globalThis.URL.revokeObjectURL(result.blobUrl);
      }
    }
  });
});
