import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { renameVaultItem, selectRenameInput } from '../src/utils/vaultRename.ts';

function createMockInput() {
  const calls: Array<{ method: string; args?: unknown[] }> = [];
  const input = {
    focus() {
      calls.push({ method: 'focus' });
    },
    select() {
      calls.push({ method: 'select' });
    },
    setSelectionRange(start: number, end: number) {
      calls.push({ method: 'setSelectionRange', args: [start, end] });
    },
  };
  return { input: input as unknown as HTMLInputElement, calls };
}

describe('vaultRename', () => {
  describe('selectRenameInput', () => {
    it('is a no-op when input is null', () => {
      assert.doesNotThrow(() => selectRenameInput(null, 'photo.png', false));
    });

    it('focuses and selects filename stem for files with extensions', () => {
      const { input, calls } = createMockInput();
      selectRenameInput(input, 'report.final.pdf', false);
      assert.deepEqual(calls, [
        { method: 'focus' },
        { method: 'setSelectionRange', args: [0, 12] },
      ]);
    });

    it('selects full name for directories even when name contains a dot', () => {
      const { input, calls } = createMockInput();
      selectRenameInput(input, 'release.v2', true);
      assert.deepEqual(calls, [
        { method: 'focus' },
        { method: 'select' },
      ]);
    });

    it('selects full name for dotfiles and extensionless files', () => {
      const dotfile = createMockInput();
      selectRenameInput(dotfile.input, '.gitignore', false);
      assert.deepEqual(dotfile.calls, [
        { method: 'focus' },
        { method: 'select' },
      ]);

      const plain = createMockInput();
      selectRenameInput(plain.input, 'README', false);
      assert.deepEqual(plain.calls, [
        { method: 'focus' },
        { method: 'select' },
      ]);
    });
  });

  describe('renameVaultItem', () => {
    const originalFetch = globalThis.fetch;
    const originalWindow = globalThis.window;

    beforeEach(() => {
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        writable: true,
        value: {
          location: {
            protocol: 'http:',
            origin: 'http://localhost:5050',
          },
        },
      });
    });

    afterEach(() => {
      globalThis.fetch = originalFetch;
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        writable: true,
        value: originalWindow,
      });
    });

    it('posts to /api/files/rename and returns server newName on success', async () => {
      let capturedUrl = '';
      let capturedInit: RequestInit | undefined;
      globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
        capturedUrl = String(url);
        capturedInit = init;
        return new Response(JSON.stringify({ newName: 'renamed (1).txt' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch;

      const result = await renameVaultItem('notes/draft.txt', 'renamed.txt');
      assert.equal(capturedUrl, 'http://localhost:5050/api/files/rename');
      assert.equal(capturedInit?.method, 'POST');
      assert.deepEqual(JSON.parse(String(capturedInit?.body)), {
        path: 'notes/draft.txt',
        newName: 'renamed.txt',
      });
      assert.deepEqual(result, { ok: true, newName: 'renamed (1).txt' });
    });

    it('falls back to requested newName when server response omits newName', async () => {
      globalThis.fetch = (async () => new Response('{}', { status: 200 })) as typeof fetch;

      const result = await renameVaultItem('draft.txt', 'final.txt');
      assert.deepEqual(result, { ok: true, newName: 'final.txt' });
    });

    it('returns error message when server responds with non-OK status', async () => {
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ error: 'Name already exists' }), {
          status: 409,
          headers: { 'Content-Type': 'application/json' },
        })) as typeof fetch;

      const result = await renameVaultItem('draft.txt', 'existing.txt');
      assert.deepEqual(result, { ok: false, error: 'Name already exists' });
    });

    it('returns ok false with undefined error on network rejection', async () => {
      globalThis.fetch = (async () => {
        throw new Error('offline');
      }) as typeof fetch;

      const result = await renameVaultItem('draft.txt', 'final.txt');
      assert.deepEqual(result, { ok: false });
    });
  });
});
