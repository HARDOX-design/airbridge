import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');

const HARNESS_HTML = `<!doctype html>
<html lang="en" class="dark">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Host Clipboard Privacy Pill Harness</title>
  </head>
  <body class="bg-[#0B0B0C] text-white">
    <div id="root"></div>
    <script type="module" src="/@privacy-pill-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import '/src/index.css';
import App from '/src/App.tsx';
import { LiveAnnouncerProvider } from '/src/components/LiveAnnouncer.tsx';
import { I18nProvider } from '/src/i18n/I18nProvider.tsx';
import { loadLocaleCatalog } from '/src/i18n/locale.ts';

// Mock WebSocket so we can push init and live host_clipboard_policy_updated events deterministically
const activeSockets = [];
window.__airbridgeSockets = activeSockets;
window.__emitWsEvent = (payload) => {
  const serialized = JSON.stringify(payload);
  for (const ws of activeSockets) {
    if (ws.readyState === 1 && typeof ws.onmessage === 'function') {
      ws.onmessage(new MessageEvent('message', { data: serialized }));
    }
  }
};

class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  constructor(url) {
    this.url = url;
    this.readyState = MockWebSocket.CONNECTING;
    this.onopen = null;
    this.onmessage = null;
    this.onclose = null;
    this.onerror = null;
    activeSockets.push(this);

    setTimeout(() => {
      if (this.readyState !== MockWebSocket.CONNECTING) return;
      this.readyState = MockWebSocket.OPEN;
      if (typeof this.onopen === 'function') {
        this.onopen(new Event('open'));
      }
      if (typeof this.onmessage === 'function') {
        this.onmessage(
          new MessageEvent('message', {
            data: JSON.stringify({
              type: 'init',
              clientId: 'dev_host_1',
              isHost: true,
              hostToken: 'test-host-token',
              deviceInfo: {
                id: 'dev_host_1',
                name: 'Studio Mac',
                os: 'macOS',
                ip: '127.0.0.1',
                lastSeen: Date.now(),
              },
              devices: [
                {
                  id: 'dev_host_1',
                  name: 'Studio Mac',
                  os: 'macOS',
                  ip: '127.0.0.1',
                  lastSeen: Date.now(),
                },
              ],
              roomDirectory: [],
              chatHistory: [],
              clipboardHistory: [],
              roomSettings: {
                roomName: 'Studio Room',
                maxParticipants: 0,
                allowUploads: true,
                allowChat: true,
                allowClipboard: true,
                requireReceiveReview: false,
                collisionPolicy: 'auto_suffix',
              },
              officeSecurity: {
                enabled: false,
                requiresAuth: false,
                requireApproval: false,
                isPendingApproval: false,
              },
              serverInfo: {
                url: 'http://192.168.1.42:5050',
                primaryIp: '192.168.1.42',
                allIps: ['192.168.1.42'],
                port: 5050,
                hostname: 'Studio-Mac',
                downloadsDir: '~/Downloads/AirBridge',
                isHost: true,
                hostToken: 'test-host-token',
                hostClipboardSync: {
                  paused: false,
                  excludePasswords: true,
                },
                capabilities: {
                  vaultDestination: true,
                  roomSettings: true,
                  folderPicker: false,
                  networkSettings: true,
                  autostart: true,
                },
                hostClipboard: {
                  available: true,
                  mode: 'full',
                  platform: 'darwin',
                  displayServer: 'quartz',
                  canRead: true,
                  canReadImage: true,
                },
                officeSecurity: {
                  enabled: false,
                  requiresAuth: false,
                  requireApproval: false,
                  isPendingApproval: false,
                },
              },
            }),
          }),
        );
      }
    }, 10);
  }

  send() {}

  close() {
    this.readyState = MockWebSocket.CLOSED;
    if (typeof this.onclose === 'function') {
      this.onclose(new CloseEvent('close', { code: 1000 }));
    }
  }
}

window.WebSocket = MockWebSocket;

window.__mockHostClipboardPolicy = { paused: false, excludePasswords: true };
const origFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  const pathname = new URL(url, window.location.origin).pathname;

  if (pathname === '/api/info') {
    return new Response(
      JSON.stringify({
        url: 'http://192.168.1.42:5050',
        primaryIp: '192.168.1.42',
        allIps: ['192.168.1.42'],
        port: 5050,
        hostname: 'Studio-Mac',
        downloadsDir: '~/Downloads/AirBridge',
        isHost: true,
        hostToken: 'test-host-token',
        hostClipboardSync: window.__mockHostClipboardPolicy,
        capabilities: {
          vaultDestination: true,
          roomSettings: true,
          folderPicker: false,
          networkSettings: true,
          autostart: true,
        },
        officeSecurity: {
          enabled: false,
          requiresAuth: false,
          requireApproval: false,
          isPendingApproval: false,
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }
  if (pathname === '/api/files') {
    return new Response(JSON.stringify({ files: [], folders: [] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  if (pathname === '/api/clipboard/host-sync') {
    if (init?.method === 'PATCH') {
      const patch = JSON.parse(String(init.body || '{}'));
      window.__mockHostClipboardPolicy = {
        paused: typeof patch.paused === 'boolean' ? patch.paused : window.__mockHostClipboardPolicy.paused,
        excludePasswords:
          typeof patch.excludePasswords === 'boolean'
            ? patch.excludePasswords
            : window.__mockHostClipboardPolicy.excludePasswords,
      };
    }
    return new Response(
      JSON.stringify({
        success: true,
        ...window.__mockHostClipboardPolicy,
        hostClipboardSync: window.__mockHostClipboardPolicy,
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }
  if (pathname === '/api/office/security-audit') {
    return new Response(JSON.stringify({ events: [] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  if (pathname === '/api/network/settings') {
    return new Response(
      JSON.stringify({
        settings: {
          httpPort: 5050,
          httpsEnabled: false,
          httpsPort: 5443,
          interfaceFilterMode: 'none',
          interfacePatterns: [],
          transferRateLimitBytesPerSec: 0,
        },
        activeRuntime: { httpPort: 5050, httpsPort: null, httpsEnabled: false },
        restartRequired: false,
        adapters: [],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }
  if (pathname === '/api/update/status') {
    return new Response(
      JSON.stringify({ currentVersion: '2.0.0', status: 'idle', enabled: false }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }
  if (pathname === '/api/autostart/status') {
    return new Response(
      JSON.stringify({ supported: true, enabled: false }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }
  if (pathname === '/api/shares') {
    return new Response(JSON.stringify({ links: [] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  if (pathname === '/api/office/download-token') {
    return new Response(JSON.stringify({ token: 'tok' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  return origFetch(input, init);
};

loadLocaleCatalog('en').finally(() => {
  const rootEl = document.getElementById('root');
  createRoot(rootEl).render(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(
        LiveAnnouncerProvider,
        null,
        React.createElement(App, null),
      ),
    ),
  );
});
`;

function createHarnessPlugin() {
  return {
    name: 'privacy-pill-harness',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url === '/' || req.url === '/index.html') {
          res.statusCode = 200;
          res.setHeader('Content-Type', 'text/html');
          res.end(HARNESS_HTML);
          return;
        }
        next();
      });
    },
    resolveId(id) {
      if (id === '/@privacy-pill-harness') return id;
      return null;
    },
    load(id) {
      if (id === '/@privacy-pill-harness') return HARNESS_ENTRY;
      return null;
    },
  };
}

async function run() {
  const captureScreenshots = process.env.CAPTURE_SCREENSHOTS === '1';
  const server = await createServer({
    root: frontendRoot,
    configFile: false,
    logLevel: 'silent',
    server: { port: 0, host: '127.0.0.1' },
    plugins: [createHarnessPlugin()],
  });
  await server.listen();
  const address = server.httpServer?.address();
  const baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 5173}`;

  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined;
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });

    const pill = page.getByTestId('host-clipboard-privacy-indicator');
    await pill.waitFor({ state: 'visible', timeout: 10000 });

    // 1. Initial state: paused=false, excludePasswords=true -> Protected
    assert.equal(await pill.getAttribute('data-privacy-state'), 'protected');
    assert.match((await pill.textContent()) ?? '', /Passwords filtered/i);
    assert.match((await pill.getAttribute('aria-label')) ?? '', /Passwords filtered/i);

    // 2. Live WebSocket host_clipboard_policy_updated with paused=true & excludePasswords=true -> Paused!
    await page.evaluate(() => {
      window.__mockHostClipboardPolicy = { paused: true, excludePasswords: true };
      window.__emitWsEvent({
        type: 'host_clipboard_policy_updated',
        hostClipboardSync: { paused: true, excludePasswords: true },
      });
    });

    await page.waitForFunction(() => {
      const el = document.querySelector('[data-testid="host-clipboard-privacy-indicator"]');
      return el?.getAttribute('data-privacy-state') === 'paused';
    });
    assert.match((await pill.textContent()) ?? '', /Paused/i);
    assert.match((await pill.getAttribute('aria-label')) ?? '', /Paused/i);
    const pausedIconClass = await pill.locator('svg').getAttribute('class');
    assert.ok(pausedIconClass?.includes('text-zinc-500'), `expected zinc paused icon color, got ${pausedIconClass}`);

    if (captureScreenshots) {
      await page.screenshot({ path: '/tmp/privacy-pill-paused.png' });
    }

    // 3. Live WebSocket host_clipboard_policy_updated with paused=false & excludePasswords=false -> Open!
    await page.evaluate(() => {
      window.__mockHostClipboardPolicy = { paused: false, excludePasswords: false };
      window.__emitWsEvent({
        type: 'host_clipboard_policy_updated',
        hostClipboardSync: { paused: false, excludePasswords: false },
      });
    });
    await page.waitForFunction(() => {
      const el = document.querySelector('[data-testid="host-clipboard-privacy-indicator"]');
      return el?.getAttribute('data-privacy-state') === 'open';
    });
    assert.match((await pill.textContent()) ?? '', /Password filter off/i);

    // 4. Open modal from privacy pill, switch to System & About tab, close modal, then reopen via privacy pill -> must land on Security tab
    await pill.click();
    const securityTab = page.getByRole('tab', { name: /Security/i });
    const systemTab = page.getByRole('tab', { name: /System/i });
    await securityTab.waitFor({ state: 'visible', timeout: 10000 });
    assert.equal(await securityTab.getAttribute('aria-selected'), 'true');

    // Switch to System & About tab
    await systemTab.click();
    assert.equal(await systemTab.getAttribute('aria-selected'), 'true');

    // Close modal via Escape
    await page.keyboard.press('Escape');
    await securityTab.waitFor({ state: 'hidden', timeout: 5000 });

    // Reopen via privacy pill -> must reset to Security tab
    await pill.click();
    await securityTab.waitFor({ state: 'visible', timeout: 10000 });
    assert.equal(await securityTab.getAttribute('aria-selected'), 'true');
    assert.equal(await systemTab.getAttribute('aria-selected'), 'false');

    if (captureScreenshots) {
      await page.screenshot({ path: '/tmp/privacy-pill-opens-security-tab.png' });
    }

    console.log('  [PASS] hostClipboardPrivacyPill (paused badge, live WS sync, initialTab security reset)');
  } finally {
    await browser.close();
    await server.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
