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
    assert.deepEqual(capturedFormKeys.slice(1), ['files', 'files']);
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
});
