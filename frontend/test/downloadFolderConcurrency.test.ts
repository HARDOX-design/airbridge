import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { createServer, type ViteDevServer } from 'vite';

interface MockWritable {
  writes: Array<{ position?: number; size: number }>;
  closed: boolean;
  aborted: boolean;
  write: (chunk: any) => Promise<void>;
  close: () => Promise<void>;
  abort: () => Promise<void>;
}

interface MockFileHandle {
  name: string;
  writable: MockWritable;
  createWritable: () => Promise<MockWritable>;
}

interface DirInstrumentation {
  subdirCalls: number;
  concurrentRaces: number;
  inFlightByKey: Set<string>;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createMockWritable(options?: {
  writeDelayMs?: number;
  onWriteStart?: (bytes: number) => void;
  onWriteEnd?: (bytes: number) => void;
  failOnWriteNumber?: number;
}): MockWritable {
  let writeCount = 0;
  const writable: MockWritable = {
    writes: [],
    closed: false,
    aborted: false,
    async write(chunk: any) {
      writeCount++;
      const bytes =
        chunk?.data?.byteLength ??
        chunk?.byteLength ??
        0;
      options?.onWriteStart?.(bytes);
      try {
        if (options?.writeDelayMs) {
          await delay(options.writeDelayMs);
        }
        if (options?.failOnWriteNumber && writeCount === options.failOnWriteNumber) {
          throw new Error('Simulated disk write failure (ENOSPC)');
        }
        writable.writes.push({ position: chunk?.position, size: bytes });
      } finally {
        options?.onWriteEnd?.(bytes);
      }
    },
    async close() {
      writable.closed = true;
    },
    async abort() {
      writable.aborted = true;
    },
  };
  return writable;
}

function createMockFileHandle(
  name: string,
  writableOptions?: Parameters<typeof createMockWritable>[0]
): MockFileHandle {
  const writable = createMockWritable(writableOptions);
  return {
    name,
    writable,
    async createWritable() {
      return writable;
    },
  };
}

function createMockDirectoryHandle(
  pathPrefix: string,
  stats: DirInstrumentation,
  filesCreated: MockFileHandle[],
  options?: {
    dirDelayMs?: number;
    writableOptions?: Parameters<typeof createMockWritable>[0];
  }
) {
  const subdirs = new Map<string, ReturnType<typeof createMockDirectoryHandle>>();
  const handle = {
    name: pathPrefix || 'root',
    async getDirectoryHandle(name: string, _opts?: { create?: boolean }) {
      const fullPath = pathPrefix ? `${pathPrefix}/${name}` : name;
      stats.subdirCalls++;
      if (stats.inFlightByKey.has(fullPath)) {
        stats.concurrentRaces++;
      }
      stats.inFlightByKey.add(fullPath);
      try {
        if (options?.dirDelayMs) {
          await delay(options.dirDelayMs);
        }
        let child = subdirs.get(name);
        if (!child) {
          child = createMockDirectoryHandle(fullPath, stats, filesCreated, options);
          subdirs.set(name, child);
        }
        return child;
      } finally {
        stats.inFlightByKey.delete(fullPath);
      }
    },
    async getFileHandle(name: string, _opts?: { create?: boolean }) {
      const fh = createMockFileHandle(name, options?.writableOptions);
      filesCreated.push(fh);
      return fh;
    },
  };
  return handle;
}

describe('downloadFolderDirect shared semaphore and directory cache', () => {
  let vite: ViteDevServer;
  let downloadMod: typeof import('../src/utils/download.ts');

  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  before(async () => {
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/130.0.0.0',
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
  });

  after(async () => {
    await vite?.close();
    if (originalNavigator) {
      Object.defineProperty(globalThis, 'navigator', originalNavigator);
    }
  });

  beforeEach(() => {
    (globalThis as any).document = {
      visibilityState: 'visible',
      addEventListener() {},
      removeEventListener() {},
      createElement() {
        return { style: {}, click() {} };
      },
      body: {
        appendChild() {},
        removeChild() {},
      },
    };
  });

  afterEach(() => {
    (globalThis as any).window = originalWindow;
    (globalThis as any).document = originalDocument;
    globalThis.fetch = originalFetch;
  });

  function setupDesktopWindow(extra: Record<string, unknown> = {}) {
    (globalThis as any).window = {
      location: {
        origin: 'http://192.168.1.50:5050',
        protocol: 'http:',
      },
      addEventListener() {},
      removeEventListener() {},
      URL: globalThis.URL,
      ...extra,
    };
  }

  async function runLargeFolderScenario(fileCount: number, fileSizeBytes: number, expectedChunkSize: number) {
    const manifestFiles = Array.from({ length: fileCount }, (_, i) => ({
      relativePath: `video_${i}.bin`,
      size: fileSizeBytes,
      url: `/api/files/video_${i}.bin`,
    }));
    const manifest = {
      folderName: 'LargeFolder',
      totalBytes: fileCount * fileSizeBytes,
      files: manifestFiles,
    };

    const reusableSliceBuffer = new ArrayBuffer(expectedChunkSize);
    let activeHttp = 0;
    let peakHttp = 0;
    let bufferedSlices = 0;
    let peakBufferedSlices = 0;
    let bufferedBytes = 0;
    let peakBufferedBytes = 0;
    let rangeRequests = 0;

    const dirStats: DirInstrumentation = {
      subdirCalls: 0,
      concurrentRaces: 0,
      inFlightByKey: new Set(),
    };
    const filesCreated: MockFileHandle[] = [];
    const targetRoot = createMockDirectoryHandle('', dirStats, filesCreated, {
      writableOptions: {
        writeDelayMs: 4,
        onWriteEnd: (bytes) => {
          bufferedSlices--;
          bufferedBytes -= bytes;
        },
      },
    });
    const pickedDir = {
      async getDirectoryHandle() {
        return targetRoot;
      },
    };

    setupDesktopWindow({
      showDirectoryPicker: async () => pickedDir,
    });

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/office/download-token')) {
        return new Response(JSON.stringify({ token: 'tok', expiresInMs: 120000 }), { status: 200 });
      }
      if (url.includes('/api/folder-manifest')) {
        return new Response(JSON.stringify(manifest), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      const headers = (init?.headers ?? {}) as Record<string, string>;
      const rangeHeader = headers.Range || headers.range || '';
      const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
      assert.ok(match, `Expected Range header on ${url}, got: ${rangeHeader}`);
      const start = Number(match[1]);
      const end = Number(match[2]);
      const len = end - start + 1;

      rangeRequests++;
      activeHttp++;
      peakHttp = Math.max(peakHttp, activeHttp);
      bufferedSlices++;
      peakBufferedSlices = Math.max(peakBufferedSlices, bufferedSlices);
      bufferedBytes += len;
      peakBufferedBytes = Math.max(peakBufferedBytes, bufferedBytes);

      try {
        await delay(2);
      } finally {
        activeHttp--;
      }

      return {
        ok: true,
        status: 206,
        headers: new Headers({
          'Content-Range': `bytes ${start}-${end}/${fileSizeBytes}`,
        }),
        body: null,
        arrayBuffer: async () =>
          len === expectedChunkSize ? reusableSliceBuffer : new ArrayBuffer(len),
      } as unknown as Response;
    }) as typeof fetch;

    let completedMode: string | undefined;
    let lastPercent = 0;
    const res = await downloadMod.downloadFileSafely(
      '/api/download-folder/LargeFolder',
      'LargeFolder.zip',
      manifest.totalBytes,
      (p) => {
        lastPercent = p.percent;
      },
      (stats) => {
        completedMode = stats.mode;
      }
    );

    assert.equal(res.ok, true);
    assert.equal(res.status, 'saved');
    assert.equal(completedMode, 'disk');
    assert.equal(lastPercent, 100);
    assert.equal(filesCreated.length, fileCount);
    assert.ok(filesCreated.every((fh) => fh.writable.closed && !fh.writable.aborted));
    assert.equal(activeHttp, 0);
    assert.equal(bufferedSlices, 0);
    assert.equal(bufferedBytes, 0);

    return {
      peakHttp,
      peakBufferedSlices,
      peakBufferedBytes,
      rangeRequests,
    };
  }

  it('caps 6 x 2 GiB folder download at <= 6 HTTP requests and <= 576 MiB (9 slices) buffered', async () => {
    const TWO_GIB = 2 * 1024 * 1024 * 1024;
    const SLICE_64M = 64 * 1024 * 1024;
    const metrics = await runLargeFolderScenario(6, TWO_GIB, SLICE_64M);

    assert.equal(metrics.rangeRequests, 6 * 32);
    assert.ok(metrics.peakHttp <= 6, `Expected peakHttp <= 6, got ${metrics.peakHttp}`);
    assert.equal(metrics.peakHttp, 6, `Expected full 6-socket utilization, got ${metrics.peakHttp}`);
    assert.ok(
      metrics.peakBufferedSlices <= 9,
      `Expected peakBufferedSlices <= 9, got ${metrics.peakBufferedSlices}`
    );
    assert.ok(
      metrics.peakBufferedBytes <= 576 * 1024 * 1024,
      `Expected peakBufferedBytes <= 576 MiB, got ${metrics.peakBufferedBytes / (1024 * 1024)} MiB`
    );
  });

  it('caps 6 x 512 MiB folder download at <= 6 HTTP requests and <= 288 MiB (9 slices) buffered', async () => {
    const HALF_GIB = 512 * 1024 * 1024;
    const SLICE_32M = 32 * 1024 * 1024;
    const metrics = await runLargeFolderScenario(6, HALF_GIB, SLICE_32M);

    assert.equal(metrics.rangeRequests, 6 * 16);
    assert.ok(metrics.peakHttp <= 6, `Expected peakHttp <= 6, got ${metrics.peakHttp}`);
    assert.ok(
      metrics.peakBufferedSlices <= 9,
      `Expected peakBufferedSlices <= 9, got ${metrics.peakBufferedSlices}`
    );
    assert.ok(
      metrics.peakBufferedBytes <= 288 * 1024 * 1024,
      `Expected peakBufferedBytes <= 288 MiB, got ${metrics.peakBufferedBytes / (1024 * 1024)} MiB`
    );
  });

  it('shares the 6-request cap across mixed small files and large ranged files', async () => {
    const LARGE_SIZE = 32 * 1024 * 1024; // 8 MiB slices -> 4 ranges each
    const SMALL_SIZE = 1024;
    const manifestFiles = [
      ...Array.from({ length: 3 }, (_, i) => ({
        relativePath: `large_${i}.bin`,
        size: LARGE_SIZE,
        url: `/api/files/large_${i}.bin`,
      })),
      ...Array.from({ length: 18 }, (_, i) => ({
        relativePath: `small_${i}.txt`,
        size: SMALL_SIZE,
        url: `/api/files/small_${i}.txt`,
      })),
    ];
    const manifest = {
      folderName: 'MixedFolder',
      totalBytes: 3 * LARGE_SIZE + 18 * SMALL_SIZE,
      files: manifestFiles,
    };

    const buf8M = new ArrayBuffer(8 * 1024 * 1024);
    const bufSmall = new ArrayBuffer(SMALL_SIZE);
    let activeHttp = 0;
    let peakHttp = 0;

    const dirStats: DirInstrumentation = {
      subdirCalls: 0,
      concurrentRaces: 0,
      inFlightByKey: new Set(),
    };
    const filesCreated: MockFileHandle[] = [];
    const targetRoot = createMockDirectoryHandle('', dirStats, filesCreated);
    setupDesktopWindow({
      showDirectoryPicker: async () => ({
        async getDirectoryHandle() {
          return targetRoot;
        },
      }),
    });

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/office/download-token')) {
        return new Response(JSON.stringify({ token: 'tok', expiresInMs: 120000 }), { status: 200 });
      }
      if (url.includes('/api/folder-manifest')) {
        return new Response(JSON.stringify(manifest), { status: 200 });
      }

      activeHttp++;
      peakHttp = Math.max(peakHttp, activeHttp);
      try {
        await delay(3);
      } finally {
        activeHttp--;
      }

      const headers = (init?.headers ?? {}) as Record<string, string>;
      const rangeHeader = headers.Range || headers.range;
      if (rangeHeader) {
        const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader)!;
        const start = Number(match[1]);
        const end = Number(match[2]);
        const len = end - start + 1;
        return {
          ok: true,
          status: 206,
          headers: new Headers({ 'Content-Range': `bytes ${start}-${end}/${LARGE_SIZE}` }),
          body: null,
          arrayBuffer: async () => (len === 8 * 1024 * 1024 ? buf8M : new ArrayBuffer(len)),
        } as unknown as Response;
      }

      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        body: null,
        arrayBuffer: async () => bufSmall,
      } as unknown as Response;
    }) as typeof fetch;

    const res = await downloadMod.downloadFileSafely('/api/download-folder/MixedFolder', 'MixedFolder.zip');
    assert.equal(res.ok, true);
    assert.equal(res.status, 'saved');
    assert.equal(filesCreated.length, manifestFiles.length);
    assert.ok(peakHttp <= 6, `Expected peakHttp <= 6 across mixed files, got ${peakHttp}`);
    assert.equal(activeHttp, 0);
  });

  it('invokes getDirectoryHandle exactly 82 times with 0 concurrent races for 1,000 nested files across 82 dirs at depth 4', async () => {
    // 2 + 8 + 24 + 48 = 82 distinct subdirectories at depth 4
    const leafDirs: string[] = [];
    for (let i = 0; i < 2; i++) {
      for (let j = 0; j < 4; j++) {
        for (let k = 0; k < 3; k++) {
          for (let m = 0; m < 2; m++) {
            leafDirs.push(`l1_${i}/l2_${j}/l3_${k}/l4_${m}`);
          }
        }
      }
    }
    assert.equal(leafDirs.length, 48);

    const manifestFiles = Array.from({ length: 1000 }, (_, idx) => {
      const dir = leafDirs[idx % leafDirs.length];
      return {
        relativePath: `${dir}/file_${idx}.txt`,
        size: 64,
        url: `/api/files/${dir}/file_${idx}.txt`,
      };
    });
    const manifest = {
      folderName: 'DeepProject',
      totalBytes: manifestFiles.length * 64,
      files: manifestFiles,
    };

    const dirStats: DirInstrumentation = {
      subdirCalls: 0,
      concurrentRaces: 0,
      inFlightByKey: new Set(),
    };
    const filesCreated: MockFileHandle[] = [];
    const targetRoot = createMockDirectoryHandle('', dirStats, filesCreated, {
      dirDelayMs: 1,
    });
    setupDesktopWindow({
      showDirectoryPicker: async () => ({
        async getDirectoryHandle() {
          return targetRoot;
        },
      }),
    });

    const tinyBuf = new ArrayBuffer(64);
    let activeHttp = 0;
    let peakHttp = 0;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/office/download-token')) {
        return new Response(JSON.stringify({ token: 'tok', expiresInMs: 120000 }), { status: 200 });
      }
      if (url.includes('/api/folder-manifest')) {
        return new Response(JSON.stringify(manifest), { status: 200 });
      }
      activeHttp++;
      peakHttp = Math.max(peakHttp, activeHttp);
      try {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          body: null,
          arrayBuffer: async () => tinyBuf,
        } as unknown as Response;
      } finally {
        activeHttp--;
      }
    }) as typeof fetch;

    const res = await downloadMod.downloadFileSafely('/api/download-folder/DeepProject', 'DeepProject.zip');
    assert.equal(res.ok, true);
    assert.equal(res.status, 'saved');
    assert.equal(filesCreated.length, 1000);
    assert.equal(dirStats.subdirCalls, 82, `Expected exactly 82 getDirectoryHandle calls, got ${dirStats.subdirCalls}`);
    assert.equal(dirStats.concurrentRaces, 0, `Expected 0 concurrent creation races, got ${dirStats.concurrentRaces}`);
    assert.ok(peakHttp <= 6, `Expected peakHttp <= 6, got ${peakHttp}`);
  });

  it('evicts rejected directory promises from cache so retries succeed', async () => {
    let aCalls = 0;
    let bCalls = 0;
    const dirB = { name: 'b' };
    const dirA = {
      name: 'a',
      async getDirectoryHandle(name: string) {
        assert.equal(name, 'b');
        bCalls++;
        if (bCalls === 1) {
          throw new Error('Transient IPC failure');
        }
        return dirB;
      },
    };
    const rootDir = {
      async getDirectoryHandle(name: string) {
        assert.equal(name, 'a');
        aCalls++;
        return dirA;
      },
    };

    const cache = new Map<string, Promise<any>>();
    await assert.rejects(
      () => downloadMod.getOrCreateSubdir(rootDir, ['a', 'b'], cache),
      /Transient IPC failure/
    );
    assert.equal(cache.has('a'), true);
    assert.equal(cache.has('a/b'), false);

    const resolved = await downloadMod.getOrCreateSubdir(rootDir, ['a', 'b'], cache);
    assert.equal(resolved, dirB);
    assert.equal(aCalls, 1, 'Parent directory handle should remain cached');
    assert.equal(bCalls, 2, 'Evicted child directory should be retried once');
    assert.equal(cache.has('a/b'), true);
  });

  it('releases semaphore permits and aborts writable on failing range fetch without deadlocking other workers', async () => {
    setupDesktopWindow();
    const FILE_SIZE = 32 * 1024 * 1024; // 4 ranges of 8 MiB
    const buf8M = new ArrayBuffer(8 * 1024 * 1024);

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const rangeHeader = headers.Range || headers.range || '';
      const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader)!;
      const start = Number(match[1]);
      const end = Number(match[2]);

      await delay(2);
      if (url.includes('bad.bin') && start > 0) {
        return new Response(null, { status: 500 });
      }
      return {
        ok: true,
        status: 206,
        headers: new Headers({ 'Content-Range': `bytes ${start}-${end}/${FILE_SIZE}` }),
        body: null,
        arrayBuffer: async () => buf8M,
      } as unknown as Response;
    }) as typeof fetch;

    const transferSemaphore = new downloadMod.AsyncSemaphore(2);
    const writeSemaphore = new downloadMod.AsyncSemaphore(1);
    const badHandle = createMockFileHandle('bad.bin', { writeDelayMs: 2 });
    const goodHandle = createMockFileHandle('good.bin', { writeDelayMs: 2 });

    const [badResult, goodResult] = await Promise.allSettled([
      downloadMod.downloadParallelToDisk(
        'http://192.168.1.50:5050/api/files/bad.bin',
        badHandle,
        FILE_SIZE,
        undefined,
        transferSemaphore,
        writeSemaphore
      ),
      downloadMod.downloadParallelToDisk(
        'http://192.168.1.50:5050/api/files/good.bin',
        goodHandle,
        FILE_SIZE,
        undefined,
        transferSemaphore,
        writeSemaphore
      ),
    ]);

    assert.equal(badResult.status, 'rejected');
    assert.equal(badHandle.writable.aborted, true);
    assert.equal(goodResult.status, 'fulfilled');
    assert.equal(goodHandle.writable.closed, true);

    // Allow any sibling aborted workers to unwind, then verify zero leaked permits
    await delay(20);
    await transferSemaphore.acquire();
    await transferSemaphore.acquire();
    transferSemaphore.release();
    transferSemaphore.release();
    await writeSemaphore.acquire();
    writeSemaphore.release();
  });

  it('releases semaphore permits and aborts writable on failing disk write without deadlocking other workers', async () => {
    setupDesktopWindow();
    const FILE_SIZE = 32 * 1024 * 1024; // 4 ranges of 8 MiB
    const buf8M = new ArrayBuffer(8 * 1024 * 1024);

    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const rangeHeader = headers.Range || headers.range || '';
      const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader)!;
      const start = Number(match[1]);
      const end = Number(match[2]);
      await delay(2);
      return {
        ok: true,
        status: 206,
        headers: new Headers({ 'Content-Range': `bytes ${start}-${end}/${FILE_SIZE}` }),
        body: null,
        arrayBuffer: async () => buf8M,
      } as unknown as Response;
    }) as typeof fetch;

    const transferSemaphore = new downloadMod.AsyncSemaphore(2);
    const writeSemaphore = new downloadMod.AsyncSemaphore(1);
    const badHandle = createMockFileHandle('diskfail.bin', {
      writeDelayMs: 2,
      failOnWriteNumber: 1,
    });
    const goodHandle = createMockFileHandle('good.bin', { writeDelayMs: 2 });

    const [badResult, goodResult] = await Promise.allSettled([
      downloadMod.downloadParallelToDisk(
        'http://192.168.1.50:5050/api/files/diskfail.bin',
        badHandle,
        FILE_SIZE,
        undefined,
        transferSemaphore,
        writeSemaphore
      ),
      downloadMod.downloadParallelToDisk(
        'http://192.168.1.50:5050/api/files/good.bin',
        goodHandle,
        FILE_SIZE,
        undefined,
        transferSemaphore,
        writeSemaphore
      ),
    ]);

    assert.equal(badResult.status, 'rejected');
    assert.equal(badHandle.writable.aborted, true);
    assert.equal(goodResult.status, 'fulfilled');
    assert.equal(goodHandle.writable.closed, true);

    await delay(20);
    await transferSemaphore.acquire();
    await transferSemaphore.acquire();
    transferSemaphore.release();
    transferSemaphore.release();
    await writeSemaphore.acquire();
    writeSemaphore.release();
  });

  it('preserves backward compatibility for single-file downloadFileSafely without shared semaphore', async () => {
    const FILE_SIZE = 64 * 1024 * 1024; // Desktop disk tier (>= 64 MiB), 8 MiB slices
    const buf8M = new ArrayBuffer(8 * 1024 * 1024);
    const fileHandle = createMockFileHandle('movie.bin', { writeDelayMs: 1 });

    setupDesktopWindow({
      showSaveFilePicker: async () => fileHandle,
    });

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/office/download-token')) {
        return new Response(JSON.stringify({ token: 'tok', expiresInMs: 120000 }), { status: 200 });
      }
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const rangeHeader = headers.Range || headers.range || '';
      const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader)!;
      const start = Number(match[1]);
      const end = Number(match[2]);
      return {
        ok: true,
        status: 206,
        headers: new Headers({ 'Content-Range': `bytes ${start}-${end}/${FILE_SIZE}` }),
        body: null,
        arrayBuffer: async () => buf8M,
      } as unknown as Response;
    }) as typeof fetch;

    let finalPercent = 0;
    let mode: string | undefined;
    const res = await downloadMod.downloadFileSafely(
      '/api/files/movie.bin',
      'movie.bin',
      FILE_SIZE,
      (p) => {
        finalPercent = p.percent;
      },
      (stats) => {
        mode = stats.mode;
      }
    );

    assert.equal(res.ok, true);
    assert.equal(res.status, 'saved');
    assert.equal(mode, 'disk');
    assert.equal(finalPercent, 100);
    assert.equal(fileHandle.writable.closed, true);
    assert.equal(fileHandle.writable.writes.length, 8);
  });

  it('releases HTTP socket permits before slow writable.close() flushes and utilizes full 6 desktop sockets via shared semaphore', async () => {
    const manifestFiles = [
      ...Array.from({ length: 6 }, (_, i) => ({
        relativePath: `small_${i}.bin`,
        size: 1024,
        url: `/api/files/small_${i}.bin`,
      })),
      ...Array.from({ length: 6 }, (_, i) => ({
        relativePath: `mid_${i}.bin`,
        size: 5 * 1024 * 1024,
        url: `/api/files/mid_${i}.bin`,
      })),
    ];
    const manifest = {
      folderName: 'DirectPipeFolder',
      totalBytes: manifestFiles.reduce((s, f) => s + f.size, 0),
      files: manifestFiles,
    };

    let activeHttp = 0;
    let peakHttp = 0;
    let overlapHttpDuringClose = 0;
    let activeCloses = 0;
    const pipePreventCloseFlags: Array<boolean | undefined> = [];

    const filesCreated: MockFileHandle[] = [];
    const targetRoot = {
      name: 'DirectPipeRoot',
      async getDirectoryHandle() {
        return targetRoot;
      },
      async getFileHandle(name: string) {
        const writes: Array<{ position?: number; size: number }> = [];
        let closed = false;
        let aborted = false;
        const fh: MockFileHandle = {
          name,
          writable: {
            writes,
            get closed() { return closed; },
            set closed(v: boolean) { closed = v; },
            get aborted() { return aborted; },
            set aborted(v: boolean) { aborted = v; },
            async write(chunk: any) {
              writes.push({ size: chunk?.byteLength ?? chunk?.data?.byteLength ?? 0 });
            },
            async close() {
              activeCloses++;
              if (activeHttp > 0) overlapHttpDuringClose++;
              await delay(12);
              activeCloses--;
              closed = true;
            },
            async abort() {
              aborted = true;
            },
          },
          async createWritable() {
            return fh.writable;
          },
        };
        filesCreated.push(fh);
        return fh;
      },
    };

    setupDesktopWindow({
      showDirectoryPicker: async () => ({
        async getDirectoryHandle() {
          return targetRoot;
        },
      }),
    });

    const tinyBuf = new ArrayBuffer(1024);
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/office/download-token')) {
        return new Response(JSON.stringify({ token: 'tok', expiresInMs: 120000 }), { status: 200 });
      }
      if (url.includes('/api/folder-manifest')) {
        return new Response(JSON.stringify(manifest), { status: 200 });
      }

      activeHttp++;
      peakHttp = Math.max(peakHttp, activeHttp);
      if (activeCloses > 0) overlapHttpDuringClose++;
      await delay(6);
      activeHttp--;

      if (url.includes('mid_')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          body: {
            async pipeTo(_dest: any, opts?: { preventClose?: boolean }) {
              pipePreventCloseFlags.push(opts?.preventClose);
              await delay(3);
            },
          },
        } as unknown as Response;
      }

      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        body: null,
        arrayBuffer: async () => tinyBuf,
      } as unknown as Response;
    }) as typeof fetch;

    const sharedSem = downloadMod.getSharedTransferSocketSemaphore();
    const res = await downloadMod.downloadFileSafely(
      '/api/download-folder/DirectPipeFolder',
      'DirectPipeFolder.zip',
      manifest.totalBytes,
      undefined,
      undefined,
      { socketSemaphore: sharedSem }
    );

    assert.equal(res.ok, true);
    assert.equal(res.status, 'saved');
    assert.equal(filesCreated.length, 12);
    assert.ok(filesCreated.every((fh) => fh.writable.closed && !fh.writable.aborted));
    assert.equal(peakHttp, 6, `Expected shared desktop socket semaphore to utilize all 6 sockets, got ${peakHttp}`);
    assert.ok(pipePreventCloseFlags.length === 6 && pipePreventCloseFlags.every((v) => v === true));
    assert.ok(overlapHttpDuringClose > 0, 'Expected subsequent HTTP fetches to overlap with slow writable.close() flushes');
  });
});
