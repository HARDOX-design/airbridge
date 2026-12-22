import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { createServer, type ViteDevServer } from 'vite';

function sha256Hex(data: Uint8Array): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function makePatternBytes(size: number, seed = 13): Uint8Array {
  const buf = new Uint8Array(size);
  for (let i = 0; i < size; i += 4096) {
    buf[i] = (i / 4096 + seed) & 0xff;
  }
  if (size > 0) {
    buf[0] = (seed + 1) & 0xff;
    buf[size - 1] = (seed + 7) & 0xff;
  }
  return buf;
}

describe('Client download SHA-256 verification', () => {
  let vite: ViteDevServer;
  let downloadMod: typeof import('../src/utils/download.ts');
  let shaMod: typeof import('../src/utils/sha256.ts');

  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  const originalWorker = (globalThis as any).Worker;
  const originalCryptoDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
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
    shaMod = (await vite.ssrLoadModule('/src/utils/sha256.ts')) as typeof import('../src/utils/sha256.ts');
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
    shaMod.terminateSha256WorkerPool();
    if (originalWorker === undefined) {
      delete (globalThis as any).Worker;
    } else {
      (globalThis as any).Worker = originalWorker;
    }
    if (originalCryptoDescriptor) {
      Object.defineProperty(globalThis, 'crypto', originalCryptoDescriptor);
    }
    (globalThis as any).window = originalWindow;
    (globalThis as any).document = originalDocument;
    globalThis.fetch = originalFetch;
    if (originalNavigator) {
      Object.defineProperty(globalThis, 'navigator', originalNavigator);
    }
  });

  function setupBrowserStubs(extraWindow: Record<string, unknown> = {}) {
    const clickedLinks: Array<{ href: string; download: string }> = [];
    const blobUrls: string[] = [];

    (globalThis as any).window = {
      location: { origin: 'http://192.168.1.50:5050', protocol: 'http:' },
      addEventListener() {},
      removeEventListener() {},
      URL: {
        createObjectURL(blob: Blob) {
          const url = `blob:test/${blobUrls.length}/${blob.size}`;
          blobUrls.push(url);
          return url;
        },
        revokeObjectURL() {},
      },
      ...extraWindow,
    };

    (globalThis as any).document = {
      visibilityState: 'visible',
      addEventListener() {},
      removeEventListener() {},
      createElement(tag: string) {
        const el = {
          tagName: tag.toUpperCase(),
          href: '',
          src: '',
          download: '',
          tabIndex: 0,
          style: {},
          setAttribute() {},
          remove() {},
          click() {
            if (tag.toLowerCase() === 'a') {
              clickedLinks.push({ href: el.href, download: el.download });
            }
          },
        };
        return el;
      },
      body: {
        appendChild() {},
        removeChild() {},
      },
    };

    return { clickedLinks, blobUrls };
  }

  function mockRangedFetch(
    fileBytes: Uint8Array,
    options: {
      headerForRange?: (start: number, end: number, index: number) => string | null;
      corruptByteAt?: number;
    } = {}
  ) {
    let rangeCallIndex = 0;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/office/download-token')) {
        return new Response(JSON.stringify({ token: 'tok', expiresInMs: 120000 }), { status: 200 });
      }
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const match = /^bytes=(\d+)-(\d+)$/.exec(headers.Range || headers.range || '');
      assert.ok(match, `Expected Range header, got ${JSON.stringify(headers)}`);
      assert.equal(
        headers['X-Request-Content-SHA256'] || headers['x-request-content-sha256'],
        '1',
        `Expected X-Request-Content-SHA256: 1 on ranged fetch, got ${JSON.stringify(headers)}`
      );
      const start = Number(match[1]);
      const end = Number(match[2]);
      const idx = rangeCallIndex++;

      const slice = new Uint8Array(fileBytes.subarray(start, end + 1));
      if (
        options.corruptByteAt !== undefined &&
        options.corruptByteAt >= start &&
        options.corruptByteAt <= end
      ) {
        slice[options.corruptByteAt - start] ^= 0xff;
      }

      const respHeaders = new Headers({
        'Content-Range': `bytes ${start}-${end}/${fileBytes.byteLength}`,
      });
      const digest = options.headerForRange
        ? options.headerForRange(start, end, idx)
        : sha256Hex(fileBytes);
      if (digest !== null) {
        respHeaders.set('X-Content-SHA256', digest);
      }

      return {
        ok: true,
        status: 206,
        headers: respHeaders,
        body: null,
        arrayBuffer: async () => slice.buffer,
      } as unknown as Response;
    }) as typeof fetch;
  }

  it('verifies valid SHA-256 digests in downloadFileParallel via downloadFileSafely', async () => {
    const fileBytes = makePatternBytes(8 * 1024 * 1024, 5); // 8 MiB -> 2 ranges of 4 MiB
    const { clickedLinks, blobUrls } = setupBrowserStubs();
    mockRangedFetch(fileBytes);

    const res = await downloadMod.downloadFileSafely(
      '/api/files/valid.bin',
      'valid.bin',
      fileBytes.byteLength,
      undefined,
      undefined,
      { deferBlobRevocation: true }
    );

    assert.equal(res.ok, true);
    assert.equal(res.status, 'saved');
    assert.equal(res.mode, 'parallel');
    assert.equal(blobUrls.length, 1);
    assert.equal(clickedLinks.length, 1);
    assert.equal(clickedLinks[0].download, 'valid.bin');
  });

  it('rejects corrupted range bytes with DownloadChecksumError and does not fall back to native download', async () => {
    const fileBytes = makePatternBytes(8 * 1024 * 1024, 9);
    const { clickedLinks, blobUrls } = setupBrowserStubs();
    mockRangedFetch(fileBytes, {
      corruptByteAt: 5 * 1024 * 1024 + 17, // corrupt byte in second range
    });

    const res = await downloadMod.downloadFileSafely(
      '/api/files/corrupt.bin',
      'corrupt.bin',
      fileBytes.byteLength
    );

    assert.equal(res.ok, false);
    assert.equal(res.status, 'failed');
    assert.match(res.error || '', /checksum mismatch/i);
    assert.equal(blobUrls.length, 0, 'Must not create blob URL for corrupted download');
    assert.equal(clickedLinks.length, 0, 'Must not fall back to native download on checksum mismatch');
  });

  it('rejects mid-transfer X-Content-SHA256 changes across parallel ranges without native fallback', async () => {
    const fileBytes = makePatternBytes(8 * 1024 * 1024, 21);
    const digestA = sha256Hex(fileBytes);
    const digestB = sha256Hex(new Uint8Array([1, 2, 3, 4]));
    const { clickedLinks } = setupBrowserStubs();

    mockRangedFetch(fileBytes, {
      headerForRange: (start) => (start === 0 ? digestA : digestB),
    });

    const res = await downloadMod.downloadFileSafely(
      '/api/files/changed-mid-transfer.bin',
      'changed-mid-transfer.bin',
      fileBytes.byteLength
    );

    assert.equal(res.ok, false);
    assert.equal(res.status, 'failed');
    assert.match(res.error || '', /changed on server/i);
    assert.equal(clickedLinks.length, 0, 'Must not fall back to native download on mid-transfer digest change');
  });

  it('skips verification cleanly when X-Content-SHA256 header is absent', async () => {
    const fileBytes = makePatternBytes(8 * 1024 * 1024, 31);
    const { clickedLinks } = setupBrowserStubs();
    mockRangedFetch(fileBytes, {
      headerForRange: () => null,
    });

    const res = await downloadMod.downloadFileSafely(
      '/api/files/no-header.bin',
      'no-header.bin',
      fileBytes.byteLength,
      undefined,
      undefined,
      { deferBlobRevocation: true }
    );

    assert.equal(res.ok, true);
    assert.equal(res.status, 'saved');
    assert.equal(res.mode, 'parallel');
    assert.equal(clickedLinks.length, 1);
  });

  it('verifies written files in downloadParallelToDisk and aborts uncommitted writable on mid-transfer digest change', async () => {
    const fileBytes = makePatternBytes(8 * 1024 * 1024, 41);
    setupBrowserStubs();

    const makeDiskHandle = () => {
      const storage = new Uint8Array(fileBytes.byteLength);
      let closed = false;
      let aborted = false;
      const writable = {
        async write(chunk: { position?: number; data: Uint8Array }) {
          storage.set(chunk.data, chunk.position ?? 0);
        },
        async close() {
          closed = true;
        },
        async abort() {
          aborted = true;
        },
      };
      return {
        isClosed: () => closed,
        isAborted: () => aborted,
        handle: {
          async createWritable() {
            return writable;
          },
          async getFile() {
            return new Blob([storage]);
          },
        },
      };
    };

    // Valid write passes
    mockRangedFetch(fileBytes);
    const good = makeDiskHandle();
    const ok = await downloadMod.downloadParallelToDisk(
      'http://192.168.1.50:5050/api/files/disk-good.bin',
      good.handle,
      fileBytes.byteLength
    );
    assert.equal(ok, true);
    assert.equal(good.isClosed(), true);
    assert.equal(good.isAborted(), false);

    // Corrupted written bytes throw DownloadChecksumError
    mockRangedFetch(fileBytes, { corruptByteAt: 1024 });
    const bad = makeDiskHandle();
    await assert.rejects(
      () =>
        downloadMod.downloadParallelToDisk(
          'http://192.168.1.50:5050/api/files/disk-bad.bin',
          bad.handle,
          fileBytes.byteLength
        ),
      (err: unknown) => err instanceof downloadMod.DownloadChecksumError
    );

    // Mid-transfer digest change aborts uncommitted writable before close
    const digestA = sha256Hex(fileBytes);
    const digestB = sha256Hex(new Uint8Array([9, 8, 7]));
    mockRangedFetch(fileBytes, {
      headerForRange: (start) => (start === 0 ? digestA : digestB),
    });
    const changed = makeDiskHandle();
    await assert.rejects(
      () =>
        downloadMod.downloadParallelToDisk(
          'http://192.168.1.50:5050/api/files/disk-changed.bin',
          changed.handle,
          fileBytes.byteLength
        ),
      (err: unknown) => err instanceof downloadMod.DownloadChecksumError
    );
    assert.equal(changed.isClosed(), false);
    assert.equal(changed.isAborted(), true);
  });

  it('verifies contiguous slices in downloadParallelViaServiceWorker and sends error instead of end on mismatch', async () => {
    const fileBytes = makePatternBytes(8 * 1024 * 1024, 55);
    const runSwCase = async (corruptByteAt?: number) => {
      let swEnded = false;
      let swErrorMessage = '';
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
              swPort?.close();
            } else if (item.type === 'error') {
              swErrorMessage = item.message;
              swPort?.close();
            }
          };
          queueMicrotask(() => swPort?.postMessage({ type: 'ready', id: msg.id }));
        },
      };

      Object.defineProperty(globalThis, 'navigator', {
        value: {
          userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/131.0.0.0',
          platform: 'MacIntel',
          maxTouchPoints: 0,
          serviceWorker: { controller: controllerStub },
        },
        configurable: true,
        writable: true,
      });

      setupBrowserStubs();
      (globalThis as any).document.body.appendChild = (el: { src?: string }) => {
        if (el.src?.startsWith('/sw-download/')) {
          queueMicrotask(() => swPort?.postMessage({ type: 'start' }));
        }
      };

      mockRangedFetch(fileBytes, { corruptByteAt });

      try {
        const res = await downloadMod.downloadParallelViaServiceWorker(
          'http://192.168.1.50:5050/api/files/sw-file.bin',
          'sw-file.bin',
          fileBytes.byteLength
        );
        return { res, swEnded, swErrorMessage };
      } catch (err) {
        // Allow queued MessagePort error event to be delivered before closing swPort
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { err, swEnded, swErrorMessage };
      } finally {
        try { swPort?.close(); } catch {}
      }
    };

    const valid = await runSwCase();
    assert.equal(valid.res?.ok, true);
    assert.equal(valid.swEnded, true);
    assert.equal(valid.swErrorMessage, '');

    const invalid = await runSwCase(4 * 1024 * 1024 + 5);
    assert.ok(invalid.err instanceof downloadMod.DownloadChecksumError);
    assert.equal(invalid.swEnded, false, 'SW stream must not receive end on checksum mismatch');
    assert.match(invalid.swErrorMessage, /checksum mismatch/i);
  });

  it('verifies streamed files in downloadFolderDirect and aborts writable on mismatch without ZIP fallback', async () => {
    const payload = makePatternBytes(64 * 1024, 77);
    const validHash = sha256Hex(payload);
    const wrongHash = sha256Hex(new Uint8Array([0, 1, 2, 3]));

    const runFolderCase = async (headerHash: string | null) => {
      let closed = false;
      let aborted = false;
      const writable = {
        async write() {},
        async close() { closed = true; },
        async abort() { aborted = true; },
      };
      const dirHandle = {
        async getDirectoryHandle() { return dirHandle; },
        async getFileHandle() {
          return {
            async createWritable() { return writable; },
          };
        },
      };

      const { clickedLinks } = setupBrowserStubs({
        showDirectoryPicker: async () => dirHandle,
      });

      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('/api/office/download-token')) {
          return new Response(JSON.stringify({ token: 'tok', expiresInMs: 120000 }), { status: 200 });
        }
        if (url.includes('/api/folder-manifest/')) {
          return new Response(
            JSON.stringify({
              folderName: 'Docs',
              totalBytes: payload.byteLength,
              files: [{ relativePath: 'note.bin', size: payload.byteLength, url: '/api/files/Docs/note.bin' }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        const reqHeaders = (init?.headers ?? {}) as Record<string, string>;
        assert.equal(
          reqHeaders['X-Request-Content-SHA256'] || reqHeaders['x-request-content-sha256'],
          '1',
          `Expected X-Request-Content-SHA256: 1 on folder manifest file fetch, got ${JSON.stringify(reqHeaders)}`
        );
        const headers = new Headers();
        if (headerHash !== null) {
          headers.set('X-Content-SHA256', headerHash);
        }
        return new Response(payload.buffer as ArrayBuffer, { status: 200, headers });
      }) as typeof fetch;

      const res = await downloadMod.downloadFileSafely('/api/download-folder/Docs', 'Docs.zip', payload.byteLength);
      return { res, closed, aborted, clickedLinks };
    };

    const okRun = await runFolderCase(validHash);
    assert.equal(okRun.res.ok, true);
    assert.equal(okRun.res.status, 'saved');
    assert.equal(okRun.closed, true);
    assert.equal(okRun.aborted, false);

    const badRun = await runFolderCase(wrongHash);
    assert.equal(badRun.res.ok, false);
    assert.equal(badRun.res.status, 'failed');
    assert.match(badRun.res.error || '', /checksum mismatch/i);
    assert.equal(badRun.closed, false, 'Corrupted file must not be closed/committed');
    assert.equal(badRun.aborted, true, 'Uncommitted writable must be aborted on checksum mismatch');
    assert.equal(badRun.clickedLinks.length, 0, 'Must not fall back to native ZIP download on checksum mismatch');
  });

  it('invokes zero main-thread Sha256Hasher.update calls and zero handle.getFile() re-reads across all three verified download paths when Worker is available', async () => {
    // Plain-HTTP environment where crypto.subtle is unavailable
    Object.defineProperty(globalThis, 'crypto', {
      value: {
        getRandomValues: (arr: Uint8Array) => crypto.randomFillSync(arr),
        subtle: undefined,
      },
      configurable: true,
    });

    let workerUpdates = 0;
    let workerDigests = 0;
    class OffThreadStreamingMockWorker {
      private listeners = new Map<string, Set<(event: any) => void>>();
      private hashes = new Map<number, crypto.Hash>();

      addEventListener(type: string, fn: (event: any) => void) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type)!.add(fn);
      }

      private emit(msg: any) {
        for (const fn of this.listeners.get('message') || []) {
          fn({ data: msg });
        }
      }

      postMessage(msg: any) {
        if (msg.type === 'init') {
          this.hashes.set(msg.id, crypto.createHash('sha256'));
          queueMicrotask(() => this.emit({ type: 'ack', id: msg.id, seq: 0 }));
          return;
        }
        if (msg.type === 'update') {
          workerUpdates++;
          const h = this.hashes.get(msg.id)!;
          h.update(new Uint8Array(msg.data, msg.byteOffset ?? 0, msg.byteLength ?? msg.data.byteLength));
          queueMicrotask(() => this.emit({ type: 'ack', id: msg.id, seq: msg.seq }));
          return;
        }
        if (msg.type === 'digest') {
          workerDigests++;
          const h = this.hashes.get(msg.id)!;
          this.hashes.delete(msg.id);
          queueMicrotask(() => this.emit({ type: 'result', id: msg.id, digest: h.digest('hex') }));
          return;
        }
        if (msg.type === 'abort') {
          this.hashes.delete(msg.id);
        }
      }

      terminate() {}
    }

    (globalThis as any).Worker = OffThreadStreamingMockWorker;

    let mainThreadUpdateCalls = 0;
    const origUpdate = shaMod.Sha256Hasher.prototype.update;
    shaMod.Sha256Hasher.prototype.update = function (...args: Parameters<typeof origUpdate>) {
      mainThreadUpdateCalls++;
      return origUpdate.apply(this, args);
    };

    try {
      // 1. downloadParallelToDisk: zero handle.getFile() calls and zero main-thread hashing
      const diskBytes = makePatternBytes(8 * 1024 * 1024, 61);
      setupBrowserStubs();
      mockRangedFetch(diskBytes);

      let getFileCalls = 0;
      const diskStorage = new Uint8Array(diskBytes.byteLength);
      let diskClosed = false;
      let diskAborted = false;
      const diskHandle = {
        async createWritable() {
          return {
            async write(chunk: { position?: number; data: Uint8Array }) {
              diskStorage.set(chunk.data, chunk.position ?? 0);
            },
            async close() {
              diskClosed = true;
            },
            async abort() {
              diskAborted = true;
            },
          };
        },
        async getFile() {
          getFileCalls++;
          return new Blob([diskStorage]);
        },
      };

      const diskOk = await downloadMod.downloadParallelToDisk(
        'http://192.168.1.50:5050/api/files/disk-stream.bin',
        diskHandle,
        diskBytes.byteLength
      );
      assert.equal(diskOk, true);
      assert.equal(diskClosed, true);
      assert.equal(diskAborted, false);
      assert.equal(getFileCalls, 0, 'downloadParallelToDisk must not call handle.getFile() after writable.close()');
      assert.deepEqual(diskStorage, diskBytes);

      // Corrupted slice in downloadParallelToDisk aborts before writable.close() and never calls handle.getFile()
      mockRangedFetch(diskBytes, { corruptByteAt: 4 * 1024 * 1024 + 99 });
      let badClosed = false;
      let badAborted = false;
      const badDiskHandle = {
        async createWritable() {
          return {
            async write() {},
            async close() { badClosed = true; },
            async abort() { badAborted = true; },
          };
        },
        async getFile() {
          getFileCalls++;
          return new Blob([]);
        },
      };
      await assert.rejects(
        () =>
          downloadMod.downloadParallelToDisk(
            'http://192.168.1.50:5050/api/files/disk-bad.bin',
            badDiskHandle,
            diskBytes.byteLength
          ),
        (err: unknown) => err instanceof downloadMod.DownloadChecksumError
      );
      assert.equal(badClosed, false, 'Corrupted disk download must not commit writable.close()');
      assert.equal(badAborted, true, 'Corrupted disk download must abort uncommitted writable');
      assert.equal(getFileCalls, 0, 'Corrupted disk download must not call handle.getFile()');

      // 2. downloadParallelViaServiceWorker: zero main-thread hashing
      let swPort: MessagePort | null = null;
      let swEnded = false;
      const controllerStub = {
        postMessage(msg: any, transfer?: Transferable[]) {
          swPort = transfer?.[0] as MessagePort;
          swPort.onmessage = (ev: MessageEvent) => {
            if (ev.data.type === 'chunk') {
              swPort?.postMessage({ type: 'pull' });
            } else if (ev.data.type === 'end') {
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
          userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/131.0.0.0',
          platform: 'MacIntel',
          maxTouchPoints: 0,
          serviceWorker: { controller: controllerStub },
        },
        configurable: true,
        writable: true,
      });
      setupBrowserStubs();
      (globalThis as any).document.body.appendChild = (el: { src?: string }) => {
        if (el.src?.startsWith('/sw-download/')) {
          queueMicrotask(() => swPort?.postMessage({ type: 'start' }));
        }
      };
      mockRangedFetch(diskBytes);
      const swRes = await downloadMod.downloadParallelViaServiceWorker(
        'http://192.168.1.50:5050/api/files/sw-worker.bin',
        'sw-worker.bin',
        diskBytes.byteLength
      );
      assert.equal(swRes.ok, true);
      assert.equal(swEnded, true);

      // 3. downloadFolderDirect: small (<= 4 MB) via worker pool on plain HTTP + medium (> 4 MB) via streaming worker session
      const smallBytes = makePatternBytes(64 * 1024, 81);
      const mediumBytes = makePatternBytes(5 * 1024 * 1024, 83);
      const dirHandle = {
        async getDirectoryHandle() { return dirHandle; },
        async getFileHandle() {
          return {
            async createWritable() {
              const ws = new WritableStream<Uint8Array>({
                write() {},
                close() {},
                abort() {},
              }) as WritableStream<Uint8Array> & {
                write: (data: any) => Promise<void>;
              };
              ws.write = async () => {};
              return ws;
            },
          };
        },
      };
      setupBrowserStubs({ showDirectoryPicker: async () => dirHandle });
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('/api/office/download-token')) {
          return new Response(JSON.stringify({ token: 'tok', expiresInMs: 120000 }), { status: 200 });
        }
        if (url.includes('/api/folder-manifest/')) {
          return new Response(
            JSON.stringify({
              folderName: 'MixedVerify',
              totalBytes: smallBytes.byteLength + mediumBytes.byteLength,
              files: [
                { relativePath: 'small.bin', size: smallBytes.byteLength, url: '/api/files/small.bin' },
                { relativePath: 'medium.bin', size: mediumBytes.byteLength, url: '/api/files/medium.bin' },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('/api/files/small.bin')) {
          return new Response(smallBytes.buffer as ArrayBuffer, {
            status: 200,
            headers: { 'X-Content-SHA256': sha256Hex(smallBytes) },
          });
        }
        // Stream medium file in 1 MB chunks to exercise TransformStream + streaming worker session
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            const step = 1024 * 1024;
            for (let off = 0; off < mediumBytes.byteLength; off += step) {
              controller.enqueue(mediumBytes.subarray(off, Math.min(mediumBytes.byteLength, off + step)));
            }
            controller.close();
          },
        });
        return new Response(body, {
          status: 200,
          headers: { 'X-Content-SHA256': sha256Hex(mediumBytes) },
        });
      }) as typeof fetch;

      const folderRes = await downloadMod.downloadFileSafely(
        '/api/download-folder/MixedVerify',
        'MixedVerify.zip',
        smallBytes.byteLength + mediumBytes.byteLength
      );
      assert.equal(folderRes.ok, true);
      assert.equal(folderRes.status, 'saved');

      assert.equal(
        mainThreadUpdateCalls,
        0,
        'Expected zero synchronous main-thread Sha256Hasher.update calls when Worker is available'
      );
      assert.ok(workerUpdates >= 10, `Expected worker updates across all paths, got ${workerUpdates}`);
      assert.ok(workerDigests >= 5, `Expected worker digests across all paths, got ${workerDigests}`);
    } finally {
      shaMod.Sha256Hasher.prototype.update = origUpdate;
    }
  });

  it('uses crypto.subtle.digest in downloadFolderDirect for <= 4 MB files when WebCrypto is available', async () => {
    let subtleDigestCalls = 0;
    Object.defineProperty(globalThis, 'crypto', {
      value: {
        getRandomValues: (arr: Uint8Array) => crypto.randomFillSync(arr),
        subtle: {
          async digest(algo: string, data: ArrayBuffer) {
            subtleDigestCalls++;
            assert.equal(algo, 'SHA-256');
            const out = crypto.createHash('sha256').update(new Uint8Array(data)).digest();
            return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength);
          },
        },
      },
      configurable: true,
    });

    const payload = makePatternBytes(128 * 1024, 91);
    const dirHandle = {
      async getDirectoryHandle() { return dirHandle; },
      async getFileHandle() {
        return {
          async createWritable() {
            return {
              async write() {},
              async close() {},
              async abort() {},
            };
          },
        };
      },
    };
    setupBrowserStubs({ showDirectoryPicker: async () => dirHandle });
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/office/download-token')) {
        return new Response(JSON.stringify({ token: 'tok', expiresInMs: 120000 }), { status: 200 });
      }
      if (url.includes('/api/folder-manifest/')) {
        return new Response(
          JSON.stringify({
            folderName: 'SecureDocs',
            totalBytes: payload.byteLength,
            files: [{ relativePath: 'doc.bin', size: payload.byteLength, url: '/api/files/doc.bin' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(payload.buffer as ArrayBuffer, {
        status: 200,
        headers: { 'X-Content-SHA256': sha256Hex(payload) },
      });
    }) as typeof fetch;

    const res = await downloadMod.downloadFileSafely('/api/download-folder/SecureDocs', 'SecureDocs.zip', payload.byteLength);
    assert.equal(res.ok, true);
    assert.equal(res.status, 'saved');
    assert.equal(subtleDigestCalls, 1, 'Expected <= 4 MB folder file to hash via crypto.subtle.digest');
  });
});
