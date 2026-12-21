const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { WebSocket } = require('ws');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-ext-quicksend-test-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');
process.env.DISABLE_HTTPS = '1';
process.env.AIRBRIDGE_NO_AUTO_OPEN = '1';

const { server, stateStore } = require('../index');
const { AIRBRIDGE_EXTENSION_ORIGIN } = require('../security/networkOrigin');
const background = require('../../extension/background.js');
const popup = require('../../extension/popup.js');

after(async () => {
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    if (server.listening) {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

function waitForWsMessage(ws, predicate, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for WebSocket message'));
    }, timeoutMs);

    const onMessage = (raw) => {
      try {
        const msg = JSON.parse(raw.toString('utf8'));
        if (predicate(msg)) {
          cleanup();
          resolve(msg);
        }
      } catch {}
    };

    const cleanup = () => {
      clearTimeout(timer);
      ws.off('message', onMessage);
    };

    ws.on('message', onMessage);
  });
}

function createMockChrome({ ensureServerImpl } = {}) {
  const createdMenus = [];
  let removeAllCalls = 0;
  const badgeTexts = [];
  const badgeColors = [];
  const nativeCalls = [];

  const chromeApi = {
    runtime: {
      id: 'mmcdohjcjbkehiabglfbjoppdlclnndc',
      lastError: null,
      sendNativeMessage: async (host, message) => {
        nativeCalls.push({ host, message });
        if (typeof ensureServerImpl === 'function') {
          return ensureServerImpl(host, message);
        }
        return { ok: true };
      },
    },
    contextMenus: {
      removeAll: (cb) => {
        removeAllCalls += 1;
        createdMenus.length = 0;
        if (typeof cb === 'function') cb();
      },
      create: (props, cb) => {
        createdMenus.push(props);
        if (typeof cb === 'function') cb();
        return props.id;
      },
    },
    action: {
      setBadgeText: async ({ text }) => {
        badgeTexts.push(text);
      },
      setBadgeBackgroundColor: async ({ color }) => {
        badgeColors.push(color);
      },
      setBadgeTextColor: async () => {},
    },
  };

  return {
    chromeApi,
    createdMenus,
    getRemoveAllCalls: () => removeAllCalls,
    badgeTexts,
    badgeColors,
    nativeCalls,
  };
}

describe('Extension manifest and quick-send helpers', () => {
  it('declares contextMenus and activeTab permissions while keeping loopback host permissions and CSP', () => {
    const manifestPath = path.resolve(
      __dirname,
      '../../extension/manifest.json',
    );
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

    assert.ok(manifest.permissions.includes('contextMenus'));
    assert.ok(manifest.permissions.includes('activeTab'));
    assert.ok(manifest.permissions.includes('clipboardRead'));
    assert.ok(manifest.permissions.includes('clipboardWrite'));
    assert.ok(manifest.permissions.includes('nativeMessaging'));
    assert.ok(manifest.host_permissions.includes('http://localhost/*'));
    assert.ok(
      manifest.content_security_policy.extension_pages.includes(
        'http://localhost:5050',
      ),
      'CSP should preserve localhost:5050 connect-src',
    );
  });

  it('registers the three AirBridge context menu items cleanly', async () => {
    const mock = createMockChrome();
    await background.registerContextMenus(mock.chromeApi);

    assert.equal(mock.getRemoveAllCalls(), 1);
    assert.equal(mock.createdMenus.length, 3);
    assert.deepEqual(
      mock.createdMenus.map((item) => ({
        id: item.id,
        title: item.title,
        contexts: item.contexts,
      })),
      [
        {
          id: 'airbridge-send-link',
          title: 'Send link to AirBridge',
          contexts: ['link'],
        },
        {
          id: 'airbridge-send-selection',
          title: 'Send selection to AirBridge',
          contexts: ['selection'],
        },
        {
          id: 'airbridge-send-page',
          title: 'Send page URL to AirBridge',
          contexts: ['page'],
        },
      ],
    );
  });

  it('validates composer input for empty and 256 KiB UTF-8 limits', () => {
    assert.equal(popup.validateClipboardText('').valid, false);
    assert.equal(popup.validateClipboardText('   \n\t ').valid, false);
    assert.equal(popup.validateClipboardText('hello').valid, true);
    assert.equal(
      popup.validateClipboardText('a'.repeat(256 * 1024)).valid,
      true,
    );
    assert.equal(
      popup.validateClipboardText('a'.repeat(256 * 1024 + 1)).valid,
      false,
    );
    // Multi-byte UTF-8 character (4 bytes each)
    assert.equal(
      popup.validateClipboardText('😀'.repeat(64 * 1024 + 1)).valid,
      false,
    );
  });

  it('formats live peer status, tab previews, and sent confirmation messages', () => {
    assert.deepEqual(
      popup.formatPeerStatus({
        connectedCount: 2,
        url: 'http://192.168.1.24:5050',
      }),
      {
        text: '2 devices connected · 192.168.1.24:5050',
        isMono: true,
        connectedCount: 2,
      },
    );
    assert.deepEqual(
      popup.formatPeerStatus({
        connectedCount: 1,
        url: 'http://10.0.0.5:5050',
      }),
      {
        text: '1 device connected · 10.0.0.5:5050',
        isMono: true,
        connectedCount: 1,
      },
    );
    assert.equal(
      popup.formatTabPreview('https://docs.airbridge.dev/api/local-transfer'),
      'docs.airbridge.dev/api/local-transfer',
    );
    assert.equal(popup.isShareableTabUrl('https://example.com'), true);
    assert.equal(popup.isShareableTabUrl('chrome://extensions'), false);
    assert.equal(popup.formatSentConfirmation(2), 'Sent to 2 devices');
    assert.equal(popup.formatSentConfirmation(1), 'Sent to 1 device');
    assert.equal(
      popup.formatSentConfirmation(0),
      'Sent to AirBridge clipboard',
    );
  });
});

describe('Extension quick-send end-to-end against loopback server with Office Security active', () => {
  it('sends context menu and popup payloads on loopback with PIN enabled and supports ensureServer retry', async () => {
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });

    const port = server.address().port;
    const apiBase = `http://127.0.0.1:${port}`;
    const state = stateStore.getState();
    const prevSec = { ...state.officeSecurity };
    let ws = null;

    // Fetch wrapper that mimics Chrome extension Origin + Sec-Fetch-Site headers on loopback
    const extensionFetch = (url, init = {}) =>
      fetch(url, {
        ...init,
        headers: {
          ...init.headers,
          Origin: AIRBRIDGE_EXTENSION_ORIGIN,
          'Sec-Fetch-Site': 'cross-site',
        },
      });

    try {
      // Enable Office Security PIN protection to confirm loopback extension requests still succeed
      state.officeSecurity = {
        ...state.officeSecurity,
        enabled: true,
        pin: '4829',
        requireApproval: false,
      };

      // Connect a host WebSocket so we can observe clipboard_sync broadcasts and connectedCount
      ws = new WebSocket(`ws://127.0.0.1:${port}/ws?id=ext_peer_1&name=Phone`, {
        headers: { Origin: AIRBRIDGE_EXTENSION_ORIGIN },
      });
      await new Promise((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
      });

      // 1. Popup GET /api/info returns live connectedCount and local url
      const info = await popup.fetchServerInfo({
        apiBase,
        fetchImpl: extensionFetch,
      });
      assert.ok(info.connectedCount >= 1);
      assert.equal(typeof info.url, 'string');
      assert.ok(info.url.includes(`:${port}`));

      // 2. Context menu: Send link to AirBridge
      const mockLink = createMockChrome();
      const linkBroadcast = waitForWsMessage(
        ws,
        (msg) =>
          msg.type === 'clipboard_sync' &&
          msg.payload?.text === 'https://example.com/shared-link',
      );
      const linkRes = await background.handleContextMenuClick(
        {
          menuItemId: background.MENU_IDS.LINK,
          linkUrl: 'https://example.com/shared-link',
        },
        { url: 'https://example.com' },
        {
          apiBase,
          fetchImpl: extensionFetch,
          chromeApi: mockLink.chromeApi,
          badgeDurationMs: 25,
        },
      );
      assert.equal(linkRes.ok, true);
      await linkBroadcast;
      assert.equal(mockLink.badgeTexts[0], '✓');
      assert.equal(mockLink.badgeColors[0], '#10b981');
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(mockLink.badgeTexts[mockLink.badgeTexts.length - 1], '');

      // 3. Context menu: Send selection to AirBridge
      const mockSel = createMockChrome();
      const selBroadcast = waitForWsMessage(
        ws,
        (msg) =>
          msg.type === 'clipboard_sync' &&
          msg.payload?.text === 'Highlighted snippet',
      );
      const selRes = await background.handleContextMenuClick(
        {
          menuItemId: background.MENU_IDS.SELECTION,
          selectionText: 'Highlighted snippet',
        },
        { url: 'https://example.com' },
        {
          apiBase,
          fetchImpl: extensionFetch,
          chromeApi: mockSel.chromeApi,
          badgeDurationMs: 25,
        },
      );
      assert.equal(selRes.ok, true);
      await selBroadcast;

      // 4. Context menu: Send page URL to AirBridge
      const mockPage = createMockChrome();
      const pageBroadcast = waitForWsMessage(
        ws,
        (msg) =>
          msg.type === 'clipboard_sync' &&
          msg.payload?.text === 'https://docs.airbridge.dev/guide',
      );
      const pageRes = await background.handleContextMenuClick(
        {
          menuItemId: background.MENU_IDS.PAGE,
          pageUrl: 'https://docs.airbridge.dev/guide',
        },
        { url: 'https://docs.airbridge.dev/guide' },
        {
          apiBase,
          fetchImpl: extensionFetch,
          chromeApi: mockPage.chromeApi,
          badgeDurationMs: 25,
        },
      );
      assert.equal(pageRes.ok, true);
      await pageBroadcast;

      // 5. Context menu oversized payload flashes error badge without hitting server
      const mockBig = createMockChrome();
      const bigRes = await background.handleContextMenuClick(
        {
          menuItemId: background.MENU_IDS.SELECTION,
          selectionText: 'x'.repeat(256 * 1024 + 1),
        },
        {},
        {
          apiBase,
          fetchImpl: extensionFetch,
          chromeApi: mockBig.chromeApi,
          badgeDurationMs: 25,
        },
      );
      assert.equal(bigRes.ok, false);
      assert.equal(mockBig.badgeTexts[0], '!');
      assert.equal(mockBig.badgeColors[0], '#ef4444');

      // 6. Context menu offline -> triggers ensureServer and retries once
      let attempts = 0;
      const flakyFetch = async (url, init) => {
        attempts += 1;
        if (attempts === 1) {
          throw new TypeError('fetch failed');
        }
        return extensionFetch(url, init);
      };
      const mockRetry = createMockChrome();
      const retryBroadcast = waitForWsMessage(
        ws,
        (msg) =>
          msg.type === 'clipboard_sync' &&
          msg.payload?.text === 'https://example.com/after-start',
      );
      const retryRes = await background.handleContextMenuClick(
        {
          menuItemId: background.MENU_IDS.LINK,
          linkUrl: 'https://example.com/after-start',
        },
        {},
        {
          apiBase,
          fetchImpl: flakyFetch,
          chromeApi: mockRetry.chromeApi,
          badgeDurationMs: 25,
        },
      );
      assert.equal(retryRes.ok, true);
      assert.equal(attempts, 2);
      assert.equal(mockRetry.nativeCalls.length, 1);
      assert.deepEqual(mockRetry.nativeCalls[0], {
        host: 'com.airbridge.host',
        message: { action: 'ensureServer' },
      });
      await retryBroadcast;

      // 7. Popup quick-send with offline server -> calls ensureServer and retries once
      let popupAttempts = 0;
      let ensureCalled = 0;
      const popupFlakyFetch = async (url, init) => {
        popupAttempts += 1;
        if (popupAttempts === 1) {
          throw new TypeError('fetch failed');
        }
        return extensionFetch(url, init);
      };
      const popupBroadcast = waitForWsMessage(
        ws,
        (msg) =>
          msg.type === 'clipboard_sync' &&
          msg.payload?.text === 'Quick note from popup',
      );
      const popupResult = await popup.postClipboardWithAutoStart(
        'Quick note from popup',
        {
          apiBase,
          fetchImpl: popupFlakyFetch,
          ensureServer: async () => {
            ensureCalled += 1;
          },
        },
      );
      assert.equal(popupResult.startedServer, true);
      assert.equal(ensureCalled, 1);
      assert.equal(popupAttempts, 2);
      await popupBroadcast;

      // 8. Popup quick-send when ensureServer fails surfaces actionable setup error
      await assert.rejects(
        () =>
          popup.postClipboardWithAutoStart('Offline note', {
            apiBase,
            fetchImpl: async () => {
              throw new TypeError('fetch failed');
            },
            ensureServer: async () => {
              throw new Error('Host setup required.');
            },
          }),
        /Host setup required/,
      );
    } finally {
      state.officeSecurity = prevSec;
      if (ws) {
        try {
          ws.terminate();
        } catch {}
      }
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
