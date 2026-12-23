import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { createServer, type ViteDevServer } from 'vite';

function sha256Hex(data: Uint8Array): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function makePatternBytes(size: number, seed = 29): Uint8Array<ArrayBuffer> {
  const buf = new Uint8Array(new ArrayBuffer(size));
  for (let i = 0; i < size; i += 4096) {
    buf[i] = ((i / 4096) + seed) & 0xff;
  }
  if (size > 0) {
    buf[0] = (seed + 3) & 0xff;
    buf[size - 1] = (seed + 9) & 0xff;
  }
  return buf;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for condition');
    }
    await delay(10);
  }
}

describe('Web download in-session range checkpoints, disk resume, and transferManager pause/resume', () => {
  let vite: ViteDevServer;
  let downloadMod: typeof import('../src/utils/download.ts');
  let managerMod: typeof import('../src/utils/transferManager.ts');
  let shaMod: typeof import('../src/utils/sha256.ts');

  const originalWindow = (globalThis as any).window;
  const originalDocument = (globalThis as any).document;
  const originalFetch = globalThis.fetch;
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  before(async () => {
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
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
    managerMod = (await vite.ssrLoadModule('/src/utils/transferManager.ts')) as typeof import('../src/utils/transferManager.ts');
    shaMod = (await vite.ssrLoadModule('/src/utils/sha256.ts')) as typeof import('../src/utils/sha256.ts');
  });

  after(async () => {
    await vite?.close();
    if (originalNavigator) {
      Object.defineProperty(globalThis, 'navigator', originalNavigator);
    }
  });

  let windowListeners: Map<string, Set<() => void>>;

  beforeEach(() => {
    windowListeners = new Map();
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
        platform: 'MacIntel',
        maxTouchPoints: 0,
      },
      configurable: true,
      writable: true,
    });
    (globalThis as any).window = {
      location: {
        origin: 'http://192.168.1.50:5050',
        hostname: '192.168.1.50',
        protocol: 'http:',
        pathname: '/',
      },
      addEventListener(event: string, fn: () => void) {
        if (!windowListeners.has(event)) windowListeners.set(event, new Set());
        windowListeners.get(event)!.add(fn);
      },
      removeEventListener(event: string, fn: () => void) {
        windowListeners.get(event)?.delete(fn);
      },
      URL: {
        createObjectURL(blob: Blob) {
          return `blob:test/${blob.size}`;
        },
        revokeObjectURL() {},
      },
    };
    (globalThis as any).document = {
      visibilityState: 'visible',
      body: {
        appendChild() {},
        removeChild() {},
      },
      createElement() {
        return {
          href: '',
          download: '',
          style: {},
          click() {},
        };
      },
      addEventListener() {},
      removeEventListener() {},
    };
  });

  afterEach(() => {
    shaMod.terminateSha256WorkerPool();
    globalThis.fetch = originalFetch;
    (globalThis as any).window = originalWindow;
    (globalThis as any).document = originalDocument;
    if (originalNavigator) {
      Object.defineProperty(globalThis, 'navigator', originalNavigator);
    }
  });

  it('skips completed ranges on resume for parallel Blob downloads and passes SHA-256 verification', async () => {
    // 10 MB file -> 3 ranges of 4MB, 4MB, 2MB
    const fileSize = 10 * 1024 * 1024;
    const payload = makePatternBytes(fileSize, 11);
    const expectedSha = sha256Hex(payload);
    const requestedRanges: string[] = [];

    const checkpoint = downloadMod.createDownloadCheckpoint(fileSize);
    const pauseController = new AbortController();
    let pauseRequested = false;
    let resolveRange0Done!: () => void;
    const range0Done = new Promise<void>((resolve) => {
      resolveRange0Done = resolve;
    });

    globalThis.fetch = (async (_input: any, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const rangeHdr = headers.get('Range') || '';
      requestedRanges.push(rangeHdr);
      const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHdr);
      assert.ok(match, `Expected byte range header, got: ${rangeHdr}`);
      const start = Number(match[1]);
      const end = Number(match[2]);

      // Complete range 0 first, then pause before range 1+ finishes
      if (start > 0) {
        await range0Done;
        if (!pauseRequested) {
          pauseRequested = true;
          pauseController.abort('pause');
        }
        throw downloadMod.createAbortError('Paused');
      }

      const slice = payload.subarray(start, end + 1);
      return new Response(slice, {
        status: 206,
        headers: {
          'Content-Range': `bytes ${start}-${end}/${fileSize}`,
          'X-Content-SHA256': expectedSha,
          'X-AirBridge-Resume-Token': 'lease-tok-123',
        },
      });
    }) as typeof fetch;

    const firstAttempt = await downloadMod.downloadFileSafely(
      '/api/files/video.mp4',
      'video.mp4',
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
    assert.equal(checkpoint.completedRanges.has(0), true);
    assert.equal(checkpoint.resumeToken, 'lease-tok-123');
    assert.equal(checkpoint.expectedSha256, expectedSha);

    // Resume: range 0 must NOT be requested again, and X-AirBridge-Resume-Token must be sent
    requestedRanges.length = 0;
    const seenResumeTokens: Array<string | null> = [];
    globalThis.fetch = (async (input: any, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : String(input?.url || '');
      if (urlStr.includes('download-token')) {
        return new Response(JSON.stringify({ token: 'dl-tok' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const headers = new Headers(init?.headers);
      const rangeHdr = headers.get('Range') || '';
      requestedRanges.push(rangeHdr);
      seenResumeTokens.push(headers.get('X-AirBridge-Resume-Token'));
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

    const resumedAttempt = await downloadMod.downloadFileSafely(
      '/api/files/video.mp4',
      'video.mp4',
      fileSize,
      undefined,
      undefined,
      {
        checkpoint,
        deferBlobRevocation: true,
      }
    );
    assert.equal(resumedAttempt.ok, true);
    assert.equal(resumedAttempt.status, 'saved');
    assert.equal(
      requestedRanges.some((r) => r.startsWith('bytes=0-')),
      false,
      `Range 0 should have been skipped on resume, got ${JSON.stringify(requestedRanges)}`
    );
    assert.ok(seenResumeTokens.every((tok) => tok === 'lease-tok-123'));
  });

  it('keeps partial disk writes intact on pause, reopens handle with keepExistingData: true on resume, and verifies SHA-256', async () => {
    // 64 MB disk tier triggers on >= 64MB when showSaveFilePicker is available;
    // test downloadParallelToDisk directly with 8MB (2 ranges of 4MB) for fast deterministic verification.
    const fileSize = 8 * 1024 * 1024;
    const payload = makePatternBytes(fileSize, 42);
    const expectedSha = sha256Hex(payload);

    const diskBuffer = new Uint8Array(fileSize);
    const createWritableCalls: Array<any> = [];
    let abortCalls = 0;
    let closeCalls = 0;

    const mockHandle = {
      async createWritable(opts?: { keepExistingData?: boolean }) {
        createWritableCalls.push(opts ?? null);
        return {
          async write(chunk: { type: 'write'; position: number; data: Uint8Array }) {
            diskBuffer.set(chunk.data, chunk.position);
          },
          async close() {
            closeCalls += 1;
          },
          async abort() {
            abortCalls += 1;
          },
        };
      },
      async getFile() {
        return new Blob([diskBuffer]);
      },
    };

    const checkpoint = downloadMod.createDownloadCheckpoint(fileSize);
    const pauseController = new AbortController();
    let pauseRequested = false;
    let resolveRange0Done!: () => void;
    const range0Done = new Promise<void>((resolve) => {
      resolveRange0Done = resolve;
    });

    globalThis.fetch = (async (_input: any, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const match = /^bytes=(\d+)-(\d+)$/.exec(headers.get('Range') || '')!;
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
        },
      });
    }) as typeof fetch;

    await assert.rejects(() =>
      downloadMod.downloadParallelToDisk(
        'http://192.168.1.50:5050/api/files/disk.bin',
        mockHandle,
        fileSize,
        () => {
          if (checkpoint.completedRanges.has(0)) {
            resolveRange0Done();
          }
        },
        undefined,
        undefined,
        pauseController.signal,
        checkpoint,
        () => pauseRequested
      )
    );

    // Partial write must have been closed (NOT aborted) and range 0 persisted
    assert.equal(abortCalls, 0);
    assert.equal(closeCalls, 1);
    assert.equal(checkpoint.completedRanges.has(0), true);
    assert.equal(checkpoint.fileHandle, mockHandle);

    // Resume: must call createWritable({ keepExistingData: true }) and skip range 0
    const resumedRanges: string[] = [];
    globalThis.fetch = (async (_input: any, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const rangeHdr = headers.get('Range') || '';
      resumedRanges.push(rangeHdr);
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

    const ok = await downloadMod.downloadParallelToDisk(
      'http://192.168.1.50:5050/api/files/disk.bin',
      mockHandle,
      fileSize,
      undefined,
      undefined,
      undefined,
      undefined,
      checkpoint
    );
    assert.equal(ok, true);
    assert.deepEqual(createWritableCalls[1], { keepExistingData: true });
    assert.equal(resumedRanges.length, 1);
    assert.equal(resumedRanges[0], `bytes=${4 * 1024 * 1024}-${fileSize - 1}`);
    assert.equal(sha256Hex(diskBuffer), expectedSha);
  });

  it('discards stale checkpoint and returns staleCheckpoint: true when X-Content-SHA256 changes during pause', async () => {
    const fileSize = 8 * 1024 * 1024;
    const payloadV1 = makePatternBytes(fileSize, 1);
    const payloadV2 = makePatternBytes(fileSize, 99);
    const shaV1 = sha256Hex(payloadV1);
    const shaV2 = sha256Hex(payloadV2);

    const checkpoint = downloadMod.createDownloadCheckpoint(fileSize);
    checkpoint.fileSize = fileSize;
    checkpoint.chunkSize = 4 * 1024 * 1024;
    checkpoint.totalRanges = 2;
    checkpoint.completedRanges.add(0);
    checkpoint.loadedBytes = 4 * 1024 * 1024;
    checkpoint.expectedSha256 = shaV1;
    checkpoint.rangeBlobs = [new Blob([payloadV1.subarray(0, 4 * 1024 * 1024)])];

    globalThis.fetch = (async (_input: any, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const match = /^bytes=(\d+)-(\d+)$/.exec(headers.get('Range') || '')!;
      const start = Number(match[1]);
      const end = Number(match[2]);
      return new Response(payloadV2.subarray(start, end + 1), {
        status: 206,
        headers: {
          'Content-Range': `bytes ${start}-${end}/${fileSize}`,
          'X-Content-SHA256': shaV2,
        },
      });
    }) as typeof fetch;

    const res = await downloadMod.downloadFileSafely(
      '/api/files/changed.bin',
      'changed.bin',
      fileSize,
      undefined,
      undefined,
      { checkpoint }
    );
    assert.equal(res.ok, false);
    assert.equal(res.status, 'failed');
    assert.equal(res.staleCheckpoint, true);
    assert.match(res.error || '', /changed on host/i);
    assert.equal(checkpoint.completedRanges.size, 0);
  });

  it('supports transferManager pause, resume, offline/online auto-recovery, and keeps batch ZIP non-pausable', async () => {
    const fileSize = 10 * 1024 * 1024;
    let callCount = 0;
    let releaseSecondRun: (() => void) | undefined;

    const manager = managerMod.createTransferManager({
      downloadFn: async (_path, _filename, _size, onProgress, _onComplete, options) => {
        callCount += 1;
        if (callCount === 1) {
          options?.checkpoint?.completedRanges.add(0);
          if (options?.checkpoint) {
            options.checkpoint.loadedBytes = 4 * 1024 * 1024;
          }
          onProgress?.({ percent: 40, loadedBytes: 4 * 1024 * 1024, speedMBs: 25 });
          await new Promise<void>((resolve) => {
            options?.signal?.addEventListener('abort', () => resolve(), { once: true });
          });
          return { ok: false, status: 'cancelled' };
        }
        onProgress?.({ percent: 70, loadedBytes: 7 * 1024 * 1024, speedMBs: 30 });
        await new Promise<void>((resolve) => {
          releaseSecondRun = resolve;
          options?.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        if (options?.signal?.aborted) {
          return { ok: false, status: 'cancelled' };
        }
        return { ok: true, status: 'saved', mode: 'parallel', durationMs: 500 };
      },
      batchZipDownloadFn: async () => ({
        ok: true,
        status: 'saved',
        mode: 'parallel',
      }),
    });

    try {
      const zipId = manager.enqueueBatchZipDownload({
        relativePaths: ['a.txt', 'b.txt'],
        filename: 'bundle.zip',
        estimatedBytes: 10 * 1024 * 1024,
      });
      const zipJob = manager.getSnapshot().jobs.find((j) => j.id === zipId)!;
      assert.notEqual(zipJob.canPause, true);

      const dlId = manager.enqueueDownload({
        path: '/api/files/demo.mp4',
        filename: 'demo.mp4',
        fileSize,
      });

      await waitFor(() => {
        const job = manager.getSnapshot().jobs.find((j) => j.id === dlId);
        return job?.status === 'active' && job.percent === 40;
      });
      const activeJob = manager.getSnapshot().jobs.find((j) => j.id === dlId)!;
      assert.equal(activeJob.canPause, true);
      assert.equal(activeJob.loadedBytes, 4 * 1024 * 1024);

      // Manual pause preserves percent & loadedBytes
      manager.pauseTransfer(dlId);
      await waitFor(() => manager.getSnapshot().jobs.find((j) => j.id === dlId)?.status === 'paused');
      const pausedJob = manager.getSnapshot().jobs.find((j) => j.id === dlId)!;
      assert.equal(pausedJob.percent, 40);
      assert.equal(pausedJob.loadedBytes, 4 * 1024 * 1024);
      assert.equal(pausedJob.pausedReason, 'manual');

      // Manual resume continues from checkpoint
      manager.resumeTransfer(dlId);
      await waitFor(() => {
        const job = manager.getSnapshot().jobs.find((j) => j.id === dlId);
        return job?.status === 'active' && job.percent === 70;
      });

      // Browser offline event auto-pauses active download
      for (const fn of windowListeners.get('offline') ?? []) fn();
      await waitFor(() => {
        const job = manager.getSnapshot().jobs.find((j) => j.id === dlId);
        return job?.status === 'paused' && job.pausedReason === 'offline';
      });

      // Browser online event auto-resumes offline-paused download
      for (const fn of windowListeners.get('online') ?? []) fn();
      await waitFor(() => manager.getSnapshot().jobs.find((j) => j.id === dlId)?.status === 'active');
      if (releaseSecondRun) {
        releaseSecondRun();
      }
      await waitFor(() => manager.getSnapshot().jobs.find((j) => j.id === dlId)?.status === 'completed');
    } finally {
      manager.destroy();
    }
  });

  describe('canDownloadPause capability helper and Service Worker pause gating', () => {
    const enableSwController = (controller: any = { postMessage() {} }) => {
      Object.defineProperty(globalThis, 'navigator', {
        value: {
          ...(globalThis as any).navigator,
          serviceWorker: { controller },
        },
        configurable: true,
        writable: true,
      });
    };

    it('gates canDownloadPause accurately across desktop Tier 1, Tier 2a (SW), Tier 2 (Blob), and mobile Turbo', () => {
      const MB = 1024 * 1024;

      // Desktop without showSaveFilePicker + Service Worker active:
      // - 4..63 MB (Tier 2 in-memory Blob): pausable
      // - >= 64 MB (Tier 2a Service Worker stream): NOT pausable
      enableSwController();
      assert.equal(downloadMod.canDownloadUseParallelRanges('/api/files/mid.bin', 16 * MB), true);
      assert.equal(downloadMod.canDownloadPause('/api/files/mid.bin', 16 * MB), true);
      assert.equal(downloadMod.canDownloadUseParallelRanges('/api/files/large.bin', 200 * MB), true);
      assert.equal(downloadMod.canDownloadPause('/api/files/large.bin', 200 * MB), false);

      // Desktop with showSaveFilePicker + Service Worker active:
      // - >= 64 MB (Tier 1 disk write): pausable
      (globalThis as any).window.showSaveFilePicker = async () => ({});
      assert.equal(downloadMod.canDownloadPause('/api/files/large.bin', 200 * MB), true);
      delete (globalThis as any).window.showSaveFilePicker;

      // Desktop without showSaveFilePicker and WITHOUT Service Worker:
      // - 200 MB falls back to checkpointed Tier 2 Blob: pausable
      Object.defineProperty(globalThis, 'navigator', {
        value: {
          userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
          platform: 'MacIntel',
          maxTouchPoints: 0,
        },
        configurable: true,
        writable: true,
      });
      assert.equal(downloadMod.canDownloadPause('/api/files/large.bin', 200 * MB), true);

      // Android Mobile Turbo with Service Worker active: NOT pausable (routes to SW stream)
      Object.defineProperty(globalThis, 'navigator', {
        value: {
          userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36',
          platform: 'Linux armv8l',
          maxTouchPoints: 5,
          serviceWorker: { controller: { postMessage() {} } },
        },
        configurable: true,
        writable: true,
      });
      assert.equal(downloadMod.canDownloadUseParallelRanges('/api/files/mobile.mp4', 32 * MB, true), true);
      assert.equal(downloadMod.canDownloadPause('/api/files/mobile.mp4', 32 * MB, true), false);

      // Android Mobile Turbo WITHOUT Service Worker: pausable (routes to checkpointed Blob)
      Object.defineProperty(globalThis, 'navigator', {
        value: {
          userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36',
          platform: 'Linux armv8l',
          maxTouchPoints: 5,
        },
        configurable: true,
        writable: true,
      });
      assert.equal(downloadMod.canDownloadPause('/api/files/mobile.mp4', 32 * MB, true), true);

      // Non-single-file archive URLs and loopback are never pausable
      assert.equal(downloadMod.canDownloadPause('/api/download-folder/docs', 100 * MB), false);
    });

    it('starts Desktop Tier 2a and Mobile Turbo SW downloads with canPause: false and ignores offline auto-pause', async () => {
      const MB = 1024 * 1024;
      enableSwController();

      let receivedCheckpoint: unknown = 'unset';
      let finishDownload!: () => void;

      const manager = managerMod.createTransferManager({
        downloadFn: async (_path, _filename, _size, onProgress, _onComplete, options) => {
          receivedCheckpoint = options?.checkpoint;
          onProgress?.({ percent: 30, loadedBytes: 60 * MB, speedMBs: 40 });
          await new Promise<void>((resolve) => {
            finishDownload = resolve;
            options?.signal?.addEventListener('abort', () => resolve(), { once: true });
          });
          if (options?.signal?.aborted) {
            return { ok: false, status: 'cancelled' };
          }
          return { ok: true, status: 'saved', mode: 'parallel', durationMs: 400 };
        },
      });

      try {
        // Desktop Tier 2a (>= 64 MB without showSaveFilePicker)
        const dlId = manager.enqueueDownload({
          path: '/api/files/movie.mkv',
          filename: 'movie.mkv',
          fileSize: 200 * MB,
        });

        await waitFor(() => {
          const job = manager.getSnapshot().jobs.find((j) => j.id === dlId);
          return job?.status === 'active' && job.percent === 30;
        });

        const activeJob = manager.getSnapshot().jobs.find((j) => j.id === dlId)!;
        assert.equal(activeJob.canPause, false);
        assert.equal(receivedCheckpoint, undefined);

        // Browser offline event must NOT pause a non-checkpointed SW download
        for (const fn of windowListeners.get('offline') ?? []) fn();
        await delay(30);
        const afterOffline = manager.getSnapshot().jobs.find((j) => j.id === dlId)!;
        assert.equal(afterOffline.status, 'active');
        assert.equal(afterOffline.pausedReason, undefined);

        // Explicit pauseTransfer call must also be a no-op
        manager.pauseTransfer(dlId);
        await delay(20);
        assert.equal(manager.getSnapshot().jobs.find((j) => j.id === dlId)?.status, 'active');

        finishDownload();
        await waitFor(() => manager.getSnapshot().jobs.find((j) => j.id === dlId)?.status === 'completed');
      } finally {
        manager.destroy();
      }
    });

    it('dynamically downgrades job.canPause to false when Tier 1 disk download falls back to Service Worker streaming', async () => {
      const MB = 1024 * 1024;
      const fileSize = 64 * MB;
      let swPort: MessagePort | null = null;
      let releaseFirstRange!: () => void;
      let swStarted = false;

      const controllerStub = {
        postMessage(msg: any, transfer?: Transferable[]) {
          swPort = transfer?.[0] as MessagePort;
          swPort.onmessage = (ev: MessageEvent) => {
            if (ev.data?.type === 'chunk') {
              swPort?.postMessage({ type: 'pull' });
            } else if (ev.data?.type === 'end') {
              swPort?.postMessage({ type: 'done' });
              swPort?.close();
            }
          };
          queueMicrotask(() => swPort?.postMessage({ type: 'ready', id: msg.id }));
        },
      };
      enableSwController(controllerStub);

      // Provide showSaveFilePicker so enqueueDownload starts with canPause: true,
      // then fail the picker with SecurityError (simulating Auto-Save without user gesture)
      (globalThis as any).window.showSaveFilePicker = async () => {
        const err = new Error('User gesture required');
        err.name = 'SecurityError';
        throw err;
      };
      (globalThis as any).document.body.appendChild = (el: { src?: string }) => {
        if (el.src && el.src.startsWith('/sw-download/')) {
          swStarted = true;
          queueMicrotask(() => swPort?.postMessage({ type: 'start' }));
        }
      };

      const firstRangeGate = new Promise<void>((resolve) => {
        releaseFirstRange = resolve;
      });

      globalThis.fetch = (async (input: any, init?: RequestInit) => {
        const urlStr = typeof input === 'string' ? input : String(input?.url || '');
        if (urlStr.includes('download-token')) {
          return new Response(JSON.stringify({ token: 'tok', expiresInMs: 120000 }), { status: 200 });
        }
        const headers = new Headers(init?.headers);
        const match = /^bytes=(\d+)-(\d+)$/.exec(headers.get('Range') || '')!;
        const start = Number(match[1]);
        const end = Number(match[2]);
        await firstRangeGate;
        if (init?.signal?.aborted) {
          throw downloadMod.createAbortError();
        }
        return new Response(new Uint8Array(end - start + 1), {
          status: 206,
          headers: { 'Content-Range': `bytes ${start}-${end}/${fileSize}` },
        });
      }) as typeof fetch;

      const manager = managerMod.createTransferManager({
        downloadFn: downloadMod.downloadFileSafely,
      });

      try {
        const dlId = manager.enqueueDownload({
          path: '/api/files/autosave-big.bin',
          filename: 'autosave-big.bin',
          fileSize,
        });

        // Wait until SW stream registration begins; job.canPause must already be downgraded to false
        await waitFor(() => swStarted);
        const downgradedJob = manager.getSnapshot().jobs.find((j) => j.id === dlId)!;
        assert.equal(downgradedJob.status, 'active');
        assert.equal(downgradedJob.canPause, false);

        // Offline event must not pause the downgraded SW download
        for (const fn of windowListeners.get('offline') ?? []) fn();
        await delay(20);
        assert.equal(manager.getSnapshot().jobs.find((j) => j.id === dlId)?.status, 'active');

        releaseFirstRange();
        await waitFor(() => manager.getSnapshot().jobs.find((j) => j.id === dlId)?.status === 'completed');
      } finally {
        try {
          (swPort as MessagePort | null)?.close();
        } catch {}
        manager.destroy();
      }
    });

    it('resets paused loadedBytes and percent to 0 with hasCheckpoint: false when paused before any range completes', async () => {
      const fileSize = 10 * 1024 * 1024;

      for (const rejectOnAbort of [false, true]) {
        let abortSeen = false;
        const manager = managerMod.createTransferManager({
          downloadFn: async (_path, _filename, _size, onProgress, _onComplete, options) => {
            // Simulate partial streaming progress before any full range completes (completedRanges stays empty)
            onProgress?.({ percent: 25, loadedBytes: 2.5 * 1024 * 1024, speedMBs: 20 });
            await new Promise<void>((resolve) => {
              options?.signal?.addEventListener(
                'abort',
                () => {
                  abortSeen = true;
                  resolve();
                },
                { once: true }
              );
            });
            if (rejectOnAbort) {
              throw downloadMod.createAbortError('Paused');
            }
            return { ok: false, status: 'cancelled' };
          },
        });

        try {
          const dlId = manager.enqueueDownload({
            path: '/api/files/early-pause.bin',
            filename: 'early-pause.bin',
            fileSize,
          });

          await waitFor(() => {
            const job = manager.getSnapshot().jobs.find((j) => j.id === dlId);
            return job?.status === 'active' && job.percent === 25;
          });

          manager.pauseTransfer(dlId);
          await waitFor(() => abortSeen);
          await delay(20);

          const pausedJob = manager.getSnapshot().jobs.find((j) => j.id === dlId)!;
          assert.equal(pausedJob.status, 'paused');
          assert.equal(pausedJob.hasCheckpoint, false);
          assert.equal(pausedJob.loadedBytes, 0);
          assert.equal(pausedJob.percent, 0);
        } finally {
          manager.destroy();
        }
      }
    });

    it('renders TransferTray Pause controls and paused downloaded byte totals only when supported and checkpointed', async () => {
      const React = (await import('react')).default;
      const { renderToStaticMarkup } = await import('react-dom/server');
      const localeMod = (await vite.ssrLoadModule('/src/i18n/locale.ts')) as typeof import('../src/i18n/locale.ts');
      await localeMod.loadLocaleCatalog('en');
      const { I18nProvider } = (await vite.ssrLoadModule('/src/i18n/index.ts')) as {
        I18nProvider: React.ComponentType<{ children?: React.ReactNode }>;
      };
      const { TransferManagerContext } = (await vite.ssrLoadModule('/src/hooks/useTransferManager.ts')) as typeof import('../src/hooks/useTransferManager.ts');
      const trayMod = (await vite.ssrLoadModule('/src/components/TransferTray.tsx')) as {
        TransferTray: React.ComponentType<Record<string, never>>;
      };

      const renderTrayWithJobs = (jobs: import('../src/utils/transferManager.ts').TransferJob[]) => {
        const ctxValue: import('../src/hooks/useTransferManager.ts').TransferManagerContextValue = {
          jobs,
          activeCount: jobs.filter((j) => j.status === 'active').length,
          queuedCount: jobs.filter((j) => j.status === 'queued').length,
          pausedCount: jobs.filter((j) => j.status === 'paused').length,
          failedCount: jobs.filter((j) => j.status === 'failed' || j.status === 'partial').length,
          completedCount: jobs.filter((j) => j.status === 'completed' || j.status === 'started_native').length,
          enqueueUpload: () => '',
          enqueueDownload: () => '',
          enqueueBatchZipDownload: () => '',
          recordCompletedDownload: () => '',
          pauseTransfer: () => {},
          resumeTransfer: () => {},
          cancelTransfer: () => {},
          retryTransfer: () => {},
          retryTransferFile: () => {},
          skipTransferFile: () => {},
          redownloadTransfer: () => {},
          dismissTransfer: () => {},
          clearCompleted: () => {},
          setCallbacks: () => {},
          getActiveDownloadForKey: () => undefined,
        };
        return renderToStaticMarkup(
          React.createElement(
            I18nProvider,
            null,
            React.createElement(
              TransferManagerContext.Provider,
              { value: ctxValue },
              React.createElement(trayMod.TransferTray)
            )
          )
        );
      };

      const now = Date.now();
      const MB = 1024 * 1024;

      // 1) Active SW download (canPause: false) -> Cancel button only, NO Pause button
      const swHtml = renderTrayWithJobs([
        {
          id: 'dl-sw-1',
          kind: 'download',
          label: 'sw-stream.iso',
          status: 'active',
          percent: 42,
          loadedBytes: 84 * MB,
          totalBytes: 200 * MB,
          canPause: false,
          hasCheckpoint: false,
          canRetry: false,
          createdAt: now,
          updatedAt: now,
        },
      ]);
      assert.ok(swHtml.includes('sw-stream.iso'), 'Expected SW job in TransferTray markup');
      assert.ok(swHtml.includes('Cancel'), `Expected Cancel button for active SW download, got: ${swHtml}`);
      assert.equal(swHtml.includes('Pause sw-stream.iso'), false, 'Pause button must be hidden for SW download');

      // 2) Active checkpointed download (canPause: true) -> renders Pause and Cancel buttons
      const activeCheckpointedHtml = renderTrayWithJobs([
        {
          id: 'dl-chk-1',
          kind: 'download',
          label: 'resumable.zip',
          status: 'active',
          percent: 25,
          loadedBytes: 4 * MB,
          totalBytes: 16 * MB,
          canPause: true,
          hasCheckpoint: true,
          canRetry: false,
          createdAt: now,
          updatedAt: now,
        },
      ]);
      assert.ok(activeCheckpointedHtml.includes('Pause resumable.zip'), 'Pause button must render for checkpointed download');

      // 3) Paused download with hasCheckpoint: false -> renders Paused without downloaded bytes
      const pausedNoCheckpointHtml = renderTrayWithJobs([
        {
          id: 'dl-paused-nochk',
          kind: 'download',
          label: 'early-pause.bin',
          status: 'paused',
          pausedReason: 'manual',
          percent: 15,
          loadedBytes: 12 * MB,
          totalBytes: 80 * MB,
          canPause: true,
          hasCheckpoint: false,
          canRetry: false,
          createdAt: now,
          updatedAt: now,
        },
      ]);
      assert.ok(pausedNoCheckpointHtml.includes('Paused'), 'Expected Paused label');
      assert.equal(
        pausedNoCheckpointHtml.includes('downloaded'),
        false,
        'Paused download without checkpoint must omit downloaded byte count'
      );

      // 4) Paused download with hasCheckpoint: true -> renders Paused with downloaded byte count
      const pausedWithCheckpointHtml = renderTrayWithJobs([
        {
          id: 'dl-paused-chk',
          kind: 'download',
          label: 'checkpointed.bin',
          status: 'paused',
          pausedReason: 'manual',
          percent: 50,
          loadedBytes: 12 * MB,
          totalBytes: 24 * MB,
          canPause: true,
          hasCheckpoint: true,
          canRetry: false,
          createdAt: now,
          updatedAt: now,
        },
      ]);
      assert.ok(pausedWithCheckpointHtml.includes('Paused'), 'Expected Paused label');
      assert.ok(
        pausedWithCheckpointHtml.includes('12 MB downloaded'),
        `Expected checkpointed downloaded byte count, got: ${pausedWithCheckpointHtml}`
      );

      // 5) Paused upload -> still renders saved on host byte count
      const pausedUploadHtml = renderTrayWithJobs([
        {
          id: 'up-paused-1',
          kind: 'upload',
          label: 'archive.tar',
          status: 'paused',
          pausedReason: 'manual',
          percent: 25,
          loadedBytes: 8 * MB,
          totalBytes: 32 * MB,
          canPause: true,
          canRetry: false,
          createdAt: now,
          updatedAt: now,
        },
      ]);
      assert.ok(
        pausedUploadHtml.includes('8 MB saved on host'),
        `Expected upload saved on host byte count, got: ${pausedUploadHtml}`
      );
    });
  });
});
