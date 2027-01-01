import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { createServer, type ViteDevServer } from 'vite';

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

describe('transferManager, download outcomes, and upload abort/partial-retry', () => {
  let vite: ViteDevServer;
  let downloadMod: typeof import('../src/utils/download.ts');
  let uploadMod: typeof import('../src/utils/chunkedUpload.ts');
  let managerMod: typeof import('../src/utils/transferManager.ts');

  const originalFetch = globalThis.fetch;
  const originalWindow = (globalThis as any).window;
  const originalDocument = (globalThis as any).document;
  const originalNavigator = (globalThis as any).navigator;
  const originalXHR = (globalThis as any).XMLHttpRequest;
  const originalCrypto = globalThis.crypto;

  before(async () => {
    vite = await createServer({
      root: process.cwd(),
      server: { middlewareMode: true },
      appType: 'custom',
      logLevel: 'error',
    });
    downloadMod = (await vite.ssrLoadModule('/src/utils/download.ts')) as typeof import('../src/utils/download.ts');
    uploadMod = (await vite.ssrLoadModule('/src/utils/chunkedUpload.ts')) as typeof import('../src/utils/chunkedUpload.ts');
    managerMod = (await vite.ssrLoadModule('/src/utils/transferManager.ts')) as typeof import('../src/utils/transferManager.ts');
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
        origin: 'http://192.168.1.50:3000',
        hostname: '192.168.1.50',
        protocol: 'http:',
        pathname: '/',
      },
      addEventListener() {},
      removeEventListener() {},
    };
    (globalThis as any).document = {
      visibilityState: 'visible',
      body: {
        appendChild() {},
        removeChild() {},
      },
      createElement: () => ({
        href: '',
        download: '',
        rel: '',
        style: {},
        click() {},
      }),
      addEventListener() {},
      removeEventListener() {},
    };
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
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
    if (originalCrypto) {
      Object.defineProperty(globalThis, 'crypto', {
        value: originalCrypto,
        configurable: true,
        writable: true,
      });
    }
  });

  describe('downloadFileSafely structured outcomes', () => {
    it('transitions to failed on terminal HTTP errors (401/403/404/410) without native anchor fallback', async () => {
      for (const status of [401, 403, 404, 410]) {
        let anchorClicked = false;
        (globalThis as any).document.createElement = () => ({
          href: '',
          download: '',
          rel: '',
          style: {},
          click() {
            anchorClicked = true;
          },
        });
        (globalThis as any).window.showSaveFilePicker = async () => ({
          async createWritable() {
            return {
              async write() {},
              async close() {},
              async abort() {},
            };
          },
        });

        globalThis.fetch = (async (input: string | URL | Request) => {
          const url = typeof input === 'string' ? input : input.toString();
          if (url.includes('/api/office/download-token')) {
            return new Response(JSON.stringify({ token: 'tok', expiresInMs: 120000 }), { status: 200 });
          }
          return new Response('Terminal error', { status });
        }) as typeof fetch;

        const FILE_SIZE = 64 * 1024 * 1024;
        const result = await downloadMod.downloadFileSafely('/api/files/secret.bin', 'secret.bin', FILE_SIZE);

        assert.equal(result.ok, false, `Expected ok=false for HTTP ${status}`);
        assert.equal(result.status, 'failed', `Expected status=failed for HTTP ${status}`);
        assert.equal(result.httpStatus, status, `Expected httpStatus=${status}`);
        assert.equal(anchorClicked, false, `Must NOT fall back to native anchor on HTTP ${status}`);
      }
    });

    it('returns cancelled when the user cancels showSaveFilePicker (never saved)', async () => {
      let anchorClicked = false;
      (globalThis as any).document.createElement = () => ({
        href: '',
        download: '',
        rel: '',
        style: {},
        click() {
          anchorClicked = true;
        },
      });
      (globalThis as any).window.showSaveFilePicker = async () => {
        const err = new Error('The user aborted a request.');
        err.name = 'AbortError';
        throw err;
      };
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ token: 'tok', expiresInMs: 120000 }), { status: 200 })) as typeof fetch;

      const result = await downloadMod.downloadFileSafely('/api/files/big.bin', 'big.bin', 64 * 1024 * 1024);
      assert.equal(result.ok, false);
      assert.equal(result.status, 'cancelled');
      assert.equal(anchorClicked, false);
    });

    it('returns cancelled when AbortSignal aborts an in-flight range download', async () => {
      let abortedWritable = false;
      (globalThis as any).window.showSaveFilePicker = async () => ({
        async createWritable() {
          return {
            async write() {},
            async close() {},
            async abort() {
              abortedWritable = true;
            },
          };
        },
      });

      const controller = new AbortController();
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('/api/office/download-token')) {
          return new Response(JSON.stringify({ token: 'tok', expiresInMs: 120000 }), { status: 200 });
        }
        return await new Promise<Response>((_resolve, reject) => {
          const onAbort = () => {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          };
          if (init?.signal?.aborted) {
            onAbort();
            return;
          }
          init?.signal?.addEventListener('abort', onAbort, { once: true });
        });
      }) as typeof fetch;

      const promise = downloadMod.downloadFileSafely(
        '/api/files/video.mp4',
        'video.mp4',
        64 * 1024 * 1024,
        undefined,
        undefined,
        { signal: controller.signal }
      );

      await delay(30);
      controller.abort();

      const result = await promise;
      assert.equal(result.ok, false);
      assert.equal(result.status, 'cancelled');
      assert.equal(abortedWritable, true);
    });

    it('returns started_native (never saved) when handing off to browser native download', async () => {
      let clickedHref = '';
      (globalThis as any).document.createElement = () => ({
        href: '',
        download: '',
        rel: '',
        style: {},
        click() {
          clickedHref = this.href;
        },
      });
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ token: 'tok', expiresInMs: 120000 }), { status: 200 })) as typeof fetch;

      // Small file (< 16 MB) uses native browser download handoff
      const result = await downloadMod.downloadFileSafely('/api/files/report.pdf', 'report.pdf', 1024);
      assert.equal(result.ok, true);
      assert.equal(result.status, 'started_native');
      assert.ok(clickedHref.includes('/api/files/report.pdf'));
    });
  });

  describe('uploadFilesSmartly AbortSignal and server abort notification', () => {
    it('aborts active XHR chunk upload, stops retries, and notifies /api/upload-parallel/abort', async () => {
      const abortCalls: Array<{ url: string; body: string }> = [];
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        abortCalls.push({ url, body: String(init?.body || '') });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch;

      let xhrAbortCount = 0;
      class MockXHR {
        upload: Record<string, any> = {
          addEventListener() {},
          removeEventListener() {},
        };
        status = 0;
        responseText = '';
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        onabort: (() => void) | null = null;
        addEventListener() {}
        removeEventListener() {}
        open() {}
        setRequestHeader() {}
        send() {
          // Stay in-flight until aborted
        }
        abort() {
          xhrAbortCount++;
          this.onabort?.();
        }
      }
      (globalThis as any).XMLHttpRequest = MockXHR;

      // Large file (> 20 MB threshold) triggers parallel chunked upload
      const largeContent = new Uint8Array(25 * 1024 * 1024);
      const largeFile = new File([largeContent], 'huge.bin', { type: 'application/octet-stream' });

      const controller = new AbortController();
      const uploadPromise = uploadMod.uploadFilesSmartly(
        [{ file: largeFile, relativePath: 'huge.bin' }],
        'TestMac',
        undefined,
        { signal: controller.signal }
      );

      await delay(30);
      controller.abort();

      const result = await uploadPromise;
      assert.equal(result.ok, false);
      assert.equal(result.status, 'cancelled');
      assert.ok(xhrAbortCount >= 1, `Expected at least 1 XHR abort, got ${xhrAbortCount}`);
      await waitFor(() => abortCalls.some((c) => c.url.includes('/api/upload-parallel/abort')));
      const abortReq = abortCalls.find((c) => c.url.includes('/api/upload-parallel/abort'));
      assert.ok(abortReq, 'Expected server abort notification');
      const parsed = JSON.parse(abortReq!.body);
      assert.ok(typeof parsed.fileId === 'string' && parsed.fileId.length >= 4);
    });
  });

  describe('createTransferManager queue, retry, cancel, and toast accuracy', () => {
    it('retries ONLY failed items on partial upload failure and transitions to completed', async () => {
      const toasts: Array<{ message: string; type?: string }> = [];
      const uploadCalls: string[][] = [];

      const fileA = { file: new File(['aaa'], 'a.txt'), relativePath: 'a.txt' };
      const fileB = { file: new File(['bbb'], 'b.txt'), relativePath: 'b.txt' };
      const fileC = { file: new File(['ccc'], 'c.txt'), relativePath: 'c.txt' };

      const manager = managerMod.createTransferManager({
        callbacks: {
          onToast: (message, type) => toasts.push({ message, type }),
        },
        uploadFn: async (items) => {
          uploadCalls.push(items.map((i) => i.relativePath));
          if (uploadCalls.length === 1) {
            return {
              ok: false,
              status: 'partial',
              totalBytes: 9,
              durationMs: 120,
              avgSpeedMBs: 1.5,
              uploadedCount: 2,
              failedItems: [fileB],
              failures: [{ item: fileB, error: 'Network reset' }],
            };
          }
          return {
            ok: true,
            status: 'completed',
            totalBytes: 3,
            durationMs: 40,
            avgSpeedMBs: 2.0,
            uploadedCount: 1,
            failedItems: [],
            failures: [],
          };
        },
      });

      const jobId = manager.enqueueUpload({
        items: [fileA, fileB, fileC],
        sender: 'MacBook',
        label: '3 files',
      });

      await waitFor(() => manager.getSnapshot().jobs[0]?.status === 'partial');
      let job = manager.getSnapshot().jobs.find((j) => j.id === jobId)!;
      assert.equal(job.status, 'partial');
      assert.equal(job.failedCount, 1);
      assert.equal(job.canRetry, true);
      assert.deepEqual(uploadCalls[0], ['a.txt', 'b.txt', 'c.txt']);

      manager.retryTransfer(jobId);
      await waitFor(() => manager.getSnapshot().jobs[0]?.status === 'completed');
      job = manager.getSnapshot().jobs.find((j) => j.id === jobId)!;
      assert.equal(job.status, 'completed');
      assert.equal(job.failedCount, 0);
      assert.deepEqual(uploadCalls[1], ['b.txt'], 'Retry must only re-upload failed items');
      assert.ok(toasts.some((t) => t.type === 'warning'), 'Partial upload should emit warning toast');
      assert.ok(toasts.some((t) => t.type === 'success'), 'Successful retry should emit success toast');
    });

    it('emits zero false Saved toasts for cancelled, failed, and started_native downloads', async () => {
      const toasts: Array<{ message: string; type?: string }> = [];
      let callIdx = 0;

      const manager = managerMod.createTransferManager({
        callbacks: {
          onToast: (message, type) => toasts.push({ message, type }),
        },
        downloadFn: async () => {
          callIdx++;
          if (callIdx === 1) {
            return { ok: false, status: 'cancelled' };
          }
          if (callIdx === 2) {
            return { ok: false, status: 'failed', httpStatus: 404, error: 'File not found (404)' };
          }
          return { ok: true, status: 'started_native', mode: 'native' };
        },
      });

      const id1 = manager.enqueueDownload({ path: '/api/files/one.bin', filename: 'one.bin' });
      const id2 = manager.enqueueDownload({ path: '/api/files/two.bin', filename: 'two.bin' });
      const id3 = manager.enqueueDownload({ path: '/api/files/three.bin', filename: 'three.bin' });

      await waitFor(() => manager.getSnapshot().activeCount === 0);
      const jobs = manager.getSnapshot().jobs;
      assert.equal(jobs.find((j) => j.id === id1)?.status, 'cancelled');
      assert.equal(jobs.find((j) => j.id === id2)?.status, 'failed');
      assert.equal(jobs.find((j) => j.id === id3)?.status, 'started_native');

      for (const toast of toasts) {
        assert.ok(
          !toast.message.toLowerCase().includes('saved '),
          `Must NOT emit false Saved toast; got "${toast.message}"`
        );
      }
      assert.ok(
        toasts.some((t) => t.message.includes('Started in browser') && t.type === 'info'),
        'Native download should emit info toast with "Started in browser"'
      );
      assert.ok(
        toasts.some((t) => t.type === 'error' && t.message.includes('404')),
        'HTTP 404 download should emit error toast'
      );
    });

    it('enforces maxConcurrentJobs, isolates concurrent jobs, cancels individually, and clears completed', async () => {
      let running = 0;
      let peakRunning = 0;
      const resolvers: Array<() => void> = [];

      const manager = managerMod.createTransferManager({
        maxConcurrentJobs: 2,
        downloadFn: async (_path, _filename, _size, _onProgress, _onComplete, options) => {
          running++;
          peakRunning = Math.max(peakRunning, running);
          try {
            return await new Promise((resolve) => {
              const onAbort = () => resolve({ ok: false, status: 'cancelled' });
              if (options?.signal?.aborted) {
                onAbort();
                return;
              }
              options?.signal?.addEventListener('abort', onAbort, { once: true });
              resolvers.push(() => {
                options?.signal?.removeEventListener('abort', onAbort);
                resolve({
                  ok: true,
                  status: 'saved',
                  mode: 'disk',
                  durationMs: 50,
                  avgSpeedMBs: 10,
                });
              });
            });
          } finally {
            running--;
          }
        },
      });

      const id1 = manager.enqueueDownload({ path: '/api/files/1.bin', filename: '1.bin' });
      const id2 = manager.enqueueDownload({ path: '/api/files/2.bin', filename: '2.bin' });
      const id3 = manager.enqueueDownload({ path: '/api/files/3.bin', filename: '3.bin' });

      await waitFor(
        () => manager.getSnapshot().activeCount === 2 && manager.getSnapshot().queuedCount === 1
      );
      assert.equal(peakRunning, 2, 'Should cap active executions at maxConcurrentJobs=2');
      assert.equal(manager.getSnapshot().jobs.find((j) => j.id === id3)?.status, 'queued');

      // Cancel job 1; job 3 should immediately start
      manager.cancelTransfer(id1);
      await waitFor(() => manager.getSnapshot().jobs.find((j) => j.id === id1)?.status === 'cancelled');
      await waitFor(() => manager.getSnapshot().jobs.find((j) => j.id === id3)?.status === 'active');

      // Complete remaining jobs
      while (resolvers.length > 0) {
        resolvers.shift()?.();
      }
      await waitFor(() => manager.getSnapshot().activeCount === 0);

      assert.equal(manager.getSnapshot().jobs.find((j) => j.id === id2)?.status, 'completed');
      assert.equal(manager.getSnapshot().jobs.find((j) => j.id === id3)?.status, 'completed');

      // Clear completed removes terminal jobs (cancelled + completed)
      manager.clearCompleted();
      assert.equal(manager.getSnapshot().jobs.length, 0);
    });

    it('honors mobileTurboParallel=false on Android HTTPS and runs parallel when true', async () => {
      Object.defineProperty(globalThis, 'navigator', {
        value: {
          userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36',
          platform: 'Linux armv8l',
          maxTouchPoints: 5,
        },
        configurable: true,
        writable: true,
      });

      const createdBlobUrls: string[] = [];
      let clickedHref = '';
      (globalThis as any).window = {
        location: {
          origin: 'https://192.168.1.50:5443',
          hostname: '192.168.1.50',
          protocol: 'https:',
          pathname: '/',
        },
        URL: {
          createObjectURL: () => {
            const url = `blob:https://192.168.1.50:5443/android-${createdBlobUrls.length + 1}`;
            createdBlobUrls.push(url);
            return url;
          },
          revokeObjectURL: () => {},
        },
        addEventListener() {},
        removeEventListener() {},
      };
      (globalThis as any).document.createElement = () => ({
        href: '',
        download: '',
        rel: '',
        style: {},
        click() {
          clickedHref = this.href;
        },
      });

      let rangeFetchCount = 0;
      const FILE_SIZE = 4 * 1024 * 1024;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('/api/office/download-token')) {
          return new Response(JSON.stringify({ token: 'tok', expiresInMs: 120000 }), { status: 200 });
        }
        rangeFetchCount++;
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const match = /^bytes=(\d+)-(\d+)$/.exec(headers.Range || headers.range || '');
        const start = match ? Number(match[1]) : 0;
        const end = match ? Number(match[2]) : FILE_SIZE - 1;
        const buf = new Uint8Array(end - start + 1);
        return {
          ok: true,
          status: 206,
          headers: new Headers({ 'Content-Range': `bytes ${start}-${end}/${FILE_SIZE}` }),
          body: null,
          arrayBuffer: async () => buf.buffer,
        } as unknown as Response;
      }) as typeof fetch;

      // Browser download mode (mobileTurboParallel: false) on HTTPS must use native download
      const nativeResult = await downloadMod.downloadFileSafely(
        '/api/files/clip.mp4',
        'clip.mp4',
        FILE_SIZE,
        undefined,
        undefined,
        { mobileTurboParallel: false }
      );
      assert.equal(nativeResult.ok, true);
      assert.equal(nativeResult.status, 'started_native');
      assert.equal(nativeResult.mode, 'native');
      assert.equal(rangeFetchCount, 0, 'Must NOT fetch parallel ranges when mobileTurboParallel is false on HTTPS');
      assert.ok(clickedHref.includes('/api/files/clip.mp4'));

      // Fast downloads mode (mobileTurboParallel: true) on HTTPS uses parallel download
      const parallelResult = await downloadMod.downloadFileSafely(
        '/api/files/clip.mp4',
        'clip.mp4',
        FILE_SIZE,
        undefined,
        undefined,
        { mobileTurboParallel: true, deferBlobRevocation: true }
      );
      assert.equal(parallelResult.ok, true);
      assert.equal(parallelResult.status, 'saved');
      assert.equal(parallelResult.mode, 'parallel');
      assert.ok(rangeFetchCount >= 1, 'Expected parallel range fetches when mobileTurboParallel is true on HTTPS');
      assert.equal(parallelResult.blobUrl, createdBlobUrls[0]);
    });

    it('clears job.blobUrl and revokes object URL when TTL expires, and supports redownloadTransfer', async () => {
      const revoked: string[] = [];
      let downloadCall = 0;

      const manager = managerMod.createTransferManager({
        blobUrlTtlMs: 35,
        revokeObjectUrl: (url) => revoked.push(url),
        downloadFn: async (_path, _filename, _size, _onProgress, _onComplete, options) => {
          assert.equal(options?.deferBlobRevocation, true);
          downloadCall++;
          return {
            ok: true,
            status: 'saved',
            mode: 'parallel',
            durationMs: 25,
            avgSpeedMBs: 12.5,
            blobUrl: `blob:test/file-${downloadCall}`,
            mimeType: 'video/mp4',
          };
        },
      });

      const id = manager.enqueueDownload({ path: '/api/files/video.mp4', filename: 'video.mp4' });
      await waitFor(() => manager.getSnapshot().jobs.find((j) => j.id === id)?.status === 'completed');

      let job = manager.getSnapshot().jobs.find((j) => j.id === id)!;
      assert.equal(job.blobUrl, 'blob:test/file-1');
      assert.equal(job.blobUrlExpired, false);
      assert.equal(job.canRedownload, true);

      // Wait for expiry timer to fire
      await waitFor(() => manager.getSnapshot().jobs.find((j) => j.id === id)?.blobUrl === undefined);
      job = manager.getSnapshot().jobs.find((j) => j.id === id)!;
      assert.equal(job.blobUrl, undefined);
      assert.equal(job.blobUrlExpired, true);
      assert.deepEqual(revoked, ['blob:test/file-1']);

      // Re-downloading creates a fresh blob URL
      manager.redownloadTransfer(id);
      await waitFor(() => manager.getSnapshot().jobs.find((j) => j.id === id)?.blobUrl === 'blob:test/file-2');
      job = manager.getSnapshot().jobs.find((j) => j.id === id)!;
      assert.equal(job.blobUrlExpired, false);

      // Clean up timer by dismissing
      manager.dismissTransfer(id);
      assert.deepEqual(revoked, ['blob:test/file-1', 'blob:test/file-2']);
    });

    it('immediately revokes active blob URLs on dismissTransfer and clearCompleted', async () => {
      const revoked: string[] = [];
      let seq = 0;

      const manager = managerMod.createTransferManager({
        blobUrlTtlMs: 60_000,
        revokeObjectUrl: (url) => revoked.push(url),
        downloadFn: async () => {
          seq++;
          return {
            ok: true,
            status: 'saved',
            mode: 'parallel',
            durationMs: 10,
            blobUrl: `blob:test/item-${seq}`,
          };
        },
      });

      const id1 = manager.enqueueDownload({ path: '/api/files/one.bin', filename: 'one.bin' });
      const id2 = manager.enqueueDownload({ path: '/api/files/two.bin', filename: 'two.bin' });
      await waitFor(() => manager.getSnapshot().completedCount === 2);

      manager.dismissTransfer(id1);
      assert.deepEqual(revoked, ['blob:test/item-1']);

      manager.clearCompleted();
      assert.deepEqual(revoked, ['blob:test/item-1', 'blob:test/item-2']);
      assert.equal(manager.getSnapshot().jobs.length, 0);
      assert.ok(id2);
    });

    it('records completed decrypted downloads with encryptedSource and refuses direct redownloadTransfer', async () => {
      const revoked: string[] = [];
      let downloadFnCalled = false;

      const manager = managerMod.createTransferManager({
        blobUrlTtlMs: 35,
        revokeObjectUrl: (url) => revoked.push(url),
        downloadFn: async () => {
          downloadFnCalled = true;
          return { ok: true, status: 'saved', mode: 'parallel' };
        },
      });

      const id = manager.recordCompletedDownload({
        filename: 'report-q4.pdf',
        totalBytes: 14_200_000,
        durationMs: 1400,
        blobUrl: 'blob:test/decrypted-report',
        mimeType: 'application/pdf',
        saveHint: 'Browser Downloads folder',
        isEncryptedSource: true,
        encryptedSource: {
          path: '/api/files/report-q4.pdf.abenc',
          name: 'report-q4.pdf.abenc',
          size: 14_200_128,
        },
      });

      let job = manager.getSnapshot().jobs.find((j) => j.id === id)!;
      assert.equal(job.status, 'completed');
      assert.equal(job.label, 'report-q4.pdf');
      assert.equal(job.blobUrl, 'blob:test/decrypted-report');
      assert.equal(job.isEncryptedSource, true);
      assert.equal(job.canRedownload, false);
      assert.deepEqual(job.encryptedSource, {
        path: '/api/files/report-q4.pdf.abenc',
        name: 'report-q4.pdf.abenc',
        size: 14_200_128,
      });

      // Wait for expiry
      await waitFor(() => manager.getSnapshot().jobs.find((j) => j.id === id)?.blobUrl === undefined);
      job = manager.getSnapshot().jobs.find((j) => j.id === id)!;
      assert.equal(job.blobUrlExpired, true);
      assert.deepEqual(revoked, ['blob:test/decrypted-report']);

      // redownloadTransfer must never directly download raw .abenc ciphertext
      manager.redownloadTransfer(id);
      await delay(20);
      assert.equal(downloadFnCalled, false);
    });
  });

  describe('resumable chunked uploads, pause/resume, offline/online auto-recovery, and E2EE caching', () => {
    it('computes deterministic fileIds matching STRICT_FILE_ID_RE and isolates E2EE nonces', () => {
      const strictRe = /^[a-zA-Z0-9_-]{4,128}$/;
      const baseParams = {
        deviceId: 'dev_abc1234567',
        sender: 'MacBook',
        relativePath: 'Videos/4K_Wedding.mov',
        fileSize: 100 * 1024 * 1024,
        lastModified: 1700000000000,
        chunkSize: 8 * 1024 * 1024,
      };
      const id1 = uploadMod.generateTransferFileId(baseParams);
      const id2 = uploadMod.generateTransferFileId({ ...baseParams });
      assert.equal(id1, id2, 'Identical inputs must produce identical deterministic fileId');
      assert.match(id1, strictRe, 'fileId must match STRICT_FILE_ID_RE');

      const diffSize = uploadMod.generateTransferFileId({ ...baseParams, fileSize: baseParams.fileSize + 1 });
      const diffPath = uploadMod.generateTransferFileId({ ...baseParams, relativePath: 'Videos/Other.mov' });
      const diffMod = uploadMod.generateTransferFileId({ ...baseParams, lastModified: baseParams.lastModified + 1000 });
      const diffChunk = uploadMod.generateTransferFileId({ ...baseParams, chunkSize: 16 * 1024 * 1024 });
      const e2eeNonceA = uploadMod.generateTransferFileId({ ...baseParams, encryptionSessionNonce: 'aaaa1111bbbb2222' });
      const e2eeNonceB = uploadMod.generateTransferFileId({ ...baseParams, encryptionSessionNonce: 'cccc3333dddd4444' });

      assert.notEqual(id1, diffSize);
      assert.notEqual(id1, diffPath);
      assert.notEqual(id1, diffMod);
      assert.notEqual(id1, diffChunk);
      assert.notEqual(id1, e2eeNonceA);
      assert.notEqual(e2eeNonceA, e2eeNonceB);
      assert.match(e2eeNonceA, strictRe);
    });

    it('queries /status before uploading, skips persisted chunks, and starts progress from saved percentage', async () => {
      const uploadedChunkIndices: number[] = [];
      let statusRequested = false;

      // 24 MB stays on 8 MB desktop chunks, so three chunks leave two to resume
      const fileSize = 24 * 1024 * 1024;
      const chunkSize = uploadMod.getOptimalChunkSize(fileSize);
      const totalChunks = Math.ceil(fileSize / chunkSize);
      assert.equal(chunkSize, 8 * 1024 * 1024);
      assert.equal(totalChunks, 3);

      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('/api/upload-preflight')) {
          return new Response(JSON.stringify({ status: 'approved' }), { status: 200 });
        }
        if (url.includes('/api/upload-parallel/') && url.endsWith('/status')) {
          statusRequested = true;
          return new Response(
            JSON.stringify({
              exists: true,
              completed: false,
              receivedChunks: [0],
              totalChunks,
              chunkSize,
              fileSize,
              paused: true,
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch;

      class MockResumeXHR {
        upload: Record<string, any> = {
          onprogress: null,
          addEventListener() {},
          removeEventListener() {},
        };
        status = 200;
        responseText = '';
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        onabort: (() => void) | null = null;
        addEventListener() {}
        removeEventListener() {}
        open() {}
        setRequestHeader() {}
        send(body: FormData) {
          const idx = Number(body.get('chunkIndex'));
          uploadedChunkIndices.push(idx);
          setTimeout(() => {
            const isLast = uploadedChunkIndices.length === 2;
            this.status = 200;
            this.responseText = JSON.stringify(
              isLast
                ? { success: true, completed: true, file: { name: 'big.bin', size: fileSize } }
                : { success: true, completed: false, chunkIndex: idx }
            );
            this.onload?.();
          }, 5);
        }
        abort() {
          this.onabort?.();
        }
      }
      (globalThis as any).XMLHttpRequest = MockResumeXHR;

      const file = new File([new Uint8Array(fileSize)], 'big.bin', { lastModified: 1700000001000 });
      const progressPercents: number[] = [];

      const result = await uploadMod.uploadFilesSmartly(
        [{ file, relativePath: 'big.bin' }],
        'TestMac',
        (info) => progressPercents.push(info.percent)
      );

      assert.equal(statusRequested, true, 'Expected status endpoint to be queried');
      assert.equal(result.ok, true);
      assert.equal(result.status, 'completed');
      assert.deepEqual(uploadedChunkIndices.sort((a, b) => a - b), [1, 2], 'Must skip chunk 0 and upload only 1 and 2');
      assert.ok(progressPercents[0] >= 30, `Expected initial resumed progress >= 30%, got ${progressPercents[0]}%`);
    });

    it('separates pause abort from cancel abort: calls /pause and NEVER /abort on pause', async () => {
      const calls: Array<{ url: string; method: string }> = [];

      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        calls.push({ url, method: init?.method || 'GET' });
        if (url.includes('/api/upload-preflight')) {
          return new Response(JSON.stringify({ status: 'approved' }), { status: 200 });
        }
        if (url.includes('/status')) {
          return new Response(JSON.stringify({ exists: false, completed: false, receivedChunks: [] }), { status: 200 });
        }
        return new Response(JSON.stringify({ success: true, paused: true }), { status: 200 });
      }) as typeof fetch;

      class HangingXHR {
        upload: Record<string, any> = { addEventListener() {}, removeEventListener() {} };
        status = 0;
        responseText = '';
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        onabort: (() => void) | null = null;
        addEventListener() {}
        removeEventListener() {}
        open() {}
        setRequestHeader() {}
        send() {}
        abort() {
          this.onabort?.();
        }
      }
      (globalThis as any).XMLHttpRequest = HangingXHR;

      const file = new File([new Uint8Array(20 * 1024 * 1024)], 'pause-me.bin');
      const controller = new AbortController();
      const promise = uploadMod.uploadFilesSmartly(
        [{ file, relativePath: 'pause-me.bin' }],
        'TestMac',
        undefined,
        { signal: controller.signal }
      );

      await delay(30);
      controller.abort('pause');

      const result = await promise;
      assert.equal(result.ok, false);
      assert.equal(result.status, 'paused');
      await waitFor(() => calls.some((c) => c.url.includes('/pause')));
      assert.equal(calls.some((c) => c.url.includes('/api/upload-parallel/abort')), false, 'Pause must NEVER call /abort');
    });

    it('preserves progress on pause/resume, aborts server .part on cancel-while-paused, and auto-pauses/resumes on offline/online', async () => {
      const listeners = new Map<string, Set<() => void>>();
      (globalThis as any).window.addEventListener = (evt: string, fn: () => void) => {
        if (!listeners.has(evt)) listeners.set(evt, new Set());
        listeners.get(evt)!.add(fn);
      };
      (globalThis as any).window.removeEventListener = (evt: string, fn: () => void) => {
        listeners.get(evt)?.delete(fn);
      };
      const fireWindowEvent = (evt: string) => {
        for (const fn of listeners.get(evt) || []) fn();
      };

      const abortRequests: string[] = [];
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('/api/upload-parallel/abort')) {
          abortRequests.push(String(init?.body || ''));
        }
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }) as typeof fetch;

      let uploadAttempt = 0;
      const seenPercentsOnStart: number[] = [];

      const manager = managerMod.createTransferManager({
        uploadFn: async (_items, _sender, onProgress, options) => {
          uploadAttempt++;
          options?.onChunkedFileId?.('chunk_tracked_123456');
          return await new Promise((resolve) => {
            if (uploadAttempt === 1) {
              onProgress?.({
                percent: 50,
                currentFileName: 'big.mov',
                fileIndex: 1,
                totalFiles: 1,
                loadedBytes: 10 * 1024 * 1024,
                totalBytes: 20 * 1024 * 1024,
                speedMBs: 40,
              });
            } else {
              // On resume, complete immediately
              onProgress?.({
                percent: 100,
                currentFileName: 'Complete',
                fileIndex: 1,
                totalFiles: 1,
                loadedBytes: 20 * 1024 * 1024,
                totalBytes: 20 * 1024 * 1024,
                speedMBs: 50,
              });
              resolve({
                ok: true,
                status: 'completed',
                durationMs: 100,
                totalBytes: 20 * 1024 * 1024,
                avgSpeedMBs: 50,
                uploadedCount: 1,
                failedItems: [],
                failures: [],
              });
              return;
            }
            options?.signal?.addEventListener(
              'abort',
              () => {
                resolve({
                  ok: false,
                  status: options?.isPaused?.() ? 'paused' : 'cancelled',
                  durationMs: 50,
                  totalBytes: 10 * 1024 * 1024,
                  avgSpeedMBs: 40,
                  uploadedCount: 0,
                  failedItems: [],
                  failures: [],
                });
              },
              { once: true }
            );
          });
        },
      });

      const bigFile = new File([new Uint8Array(20 * 1024 * 1024)], 'big.mov');
      const smallFile = new File([new Uint8Array(1024)], 'small.txt');

      // Small file should not be pausable
      const smallId = manager.enqueueUpload({
        items: [{ file: smallFile, relativePath: 'small.txt' }],
        sender: 'MacBook',
      });
      assert.equal(manager.getSnapshot().jobs.find((j) => j.id === smallId)?.canPause, false);

      // Large file should be pausable
      uploadAttempt = 0;
      const bigId = manager.enqueueUpload({
        items: [{ file: bigFile, relativePath: 'big.mov' }],
        sender: 'MacBook',
      });
      await waitFor(() => manager.getSnapshot().jobs.find((j) => j.id === bigId)?.percent === 50);
      assert.equal(manager.getSnapshot().jobs.find((j) => j.id === bigId)?.canPause, true);

      // Simulate offline -> auto-pauses active chunked upload preserving 50%
      fireWindowEvent('offline');
      await waitFor(() => manager.getSnapshot().jobs.find((j) => j.id === bigId)?.status === 'paused');
      const pausedJob = manager.getSnapshot().jobs.find((j) => j.id === bigId)!;
      assert.equal(pausedJob.percent, 50);
      assert.equal(pausedJob.pausedReason, 'offline');
      assert.equal(manager.getSnapshot().pausedCount, 1);

      // Simulate online -> auto-resumes offline-paused upload without resetting percent to 0
      manager.subscribe(() => {
        const j = manager.getSnapshot().jobs.find((x) => x.id === bigId);
        if (j?.status === 'active') seenPercentsOnStart.push(j.percent);
      });
      fireWindowEvent('online');
      await waitFor(() => manager.getSnapshot().jobs.find((j) => j.id === bigId)?.status === 'completed');
      assert.ok(seenPercentsOnStart.every((p) => p >= 50), `Resume must never reset percent to 0, saw: ${seenPercentsOnStart}`);

      // Manual pause + cancel while paused must call /api/upload-parallel/abort
      uploadAttempt = 0;
      const cancelWhilePausedId = manager.enqueueUpload({
        items: [{ file: bigFile, relativePath: 'big2.mov' }],
        sender: 'MacBook',
      });
      await waitFor(() => manager.getSnapshot().jobs.find((j) => j.id === cancelWhilePausedId)?.percent === 50);
      manager.pauseTransfer(cancelWhilePausedId);
      await waitFor(() => manager.getSnapshot().jobs.find((j) => j.id === cancelWhilePausedId)?.status === 'paused');
      assert.equal(abortRequests.length, 0, 'Pause must not trigger server abort');

      // Online event must NOT auto-resume a manually paused upload
      fireWindowEvent('online');
      await delay(30);
      assert.equal(manager.getSnapshot().jobs.find((j) => j.id === cancelWhilePausedId)?.status, 'paused');

      // Cancel while paused triggers server abort for tracked fileId
      manager.cancelTransfer(cancelWhilePausedId);
      await waitFor(() => abortRequests.length === 1);
      assert.equal(JSON.parse(abortRequests[0]).fileId, 'chunk_tracked_123456');
      assert.equal(manager.getSnapshot().jobs.find((j) => j.id === cancelWhilePausedId)?.status, 'cancelled');

      manager.destroy();
    });

    it('retains prepared encrypted File in memory across in-session pause/resume for chunked E2EE uploads', async () => {
      let encryptCalls = 0;
      const seenFileIds: string[] = [];

      const mockEncrypt = async (file: File): Promise<File> => {
        encryptCalls++;
        return new File([new Uint8Array(file.size)], `${file.name}.abenc`, { lastModified: file.lastModified });
      };

      let shouldHang = true;
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('/api/upload-preflight')) {
          return new Response(JSON.stringify({ status: 'approved' }), { status: 200 });
        }
        if (url.includes('/status')) {
          return new Response(JSON.stringify({ exists: false, completed: false, receivedChunks: [] }), { status: 200 });
        }
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }) as typeof fetch;

      class E2eeMockXHR {
        upload: Record<string, any> = { addEventListener() {}, removeEventListener() {} };
        status = 200;
        responseText = '';
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        onabort: (() => void) | null = null;
        addEventListener() {}
        removeEventListener() {}
        open() {}
        setRequestHeader() {}
        send(body: FormData) {
          const fid = String(body.get('fileId') || '');
          if (fid) seenFileIds.push(fid);
          if (shouldHang) return;
          const idx = Number(body.get('chunkIndex'));
          const total = Number(body.get('totalChunks'));
          const fileSize = Number(body.get('fileSize'));
          setTimeout(() => {
            this.status = 200;
            this.responseText = JSON.stringify(
              idx === total - 1
                ? { success: true, completed: true, file: { name: 'secret.bin.abenc', size: fileSize } }
                : { success: true, completed: false, chunkIndex: idx }
            );
            this.onload?.();
          }, 5);
        }
        abort() {
          this.onabort?.();
        }
      }
      (globalThis as any).XMLHttpRequest = E2eeMockXHR;

      const manager = managerMod.createTransferManager();
      const bigSecret = new File([new Uint8Array(18 * 1024 * 1024)], 'secret.bin', { lastModified: 1700000005000 });
      const jobId = manager.enqueueUpload({
        items: [{ file: bigSecret, relativePath: 'secret.bin' }],
        sender: 'MacBook',
        options: {
          e2ee: {
            passphrase: 'strong-passphrase',
            encryptFile: mockEncrypt,
          },
        },
      });

      await waitFor(() => seenFileIds.length > 0);
      assert.equal(encryptCalls, 1);
      const firstFileId = seenFileIds[0];

      manager.pauseTransfer(jobId);
      await waitFor(() => manager.getSnapshot().jobs.find((j) => j.id === jobId)?.status === 'paused');

      shouldHang = false;
      manager.resumeTransfer(jobId);
      await waitFor(() => manager.getSnapshot().jobs.find((j) => j.id === jobId)?.status === 'completed');

      assert.equal(encryptCalls, 1, 'In-session pause/resume must reuse cached encrypted file without re-encrypting');
      assert.ok(seenFileIds.every((id) => id === firstFileId), 'Resumed E2EE upload must keep the exact same fileId');
      manager.destroy();
    });

    it('preserves transfer-scoped digestCache across pause/resume and clears it on complete, cancel, and dismiss', async () => {
      const capturedCaches: Array<Map<string, string> | undefined> = [];
      let attempt = 0;

      const manager = managerMod.createTransferManager({
        uploadFn: async (_items, _sender, _onProgress, options) => {
          attempt++;
          capturedCaches.push(options?.digestCache);
          const cache = options?.digestCache;
          assert.ok(cache instanceof Map, 'transferManager must provide a digestCache Map');

          if (attempt === 1) {
            cache.set('big.bin\u001f100\u001f0', 'cached-sha256-digest');
            return await new Promise((resolve) => {
              options?.signal?.addEventListener(
                'abort',
                () => {
                  resolve({
                    ok: false,
                    status: 'paused',
                    durationMs: 10,
                    totalBytes: 0,
                    avgSpeedMBs: 0,
                    uploadedCount: 0,
                    failedItems: [],
                    failures: [],
                  });
                },
                { once: true }
              );
            });
          }

          assert.equal(
            cache.get('big.bin\u001f100\u001f0'),
            'cached-sha256-digest',
            'digestCache must persist across pause/resume'
          );
          return {
            ok: true,
            status: 'completed',
            durationMs: 10,
            totalBytes: 100,
            avgSpeedMBs: 10,
            uploadedCount: 1,
            failedItems: [],
            failures: [],
          };
        },
      });

      const bigFile = new File([new Uint8Array(18 * 1024 * 1024)], 'big.bin');
      const jobId = manager.enqueueUpload({
        items: [{ file: bigFile, relativePath: 'big.bin' }],
        sender: 'MacBook',
      });

      await waitFor(() => capturedCaches.length === 1);
      const jobCache = capturedCaches[0]!;
      assert.equal(jobCache.size, 1);

      manager.pauseTransfer(jobId);
      await waitFor(() => manager.getSnapshot().jobs.find((j) => j.id === jobId)?.status === 'paused');
      assert.equal(jobCache.size, 1, 'Pause must preserve cached digests for resume');

      manager.resumeTransfer(jobId);
      await waitFor(() => manager.getSnapshot().jobs.find((j) => j.id === jobId)?.status === 'completed');
      assert.equal(jobCache.size, 0, 'Completion must clear cached digests');

      // Cancel while paused must clear digestCache
      let cancelCache: Map<string, string> | undefined;
      const manager2 = managerMod.createTransferManager({
        uploadFn: async (_items, _sender, _onProgress, options) => {
          cancelCache = options?.digestCache;
          cancelCache?.set('cancel.bin\u001f100\u001f0', 'digest-to-clear');
          return await new Promise((resolve) => {
            options?.signal?.addEventListener(
              'abort',
              () => {
                resolve({
                  ok: false,
                  status: 'paused',
                  durationMs: 10,
                  totalBytes: 0,
                  avgSpeedMBs: 0,
                  uploadedCount: 0,
                  failedItems: [],
                  failures: [],
                });
              },
              { once: true }
            );
          });
        },
      });
      const cancelJobId = manager2.enqueueUpload({
        items: [{ file: new File([new Uint8Array(18 * 1024 * 1024)], 'cancel.bin'), relativePath: 'cancel.bin' }],
        sender: 'MacBook',
      });
      await waitFor(() => Boolean(cancelCache && cancelCache.size === 1));
      manager2.pauseTransfer(cancelJobId);
      await waitFor(() => manager2.getSnapshot().jobs.find((j) => j.id === cancelJobId)?.status === 'paused');
      manager2.cancelTransfer(cancelJobId);
      assert.equal(cancelCache!.size, 0, 'Cancel must clear cached digests');

      // Dismiss while paused must clear digestCache
      let dismissCache: Map<string, string> | undefined;
      const manager3 = managerMod.createTransferManager({
        uploadFn: async (_items, _sender, _onProgress, options) => {
          dismissCache = options?.digestCache;
          dismissCache?.set('dismiss.bin\u001f100\u001f0', 'digest-to-dismiss');
          return await new Promise((resolve) => {
            options?.signal?.addEventListener(
              'abort',
              () => {
                resolve({
                  ok: false,
                  status: 'paused',
                  durationMs: 10,
                  totalBytes: 0,
                  avgSpeedMBs: 0,
                  uploadedCount: 0,
                  failedItems: [],
                  failures: [],
                });
              },
              { once: true }
            );
          });
        },
      });
      const dismissJobId = manager3.enqueueUpload({
        items: [{ file: new File([new Uint8Array(18 * 1024 * 1024)], 'dismiss.bin'), relativePath: 'dismiss.bin' }],
        sender: 'MacBook',
      });
      await waitFor(() => Boolean(dismissCache && dismissCache.size === 1));
      manager3.pauseTransfer(dismissJobId);
      await waitFor(() => manager3.getSnapshot().jobs.find((j) => j.id === dismissJobId)?.status === 'paused');
      manager3.dismissTransfer(dismissJobId);
      assert.equal(dismissCache!.size, 0, 'Dismiss must clear cached digests');

      manager.destroy();
      manager2.destroy();
      manager3.destroy();
    });

    it('emits per-file status transitions and throttles rapid progress updates from uploadFilesSmartly', async () => {
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('/api/upload-preflight')) {
          return new Response(JSON.stringify({ status: 'approved' }), { status: 200 });
        }
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }) as typeof fetch;

      class ProgressMockXHR {
        upload: Record<string, any> = {
          onprogress: null as ((e: { lengthComputable: boolean; loaded: number; total: number }) => void) | null,
          addEventListener() {},
          removeEventListener() {},
        };
        status = 200;
        responseText = JSON.stringify({ success: true });
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        onabort: (() => void) | null = null;
        addEventListener() {}
        removeEventListener() {}
        open() {}
        setRequestHeader() {}
        send() {
          // Fire 20 synchronous progress events rapidly to verify throttling/batching
          for (let i = 1; i <= 20; i++) {
            this.upload.onprogress?.({ lengthComputable: true, loaded: i * 50, total: 1000 });
          }
          setTimeout(() => {
            this.onload?.();
          }, 10);
        }
        abort() {
          this.onabort?.();
        }
      }
      (globalThis as any).XMLHttpRequest = ProgressMockXHR;

      const fileA = { file: new File([new Uint8Array(500)], 'a.bin'), relativePath: 'folder/a.bin' };
      const fileB = { file: new File([new Uint8Array(500)], 'b.bin'), relativePath: 'folder/b.bin' };
      const batchCalls: Array<Array<{ fileKey: string; status: string; percent: number }>> = [];

      const result = await uploadMod.uploadFilesSmartly(
        [fileA, fileB],
        'MacBook',
        undefined,
        {
          onFileProgress: (updates) => {
            batchCalls.push(
              updates.map((u) => ({ fileKey: u.fileKey, status: u.status, percent: u.percent }))
            );
          },
        }
      );

      assert.equal(result.ok, true);
      const allUpdates = batchCalls.flat();
      const statusesForA = allUpdates.filter((u) => u.fileKey === 'folder/a.bin').map((u) => u.status);
      const statusesForB = allUpdates.filter((u) => u.fileKey === 'folder/b.bin').map((u) => u.status);

      assert.ok(statusesForA.includes('uploading'), 'Expected uploading status for a.bin');
      assert.equal(statusesForA[statusesForA.length - 1], 'completed');
      assert.ok(statusesForB.includes('uploading'), 'Expected uploading status for b.bin');
      assert.equal(statusesForB[statusesForB.length - 1], 'completed');
      assert.ok(
        batchCalls.length < 15,
        `Expected rapid progress events to be throttled/batched, got ${batchCalls.length} callbacks`
      );
    });

    it('preserves distinct error messages for more than 3 failed files without truncation', async () => {
      const items = Array.from({ length: 5 }, (_, idx) => ({
        file: new File([`content-${idx}`], `file-${idx + 1}.bin`),
        relativePath: `Design-Assets/file-${idx + 1}.bin`,
      }));

      const manager = managerMod.createTransferManager({
        uploadFn: async () => ({
          ok: false,
          status: 'partial',
          totalBytes: 50,
          durationMs: 100,
          avgSpeedMBs: 1.0,
          uploadedCount: 1,
          failedItems: items.slice(1),
          failures: [
            { item: items[1], error: 'Upload timed out after 60s' },
            { item: items[2], error: 'File could not be read by browser' },
            { item: items[3], error: 'Checksum mismatch on server' },
            { item: items[4], error: 'Disk full on host device' },
          ],
          error: '4 of 5 file(s) failed',
        }),
      });

      const jobId = manager.enqueueUpload({
        items,
        sender: 'MacBook',
        label: 'Design-Assets (5 files)',
      });

      await waitFor(() => manager.getSnapshot().jobs.find((j) => j.id === jobId)?.status === 'partial');
      const job = manager.getSnapshot().jobs.find((j) => j.id === jobId)!;

      assert.equal(job.files?.length, 5);
      assert.equal(job.files?.[0].status, 'completed');
      assert.equal(job.files?.[1].error, 'Upload timed out after 60s');
      assert.equal(job.files?.[2].error, 'File could not be read by browser');
      assert.equal(job.files?.[3].error, 'Checksum mismatch on server');
      assert.equal(job.files?.[4].error, 'Disk full on host device');
      assert.equal(job.failedCount, 4);
      assert.equal(job.uploadedCount, 1);
      manager.destroy();
    });

    it('supports per-file retryTransferFile and skipTransferFile and completes when no failed files remain', async () => {
      const uploadCalls: string[][] = [];
      const fileA = { file: new File(['aaa'], 'hero.png'), relativePath: 'Assets/hero.png' };
      const fileB = { file: new File(['bbb'], 'reel.mp4'), relativePath: 'Assets/reel.mp4' };
      const fileC = { file: new File(['ccc'], 'raw.psd'), relativePath: 'Assets/raw.psd' };
      const fileD = { file: new File(['ddd'], 'locked.xlsx'), relativePath: 'Assets/locked.xlsx' };

      const manager = managerMod.createTransferManager({
        uploadFn: async (items) => {
          uploadCalls.push(items.map((i) => i.relativePath));
          if (uploadCalls.length === 1) {
            return {
              ok: false,
              status: 'partial',
              totalBytes: 12,
              durationMs: 100,
              avgSpeedMBs: 1.0,
              uploadedCount: 1,
              failedItems: [fileB, fileC, fileD],
              failures: [
                { item: fileB, error: 'Connection reset' },
                { item: fileC, error: 'Upload timed out' },
                { item: fileD, error: 'File locked by OS' },
              ],
            };
          }
          return {
            ok: true,
            status: 'completed',
            totalBytes: items.reduce((sum, i) => sum + i.file.size, 0),
            durationMs: 30,
            avgSpeedMBs: 2.0,
            uploadedCount: items.length,
            failedItems: [],
            failures: [],
          };
        },
      });

      const jobId = manager.enqueueUpload({
        items: [fileA, fileB, fileC, fileD],
        sender: 'MacBook',
        label: 'Assets (4 files)',
      });

      await waitFor(() => manager.getSnapshot().jobs.find((j) => j.id === jobId)?.status === 'partial');

      // 1. Skip locked.xlsx -> should not be included in future retries, job stays partial with 2 failed
      manager.skipTransferFile(jobId, 'Assets/locked.xlsx');
      let job = manager.getSnapshot().jobs.find((j) => j.id === jobId)!;
      assert.equal(job.status, 'partial');
      assert.equal(job.failedCount, 2);
      assert.equal(job.skippedCount, 1);
      assert.equal(job.files?.find((f) => f.fileKey === 'Assets/locked.xlsx')?.status, 'skipped');
      assert.equal(job.files?.find((f) => f.fileKey === 'Assets/locked.xlsx')?.canRetry, false);

      // 2. Retry ONLY reel.mp4 -> should upload only reel.mp4 and keep raw.psd failed
      manager.retryTransferFile(jobId, 'Assets/reel.mp4');
      await waitFor(() => {
        const current = manager.getSnapshot().jobs.find((j) => j.id === jobId);
        return (
          current?.status === 'partial' &&
          current.files?.find((f) => f.fileKey === 'Assets/reel.mp4')?.status === 'completed'
        );
      });
      assert.deepEqual(uploadCalls[1], ['Assets/reel.mp4']);
      job = manager.getSnapshot().jobs.find((j) => j.id === jobId)!;
      assert.equal(job.totalFiles, 4, 'totalFiles must remain original batch size');
      assert.equal(job.uploadedCount, 2);
      assert.equal(job.failedCount, 1);
      assert.equal(job.skippedCount, 1);
      assert.equal(job.files?.find((f) => f.fileKey === 'Assets/raw.psd')?.status, 'failed');

      // 3. Job-level Retry should upload ONLY remaining non-skipped failed file (raw.psd)
      manager.retryTransfer(jobId);
      await waitFor(() => manager.getSnapshot().jobs.find((j) => j.id === jobId)?.status === 'completed');
      assert.deepEqual(uploadCalls[2], ['Assets/raw.psd']);
      job = manager.getSnapshot().jobs.find((j) => j.id === jobId)!;
      assert.equal(job.status, 'completed');
      assert.equal(job.uploadedCount, 3);
      assert.equal(job.failedCount, 0);
      assert.equal(job.skippedCount, 1);
      assert.equal(job.canRetry, false);
      manager.destroy();
    });

    it('marks a partial job completed immediately when the last failed file is skipped', async () => {
      const fileA = { file: new File(['aaa'], 'a.txt'), relativePath: 'a.txt' };
      const fileB = { file: new File(['bbb'], 'b.txt'), relativePath: 'b.txt' };

      const manager = managerMod.createTransferManager({
        uploadFn: async () => ({
          ok: false,
          status: 'partial',
          totalBytes: 6,
          durationMs: 50,
          avgSpeedMBs: 1.0,
          uploadedCount: 1,
          failedItems: [fileB],
          failures: [{ item: fileB, error: 'Permission denied' }],
        }),
      });

      const jobId = manager.enqueueUpload({
        items: [fileA, fileB],
        sender: 'MacBook',
      });

      await waitFor(() => manager.getSnapshot().jobs.find((j) => j.id === jobId)?.status === 'partial');
      manager.skipTransferFile(jobId, 'b.txt');

      const job = manager.getSnapshot().jobs.find((j) => j.id === jobId)!;
      assert.equal(job.status, 'completed');
      assert.equal(job.uploadedCount, 1);
      assert.equal(job.failedCount, 0);
      assert.equal(job.skippedCount, 1);
      assert.equal(job.canRetry, false);
      assert.equal(job.error, undefined);
      manager.destroy();
    });

    it('coalesces 2,000 preflight failure transitions into one onFileProgress flush before resolving', async () => {
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ error: 'Disk full on host' }), {
          status: 507,
          headers: { 'Content-Type': 'application/json' },
        })) as typeof fetch;

      const items = Array.from({ length: 2000 }, (_, idx) => ({
        file: new File(['x'], `file-${idx}.txt`, { type: 'text/plain' }),
        relativePath: `Bulk/file-${idx}.txt`,
      }));
      const calls: Array<Array<{ fileKey: string; status: string; error?: string }>> = [];

      const result = await uploadMod.uploadFilesSmartly(items, 'MacBook', undefined, {
        onFileProgress: (updates) => {
          calls.push(updates.map((u) => ({ fileKey: u.fileKey, status: u.status, error: u.error })));
        },
      });

      assert.equal(result.ok, false);
      assert.equal(result.status, 'failed');
      assert.equal(calls.length, 1, 'Expected all 2,000 preflight failures to coalesce into one flush');
      assert.equal(calls[0].length, 2000);
      assert.equal(calls[0][0].status, 'failed');
      assert.equal(calls[0][0].error, 'Disk full on host');
      assert.equal(calls[0][1999].fileKey, 'Bulk/file-1999.txt');

      // Ensure no duplicate late microtask flush fires after resolution
      await delay(10);
      assert.equal(calls.length, 1);
    });

    it('flushes coalesced skipped statuses before early return when preflight skips all files', async () => {
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/api/upload-preflight')) {
          return new Response(JSON.stringify({ status: 'pending', sessionId: 'sess-skip' }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            status: 'approved',
            conflictActions: {
              'SkipDir/a.txt': 'skip',
              'SkipDir/b.txt': 'skip',
            },
          }),
          { status: 200 }
        );
      }) as typeof fetch;

      const items = [
        { file: new File(['a'], 'a.txt'), relativePath: 'SkipDir/a.txt' },
        { file: new File(['b'], 'b.txt'), relativePath: 'SkipDir/b.txt' },
      ];
      const calls: Array<Array<{ fileKey: string; status: string }>> = [];

      const result = await uploadMod.uploadFilesSmartly(items, 'MacBook', undefined, {
        onFileProgress: (updates) => {
          calls.push(updates.map((u) => ({ fileKey: u.fileKey, status: u.status })));
        },
      });

      assert.equal(result.ok, true);
      assert.equal(result.status, 'completed');
      assert.equal(calls.length, 1, 'Expected all skipped transitions to flush in one batch before return');
      assert.deepEqual(calls[0], [
        { fileKey: 'SkipDir/a.txt', status: 'skipped' },
        { fileKey: 'SkipDir/b.txt', status: 'skipped' },
      ]);

      await delay(10);
      assert.equal(calls.length, 1);
    });

    it('cancels pending microtask flushes cleanly on abort and pause without stale updates', async () => {
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('/api/upload-preflight')) {
          return new Response(JSON.stringify({ status: 'approved' }), { status: 200 });
        }
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }) as typeof fetch;

      let activeAbortController: AbortController | null = null;
      let callsBeforeAbort = 0;
      let callsAfterAbort = 0;
      class AbortingMockXHR {
        upload: Record<string, any> = {
          onprogress: null as ((e: { lengthComputable: boolean; loaded: number; total: number }) => void) | null,
          addEventListener() {},
          removeEventListener() {},
        };
        status = 200;
        responseText = JSON.stringify({ success: true });
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        onabort: (() => void) | null = null;
        addEventListener() {}
        removeEventListener() {}
        open() {}
        setRequestHeader() {}
        send() {
          // Wait past FILE_PROGRESS_FLUSH_MS (80ms) so onprogress triggers shouldFlushNow -> queueMicrotask,
          // then abort synchronously in the same turn before the queued microtask runs.
          setTimeout(() => {
            this.upload.onprogress?.({ lengthComputable: true, loaded: 50, total: 100 });
            activeAbortController?.abort();
          }, 95);
        }
        abort() {
          this.onabort?.();
        }
      }
      (globalThis as any).XMLHttpRequest = AbortingMockXHR;

      const items = Array.from({ length: 10 }, (_, idx) => ({
        file: new File(['payload'], `item-${idx}.txt`),
        relativePath: `AbortDir/item-${idx}.txt`,
      }));

      // 1. Direct uploadFilesSmartly abort
      activeAbortController = new AbortController();
      const directResult = await uploadMod.uploadFilesSmartly(items, 'MacBook', undefined, {
        signal: activeAbortController.signal,
        onFileProgress: () => {
          if (activeAbortController?.signal.aborted) {
            callsAfterAbort++;
          } else {
            callsBeforeAbort++;
          }
        },
      });
      await delay(20);
      assert.equal(directResult.status, 'cancelled');
      assert.equal(callsBeforeAbort, 1, 'Expected initial batch-start flush before abort');
      assert.equal(callsAfterAbort, 0, 'Expected queued microtask flush to cancel when aborted');

      // 2. TransferManager pause path ignores any post-pause updates and stays paused
      let pauseJobId = '';
      let emittedAfterPause = false;
      const manager = managerMod.createTransferManager({
        uploadFn: async (runItems, _sender, _onProgress, options) => {
          await Promise.resolve();
          options?.onFileProgress?.([
            {
              fileKey: 'PauseDir/big.bin',
              name: 'big.bin',
              relativePath: 'PauseDir/big.bin',
              size: runItems[0].file.size,
              status: 'uploading',
              percent: 40,
              loadedBytes: 40,
            },
          ]);
          manager.pauseTransfer(pauseJobId);
          // Simulate a late microtask attempting to emit after pause/abort
          queueMicrotask(() => {
            emittedAfterPause = true;
            options?.onFileProgress?.([
              {
                fileKey: 'PauseDir/big.bin',
                name: 'big.bin',
                relativePath: 'PauseDir/big.bin',
                size: runItems[0].file.size,
                status: 'completed',
                percent: 100,
                loadedBytes: runItems[0].file.size,
              },
            ]);
          });
          await delay(20);
          return {
            ok: false,
            status: 'paused',
            durationMs: 20,
            totalBytes: 40,
            avgSpeedMBs: 0,
            uploadedCount: 0,
            failedItems: runItems,
            failures: [],
          };
        },
      });

      const largeFile = new File([new Uint8Array(1024)], 'big.bin');
      Object.defineProperty(largeFile, 'size', { value: 20 * 1024 * 1024 });
      pauseJobId = manager.enqueueUpload({
        items: [{ file: largeFile, relativePath: 'PauseDir/big.bin' }],
        sender: 'MacBook',
      });

      await waitFor(() => manager.getSnapshot().jobs.find((j) => j.id === pauseJobId)?.status === 'paused');
      await delay(20);
      assert.equal(emittedAfterPause, true);
      const pausedJob = manager.getSnapshot().jobs.find((j) => j.id === pauseJobId)!;
      assert.equal(pausedJob.status, 'paused');
      assert.equal(pausedJob.uploadedCount, 0);
      assert.equal(pausedJob.files?.[0].status, 'uploading');
      manager.destroy();
    });

    it('updates per-file entries via indexed lookup and incremental count deltas across completion, failure, skip, and retry', async () => {
      const fileA = { file: new File(['aaa'], 'a.txt'), relativePath: 'Indexed/a.txt' };
      const fileB = { file: new File(['bbb'], 'b.txt'), relativePath: 'Indexed/b.txt' };
      const fileC = { file: new File(['ccc'], 'c.txt'), relativePath: 'Indexed/c.txt' };
      let runCount = 0;
      let untouchedRefBefore: unknown;
      let untouchedRefAfter: unknown;

      const manager = managerMod.createTransferManager({
        uploadFn: async (runItems, _sender, _onProgress, options) => {
          runCount++;
          if (runCount === 1) {
            const snapBefore = manager.getSnapshot().jobs[0];
            untouchedRefBefore = snapBefore.files?.[2];

            // Update only a.txt and b.txt; c.txt entry reference should remain untouched
            options?.onFileProgress?.([
              {
                fileKey: 'Indexed/a.txt',
                name: 'a.txt',
                relativePath: 'Indexed/a.txt',
                size: 3,
                status: 'uploading',
                percent: 50,
                loadedBytes: 1,
              },
              {
                fileKey: 'Indexed/a.txt',
                name: 'a.txt',
                relativePath: 'Indexed/a.txt',
                size: 3,
                status: 'completed',
                percent: 100,
                loadedBytes: 3,
              },
              {
                fileKey: 'Indexed/b.txt',
                name: 'b.txt',
                relativePath: 'Indexed/b.txt',
                size: 3,
                status: 'failed',
                percent: 0,
                loadedBytes: 0,
                error: 'Timeout',
              },
            ]);

            const snapAfterFirst = manager.getSnapshot().jobs[0];
            untouchedRefAfter = snapAfterFirst.files?.[2];
            assert.equal(snapAfterFirst.uploadedCount, 1);
            assert.equal(snapAfterFirst.failedCount, 1);
            assert.equal(snapAfterFirst.skippedCount, 0);

            // Skip c.txt, then attempt a stale non-skipped update on c.txt (must be ignored)
            options?.onFileProgress?.([
              {
                fileKey: 'Indexed/c.txt',
                name: 'c.txt',
                relativePath: 'Indexed/c.txt',
                size: 3,
                status: 'skipped',
                percent: 0,
                loadedBytes: 0,
              },
            ]);
            options?.onFileProgress?.([
              {
                fileKey: 'Indexed/c.txt',
                name: 'c.txt',
                relativePath: 'Indexed/c.txt',
                size: 3,
                status: 'completed',
                percent: 100,
                loadedBytes: 3,
              },
            ]);

            const snapAfterSkip = manager.getSnapshot().jobs[0];
            assert.equal(snapAfterSkip.uploadedCount, 1);
            assert.equal(snapAfterSkip.failedCount, 1);
            assert.equal(snapAfterSkip.skippedCount, 1);
            assert.equal(snapAfterSkip.files?.[2].status, 'skipped');

            return {
              ok: false,
              status: 'partial',
              totalBytes: 3,
              durationMs: 25,
              avgSpeedMBs: 1,
              uploadedCount: 1,
              failedItems: [fileB],
              failures: [{ item: fileB, error: 'Timeout' }],
            };
          }

          // Per-file retry of b.txt
          options?.onFileProgress?.([
            {
              fileKey: 'Indexed/b.txt',
              name: 'b.txt',
              relativePath: 'Indexed/b.txt',
              size: 3,
              status: 'uploading',
              percent: 50,
              loadedBytes: 2,
            },
          ]);
          options?.onFileProgress?.([
            {
              fileKey: 'Indexed/b.txt',
              name: 'b.txt',
              relativePath: 'Indexed/b.txt',
              size: 3,
              status: 'completed',
              percent: 100,
              loadedBytes: 3,
            },
          ]);

          return {
            ok: true,
            status: 'completed',
            totalBytes: runItems.reduce((sum, item) => sum + item.file.size, 0),
            durationMs: 15,
            avgSpeedMBs: 1,
            uploadedCount: runItems.length,
            failedItems: [],
            failures: [],
          };
        },
      });

      const jobId = manager.enqueueUpload({
        items: [fileA, fileB, fileC],
        sender: 'MacBook',
      });

      await waitFor(() => manager.getSnapshot().jobs.find((j) => j.id === jobId)?.status === 'partial');
      assert.strictEqual(
        untouchedRefBefore,
        untouchedRefAfter,
        'Expected indexed lookup to preserve object identity of untouched file entries'
      );

      manager.retryTransferFile(jobId, 'Indexed/b.txt');
      await waitFor(() => manager.getSnapshot().jobs.find((j) => j.id === jobId)?.status === 'completed');

      const finalJob = manager.getSnapshot().jobs.find((j) => j.id === jobId)!;
      assert.equal(finalJob.uploadedCount, 2);
      assert.equal(finalJob.failedCount, 0);
      assert.equal(finalJob.skippedCount, 1);
      assert.equal(finalJob.files?.[0].status, 'completed');
      assert.equal(finalJob.files?.[1].status, 'completed');
      assert.equal(finalJob.files?.[2].status, 'skipped');
      manager.destroy();
    });

    it('handles catch-path manual and offline pauses identically to try-path pauses without clearing caches', async () => {
      const listeners = new Map<string, Set<() => void>>();
      (globalThis as any).window.addEventListener = (evt: string, fn: () => void) => {
        if (!listeners.has(evt)) listeners.set(evt, new Set());
        listeners.get(evt)!.add(fn);
      };
      (globalThis as any).window.removeEventListener = (evt: string, fn: () => void) => {
        listeners.get(evt)?.delete(fn);
      };
      const fireWindowEvent = (evt: string) => {
        for (const fn of listeners.get(evt) || []) fn();
      };

      const toasts: Array<{ message: string; type?: string }> = [];
      const trackerEvents: string[] = [];
      const seenCaches: Array<Map<string, string>> = [];

      const manager = managerMod.createTransferManager({
        uploadFn: async (_items, _sender, _onProgress, options) => {
          if (options?.digestCache) {
            options.digestCache.set('catch-pause.bin', 'digest-1');
            seenCaches.push(options.digestCache);
          }
          return await new Promise((_resolve, reject) => {
            options?.signal?.addEventListener(
              'abort',
              () => reject(new Error('Upload aborted')),
              { once: true }
            );
          });
        },
        callbacks: {
          onToast: (message, type) => {
            toasts.push({ message, type });
          },
          createProgressTracker: () => ({
            start: () => trackerEvents.push('start'),
            update: () => {},
            complete: (msg) => trackerEvents.push(`complete:${msg}`),
            fail: (msg) => trackerEvents.push(`fail:${msg}`),
          }),
        },
      });

      const bigFile = new File([new Uint8Array(1024)], 'catch-pause.bin');
      Object.defineProperty(bigFile, 'size', { value: 20 * 1024 * 1024 });

      // 1. Manual pause throwing into catch path
      const manualJobId = manager.enqueueUpload({
        items: [{ file: bigFile, relativePath: 'catch-pause.bin' }],
        sender: 'MacBook',
      });
      await waitFor(() => seenCaches.length === 1);
      manager.pauseTransfer(manualJobId);
      await waitFor(() => toasts.some((t) => t.message === 'Paused catch-pause.bin'));

      const manualJob = manager.getSnapshot().jobs.find((j) => j.id === manualJobId)!;
      assert.equal(manualJob.status, 'paused');
      assert.equal(manualJob.pausedReason, 'manual');
      assert.equal(manualJob.canRetry, false);
      assert.equal(manualJob.error, undefined);
      assert.equal(manualJob.speedMBs, undefined);
      assert.equal(manualJob.etaSecs, undefined);
      assert.equal(seenCaches[0].size, 1, 'catch-path pause must preserve digestCache');
      assert.equal(trackerEvents.some((e) => e.startsWith('fail:')), false);

      // 2. Offline auto-pause throwing into catch path
      const offlineFile = new File([new Uint8Array(1024)], 'offline-pause.bin');
      Object.defineProperty(offlineFile, 'size', { value: 20 * 1024 * 1024 });
      const offlineJobId = manager.enqueueUpload({
        items: [{ file: offlineFile, relativePath: 'offline-pause.bin' }],
        sender: 'MacBook',
      });
      await waitFor(() => seenCaches.length === 2);
      fireWindowEvent('offline');
      await waitFor(() =>
        toasts.some((t) => t.message === 'Connection lost: paused offline-pause.bin' && t.type === 'info')
      );

      const offlineJob = manager.getSnapshot().jobs.find((j) => j.id === offlineJobId)!;
      assert.equal(offlineJob.status, 'paused');
      assert.equal(offlineJob.pausedReason, 'offline');
      assert.equal(offlineJob.canRetry, false);
      assert.equal(seenCaches[1].size, 1, 'catch-path offline pause must preserve digestCache');
      assert.equal(trackerEvents.some((e) => e.startsWith('fail:')), false);

      manager.destroy();
    });

    it('clears runtime caches on catch-path abort while retaining E2EE passphrase and retry metadata', async () => {
      const toasts: Array<{ message: string; type?: string }> = [];
      const trackerFails: string[] = [];
      let attempt = 0;
      let firstPreparedCache: Map<string, unknown> | undefined;
      let firstAbenc2Cache: Map<string, unknown> | undefined;
      let firstDigestCache: Map<string, string> | undefined;
      let retryPassphrase: string | undefined;

      const manager = managerMod.createTransferManager({
        uploadFn: async (_items, _sender, _onProgress, options) => {
          attempt++;
          if (attempt === 1) {
            options?.onChunkedFileId?.('chunk_catch_abort_1');
            firstPreparedCache = options?.preparedFilesCache;
            firstAbenc2Cache = options?.abenc2SessionCache;
            firstDigestCache = options?.digestCache;
            options?.preparedFilesCache?.set('secret-abort.bin', {
              file: new File(['enc'], 'secret-abort.bin.abenc'),
              relativePath: 'secret-abort.bin.abenc',
            });
            options?.abenc2SessionCache?.set('secret-abort.bin', { session: 'cached' } as any);
            options?.digestCache?.set('secret-abort.bin', 'sha256-cached');
            return await new Promise((_resolve, reject) => {
              options?.signal?.addEventListener(
                'abort',
                () => reject(new Error('Cancelled by user')),
                { once: true }
              );
            });
          }

          retryPassphrase = options?.e2ee?.passphrase;
          return {
            ok: true,
            status: 'completed',
            durationMs: 120,
            totalBytes: 20 * 1024 * 1024,
            avgSpeedMBs: 15,
            uploadedCount: 1,
            failedItems: [],
            failures: [],
          };
        },
        callbacks: {
          onToast: (message, type) => {
            toasts.push({ message, type });
          },
          createProgressTracker: () => ({
            start: () => {},
            update: () => {},
            complete: () => {},
            fail: (msg) => trackerFails.push(msg),
          }),
        },
      });

      const bigSecret = new File([new Uint8Array(1024)], 'secret-abort.bin');
      Object.defineProperty(bigSecret, 'size', { value: 20 * 1024 * 1024 });

      const jobId = manager.enqueueUpload({
        items: [{ file: bigSecret, relativePath: 'secret-abort.bin' }],
        sender: 'MacBook',
        options: {
          e2ee: {
            passphrase: 'keep-me-for-retry',
            encryptFile: async (file) => file,
          },
        },
      });

      await waitFor(() => Boolean(firstDigestCache && firstDigestCache.size === 1));
      assert.equal(firstPreparedCache?.size, 1);
      assert.equal(firstAbenc2Cache?.size, 1);

      manager.cancelTransfer(jobId);
      await waitFor(() => manager.getSnapshot().jobs.find((j) => j.id === jobId)?.status === 'cancelled');

      const cancelledJob = manager.getSnapshot().jobs.find((j) => j.id === jobId)!;
      assert.equal(cancelledJob.canRetry, true);
      assert.equal(cancelledJob.pausedReason, undefined);
      assert.equal(firstPreparedCache?.size, 0, 'catch-path abort must clear preparedFilesCache');
      assert.equal(firstAbenc2Cache?.size, 0, 'catch-path abort must clear abenc2SessionCache');
      assert.equal(firstDigestCache?.size, 0, 'catch-path abort must clear digestCache');
      assert.deepEqual(trackerFails, ['Cancelled secret-abort.bin']);
      assert.ok(toasts.some((t) => t.message === 'Upload cancelled: secret-abort.bin' && t.type === 'info'));

      // Retrying after catch-path cancel must still have intact retry metadata & E2EE passphrase
      manager.retryTransfer(jobId);
      await waitFor(() => manager.getSnapshot().jobs.find((j) => j.id === jobId)?.status === 'completed');
      assert.equal(retryPassphrase, 'keep-me-for-retry');

      manager.destroy();
    });

    it('keeps callback order, toast formatting, and cleanup parity across reconciled and fallback completion branches', async () => {
      const runCompletionScenario = async (clearFilesBeforeReturn: boolean) => {
        const events: string[] = [];
        let capturedDigestCache: Map<string, string> | undefined;
        let activeJobId = '';

        const manager = managerMod.createTransferManager({
          uploadFn: async (runItems, _sender, _onProgress, options) => {
            await Promise.resolve();
            capturedDigestCache = options?.digestCache;
            capturedDigestCache?.set('parity.txt', 'digest-value');
            if (clearFilesBeforeReturn) {
              const live = manager.getSnapshot().jobs.find((j) => j.id === activeJobId);
              assert.ok(live, 'Expected active job in snapshot before simulating missing files');
              delete live.files;
            }
            return {
              ok: true,
              status: 'completed',
              durationMs: 2000,
              totalBytes: runItems[0].file.size,
              avgSpeedMBs: 12.5,
              uploadedCount: 1,
              failedItems: [],
              failures: [],
            };
          },
          callbacks: {
            onUploadComplete: ({ job, result, items, targetIds }) => {
              events.push(
                `onUploadComplete:${job.status}:${job.loadedBytes}/${job.totalBytes}:${result.uploadedCount}:${items.length}:${targetIds.join(',')}`
              );
            },
            createProgressTracker: () => ({
              start: () => {},
              update: () => {},
              complete: (msg) => events.push(`tracker.complete:${msg}`),
              fail: (msg) => events.push(`tracker.fail:${msg}`),
            }),
            onToast: (msg, type) => {
              events.push(`onToast:${type}:${msg}`);
            },
          },
        });

        const file = new File([new Uint8Array(2048)], 'parity.txt');
        activeJobId = manager.enqueueUpload({
          items: [{ file, relativePath: 'parity.txt' }],
          sender: 'MacBook',
          targetIds: ['peer-1', 'peer-2'],
        });

        await waitFor(() => manager.getSnapshot().jobs.find((j) => j.id === activeJobId)?.status === 'completed');
        const completedJob = manager.getSnapshot().jobs.find((j) => j.id === activeJobId)!;
        const cacheSizeAfter = capturedDigestCache?.size ?? -1;
        manager.destroy();
        return { events, completedJob, cacheSizeAfter };
      };

      const reconciled = await runCompletionScenario(false);
      const fallback = await runCompletionScenario(true);

      const expectedMessage = 'Beamed parity.txt privately to 2 peers (2 KB) in 2.00s · 12.5 MB/s';
      const expectedEvents = [
        'onUploadComplete:completed:2048/2048:1:1:peer-1,peer-2',
        `tracker.complete:${expectedMessage}`,
        `onToast:success:${expectedMessage}`,
      ];

      assert.deepEqual(reconciled.events, expectedEvents);
      assert.deepEqual(fallback.events, expectedEvents);
      assert.equal(reconciled.cacheSizeAfter, 0, 'Reconciled completion must clear sensitive caches');
      assert.equal(fallback.cacheSizeAfter, 0, 'Fallback completion must clear sensitive caches');
      assert.equal(reconciled.completedJob.percent, 100);
      assert.equal(fallback.completedJob.percent, 100);
      assert.equal(reconciled.completedJob.currentFileName, 'Complete');
      assert.equal(fallback.completedJob.currentFileName, 'Complete');
      assert.equal(reconciled.completedJob.etaSecs, 0);
      assert.equal(fallback.completedJob.etaSecs, 0);
      assert.equal(reconciled.completedJob.canRetry, false);
      assert.equal(fallback.completedJob.canRetry, false);
      assert.equal(reconciled.completedJob.files?.length, 1);
      assert.equal(fallback.completedJob.files, undefined);
    });

    it('auto-pauses active upload on screen lock network error and auto-resumes on return', async () => {
      const docListeners = new Map<string, Set<() => void>>();
      const pauseCalls: string[] = [];
      let visibilityState: 'visible' | 'hidden' = 'visible';

      (globalThis as any).document = {
        ...(globalThis as any).document,
        get visibilityState() {
          return visibilityState;
        },
        addEventListener(type: string, listener: () => void) {
          if (!docListeners.has(type)) docListeners.set(type, new Set());
          docListeners.get(type)!.add(listener);
        },
        removeEventListener(type: string, listener: () => void) {
          docListeners.get(type)?.delete(listener);
        },
      };
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes('/api/upload-parallel/') && url.endsWith('/pause')) {
          pauseCalls.push(url);
        }
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }) as typeof fetch;

      const emitVisibility = (next: 'visible' | 'hidden') => {
        visibilityState = next;
        for (const fn of docListeners.get('visibilitychange') ?? []) fn();
      };

      const bigFile = new File([new Uint8Array(uploadMod.LARGE_FILE_THRESHOLD)], 'movie.mp4', {
        type: 'video/mp4',
      });
      const item = { file: bigFile, relativePath: 'Trip/movie.mp4' };
      let calls = 0;
      let releaseFirstCall!: () => void;

      const manager = managerMod.createTransferManager({
        uploadFn: async (runItems, _sender, onProgress, options) => {
          calls += 1;
          options?.onChunkedFileId?.('chunk_lock_test_1');
          if (calls === 1) {
            onProgress?.({
              fileIndex: 1,
              totalFiles: 1,
              currentFileName: 'movie.mp4',
              percent: 40,
              loadedBytes: 40,
              totalBytes: bigFile.size,
              speedMBs: 10,
              elapsedSecs: 1,
              etaSecs: 2,
            });
            await new Promise<void>((resolve) => {
              releaseFirstCall = resolve;
            });
            throw new Error('Load failed');
          }
          assert.equal(runItems.length, 1);
          return {
            ok: true,
            status: 'completed',
            totalBytes: bigFile.size,
            durationMs: 100,
            avgSpeedMBs: 12,
            uploadedCount: 1,
            failedItems: [],
            failures: [],
          };
        },
      });

      const jobId = manager.enqueueUpload({
        items: [item],
        sender: 'iPhone',
      });

      await waitFor(() => calls === 1 && typeof releaseFirstCall === 'function');
      // Simulate screen lock: tab goes hidden, server receives pause TTL ping, then socket throws.
      emitVisibility('hidden');
      await delay(5);
      assert.ok(pauseCalls.some((u) => u.includes('chunk_lock_test_1/pause')));

      releaseFirstCall();
      await waitFor(() => manager.getSnapshot().jobs.find((j) => j.id === jobId)?.status === 'paused');
      const pausedJob = manager.getSnapshot().jobs.find((j) => j.id === jobId)!;
      assert.equal(pausedJob.pausedReason, 'background');
      assert.equal(pausedJob.canRetry, false);

      // Unlocking the phone auto-resumes the paused upload without user action.
      emitVisibility('visible');
      await waitFor(() => manager.getSnapshot().jobs.find((j) => j.id === jobId)?.status === 'completed');
      assert.equal(calls, 2);

      // Verify destroy cleans up visibility listener.
      manager.destroy();
      assert.equal(docListeners.get('visibilitychange')?.size ?? 0, 0);
    });

    it('caps background auto-resumes without progress and skips non-transient rejections', async () => {
      const docListeners = new Map<string, Set<() => void>>();
      let visibilityState: 'visible' | 'hidden' = 'visible';

      (globalThis as any).document = {
        ...(globalThis as any).document,
        get visibilityState() {
          return visibilityState;
        },
        addEventListener(type: string, listener: () => void) {
          if (!docListeners.has(type)) docListeners.set(type, new Set());
          docListeners.get(type)!.add(listener);
        },
        removeEventListener(type: string, listener: () => void) {
          docListeners.get(type)?.delete(listener);
        },
      };
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ success: true }), { status: 200 })) as typeof fetch;

      const emitVisibility = (next: 'visible' | 'hidden') => {
        visibilityState = next;
        for (const fn of docListeners.get('visibilitychange') ?? []) fn();
      };

      const bigFile = new File([new Uint8Array(uploadMod.LARGE_FILE_THRESHOLD)], 'clip.mov', {
        type: 'video/quicktime',
      });
      let calls = 0;
      let shouldThrowForbidden = false;
      let failAttempt: (() => void) | null = null;

      const manager = managerMod.createTransferManager({
        uploadFn: async () => {
          calls += 1;
          await new Promise<void>((resolve) => {
            failAttempt = resolve;
          });
          throw new Error(shouldThrowForbidden ? 'Forbidden: connection refused by policy' : 'Network error during chunk upload');
        },
      });

      const jobId = manager.enqueueUpload({
        items: [{ file: bigFile, relativePath: 'clip.mov' }],
        sender: 'iPhone',
      });

      // Trigger 5 background auto-pauses + resumes without byte progress; 6th failure stays failed.
      for (let i = 1; i <= 5; i++) {
        await waitFor(() => calls === i && failAttempt !== null);
        emitVisibility('hidden');
        const trigger = failAttempt!;
        failAttempt = null;
        trigger();
        await waitFor(() => manager.getSnapshot().jobs.find((j) => j.id === jobId)?.status === 'paused');
        assert.equal(manager.getSnapshot().jobs.find((j) => j.id === jobId)?.pausedReason, 'background');
        emitVisibility('visible');
      }
      await waitFor(() => calls === 6 && failAttempt !== null);
      emitVisibility('hidden');
      const finalTrigger = failAttempt!;
      failAttempt = null;
      finalTrigger();
      await waitFor(() => manager.getSnapshot().jobs.find((j) => j.id === jobId)?.status === 'failed');
      assert.equal(calls, 6);

      // Non-transient Forbidden error must fail immediately even while hidden.
      shouldThrowForbidden = true;
      visibilityState = 'visible';
      const jobId2 = manager.enqueueUpload({
        items: [{ file: bigFile, relativePath: 'clip2.mov' }],
        sender: 'iPhone',
      });
      await waitFor(() => calls === 7 && failAttempt !== null);
      emitVisibility('hidden');
      const forbiddenTrigger = failAttempt!;
      failAttempt = null;
      forbiddenTrigger();
      await waitFor(() => manager.getSnapshot().jobs.find((j) => j.id === jobId2)?.status === 'failed');

      // Manual pause must NOT auto-resume on visibilitychange -> visible.
      const jobId3 = manager.enqueueUpload({
        items: [{ file: bigFile, relativePath: 'clip3.mov' }],
        sender: 'iPhone',
      });
      await waitFor(() => calls === 8 && failAttempt !== null);
      manager.pauseTransfer(jobId3);
      const manualTrigger = failAttempt!;
      failAttempt = null;
      manualTrigger();
      await waitFor(() => manager.getSnapshot().jobs.find((j) => j.id === jobId3)?.pausedReason === 'manual');
      emitVisibility('visible');
      await delay(30);
      assert.equal(manager.getSnapshot().jobs.find((j) => j.id === jobId3)?.status, 'paused');
      assert.equal(manager.getSnapshot().jobs.find((j) => j.id === jobId3)?.pausedReason, 'manual');

      manager.destroy();
    });
  });
});
