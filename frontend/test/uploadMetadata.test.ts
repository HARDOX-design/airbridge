import assert from 'node:assert/strict';
import { after, afterEach, before, describe, it } from 'node:test';
import { createServer, type ViteDevServer } from 'vite';
import {
  MAX_VALID_MTIME_MS,
  buildBatchUploadFormData,
  buildChunkUploadFormData,
  getFileMtimeMs,
  sanitizeUploadMtimeMs,
} from '../src/utils/uploadMetadata.ts';
import {
  uploadChatAttachmentsWithPreflight,
  type ChatUploadXhrLike,
} from '../src/utils/chatAttachmentUpload.ts';

function makeFileWithMtime(name: string, size: number, lastModified: number): File {
  const file = new File([new Uint8Array(size)], name, {
    type: 'application/octet-stream',
    lastModified,
  });
  // Allow testing invalid lastModified values (e.g. negative, NaN, out-of-range)
  // that the File constructor would otherwise normalize.
  if (!Number.isFinite(lastModified) || lastModified < 0 || lastModified > MAX_VALID_MTIME_MS) {
    Object.defineProperty(file, 'lastModified', {
      value: lastModified,
      configurable: true,
    });
  }
  return file;
}

describe('uploadMetadata shared builder and sanitization', () => {
  it('sanitizes valid, boundary, and invalid timestamps consistently', () => {
    assert.equal(sanitizeUploadMtimeMs(0), 0);
    assert.equal(sanitizeUploadMtimeMs(1700000000000), 1700000000000);
    assert.equal(sanitizeUploadMtimeMs(' 1700000000000 '), 1700000000000);
    assert.equal(sanitizeUploadMtimeMs(MAX_VALID_MTIME_MS), MAX_VALID_MTIME_MS);

    assert.equal(sanitizeUploadMtimeMs(-1), null);
    assert.equal(sanitizeUploadMtimeMs(Number.NaN), null);
    assert.equal(sanitizeUploadMtimeMs(Number.POSITIVE_INFINITY), null);
    assert.equal(sanitizeUploadMtimeMs(Number.NEGATIVE_INFINITY), null);
    assert.equal(sanitizeUploadMtimeMs(MAX_VALID_MTIME_MS + 1), null);
    assert.equal(sanitizeUploadMtimeMs(''), null);
    assert.equal(sanitizeUploadMtimeMs('not-a-timestamp'), null);
    assert.equal(sanitizeUploadMtimeMs(null), null);
    assert.equal(sanitizeUploadMtimeMs(undefined), null);
    assert.equal(sanitizeUploadMtimeMs(true), null);
    assert.equal(sanitizeUploadMtimeMs(false), null);

    assert.equal(getFileMtimeMs(null), null);
    assert.equal(getFileMtimeMs(undefined), null);
    assert.equal(getFileMtimeMs(makeFileWithMtime('a.txt', 4, 1650000000000)), 1650000000000);
    assert.equal(getFileMtimeMs(makeFileWithMtime('bad.txt', 4, -500)), null);
  });

  it('orders batch FormData metadata before files and preserves mixed valid/invalid mtimes', () => {
    const validTs = 1652872953000;
    const f1 = makeFileWithMtime('photo.jpg', 12, validTs);
    const f2 = makeFileWithMtime('broken.txt', 8, -100);

    const formData = buildBatchUploadFormData({
      items: [
        { file: f1, relativePath: 'album/photo.jpg' },
        { file: f2, relativePath: 'album/broken.txt' },
      ],
      sender: 'Test Mac',
      expectedSha256s: ['aaa', 'bbb'],
      options: { recipients: ['dev-1'], maxDownloads: 3, expiresMinutes: 15 },
    });

    const entries = Array.from(formData.entries());
    const keys = entries.map(([k]) => k);
    const firstFileIdx = keys.indexOf('files');
    assert.ok(firstFileIdx > 0, 'files parts must follow metadata fields');
    for (const metaKey of ['paths', 'mtimes', 'expectedSha256s', 'sender', 'recipients', 'maxDownloads', 'expiresMinutes']) {
      const idx = keys.indexOf(metaKey);
      assert.ok(idx >= 0 && idx < firstFileIdx, `${metaKey} must appear before files`);
    }
    assert.deepEqual(JSON.parse(String(formData.get('paths'))), ['album/photo.jpg', 'album/broken.txt']);
    assert.deepEqual(JSON.parse(String(formData.get('mtimes'))), [validTs, null]);
  });

  it('omits mtimes when all batch files have invalid timestamps', () => {
    const f1 = makeFileWithMtime('a.txt', 4, Number.NaN);
    const f2 = makeFileWithMtime('b.txt', 4, MAX_VALID_MTIME_MS + 10);
    const formData = buildBatchUploadFormData({
      items: [
        { file: f1, relativePath: 'a.txt' },
        { file: f2, relativePath: 'b.txt' },
      ],
    });
    assert.equal(formData.get('mtimes'), null);
    assert.deepEqual(Array.from(formData.keys()), ['paths', 'files', 'files']);
  });

  it('orders chunk FormData metadata including mtimeMs before chunk blob', () => {
    const validTs = 1600000000000;
    const file = makeFileWithMtime('video.mp4', 32, validTs);
    const formData = buildChunkUploadFormData({
      fileId: 'file_1234',
      chunkIndex: 0,
      totalChunks: 2,
      chunkSize: 16,
      filename: 'video.mp4',
      relativePath: 'clips/video.mp4',
      sender: 'Host',
      fileSize: 32,
      chunkBlob: file.slice(0, 16),
      file,
      expectedSha256: 'deadbeef',
      options: { recipients: ['peer-a'] },
    });

    const keys = Array.from(formData.keys());
    assert.equal(keys[keys.length - 1], 'chunk', 'chunk part must be last');
    assert.equal(formData.get('mtimeMs'), String(validTs));
    assert.ok(keys.indexOf('mtimeMs') < keys.indexOf('chunk'));
  });

  it('omits mtimeMs on chunk FormData when timestamp is invalid', () => {
    const file = makeFileWithMtime('bad.bin', 16, -42);
    const formData = buildChunkUploadFormData({
      fileId: 'file_5678',
      chunkIndex: 0,
      totalChunks: 1,
      chunkSize: 16,
      filename: 'bad.bin',
      relativePath: 'bad.bin',
      sender: 'Host',
      fileSize: 16,
      chunkBlob: file.slice(0, 16),
      file,
    });
    assert.equal(formData.get('mtimeMs'), null);
    assert.equal(Array.from(formData.keys()).at(-1), 'chunk');
  });
});

describe('uploadMetadata caller parity across chat, guest share, batch, and chunked flows', () => {
  let vite: ViteDevServer;
  let guestMod: typeof import('../src/utils/guestShareUpload.ts');
  let chunkedMod: typeof import('../src/utils/chunkedUpload.ts');
  const originalXHR = (globalThis as unknown as { XMLHttpRequest?: unknown }).XMLHttpRequest;
  const originalFetch = globalThis.fetch;
  const originalWindow = (globalThis as unknown as { window?: unknown }).window;

  before(async () => {
    vite = await createServer({
      root: process.cwd(),
      server: { middlewareMode: true },
      appType: 'custom',
      logLevel: 'error',
    });
    guestMod = (await vite.ssrLoadModule('/src/utils/guestShareUpload.ts')) as typeof import('../src/utils/guestShareUpload.ts');
    chunkedMod = (await vite.ssrLoadModule('/src/utils/chunkedUpload.ts')) as typeof import('../src/utils/chunkedUpload.ts');
  });

  after(async () => {
    await vite.close();
  });

  afterEach(() => {
    (globalThis as unknown as { XMLHttpRequest?: unknown }).XMLHttpRequest = originalXHR;
    globalThis.fetch = originalFetch;
    if (originalWindow === undefined) {
      delete (globalThis as unknown as { window?: unknown }).window;
    } else {
      (globalThis as unknown as { window?: unknown }).window = originalWindow;
    }
  });

  it('sends paths and mtimes before files in chatAttachmentUpload', async () => {
    const ts = 1670000000000;
    const file = makeFileWithMtime('note.txt', 10, ts);
    let capturedKeys: string[] = [];
    let capturedMtimes: unknown = null;

    const fakeXhr: ChatUploadXhrLike = {
      upload: { onprogress: null },
      onload: null,
      onabort: null,
      onerror: null,
      ontimeout: null,
      status: 200,
      responseText: JSON.stringify({
        files: [{ name: 'note.txt', relativePath: 'note.txt', size: 10 }],
      }),
      open() {},
      setRequestHeader() {},
      send(body) {
        const fd = body as FormData;
        capturedKeys = Array.from(fd.keys());
        capturedMtimes = JSON.parse(String(fd.get('mtimes')));
        queueMicrotask(() => fakeXhr.onload?.());
      },
      abort() {},
    };

    const result = await uploadChatAttachmentsWithPreflight({
      items: [{ file, relativePath: 'chat/note.txt' }],
      sender: 'Alice',
      recipients: ['bob-1'],
      preflightUrl: '/api/upload-preflight',
      preflightStatusUrl: (id) => `/api/upload-preflight/${id}`,
      uploadUrl: '/api/upload',
      getAuthHeaders: () => ({}),
      fetchImpl: (async () =>
        new Response(JSON.stringify({ status: 'approved', transferToken: 'tok-1' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })) as typeof fetch,
      createXhr: () => fakeXhr,
    });

    assert.equal(result.status, 'uploaded');
    assert.ok(capturedKeys.indexOf('paths') < capturedKeys.indexOf('files'));
    assert.ok(capturedKeys.indexOf('mtimes') < capturedKeys.indexOf('files'));
    assert.deepEqual(capturedMtimes, [ts]);
  });

  it('sends paths and mtimes before files in guestShareUpload', async () => {
    const ts = 1660000000000;
    const file = makeFileWithMtime('trip.jpg', 64, ts);
    let capturedKeys: string[] = [];
    let capturedMtimes: unknown = null;

    class MockXHR {
      status = 200;
      responseText = JSON.stringify({ uploadedCount: 1 });
      upload = { onprogress: null as ((e: { lengthComputable: boolean; loaded: number; total: number }) => void) | null };
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      open() {}
      setRequestHeader() {}
      send(body: FormData) {
        capturedKeys = Array.from(body.keys());
        capturedMtimes = JSON.parse(String(body.get('mtimes')));
        this.onload?.();
      }
      abort() {}
    }
    (globalThis as unknown as { XMLHttpRequest: unknown }).XMLHttpRequest = MockXHR;

    const handle = guestMod.uploadGuestFilesXhr({
      url: '/api/share/guest-tok/upload',
      items: [{ file, relativePath: 'vacation/trip.jpg' }],
    });
    const outcome = await handle.promise;
    assert.deepEqual(outcome, { status: 'ok', uploadedCount: 1 });
    assert.deepEqual(capturedKeys, ['paths', 'mtimes', 'files']);
    assert.deepEqual(capturedMtimes, [ts]);
  });

  it('sends mtimes before files on batch uploads and mtimeMs before chunk on chunked uploads', async () => {
    const batchTs = 1640000000000;
    const chunkTs = 1630000000000;
    const capturedUploads: Array<{ endpoint: string; keys: string[]; mtimes: string | null; mtimeMs: string | null }> = [];
    (globalThis as unknown as { window: unknown }).window = {
      location: { origin: 'http://localhost:5050', protocol: 'http:', hostname: 'localhost', port: '5050' },
      addEventListener() {},
      removeEventListener() {},
    };

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/upload-preflight')) {
        return new Response(JSON.stringify({ status: 'approved', transferToken: 'pf-1' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ exists: false }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    class MockXHR {
      status = 200;
      responseText = JSON.stringify({ success: true, completed: true });
      timeout = 0;
      endpoint = '';
      upload = {
        onprogress: null as ((e: { lengthComputable: boolean; loaded: number; total: number }) => void) | null,
        addEventListener() {},
        removeEventListener() {},
      };
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      ontimeout: (() => void) | null = null;
      addEventListener() {}
      removeEventListener() {}
      open(_method: string, url: string) {
        this.endpoint = url;
      }
      setRequestHeader() {}
      getResponseHeader() {
        return null;
      }
      send(body: FormData) {
        capturedUploads.push({
          endpoint: this.endpoint,
          keys: Array.from(body.keys()),
          mtimes: body.get('mtimes') !== null ? String(body.get('mtimes')) : null,
          mtimeMs: body.get('mtimeMs') !== null ? String(body.get('mtimeMs')) : null,
        });
        queueMicrotask(() => this.onload?.());
      }
      abort() {}
    }
    (globalThis as unknown as { XMLHttpRequest: unknown }).XMLHttpRequest = MockXHR;

    // 1. Small file -> batch upload (/api/upload)
    const smallFile = makeFileWithMtime('small.txt', 16, batchTs);
    await chunkedMod.uploadFilesSmartly(
      [{ file: smallFile, relativePath: 'docs/small.txt' }],
      'SenderA'
    );

    // 2. Large file (>= 16MB threshold) -> parallel chunk upload (/api/upload-parallel)
    const largeFile = makeFileWithMtime('large.bin', 16 * 1024 * 1024 + 1, chunkTs);
    await chunkedMod.uploadFilesSmartly(
      [{ file: largeFile, relativePath: 'archives/large.bin' }],
      'SenderA'
    );

    const batchReq = capturedUploads.find((u) => u.endpoint.endsWith('/api/upload'));
    assert.ok(batchReq, 'expected a /api/upload batch request');
    assert.ok(batchReq.keys.indexOf('mtimes') >= 0 && batchReq.keys.indexOf('mtimes') < batchReq.keys.indexOf('files'));
    assert.deepEqual(JSON.parse(batchReq.mtimes || '[]'), [batchTs]);

    const chunkReq = capturedUploads.find((u) => u.endpoint.endsWith('/api/upload-parallel'));
    assert.ok(chunkReq, 'expected a /api/upload-parallel chunk request');
    assert.ok(chunkReq.keys.indexOf('mtimeMs') >= 0 && chunkReq.keys.indexOf('mtimeMs') < chunkReq.keys.indexOf('chunk'));
    assert.equal(chunkReq.mtimeMs, String(chunkTs));
  });
});
