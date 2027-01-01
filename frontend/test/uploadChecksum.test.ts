import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { createServer, type ViteDevServer } from 'vite';

function nodeSha256(data: string | Uint8Array): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

describe('streaming SHA-256 helper and browser upload checksum verification', () => {
  let vite: ViteDevServer;
  let shaMod: typeof import('../src/utils/sha256.ts');
  let uploadMod: typeof import('../src/utils/chunkedUpload.ts');

  const originalWindow = (globalThis as any).window;
  const originalDocument = (globalThis as any).document;
  const originalNavigator = (globalThis as any).navigator;
  const originalXHR = (globalThis as any).XMLHttpRequest;
  const originalWorker = (globalThis as any).Worker;
  const originalFetch = globalThis.fetch;
  const originalCryptoDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');

  before(async () => {
    vite = await createServer({
      root: process.cwd(),
      server: { middlewareMode: true },
      appType: 'custom',
      logLevel: 'error',
    });
    shaMod = (await vite.ssrLoadModule('/src/utils/sha256.ts')) as typeof import('../src/utils/sha256.ts');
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
    shaMod.terminateSha256WorkerPool();
    if (originalWorker === undefined) {
      delete (globalThis as any).Worker;
    } else {
      (globalThis as any).Worker = originalWorker;
    }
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
    if (originalCryptoDescriptor) {
      Object.defineProperty(globalThis, 'crypto', originalCryptoDescriptor);
    }
  });

  it('matches NIST FIPS 180-4 SHA-256 test vectors in pure TypeScript', () => {
    const encoder = new TextEncoder();
    const vectors: Array<[string, string]> = [
      ['', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
      ['abc', 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
      [
        'abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq',
        '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
      ],
      ['a'.repeat(55), nodeSha256('a'.repeat(55))],
      ['a'.repeat(56), nodeSha256('a'.repeat(56))],
      ['a'.repeat(64), nodeSha256('a'.repeat(64))],
      ['a'.repeat(100000), nodeSha256('a'.repeat(100000))],
    ];

    for (const [input, expected] of vectors) {
      const hasher = new shaMod.Sha256Hasher();
      const bytes = encoder.encode(input);
      // Feed in irregular chunks to exercise incremental buffering across 64-byte boundaries
      for (let i = 0; i < bytes.length; i += 17) {
        hasher.update(bytes.subarray(i, Math.min(bytes.length, i + 17)));
      }
      assert.equal(hasher.digestHex(), expected);
    }
  });

  it('computes synchronous SHA-256 hex digests via sha256HexSync across NIST vectors, UTF-8 text, and 56-byte boundaries', () => {
    const vectors: Array<[string, string]> = [
      ['', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
      ['abc', 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
      [
        'abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq',
        '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
      ],
      ['café naïve résumé', nodeSha256('café naïve résumé')],
      ['日本語/ファイル/🚀✨.mov', nodeSha256('日本語/ファイル/🚀✨.mov')],
      ['a'.repeat(55), nodeSha256('a'.repeat(55))],
      ['a'.repeat(56), nodeSha256('a'.repeat(56))],
      ['a'.repeat(57), nodeSha256('a'.repeat(57))],
      ['a'.repeat(63), nodeSha256('a'.repeat(63))],
      ['a'.repeat(64), nodeSha256('a'.repeat(64))],
      ['a'.repeat(65), nodeSha256('a'.repeat(65))],
      // Multi-byte UTF-8 sequence landing right across the 56-byte padding boundary (54 ASCII + 2-byte 'é' = 56 bytes)
      ['a'.repeat(54) + 'é', nodeSha256('a'.repeat(54) + 'é')],
      ['a'.repeat(55) + 'é', nodeSha256('a'.repeat(55) + 'é')],
    ];

    for (const [input, expected] of vectors) {
      assert.equal(shaMod.sha256HexSync(input), expected);
    }
  });

  it('produces identical generateTransferFileId digests across empty fields, UTF-8 paths, Windows paths with E2EE nonces, and 56-byte boundaries', () => {
    const cases: Array<{
      label: string;
      params: Parameters<typeof uploadMod.generateTransferFileId>[0];
      expectedPayload: string;
    }> = [
      {
        label: 'empty fields',
        params: {
          deviceId: '',
          sender: '',
          relativePath: '',
          fileSize: 0,
          lastModified: 0,
          chunkSize: 0,
        },
        expectedPayload: ['ab-v1', '|', '', '0', '0', '0'].join('\u001f'),
      },
      {
        label: 'standard metadata',
        params: {
          deviceId: 'dev_abc1234567',
          sender: 'MacBook',
          relativePath: 'Videos/4K_Wedding.mov',
          fileSize: 100 * 1024 * 1024,
          lastModified: 1700000000000,
          chunkSize: 8 * 1024 * 1024,
        },
        expectedPayload: [
          'ab-v1',
          'dev_abc1234567|MacBook',
          'Videos/4K_Wedding.mov',
          String(100 * 1024 * 1024),
          '1700000000000',
          String(8 * 1024 * 1024),
        ].join('\u001f'),
      },
      {
        label: 'UTF-8 path',
        params: {
          deviceId: 'dev_utf8',
          sender: 'JoséのMac',
          relativePath: '/写真/2026/旅行🚀.png',
          fileSize: 42_000,
          lastModified: 1700000000123,
          chunkSize: 4 * 1024 * 1024,
        },
        expectedPayload: [
          'ab-v1',
          'dev_utf8|JoséのMac',
          '写真/2026/旅行🚀.png',
          '42000',
          '1700000000123',
          String(4 * 1024 * 1024),
        ].join('\u001f'),
      },
      {
        label: 'Windows path with E2EE nonce',
        params: {
          deviceId: 'dev_win',
          sender: 'WinPC',
          relativePath: '\\\\Docs\\Secret\\report.pdf',
          fileSize: 123456,
          lastModified: 1700000000999,
          chunkSize: 4 * 1024 * 1024,
          encryptionSessionNonce: 'deadbeef12345678',
        },
        expectedPayload: [
          'ab-v1',
          'dev_win|WinPC',
          'Docs/Secret/report.pdf',
          '123456',
          '1700000000999',
          String(4 * 1024 * 1024),
          'e2ee:deadbeef12345678',
        ].join('\u001f'),
      },
      {
        label: '56-byte payload boundary',
        params: {
          deviceId: 'dev1',
          sender: 's',
          relativePath: 'a'.repeat(28),
          fileSize: 1024,
          lastModified: 1000,
          chunkSize: 4096,
        },
        expectedPayload: ['ab-v1', 'dev1|s', 'a'.repeat(28), '1024', '1000', '4096'].join('\u001f'),
      },
    ];

    assert.equal(
      new TextEncoder().encode(cases[cases.length - 1].expectedPayload).length,
      56,
      '56-byte boundary case payload must be exactly 56 UTF-8 bytes',
    );

    for (const { label, params, expectedPayload } of cases) {
      const expected = `chunk_${nodeSha256(expectedPayload).slice(0, 32)}`;
      assert.equal(uploadMod.generateTransferFileId(params), expected, `Mismatch for ${label}`);
    }
  });

  it('falls back to the pure-TS streaming hasher on plain-HTTP origins without crypto.subtle', async () => {
    Object.defineProperty(globalThis, 'crypto', {
      value: {
        getRandomValues: (arr: Uint8Array) => crypto.randomFillSync(arr),
        subtle: undefined,
      },
      configurable: true,
    });

    const payload = crypto.randomBytes(200_000);
    const blob = new Blob([payload]);
    const digest = await shaMod.computeFileSha256(blob, { chunkSize: 64 * 1024 });
    assert.equal(digest, nodeSha256(payload));
  });

  it('stops reading slices immediately when AbortSignal is aborted', async () => {
    Object.defineProperty(globalThis, 'crypto', {
      value: {
        getRandomValues: (arr: Uint8Array) => crypto.randomFillSync(arr),
        subtle: undefined,
      },
      configurable: true,
    });

    const controller = new AbortController();
    const totalSize = 512 * 1024;
    const chunkSize = 64 * 1024;
    let sliceCalls = 0;

    const fakeBlob = {
      size: totalSize,
      slice(start?: number, end?: number) {
        sliceCalls++;
        const len = Math.max(0, (end ?? totalSize) - (start ?? 0));
        return {
          async arrayBuffer() {
            if (sliceCalls === 2) {
              controller.abort();
            }
            return new Uint8Array(len).buffer;
          },
        };
      },
    } as unknown as Blob;

    await assert.rejects(
      () => shaMod.computeFileSha256(fakeBlob, { signal: controller.signal, chunkSize }),
      (err: any) => err?.name === 'AbortError',
    );
    assert.equal(sliceCalls, 2, 'Should stop reading further slices after abort');

    await assert.rejects(
      () => shaMod.computeFileSha256(new Blob(['abc']), controller.signal),
      (err: any) => err?.name === 'AbortError',
    );
  });

  it('attaches expectedSha256 to chunked upload FormData before finalization and expectedSha256s to small batches', async () => {
    const chunkRequests: Array<{ chunkIndex: number; totalChunks: number; expectedSha256: string | null }> = [];
    const batchRequests: Array<{ paths: string[]; expectedSha256s: string[] }> = [];

    class RecordingXHR {
      upload: Record<string, any> = {};
      status = 0;
      responseText = '';
      url = '';
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      ontimeout: (() => void) | null = null;
      addEventListener() {}
      removeEventListener() {}
      open(_method: string, url: string) {
        this.url = url;
      }
      setRequestHeader() {}
      send(body: FormData) {
        if (this.url.includes('/api/upload-parallel')) {
          const chunkIndex = Number(body.get('chunkIndex'));
          const totalChunks = Number(body.get('totalChunks'));
          const fileSize = Number(body.get('fileSize'));
          const expectedSha256 = body.get('expectedSha256');
          chunkRequests.push({
            chunkIndex,
            totalChunks,
            expectedSha256: typeof expectedSha256 === 'string' ? expectedSha256 : null,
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
          return;
        }

        const paths = JSON.parse(String(body.get('paths') || '[]')) as string[];
        const expectedSha256s = JSON.parse(String(body.get('expectedSha256s') || '[]')) as string[];
        batchRequests.push({ paths, expectedSha256s });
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
    (globalThis as any).XMLHttpRequest = RecordingXHR;

    // 1. Small batch (< 16 MB)
    const smallA = new File(['alpha-content'], 'a.txt');
    const smallB = new File(['beta-content'], 'b.txt');
    const smallRes = await uploadMod.uploadFilesSmartly(
      [
        { file: smallA, relativePath: 'dir/a.txt' },
        { file: smallB, relativePath: 'dir/b.txt' },
      ],
      'TestMac',
    );
    assert.equal(smallRes.ok, true);
    assert.equal(batchRequests.length, 1);
    assert.deepEqual(batchRequests[0].paths, ['dir/a.txt', 'dir/b.txt']);
    assert.deepEqual(batchRequests[0].expectedSha256s, [
      nodeSha256('alpha-content'),
      nodeSha256('beta-content'),
    ]);

    // 2. Large chunked file (16 MB)
    const largeBytes = new Uint8Array(16 * 1024 * 1024);
    for (let i = 0; i < largeBytes.length; i += 4096) {
      largeBytes[i] = (i >>> 12) & 0xff;
    }
    const expectedLargeHash = nodeSha256(largeBytes);
    const largeFile = new File([largeBytes], 'large.bin');
    const largeRes = await uploadMod.uploadFilesSmartly(
      [{ file: largeFile, relativePath: 'large.bin' }],
      'TestMac',
    );
    assert.equal(largeRes.ok, true);
    assert.equal(
      chunkRequests.length,
      Math.ceil(largeBytes.length / uploadMod.getOptimalChunkSize(largeBytes.length)),
    );
    const finalChunkReq = chunkRequests.find((r) => r.chunkIndex === r.totalChunks - 1);
    assert.ok(finalChunkReq, 'Final chunk should be sent');
    assert.equal(finalChunkReq.expectedSha256, expectedLargeHash);
  });

  it('treats HTTP 400 checksum mismatch as non-retryable, formats retry guidance, and preserves failedItems', async () => {
    let chunkAttempts = 0;

    class MismatchChunkXHR {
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
        if (chunkIndex === totalChunks - 1) {
          chunkAttempts++;
        }
        queueMicrotask(() => {
          if (chunkIndex === totalChunks - 1) {
            this.status = 400;
            this.responseText = JSON.stringify({
              error: 'Checksum mismatch: file corrupted in transit',
            });
          } else {
            this.status = 200;
            this.responseText = JSON.stringify({ success: true, completed: false });
          }
          this.onload?.();
        });
      }
      abort() {
        this.onabort?.();
      }
    }
    (globalThis as any).XMLHttpRequest = MismatchChunkXHR;

    const largeBytes = new Uint8Array(16 * 1024 * 1024);
    const largeItem = { file: new File([largeBytes], 'corrupt.bin'), relativePath: 'corrupt.bin' };
    const result = await uploadMod.uploadFilesSmartly([largeItem], 'TestMac');

    assert.equal(result.ok, false);
    assert.equal(result.status, 'failed');
    assert.equal(chunkAttempts, 1, 'HTTP 400 checksum mismatch must not retry the chunk');
    assert.equal(result.failedItems.length, 1);
    assert.equal(result.failedItems[0].relativePath, 'corrupt.bin');
    assert.match(result.failures[0].error, /integrity check failed/i);
    assert.match(result.failures[0].error, /retry/i);
  });

  it('bisects a multi-file small batch when one file fails checksum verification', async () => {
    const uploadedPaths: string[] = [];

    class BisectChecksumXHR {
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
        const paths = JSON.parse(String(body.get('paths') || '[]')) as string[];
        queueMicrotask(() => {
          if (paths.includes('corrupted.txt')) {
            this.status = 400;
            this.responseText = JSON.stringify({
              error: 'Checksum mismatch: file corrupted in transit',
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
    (globalThis as any).XMLHttpRequest = BisectChecksumXHR;

    const result = await uploadMod.uploadFilesSmartly(
      [
        { file: new File(['ok-1'], 'ok1.txt'), relativePath: 'ok1.txt' },
        { file: new File(['bad'], 'corrupted.txt'), relativePath: 'corrupted.txt' },
        { file: new File(['ok-2'], 'ok2.txt'), relativePath: 'ok2.txt' },
      ],
      'TestMac',
    );

    assert.equal(result.status, 'partial');
    assert.equal(result.uploadedCount, 2);
    assert.deepEqual(uploadedPaths.sort(), ['ok1.txt', 'ok2.txt']);
    assert.deepEqual(result.failedItems.map((i) => i.relativePath), ['corrupted.txt']);
    assert.match(result.failures[0].error, /integrity check failed/i);
    assert.match(result.failures[0].error, /retry/i);
  });

  it('delegates plain-HTTP hashing to a bounded Web Worker pool (max 2 desktop, max 1 mobile) with exact parity', async () => {
    Object.defineProperty(globalThis, 'crypto', {
      value: {
        getRandomValues: (arr: Uint8Array) => crypto.randomFillSync(arr),
        subtle: undefined,
      },
      configurable: true,
    });

    let spawnedCount = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    let receivedBlobHandles = 0;

    class MockSha256Worker {
      private listeners = new Map<string, Set<(event: any) => void>>();
      private terminated = false;

      constructor() {
        spawnedCount++;
      }

      addEventListener(type: string, fn: (event: any) => void) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type)!.add(fn);
      }

      removeEventListener(type: string, fn: (event: any) => void) {
        this.listeners.get(type)?.delete(fn);
      }

      postMessage(msg: any) {
        if (this.terminated || msg?.type !== 'hash') return;
        if (msg.file instanceof Blob) {
          receivedBlobHandles++;
        }
        inFlight++;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
        void (async () => {
          const hasher = new shaMod.Sha256Hasher();
          const buf = await msg.file.arrayBuffer();
          await new Promise((r) => setTimeout(r, 15));
          hasher.update(new Uint8Array(buf));
          inFlight--;
          if (this.terminated) return;
          for (const fn of this.listeners.get('message') || []) {
            fn({ data: { type: 'result', id: msg.id, digest: hasher.digestHex() } });
          }
        })();
      }

      terminate() {
        this.terminated = true;
      }
    }

    (globalThis as any).Worker = MockSha256Worker;

    // Desktop: up to 2 concurrent workers
    const payloads = Array.from({ length: 6 }, (_, i) => crypto.randomBytes(1024 + i * 137));
    const desktopDigests = await Promise.all(
      payloads.map((buf) => shaMod.computeFileSha256(new Blob([buf])))
    );
    assert.deepEqual(desktopDigests, payloads.map((buf) => nodeSha256(buf)));
    assert.equal(spawnedCount, 2, 'Desktop should cap worker pool at 2 workers');
    assert.equal(maxInFlight, 2, 'Desktop should run up to 2 worker tasks concurrently');
    assert.equal(receivedBlobHandles, 6, 'Workers should receive Blob handles directly via structured clone');

    // Mobile: cap at 1 worker
    shaMod.terminateSha256WorkerPool();
    spawnedCount = 0;
    inFlight = 0;
    maxInFlight = 0;
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148',
        platform: 'iPhone',
        maxTouchPoints: 5,
      },
      configurable: true,
      writable: true,
    });

    const mobilePayloads = Array.from({ length: 4 }, (_, i) => crypto.randomBytes(1024 + i * 97));
    const mobileDigests = await Promise.all(
      mobilePayloads.map((buf) => shaMod.computeFileSha256(new Blob([buf])))
    );
    assert.deepEqual(mobileDigests, mobilePayloads.map((buf) => nodeSha256(buf)));
    assert.equal(spawnedCount, 1, 'Mobile should cap worker pool at 1 worker');
    assert.equal(maxInFlight, 1, 'Mobile should run at most 1 worker task at a time');
  });

  it('forwards AbortSignal to active worker, stops further slice reads, and aborts queued tasks immediately', async () => {
    Object.defineProperty(globalThis, 'crypto', {
      value: {
        getRandomValues: (arr: Uint8Array) => crypto.randomFillSync(arr),
        subtle: undefined,
      },
      configurable: true,
    });

    const abortMessages: number[] = [];
    let sliceCalls = 0;

    class AbortableMockWorker {
      private listeners = new Map<string, Set<(event: any) => void>>();
      private abortedIds = new Set<number>();

      addEventListener(type: string, fn: (event: any) => void) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type)!.add(fn);
      }

      removeEventListener(type: string, fn: (event: any) => void) {
        this.listeners.get(type)?.delete(fn);
      }

      postMessage(msg: any) {
        if (msg?.type === 'abort') {
          abortMessages.push(msg.id);
          this.abortedIds.add(msg.id);
          return;
        }
        if (msg?.type !== 'hash') return;
        const { id, file, chunkSize } = msg;
        void (async () => {
          const hasher = new shaMod.Sha256Hasher();
          for (let offset = 0; offset < file.size; offset += chunkSize) {
            if (this.abortedIds.has(id)) {
              for (const fn of this.listeners.get('message') || []) {
                fn({ data: { type: 'error', id, name: 'AbortError', message: 'Transfer aborted' } });
              }
              return;
            }
            const slice = file.slice(offset, Math.min(file.size, offset + chunkSize));
            const buf = await slice.arrayBuffer();
            if (this.abortedIds.has(id)) {
              for (const fn of this.listeners.get('message') || []) {
                fn({ data: { type: 'error', id, name: 'AbortError', message: 'Transfer aborted' } });
              }
              return;
            }
            hasher.update(new Uint8Array(buf));
          }
          for (const fn of this.listeners.get('message') || []) {
            fn({ data: { type: 'result', id, digest: hasher.digestHex() } });
          }
        })();
      }

      terminate() {}
    }

    (globalThis as any).Worker = AbortableMockWorker;

    const controller = new AbortController();
    const totalSize = 512 * 1024;
    const chunkSize = 64 * 1024;
    const fakeBlob = {
      size: totalSize,
      slice(start?: number, end?: number) {
        sliceCalls++;
        const len = Math.max(0, (end ?? totalSize) - (start ?? 0));
        return {
          async arrayBuffer() {
            if (sliceCalls === 2) {
              controller.abort();
            }
            await new Promise((r) => setTimeout(r, 5));
            return new Uint8Array(len).buffer;
          },
        };
      },
    } as unknown as Blob;

    await assert.rejects(
      () => shaMod.computeFileSha256(fakeBlob, { signal: controller.signal, chunkSize }),
      (err: any) => err?.name === 'AbortError'
    );
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(abortMessages.length, 1, 'Should forward abort message to active worker');
    assert.equal(sliceCalls, 2, 'Worker should stop reading slices after receiving abort');
  });

  it('falls back to main-thread Sha256Hasher when Worker constructor throws or worker initialization errors', async () => {
    Object.defineProperty(globalThis, 'crypto', {
      value: {
        getRandomValues: (arr: Uint8Array) => crypto.randomFillSync(arr),
        subtle: undefined,
      },
      configurable: true,
    });

    const payload = crypto.randomBytes(128 * 1024);
    const expected = nodeSha256(payload);

    // Case 1: Worker constructor throws synchronously
    (globalThis as any).Worker = class ThrowingWorker {
      constructor() {
        throw new Error('Worker blocked by CSP');
      }
    };
    const digestAfterThrow = await shaMod.computeFileSha256(new Blob([payload]), { chunkSize: 64 * 1024 });
    assert.equal(digestAfterThrow, expected);

    // Case 2: Worker emits an error event during initialization
    shaMod.terminateSha256WorkerPool();
    (globalThis as any).Worker = class ErroringWorker {
      private listeners = new Map<string, Set<(event: any) => void>>();
      addEventListener(type: string, fn: (event: any) => void) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type)!.add(fn);
      }
      postMessage() {
        queueMicrotask(() => {
          for (const fn of this.listeners.get('error') || []) {
            fn(new Event('error'));
          }
        });
      }
      terminate() {}
    };
    const digestAfterError = await shaMod.computeFileSha256(new Blob([payload]), { chunkSize: 64 * 1024 });
    assert.equal(digestAfterError, expected);
  });

  it('hashes small batches concurrently in the worker pool and reuses cached digests across retry and bisection', async () => {
    Object.defineProperty(globalThis, 'crypto', {
      value: {
        getRandomValues: (arr: Uint8Array) => crypto.randomFillSync(arr),
        subtle: undefined,
      },
      configurable: true,
    });

    let workerHashCalls = 0;
    let inFlight = 0;
    let maxInFlight = 0;

    class CountingMockWorker {
      private listeners = new Map<string, Set<(event: any) => void>>();
      addEventListener(type: string, fn: (event: any) => void) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type)!.add(fn);
      }
      postMessage(msg: any) {
        if (msg?.type !== 'hash') return;
        workerHashCalls++;
        inFlight++;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
        void (async () => {
          const buf = await msg.file.arrayBuffer();
          await new Promise((r) => setTimeout(r, 10));
          const hasher = new shaMod.Sha256Hasher();
          hasher.update(new Uint8Array(buf));
          inFlight--;
          for (const fn of this.listeners.get('message') || []) {
            fn({ data: { type: 'result', id: msg.id, digest: hasher.digestHex() } });
          }
        })();
      }
      terminate() {}
    }
    (globalThis as any).Worker = CountingMockWorker;

    let firstBatchAttempts = 0;
    const uploadedPaths: string[] = [];
    const seenDigestsByPath = new Map<string, string>();

    class RetryAndBisectXHR {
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
        const paths = JSON.parse(String(body.get('paths') || '[]')) as string[];
        const expectedSha256s = JSON.parse(String(body.get('expectedSha256s') || '[]')) as string[];
        paths.forEach((p, idx) => seenDigestsByPath.set(p, expectedSha256s[idx]));

        queueMicrotask(() => {
          if (paths.length === 6 && firstBatchAttempts === 0) {
            firstBatchAttempts++;
            this.status = 500;
            this.responseText = JSON.stringify({ error: 'Transient server error' });
            this.onload?.();
            return;
          }
          if (paths.includes('file-3.txt')) {
            this.status = 400;
            this.responseText = JSON.stringify({ error: 'Checksum mismatch: file corrupted in transit' });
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
    (globalThis as any).XMLHttpRequest = RetryAndBisectXHR;

    const items = Array.from({ length: 6 }, (_, i) => ({
      file: new File([`batch-file-content-${i}`], `file-${i}.txt`, { lastModified: 1700000000000 + i }),
      relativePath: `file-${i}.txt`,
    }));

    const result = await uploadMod.uploadFilesSmartly(items, 'TestMac');

    assert.equal(result.status, 'partial');
    assert.equal(result.uploadedCount, 5);
    assert.deepEqual(result.failedItems.map((i) => i.relativePath), ['file-3.txt']);
    assert.equal(maxInFlight, 2, 'Small batch should hash files concurrently across the worker pool');
    assert.equal(workerHashCalls, 6, 'Each file must be hashed only once across retry and bisection');
    for (let i = 0; i < 6; i++) {
      assert.equal(seenDigestsByPath.get(`file-${i}.txt`), nodeSha256(`batch-file-content-${i}`));
    }
  });

  it('reuses cached SHA-256 digest on chunked upload resume after post-hash pause', async () => {
    Object.defineProperty(globalThis, 'crypto', {
      value: {
        getRandomValues: (arr: Uint8Array) => crypto.randomFillSync(arr),
        subtle: undefined,
      },
      configurable: true,
    });

    let workerHashCalls = 0;
    let hashCompletedResolve!: () => void;
    const hashCompleted = new Promise<void>((resolve) => {
      hashCompletedResolve = resolve;
    });

    class FastMockWorker {
      private listeners = new Map<string, Set<(event: any) => void>>();
      addEventListener(type: string, fn: (event: any) => void) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type)!.add(fn);
      }
      postMessage(msg: any) {
        if (msg?.type !== 'hash') return;
        workerHashCalls++;
        void (async () => {
          const buf = await msg.file.arrayBuffer();
          const digest = nodeSha256(new Uint8Array(buf));
          for (const fn of this.listeners.get('message') || []) {
            fn({ data: { type: 'result', id: msg.id, digest } });
          }
          hashCompletedResolve();
        })();
      }
      terminate() {}
    }
    (globalThis as any).Worker = FastMockWorker;

    let shouldPauseHang = true;
    const finalChunkDigests: Array<string | null> = [];

    class PausableChunkXHR {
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
        if (shouldPauseHang) return;
        const chunkIndex = Number(body.get('chunkIndex'));
        const totalChunks = Number(body.get('totalChunks'));
        const fileSize = Number(body.get('fileSize'));
        if (chunkIndex === totalChunks - 1) {
          const digest = body.get('expectedSha256');
          finalChunkDigests.push(typeof digest === 'string' ? digest : null);
        }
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
    (globalThis as any).XMLHttpRequest = PausableChunkXHR;

    const payload = new Uint8Array(16 * 1024 * 1024);
    for (let i = 0; i < payload.length; i += 4096) {
      payload[i] = (i >>> 12) & 0xff;
    }
    const expectedHash = nodeSha256(payload);
    const largeFile = new File([payload], 'resume-cache.bin', { lastModified: 1700000009000 });
    const digestCache = new Map<string, string>();

    // Attempt 1: hash completes, then pause before chunks finish
    const pauseController = new AbortController();
    const pausedPromise = uploadMod.uploadFilesSmartly(
      [{ file: largeFile, relativePath: 'resume-cache.bin' }],
      'TestMac',
      undefined,
      { signal: pauseController.signal, digestCache }
    );
    await hashCompleted;
    await new Promise((r) => setTimeout(r, 10));
    pauseController.abort('pause');
    const pausedResult = await pausedPromise;
    assert.equal(pausedResult.status, 'paused');
    assert.equal(workerHashCalls, 1);
    assert.equal(digestCache.size, 1, 'Completed digest should remain cached after pause');

    // Attempt 2: resume with same digestCache -> must NOT re-hash
    shouldPauseHang = false;
    const resumedResult = await uploadMod.uploadFilesSmartly(
      [{ file: largeFile, relativePath: 'resume-cache.bin' }],
      'TestMac',
      undefined,
      { digestCache }
    );
    assert.equal(resumedResult.ok, true);
    assert.equal(workerHashCalls, 1, 'Resumed upload must reuse cached digest without re-hashing');
    assert.deepEqual(finalChunkDigests, [expectedHash]);
  });
});
