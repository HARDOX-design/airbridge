import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { createServer, type ViteDevServer } from 'vite';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for condition');
    }
    await delay(10);
  }
}

const ABENC_MAGIC = new Uint8Array([0x41, 0x42, 0x45, 0x4e, 0x43, 0x31]);
const SALT_BYTES = 16;
const IV_BYTES = 12;
const HEADER_BYTES = 34;
const PBKDF2_ITERATIONS = 310000;

async function legacyEncryptAbenc1(file: File, passphrase: string): Promise<Uint8Array<ArrayBuffer>> {
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const header = new Uint8Array(HEADER_BYTES);
  header.set(ABENC_MAGIC, 0);
  header.set(salt, ABENC_MAGIC.length);
  header.set(iv, ABENC_MAGIC.length + SALT_BYTES);

  const metaBytes = new TextEncoder().encode(
    JSON.stringify({ name: file.name || 'file', mimeType: file.type || 'application/octet-stream' })
  );
  const fileBytes = new Uint8Array(await file.arrayBuffer());
  const plaintextFrame = new Uint8Array(4 + metaBytes.length + fileBytes.length);
  new DataView(plaintextFrame.buffer).setUint32(0, metaBytes.length, false);
  plaintextFrame.set(metaBytes, 4);
  plaintextFrame.set(fileBytes, 4 + metaBytes.length);

  const baseKey = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  const key = await crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt']
  );
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: header, tagLength: 128 },
    key,
    plaintextFrame
  );
  const output = new Uint8Array(HEADER_BYTES + ciphertext.byteLength);
  output.set(header, 0);
  output.set(new Uint8Array(ciphertext), HEADER_BYTES);
  return output;
}

async function legacyDecryptAbenc1(
  encryptedInput: ArrayBuffer,
  passphrase: string
): Promise<{ name: string; mimeType: string; bytes: Uint8Array }> {
  const raw = new Uint8Array(encryptedInput);
  const header = raw.slice(0, HEADER_BYTES);
  const salt = raw.slice(ABENC_MAGIC.length, ABENC_MAGIC.length + SALT_BYTES);
  const iv = raw.slice(ABENC_MAGIC.length + SALT_BYTES, HEADER_BYTES);
  const ciphertext = raw.slice(HEADER_BYTES);

  const baseKey = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  const key = await crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt']
  );
  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv, additionalData: header, tagLength: 128 },
    key,
    ciphertext
  );
  const plainBytes = new Uint8Array(decrypted);
  const metaLen = new DataView(plainBytes.buffer, plainBytes.byteOffset, 4).getUint32(0, false);
  const meta = JSON.parse(new TextDecoder().decode(plainBytes.slice(4, 4 + metaLen)));
  return {
    name: meta.name,
    mimeType: meta.mimeType,
    bytes: plainBytes.slice(4 + metaLen),
  };
}

describe('E2EE zero-copy buffers and pipelined upload slots', () => {
  let vite: ViteDevServer;
  let e2eeMod: typeof import('../src/utils/e2ee.ts');
  let uploadMod: typeof import('../src/utils/chunkedUpload.ts');
  let managerMod: typeof import('../src/utils/transferManager.ts');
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
    e2eeMod = (await vite.ssrLoadModule('/src/utils/e2ee.ts')) as typeof import('../src/utils/e2ee.ts');
    uploadMod = (await vite.ssrLoadModule('/src/utils/chunkedUpload.ts')) as typeof import('../src/utils/chunkedUpload.ts');
    managerMod = (await vite.ssrLoadModule('/src/utils/transferManager.ts')) as typeof import('../src/utils/transferManager.ts');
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
        origin: 'http://localhost:5050',
        hostname: 'localhost',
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

  it('maintains ABENC1 legacy decryption compatibility and exact ABENC2 wire sizing and roundtrip', async () => {
    const payload = new Uint8Array(64 * 1024);
    for (let i = 0; i < payload.length; i++) {
      payload[i] = (i * 31) & 0xff;
    }
    const originalFile = new File([payload], 'photo.png', { type: 'image/png' });
    const passphrase = 'correct-horse-battery-staple';

    // Exact ABENC2 size prediction matches actual encrypted output
    const predictedSize = e2eeMod.getEncryptedFileSize(originalFile);
    const encryptedFile = await e2eeMod.encryptFileAesGcm(originalFile, passphrase);
    assert.equal(encryptedFile.name, 'photo.png.abenc');
    assert.equal(encryptedFile.size, predictedSize);

    const encryptedBuf = await encryptedFile.arrayBuffer();
    const encryptedView = new Uint8Array(encryptedBuf);
    assert.equal(e2eeMod.detectAbencFormat(encryptedView), 'ABENC2');
    assert.equal(new TextDecoder().decode(encryptedView.subarray(0, 6)), 'ABENC2');
    const encodedChunkSize = new DataView(encryptedBuf).getUint32(34, false);
    assert.equal(encodedChunkSize, e2eeMod.ABENC2_DEFAULT_CHUNK_SIZE);

    // Fresh random salt & base nonce on every encryption session
    const encryptedFile2 = await e2eeMod.encryptFileAesGcm(originalFile, passphrase);
    const encryptedView2 = new Uint8Array(await encryptedFile2.arrayBuffer());
    assert.notDeepEqual(encryptedView.subarray(6, 22), encryptedView2.subarray(6, 22), 'Salt must be unique');
    assert.notDeepEqual(encryptedView.subarray(22, 34), encryptedView2.subarray(22, 34), 'Base nonce must be unique');

    // ABENC2 encrypt -> decrypt roundtrip
    const decryptedNew = await e2eeMod.decryptBufferAesGcm(encryptedBuf, passphrase, encryptedFile.name);
    assert.equal(decryptedNew.name, 'photo.png');
    assert.equal(decryptedNew.mimeType, 'image/png');
    assert.deepEqual(decryptedNew.bytes, payload);

    // Zero-byte file ABENC2 exact size and roundtrip
    const emptyFile = new File([new Uint8Array(0)], 'empty.txt', { type: 'text/plain' });
    const emptyEncrypted = await e2eeMod.encryptFileAesGcm(emptyFile, passphrase);
    assert.equal(emptyEncrypted.size, e2eeMod.getEncryptedFileSize(emptyFile));
    const emptyDecrypted = await e2eeMod.decryptBufferAesGcm(await emptyEncrypted.arrayBuffer(), passphrase);
    assert.equal(emptyDecrypted.name, 'empty.txt');
    assert.equal(emptyDecrypted.bytes.byteLength, 0);

    // Legacy ABENC1 encrypt -> decrypt (zero-copy subarray view preserved)
    const legacyEncrypted = await legacyEncryptAbenc1(originalFile, passphrase);
    assert.equal(e2eeMod.detectAbencFormat(legacyEncrypted), 'ABENC1');
    const decryptedFromLegacy = await e2eeMod.decryptBufferAesGcm(legacyEncrypted, passphrase, 'photo.png.abenc');
    assert.equal(decryptedFromLegacy.name, 'photo.png');
    assert.equal(decryptedFromLegacy.mimeType, 'image/png');
    assert.deepEqual(decryptedFromLegacy.bytes, payload);
    assert.ok(decryptedFromLegacy.bytes.byteOffset > 4, 'legacy ABENC1 decrypted.bytes should be a zero-copy subarray view');
    assert.equal(
      decryptedFromLegacy.bytes.byteOffset + decryptedFromLegacy.bytes.byteLength,
      decryptedFromLegacy.bytes.buffer.byteLength
    );
    const decryptedLegacyDirect = await legacyDecryptAbenc1(legacyEncrypted.buffer, passphrase);
    assert.deepEqual(decryptedLegacyDirect.bytes, payload);

    // Already .abenc file reports unchanged size
    const preEncrypted = new File([new Uint8Array(128)], 'already.abenc');
    assert.equal(e2eeMod.getEncryptedFileSize(preEncrypted), 128);
  });

  it('rejects tampered, swapped, duplicated, or truncated ABENC2 chunks in both buffer and TransformStream decoders', async () => {
    const chunkSize = 4096;
    const payload = new Uint8Array(chunkSize * 3 + 517);
    for (let i = 0; i < payload.length; i++) {
      payload[i] = (i * 17 + 13) & 0xff;
    }
    const file = new File([payload], 'multi-chunk.bin', { type: 'application/octet-stream' });
    const passphrase = 'tamper-test-passphrase';
    const encryptedFile = await e2eeMod.encryptFileAesGcm(file, passphrase, chunkSize);
    assert.equal(encryptedFile.size, e2eeMod.getEncryptedFileSize(file, chunkSize));

    const raw = new Uint8Array(await encryptedFile.arrayBuffer());
    const metaCipherLen = new DataView(raw.buffer).getUint32(e2eeMod.ABENC2_HEADER_BYTES, false);
    const prefixLen = e2eeMod.ABENC2_HEADER_BYTES + 4 + metaCipherLen;
    const encFrameSize = chunkSize + 16;

    const streamDecryptAll = async (bytes: Uint8Array): Promise<Uint8Array> => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          // Deliver in irregular 777-byte network slices to exercise TransformStream framing
          for (let off = 0; off < bytes.byteLength; off += 777) {
            controller.enqueue(bytes.subarray(off, Math.min(bytes.byteLength, off + 777)));
          }
          controller.close();
        },
      });
      const opened = await e2eeMod.openAbenc2DecryptStream(
        stream.getReader(),
        new Uint8Array(0),
        passphrase,
        'multi-chunk.bin.abenc',
        bytes.byteLength
      );
      const reader = opened.plaintextStream.getReader();
      const parts: Uint8Array[] = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          parts.push(value);
          total += value.byteLength;
        }
      }
      const out = new Uint8Array(total);
      let pos = 0;
      for (const p of parts) {
        out.set(p, pos);
        pos += p.byteLength;
      }
      return out;
    };

    // Valid stream decrypt succeeds and matches original payload
    const validPlain = await streamDecryptAll(raw);
    assert.deepEqual(validPlain, payload);

    // 1. Bit-flip in chunk 1 (second data frame)
    const flipped = raw.slice();
    flipped[prefixLen + encFrameSize + 10] ^= 0x01;
    await assert.rejects(() => e2eeMod.decryptBufferAesGcm(flipped, passphrase), /Incorrect passphrase or tampered/);
    await assert.rejects(() => streamDecryptAll(flipped), /Incorrect passphrase or tampered/);

    // 2. Swapped data chunks 0 and 1
    const swapped = raw.slice();
    const frame0 = raw.slice(prefixLen, prefixLen + encFrameSize);
    const frame1 = raw.slice(prefixLen + encFrameSize, prefixLen + 2 * encFrameSize);
    swapped.set(frame1, prefixLen);
    swapped.set(frame0, prefixLen + encFrameSize);
    await assert.rejects(() => e2eeMod.decryptBufferAesGcm(swapped, passphrase), /Incorrect passphrase or tampered/);
    await assert.rejects(() => streamDecryptAll(swapped), /Incorrect passphrase or tampered/);

    // 3. Duplicated data chunk 0 in place of chunk 1
    const duplicated = raw.slice();
    duplicated.set(frame0, prefixLen + encFrameSize);
    await assert.rejects(() => e2eeMod.decryptBufferAesGcm(duplicated, passphrase), /Incorrect passphrase or tampered/);
    await assert.rejects(() => streamDecryptAll(duplicated), /Incorrect passphrase or tampered/);

    // 4. Truncated final chunk (drop last 10 bytes)
    const truncatedMid = raw.slice(0, raw.byteLength - 10);
    await assert.rejects(() => e2eeMod.decryptBufferAesGcm(truncatedMid, passphrase), /Incorrect passphrase or tampered/);
    await assert.rejects(() => streamDecryptAll(truncatedMid), /Incorrect passphrase or tampered/);

    // 5. Truncated on exact chunk boundary (drop entire final chunk so previous non-final chunk is last)
    const truncatedBoundary = raw.slice(0, prefixLen + 3 * encFrameSize);
    await assert.rejects(() => e2eeMod.decryptBufferAesGcm(truncatedBoundary, passphrase), /Incorrect passphrase or tampered/);
    await assert.rejects(() => streamDecryptAll(truncatedBoundary), /Incorrect passphrase or tampered/);
  });

  it('streams large-file ABENC2 uploads on the fly without full-file arrayBuffer() or preparedFilesCache, and supports pause/resume', async () => {
    const plainSize = 17 * 1024 * 1024 + 12345; // > 16MB LARGE_FILE_THRESHOLD
    const plainBytes = new Uint8Array(plainSize);
    // Fill a deterministic pattern across the full buffer (sparse stride for speed + boundaries)
    for (let i = 0; i < plainSize; i += 4093) {
      plainBytes[i] = (i * 29) & 0xff;
    }
    plainBytes[0] = 0xde;
    plainBytes[plainSize - 1] = 0xad;

    const largeFile = new File([plainBytes], 'big-video.mp4', {
      type: 'video/mp4',
      lastModified: 1700000123456,
    });

    let fullArrayBufferCalled = false;
    largeFile.arrayBuffer = async () => {
      fullArrayBufferCalled = true;
      throw new Error('Full-file arrayBuffer() must not be called for streaming ABENC2 uploads');
    };

    const passphrase = 'streaming-upload-passphrase';
    const expectedEncryptedSize = e2eeMod.getEncryptedFileSize(largeFile);
    const serverStoredChunks = new Map<number, Uint8Array>();
    let serverMeta: { fileId: string; totalChunks: number; chunkSize: number; fileSize: number } | null = null;
    let pauseAfterFirstChunk = true;
    const uploadedIndices: number[] = [];

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/upload-preflight')) {
        return new Response(JSON.stringify({ status: 'approved' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/status')) {
        return new Response(
          JSON.stringify(
            serverMeta
              ? {
                  exists: true,
                  completed: false,
                  receivedChunks: Array.from(serverStoredChunks.keys()),
                  totalChunks: serverMeta.totalChunks,
                  chunkSize: serverMeta.chunkSize,
                  fileSize: serverMeta.fileSize,
                }
              : { exists: false, completed: false, receivedChunks: [] }
          ),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    let managerRef: ReturnType<typeof managerMod.createTransferManager> | null = null;
    let activeJobId = '';

    class StreamingServerMockXHR {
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
        const fileId = String(body.get('fileId'));
        const chunkIndex = Number(body.get('chunkIndex'));
        const totalChunks = Number(body.get('totalChunks'));
        const chunkSize = Number(body.get('chunkSize'));
        const fileSize = Number(body.get('fileSize'));
        const chunk = body.get('chunk') as Blob;

        // Enforce exact /api/upload-parallel server validation rules (server/routes/files.js:L2008-L2026)
        assert.equal(fileSize, expectedEncryptedSize);
        assert.equal(totalChunks, Math.max(1, Math.ceil(fileSize / chunkSize)));
        const expectedChunkSize = Math.min(chunkSize, fileSize - chunkIndex * chunkSize);
        assert.equal(chunk.size, expectedChunkSize);

        void chunk.arrayBuffer().then((buf) => {
          if (pauseAfterFirstChunk && chunkIndex > 0) {
            // Keep non-zero chunks pending until pauseTransfer aborts them
            return;
          }
          serverMeta = { fileId, totalChunks, chunkSize, fileSize };
          serverStoredChunks.set(chunkIndex, new Uint8Array(buf));
          uploadedIndices.push(chunkIndex);

          if (pauseAfterFirstChunk && chunkIndex === 0) {
            pauseAfterFirstChunk = false;
            this.status = 200;
            this.responseText = JSON.stringify({ success: true, completed: false, chunkIndex });
            this.onload?.();
            setTimeout(() => managerRef?.pauseTransfer(activeJobId), 5);
            return;
          }

          const allDone = serverStoredChunks.size === totalChunks;
          this.status = 200;
          this.responseText = JSON.stringify(
            allDone
              ? { success: true, completed: true, file: { name: 'big-video.mp4.abenc', size: fileSize } }
              : { success: true, completed: false, chunkIndex }
          );
          this.onload?.();
        });
      }
      abort() {
        this.onabort?.();
      }
    }
    (globalThis as any).XMLHttpRequest = StreamingServerMockXHR;

    const manager = managerMod.createTransferManager();
    managerRef = manager;
    activeJobId = manager.enqueueUpload({
      items: [{ file: largeFile, relativePath: 'big-video.mp4' }],
      sender: 'TestMac',
      options: {
        e2ee: { passphrase },
      },
    });

    await waitFor(() => manager.getSnapshot().jobs.find((j) => j.id === activeJobId)?.status === 'paused', 8000);
    assert.equal(fullArrayBufferCalled, false, 'Full-file arrayBuffer() must never be called');
    assert.ok(serverStoredChunks.has(0), 'Chunk 0 should be persisted before pause');

    // Resume and verify only missing chunks are sent
    uploadedIndices.length = 0;
    manager.resumeTransfer(activeJobId);
    await waitFor(() => manager.getSnapshot().jobs.find((j) => j.id === activeJobId)?.status === 'completed', 8000);

    assert.equal(fullArrayBufferCalled, false, 'Full-file arrayBuffer() must never be called on resume');
    assert.ok(!uploadedIndices.includes(0), 'Resumed upload must not re-upload already-persisted chunk 0');
    const capturedMeta = serverMeta as { fileId: string; totalChunks: number; chunkSize: number; fileSize: number } | null;
    assert.ok(capturedMeta !== null);
    assert.equal(serverStoredChunks.size, capturedMeta.totalChunks);

    // Reassemble server file at exact cIndex * cSize offsets and decrypt to verify integrity
    const reassembled = new Uint8Array(expectedEncryptedSize);
    for (let i = 0; i < capturedMeta.totalChunks; i++) {
      const part = serverStoredChunks.get(i);
      assert.ok(part, `Missing reassembled chunk ${i}`);
      reassembled.set(part, i * capturedMeta.chunkSize);
    }

    const decrypted = await e2eeMod.decryptBufferAesGcm(reassembled, passphrase, 'big-video.mp4.abenc');
    assert.equal(decrypted.name, 'big-video.mp4');
    assert.equal(decrypted.mimeType, 'video/mp4');
    assert.equal(decrypted.bytes.byteLength, plainSize);
    assert.equal(decrypted.bytes[0], 0xde);
    assert.equal(decrypted.bytes[plainSize - 1], 0xad);
    for (let i = 0; i < plainSize; i += 4093) {
      assert.equal(decrypted.bytes[i], plainBytes[i], `Byte mismatch at offset ${i}`);
    }

    manager.destroy();
  });

  it('caps concurrent encryptions at 2, pipelines upload start before all files encrypt, and skips .abenc files', async () => {
    let activeEncryptions = 0;
    let peakEncryptions = 0;
    const encryptedNames: string[] = [];
    const uploadedPayloads: Array<{ paths: string[]; sizes: number[] }> = [];
    let firstUploadStartedBeforeAllEncrypted = false;

    const totalPlainFiles = 6;
    const mockEncrypt = async (file: File): Promise<File> => {
      activeEncryptions++;
      peakEncryptions = Math.max(peakEncryptions, activeEncryptions);
      encryptedNames.push(file.name);
      try {
        await delay(30);
        const overhead = e2eeMod.getEncryptedFileSize(file) - file.size;
        return new File([new Uint8Array(file.size + overhead)], `${file.name}.abenc`, {
          type: 'application/octet-stream',
        });
      } finally {
        activeEncryptions--;
      }
    };

    class MockXHR {
      upload: Record<string, any> = {};
      status = 200;
      responseText = JSON.stringify({ success: true });
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      ontimeout: (() => void) | null = null;
      addEventListener() {}
      removeEventListener() {}
      open() {}
      setRequestHeader() {}
      send(body: FormData) {
        if (encryptedNames.length < totalPlainFiles) {
          firstUploadStartedBeforeAllEncrypted = true;
        }
        const paths = JSON.parse(String(body.get('paths') || '[]')) as string[];
        const files = body.getAll('files') as File[];
        uploadedPayloads.push({ paths, sizes: files.map((f) => f.size) });
        const total = files.reduce((sum, f) => sum + f.size, 0);
        setTimeout(() => {
          this.upload.onprogress?.({ lengthComputable: true, loaded: total, total });
          this.onload?.();
        }, 10);
      }
      abort() {
        this.onabort?.();
      }
    }
    (globalThis as any).XMLHttpRequest = MockXHR;

    const items = [
      ...Array.from({ length: totalPlainFiles }, (_, i) => ({
        file: new File([new Uint8Array(4096)], `doc-${i}.txt`, { type: 'text/plain' }),
        relativePath: `folder/doc-${i}.txt`,
      })),
      {
        file: new File([new Uint8Array(1024)], 'existing.abenc', { type: 'application/octet-stream' }),
        relativePath: 'folder/existing.abenc',
      },
    ];

    const progressPercents: number[] = [];
    const result = await uploadMod.uploadFilesSmartly(
      items,
      'TestMac',
      (info) => progressPercents.push(info.percent),
      {
        encryptionSemaphore: new downloadMod.AsyncSemaphore(2),
        e2ee: {
          passphrase: 'secret',
          encryptFile: mockEncrypt,
        },
      }
    );

    assert.equal(result.ok, true);
    assert.equal(result.status, 'completed');
    assert.equal(result.uploadedCount, items.length);
    assert.equal(peakEncryptions, 2, `Expected peak concurrent encryptions <= 2, got ${peakEncryptions}`);
    assert.equal(encryptedNames.length, totalPlainFiles, 'Already-.abenc file must not be double-encrypted');
    assert.ok(!encryptedNames.includes('existing.abenc'));
    assert.equal(firstUploadStartedBeforeAllEncrypted, true, 'First file must begin uploading before remaining files encrypt');
    assert.ok(uploadedPayloads.some((p) => p.paths.includes('folder/existing.abenc')));
    assert.ok(uploadedPayloads.some((p) => p.paths.includes('folder/doc-0.txt.abenc')));
    assert.equal(progressPercents[progressPercents.length - 1], 100);
    assert.ok(progressPercents.every((p) => p >= 0 && p <= 100), 'Progress percentages must stay within [0, 100]');
  });

  it('aborts before encrypting remaining queued files when cancelled', async () => {
    const startedEncryptions: string[] = [];
    const controller = new AbortController();

    const mockEncrypt = async (file: File): Promise<File> => {
      startedEncryptions.push(file.name);
      await delay(60);
      return new File([new Uint8Array(file.size + 64)], `${file.name}.abenc`);
    };

    class MockXHR {
      upload: Record<string, any> = {};
      status = 200;
      responseText = '{}';
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      addEventListener() {}
      removeEventListener() {}
      open() {}
      setRequestHeader() {}
      send() {
        setTimeout(() => this.onload?.(), 10);
      }
      abort() {
        this.onabort?.();
      }
    }
    (globalThis as any).XMLHttpRequest = MockXHR;

    const items = Array.from({ length: 10 }, (_, i) => ({
      file: new File([new Uint8Array(1024)], `img-${i}.jpg`, { type: 'image/jpeg' }),
      relativePath: `img-${i}.jpg`,
    }));

    const uploadPromise = uploadMod.uploadFilesSmartly(items, 'TestMac', undefined, {
      signal: controller.signal,
      encryptionSemaphore: new downloadMod.AsyncSemaphore(2),
      e2ee: {
        passphrase: 'secret',
        encryptFile: mockEncrypt,
      },
    });

    await delay(20);
    controller.abort();

    const result = await uploadPromise;
    assert.equal(result.ok, false);
    assert.equal(result.status, 'cancelled');
    assert.ok(
      startedEncryptions.length <= 2,
      `Cancelled upload must stop before encrypting remaining queued files (encrypted ${startedEncryptions.length})`
    );
  });

  it('retains original unencrypted Files in retryMeta, retries only failedItems, and never leaks passphrase', async () => {
    const encryptedHistory: string[] = [];
    let failSecondFileOnce = true;

    const mockEncrypt = async (file: File): Promise<File> => {
      encryptedHistory.push(file.name);
      const overhead = e2eeMod.getEncryptedFileSize(file) - file.size;
      return new File([new Uint8Array(file.size + overhead)], `${file.name}.abenc`);
    };

    class MockXHR {
      upload: Record<string, any> = {};
      status = 200;
      responseText = JSON.stringify({ success: true });
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      addEventListener() {}
      removeEventListener() {}
      open() {}
      setRequestHeader() {}
      send(body: FormData) {
        const paths = JSON.parse(String(body.get('paths') || '[]')) as string[];
        setTimeout(() => {
          if (failSecondFileOnce && paths.includes('b.txt.abenc')) {
            failSecondFileOnce = false;
            this.status = 400;
            this.responseText = JSON.stringify({ error: 'Simulated rejection' });
            this.onload?.();
            return;
          }
          this.status = 200;
          this.onload?.();
        }, 5);
      }
      abort() {
        this.onabort?.();
      }
    }
    (globalThis as any).XMLHttpRequest = MockXHR;

    const secretPassphrase = 'ultra-secret-passphrase-xyz';
    const toasts: string[] = [];
    const manager = managerMod.createTransferManager({
      encryptionSemaphore: new downloadMod.AsyncSemaphore(2),
      callbacks: {
        onToast: (message) => toasts.push(message),
      },
    });

    const items = [
      { file: new File(['aaa'], 'a.txt', { type: 'text/plain' }), relativePath: 'a.txt' },
      { file: new File(['bbb'], 'b.txt', { type: 'text/plain' }), relativePath: 'b.txt' },
      { file: new File(['ccc'], 'c.txt', { type: 'text/plain' }), relativePath: 'c.txt' },
    ];

    const jobId = manager.enqueueUpload({
      items,
      sender: 'TestMac',
      options: {
        e2ee: {
          passphrase: secretPassphrase,
          encryptFile: mockEncrypt,
        },
      },
    });

    // Snapshot must NEVER contain the passphrase
    assert.ok(!JSON.stringify(manager.getSnapshot()).includes(secretPassphrase));

    await waitFor(() => manager.getSnapshot().jobs[0]?.status === 'partial');
    assert.deepEqual(encryptedHistory.sort(), ['a.txt', 'b.txt', 'c.txt']);
    assert.ok(!JSON.stringify(manager.getSnapshot()).includes(secretPassphrase));
    assert.ok(toasts.every((t) => !t.includes(secretPassphrase)));

    // Retry must re-encrypt ONLY the failed original file (b.txt, NOT b.txt.abenc)
    encryptedHistory.length = 0;
    manager.retryTransfer(jobId);
    await waitFor(() => manager.getSnapshot().jobs[0]?.status === 'completed');
    assert.deepEqual(encryptedHistory, ['b.txt']);
    assert.ok(!JSON.stringify(manager.getSnapshot()).includes(secretPassphrase));
    assert.ok(toasts.every((t) => !t.includes(secretPassphrase)));

    manager.dismissTransfer(jobId);
    assert.equal(manager.getSnapshot().jobs.length, 0);
  });

  it('throttles and deduplicates progress updates for multi-thousand-chunk determinate streams', async () => {
    const chunkCount = 2000;
    const chunkSize = 16;
    const totalBytes = chunkCount * chunkSize;
    const expected = new Uint8Array(totalBytes);
    for (let i = 0; i < totalBytes; i++) {
      expected[i] = i & 0xff;
    }

    const originalPerfNow = performance.now.bind(performance);
    let fakeNow = 1000;
    performance.now = () => fakeNow;

    try {
      // 1. Multi-interval stream (2,000 chunks, 1ms per chunk -> 2,000ms total)
      const timedStream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let i = 0; i < chunkCount; i++) {
            controller.enqueue(expected.subarray(i * chunkSize, (i + 1) * chunkSize));
          }
          controller.close();
        },
      });
      const baseReader = timedStream.getReader();
      const timedResponse = {
        headers: new Headers({ 'content-length': String(totalBytes) }),
        body: {
          getReader() {
            return {
              async read() {
                const res = await baseReader.read();
                if (!res.done) {
                  fakeNow += 1;
                }
                return res;
              },
            };
          },
        },
      } as unknown as Response;

      const timedEvents: Array<{ loaded: number; total: number; percent: number | null; at: number }> = [];
      const mergedTimed = await e2eeMod.readResponseWithProgress(timedResponse, undefined, (p) => {
        timedEvents.push({ ...p, at: fakeNow });
      });

      assert.deepEqual(mergedTimed, expected);
      assert.deepEqual(
        { loaded: timedEvents[0].loaded, total: timedEvents[0].total, percent: timedEvents[0].percent },
        { loaded: 0, total: totalBytes, percent: 0 }
      );
      const lastTimed = timedEvents[timedEvents.length - 1];
      assert.deepEqual(
        { loaded: lastTimed.loaded, total: lastTimed.total, percent: lastTimed.percent },
        { loaded: totalBytes, total: totalBytes, percent: 100 }
      );
      assert.ok(
        timedEvents.length > 2 && timedEvents.length <= 101,
        `Expected bounded intermediate callbacks (3..101), got ${timedEvents.length}`
      );
      for (let i = 1; i < timedEvents.length; i++) {
        assert.ok(
          (timedEvents[i].percent as number) >= (timedEvents[i - 1].percent as number),
          'Percentages must be monotonic'
        );
      }
      // All intermediate emissions (excluding final completion) must be >= 100ms apart and strictly increase percent
      for (let i = 1; i < timedEvents.length - 1; i++) {
        assert.ok(
          timedEvents[i].at - timedEvents[i - 1].at >= 100,
          `Intermediate emit ${i} fired too early (${timedEvents[i].at - timedEvents[i - 1].at}ms)`
        );
        assert.ok(
          (timedEvents[i].percent as number) > (timedEvents[i - 1].percent as number),
          `Intermediate emit ${i} repeated percent ${timedEvents[i].percent}`
        );
      }

      // 2. Fast stream finishing in under 100ms still emits initial 0% and final 100%
      fakeNow = 5000;
      const fastResponse = new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (let i = 0; i < chunkCount; i++) {
              controller.enqueue(expected.subarray(i * chunkSize, (i + 1) * chunkSize));
            }
            controller.close();
          },
        }),
        { headers: { 'content-length': String(totalBytes) } }
      );
      const fastEvents: Array<{ loaded: number; total: number; percent: number | null }> = [];
      const mergedFast = await e2eeMod.readResponseWithProgress(fastResponse, undefined, (p) => {
        fastEvents.push(p);
      });
      assert.deepEqual(mergedFast, expected);
      assert.equal(fastEvents.length, 2);
      assert.deepEqual(fastEvents[0], { loaded: 0, total: totalBytes, percent: 0 });
      assert.deepEqual(fastEvents[1], { loaded: totalBytes, total: totalBytes, percent: 100 });

      // 3. Slow stream where >= 100ms elapses without integer percentage change suppresses duplicates
      fakeNow = 10000;
      const slowChunks = [new Uint8Array(1), new Uint8Array(1), new Uint8Array(1), new Uint8Array(2)];
      let slowIdx = 0;
      const slowResponse = {
        headers: new Headers({ 'content-length': '1000' }),
        body: {
          getReader() {
            return {
              async read() {
                if (slowIdx >= slowChunks.length) return { done: true, value: undefined };
                fakeNow += 150;
                return { done: false, value: slowChunks[slowIdx++] };
              },
            };
          },
        },
      } as unknown as Response;

      const slowEvents: Array<{ loaded: number; total: number; percent: number | null }> = [];
      const mergedSlow = await e2eeMod.readResponseWithProgress(slowResponse, undefined, (p) => {
        slowEvents.push(p);
      });
      assert.equal(mergedSlow.byteLength, 5);
      // 0% initial, chunks 1..3 (loaded 1,2,3 / 1000 -> rounds to 0%) suppressed, chunk 4 (5/1000 -> 1%) emitted, final 100%
      assert.deepEqual(slowEvents, [
        { loaded: 0, total: 1000, percent: 0 },
        { loaded: 5, total: 1000, percent: 1 },
        { loaded: 5, total: 1000, percent: 100 },
      ]);
    } finally {
      performance.now = originalPerfNow;
    }
  });

  it('throttles indeterminate streams, preserves null percent, and handles empty or oversized streams', async () => {
    const originalPerfNow = performance.now.bind(performance);
    let fakeNow = 2000;
    performance.now = () => fakeNow;

    try {
      // 1. Indeterminate stream (total === 0): percent stays null during loop, time-throttled >= 100ms
      const chunkCount = 20;
      const chunkSize = 32;
      const expected = new Uint8Array(chunkCount * chunkSize);
      for (let i = 0; i < expected.length; i++) {
        expected[i] = (i * 7) & 0xff;
      }

      let idx = 0;
      const indeterminateResponse = {
        headers: new Headers(),
        body: {
          getReader() {
            return {
              async read() {
                if (idx >= chunkCount) return { done: true, value: undefined };
                fakeNow += 25;
                const chunk = expected.subarray(idx * chunkSize, (idx + 1) * chunkSize);
                idx++;
                return { done: false, value: chunk };
              },
            };
          },
        },
      } as unknown as Response;

      const indetEvents: Array<{ loaded: number; total: number; percent: number | null; at: number }> = [];
      const mergedIndet = await e2eeMod.readResponseWithProgress(indeterminateResponse, undefined, (p) => {
        indetEvents.push({ ...p, at: fakeNow });
      });

      assert.deepEqual(mergedIndet, expected);
      assert.equal(indetEvents[0].percent, null);
      assert.equal(indetEvents[0].loaded, 0);
      assert.equal(indetEvents[0].total, 0);
      assert.ok(
        indetEvents.length > 2 && indetEvents.length < chunkCount,
        `Expected time-throttled callbacks, got ${indetEvents.length}`
      );
      for (let i = 1; i < indetEvents.length - 1; i++) {
        assert.equal(indetEvents[i].percent, null);
        assert.equal(indetEvents[i].total, 0);
        assert.ok(indetEvents[i].at - indetEvents[i - 1].at >= 100);
        assert.ok(indetEvents[i].loaded > indetEvents[i - 1].loaded);
      }
      const finalIndet = indetEvents[indetEvents.length - 1];
      assert.deepEqual(
        { loaded: finalIndet.loaded, total: finalIndet.total, percent: finalIndet.percent },
        { loaded: expected.byteLength, total: expected.byteLength, percent: 100 }
      );

      // 2. Empty stream (loaded === 0, total === 0) keeps percent: null without division errors
      const emptyResponse = new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.close();
          },
        })
      );
      const emptyEvents: Array<{ loaded: number; total: number; percent: number | null }> = [];
      const mergedEmpty = await e2eeMod.readResponseWithProgress(emptyResponse, undefined, (p) => {
        emptyEvents.push(p);
      });
      assert.equal(mergedEmpty.byteLength, 0);
      assert.deepEqual(emptyEvents, [
        { loaded: 0, total: 0, percent: null },
        { loaded: 0, total: 0, percent: null },
      ]);

      // 3. Oversized stream (loaded > total) clamps percent at 100
      fakeNow = 8000;
      const oversizedChunks = [new Uint8Array(60), new Uint8Array(60), new Uint8Array(60)];
      let overIdx = 0;
      const oversizedResponse = {
        headers: new Headers({ 'content-length': '100' }),
        body: {
          getReader() {
            return {
              async read() {
                if (overIdx >= oversizedChunks.length) return { done: true, value: undefined };
                fakeNow += 150;
                return { done: false, value: oversizedChunks[overIdx++] };
              },
            };
          },
        },
      } as unknown as Response;

      const oversizedEvents: Array<{ loaded: number; total: number; percent: number | null }> = [];
      const mergedOversized = await e2eeMod.readResponseWithProgress(oversizedResponse, undefined, (p) => {
        oversizedEvents.push(p);
      });
      assert.equal(mergedOversized.byteLength, 180);
      assert.ok(oversizedEvents.every((e) => e.percent !== null && e.percent <= 100));
      assert.deepEqual(oversizedEvents, [
        { loaded: 0, total: 100, percent: 0 },
        { loaded: 60, total: 100, percent: 60 },
        { loaded: 120, total: 100, percent: 100 },
        { loaded: 180, total: 100, percent: 100 },
      ]);
    } finally {
      performance.now = originalPerfNow;
    }
  });

  it('flushes trailing progress when a stream pauses mid-transfer and cancels pending timers on error', async () => {
    // 1. Stream delivers 50% immediately and pauses before finishing
    const streamControl: { finish?: () => void } = {};
    const half = new Uint8Array(32).fill(1);
    const secondHalf = new Uint8Array(32).fill(2);
    const pausedResponse = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(half);
          streamControl.finish = () => {
            controller.enqueue(secondHalf);
            controller.close();
          };
        },
      }),
      { headers: { 'content-length': '64' } }
    );

    const pausedEvents: Array<{ loaded: number; total: number; percent: number | null }> = [];
    const readPromise = e2eeMod.readResponseWithProgress(pausedResponse, undefined, (p) => {
      pausedEvents.push(p);
    });

    await waitFor(() => pausedEvents.some((e) => e.percent === 50), 1000);
    assert.deepEqual(pausedEvents, [
      { loaded: 0, total: 64, percent: 0 },
      { loaded: 32, total: 64, percent: 50 },
    ]);

    streamControl.finish?.();
    const mergedPaused = await readPromise;
    assert.equal(mergedPaused.byteLength, 64);
    assert.deepEqual(pausedEvents[pausedEvents.length - 1], { loaded: 64, total: 64, percent: 100 });

    // 2. Stream errors while a trailing timer is pending -> timer must be cleared
    let chunkDelivered = false;
    const errorResponse = {
      headers: new Headers({ 'content-length': '64' }),
      body: {
        getReader() {
          return {
            async read() {
              if (!chunkDelivered) {
                chunkDelivered = true;
                return { done: false, value: half };
              }
              throw new Error('Simulated stream abort');
            },
          };
        },
      },
    } as unknown as Response;

    const errorEvents: Array<{ loaded: number; total: number; percent: number | null }> = [];
    await assert.rejects(
      () =>
        e2eeMod.readResponseWithProgress(errorResponse, undefined, (p) => {
          errorEvents.push(p);
        }),
      /Simulated stream abort/
    );
    await delay(150);
    assert.deepEqual(errorEvents, [{ loaded: 0, total: 64, percent: 0 }]);
  });
});
