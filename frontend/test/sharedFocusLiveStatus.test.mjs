import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright';
import AxeBuilder from '@axe-core/playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');

const HARNESS_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>AirBridge Shared Focus, Live Status & Localization Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@shared-focus-live-status-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useCallback, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { I18nProvider } from '/src/i18n/index.ts';
import { Header } from '/src/components/Header.tsx';
import { NetworkTroubleshooterModal } from '/src/components/NetworkTroubleshooterModal.tsx';
import { OfficeSecuritySettingsModal } from '/src/components/OfficeSecuritySettingsModal.tsx';
import { CommandPaletteModal } from '/src/components/CommandPaletteModal.tsx';
import { PwaInstallBanner } from '/src/components/PwaInstallBanner.tsx';
import { ShareDownloadPage } from '/src/components/ShareDownloadPage.tsx';
import { IncomingTransferModal } from '/src/components/IncomingTransferModal.tsx';
import { useFocusTransition } from '/src/hooks/useFocusTransition.ts';
import { focusFallbackElement } from '/src/utils/focusManagement.ts';

const MOCK_SERVER_INFO = {
  primaryIp: '192.168.1.42',
  port: 5050,
  httpsPort: 5443,
  mdnsActive: true,
  localHostname: 'airbridge.local',
  os: 'macOS',
  isMac: true,
  isWindows: false,
  isLinux: false,
  isHost: true,
  tlsFingerprint: 'AA:BB:CC:DD:EE:FF:11:22:33:44:55:66',
  allIps: [{ address: '192.168.1.42', interface: 'en0', isWifi: true }],
  capabilities: { folderPicker: false, hostClipboardPolicy: false },
};

const MOCK_DEVICES = [
  {
    id: 'dev-host',
    name: 'MacBook Pro',
    os: 'macOS',
    connectedAt: Date.now() - 60000,
    battery: { level: 92, charging: true },
  },
];

const MOCK_ROOM_SETTINGS = {
  roomName: 'AirBridge Room',
  maxParticipants: 0,
  allowUploads: true,
  allowChat: true,
  allowClipboard: true,
};

function DynamicIslandModalsHarness() {
  const [diagOpen, setDiagOpen] = useState(false);
  const [secOpen, setSecOpen] = useState(false);
  const [cmdOpen, setCmdOpen] = useState(false);
  const [showPwaBanner, setShowPwaBanner] = useState(true);
  const islandToggleRef = useRef(null);
  const setIslandToggle = useCallback((fn) => {
    islandToggleRef.current = fn;
  }, []);
  const getIslandToggle = () => islandToggleRef.current?.() ?? null;
  const { scheduleFocus } = useFocusTransition();

  const handleDismissPwaBanner = () => {
    setShowPwaBanner(false);
    scheduleFocus(null, {
      fallback: () => {
        focusFallbackElement();
        return null;
      },
    });
  };

  return React.createElement(
    'div',
    {
      className: 'min-h-screen flex flex-col',
      style: { background: 'var(--surface)', color: 'var(--text-primary)' },
    },
    React.createElement(Header, {
      isConnected: true,
      connectionState: 'connected',
      devices: MOCK_DEVICES,
      myDeviceId: 'dev-host',
      serverInfo: MOCK_SERVER_INFO,
      deviceName: 'MacBook Pro',
      roomSettings: MOCK_ROOM_SETTINGS,
      uiPrefs: {
        accentColor: 'blue',
        confettiEnabled: false,
        soundEnabled: false,
        compactStage: false,
        language: 'en',
        showKeyboardHints: true,
        desktopNotificationsEnabled: false,
        autoClearCompletedTransfers: false,
      },
      onUpdateUiPrefs: () => {},
      onUpdateRoomSettings: async () => true,
      theme: 'light',
      activeTab: 'files',
      onTabChange: () => {},
      onToggleTheme: () => {},
      onOpenQR: () => {},
      onOpenDiagnostics: () => setDiagOpen(true),
      onOpenSecuritySettings: () => setSecOpen(true),
      onOpenCommandPalette: () => setCmdOpen(true),
      onIslandToggleTarget: setIslandToggle,
      onUpdateName: () => {},
      onRingDevice: () => {},
      onPingMac: () => {},
    }),
    React.createElement(
      'main',
      {
        id: 'main-content',
        tabIndex: -1,
        className: 'max-w-3xl w-full mx-auto px-6 pt-24 space-y-4 focus:outline-none',
      },
      React.createElement('h1', { className: 'text-lg font-semibold' }, 'Dashboard Harness'),
      showPwaBanner
        ? React.createElement(PwaInstallBanner, {
            mode: 'native',
            isMobile: false,
            onInstall: () => {},
            onDismiss: handleDismissPwaBanner,
          })
        : null
    ),
    diagOpen
      ? React.createElement(NetworkTroubleshooterModal, {
          isOpen: diagOpen,
          onClose: () => setDiagOpen(false),
          fallbackReturnFocusTarget: getIslandToggle,
          isConnected: true,
          connectionState: 'connected',
          lastCloseEvent: null,
          serverInfo: MOCK_SERVER_INFO,
          onReconnect: () => {},
        })
      : null,
    secOpen
      ? React.createElement(OfficeSecuritySettingsModal, {
          isOpen: secOpen,
          onClose: () => setSecOpen(false),
          fallbackReturnFocusTarget: getIslandToggle,
          officeSecurityEnabled: false,
          officePin: '',
          serverInfo: MOCK_SERVER_INFO,
          roomSettings: MOCK_ROOM_SETTINGS,
          onConfigureSecurity: async () => true,
          showToast: () => {},
        })
      : null,
    cmdOpen
      ? React.createElement(CommandPaletteModal, {
          isOpen: cmdOpen,
          onClose: () => setCmdOpen(false),
          fallbackReturnFocusTarget: getIslandToggle,
          theme: 'light',
          isHost: true,
          files: [],
          mobileDevices: [],
          onNavigate: () => {},
          onToggleTheme: () => {},
          onOpenQR: () => {},
          onOpenSecurity: () => setSecOpen(true),
          onRingDevice: () => {},
          onPingMac: () => {},
          onDownloadFile: () => {},
          onDecryptFile: () => {},
          onOpenFolder: () => {},
        })
      : null
  );
}

function LocalizedIncomingTransferHarness() {
  const session = {
    sessionId: 'sess-i18n-1',
    sender: 'Pixel 9 Pro',
    senderDeviceId: 'dev-pixel-9',
    createdAt: Date.now(),
    expiresAt: Date.now() + 60000,
    defaultDestinationDisplay: '~/Downloads/AirBridge',
    totalBytes: 3145728,
    collisionCount: 1,
    requireReceiveReview: true,
    files: [
      {
        relativePath: 'Design_Assets/hero.png',
        name: 'hero.png',
        size: 2097152,
        hasCollision: true,
      },
      {
        relativePath: 'Q4_Roadmap.pdf',
        name: 'Q4_Roadmap.pdf',
        size: 1048576,
        hasCollision: false,
      },
    ],
  };

  const handlePreview = async (_sessionId, payload) => {
    const override = payload.destinationOverride || '';
    if (override === '/slow-check') {
      await new Promise((r) => setTimeout(r, 220));
      return {
        ok: true,
        destinationDisplay: '/slow-check',
        collisionCount: 0,
        files: session.files.map((f) => ({ ...f, hasCollision: false })),
      };
    }
    return {
      ok: true,
      destinationDisplay: override || session.defaultDestinationDisplay,
      collisionCount: 2,
      files: session.files.map((f) => ({ ...f, hasCollision: true })),
    };
  };

  return React.createElement(
    'main',
    { className: 'min-h-screen p-6', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
    React.createElement(IncomingTransferModal, {
      session,
      queueCount: 2,
      canPickFolder: false,
      onPreview: handlePreview,
      onRespond: async () => ({ ok: true, status: 'approved' }),
    })
  );
}

function App() {
  const params = new URLSearchParams(window.location.search);
  const flow = params.get('flow') || 'island';
  const token = params.get('token') || 'tok-shared-focus';
  const body =
    flow === 'share'
      ? React.createElement(ShareDownloadPage, { token })
      : flow === 'incoming-i18n'
        ? React.createElement(LocalizedIncomingTransferHarness)
        : React.createElement(DynamicIslandModalsHarness);
  return React.createElement(I18nProvider, null, body);
}

createRoot(document.getElementById('root')).render(
  React.createElement(LazyMotion, { features: domAnimation, strict: true }, React.createElement(App))
);
`;

function createHarnessPlugin() {
  return {
    name: 'shared-focus-live-status-harness',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const reqPath = (req.url || '').split('?')[0];
        if (reqPath === '/shared-focus-live-status.html') {
          const transformed = await server.transformIndexHtml(req.url, HARNESS_HTML);
          res.statusCode = 200;
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          res.end(transformed);
          return;
        }
        next();
      });
    },
    resolveId(id) {
      if (id === '/@shared-focus-live-status-harness') {
        return '\0shared-focus-live-status-harness';
      }
      return null;
    },
    load(id) {
      if (id === '\0shared-focus-live-status-harness') {
        return HARNESS_ENTRY;
      }
      return null;
    },
  };
}

function resolveChromiumExecutable() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  }
  try {
    const bundled = chromium.executablePath();
    if (bundled && fs.existsSync(bundled)) {
      return bundled;
    }
  } catch {
    // Fall through to system browsers
  }
  for (const candidate of ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

async function runAxeAudit(page, label) {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  assert.deepEqual(
    results.violations,
    [],
    `Unexpected axe violations in ${label}:\n${JSON.stringify(results.violations, null, 2)}`
  );
}

async function testDynamicIslandModalsAndPwaBanner(browser, baseUrl, captureScreenshots) {
  console.log('Testing Dynamic Island modal fallback return focus and PwaInstallBanner dismissal focus...');
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    reducedMotion: 'reduce',
    locale: 'en-US',
  });
  try {
    const page = await context.newPage();
    page.on('pageerror', (err) => console.error('PAGEERROR:', err));
    await page.route('**/api/**', async (route) => {
      await route.fulfill({
        status: 501,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Not implemented in harness' }),
      });
    });

    await page.goto(`${baseUrl}/shared-focus-live-status.html?flow=island`, { waitUntil: 'networkidle' });
    const toggleButtons = page.locator('header button[aria-expanded]');
    await toggleButtons.nth(1).waitFor({ state: 'visible' });
    const leftToggle = toggleButtons.nth(0);
    const rightToggle = toggleButtons.nth(1);

    // 1. Open Diagnostics from expanded Dynamic Island (opened via right toggle) -> Escape returns focus to right toggle
    await rightToggle.click();
    await page.getByRole('button', { name: 'Diagnostics' }).click();
    await page.locator('[role="dialog"]').waitFor({ state: 'visible' });
    await page.keyboard.press('Escape');
    await page.locator('[role="dialog"]').waitFor({ state: 'hidden' });
    const focusedAfterDiag = await page.evaluate(() => ({
      tag: document.activeElement?.tagName,
      id: document.activeElement?.id,
      role: document.activeElement?.getAttribute('role'),
      ariaExpanded: document.activeElement?.getAttribute('aria-expanded'),
      outer: document.activeElement?.outerHTML?.slice(0, 160),
      isRightToggle: document.activeElement === document.querySelectorAll('header button[aria-expanded]')[1],
    }));
    assert.equal(focusedAfterDiag.isRightToggle, true, `Expected focus on right Dynamic Island toggle after Diagnostics Escape, got: ${JSON.stringify(focusedAfterDiag)}`);

    // 2. Open Security from expanded Dynamic Island (opened via left toggle) -> Escape returns focus to left toggle
    await leftToggle.click();
    await page.getByRole('button', { name: 'Security' }).click();
    await page.locator('[role="dialog"]').waitFor({ state: 'visible' });
    await page.keyboard.press('Escape');
    await page.locator('[role="dialog"]').waitFor({ state: 'hidden' });
    const focusedAfterSec = await page.evaluate(() => ({
      tag: document.activeElement?.tagName,
      isLeftToggle: document.activeElement === document.querySelectorAll('header button[aria-expanded]')[0],
    }));
    assert.equal(focusedAfterSec.isLeftToggle, true, `Expected focus on left Dynamic Island toggle after Security Escape, got: ${JSON.stringify(focusedAfterSec)}`);

    // 3. Open Command Palette from expanded Dynamic Island (opened via right toggle) -> Escape returns focus to right toggle
    await rightToggle.click();
    await page.locator('header button[title="Open command palette"]').click();
    await page.locator('[role="dialog"]').waitFor({ state: 'visible' });
    await page.keyboard.press('Escape');
    await page.locator('[role="dialog"]').waitFor({ state: 'hidden' });
    const focusedAfterCmd = await page.evaluate(() => ({
      tag: document.activeElement?.tagName,
      isRightToggle: document.activeElement === document.querySelectorAll('header button[aria-expanded]')[1],
    }));
    assert.equal(focusedAfterCmd.isRightToggle, true, `Expected focus on right Dynamic Island toggle after Command Palette Escape, got: ${JSON.stringify(focusedAfterCmd)}`);

    if (captureScreenshots) {
      await page.screenshot({ path: '/tmp/dynamic-island-focus-return.png' });
    }

    // 4. Dismiss PwaInstallBanner with keyboard -> focus moves to <main id="main-content">, not document.body
    const dismissBtn = page.getByRole('button', { name: 'Dismiss install banner' });
    await dismissBtn.waitFor({ state: 'visible' });
    await dismissBtn.focus();
    await page.keyboard.press('Enter');
    await dismissBtn.waitFor({ state: 'hidden' });
    await page.waitForFunction(
      () =>
        document.activeElement?.tagName === 'MAIN' &&
        document.activeElement?.id === 'main-content',
      { timeout: 5000 }
    );
    const activeAfterDismiss = await page.evaluate(() => ({
      tag: document.activeElement?.tagName,
      id: document.activeElement?.id,
      outer: document.activeElement?.outerHTML?.slice(0, 160),
    }));
    assert.equal(activeAfterDismiss.tag, 'MAIN', `Expected focus on <main> after dismissing PwaInstallBanner, got: ${JSON.stringify(activeAfterDismiss)}`);
    assert.equal(activeAfterDismiss.id, 'main-content');

    await runAxeAudit(page, 'Dynamic Island + PwaInstallBanner dismissal');
    console.log('  [PASS] Dynamic Island modal fallback focus & PwaInstallBanner dismissal focus');
  } finally {
    await context.close();
  }
}

async function testShareDownloadTerminalError(browser, baseUrl, captureScreenshots) {
  console.log('Testing ShareDownloadPage terminal error assertive live region and focus handoff...');
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    reducedMotion: 'reduce',
    locale: 'en-US',
  });
  try {
    const page = await context.newPage();
    await page.addInitScript(() => {
      const instances = [];
      class MockEventSource {
        constructor(url) {
          this.url = url;
          this.listeners = new Map();
          this.closed = false;
          instances.push(this);
        }
        addEventListener(type, fn) {
          if (!this.listeners.has(type)) this.listeners.set(type, new Set());
          this.listeners.get(type).add(fn);
        }
        removeEventListener(type, fn) {
          this.listeners.get(type)?.delete(fn);
        }
        emit(type, data) {
          const ev = new MessageEvent(type, { data: typeof data === 'string' ? data : JSON.stringify(data) });
          for (const fn of this.listeners.get(type) || []) fn(ev);
        }
        close() {
          this.closed = true;
        }
      }
      window.__mockEventSources = instances;
      window.EventSource = MockEventSource;
    });

    await page.route('**/api/share/tok-revoke/meta', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          mode: 'send',
          name: 'Q4_Report.pdf',
          isDirectory: false,
          isBundle: false,
          size: 204800,
          fileCount: null,
          items: [],
          expiresAt: Date.now() + 3600000,
          requirePin: false,
          maxDownloads: null,
          singleUse: false,
          autoAccept: true,
          downloadCount: 0,
          uploadCount: 0,
          verified: true,
        }),
      });
    });

    await page.goto(`${baseUrl}/shared-focus-live-status.html?flow=share&token=tok-revoke`, { waitUntil: 'networkidle' });
    const downloadBtn = page.getByRole('button', { name: /Download/i }).first();
    await downloadBtn.waitFor({ state: 'visible' });
    await page.waitForFunction(() => (window.__mockEventSources?.length || 0) >= 1);

    // Pre-mounted assertive live region must already exist and be empty before error arrives
    const alertRegion = page.getByTestId('share-terminal-error-status');
    assert.equal(await alertRegion.count(), 1);
    assert.equal(await alertRegion.getAttribute('role'), 'alert');
    assert.equal(await alertRegion.getAttribute('aria-live'), 'assertive');
    assert.equal((await alertRegion.textContent())?.trim(), '');

    // Focus the Download button, then revoke via SSE
    await downloadBtn.focus();
    await page.evaluate(() => {
      const activeEs = [...window.__mockEventSources].reverse().find((es) => !es.closed);
      activeEs.emit('status', { status: 'revoked', mode: 'send' });
    });

    // Live region updates assertively and focus moves to terminal error <h1> with tabindex="-1"
    await page.waitForFunction(
      () =>
        (document.querySelector('[data-testid="share-terminal-error-status"]')?.textContent || '').trim().length > 0,
      undefined,
      { timeout: 3000 }
    );
    assert.match((await alertRegion.textContent()) || '', /revoked/i);

    await page.waitForFunction(
      () => document.activeElement?.tagName === 'H1' && document.activeElement?.getAttribute('tabindex') === '-1',
      undefined,
      { timeout: 3000 }
    );
    const activeHeading = await page.evaluate(() => ({
      tag: document.activeElement?.tagName,
      tabIndex: document.activeElement?.getAttribute('tabindex'),
      text: document.activeElement?.textContent?.trim(),
    }));
    assert.equal(activeHeading.tag, 'H1');
    assert.equal(activeHeading.tabIndex, '-1');
    assert.match(activeHeading.text || '', /Revoked/i);

    if (captureScreenshots) {
      await page.screenshot({ path: '/tmp/share-terminal-error-focus.png' });
    }
    await runAxeAudit(page, 'ShareDownloadPage terminal revoked error');
    console.log('  [PASS] ShareDownloadPage terminal error live region & focus handoff');
  } finally {
    await context.close();
  }
}

async function testIncomingTransferLiveRegionAndLocalization(browser, baseUrl, captureScreenshots) {
  console.log('Testing IncomingTransferModal polite live region and French localization...');
  const context = await browser.newContext({
    viewport: { width: 1280, height: 850 },
    reducedMotion: 'reduce',
    locale: 'fr-FR',
  });
  try {
    const page = await context.newPage();
    await page.addInitScript(() => {
      localStorage.setItem('airbridge_language', 'fr');
    });

    await page.goto(`${baseUrl}/shared-focus-live-status.html?flow=incoming-i18n`, { waitUntil: 'networkidle' });
    await page.locator('[role="dialog"]').waitFor({ state: 'visible' });

    // Localized badges in French (no hardcoded English "Conflict" / "Ready")
    await page.getByText('Conflit', { exact: true }).waitFor({ state: 'visible' });
    await page.getByText('Prêt', { exact: true }).waitFor({ state: 'visible' });
    assert.equal(await page.getByText('Conflict', { exact: true }).count(), 0);
    assert.equal(await page.getByText('Ready', { exact: true }).count(), 0);

    // Pre-mounted polite live region
    const statusRegion = page.getByTestId('incoming-transfer-conflict-status');
    assert.equal(await statusRegion.count(), 1);
    assert.equal(await statusRegion.getAttribute('role'), 'status');
    assert.equal(await statusRegion.getAttribute('aria-live'), 'polite');

    if (captureScreenshots) {
      await page.screenshot({ path: '/tmp/incoming-transfer-fr-localized.png' });
    }

    // Trigger slow conflict recheck and verify both checking and resolved states announce politely in French
    await page.getByRole('button', { name: 'Changer de dossier' }).click();
    const folderInput = page.getByLabel('Dossier de destination de la session');
    await folderInput.fill('/slow-check');
    await page.keyboard.press('Enter');

    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="incoming-transfer-conflict-status"]')
          ?.textContent?.includes('Vérification des conflits...'),
      undefined,
      { timeout: 3000 }
    );

    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="incoming-transfer-conflict-status"]')
          ?.textContent?.includes('Prêt'),
      undefined,
      { timeout: 3000 }
    );

    await runAxeAudit(page, 'IncomingTransferModal French localized');
    console.log('  [PASS] IncomingTransferModal polite live region & French localization');
  } finally {
    await context.close();
  }
}

async function run() {
  const viteServer = await createServer({
    root: frontendRoot,
    configFile: path.join(frontendRoot, 'vite.config.ts'),
    plugins: [createHarnessPlugin()],
    server: { host: '127.0.0.1', port: 0, strictPort: false },
    logLevel: 'silent',
  });
  await viteServer.listen();
  const address = viteServer.httpServer.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const executablePath = resolveChromiumExecutable();
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath, args: ['--no-sandbox'] } : {}),
  });
  const captureScreenshots = process.env.CAPTURE_SCREENSHOTS === '1';

  try {
    await testDynamicIslandModalsAndPwaBanner(browser, baseUrl, captureScreenshots);
    await testShareDownloadTerminalError(browser, baseUrl, captureScreenshots);
    await testIncomingTransferLiveRegionAndLocalization(browser, baseUrl, captureScreenshots);
    console.log('\nAll shared focus handoff, live status, and localization tests passed.');
  } finally {
    await browser.close();
    await viteServer.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
