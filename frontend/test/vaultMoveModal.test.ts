import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  SUPPORTED_LOCALES,
  loadLocaleCatalog,
  translate,
} from '../src/i18n/locale.ts';
import {
  fetchVaultDirectoryListing,
  moveVaultItemRequest,
} from '../src/utils/vaultExplorerActions.ts';

const originalFetch = globalThis.fetch;
const originalWindow = globalThis.window;
const originalLocalStorage = globalThis.localStorage;

beforeEach(() => {
  const storage = new Map<string, string>();
  const mockStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      storage.set(key, String(value));
    },
    removeItem: (key: string) => {
      storage.delete(key);
    },
    clear: () => {
      storage.clear();
    },
    key: (index: number) => [...storage.keys()][index] ?? null,
    get length() {
      return storage.size;
    },
  } as Storage;

  Object.defineProperty(globalThis, 'window', {
    value: {
      location: { origin: 'http://localhost:5050', protocol: 'http:', host: 'localhost:5050' },
      localStorage: mockStorage,
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'localStorage', {
    value: mockStorage,
    configurable: true,
    writable: true,
  });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalWindow === undefined) {
    delete (globalThis as { window?: unknown }).window;
  } else {
    Object.defineProperty(globalThis, 'window', {
      value: originalWindow,
      configurable: true,
      writable: true,
    });
  }
  if (originalLocalStorage === undefined) {
    delete (globalThis as { localStorage?: unknown }).localStorage;
  } else {
    Object.defineProperty(globalThis, 'localStorage', {
      value: originalLocalStorage,
      configurable: true,
      writable: true,
    });
  }
});

describe('VaultMoveModal directory listing and move error handling', () => {
  it('fetches subfolder listings and surfaces server errors, 404s, and retry recovery via fetchVaultDirectoryListing', async () => {
    let attempt = 0;
    globalThis.fetch = (async () => {
      attempt += 1;
      if (attempt === 1) {
        return new Response(JSON.stringify({ error: 'Vault backend unavailable' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (attempt === 2) {
        return new Response('Not Found', { status: 404 });
      }
      return new Response(
        JSON.stringify({
          files: [
            { name: 'Archive', isDirectory: true, size: 0, mtime: 0, path: 'docs/Archive' },
            { name: 'notes.txt', isDirectory: false, size: 42, mtime: 0, path: 'docs/notes.txt' },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    const failedRes = await fetchVaultDirectoryListing('docs');
    assert.deepEqual(failedRes, { ok: false, error: 'Vault backend unavailable' });

    const notFoundRes = await fetchVaultDirectoryListing('docs');
    assert.deepEqual(notFoundRes, { ok: false, notFound: true });

    const retryRes = await fetchVaultDirectoryListing('docs');
    assert.equal(retryRes.ok, true);
    if (retryRes.ok) {
      const subfolders = retryRes.files.filter((entry) => Boolean(entry.isDirectory));
      assert.equal(subfolders.length, 1);
      assert.equal(subfolders[0].name, 'Archive');
    }
  });

  it('propagates AbortError when subfolder fetch is aborted during breadcrumb navigation', async () => {
    const controller = new AbortController();
    globalThis.fetch = ((_input: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      })) as typeof fetch;

    const pending = fetchVaultDirectoryListing('projects/2026', controller.signal);
    controller.abort();

    await assert.rejects(pending, { name: 'AbortError' });
    assert.equal(controller.signal.aborted, true);
  });

  it('separates full move success from partial bulk-move failure and preserves unmoved items for retry', async () => {
    const requestedSources: string[] = [];
    let failSecond = true;

    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { sourcePath?: string; targetDir?: string };
      const sourcePath = body.sourcePath ?? '';
      requestedSources.push(sourcePath);

      if (sourcePath === 'b.txt' && failSecond) {
        return new Response(JSON.stringify({ error: 'Destination already exists' }), {
          status: 409,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          oldPath: sourcePath,
          newPath: `${body.targetDir}/${sourcePath}`,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    const initialItems = [
      { relPath: 'a.txt', name: 'a.txt', isDirectory: false },
      { relPath: 'b.txt', name: 'b.txt', isDirectory: false },
      { relPath: 'c.txt', name: 'c.txt', isDirectory: false },
    ];

    // First attempt: a.txt succeeds, b.txt fails -> partial move with [a.txt] moved
    const movedFirstPass: typeof initialItems = [];
    let firstPassError: string | undefined;
    for (const item of initialItems) {
      const res = await moveVaultItemRequest(item.relPath, 'archive');
      if (!res.ok) {
        firstPassError = res.error;
        break;
      }
      movedFirstPass.push(item);
    }

    assert.equal(movedFirstPass.length, 1);
    assert.equal(movedFirstPass[0].relPath, 'a.txt');
    assert.equal(firstPassError, 'Destination already exists');

    // Prune moved items from remaining moveTargets and retry
    const movedSet = new Set(movedFirstPass.map((i) => i.relPath));
    const remainingItems = initialItems.filter((i) => !movedSet.has(i.relPath));
    assert.deepEqual(
      remainingItems.map((i) => i.relPath),
      ['b.txt', 'c.txt']
    );

    failSecond = false;
    requestedSources.length = 0;
    const movedSecondPass: typeof initialItems = [];
    for (const item of remainingItems) {
      const res = await moveVaultItemRequest(item.relPath, 'archive');
      assert.equal(res.ok, true);
      movedSecondPass.push(item);
    }

    assert.equal(movedSecondPass.length, 2);
    assert.deepEqual(requestedSources, ['b.txt', 'c.txt']);
  });

  it('wires partial move and folder-load error recovery cleanly in VaultMoveModal and FileTransfer', () => {
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const modalSrc = fs.readFileSync(
      path.resolve(testDir, '../src/components/VaultMoveModal.tsx'),
      'utf8'
    );
    const transferSrc = fs.readFileSync(
      path.resolve(testDir, '../src/components/FileTransfer.tsx'),
      'utf8'
    );

    // Subfolder load error state, retry counter, and fetchVaultDirectoryListing reuse
    assert.ok(modalSrc.includes('fetchVaultDirectoryListing('));
    assert.ok(modalSrc.includes('loadError'));
    assert.ok(modalSrc.includes('loadErrorIsServer'));
    assert.ok(modalSrc.includes('loadAttempt'));
    assert.ok(modalSrc.includes('data-testid="vault-move-load-error"'));
    assert.ok(modalSrc.includes('data-testid="vault-move-retry-btn"'));
    assert.ok(modalSrc.includes("t('common.retry')"));
    assert.ok(modalSrc.includes("t('fileTransfer.vaultLoadErrorTitle')"));
    assert.ok(modalSrc.includes('!loadError'));

    // Ensure load error branch appears before the empty subfolders branch
    const loadErrorIdx = modalSrc.indexOf('loadError ?');
    const emptyFoldersIdx = modalSrc.indexOf('folders.length === 0 ?');
    assert.ok(loadErrorIdx !== -1 && emptyFoldersIdx !== -1 && loadErrorIdx < emptyFoldersIdx);

    // Partial bulk-move separation from full success
    assert.ok(modalSrc.includes('onPartialMoved?:'));
    assert.ok(modalSrc.includes('onPartialMoved?.(browseDir, movedItems)'));
    assert.ok(modalSrc.includes("t('fileTransfer.movePartialError'"));
    assert.ok(modalSrc.includes('onMoved(browseDir, movedItems.length)'));

    // FileTransfer handles onPartialMoved by pruning moved items without success toast
    assert.ok(transferSrc.includes('onPartialMoved={handleMoveModalPartial}'));
    assert.ok(transferSrc.includes('const handleMoveModalPartial = useCallback('));
  });

  it('provides localized fileTransfer.movePartialError across all 8 locales with {count} and {error}', async () => {
    await Promise.all(SUPPORTED_LOCALES.map((locale) => loadLocaleCatalog(locale)));

    for (const locale of SUPPORTED_LOCALES) {
      const formatted = translate(locale, 'fileTransfer.movePartialError', {
        count: 2,
        error: 'Conflict',
      });
      assert.ok(formatted.includes('2'), `${locale}: movePartialError must include count`);
      assert.ok(formatted.includes('Conflict'), `${locale}: movePartialError must include error`);
      assert.notEqual(formatted, 'fileTransfer.movePartialError');
    }
  });
});
