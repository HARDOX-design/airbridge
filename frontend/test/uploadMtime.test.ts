import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { createServer, type ViteDevServer } from 'vite';

function createFileWithLastModified(content: BlobPart[], name: string, lastModified: number): File {
  const file = new File(content, name);
  Object.defineProperty(file, 'lastModified', {
    value: lastModified,
    configurable: true,
  });
  return file;
}

describe('browser upload modification timestamp forwarding', () => {
  let vite: ViteDevServer;
  let uploadMod: typeof import('../src/utils/chunkedUpload.ts');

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
    uploadMod = (await vite.ssrLoadModule('/src/utils/chunkedUpload.ts')) as typeof import('../src/utils/chunkedUpload.ts');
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

  it('appends mtimes JSON aligned with paths before files parts in uploadBatch and sanitizes invalid timestamps', async () => {
    const capturedBatches: Array<{ keys: string[]; paths: string[]; mtimes: Array<number | null> }> = [];

    class RecordingBatchXHR {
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
        const keys = Array.from(body.keys());
        const paths = JSON.parse(String(body.get('paths') || '[]')) as string[];
        const mtimes = JSON.parse(String(body.get('mtimes') || '[]')) as Array<number | null>;
        capturedBatches.push({ keys, paths, mtimes });
        queueMicrotask(() => {
          this.status = 200;
          this.responseText = JSON.stringify({ success: true, files: paths });
          this.onload?.();
        });
      }
      abort() {
        this.onabort?.();
      }
    }
    (globalThis as any).XMLHttpRequest = RecordingBatchXHR;

    const validA = 1652872953000;
    const validB = 1610165106000;
    const fileA = createFileWithLastModified(['alpha'], 'photo.jpg', validA);
    const fileNeg = createFileWithLastModified(['neg'], 'neg.txt', -500);
    const fileNaN = createFileWithLastModified(['nan'], 'nan.txt', Number.NaN);
    const fileInf = createFileWithLastModified(['inf'], 'inf.txt', Number.POSITIVE_INFINITY);
    const fileB = createFileWithLastModified(['beta'], 'report.txt', validB);

    const result = await uploadMod.uploadFilesSmartly(
      [
        { file: fileA, relativePath: 'album/photo.jpg' },
        { file: fileNeg, relativePath: 'album/neg.txt' },
        { file: fileNaN, relativePath: 'album/nan.txt' },
        { file: fileInf, relativePath: 'album/inf.txt' },
        { file: fileB, relativePath: 'docs/report.txt' },
      ],
      'TestMac'
    );

    assert.equal(result.ok, true);
    assert.equal(capturedBatches.length, 1);
    const batch = capturedBatches[0];
    assert.deepEqual(batch.paths, [
      'album/photo.jpg',
      'album/neg.txt',
      'album/nan.txt',
      'album/inf.txt',
      'docs/report.txt',
    ]);
    assert.deepEqual(batch.mtimes, [validA, null, null, null, validB]);

    const mtimesIdx = batch.keys.indexOf('mtimes');
    const firstFileIdx = batch.keys.indexOf('files');
    assert.ok(mtimesIdx >= 0, 'mtimes field must be present');
    assert.ok(firstFileIdx > mtimesIdx, 'mtimes must be appended before files parts');
  });

  it('appends mtimeMs before chunk part in uploadOneChunk for valid lastModified and omits it when invalid', async () => {
    const capturedChunks: Array<{ keys: string[]; mtimeMs: FormDataEntryValue | null }> = [];

    class RecordingChunkXHR {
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
        const chunkIndex = Number(body.get('chunkIndex'));
        const totalChunks = Number(body.get('totalChunks'));
        const fileSize = Number(body.get('fileSize'));
        capturedChunks.push({
          keys: Array.from(body.keys()),
          mtimeMs: body.get('mtimeMs'),
        });
        queueMicrotask(() => {
          this.status = 200;
          this.responseText = JSON.stringify({
            success: true,
            completed: chunkIndex === totalChunks - 1,
            ...(chunkIndex === totalChunks - 1 ? { file: { size: fileSize } } : {}),
          });
          this.onload?.();
        });
      }
      abort() {
        this.onabort?.();
      }
    }
    (globalThis as any).XMLHttpRequest = RecordingChunkXHR;

    // 1. Valid lastModified on a 16 MB chunked upload
    const expectedMtime = 1598283045000;
    const largeBytes = new Uint8Array(16 * 1024 * 1024);
    const validLargeFile = createFileWithLastModified([largeBytes], 'backup.bin', expectedMtime);
    const resValid = await uploadMod.uploadFilesSmartly(
      [{ file: validLargeFile, relativePath: 'nested/backup.bin' }],
      'TestMac'
    );
    assert.equal(resValid.ok, true);
    assert.ok(capturedChunks.length >= 1);
    for (const chunk of capturedChunks) {
      assert.equal(chunk.mtimeMs, String(expectedMtime));
      const mtimeIdx = chunk.keys.indexOf('mtimeMs');
      const chunkIdx = chunk.keys.indexOf('chunk');
      assert.ok(mtimeIdx >= 0, 'mtimeMs must be present on chunk FormData');
      assert.ok(chunkIdx > mtimeIdx, 'mtimeMs must be appended before chunk part');
    }

    // 2. Negative/invalid lastModified omits mtimeMs and still succeeds
    capturedChunks.length = 0;
    const badLargeFile = createFileWithLastModified([largeBytes], 'bad-mtime.bin', -1);
    const resBad = await uploadMod.uploadFilesSmartly(
      [{ file: badLargeFile, relativePath: 'nested/bad-mtime.bin' }],
      'TestMac'
    );
    assert.equal(resBad.ok, true);
    assert.ok(capturedChunks.length >= 1);
    for (const chunk of capturedChunks) {
      assert.equal(chunk.mtimeMs, null, 'mtimeMs should be omitted when lastModified is negative');
    }
  });
});
