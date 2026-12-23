import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { createServer, type ViteDevServer } from 'vite';

interface MockAnchor {
  href: string;
  download: string;
  style: { display: string };
  clicked: boolean;
  click: () => void;
}

describe('useEncryptedFileDecrypt pipeline', () => {
  let vite: ViteDevServer;
  let e2eeMod: typeof import('../src/utils/e2ee.ts');
  let hookMod: typeof import('../src/hooks/useEncryptedFileDecrypt.ts');

  const originalDocument = (globalThis as any).document;
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;

  let createdAnchors: MockAnchor[] = [];
  let appendedAnchors: MockAnchor[] = [];
  let removedAnchors: MockAnchor[] = [];
  let createdBlobUrls: string[] = [];
  let revokedBlobUrls: string[] = [];

  before(async () => {
    vite = await createServer({
      root: process.cwd(),
      server: { middlewareMode: true },
      appType: 'custom',
      logLevel: 'error',
    });
    e2eeMod = (await vite.ssrLoadModule('/src/utils/e2ee.ts')) as typeof import('../src/utils/e2ee.ts');
    hookMod = (await vite.ssrLoadModule(
      '/src/hooks/useEncryptedFileDecrypt.ts'
    )) as typeof import('../src/hooks/useEncryptedFileDecrypt.ts');
  });

  after(async () => {
    await vite.close();
  });

  beforeEach(() => {
    createdAnchors = [];
    appendedAnchors = [];
    removedAnchors = [];
    createdBlobUrls = [];
    revokedBlobUrls = [];

    (globalThis as any).document = {
      createElement(tag: string) {
        assert.equal(tag, 'a');
        const anchor: MockAnchor = {
          href: '',
          download: '',
          style: { display: '' },
          clicked: false,
          click() {
            this.clicked = true;
          },
        };
        createdAnchors.push(anchor);
        return anchor;
      },
      body: {
        appendChild(el: MockAnchor) {
          appendedAnchors.push(el);
          return el;
        },
        removeChild(el: MockAnchor) {
          removedAnchors.push(el);
          return el;
        },
      },
    };

    URL.createObjectURL = () => {
      const url = `blob:mock-${createdBlobUrls.length + 1}`;
      createdBlobUrls.push(url);
      return url;
    };
    URL.revokeObjectURL = (url: string) => {
      revokedBlobUrls.push(url);
    };
  });

  afterEach(() => {
    if (originalDocument === undefined) {
      delete (globalThis as any).document;
    } else {
      (globalThis as any).document = originalDocument;
    }
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
  });

  function createHarness() {
    let cache: { key: string; bytes: Uint8Array<ArrayBuffer> } | null = null;
    const isDecryptingHistory: boolean[] = [];
    const stageHistory: string[] = [];
    const progressHistory: Array<{ loaded: number; total: number; percent: number | null } | null> = [];
    const errorHistory: string[] = [];
    let passphraseCleared = 0;

    return {
      get cache() {
        return cache;
      },
      isDecryptingHistory,
      stageHistory,
      progressHistory,
      errorHistory,
      get passphraseCleared() {
        return passphraseCleared;
      },
      callbacks: {
        getCache: () => cache,
        setCache: (entry: { key: string; bytes: Uint8Array<ArrayBuffer> } | null) => {
          cache = entry;
        },
        setIsDecrypting: (val: boolean) => {
          isDecryptingHistory.push(val);
        },
        setDecryptStage: (stage: 'idle' | 'downloading' | 'decrypting') => {
          stageHistory.push(stage);
        },
        setDecryptProgress: (progress: { loaded: number; total: number; percent: number | null } | null) => {
          progressHistory.push(progress);
        },
        setDecryptError: (err: string) => {
          errorHistory.push(err);
        },
        clearPassphrase: () => {
          passphraseCleared++;
        },
      },
    };
  }

  it('rejects empty passphrases without fetching ciphertext', async () => {
    const harness = createHarness();
    let fetchCalls = 0;

    const result = await hookMod.executeEncryptedFileDecrypt(
      {
        cacheKey: '/api/files/secret.txt.abenc',
        fallbackName: 'secret.txt.abenc',
        passphrase: '',
        emptyPassphraseError: 'Enter the passphrase used to encrypt this file.',
        fetchCiphertext: async () => {
          fetchCalls++;
          return new Response(new Uint8Array(0));
        },
      },
      harness.callbacks
    );

    assert.equal(result.status, 'error');
    assert.equal(fetchCalls, 0);
    assert.deepEqual(harness.errorHistory, ['Enter the passphrase used to encrypt this file.']);
    assert.deepEqual(harness.isDecryptingHistory, []);
  });

  it('aborts cleanly on DECRYPT_FETCH_ABORT without setting a generic error or caching', async () => {
    const harness = createHarness();

    const result = await hookMod.executeEncryptedFileDecrypt(
      {
        cacheKey: 'share-token-401',
        fallbackName: 'report.pdf.abenc',
        fallbackTotalBytes: 1024,
        passphrase: 'correct-passphrase',
        fetchCiphertext: async () => hookMod.DECRYPT_FETCH_ABORT,
      },
      harness.callbacks
    );

    assert.equal(result.status, 'aborted');
    assert.equal(harness.cache, null);
    assert.deepEqual(harness.errorHistory, ['']);
    assert.deepEqual(harness.isDecryptingHistory, [true, false]);
    assert.deepEqual(harness.stageHistory, ['downloading', 'idle']);
    assert.equal(createdAnchors.length, 0);
  });

  it('caches ciphertext across retries, decrypts, triggers anchor download, and respects revokeAfterMs', async () => {
    const plaintext = new TextEncoder().encode('Confidential LAN payload');
    const originalFile = new File([plaintext], 'notes.txt', { type: 'text/plain' });
    const encryptedFile = await e2eeMod.encryptFileAesGcm(originalFile, 'right-pass');
    const encryptedBytes = new Uint8Array(await encryptedFile.arrayBuffer());

    const harness = createHarness();
    let fetchCalls = 0;

    // 1. First attempt with wrong passphrase fetches and caches ciphertext, then reports error
    const failedResult = await hookMod.executeEncryptedFileDecrypt(
      {
        cacheKey: 'tok-1',
        fallbackName: encryptedFile.name,
        fallbackTotalBytes: encryptedBytes.byteLength,
        passphrase: 'wrong-pass',
        fetchCiphertext: async () => {
          fetchCalls++;
          return new Response(encryptedBytes, {
            status: 200,
            headers: { 'content-length': String(encryptedBytes.byteLength) },
          });
        },
      },
      harness.callbacks
    );

    assert.equal(failedResult.status, 'error');
    assert.equal(fetchCalls, 1);
    assert.equal(harness.cache?.key, 'tok-1');
    assert.equal(harness.cache?.bytes.byteLength, encryptedBytes.byteLength);
    assert.equal(createdAnchors.length, 0);
    assert.equal(harness.passphraseCleared, 0);

    // 2. Retry with right passphrase reuses cached ciphertext without re-fetching
    const onSuccessPayloads: Array<{ name: string; blobUrl: string; durationMs: number }> = [];
    const okResult = await hookMod.executeEncryptedFileDecrypt(
      {
        cacheKey: 'tok-1',
        fallbackName: encryptedFile.name,
        fallbackTotalBytes: encryptedBytes.byteLength,
        passphrase: 'right-pass',
        fetchCiphertext: async () => {
          fetchCalls++;
          return new Response(encryptedBytes);
        },
        onSuccess: ({ decrypted, blobUrl, durationMs }) => {
          onSuccessPayloads.push({ name: decrypted.name, blobUrl, durationMs });
        },
      },
      harness.callbacks
    );

    assert.equal(okResult.status, 'success');
    assert.equal(fetchCalls, 1, 'Retry with matching cacheKey must reuse cached ciphertext');
    assert.equal(createdAnchors.length, 1);
    assert.equal(createdAnchors[0].download, 'notes.txt');
    assert.equal(createdAnchors[0].href, 'blob:mock-1');
    assert.equal(createdAnchors[0].style.display, 'none');
    assert.equal(createdAnchors[0].clicked, true);
    assert.equal(appendedAnchors.length, 1);
    assert.equal(removedAnchors.length, 1);
    assert.equal(harness.passphraseCleared, 1);
    assert.equal(onSuccessPayloads.length, 1);
    assert.equal(onSuccessPayloads[0].name, 'notes.txt');
    assert.equal(onSuccessPayloads[0].blobUrl, 'blob:mock-1');
    assert.ok(onSuccessPayloads[0].durationMs >= 1);

    // Omitting revokeAfterMs leaves blobUrl active
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.deepEqual(revokedBlobUrls, []);

    // 3. Different cacheKey triggers a fresh fetch and revokeAfterMs revokes the new blobUrl
    const okRevokeResult = await hookMod.executeEncryptedFileDecrypt(
      {
        cacheKey: 'tok-2',
        fallbackName: encryptedFile.name,
        fallbackTotalBytes: encryptedBytes.byteLength,
        passphrase: 'right-pass',
        revokeAfterMs: 10,
        fetchCiphertext: async () => {
          fetchCalls++;
          return new Response(encryptedBytes, {
            status: 200,
            headers: { 'content-length': String(encryptedBytes.byteLength) },
          });
        },
      },
      harness.callbacks
    );

    assert.equal(okRevokeResult.status, 'success');
    assert.equal(fetchCalls, 2, 'New cacheKey must fetch fresh ciphertext');
    assert.equal(harness.cache?.key, 'tok-2');
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.deepEqual(revokedBlobUrls, ['blob:mock-2']);
  });
});
