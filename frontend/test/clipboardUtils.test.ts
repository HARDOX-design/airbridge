import assert from 'node:assert/strict';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer, type ViteDevServer } from 'vite';
import { sanitizeClipboardItems } from '../src/utils/historyStore.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');

describe('clipboard utilities, delete authorization, search filtering, and historyStore fromId', () => {
  let vite: ViteDevServer;
  let clipboardMod: typeof import('../src/utils/clipboard.ts');

  before(async () => {
    vite = await createServer({
      root: frontendRoot,
      server: { middlewareMode: true, hmr: false },
      appType: 'custom',
      logLevel: 'silent',
    });
    clipboardMod = (await vite.ssrLoadModule(
      '/src/utils/clipboard.ts'
    )) as typeof import('../src/utils/clipboard.ts');
  });

  after(async () => {
    await vite?.close();
  });

  describe('readTextFromClipboard', () => {
    const origWindowDesc = Object.getOwnPropertyDescriptor(globalThis, 'window');
    const origNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

    const restoreGlobals = () => {
      if (origWindowDesc) {
        Object.defineProperty(globalThis, 'window', origWindowDesc);
      } else {
        delete (globalThis as Record<string, unknown>).window;
      }
      if (origNavigatorDesc) {
        Object.defineProperty(globalThis, 'navigator', origNavigatorDesc);
      } else {
        delete (globalThis as Record<string, unknown>).navigator;
      }
    };

    it('returns unsupported on non-secure HTTP origins', async () => {
      try {
        Object.defineProperty(globalThis, 'window', {
          value: { isSecureContext: false },
          configurable: true,
        });
        Object.defineProperty(globalThis, 'navigator', {
          value: { clipboard: { readText: async () => 'hello' } },
          configurable: true,
        });
        const result = await clipboardMod.readTextFromClipboard();
        assert.deepEqual(result, { ok: false, reason: 'unsupported' });
      } finally {
        restoreGlobals();
      }
    });

    it('returns unsupported when navigator.clipboard.readText is unavailable', async () => {
      try {
        Object.defineProperty(globalThis, 'window', {
          value: { isSecureContext: true },
          configurable: true,
        });
        Object.defineProperty(globalThis, 'navigator', {
          value: {},
          configurable: true,
        });
        const result = await clipboardMod.readTextFromClipboard();
        assert.deepEqual(result, { ok: false, reason: 'unsupported' });
      } finally {
        restoreGlobals();
      }
    });

    it('returns ok with clipboard text when readText succeeds', async () => {
      try {
        Object.defineProperty(globalThis, 'window', {
          value: { isSecureContext: true },
          configurable: true,
        });
        Object.defineProperty(globalThis, 'navigator', {
          value: { clipboard: { readText: async () => '  https://airbridge.local/docs  ' } },
          configurable: true,
        });
        const result = await clipboardMod.readTextFromClipboard();
        assert.deepEqual(result, { ok: true, text: '  https://airbridge.local/docs  ' });
      } finally {
        restoreGlobals();
      }
    });

    it('returns empty when clipboard text is blank or whitespace-only', async () => {
      try {
        Object.defineProperty(globalThis, 'window', {
          value: { isSecureContext: true },
          configurable: true,
        });
        Object.defineProperty(globalThis, 'navigator', {
          value: { clipboard: { readText: async () => '   \n\t  ' } },
          configurable: true,
        });
        const result = await clipboardMod.readTextFromClipboard();
        assert.deepEqual(result, { ok: false, reason: 'empty' });
      } finally {
        restoreGlobals();
      }
    });

    it('returns permission-denied on NotAllowedError or SecurityError', async () => {
      try {
        Object.defineProperty(globalThis, 'window', {
          value: { isSecureContext: true },
          configurable: true,
        });
        Object.defineProperty(globalThis, 'navigator', {
          value: {
            clipboard: {
              readText: async () => {
                const err = new Error('Permission denied');
                err.name = 'NotAllowedError';
                throw err;
              },
            },
          },
          configurable: true,
        });
        const result = await clipboardMod.readTextFromClipboard();
        assert.deepEqual(result, { ok: false, reason: 'permission-denied' });
      } finally {
        restoreGlobals();
      }
    });
  });

  describe('canDeleteClipboardItem', () => {
    it('allows host to delete any item including legacy entries without fromId', () => {
      assert.equal(clipboardMod.canDeleteClipboardItem({}, true, 'host-1'), true);
      assert.equal(clipboardMod.canDeleteClipboardItem({ fromId: 'peer-2' }, true, 'host-1'), true);
    });

    it('allows peers to delete only items matching their own device ID', () => {
      assert.equal(clipboardMod.canDeleteClipboardItem({ fromId: 'peer-1' }, false, 'peer-1'), true);
      assert.equal(clipboardMod.canDeleteClipboardItem({ fromId: 'peer-2' }, false, 'peer-1'), false);
      assert.equal(clipboardMod.canDeleteClipboardItem({}, false, 'peer-1'), false);
      assert.equal(clipboardMod.canDeleteClipboardItem({ fromId: 'peer-1' }, false, ''), false);
    });
  });

  describe('filterClipboardItems', () => {
    const sampleItems = [
      { id: '1', text: '842916', from: 'Pixel 9', fromId: 'dev-1' },
      { id: '2', text: 'https://airbridge.local/docs/lan-setup', from: 'MacBook Pro', fromId: 'dev-2' },
      { id: '3', text: '', from: 'iPhone', fromId: 'dev-3', filename: 'architecture-diagram.png' },
    ];

    it('returns all items when query is empty or whitespace', () => {
      assert.equal(clipboardMod.filterClipboardItems(sampleItems, '').length, 3);
      assert.equal(clipboardMod.filterClipboardItems(sampleItems, '   ').length, 3);
    });

    it('matches by text snippet, sender name, or image filename case-insensitively', () => {
      assert.deepEqual(
        clipboardMod.filterClipboardItems(sampleItems, '8429').map((i) => i.id),
        ['1']
      );
      assert.deepEqual(
        clipboardMod.filterClipboardItems(sampleItems, 'macbook').map((i) => i.id),
        ['2']
      );
      assert.deepEqual(
        clipboardMod.filterClipboardItems(sampleItems, 'DIAGRAM.PNG').map((i) => i.id),
        ['3']
      );
      assert.deepEqual(clipboardMod.filterClipboardItems(sampleItems, 'nonexistent'), []);
    });

    it('resolves sender nicknames/aliases and matches them in filterClipboardItems while preserving legacy fallback', () => {
      const peerPreferences = {
        'dev-1': {
          deviceId: 'dev-1',
          isFavorite: true,
          nickname: 'Pocket Pixel',
          lastKnownName: 'Pixel 9',
          lastKnownOs: 'Android',
          pinnedAt: 100,
          lastSeenAt: 1000,
        },
      };
      const roomDirectory = [
        {
          deviceId: 'dev-2',
          lastKnownName: 'MacBook Pro',
          roomAlias: 'Studio Host',
        },
      ];
      const itemsWithLegacy = [
        ...sampleItems,
        { id: '4', text: 'legacy clip', from: 'Old iPad' },
      ];

      assert.equal(
        clipboardMod.resolveClipboardSenderName(itemsWithLegacy[0], {
          peerPreferences,
          roomDirectory,
        }),
        'Pocket Pixel'
      );
      assert.equal(
        clipboardMod.resolveClipboardSenderName(itemsWithLegacy[1], {
          peerPreferences,
          roomDirectory,
        }),
        'Studio Host'
      );
      assert.equal(
        clipboardMod.resolveClipboardSenderName(itemsWithLegacy[3], {
          peerPreferences,
          roomDirectory,
        }),
        'Old iPad'
      );

      assert.deepEqual(
        clipboardMod
          .filterClipboardItems(itemsWithLegacy, 'pocket', { peerPreferences, roomDirectory })
          .map((i) => i.id),
        ['1']
      );
      assert.deepEqual(
        clipboardMod
          .filterClipboardItems(itemsWithLegacy, 'studio host', { peerPreferences, roomDirectory })
          .map((i) => i.id),
        ['2']
      );
      assert.deepEqual(
        clipboardMod
          .filterClipboardItems(itemsWithLegacy, 'old ipad', { peerPreferences, roomDirectory })
          .map((i) => i.id),
        ['4']
      );
    });
  });

  describe('sanitizeClipboardItems', () => {
    it('preserves optional fromId and omits blank fromId', () => {
      const sanitized = sanitizeClipboardItems([
        {
          id: 'c1',
          text: 'hello',
          from: 'Pixel 9',
          fromId: '  dev-pixel  ',
          timestamp: 2000,
          isUrl: false,
          isPhone: false,
        },
        {
          id: 'c2',
          text: 'legacy',
          from: 'Old Mac',
          fromId: '   ',
          timestamp: 1000,
          isUrl: false,
          isPhone: false,
        },
      ]);

      assert.equal(sanitized.length, 2);
      assert.equal(sanitized[0].fromId, 'dev-pixel');
      assert.equal('fromId' in sanitized[1], false);
    });
  });
});
