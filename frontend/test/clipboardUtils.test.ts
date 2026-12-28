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

    it('buildRoomDirectoryMap indexes entries by deviceId with first-match semantics and handles empty inputs', () => {
      assert.equal(clipboardMod.buildRoomDirectoryMap(undefined).size, 0);
      assert.equal(clipboardMod.buildRoomDirectoryMap(null).size, 0);
      assert.equal(clipboardMod.buildRoomDirectoryMap([]).size, 0);

      const map = clipboardMod.buildRoomDirectoryMap([
        { deviceId: '', lastKnownName: 'Ignored Blank', roomAlias: 'Blank' },
        { deviceId: 'dev-dup', lastKnownName: 'First Name', roomAlias: 'First Alias' },
        { deviceId: 'dev-dup', lastKnownName: 'Second Name', roomAlias: 'Second Alias' },
        { deviceId: 'dev-2', lastKnownName: 'MacBook Pro', roomAlias: 'Studio Host' },
      ]);

      assert.equal(map.size, 2);
      assert.equal(map.get('dev-dup')?.roomAlias, 'First Alias');
      assert.equal(map.get('dev-dup')?.lastKnownName, 'First Name');
      assert.equal(map.get('dev-2')?.roomAlias, 'Studio Host');
    });

    it('produces identical sender resolution and search filtering for roomDirectory and roomDirectoryMap across edge cases', () => {
      const peerPreferences = {
        'dev-nick': {
          deviceId: 'dev-nick',
          isFavorite: true,
          nickname: 'Pocket Pixel',
          lastKnownName: 'Pixel 9',
          lastKnownOs: 'Android',
          pinnedAt: 100,
          lastSeenAt: 1000,
        },
        'dev-departed-pref': {
          deviceId: 'dev-departed-pref',
          isFavorite: false,
          nickname: 'Old Laptop',
          lastKnownName: 'ThinkPad',
          lastKnownOs: 'Linux',
          pinnedAt: null,
          lastSeenAt: 500,
        },
      };
      const roomDirectory = [
        { deviceId: 'dev-nick', lastKnownName: 'Pixel 9', roomAlias: 'Room Pixel' },
        { deviceId: 'dev-alias', lastKnownName: 'MacBook Pro', roomAlias: 'Studio Host' },
        { deviceId: 'dev-departed', lastKnownName: 'Departed iPad', roomAlias: null },
        { deviceId: 'dev-dup', lastKnownName: 'Duplicate A', roomAlias: 'First Duplicate' },
        { deviceId: 'dev-dup', lastKnownName: 'Duplicate B', roomAlias: 'Second Duplicate' },
      ];
      const roomDirectoryMap = clipboardMod.buildRoomDirectoryMap(roomDirectory);

      const items = [
        { id: '1', text: 'nick item', from: 'Pixel 9', fromId: 'dev-nick' },
        { id: '2', text: 'alias item', from: 'MacBook Pro', fromId: 'dev-alias' },
        { id: '3', text: 'departed dir item', from: '', fromId: 'dev-departed' },
        { id: '4', text: 'departed pref item', from: 'ThinkPad', fromId: 'dev-departed-pref' },
        { id: '5', text: 'unknown peer item', from: 'Guest Phone', fromId: 'dev-unknown' },
        { id: '6', text: 'legacy missing fromId', from: 'Old iPad' },
        { id: '7', text: 'legacy blank fromId', from: 'Blank Sender', fromId: '   ' },
        { id: '8', text: 'duplicate deviceId', from: 'Duplicate Raw', fromId: 'dev-dup' },
      ];

      for (const item of items) {
        const fromArray = clipboardMod.resolveClipboardSenderName(item, {
          peerPreferences,
          roomDirectory,
        });
        const fromMap = clipboardMod.resolveClipboardSenderName(item, {
          peerPreferences,
          roomDirectoryMap,
        });
        assert.equal(fromMap, fromArray, `Mismatch for item ${item.id}`);
      }

      assert.equal(
        clipboardMod.resolveClipboardSenderName(items[0], { peerPreferences, roomDirectoryMap }),
        'Pocket Pixel'
      );
      assert.equal(
        clipboardMod.resolveClipboardSenderName(items[1], { peerPreferences, roomDirectoryMap }),
        'Studio Host'
      );
      assert.equal(
        clipboardMod.resolveClipboardSenderName(items[2], { peerPreferences, roomDirectoryMap }),
        'Departed iPad'
      );
      assert.equal(
        clipboardMod.resolveClipboardSenderName(items[3], { peerPreferences, roomDirectoryMap }),
        'Old Laptop'
      );
      assert.equal(
        clipboardMod.resolveClipboardSenderName(items[4], { peerPreferences, roomDirectoryMap }),
        'Guest Phone'
      );
      assert.equal(
        clipboardMod.resolveClipboardSenderName(items[5], { peerPreferences, roomDirectoryMap }),
        'Old iPad'
      );
      assert.equal(
        clipboardMod.resolveClipboardSenderName(items[6], { peerPreferences, roomDirectoryMap }),
        'Blank Sender'
      );
      assert.equal(
        clipboardMod.resolveClipboardSenderName(items[7], { peerPreferences, roomDirectoryMap }),
        'First Duplicate'
      );

      for (const query of ['pocket', 'studio host', 'departed ipad', 'old laptop', 'first duplicate', 'second duplicate', 'old ipad']) {
        assert.deepEqual(
          clipboardMod
            .filterClipboardItems(items, query, { peerPreferences, roomDirectoryMap })
            .map((i) => i.id),
          clipboardMod
            .filterClipboardItems(items, query, { peerPreferences, roomDirectory })
            .map((i) => i.id),
          `Filter mismatch for query "${query}"`
        );
      }

      // Empty map falls back cleanly to peerPreferences or raw item.from
      const emptyMap = clipboardMod.buildRoomDirectoryMap([]);
      assert.equal(
        clipboardMod.resolveClipboardSenderName(items[0], { peerPreferences, roomDirectoryMap: emptyMap }),
        'Pocket Pixel'
      );
      assert.equal(
        clipboardMod.resolveClipboardSenderName(items[1], { peerPreferences, roomDirectoryMap: emptyMap }),
        'MacBook Pro'
      );
    });

    it('uses roomDirectoryMap without scanning roomDirectory when both are passed', () => {
      const roomDirectory = [
        { deviceId: 'dev-2', lastKnownName: 'MacBook Pro', roomAlias: 'Studio Host' },
      ];
      const roomDirectoryMap = clipboardMod.buildRoomDirectoryMap(roomDirectory);
      const poisonedDirectory = new Proxy(roomDirectory, {
        get() {
          throw new Error('roomDirectory should not be scanned when roomDirectoryMap is provided');
        },
      });

      assert.equal(
        clipboardMod.resolveClipboardSenderName(sampleItems[1], {
          roomDirectory: poisonedDirectory,
          roomDirectoryMap,
        }),
        'Studio Host'
      );
      assert.deepEqual(
        clipboardMod
          .filterClipboardItems(sampleItems, 'studio host', {
            roomDirectory: poisonedDirectory,
            roomDirectoryMap,
          })
          .map((i) => i.id),
        ['2']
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

    it('preserves pinned clips outside the rolling history limit', () => {
      const items = [
        {
          id: 'pinned-old',
          text: 'keep me forever',
          from: 'MacBook Pro',
          timestamp: 100,
          pinned: true,
          pinnedAt: 5000,
          isUrl: false,
          isPhone: false,
        },
        ...Array.from({ length: 60 }, (_, idx) => ({
          id: `recent-${idx}`,
          text: `clip ${idx}`,
          from: 'Pixel 9',
          timestamp: 1000 + idx,
          isUrl: false,
          isPhone: false,
        })),
      ];

      const sanitized = sanitizeClipboardItems(items);
      assert.ok(sanitized.some((c) => c.id === 'pinned-old' && c.pinned === true));
      assert.equal(sanitized.filter((c) => !c.pinned).length, 50);
    });
  });

  describe('evaluateClipboardQrPayload & partitionClipboardItems', () => {
    it('enforces the 2048-byte UTF-8 QR limit and rejects images or empty text', () => {
      assert.equal(clipboardMod.MAX_QR_CLIP_BYTES, 2048);

      const okRes = clipboardMod.evaluateClipboardQrPayload({
        kind: 'text',
        text: 'https://staging.airbridge.local/release-notes',
      });
      assert.equal(okRes.canRenderQr, true);
      assert.equal(okRes.reason, 'ok');

      const exactLimit = clipboardMod.evaluateClipboardQrPayload({
        kind: 'text',
        text: 'a'.repeat(2048),
      });
      assert.equal(exactLimit.canRenderQr, true);
      assert.equal(exactLimit.byteLength, 2048);

      const overLimitAscii = clipboardMod.evaluateClipboardQrPayload({
        kind: 'text',
        text: 'a'.repeat(2049),
      });
      assert.equal(overLimitAscii.canRenderQr, false);
      assert.equal(overLimitAscii.reason, 'too-long');
      assert.equal(overLimitAscii.byteLength, 2049);

      // Multi-byte UTF-8 characters (4 bytes each): 513 * 4 = 2052 bytes > 2048
      const overLimitUtf8 = clipboardMod.evaluateClipboardQrPayload({
        kind: 'text',
        text: '🚀'.repeat(513),
      });
      assert.equal(overLimitUtf8.canRenderQr, false);
      assert.equal(overLimitUtf8.reason, 'too-long');
      assert.equal(overLimitUtf8.byteLength, 2052);

      const imageRes = clipboardMod.evaluateClipboardQrPayload({
        kind: 'image',
        text: '',
      });
      assert.equal(imageRes.canRenderQr, false);
      assert.equal(imageRes.reason, 'image');
    });

    it('partitions pinned items above recent items in descending order', () => {
      const { pinned, recent } = clipboardMod.partitionClipboardItems([
        { id: 'r1', text: 'old', from: 'A', timestamp: 100 },
        { id: 'p1', text: 'pin1', from: 'A', timestamp: 50, pinned: true, pinnedAt: 300 },
        { id: 'r2', text: 'new', from: 'B', timestamp: 200 },
        { id: 'p2', text: 'pin2', from: 'B', timestamp: 40, pinned: true, pinnedAt: 400 },
      ]);
      assert.deepEqual(
        pinned.map((i) => i.id),
        ['p2', 'p1']
      );
      assert.deepEqual(
        recent.map((i) => i.id),
        ['r2', 'r1']
      );
    });
  });

  describe('copyImageToClipboard host_unavailable error mapping', () => {
    const origWindowDesc = Object.getOwnPropertyDescriptor(globalThis, 'window');
    const origNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const origFetchDesc = Object.getOwnPropertyDescriptor(globalThis, 'fetch');

    const restoreGlobals = () => {
      if (origWindowDesc) Object.defineProperty(globalThis, 'window', origWindowDesc);
      else delete (globalThis as Record<string, unknown>).window;
      if (origNavigatorDesc) Object.defineProperty(globalThis, 'navigator', origNavigatorDesc);
      else delete (globalThis as Record<string, unknown>).navigator;
      if (origFetchDesc) Object.defineProperty(globalThis, 'fetch', origFetchDesc);
      else delete (globalThis as Record<string, unknown>).fetch;
    };

    it('returns host_unavailable with server hint on HTTP 501 CLIPBOARD_TOOL_MISSING', async () => {
      try {
        Object.defineProperty(globalThis, 'window', {
          value: { isSecureContext: false, location: { origin: 'http://192.168.1.10:5050' } },
          configurable: true,
        });
        Object.defineProperty(globalThis, 'navigator', {
          value: {},
          configurable: true,
        });
        Object.defineProperty(globalThis, 'fetch', {
          value: async () =>
            new Response(
              JSON.stringify({
                error: 'Host clipboard image copy requires wl-clipboard (Wayland) or xclip (X11)',
                code: 'CLIPBOARD_TOOL_MISSING',
                hint: 'xsel only supports text clipboard sync. Install xclip to enable image clipboard sync (e.g. sudo apt install xclip).',
              }),
              { status: 501, headers: { 'Content-Type': 'application/json' } }
            ),
          configurable: true,
        });

        const res = await clipboardMod.copyImageToClipboard('/api/clipboard/image/img_1', 'img_1', true);
        assert.equal(res.ok, false);
        assert.equal(res.method, 'host_unavailable');
        assert.equal(res.code, 'CLIPBOARD_TOOL_MISSING');
        assert.match(res.hint ?? '', /xclip/);
      } finally {
        restoreGlobals();
      }
    });

    it('returns error with parsed message on HTTP 500 instead of falling through to unsupported', async () => {
      try {
        Object.defineProperty(globalThis, 'window', {
          value: { isSecureContext: false, location: { origin: 'http://192.168.1.10:5050' } },
          configurable: true,
        });
        Object.defineProperty(globalThis, 'navigator', {
          value: {},
          configurable: true,
        });
        Object.defineProperty(globalThis, 'fetch', {
          value: async () =>
            new Response(
              JSON.stringify({ error: 'Could not write image to host clipboard' }),
              { status: 500, headers: { 'Content-Type': 'application/json' } }
            ),
          configurable: true,
        });

        const res = await clipboardMod.copyImageToClipboard('/api/clipboard/image/img_1', 'img_1', true);
        assert.equal(res.ok, false);
        assert.equal(res.method, 'error');
        assert.equal(res.error, 'Could not write image to host clipboard');
      } finally {
        restoreGlobals();
      }
    });
  });
});
