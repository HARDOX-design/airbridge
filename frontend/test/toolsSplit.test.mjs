import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');
const screenshotDir = process.env.SCREENSHOT_DIR || '';

const HARNESS_HTML = `<!doctype html>
<html lang="en" class="dark">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Tools Split Harness</title>
  </head>
  <body class="bg-[#0B0C0E] text-white">
    <div id="root"></div>
    <script type="module" src="/@tools-split-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { DeviceRemoteTools } from '/src/components/DeviceRemoteTools.tsx';
import { SecurityTabPanel } from '/src/components/SecurityTabPanel.tsx';
import { I18nProvider } from '/src/i18n/I18nProvider.tsx';
import { loadLocaleCatalog } from '/src/i18n/locale.ts';

function ToolsHarness({ initialIsHost, initialSettings }) {
  const [roomSettings, setRoomSettings] = useState({
    roomName: 'Studio Room',
    maxParticipants: 0,
    allowUploads: true,
    allowChat: true,
    allowClipboard: true,
    allowRemoteInput: false,
    allowRemoteMediaControl: false,
    allowRemoteHostCommands: false,
    remoteHostCommandPresets: {
      lockScreen: true,
      sleep: false,
      displayOff: false,
    },
    ...initialSettings,
  });

  const devices = [
    { id: 'host-1', name: 'MacBook Pro', os: 'macOS', ip: '192.168.1.10', connectedAt: Date.now() },
    { id: 'peer-1', name: 'Pixel 9', os: 'Android', ip: '192.168.1.22', connectedAt: Date.now() },
  ];

  const serverInfo = {
    isHost: initialIsHost,
    primaryIp: '192.168.1.10',
    port: 5050,
    httpsPort: 5443,
    os: 'macOS',
    isMac: true,
    capabilities: {
      roomSettings: true,
      openUrl: true,
      remoteMediaControl: true,
      remoteHostCommands: true,
      remoteHostCommandPresets: ['lock_screen', 'sleep', 'display_off'],
      remoteInputControl: {
        pointer: true,
        keyboard: true,
        presenter: true,
        permissionRequired: false,
        platform: 'darwin',
      },
    },
    roomSettings,
  };

  const handleUpdateRoomSettings = async (patch) => {
    setRoomSettings((prev) => ({ ...prev, ...patch }));
    return true;
  };

  return React.createElement(
    'main',
    {
      className: 'min-h-screen p-6',
      style: { background: 'var(--surface)', color: 'var(--text-primary)' },
    },
    React.createElement(DeviceRemoteTools, {
      isConnected: true,
      devices,
      myDeviceId: initialIsHost ? 'host-1' : 'peer-1',
      serverInfo,
      roomSettings,
      onUpdateRoomSettings: handleUpdateRoomSettings,
      onRingDevice: () => {},
      onPingMac: () => {},
      onSendUrlToDevice: () => true,
      showToast: () => {},
    })
  );
}

function SecurityHarness({ initialIsHost }) {
  const [roomSettings, setRoomSettings] = useState({
    roomName: 'Studio Room',
    maxParticipants: 0,
    allowUploads: true,
    allowChat: true,
    allowClipboard: true,
    allowRemoteInput: true,
    allowRemoteMediaControl: false,
    allowRemoteHostCommands: false,
  });

  return React.createElement(
    'main',
    {
      className: 'min-h-screen p-6 max-w-lg mx-auto',
      style: { background: 'var(--surface)', color: 'var(--text-primary)' },
    },
    React.createElement(SecurityTabPanel, {
      shouldReduceMotion: true,
      isHost: initialIsHost,
      serverInfo: {
        isHost: initialIsHost,
        pendingApprovalRequests: [],
        approvedDevices: [],
        roomSettings,
      },
      roomSettings,
      officePin: '1234',
      customPin: '',
      localEnabled: false,
      localRequireApproval: false,
      localRequireReceiveReview: false,
      defaultFolderInput: '~/Downloads/AirBridge',
      isSavingDefaultFolder: false,
      defaultFolderError: '',
      customLimit: '0',
      approvingId: null,
      isGeneratingPin: false,
      copiedPin: false,
      copiedLink: false,
      copiedFingerprint: false,
      auditState: { loading: false, error: '', events: [] },
      auditViewState: 'empty',
      expandedAuditIds: new Set(),
      installedVersionTag: 'v1.5.0',
      hasUpdateVaultDestination: false,
      hasUpdateRoomSettings: true,
      hasApproveDevice: false,
      onToggleRemoteHostControl: (key, nextValue) => {
        setRoomSettings((prev) => ({ ...prev, [key]: nextValue }));
      },
      onToggleProtection: () => {},
      onDefaultFolderInputChange: () => {},
      onSaveDefaultFolder: (e) => e.preventDefault(),
      onToggleReceiveReview: () => {},
      onCustomLimitChange: () => {},
      onCustomLimitBlur: () => {},
      onSelectRoomLimitPreset: () => {},
      onToggleRequireApproval: () => {},
      onApproveDeviceDecision: async () => {},
      onGenerateNewPin: () => {},
      onCopyPin: () => {},
      onCopyLink: () => {},
      onCopyFingerprint: () => {},
      onRefreshAuditEvents: () => {},
      onToggleExpandedAuditId: () => {},
    })
  );
}

function HarnessApp() {
  const params = new URLSearchParams(window.location.search);
  const view = params.get('view') || 'tools';
  const isHost = params.get('isHost') !== 'false';
  const presetEnabled = params.get('enabled') === 'true';

  if (view === 'security') {
    return React.createElement(SecurityHarness, { initialIsHost: isHost });
  }

  return React.createElement(ToolsHarness, {
    initialIsHost: isHost,
    initialSettings: presetEnabled
      ? {
          allowRemoteInput: true,
          allowRemoteMediaControl: true,
          allowRemoteHostCommands: false,
        }
      : {},
  });
}

(async () => {
  await loadLocaleCatalog('en');
  createRoot(document.getElementById('root')).render(
    React.createElement(
      I18nProvider,
      { initialLocale: 'en' },
      React.createElement(
        LazyMotion,
        { features: domAnimation },
        React.createElement(HarnessApp)
      )
    )
  );
})();
`;

async function saveShot(page, filename) {
  if (!screenshotDir) return;
  fs.mkdirSync(screenshotDir, { recursive: true });
  await page.screenshot({ path: path.join(screenshotDir, filename), fullPage: true });
}

async function main() {
  const vite = await createServer({
    root: frontendRoot,
    configFile: path.join(frontendRoot, 'vite.config.ts'),
    server: { port: 0, strictPort: false, hmr: false },
    logLevel: 'silent',
    plugins: [
      {
        name: 'tools-split-harness-plugin',
        resolveId(id) {
          if (id === '/@tools-split-harness') return '\0tools-split-harness';
        },
        load(id) {
          if (id === '\0tools-split-harness') return HARNESS_ENTRY;
        },
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            const urlPath = (req.url || '/').split('?')[0];
            if (urlPath === '/__tools-split') {
              const html = await server.transformIndexHtml(req.url || '/__tools-split', HARNESS_HTML);
              res.setHeader('Content-Type', 'text/html');
              res.end(html);
              return;
            }
            next();
          });
        },
      },
    ],
  });

  await vite.listen();
  const address = vite.httpServer.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const launchOptions = {
    headless: true,
    args: ['--no-sandbox', '--disable-gpu'],
  };
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    launchOptions.executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  }

  const browser = await chromium.launch(launchOptions);
  try {
    // 1. Desktop Host: Default Quick Utilities view -> 0 locked banners, 0 RoomDirectoryCard, 2-col grid, 0/3 active badge
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      reducedMotion: 'reduce',
      serviceWorkers: 'block',
    });
    const page = await context.newPage();
    await page.goto(`${baseUrl}/__tools-split?view=tools&isHost=true`, { waitUntil: 'domcontentloaded' });

    const tablist = page.getByRole('tablist', { name: 'Tools views' });
    await tablist.waitFor({ state: 'visible', timeout: 10000 });

    const quickTab = page.getByTestId('tools-tab-utilities');
    const hostTab = page.getByTestId('tools-tab-host-controls');
    const badge = page.getByTestId('tools-host-controls-badge');

    assert.equal(await quickTab.getAttribute('aria-selected'), 'true');
    assert.equal(await hostTab.getAttribute('aria-selected'), 'false');
    assert.equal((await badge.textContent())?.trim(), '0/3 active');

    // Quick Utilities renders Find My Phone, Ping Host Computer, Send URL to Device with zero locked banners
    await page.getByTestId('tools-find-phone-card').waitFor({ state: 'visible' });
    await page.getByTestId('tools-ping-host-card').waitFor({ state: 'visible' });
    await page.getByTestId('remote-send-url-card').waitFor({ state: 'visible' });

    assert.equal(await page.getByTestId('remote-input-disabled-notice').count(), 0);
    assert.equal(await page.getByTestId('remote-media-disabled-notice').count(), 0);
    assert.equal(await page.getByTestId('remote-host-commands-disabled-notice').count(), 0);
    assert.equal(await page.getByTestId('room-directory-card').count(), 0);

    // Verify 2-column desktop layout: Find My Phone and Ping Host Computer share the same top Y coordinate
    const findBox = await page.getByTestId('tools-find-phone-card').boundingBox();
    const pingBox = await page.getByTestId('tools-ping-host-card').boundingBox();
    assert.ok(findBox && pingBox, 'Expected bounding boxes for Quick Utilities cards');
    assert.ok(
      Math.abs(findBox.y - pingBox.y) < 4 && pingBox.x > findBox.x + findBox.width * 0.5,
      'Expected Find My Phone and Ping Host Computer side-by-side on desktop'
    );

    await saveShot(page, 'tools-quick-utilities-desktop.png');

    // 2. Switch to Host Controls via keyboard ArrowRight (ARIA tablist contract)
    await quickTab.focus();
    await page.keyboard.press('ArrowRight');
    assert.equal(await hostTab.getAttribute('aria-selected'), 'true');
    await page.getByTestId('host-permissions-bar').waitFor({ state: 'visible' });
    await page.getByTestId('host-controls-empty-state').waitFor({ state: 'visible' });

    // Host sees 3 switches in Host Permissions bar
    const inputSwitch = page.getByTestId('host-permission-toggle-allowRemoteInput');
    const mediaSwitch = page.getByTestId('host-permission-toggle-allowRemoteMediaControl');
    const cmdSwitch = page.getByTestId('host-permission-toggle-allowRemoteHostCommands');
    assert.equal(await inputSwitch.getAttribute('aria-checked'), 'false');
    assert.equal(await mediaSwitch.getAttribute('aria-checked'), 'false');
    assert.equal(await cmdSwitch.getAttribute('aria-checked'), 'false');

    // Toggle Remote Input and Remote Host Commands ON -> badge updates to 2/3 active and panels appear immediately
    await inputSwitch.click();
    assert.equal((await badge.textContent())?.trim(), '1/3 active');
    await page.getByTestId('remote-input-card').waitFor({ state: 'visible' });

    await cmdSwitch.click();
    assert.equal((await badge.textContent())?.trim(), '2/3 active');
    await page.getByTestId('remote-host-commands-card').waitFor({ state: 'visible' });
    assert.equal(await page.getByTestId('host-controls-empty-state').count(), 0);

    await saveShot(page, 'tools-host-controls-host-active.png');

    // 3. Non-host peer sees read-only status pills in Host Controls
    await page.goto(`${baseUrl}/__tools-split?view=tools&isHost=false&enabled=true`, { waitUntil: 'domcontentloaded' });
    await page.getByTestId('tools-tab-host-controls').waitFor({ state: 'visible' });
    assert.equal((await page.getByTestId('tools-host-controls-badge').textContent())?.trim(), '2/3 active');
    await page.getByTestId('tools-tab-host-controls').click();
    await page.getByTestId('host-permission-status-allowRemoteInput').waitFor({ state: 'visible' });
    await page.getByTestId('host-permission-status-allowRemoteMediaControl').waitFor({ state: 'visible' });
    await page.getByTestId('host-permission-status-allowRemoteHostCommands').waitFor({ state: 'visible' });
    assert.equal(await page.locator('[data-testid^="host-permission-toggle-"]').count(), 0);

    // 4. SecurityTabPanel: Host toggles & Peer read-only statuses for Remote Host Controls
    await page.goto(`${baseUrl}/__tools-split?view=security&isHost=true`, { waitUntil: 'domcontentloaded' });
    const secSection = page.getByTestId('remote-host-controls-section');
    await secSection.waitFor({ state: 'visible' });
    assert.equal((await page.getByTestId('security-remote-host-controls-count').textContent())?.trim(), '1/3 active');
    const secSwitches = secSection.locator('button[role="switch"]');
    assert.equal(await secSwitches.count(), 3);
    await secSwitches.nth(2).click();
    assert.equal((await page.getByTestId('security-remote-host-controls-count').textContent())?.trim(), '2/3 active');
    await saveShot(page, 'security-remote-host-controls-host.png');

    await page.goto(`${baseUrl}/__tools-split?view=security&isHost=false`, { waitUntil: 'domcontentloaded' });
    await page.getByTestId('remote-host-controls-section').waitFor({ state: 'visible' });
    assert.equal(await page.getByTestId('remote-host-controls-section').locator('button[role="switch"]').count(), 0);
    await page.getByTestId('security-remote-host-control-status-allowRemoteInput').waitFor({ state: 'visible' });
    await page.getByTestId('security-remote-host-control-status-allowRemoteMediaControl').waitFor({ state: 'visible' });
    await page.getByTestId('security-remote-host-control-status-allowRemoteHostCommands').waitFor({ state: 'visible' });

    await context.close();

    // 5. Mobile viewport: Quick Utilities stacks to single column with no horizontal overflow
    const mobileCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      reducedMotion: 'reduce',
      serviceWorkers: 'block',
    });
    const mobilePage = await mobileCtx.newPage();
    await mobilePage.goto(`${baseUrl}/__tools-split?view=tools&isHost=true`, { waitUntil: 'domcontentloaded' });
    await mobilePage.getByTestId('tools-find-phone-card').waitFor({ state: 'visible' });
    const mFind = await mobilePage.getByTestId('tools-find-phone-card').boundingBox();
    const mPing = await mobilePage.getByTestId('tools-ping-host-card').boundingBox();
    assert.ok(mFind && mPing && mPing.y > mFind.y + mFind.height - 2, 'Expected Quick Utilities cards to stack vertically on mobile');
    await saveShot(mobilePage, 'tools-quick-utilities-mobile.png');
    await mobileCtx.close();

    console.log('PASS: Tools Quick Utilities & Host Controls split Playwright checks passed.');
  } finally {
    await browser.close();
    await vite.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
