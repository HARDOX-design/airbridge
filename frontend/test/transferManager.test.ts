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
});
