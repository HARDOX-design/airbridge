import assert from 'node:assert/strict';
import { after, afterEach, before, describe, it } from 'node:test';
import { createServer, type ViteDevServer } from 'vite';

describe('guestShareUpload staging, progress, and XHR abort', () => {
  let vite: ViteDevServer;
  let guestMod: typeof import('../src/utils/guestShareUpload.ts');
  const originalXHR = (globalThis as unknown as { XMLHttpRequest?: unknown }).XMLHttpRequest;

  before(async () => {
    vite = await createServer({
      root: process.cwd(),
      server: { middlewareMode: true },
      appType: 'custom',
      logLevel: 'error',
    });
    guestMod = (await vite.ssrLoadModule('/src/utils/guestShareUpload.ts')) as typeof import('../src/utils/guestShareUpload.ts');
  });

  after(async () => {
    await vite.close();
  });

  afterEach(() => {
    (globalThis as unknown as { XMLHttpRequest?: unknown }).XMLHttpRequest = originalXHR;
  });

  const makeItem = (relativePath: string, size = 1024) => {
    const name = relativePath.split('/').pop() || relativePath;
    const file = new File([new Uint8Array(size)], name, { type: 'application/octet-stream' });
    return { file, relativePath };
  };

  it('filters hidden dot-prefixed files while preserving nested folder paths', () => {
    const incoming = [
      makeItem('Design-Assets/hero-banner.png', 2048),
      makeItem('Design-Assets/.DS_Store', 128),
      makeItem('Design-Assets/specs/brief.pdf', 4096),
      makeItem('Design-Assets/.git/config', 256),
      makeItem('.env', 64),
    ];

    const result = guestMod.stageGuestUploadFiles([], incoming);
    assert.equal(result.limitExceeded, false);
    assert.equal(result.addedCount, 2);
    assert.equal(result.skippedHiddenCount, 3);
    assert.deepEqual(
      result.nextFiles.map((i) => i.relativePath),
      ['Design-Assets/hero-banner.png', 'Design-Assets/specs/brief.pdf']
    );
  });

  it('handles selections containing only hidden files cleanly', () => {
    const existing = [makeItem('notes.txt', 100)];
    const result = guestMod.stageGuestUploadFiles(existing, [makeItem('.DS_Store', 10), makeItem('.git/HEAD', 10)]);
    assert.equal(result.limitExceeded, false);
    assert.equal(result.addedCount, 0);
    assert.equal(result.skippedHiddenCount, 2);
    assert.equal(result.nextFiles.length, 1);
    assert.equal(result.nextFiles[0].relativePath, 'notes.txt');
  });

  it('enforces the 200-file single-batch limit client-side across single and cumulative selections', () => {
    const batch150 = Array.from({ length: 150 }, (_, i) => makeItem(`folder/file-${i}.txt`, 10));
    const first = guestMod.stageGuestUploadFiles([], batch150);
    assert.equal(first.limitExceeded, false);
    assert.equal(first.nextFiles.length, 150);

    // Adding 51 more visible files (+ 2 hidden files) exceeds 200 -> rejected without mutating existing list
    const batch51PlusHidden = [
      ...Array.from({ length: 51 }, (_, i) => makeItem(`folder/extra-${i}.txt`, 10)),
      makeItem('folder/.DS_Store', 10),
      makeItem('.env', 10),
    ];
    const second = guestMod.stageGuestUploadFiles(first.nextFiles, batch51PlusHidden);
    assert.equal(second.limitExceeded, true);
    assert.equal(second.attemptedTotal, 201);
    assert.equal(second.skippedHiddenCount, 2);
    assert.equal(second.addedCount, 0);
    assert.equal(second.nextFiles.length, 150);

    // Exactly 50 more visible files succeeds (total 200)
    const batch50 = Array.from({ length: 50 }, (_, i) => makeItem(`folder/ok-${i}.txt`, 10));
    const third = guestMod.stageGuestUploadFiles(first.nextFiles, batch50);
    assert.equal(third.limitExceeded, false);
    assert.equal(third.nextFiles.length, 200);
  });

  it('computes percentage, speed, and remaining time accurately', () => {
    // Before 100ms elapsed, speed/ETA remain null to avoid noisy spikes
    const early = guestMod.computeGuestUploadProgress(500, 1000, 50);
    assert.equal(early.percent, 50);
    assert.equal(early.speedBytesPerSec, null);
    assert.equal(early.remainingSeconds, null);

    // 5 MB loaded out of 10 MB in 500ms => 10 MB/s, 0.5s remaining
    const mid = guestMod.computeGuestUploadProgress(5_000_000, 10_000_000, 500);
    assert.equal(mid.percent, 50);
    assert.equal(mid.speedBytesPerSec, 10_000_000);
    assert.equal(mid.remainingSeconds, 0.5);
    assert.equal(guestMod.formatGuestUploadEta(mid.remainingSeconds), '<1s left');

    assert.equal(guestMod.formatGuestUploadEta(3.2), '4s left');
    assert.equal(guestMod.formatGuestUploadEta(72), '1m 12s left');
    assert.equal(guestMod.formatGuestUploadEta(120), '2m left');
    assert.equal(guestMod.formatGuestUploadEta(3660), '1h 1m left');
  });

  it('sends paths before files in FormData, forwards auth headers, emits progress, and resolves uploadedCount', async () => {
    const capturedHeaders: Record<string, string> = {};
    let capturedMethod = '';
    let capturedUrl = '';
    let capturedFormKeys: string[] = [];
    let capturedPaths: string[] = [];
    let mockNow = 1000;

    class MockXHR {
      status = 0;
      responseText = '';
      upload: { onprogress: ((e: { lengthComputable: boolean; loaded: number; total: number }) => void) | null } = {
        onprogress: null,
      };
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;

      open(method: string, url: string) {
        capturedMethod = method;
        capturedUrl = url;
      }

      setRequestHeader(key: string, value: string) {
        capturedHeaders[key.toLowerCase()] = value;
      }

      send(body: FormData) {
        capturedFormKeys = [];
        for (const [k] of body.entries()) {
          capturedFormKeys.push(k);
        }
        capturedPaths = JSON.parse(String(body.get('paths') || '[]')) as string[];

        mockNow = 2000;
        this.upload.onprogress?.({ lengthComputable: true, loaded: 500, total: 1000 });
        mockNow = 3000;
        this.upload.onprogress?.({ lengthComputable: true, loaded: 1000, total: 1000 });

        this.status = 200;
        this.responseText = JSON.stringify({ uploadedCount: 2 });
        this.onload?.();
      }

      abort() {
        this.onabort?.();
      }
    }

    (globalThis as unknown as { XMLHttpRequest: unknown }).XMLHttpRequest = MockXHR;

    const progressEvents: Array<import('../src/utils/guestShareUpload.ts').GuestUploadProgress> = [];
    const items = [makeItem('Design-Assets/hero.png', 400), makeItem('Design-Assets/specs/brief.pdf', 600)];

    const handle = guestMod.uploadGuestFilesXhr({
      url: '/api/share/tok-123/upload',
      items,
      accessToken: 'acc-1',
      approvalToken: 'appr-1',
      onProgress: (p) => progressEvents.push(p),
      now: () => mockNow,
    });

    const outcome = await handle.promise;
    assert.deepEqual(outcome, { status: 'ok', uploadedCount: 2 });
    assert.equal(capturedMethod, 'POST');
    assert.equal(capturedUrl, '/api/share/tok-123/upload');
    assert.equal(capturedHeaders['x-airbridge-share-access'], 'acc-1');
    assert.equal(capturedHeaders['x-airbridge-share-approval'], 'appr-1');
    assert.equal(capturedFormKeys[0], 'paths', 'paths field must precede files for multer shareDropStorage');
    assert.equal(capturedFormKeys[1], 'mtimes', 'mtimes field must precede files for streaming parsers');
    assert.deepEqual(capturedFormKeys.slice(2), ['files', 'files']);
    assert.deepEqual(capturedPaths, ['Design-Assets/hero.png', 'Design-Assets/specs/brief.pdf']);
    assert.equal(progressEvents.length, 2);
    assert.equal(progressEvents[0].percent, 50);
    assert.equal(progressEvents[0].speedBytesPerSec, 500);
    assert.equal(progressEvents[0].remainingSeconds, 1);
    assert.equal(progressEvents[1].percent, 100);
    assert.equal(progressEvents[1].remainingSeconds, 0);
  });

  it('aborts active XHR immediately and resolves aborted outcome', async () => {
    let abortCalled = false;

    class HangingMockXHR {
      status = 0;
      responseText = '';
      upload: { onprogress: ((e: { lengthComputable: boolean; loaded: number; total: number }) => void) | null } = {
        onprogress: null,
      };
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;

      open() {}
      setRequestHeader() {}
      send() {
        // Leave in flight until aborted
      }
      abort() {
        abortCalled = true;
        this.onabort?.();
      }
    }

    (globalThis as unknown as { XMLHttpRequest: unknown }).XMLHttpRequest = HangingMockXHR;

    const handle = guestMod.uploadGuestFilesXhr({
      url: '/api/share/tok-abort/upload',
      items: [makeItem('video.mp4', 1024)],
    });

    handle.abort();
    const outcome = await handle.promise;
    assert.equal(abortCalled, true);
    assert.deepEqual(outcome, { status: 'aborted' });
  });

  it('maps 410/404 responses to gone outcome and other HTTP errors to error outcome', async () => {
    class GoneMockXHR {
      status = 410;
      responseText = JSON.stringify({ status: 'revoked', error: 'This share link has been revoked' });
      upload = { onprogress: null };
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;

      open() {}
      setRequestHeader() {}
      send() {
        this.onload?.();
      }
      abort() {}
    }

    (globalThis as unknown as { XMLHttpRequest: unknown }).XMLHttpRequest = GoneMockXHR;

    const goneOutcome = await guestMod.uploadGuestFilesXhr({
      url: '/api/share/tok-gone/upload',
      items: [makeItem('doc.pdf', 100)],
    }).promise;

    assert.deepEqual(goneOutcome, {
      status: 'gone',
      errorStatus: 'revoked',
      message: 'This share link has been revoked',
    });

    class ErrorMockXHR {
      status = 403;
      responseText = JSON.stringify({ error: 'Host approval required before uploading' });
      upload = { onprogress: null };
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;

      open() {}
      setRequestHeader() {}
      send() {
        this.onload?.();
      }
      abort() {}
    }

    (globalThis as unknown as { XMLHttpRequest: unknown }).XMLHttpRequest = ErrorMockXHR;

    const errOutcome = await guestMod.uploadGuestFilesXhr({
      url: '/api/share/tok-err/upload',
      items: [makeItem('doc.pdf', 100)],
    }).promise;

    assert.deepEqual(errOutcome, {
      status: 'error',
      message: 'Host approval required before uploading',
    });
  });

  it('summarizes folder counts and common root folder for staged selections', () => {
    const singleRoot = guestMod.summarizeGuestUploadSelection([
      makeItem('Design-Assets/hero-banner.png', 400),
      makeItem('Design-Assets/specs/brief.pdf', 600),
      makeItem('Design-Assets/notes.txt', 200),
    ]);
    assert.equal(singleRoot.fileCount, 3);
    assert.equal(singleRoot.folderCount, 2);
    assert.equal(singleRoot.commonRootFolder, 'Design-Assets');
    assert.equal(singleRoot.totalBytes, 1200);

    const mixed = guestMod.summarizeGuestUploadSelection([
      makeItem('Design-Assets/hero-banner.png', 400),
      makeItem('readme.txt', 100),
    ]);
    assert.equal(mixed.fileCount, 2);
    assert.equal(mixed.folderCount, 1);
    assert.equal(mixed.commonRootFolder, null);
    assert.equal(mixed.totalBytes, 500);
  });

  it('allows staging more than 200 files when maxFiles is Infinity for multi-use links', () => {
    const items = Array.from({ length: 250 }, (_, i) => makeItem(`Photos/img-${i}.jpg`, 100));
    const result = guestMod.stageGuestUploadFiles([], items, Number.POSITIVE_INFINITY);
    assert.equal(result.limitExceeded, false);
    assert.equal(result.addedCount, 250);
    assert.equal(result.nextFiles.length, 250);
  });

  it('chunks 250 files into 200-file batches with unified progress, per-item statuses, and auth headers on every batch', async () => {
    const requests: Array<{
      headers: Record<string, string>;
      paths: string[];
      fileCount: number;
    }> = [];
    let mockNow = 1000;

    class BatchMockXHR {
      status = 0;
      responseText = '';
      headers: Record<string, string> = {};
      upload: { onprogress: ((e: { lengthComputable: boolean; loaded: number; total: number }) => void) | null } = {
        onprogress: null,
      };
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;

      open() {}
      setRequestHeader(key: string, value: string) {
        this.headers[key.toLowerCase()] = value;
      }
      send(body: FormData) {
        const paths = JSON.parse(String(body.get('paths') || '[]')) as string[];
        const files = body.getAll('files');
        requests.push({ headers: { ...this.headers }, paths, fileCount: files.length });

        const batchTotal = files.length * 100;
        mockNow += 500;
        this.upload.onprogress?.({ lengthComputable: true, loaded: batchTotal / 2, total: batchTotal });
        mockNow += 500;
        this.upload.onprogress?.({ lengthComputable: true, loaded: batchTotal, total: batchTotal });

        this.status = 201;
        this.responseText = JSON.stringify({ uploadedCount: files.length });
        this.onload?.();
      }
      abort() {
        this.onabort?.();
      }
    }

    (globalThis as unknown as { XMLHttpRequest: unknown }).XMLHttpRequest = BatchMockXHR;

    const items = Array.from({ length: 250 }, (_, i) => makeItem(`Photos/batch-${Math.floor(i / 200)}/img-${i}.jpg`, 100));
    const progressLog: Array<import('../src/utils/guestShareUpload.ts').GuestUploadProgress> = [];
    const statusSnapshots: Array<import('../src/utils/guestShareUpload.ts').GuestUploadItemStatus[]> = [];

    const handle = guestMod.uploadGuestFilesBatchedXhr({
      url: '/api/share/tok-multi/upload',
      items,
      accessToken: 'pin-token-1',
      approvalToken: 'appr-token-1',
      onProgress: (p) => progressLog.push(p),
      onItemStatuses: (s) => statusSnapshots.push([...s]),
      now: () => mockNow,
    });

    const outcome = await handle.promise;
    assert.deepEqual(outcome, { status: 'ok', uploadedCount: 250 });
    assert.equal(requests.length, 2, '250 files should split into 2 batches (200 + 50)');
    assert.equal(requests[0].fileCount, 200);
    assert.equal(requests[1].fileCount, 50);
    assert.equal(requests[0].headers['x-airbridge-share-access'], 'pin-token-1');
    assert.equal(requests[1].headers['x-airbridge-share-access'], 'pin-token-1');
    assert.equal(requests[0].headers['x-airbridge-share-approval'], 'appr-token-1');
    assert.equal(requests[1].headers['x-airbridge-share-approval'], 'appr-token-1');
    assert.equal(requests[0].paths[0], 'Photos/batch-0/img-0.jpg');
    assert.equal(requests[1].paths[0], 'Photos/batch-1/img-200.jpg');

    // Unified progress spans all 25,000 bytes continuously
    assert.ok(progressLog.length >= 4);
    assert.equal(progressLog[0].total, 25000);
    assert.equal(progressLog[0].loaded, 10000);
    assert.equal(progressLog[0].percent, 40);
    assert.equal(progressLog[progressLog.length - 1].loaded, 25000);
    assert.equal(progressLog[progressLog.length - 1].percent, 100);

    // Final snapshot marks all 250 items completed
    const lastStatuses = statusSnapshots[statusSnapshots.length - 1];
    assert.equal(lastStatuses.length, 250);
    assert.ok(lastStatuses.every((s) => s === 'completed'));
  });

  it('aborts the active batch and stops remaining batches when canceled mid-transfer', async () => {
    let startedRequests = 0;
    let abortCalled = false;

    class CancelBatchMockXHR {
      status = 0;
      responseText = '';
      upload = { onprogress: null };
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;

      open() {}
      setRequestHeader() {}
      send() {
        startedRequests += 1;
        // Stay in-flight on batch 1 until aborted
      }
      abort() {
        abortCalled = true;
        this.onabort?.();
      }
    }

    (globalThis as unknown as { XMLHttpRequest: unknown }).XMLHttpRequest = CancelBatchMockXHR;

    const items = Array.from({ length: 250 }, (_, i) => makeItem(`Archive/file-${i}.bin`, 100));
    const handle = guestMod.uploadGuestFilesBatchedXhr({
      url: '/api/share/tok-cancel/upload',
      items,
    });

    handle.abort();
    const outcome = await handle.promise;
    assert.equal(abortCalled, true);
    assert.equal(startedRequests, 1, 'remaining batches must not start after cancel');
    assert.equal(outcome.status, 'aborted');
  });
});
