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

  it('assembles out-of-order 6x range slices in exact byte order via MessagePort and writes to OS downloads', async () => {
    const TOTAL_SIZE = 72 * 1024 * 1024; // 72 MiB -> 9 slices of 8 MiB
    const SLICE_SIZE = 8 * 1024 * 1024;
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
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
        platform: 'MacIntel',
        maxTouchPoints: 0,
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
            queueMicrotask(() => swPort?.postMessage({ type: 'start' }));
          }
        },
        removeChild() {},
      },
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

    const result = await downloadMod.downloadFileSafely('/api/files/big-video.mp4', 'big-video.mp4', TOTAL_SIZE);

    assert.equal(result.ok, true);
    assert.equal(result.status, 'saved');
    assert.equal(result.mode, 'parallel');
    assert.equal(swEnded, true);
    assert.match(clickedHref, /^\/sw-download\/[^/]+\/big-video\.mp4$/);
    assert.equal(receivedChunks.length, 9);
    for (let i = 0; i < 9; i++) {
      assert.equal(receivedChunks[i].byteLength, SLICE_SIZE);
      assert.equal(receivedChunks[i][0], (i + 17) & 0xff);
      assert.equal(receivedChunks[i][receivedChunks[i].byteLength - 1], (i + 17) & 0xff);
    }
  });

  it('aborts in-flight range fetches immediately when the OS Downloads manager cancels the SW stream', async () => {
    const TOTAL_SIZE = 72 * 1024 * 1024;
    let swPort: MessagePort | null = null;
    let abortedFetchCount = 0;

    Object.defineProperty(globalThis, 'navigator', {
      value: {
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/131.0.0.0',
        platform: 'MacIntel',
        maxTouchPoints: 0,
        serviceWorker: {
          controller: {
            postMessage(msg: any, transfer?: Transferable[]) {
              swPort = transfer?.[0] as MessagePort;
              queueMicrotask(() => swPort?.postMessage({ type: 'ready', id: msg.id }));
            },
          },
        },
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
            setTimeout(() => {
              swPort?.postMessage({ type: 'cancel' });
            }, 25);
          }
        },
        removeChild() {},
      },
    };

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
});
