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

function IosShortcutGuideHarness() {
  const params = new URLSearchParams(window.location.search);
  const theme = params.get('theme') || 'dark';
  const surfaceStyle = params.get('surface') || 'default';

  React.useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
    if (surfaceStyle === 'default') {
      document.documentElement.removeAttribute('data-surface-style');
    } else {
      document.documentElement.setAttribute('data-surface-style', surfaceStyle);
    }
  }, [theme, surfaceStyle]);

  const handleMintShortcutToken = useCallback(async () => {
    window.__shortcutMintCalls = (window.__shortcutMintCalls || 0) + 1;
    const script = window.__shortcutMintQueue || [];
    const next = script.length > 0 ? script.shift() : { token: 'ab_sc_default_token' };
    if (next.waitForRelease) {
      await new Promise((resolve) => {
        window.__releaseShortcutMint = resolve;
      });
    } else if (next.delayMs) {
      await new Promise((resolve) => setTimeout(resolve, next.delayMs));
    }
    if (next.error) {
      throw new Error(next.error);
    }
    return { token: next.token };
  }, []);

  return React.createElement(
    'main',
    {
      id: 'main-content',
      tabIndex: -1,
      className: 'min-h-screen w-full max-w-[390px] mx-auto px-4 py-6 space-y-4 focus:outline-none',
      style: { background: 'var(--surface)', color: 'var(--text-primary)' },
    },
    React.createElement('h1', { className: 'text-base font-bold' }, 'AirBridge'),
    React.createElement(PwaInstallBanner, {
      mode: 'ios-safari',
      isMobile: true,
      onInstall: () => {},
      onDismiss: () => {},
      shortcutEndpointUrl: 'https://airbridge.local:5443/api/shortcut-share',
      onMintShortcutToken: handleMintShortcutToken,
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
        : flow === 'ios-shortcut'
          ? React.createElement(IosShortcutGuideHarness)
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

async function testIosShortcutGuideAccessibility(browser, baseUrl, captureScreenshots) {
  console.log('Testing PwaInstallBanner iOS Shortcut guide live status, focus preservation, and contrast...');

  for (const variant of [
    { theme: 'dark', surface: 'default', label: 'dark default' },
    { theme: 'dark', surface: 'soft', label: 'dark soft' },
    { theme: 'light', surface: 'default', label: 'light default' },
  ]) {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      reducedMotion: 'reduce',
      locale: 'en-US',
    });
    try {
      const page = await context.newPage();
      page.on('pageerror', (err) => console.error('PAGEERROR:', err));
      await page.addInitScript(() => {
        window.__copiedTexts = [];
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: {
            writeText: async (value) => {
              window.__copiedTexts.push(value);
            },
          },
        });
        window.__shortcutMintCalls = 0;
        window.__shortcutMintQueue = [
          { error: 'HTTP 503' },
          { waitForRelease: true, token: 'ab_sc_retry_ok_123456' },
          { waitForRelease: true, token: 'ab_sc_refresh_ok_789012' },
        ];
      });

      await page.goto(
        `${baseUrl}/shared-focus-live-status.html?flow=ios-shortcut&theme=${variant.theme}&surface=${variant.surface}`,
        { waitUntil: 'networkidle' }
      );

      // 1. Pre-mounted polite and assertive live regions exist before expanding the guide
      const politeStatus = page.getByTestId('ios-shortcut-token-status');
      const assertiveError = page.getByTestId('ios-shortcut-token-error');
      assert.equal(await politeStatus.count(), 1);
      assert.equal(await assertiveError.count(), 1);
      assert.equal(await politeStatus.getAttribute('role'), 'status');
      assert.equal(await politeStatus.getAttribute('aria-live'), 'polite');
      assert.equal(await assertiveError.getAttribute('role'), 'alert');
      assert.equal(await assertiveError.getAttribute('aria-live'), 'assertive');
      assert.equal((await politeStatus.textContent())?.trim(), '');
      assert.equal((await assertiveError.textContent())?.trim(), '');

      // 2. Expand the Share Sheet guide -> initial mint fails -> assertive alert announces error
      const shareSheetBtn = page.getByRole('button', { name: 'Share Sheet' });
      await shareSheetBtn.click();

      const retryBtn = page.getByTestId('ios-shortcut-retry-token');
      await retryBtn.waitFor({ state: 'visible' });
      await page.waitForFunction(
        () =>
          document
            .querySelector('[data-testid="ios-shortcut-token-error"]')
            ?.textContent?.includes('Could not mint shortcut token. Tap Retry.'),
        undefined,
        { timeout: 3000 }
      );

      // Verify ghost button borders are present (ab-btn-ghost instead of undefined ab-btn-secondary)
      const borderWidths = await page.evaluate(() => {
        const share = document.querySelector('[data-ios-shortcut-toggle="true"]');
        const copyUrl = document.querySelector('[data-testid="ios-shortcut-copy-url"]');
        const retry = document.querySelector('[data-testid="ios-shortcut-retry-token"]');
        return {
          share: share ? getComputedStyle(share).borderTopWidth : '',
          copyUrl: copyUrl ? getComputedStyle(copyUrl).borderTopWidth : '',
          retry: retry ? getComputedStyle(retry).borderTopWidth : '',
        };
      });
      assert.equal(borderWidths.share, '1px', `Expected 1px border on Share Sheet button: ${JSON.stringify(borderWidths)}`);
      assert.equal(borderWidths.copyUrl, '1px', `Expected 1px border on Copy URL button: ${JSON.stringify(borderWidths)}`);
      assert.equal(borderWidths.retry, '1px', `Expected 1px border on Retry button: ${JSON.stringify(borderWidths)}`);

      // Focus Retry via keyboard so :focus-visible ring is visible and run axe-core in error state
      const copyUrlBtn = page.getByRole('button', { name: 'Copy URL' });
      await copyUrlBtn.focus();
      await page.keyboard.press('Tab');
      if (captureScreenshots && variant.theme === 'dark' && variant.surface === 'default') {
        await page.screenshot({ path: '/tmp/ios-shortcut-dark-error.png' });
      }
      await runAxeAudit(page, `PwaInstallBanner iOS Shortcut error (${variant.label})`);

      // 3. Copy URL button has distinct accessible name and announces via polite LiveStatusRegion
      await copyUrlBtn.click();
      await page.waitForFunction(
        () =>
          document
            .querySelector('[data-testid="ios-shortcut-copy-url-status"]')
            ?.textContent?.includes('Upload URL copied to clipboard'),
        undefined,
        { timeout: 3000 }
      );
      const copiedAfterUrl = await page.evaluate(() => window.__copiedTexts);
      assert.equal(copiedAfterUrl[0], 'https://airbridge.local:5443/api/shortcut-share');

      // 4. Focus Retry -> activate -> stays mounted & focused with aria-disabled/aria-busy while in-flight
      await retryBtn.focus();
      await page.keyboard.press('Enter');
      await page.waitForFunction(
        () =>
          document
            .querySelector('[data-testid="ios-shortcut-token-status"]')
            ?.textContent?.includes('Minting scoped token...'),
        undefined,
        { timeout: 3000 }
      );

      const retryBusyState = await page.evaluate(() => {
        const btn = document.querySelector('[data-testid="ios-shortcut-retry-token"]');
        return {
          exists: Boolean(btn),
          isFocused: document.activeElement === btn,
          hasNativeDisabled: btn ? btn.hasAttribute('disabled') : null,
          ariaDisabled: btn?.getAttribute('aria-disabled'),
          ariaBusy: btn?.getAttribute('aria-busy'),
          calls: window.__shortcutMintCalls,
        };
      });
      assert.equal(retryBusyState.exists, true, 'Retry button must stay mounted while retry is in flight');
      assert.equal(retryBusyState.isFocused, true, `Expected Retry to retain focus while busy: ${JSON.stringify(retryBusyState)}`);
      assert.equal(retryBusyState.hasNativeDisabled, false, 'Retry must not use native disabled while busy');
      assert.equal(retryBusyState.ariaDisabled, 'true');
      assert.equal(retryBusyState.ariaBusy, 'true');
      assert.equal(retryBusyState.calls, 2);

      // Repeated click while busy must be blocked without moving focus
      await retryBtn.click({ force: true });
      const callsAfterDuplicateClick = await page.evaluate(() => window.__shortcutMintCalls);
      assert.equal(callsAfterDuplicateClick, 2, 'Duplicate Retry click while busy must be ignored');

      // Release Retry promise -> focus moves to Shortcut Token copy button, polite region announces ready
      await page.evaluate(() => window.__releaseShortcutMint?.());
      const copyTokenBtn = page.getByRole('button', { name: 'Copy Token' });
      await copyTokenBtn.waitFor({ state: 'visible' });

      await page.waitForFunction(
        () =>
          document
            .querySelector('[data-testid="ios-shortcut-token-status"]')
            ?.textContent?.includes('Shortcut token ready'),
        undefined,
        { timeout: 3000 }
      );
      await page.waitForFunction(
        () =>
          document.activeElement === document.querySelector('[data-testid="ios-shortcut-copy-token"]'),
        undefined,
        { timeout: 3000 }
      );
      assert.equal((await assertiveError.textContent())?.trim(), '');

      // 5. Copy Token button has distinct accessible name and announces via polite LiveStatusRegion
      await copyTokenBtn.click();
      await page.waitForFunction(
        () =>
          document
            .querySelector('[data-testid="ios-shortcut-copy-token-status"]')
            ?.textContent?.includes('Shortcut token copied to clipboard'),
        undefined,
        { timeout: 3000 }
      );
      const copiedAfterToken = await page.evaluate(() => window.__copiedTexts);
      assert.equal(copiedAfterToken[1], 'ab_sc_retry_ok_123456');

      if (captureScreenshots && variant.theme === 'light' && variant.surface === 'default') {
        await page.screenshot({ path: '/tmp/ios-shortcut-light-ready.png' });
      }
      await runAxeAudit(page, `PwaInstallBanner iOS Shortcut ready (${variant.label})`);

      // 6. Focus Refresh -> activate -> retains focus with aria-disabled/aria-busy while in-flight
      const refreshBtn = page.getByTestId('ios-shortcut-refresh-token');
      await refreshBtn.focus();
      await page.keyboard.press('Enter');
      await page.waitForFunction(
        () =>
          document
            .querySelector('[data-testid="ios-shortcut-token-status"]')
            ?.textContent?.includes('Minting scoped token...'),
        undefined,
        { timeout: 3000 }
      );

      const refreshBusyState = await page.evaluate(() => {
        const btn = document.querySelector('[data-testid="ios-shortcut-refresh-token"]');
        return {
          isFocused: document.activeElement === btn,
          hasNativeDisabled: btn ? btn.hasAttribute('disabled') : null,
          ariaDisabled: btn?.getAttribute('aria-disabled'),
          ariaBusy: btn?.getAttribute('aria-busy'),
          calls: window.__shortcutMintCalls,
        };
      });
      assert.equal(refreshBusyState.isFocused, true, `Expected Refresh to retain focus while busy: ${JSON.stringify(refreshBusyState)}`);
      assert.equal(refreshBusyState.hasNativeDisabled, false, 'Refresh must not use native disabled while busy');
      assert.equal(refreshBusyState.ariaDisabled, 'true');
      assert.equal(refreshBusyState.ariaBusy, 'true');
      assert.equal(refreshBusyState.calls, 3);

      // Duplicate click while busy must be blocked
      await refreshBtn.click({ force: true });
      assert.equal(await page.evaluate(() => window.__shortcutMintCalls), 3);

      // Release Refresh promise -> polite status announces ready and Refresh keeps focus
      await page.evaluate(() => window.__releaseShortcutMint?.());
      await page.waitForFunction(
        () =>
          document
            .querySelector('[data-testid="ios-shortcut-token-status"]')
            ?.textContent?.includes('Shortcut token ready'),
        undefined,
        { timeout: 3000 }
      );
      await page.getByText('ab_sc_refresh_ok_789012').waitFor({ state: 'visible' });
      const focusedAfterRefresh = await page.evaluate(
        () => document.activeElement === document.querySelector('[data-testid="ios-shortcut-refresh-token"]')
      );
      assert.equal(focusedAfterRefresh, true, 'Refresh button should retain focus after refresh resolves');

      console.log(`  [PASS] PwaInstallBanner iOS Shortcut guide (${variant.label})`);
    } finally {
      await context.close();
    }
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
    await testIosShortcutGuideAccessibility(browser, baseUrl, captureScreenshots);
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
