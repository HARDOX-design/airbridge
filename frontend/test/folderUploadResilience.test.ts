import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { createServer, type ViteDevServer } from 'vite';

describe('folderUpload hidden filtering and uploadFilesSmartly batch bisection', () => {
  let vite: ViteDevServer;
  let folderMod: typeof import('../src/utils/folderUpload.ts');
  let uploadMod: typeof import('../src/utils/chunkedUpload.ts');
  let downloadMod: typeof import('../src/utils/download.ts');

  const originalWindow = (globalThis as any).window;
  const originalDocument = (globalThis as any).document;
  const originalNavigator = (globalThis as any).navigator;
  const originalXHR = (globalThis as any).XMLHttpRequest;
  const originalFetch = globalThis.fetch;

  before(async () => {
    vite = await createServer({
      root: process.cwd(),
      server: { middlewareMode: true },
      appType: 'custom',
      logLevel: 'error',
    });
    folderMod = (await vite.ssrLoadModule('/src/utils/folderUpload.ts')) as typeof import('../src/utils/folderUpload.ts');
    uploadMod = (await vite.ssrLoadModule('/src/utils/chunkedUpload.ts')) as typeof import('../src/utils/chunkedUpload.ts');
    downloadMod = (await vite.ssrLoadModule('/src/utils/download.ts')) as typeof import('../src/utils/download.ts');
  });

  after(async () => {
    await vite.close();
  });

  beforeEach(() => {
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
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
      addEventListener() {},
      removeEventListener() {},
    };
    (globalThis as any).document = {
      visibilityState: 'visible',
      addEventListener() {},
      removeEventListener() {},
    };
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/upload-preflight')) {
        return new Response(JSON.stringify({ status: 'approved' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;
  });

  afterEach(() => {
    if (originalWindow === undefined) {
      delete (globalThis as any).window;
    } else {
      (globalThis as any).window = originalWindow;
    }
    if (originalDocument === undefined) {
      delete (globalThis as any).document;
    } else {
      (globalThis as any).document = originalDocument;
    }
    if (originalNavigator === undefined) {
      delete (globalThis as any).navigator;
    } else {
      Object.defineProperty(globalThis, 'navigator', {
        value: originalNavigator,
        configurable: true,
        writable: true,
      });
    }
    if (originalXHR === undefined) {
      delete (globalThis as any).XMLHttpRequest;
    } else {
      (globalThis as any).XMLHttpRequest = originalXHR;
    }
    globalThis.fetch = originalFetch;
  });

  it('partitions dot-prefixed entries out while keeping visible nested project files', () => {
    const mk = (relativePath: string) => ({
      file: new File(['data'], relativePath.split('/').pop() || 'file'),
      relativePath,
    });

    const input = [
      mk('extension for Flow to AI connecter/.DS_Store'),
      mk('extension for Flow to AI connecter/.git/objects/pack/pack-abc.pack'),
      mk('extension for Flow to AI connecter/.env'),
      mk('extension for Flow to AI connecter/videos/flow-connector-demo/compositions/scene-02-popup-gen.html'),
      mk('extension for Flow to AI connecter/videos/flow-connector-demo/snapshots/frame-00-at-8s.png'),
      mk('extension for Flow to AI connecter/manifest.v2.json'),
    ];

    const { shareable, skippedHidden } = folderMod.partitionHiddenFiles(input);
    assert.deepEqual(
      shareable.map((item) => item.relativePath),
      [
        'extension for Flow to AI connecter/videos/flow-connector-demo/compositions/scene-02-popup-gen.html',
        'extension for Flow to AI connecter/videos/flow-connector-demo/snapshots/frame-00-at-8s.png',
        'extension for Flow to AI connecter/manifest.v2.json',
      ],
    );
    assert.equal(skippedHidden.length, 3);
    assert.equal(folderMod.hasHiddenPathSegment('proj\\.hidden\\secret.txt'), true);
    assert.equal(folderMod.hasHiddenPathSegment('proj/src/v2.test.ts'), false);
  });

  it('bisects failing multi-file batches on per-file 403 so valid files succeed and only the bad file fails', async () => {
    const uploadedPaths: string[] = [];
    const batchSizesSeen: number[] = [];

    class BisectMockXHR {
      upload: Record<string, any> = {};
      status = 0;
      responseText = '';
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      ontimeout: (() => void) | null = null;
      addEventListener() {}
      removeEventListener() {}
      open() {}
      setRequestHeader() {}
      send(body: FormData) {
        const rawPaths = String(body.get('paths') || '[]');
        const paths = JSON.parse(rawPaths) as string[];
        batchSizesSeen.push(paths.length);

        const hasHidden = paths.some((p) => folderMod.hasHiddenPathSegment(p));
        queueMicrotask(() => {
          if (hasHidden) {
            this.status = 403;
            this.responseText = JSON.stringify({
              error: 'Access denied: hidden dot-prefixed paths are not allowed',
            });
          } else {
            this.status = 200;
            this.responseText = JSON.stringify({ success: true, files: paths });
            uploadedPaths.push(...paths);
          }
          this.onload?.();
        });
      }
      abort() {
        this.onabort?.();
      }
    }
    (globalThis as any).XMLHttpRequest = BisectMockXHR;

    const mk = (relativePath: string) => ({
      file: new File(['hello'], relativePath.split('/').pop() || 'file'),
      relativePath,
    });
    const items = [
      mk('proj/scene-01.html'),
      mk('proj/scene-02.html'),
      mk('proj/.git/config'),
      mk('proj/frame-00.png'),
      mk('proj/frame-01.png'),
    ];

    const result = await uploadMod.uploadFilesSmartly(items, 'TestMac');

    assert.equal(result.status, 'partial');
    assert.equal(result.uploadedCount, 4);
    assert.deepEqual(
      uploadedPaths.sort(),
      ['proj/frame-00.png', 'proj/frame-01.png', 'proj/scene-01.html', 'proj/scene-02.html'],
    );
    assert.deepEqual(
      result.failedItems.map((i) => i.relativePath),
      ['proj/.git/config'],
    );
    assert.ok(batchSizesSeen[0] === 5, 'Initial attempt should upload all 5 small files together');
  });

  it('does not bisect room-wide or auth errors like 403 uploads disabled', async () => {
    let requestCount = 0;

    class RoomBlockedXHR {
      upload: Record<string, any> = {};
      status = 0;
      responseText = '';
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      ontimeout: (() => void) | null = null;
      addEventListener() {}
      removeEventListener() {}
      open() {}
      setRequestHeader() {}
      send() {
        requestCount++;
        queueMicrotask(() => {
          this.status = 403;
          this.responseText = JSON.stringify({ error: 'File uploads are disabled by room host' });
          this.onload?.();
        });
      }
      abort() {}
    }
    (globalThis as any).XMLHttpRequest = RoomBlockedXHR;

    const items = [
      { file: new File(['a'], 'a.txt'), relativePath: 'proj/a.txt' },
      { file: new File(['b'], 'b.txt'), relativePath: 'proj/b.txt' },
      { file: new File(['c'], 'c.txt'), relativePath: 'proj/c.txt' },
    ];

    const result = await uploadMod.uploadFilesSmartly(items, 'TestPeer');
    assert.equal(requestCount, 1);
    assert.equal(result.status, 'failed');
    assert.equal(result.uploadedCount, 0);
    assert.equal(result.failedItems.length, 3);
  });

  it('paces and retries HTTP 429 parallel chunk and batch uploads using Retry-After without failing items', async () => {
    let chunkCalls = 0;
    let batchCalls = 0;
    let sawParallelRateLimit = false;
    let sawBatchRateLimit = false;

    class ThrottleMockXHR {
      upload: Record<string, any> = {};
      status = 0;
      responseText = '';
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      ontimeout: (() => void) | null = null;
      private url = '';
      private retryAfter = '';
      addEventListener() {}
      removeEventListener() {}
      open(_method: string, url: string) {
        this.url = url;
      }
      setRequestHeader() {}
      getResponseHeader(name: string) {
        return name.toLowerCase() === 'retry-after' ? this.retryAfter : null;
      }
      send(body: FormData) {
        const isParallel = this.url.includes('/api/upload-parallel');
        queueMicrotask(() => {
          if (isParallel) {
            chunkCalls++;
            const chunkIndex = Number(body.get('chunkIndex'));
            const totalChunks = Number(body.get('totalChunks'));
            const fileSize = Number(body.get('fileSize'));
            if (!sawParallelRateLimit && chunkIndex === 0) {
              sawParallelRateLimit = true;
              this.status = 429;
              this.retryAfter = '0.25';
              this.responseText = JSON.stringify({
                error: 'Too many new parallel uploads started recently. Please wait a moment and retry.',
              });
            } else {
              this.status = 200;
              this.responseText = JSON.stringify({
                success: true,
                completed: chunkIndex === totalChunks - 1,
                file: { size: fileSize },
              });
            }
          } else {
            batchCalls++;
            if (!sawBatchRateLimit) {
              sawBatchRateLimit = true;
              this.status = 429;
              this.retryAfter = '0.25';
              this.responseText = JSON.stringify({ error: 'Rate limited briefly' });
            } else {
              this.status = 200;
              this.responseText = JSON.stringify({ success: true });
            }
          }
          this.onload?.();
        });
      }
      abort() {}
    }
    (globalThis as any).XMLHttpRequest = ThrottleMockXHR;

    // File > 16MB threshold triggers parallel chunked upload (3 chunks at 8MB)
    const largeBytes = new Uint8Array(16 * 1024 * 1024 + 128);
    const items = [
      {
        file: new File([largeBytes], 'clip-72.mp4', { type: 'video/mp4' }),
        relativePath: '100 Days challenge/clip-72.mp4',
      },
      {
        file: new File(['notes'], 'notes.txt', { type: 'text/plain' }),
        relativePath: '100 Days challenge/notes.txt',
      },
    ];

    const result = await uploadMod.uploadFilesSmartly(items, 'TestMac');

    assert.equal(result.ok, true);
    assert.equal(result.status, 'completed');
    assert.equal(result.uploadedCount, 2);
    assert.equal(result.failedItems.length, 0);
    assert.ok(sawParallelRateLimit && chunkCalls >= 4, `Expected chunk 429 retry, saw ${chunkCalls} chunk calls`);
    assert.ok(sawBatchRateLimit && batchCalls === 2, `Expected batch 429 retry, saw ${batchCalls} batch calls`);
  });

  it('cleans up abort listeners and releases socketSemaphore on normal completion and mid-flight abort for both chunk and batch uploads', async () => {
    for (const mode of ['batch', 'chunk'] as const) {
      // 1. Normal completion: abort listeners registered during the upload must be removed without aborting
      {
        const controller = new AbortController();
        const activeAbortListeners = new Set<EventListenerOrEventListenerObject>();
        const origAdd = controller.signal.addEventListener.bind(controller.signal);
        const origRemove = controller.signal.removeEventListener.bind(controller.signal);
        controller.signal.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject | null, opts?: boolean | AddEventListenerOptions) => {
          if (type === 'abort' && listener) activeAbortListeners.add(listener);
          return origAdd(type, listener as any, opts);
        }) as typeof controller.signal.addEventListener;
        controller.signal.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject | null, opts?: boolean | EventListenerOptions) => {
          if (type === 'abort' && listener) activeAbortListeners.delete(listener);
          return origRemove(type, listener as any, opts);
        }) as typeof controller.signal.removeEventListener;

        const innerSemaphore = new downloadMod.AsyncSemaphore(1);
        let acquired = 0;
        let released = 0;
        const trackedSemaphore = {
          async acquire(sig?: AbortSignal) {
            await innerSemaphore.acquire(sig);
            acquired++;
          },
          release() {
            released++;
            innerSemaphore.release();
          },
        } as unknown as InstanceType<typeof downloadMod.AsyncSemaphore>;

        class OkXHR {
          upload: Record<string, any> = {};
          status = 0;
          responseText = '';
          onload: (() => void) | null = null;
          onerror: (() => void) | null = null;
          onabort: (() => void) | null = null;
          ontimeout: (() => void) | null = null;
          private url = '';
          addEventListener() {}
          removeEventListener() {}
          open(_method: string, url: string) {
            this.url = url;
          }
          setRequestHeader() {}
          send(body: FormData) {
            queueMicrotask(() => {
              this.status = 200;
              if (this.url.includes('/api/upload-parallel')) {
                const chunkIndex = Number(body.get('chunkIndex'));
                const totalChunks = Number(body.get('totalChunks'));
                const fileSize = Number(body.get('fileSize'));
                this.responseText = JSON.stringify({
                  success: true,
                  completed: chunkIndex === totalChunks - 1,
                  ...(chunkIndex === totalChunks - 1 ? { file: { size: fileSize } } : {}),
                });
              } else {
                this.responseText = JSON.stringify({ success: true });
              }
              this.onload?.();
            });
          }
          abort() {
            this.onabort?.();
          }
        }
        (globalThis as any).XMLHttpRequest = OkXHR;

        const items = mode === 'chunk'
          ? [{ file: new File([new Uint8Array(16 * 1024 * 1024)], 'ok-large.bin'), relativePath: 'ok-large.bin' }]
          : [{ file: new File(['hello'], 'ok-small.txt'), relativePath: 'ok-small.txt' }];

        const okResult = await uploadMod.uploadFilesSmartly(items, 'TestMac', undefined, {
          signal: controller.signal,
          socketSemaphore: trackedSemaphore,
        });

        assert.equal(okResult.ok, true, `Expected successful upload for ${mode}`);
        assert.ok(acquired >= 1, `Expected semaphore acquire on success for ${mode}`);
        assert.equal(released, acquired, `Expected every acquired semaphore permit to be released on success for ${mode}`);
        assert.equal(activeAbortListeners.size, 0, `Expected all abort listeners to be removed after normal completion for ${mode}`);
      }

      // 2. Mid-flight abort: aborts XHR, removes abort listener, and releases socketSemaphore
      {
        const controller = new AbortController();
        let removedAbortListeners = 0;
        const origRemove = controller.signal.removeEventListener.bind(controller.signal);
        controller.signal.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject | null, opts?: boolean | EventListenerOptions) => {
          if (type === 'abort' && listener) removedAbortListeners++;
          return origRemove(type, listener as any, opts);
        }) as typeof controller.signal.removeEventListener;

        const innerSemaphore = new downloadMod.AsyncSemaphore(1);
        let acquired = 0;
        let released = 0;
        const trackedSemaphore = {
          async acquire(sig?: AbortSignal) {
            await innerSemaphore.acquire(sig);
            acquired++;
          },
          release() {
            released++;
            innerSemaphore.release();
          },
        } as unknown as InstanceType<typeof downloadMod.AsyncSemaphore>;

        let xhrAbortCalls = 0;
        class HangingXHR {
          upload: Record<string, any> = {};
          status = 0;
          responseText = '';
          onload: (() => void) | null = null;
          onerror: (() => void) | null = null;
          onabort: (() => void) | null = null;
          ontimeout: (() => void) | null = null;
          addEventListener() {}
          removeEventListener() {}
          open() {}
          setRequestHeader() {}
          send() {
            queueMicrotask(() => {
              controller.abort();
            });
          }
          abort() {
            xhrAbortCalls++;
            this.onabort?.();
          }
        }
        (globalThis as any).XMLHttpRequest = HangingXHR;

        const items = mode === 'chunk'
          ? [{ file: new File([new Uint8Array(16 * 1024 * 1024)], 'abort-large.bin'), relativePath: 'abort-large.bin' }]
          : [{ file: new File(['hello'], 'abort-small.txt'), relativePath: 'abort-small.txt' }];

        const result = await uploadMod.uploadFilesSmartly(items, 'TestMac', undefined, {
          signal: controller.signal,
          socketSemaphore: trackedSemaphore,
        });

        assert.equal(result.status, 'cancelled', `Expected cancelled status for ${mode}`);
        assert.ok(xhrAbortCalls >= 1, `Expected xhr.abort() to be called for ${mode}`);
        assert.ok(acquired >= 1, `Expected semaphore acquire for ${mode}`);
        assert.equal(released, acquired, `Expected every acquired semaphore permit to be released for ${mode}`);
        assert.ok(removedAbortListeners >= 1, `Expected abort listener cleanup via removeEventListener for ${mode}`);
      }
    }
  });

  it('clamps chunk upload progress to chunkBlob.size while forwarding batch upload progress unclamped', async () => {
    const chunkSize = uploadMod.getOptimalChunkSize(16 * 1024 * 1024);
    const chunkReportedLoaded: number[] = [];
    const batchReportedLoaded: number[] = [];

    class ProgressMockXHR {
      upload: Record<string, any> = {};
      status = 0;
      responseText = '';
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      ontimeout: (() => void) | null = null;
      private url = '';
      addEventListener() {}
      removeEventListener() {}
      open(_method: string, url: string) {
        this.url = url;
      }
      setRequestHeader() {}
      send(body: FormData) {
        const isParallel = this.url.includes('/api/upload-parallel');
        queueMicrotask(() => {
          if (isParallel) {
            const chunkIndex = Number(body.get('chunkIndex'));
            const totalChunks = Number(body.get('totalChunks'));
            const fileSize = Number(body.get('fileSize'));
            if (chunkIndex === 0) {
              // Simulate multipart overhead making e.loaded exceed chunkBlob.size
              this.upload.onprogress?.({ lengthComputable: true, loaded: chunkSize + 500_000, total: chunkSize + 500_000 });
            }
            this.status = 200;
            this.responseText = JSON.stringify({
              success: true,
              completed: chunkIndex === totalChunks - 1,
              ...(chunkIndex === totalChunks - 1 ? { file: { size: fileSize } } : {}),
            });
          } else {
            // Emit progress for a 200-byte batch
            this.upload.onprogress?.({ lengthComputable: true, loaded: 150, total: 200 });
            this.status = 200;
            this.responseText = JSON.stringify({ success: true });
          }
          this.onload?.();
        });
      }
      abort() {
        this.onabort?.();
      }
    }
    (globalThis as any).XMLHttpRequest = ProgressMockXHR;

    // 1. Chunked upload with concurrency 1 so chunk 0 progress is observed in isolation
    const largeRes = await uploadMod.uploadFilesSmartly(
      [{ file: new File([new Uint8Array(16 * 1024 * 1024)], 'clamped.bin'), relativePath: 'clamped.bin' }],
      'TestMac',
      (info) => {
        if (typeof info.loadedBytes === 'number') {
          chunkReportedLoaded.push(info.loadedBytes);
        }
      },
      { socketSemaphore: new downloadMod.AsyncSemaphore(1) },
    );
    assert.equal(largeRes.ok, true);
    assert.ok(
      chunkReportedLoaded.includes(chunkSize),
      `Expected chunk 0 progress to be clamped to ${chunkSize}, got ${JSON.stringify(chunkReportedLoaded)}`,
    );
    assert.ok(
      !chunkReportedLoaded.some((n) => n === chunkSize + 500_000),
      `Expected chunk 0 progress not to exceed chunkBlob.size, got ${JSON.stringify(chunkReportedLoaded)}`,
    );

    // 2. Small batch upload forwards e.loaded directly
    const smallRes = await uploadMod.uploadFilesSmartly(
      [
        { file: new File([new Uint8Array(100)], 'a.bin'), relativePath: 'a.bin' },
        { file: new File([new Uint8Array(100)], 'b.bin'), relativePath: 'b.bin' },
      ],
      'TestMac',
      (info) => {
        if (typeof info.loadedBytes === 'number') {
          batchReportedLoaded.push(info.loadedBytes);
        }
      },
    );
    assert.equal(smallRes.ok, true);
    assert.ok(
      batchReportedLoaded.includes(150),
      `Expected small batch progress to report 150 bytes loaded, got ${JSON.stringify(batchReportedLoaded)}`,
    );
  });

  it('preserves distinct HTTP fallback, network, and timeout error labels and releases socketSemaphore on failures', async () => {
    const createTrackedSemaphore = () => {
      const inner = new downloadMod.AsyncSemaphore(1);
      const counts = { acquired: 0, released: 0 };
      const semaphore = {
        async acquire(sig?: AbortSignal) {
          await inner.acquire(sig);
          counts.acquired++;
        },
        release() {
          counts.released++;
          inner.release();
        },
      } as unknown as InstanceType<typeof downloadMod.AsyncSemaphore>;
      return { semaphore, counts };
    };

    const runFailureCase = async (
      mode: 'chunk' | 'batch',
      failureType: 'http' | 'network' | 'timeout',
    ) => {
      const { semaphore, counts } = createTrackedSemaphore();

      class FailingXHR {
        upload: Record<string, any> = {};
        status = 0;
        responseText = '';
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        onabort: (() => void) | null = null;
        ontimeout: (() => void) | null = null;
        addEventListener() {}
        removeEventListener() {}
        open() {}
        setRequestHeader() {}
        send() {
          queueMicrotask(() => {
            if (failureType === 'http') {
              this.status = 400;
              this.responseText = '';
              this.onload?.();
            } else if (failureType === 'network') {
              this.onerror?.();
            } else {
              this.ontimeout?.();
            }
          });
        }
        abort() {
          this.onabort?.();
        }
      }
      (globalThis as any).XMLHttpRequest = FailingXHR;

      const items = mode === 'chunk'
        ? [{ file: new File([new Uint8Array(16 * 1024 * 1024)], 'fail-large.bin'), relativePath: 'fail-large.bin' }]
        : [{ file: new File(['hello'], 'fail-small.txt'), relativePath: 'fail-small.txt' }];

      const result = await uploadMod.uploadFilesSmartly(items, 'TestMac', undefined, {
        socketSemaphore: semaphore,
      });

      assert.equal(result.ok, false);
      assert.equal(result.status, 'failed');
      assert.ok(counts.acquired >= 1, `Expected semaphore acquire for ${mode}/${failureType}`);
      assert.equal(counts.released, counts.acquired, `Expected semaphore release for ${mode}/${failureType}`);
      return result.failures[0]?.error || '';
    };

    assert.match(await runFailureCase('chunk', 'http'), /Chunk upload failed \(HTTP 400\)/);
    assert.match(await runFailureCase('chunk', 'network'), /Network error during chunk upload/);
    assert.match(await runFailureCase('chunk', 'timeout'), /Chunk upload timed out/);

    assert.match(await runFailureCase('batch', 'http'), /Batch upload failed \(HTTP 400\)/);
    assert.match(await runFailureCase('batch', 'network'), /Network error during batch upload/);
    assert.match(await runFailureCase('batch', 'timeout'), /Batch upload timed out/);
  });

  it('prunes hidden directories and files without reading them and emits zero-byte placeholders for partitionHiddenFiles', async () => {
    const readFileNames: string[] = [];
    const openedDirs: string[] = [];

    const makeFileEntry = (name: string, content = 'visible-content') => ({
      isFile: true,
      isDirectory: false,
      name,
      file(resolve: (f: File) => void) {
        readFileNames.push(name);
        queueMicrotask(() => resolve(new File([content], name)));
      },
    });

    const makeDirEntry = (name: string, children: any[], batchSize = 50) => ({
      isFile: false,
      isDirectory: true,
      name,
      createReader() {
        openedDirs.push(name);
        let offset = 0;
        return {
          readEntries(resolve: (entries: any[]) => void) {
            queueMicrotask(() => {
              const slice = children.slice(offset, offset + batchSize);
              offset += slice.length;
              resolve(slice);
            });
          },
        };
      },
    });

    const makeDataTransferList = (entries: any[]) => {
      const list: Record<number, any> & { length: number } = { length: entries.length };
      entries.forEach((entry, idx) => {
        list[idx] = {
          kind: 'file',
          webkitGetAsEntry: () => entry,
          getAsFile: () => null,
        };
      });
      return list as unknown as DataTransferItemList;
    };

    const projectRoot = makeDirEntry('my-project', [
      makeDirEntry('.git', [
        makeFileEntry('HEAD'),
        makeFileEntry('config'),
        makeDirEntry('objects', [makeFileEntry('pack-123.pack')]),
      ]),
      makeDirEntry('.cache', [makeFileEntry('cached.bin')]),
      makeFileEntry('.env', 'SECRET=1'),
      makeFileEntry('.DS_Store', 'junk'),
      makeFileEntry('README.md', '# Hello'),
      makeDirEntry('src', [
        makeFileEntry('index.ts', 'export const x = 1;'),
        makeFileEntry('app.v2.tsx', 'export default function App() {}'),
      ]),
    ]);

    const scanned = await folderMod.scanDataTransferItems(makeDataTransferList([projectRoot]));

    // Zero createReader/readEntries/entry.file calls inside .git, .cache, .env, .DS_Store
    assert.deepEqual(openedDirs.sort(), ['my-project', 'src']);
    assert.deepEqual(readFileNames.sort(), ['README.md', 'app.v2.tsx', 'index.ts']);

    const { shareable, skippedHidden } = folderMod.partitionHiddenFiles(scanned);
    assert.deepEqual(
      shareable.map((item) => item.relativePath).sort(),
      ['my-project/README.md', 'my-project/src/app.v2.tsx', 'my-project/src/index.ts'],
    );
    assert.deepEqual(
      skippedHidden.map((item) => item.relativePath).sort(),
      ['my-project/.DS_Store', 'my-project/.cache', 'my-project/.env', 'my-project/.git'],
    );
    for (const placeholder of skippedHidden) {
      assert.equal(placeholder.file.size, 0, `Expected zero-byte placeholder for ${placeholder.relativePath}`);
      assert.equal(
        folderMod.hasHiddenPathSegment(placeholder.file.name),
        true,
        `Expected placeholder file.name (${placeholder.file.name}) to classify as hidden for PeerChat`,
      );
    }

    // Hidden-only drop returns a placeholder instead of empty array (preventing DataTransfer.files fallback)
    const hiddenOnlyScanned = await folderMod.scanDataTransferItems(
      makeDataTransferList([makeDirEntry('.git', [makeFileEntry('config')]), makeFileEntry('.env', 'SECRET=1')]),
    );
    assert.equal(hiddenOnlyScanned.length, 2);
    const hiddenOnlyPartitioned = folderMod.partitionHiddenFiles(hiddenOnlyScanned);
    assert.equal(hiddenOnlyPartitioned.shareable.length, 0);
    assert.equal(hiddenOnlyPartitioned.skippedHidden.length, 2);

    // PeerChat passes file.name as relativePath to partitionHiddenFiles
    const peerChatPartitioned = folderMod.partitionHiddenFiles(
      hiddenOnlyScanned.map((entry) => ({ file: entry.file, relativePath: entry.file.name })),
    );
    assert.equal(peerChatPartitioned.shareable.length, 0);
    assert.equal(peerChatPartitioned.skippedHidden.length, 2);
  });

  it('enforces bounded concurrency (<= 16) across readEntries and entry.file without deadlocking on deep trees', async () => {
    let inFlight = 0;
    let maxInFlight = 0;

    const trackAsync = <T,>(fn: () => T, delayMs = 2): Promise<T> => {
      inFlight++;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      return new Promise((resolve) => {
        setTimeout(() => {
          inFlight--;
          resolve(fn());
        }, delayMs);
      });
    };

    const makeDelayedFile = (name: string) => ({
      isFile: true,
      isDirectory: false,
      name,
      file(resolve: (f: File) => void) {
        void trackAsync(() => new File(['data'], name)).then(resolve);
      },
    });

    const makeDelayedDir = (name: string, children: any[], batchSize = 10) => ({
      isFile: false,
      isDirectory: true,
      name,
      createReader() {
        let offset = 0;
        return {
          readEntries(resolve: (entries: any[]) => void) {
            void trackAsync(() => {
              const slice = children.slice(offset, offset + batchSize);
              offset += slice.length;
              return slice;
            }).then(resolve);
          },
        };
      },
    });

    // Build a 20-level deep directory chain (> 16 concurrency limit) plus 48 sibling files
    let deepNode: any = makeDelayedFile('leaf.txt');
    for (let depth = 20; depth >= 1; depth--) {
      deepNode = makeDelayedDir(`level-${depth}`, [deepNode]);
    }
    const flatFiles = Array.from({ length: 48 }, (_, i) => makeDelayedFile(`file-${i}.txt`));
    const rootDir = makeDelayedDir('bench-root', [deepNode, ...flatFiles], 16);

    const items = {
      length: 1,
      0: {
        kind: 'file',
        webkitGetAsEntry: () => rootDir,
        getAsFile: () => null,
      },
    } as unknown as DataTransferItemList;

    const scanned = await folderMod.scanDataTransferItems(items);
    assert.equal(scanned.length, 49);
    assert.ok(maxInFlight > 1, `Expected concurrent scanning (maxInFlight > 1), got ${maxInFlight}`);
    assert.ok(maxInFlight <= 16, `Expected bounded concurrency <= 16, got ${maxInFlight}`);
    assert.equal(inFlight, 0, 'Expected all in-flight operations to settle');
  });

  it('propagates existing error messages when entry.file() or dirReader.readEntries() fails on visible entries', async () => {
    const makeList = (entry: any) =>
      ({
        length: 1,
        0: {
          kind: 'file',
          webkitGetAsEntry: () => entry,
          getAsFile: () => null,
        },
      }) as unknown as DataTransferItemList;

    // 1. Failing entry.file() inside a visible directory
    const failingFileDir = {
      isFile: false,
      isDirectory: true,
      name: 'docs',
      createReader() {
        let done = false;
        return {
          readEntries(resolve: (entries: any[]) => void) {
            queueMicrotask(() => {
              if (done) {
                resolve([]);
                return;
              }
              done = true;
              resolve([
                {
                  isFile: true,
                  isDirectory: false,
                  name: 'unreadable.pdf',
                  file(_resolve: (f: File) => void, reject: (err: Error) => void) {
                    queueMicrotask(() => reject(new Error('NotReadableError')));
                  },
                },
              ]);
            });
          },
        };
      },
    };

    await assert.rejects(
      () => folderMod.scanDataTransferItems(makeList(failingFileDir)),
      { message: 'Could not read docs/unreadable.pdf. Select the folder again using the Folder button.' },
    );

    // 2. Failing dirReader.readEntries() on a visible directory
    const failingDir = {
      isFile: false,
      isDirectory: true,
      name: 'locked-folder',
      createReader() {
        return {
          readEntries(_resolve: (entries: any[]) => void, reject: (err: Error) => void) {
            queueMicrotask(() => reject(new Error('SecurityError')));
          },
        };
      },
    };

    await assert.rejects(
      () => folderMod.scanDataTransferItems(makeList(failingDir)),
      { message: 'Could not read locked-folder. Select the folder again using the Folder button.' },
    );
  });
});
