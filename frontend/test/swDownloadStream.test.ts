import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { createServer, type ViteDevServer } from 'vite';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('Service Worker parallel range download streaming', () => {
  let vite: ViteDevServer;
  let downloadMod: typeof import('../src/utils/download.ts');

  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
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
  });

  after(async () => {
    await vite?.close();
    if (originalNavigator) {
      Object.defineProperty(globalThis, 'navigator', originalNavigator);
    }
  });

  beforeEach(() => {
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
        platform: 'MacIntel',
        maxTouchPoints: 0,
      },
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    (globalThis as any).window = originalWindow;
    (globalThis as any).document = originalDocument;
    globalThis.fetch = originalFetch;
    if (originalNavigator) {
      Object.defineProperty(globalThis, 'navigator', originalNavigator);
    }
  });

  function setupSwStreamEnv(options: {
    userAgent?: string;
    platform?: string;
    maxTouchPoints?: number;
    startDelayMs?: number;
    cancelDelayMs?: number;
  } = {}) {
    const receivedChunks: Uint8Array[] = [];
    let clickedHref = '';
    let swEnded = false;
    let swPort: MessagePort | null = null;

    const controllerStub = {
      postMessage(msg: any, transfer?: Transferable[]) {
        assert.equal(msg.type, 'AIRBRIDGE_SW_DOWNLOAD_REGISTER');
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

    Object.defineProperty(globalThis, 'navigator', {
      value: {
        userAgent:
          options.userAgent ??
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
        platform: options.platform ?? 'MacIntel',
        maxTouchPoints: options.maxTouchPoints ?? 0,
        serviceWorker: { controller: controllerStub },
      },
      configurable: true,
      writable: true,
    });

    (globalThis as any).window = {
      location: { origin: 'https://192.168.1.50:5443', protocol: 'https:' },
      addEventListener() {},
      removeEventListener() {},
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
            if (options.cancelDelayMs !== undefined) {
              setTimeout(() => {
                swPort?.postMessage({ type: 'cancel' });
                swPort?.close();
              }, options.cancelDelayMs);
            } else if (options.startDelayMs !== undefined && options.startDelayMs > 0) {
              setTimeout(() => {
                swPort?.postMessage({ type: 'start' });
              }, options.startDelayMs);
            } else {
              queueMicrotask(() => swPort?.postMessage({ type: 'start' }));
            }
          }
        },
        removeChild() {},
      },
    };

    return {
      receivedChunks,
      getClickedHref: () => clickedHref,
      isSwEnded: () => swEnded,
      getSwPort: () => swPort,
      closePort: () => {
        try {
          if (swPort) {
            swPort.onmessage = null;
            swPort.close();
          }
        } catch {}
      },
    };
  }

  it('assembles out-of-order 6x range slices in exact byte order via MessagePort and writes to OS downloads', async () => {
    const TOTAL_SIZE = 72 * 1024 * 1024; // 72 MiB -> 9 slices of 8 MiB
    const SLICE_SIZE = 8 * 1024 * 1024;
    const env = setupSwStreamEnv();

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/office/download-token')) {
        return new Response(JSON.stringify({ token: 'tok', expiresInMs: 120000 }), { status: 200 });
      }
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const match = /^bytes=(\d+)-(\d+)$/.exec(headers.Range || headers.range || '')!;
      const start = Number(match[1]);
      const end = Number(match[2]);
      const sliceIndex = Math.floor(start / SLICE_SIZE);
      // Deliberately complete lower-index slices slower so out-of-order assembly is exercised
      await delay(sliceIndex % 2 === 0 ? 15 : 2);
      const buf = new Uint8Array(end - start + 1);
      buf.fill((sliceIndex + 17) & 0xff);
      return {
        ok: true,
        status: 206,
        headers: new Headers({ 'Content-Range': `bytes ${start}-${end}/${TOTAL_SIZE}` }),
        body: null,
        arrayBuffer: async () => buf.buffer,
      } as unknown as Response;
    }) as typeof fetch;

    const startedAt = performance.now();
    const result = await downloadMod.downloadFileSafely('/api/files/big-video.mp4', 'big-video.mp4', TOTAL_SIZE);
    const elapsedMs = performance.now() - startedAt;

    assert.equal(result.ok, true);
    assert.equal(result.status, 'saved');
    assert.equal(result.mode, 'parallel');
    assert.equal(env.isSwEnded(), true);
    assert.ok(elapsedMs < 1000, `Expected fast completion well below 3000ms swDone stall, took ${elapsedMs.toFixed(1)}ms`);
    assert.match(env.getClickedHref(), /^\/sw-download\/[^/]+\/big-video\.mp4$/);
    assert.equal(env.receivedChunks.length, 9);
    for (let i = 0; i < 9; i++) {
      assert.equal(env.receivedChunks[i].byteLength, SLICE_SIZE);
      assert.equal(env.receivedChunks[i][0], (i + 17) & 0xff);
      assert.equal(env.receivedChunks[i][env.receivedChunks[i].byteLength - 1], (i + 17) & 0xff);
    }
  });

  it('completes desktop >= 80 MiB (10 ranges) out-of-order stream exceeding maxReorderWindow without deadlock', async () => {
    const TOTAL_SIZE = 80 * 1024 * 1024; // 80 MiB -> 10 slices of 8 MiB (> desktop maxReorderWindow = 8)
    const SLICE_SIZE = 8 * 1024 * 1024;
    const env = setupSwStreamEnv();

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/office/download-token')) {
        return new Response(JSON.stringify({ token: 'tok', expiresInMs: 120000 }), { status: 200 });
      }
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const match = /^bytes=(\d+)-(\d+)$/.exec(headers.Range || headers.range || '')!;
      const start = Number(match[1]);
      const end = Number(match[2]);
      const sliceIndex = Math.floor(start / SLICE_SIZE);
      // Stall slice 0 so slices 1..7 complete and workers 8 & 9 block in beforeRangeFetch
      await delay(sliceIndex === 0 ? 40 : 2);
      const buf = new Uint8Array(end - start + 1);
      const marker = (sliceIndex + 31) & 0xff;
      buf[0] = marker;
      buf[buf.byteLength - 1] = marker;
      return {
        ok: true,
        status: 206,
        headers: new Headers({ 'Content-Range': `bytes ${start}-${end}/${TOTAL_SIZE}` }),
        body: null,
        arrayBuffer: async () => buf.buffer,
      } as unknown as Response;
    }) as typeof fetch;

    const startedAt = performance.now();
    const result = await downloadMod.downloadFileSafely('/api/files/desktop-80mb.mp4', 'desktop-80mb.mp4', TOTAL_SIZE);
    const elapsedMs = performance.now() - startedAt;

    assert.equal(result.ok, true);
    assert.equal(result.status, 'saved');
    assert.equal(result.mode, 'parallel');
    assert.equal(env.isSwEnded(), true);
    assert.ok(elapsedMs < 500, `Expected desktop 80 MiB transfer < 500ms, took ${elapsedMs.toFixed(1)}ms`);
    assert.equal(env.receivedChunks.length, 10);
    for (let i = 0; i < 10; i++) {
      assert.equal(env.receivedChunks[i].byteLength, SLICE_SIZE);
      assert.equal(env.receivedChunks[i][0], (i + 31) & 0xff);
      assert.equal(env.receivedChunks[i][env.receivedChunks[i].byteLength - 1], (i + 31) & 0xff);
    }
  });

  it('completes when Service Worker start event arrives after range fetches queue waiters', async () => {
    const TOTAL_SIZE = 72 * 1024 * 1024; // 72 MiB -> 9 slices of 8 MiB
    const SLICE_SIZE = 8 * 1024 * 1024;
    const env = setupSwStreamEnv({ startDelayMs: 45 });

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/office/download-token')) {
        return new Response(JSON.stringify({ token: 'tok', expiresInMs: 120000 }), { status: 200 });
      }
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const match = /^bytes=(\d+)-(\d+)$/.exec(headers.Range || headers.range || '')!;
      const start = Number(match[1]);
      const end = Number(match[2]);
      const sliceIndex = Math.floor(start / SLICE_SIZE);
      await delay(2);
      const buf = new Uint8Array(end - start + 1);
      const marker = (sliceIndex + 53) & 0xff;
      buf[0] = marker;
      buf[buf.byteLength - 1] = marker;
      return {
        ok: true,
        status: 206,
        headers: new Headers({ 'Content-Range': `bytes ${start}-${end}/${TOTAL_SIZE}` }),
        body: null,
        arrayBuffer: async () => buf.buffer,
      } as unknown as Response;
    }) as typeof fetch;

    const startedAt = performance.now();
    const result = await downloadMod.downloadFileSafely('/api/files/delayed-start.mp4', 'delayed-start.mp4', TOTAL_SIZE);
    const elapsedMs = performance.now() - startedAt;

    assert.equal(result.ok, true);
    assert.equal(result.status, 'saved');
    assert.equal(result.mode, 'parallel');
    assert.equal(env.isSwEnded(), true);
    assert.ok(elapsedMs < 500, `Expected delayed-start transfer < 500ms, took ${elapsedMs.toFixed(1)}ms`);
    assert.equal(env.receivedChunks.length, 9);
    for (let i = 0; i < 9; i++) {
      assert.equal(env.receivedChunks[i].byteLength, SLICE_SIZE);
      assert.equal(env.receivedChunks[i][0], (i + 53) & 0xff);
      assert.equal(env.receivedChunks[i][env.receivedChunks[i].byteLength - 1], (i + 53) & 0xff);
    }
  });

  it('completes mobile >= 12 MiB (6 ranges) out-of-order stream exceeding mobile maxReorderWindow without deadlock', async () => {
    const TOTAL_SIZE = 12 * 1024 * 1024; // 12 MiB -> 6 slices of 2 MiB (> mobile maxReorderWindow = 4)
    const SLICE_SIZE = 2 * 1024 * 1024;
    const env = setupSwStreamEnv({
      userAgent:
        'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
      platform: 'Linux armv8l',
      maxTouchPoints: 5,
    });

    const mobileVite = await createServer({
      root: new URL('..', import.meta.url).pathname,
      server: { middlewareMode: true, hmr: false },
      appType: 'custom',
      logLevel: 'silent',
    });

    try {
      const mobileDownloadMod = (await mobileVite.ssrLoadModule(
        '/src/utils/download.ts'
      )) as typeof import('../src/utils/download.ts');
      assert.equal(mobileDownloadMod.isMobileDevice(), true);

      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('/api/office/download-token')) {
          return new Response(JSON.stringify({ token: 'tok', expiresInMs: 120000 }), { status: 200 });
        }
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const match = /^bytes=(\d+)-(\d+)$/.exec(headers.Range || headers.range || '')!;
        const start = Number(match[1]);
        const end = Number(match[2]);
        const sliceIndex = Math.floor(start / SLICE_SIZE);
        // Stall slice 0 so slices 1..3 finish and workers 4 & 5 block in beforeRangeFetch
        await delay(sliceIndex === 0 ? 40 : 2);
        const buf = new Uint8Array(end - start + 1);
        const marker = (sliceIndex + 71) & 0xff;
        buf[0] = marker;
        buf[buf.byteLength - 1] = marker;
        return {
          ok: true,
          status: 206,
          headers: new Headers({ 'Content-Range': `bytes ${start}-${end}/${TOTAL_SIZE}` }),
          body: null,
          arrayBuffer: async () => buf.buffer,
        } as unknown as Response;
      }) as typeof fetch;

      const startedAt = performance.now();
      const result = await mobileDownloadMod.downloadFileSafely(
        '/api/files/mobile-12mb.mp4',
        'mobile-12mb.mp4',
        TOTAL_SIZE,
        undefined,
        undefined,
        { mobileTurboParallel: true }
      );
      const elapsedMs = performance.now() - startedAt;

      assert.equal(result.ok, true);
      assert.equal(result.status, 'saved');
      assert.equal(result.mode, 'parallel');
      assert.equal(env.isSwEnded(), true);
      assert.ok(elapsedMs < 500, `Expected mobile 12 MiB transfer < 500ms, took ${elapsedMs.toFixed(1)}ms`);
      assert.equal(env.receivedChunks.length, 6);
      for (let i = 0; i < 6; i++) {
        assert.equal(env.receivedChunks[i].byteLength, SLICE_SIZE);
        assert.equal(env.receivedChunks[i][0], (i + 71) & 0xff);
        assert.equal(env.receivedChunks[i][env.receivedChunks[i].byteLength - 1], (i + 71) & 0xff);
      }
    } finally {
      await mobileVite.close();
    }
  });

  it('aborts in-flight range fetches immediately when the OS Downloads manager cancels the SW stream', async () => {
    const TOTAL_SIZE = 72 * 1024 * 1024;
    let abortedFetchCount = 0;
    setupSwStreamEnv({ cancelDelayMs: 25 });

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/office/download-token')) {
        return new Response(JSON.stringify({ token: 'tok', expiresInMs: 120000 }), { status: 200 });
      }
      return await new Promise<Response>((_resolve, reject) => {
        const onAbort = () => {
          abortedFetchCount++;
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
        };
        init?.signal?.addEventListener('abort', onAbort, { once: true });
      });
    }) as typeof fetch;

    const result = await downloadMod.downloadFileSafely('/api/files/huge.mp4', 'huge.mp4', TOTAL_SIZE);

    assert.equal(result.ok, false);
    assert.equal(result.status, 'cancelled');
    assert.ok(abortedFetchCount >= 1, 'Expected active range fetches to abort on SW stream cancel');
  });

  it('releases pending beforeRangeFetch waiters cleanly when aborted via external AbortSignal', async () => {
    const TOTAL_SIZE = 80 * 1024 * 1024; // 10 slices of 8 MiB -> workers 8 & 9 wait in beforeRangeFetch
    const SLICE_SIZE = 8 * 1024 * 1024;
    const env = setupSwStreamEnv();
    const abortController = new AbortController();
    let stalledSlice0Aborted = false;
    let slice0Started = false;
    let completedSlicesCount = 0;
    let abortedAt = 0;
    let abortScheduled = false;
    let abortTimer: ReturnType<typeof setTimeout> | null = null;

    const maybeTriggerAbort = () => {
      if (abortScheduled || !slice0Started || completedSlicesCount < 7) return;
      abortScheduled = true;
      // Yield a brief tick so workers that finished slices 1..7 advance into beforeRangeFetch for slices 8 & 9.
      abortTimer = setTimeout(() => {
        abortedAt = performance.now();
        abortController.abort();
      }, 10);
    };

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/office/download-token')) {
        return new Response(JSON.stringify({ token: 'tok', expiresInMs: 120000 }), { status: 200 });
      }
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const match = /^bytes=(\d+)-(\d+)$/.exec(headers.Range || headers.range || '')!;
      const start = Number(match[1]);
      const end = Number(match[2]);
      const sliceIndex = Math.floor(start / SLICE_SIZE);
      if (sliceIndex === 0) {
        return await new Promise<Response>((_resolve, reject) => {
          const onAbort = () => {
            stalledSlice0Aborted = true;
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          };
          if (init?.signal?.aborted) {
            onAbort();
            return;
          }
          init?.signal?.addEventListener('abort', onAbort, { once: true });
          slice0Started = true;
          maybeTriggerAbort();
        });
      }
      // Slices 1..7 complete quickly so workers advance to slices 8 & 9 and block in beforeRangeFetch
      await delay(2);
      const buf = new Uint8Array(end - start + 1);
      const marker = (sliceIndex + 1) & 0xff;
      buf[0] = marker;
      buf[buf.byteLength - 1] = marker;
      return {
        ok: true,
        status: 206,
        headers: new Headers({ 'Content-Range': `bytes ${start}-${end}/${TOTAL_SIZE}` }),
        body: null,
        arrayBuffer: async () => {
          completedSlicesCount++;
          maybeTriggerAbort();
          return buf.buffer;
        },
      } as unknown as Response;
    }) as typeof fetch;

    try {
      const result = await downloadMod.downloadFileSafely(
        '/api/files/abort-waiters.mp4',
        'abort-waiters.mp4',
        TOTAL_SIZE,
        undefined,
        undefined,
        { signal: abortController.signal }
      );
      assert.ok(abortedAt > 0, 'Expected abort to trigger after slice 0 stalled and slices 1..7 completed');
      const elapsedMs = performance.now() - abortedAt;

      assert.equal(result.ok, false);
      assert.equal(result.status, 'cancelled');
      assert.equal(stalledSlice0Aborted, true);
      assert.ok(elapsedMs < 500, `Expected abort to release pending waiters promptly, took ${elapsedMs.toFixed(1)}ms`);
    } finally {
      if (abortTimer) clearTimeout(abortTimer);
      env.closePort();
    }
  });

  it('standardized transport: posts cancel error to SW port and throws AbortError on external abort', async () => {
    const receivedErrors: string[] = [];
    let swEnded = false;
    let sourceCancelled = false;
    let swPort = null as MessagePort | null;

    const controllerStub = {
      postMessage(msg: any, transfer?: Transferable[]) {
        swPort = transfer?.[0] as MessagePort;
        swPort.onmessage = (ev: MessageEvent) => {
          const item = ev.data;
          if (item.type === 'chunk') {
            swPort?.postMessage({ type: 'pull' });
          } else if (item.type === 'end') {
            swEnded = true;
            swPort?.postMessage({ type: 'done' });
          } else if (item.type === 'error') {
            receivedErrors.push(item.message);
          }
        };
        queueMicrotask(() => swPort?.postMessage({ type: 'ready', id: msg.id }));
      },
    };

    setupSwStreamEnv();
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
        platform: 'MacIntel',
        maxTouchPoints: 0,
        serviceWorker: { controller: controllerStub },
      },
      configurable: true,
      writable: true,
    });
    (globalThis as any).document.body.appendChild = (el: { src?: string }) => {
      if (el.src?.startsWith('/sw-download/')) {
        queueMicrotask(() => swPort?.postMessage({ type: 'start' }));
      }
    };

    const abortController = new AbortController();
    let reads = 0;
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        reads++;
        if (reads === 1) {
          controller.enqueue(new Uint8Array([1, 2, 3, 4]));
          return;
        }
        await new Promise(() => {});
      },
      cancel() {
        sourceCancelled = true;
      },
    });

    const pending = downloadMod.streamReadableViaServiceWorker(
      stream,
      'cancelled.bin',
      'application/octet-stream',
      16,
      abortController.signal
    );

    await delay(15);
    abortController.abort();

    await assert.rejects(pending, (err: unknown) => downloadMod.isAbortError(err));
    await delay(15);
    try { swPort?.close(); } catch {}

    assert.equal(sourceCancelled, true, 'Expected underlying ReadableStream to be cancelled');
    assert.equal(swEnded, false, 'Must not send end on abort');
    assert.deepEqual(receivedErrors, ['Download cancelled'], 'Must send cancel error message to SW port on client abort');
  });

  it('standardized transport: throws AbortError without posting error back on SW cancel', async () => {
    const receivedErrors: string[] = [];
    let swEnded = false;
    let sourceCancelled = false;
    let swPort = null as MessagePort | null;

    const controllerStub = {
      postMessage(msg: any, transfer?: Transferable[]) {
        swPort = transfer?.[0] as MessagePort;
        swPort.onmessage = (ev: MessageEvent) => {
          const item = ev.data;
          if (item.type === 'chunk') {
            swPort?.postMessage({ type: 'pull' });
          } else if (item.type === 'end') {
            swEnded = true;
            swPort?.postMessage({ type: 'done' });
          } else if (item.type === 'error') {
            receivedErrors.push(item.message);
          }
        };
        queueMicrotask(() => swPort?.postMessage({ type: 'ready', id: msg.id }));
      },
    };

    setupSwStreamEnv();
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
        platform: 'MacIntel',
        maxTouchPoints: 0,
        serviceWorker: { controller: controllerStub },
      },
      configurable: true,
      writable: true,
    });
    (globalThis as any).document.body.appendChild = (el: { src?: string }) => {
      if (el.src?.startsWith('/sw-download/')) {
        queueMicrotask(() => swPort?.postMessage({ type: 'start' }));
      }
    };

    let reads = 0;
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        reads++;
        if (reads === 1) {
          controller.enqueue(new Uint8Array([1, 2, 3, 4]));
          return;
        }
        await new Promise(() => {});
      },
      cancel() {
        sourceCancelled = true;
      },
    });

    const pending = downloadMod.streamReadableViaServiceWorker(
      stream,
      'sw-cancelled.bin',
      'application/octet-stream',
      16
    );

    await delay(15);
    swPort?.postMessage({ type: 'cancel' });

    await assert.rejects(pending, (err: unknown) => downloadMod.isAbortError(err));
    await delay(15);
    try { swPort?.close(); } catch {}

    assert.equal(sourceCancelled, true, 'Expected underlying ReadableStream to be cancelled');
    assert.equal(swEnded, false, 'Must not send end on SW cancel');
    assert.deepEqual(receivedErrors, [], 'Must not send error message back on SW cancel');
  });

  it('standardized transport: posts error and yields a tick before closing port on non-abort stream failure', async () => {
    const receivedErrors: string[] = [];
    let swEnded = false;
    let swPort = null as MessagePort | null;

    const controllerStub = {
      postMessage(msg: any, transfer?: Transferable[]) {
        swPort = transfer?.[0] as MessagePort;
        swPort.onmessage = (ev: MessageEvent) => {
          const item = ev.data;
          if (item.type === 'chunk') {
            swPort?.postMessage({ type: 'pull' });
          } else if (item.type === 'end') {
            swEnded = true;
            swPort?.postMessage({ type: 'done' });
          } else if (item.type === 'error') {
            receivedErrors.push(item.message);
          }
        };
        queueMicrotask(() => swPort?.postMessage({ type: 'ready', id: msg.id }));
      },
    };

    setupSwStreamEnv();
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
        platform: 'MacIntel',
        maxTouchPoints: 0,
        serviceWorker: { controller: controllerStub },
      },
      configurable: true,
      writable: true,
    });
    (globalThis as any).document.body.appendChild = (el: { src?: string }) => {
      if (el.src?.startsWith('/sw-download/')) {
        queueMicrotask(() => swPort?.postMessage({ type: 'start' }));
      }
    };

    let reads = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        reads++;
        if (reads === 1) {
          controller.enqueue(new Uint8Array([9, 8, 7]));
          return;
        }
        controller.error(new Error('Simulated decryption auth failure'));
      },
    });

    await assert.rejects(
      () =>
        downloadMod.streamReadableViaServiceWorker(
          stream,
          'corrupt.bin',
          'application/octet-stream',
          16
        ),
      /Simulated decryption auth failure/
    );
    await delay(10);
    try { swPort?.close(); } catch {}

    assert.equal(swEnded, false, 'Must not send end on stream error');
    assert.deepEqual(receivedErrors, ['Simulated decryption auth failure']);
  });
});
