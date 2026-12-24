import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright';
import AxeBuilder from '@axe-core/playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');
const SCREENSHOT_DIR = process.env.COMMAND_PALETTE_SCREENSHOT_DIR || '';

function resolveChromiumExecutable() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  }
  const bundled = chromium.executablePath();
  if (bundled && fs.existsSync(bundled)) {
    return undefined;
  }
  for (const candidate of ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

async function saveScreenshot(page, filename) {
  if (!SCREENSHOT_DIR) return;
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, filename) });
}

const HARNESS_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Command Palette & Security Flows Harness</title>
  </head>
  <body class="bg-[#0B0D11] text-white">
    <div id="root"></div>
    <script type="module" src="/@command-palette-flows-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useState, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { I18nProvider } from '/src/i18n/index.ts';
import { CommandPaletteModal } from '/src/components/CommandPaletteModal.tsx';
import { OfficeSecuritySettingsModal } from '/src/components/OfficeSecuritySettingsModal.tsx';

const MOCK_FILES = [
  { name: 'quarterly-report.pdf.abenc', size: 48200, path: '/api/download/quarterly-report.pdf.abenc', isDirectory: false },
  { name: 'DesignAssets', size: 128000, path: '/api/download/DesignAssets', isDirectory: true },
  { name: 'wireframe.png', size: 15400, path: '/api/download/wireframe.png', isDirectory: false },
];

const MOCK_MOBILE_DEVICES = [
  { id: 'dev-iphone', name: 'iPhone 16 Pro', os: 'iOS', connectedAt: Date.now() - 30000 },
  { id: 'dev-pixel', name: 'Pixel 9', os: 'Android', connectedAt: Date.now() - 15000 },
];

function HarnessApp() {
  const params = new URLSearchParams(window.location.search);
  const mode = params.get('mode') || 'palette';
  const isHost = params.get('isHost') !== 'false';
  const mobileDevices = params.get('mobileDevices') === 'empty' ? [] : MOCK_MOBILE_DEVICES;
  const [isOpen, setIsOpen] = useState(true);

  useEffect(() => {
    document.documentElement.classList.add('dark');
    window.__EVENTS__ = [];
    window.__REOPEN__ = () => setIsOpen(true);
  }, []);

  const record = (event) => {
    window.__EVENTS__.push(event);
  };

  if (mode === 'security') {
    return React.createElement(
      LazyMotion,
      { features: domAnimation, strict: true },
      React.createElement(
        I18nProvider,
        null,
        React.createElement(OfficeSecuritySettingsModal, {
          isOpen,
          onClose: () => setIsOpen(false),
          officeSecurityEnabled: true,
          officePin: '4821',
          serverInfo: {
            primaryIp: '192.168.1.42',
            port: 5050,
            httpsPort: 5443,
            mdnsActive: true,
            localHostname: 'airbridge.local',
            os: 'macOS',
            isMac: true,
            isWindows: false,
            isLinux: false,
            isHost,
            allIps: [{ address: '192.168.1.42', interface: 'en0', isWifi: true }],
          },
          onConfigureSecurity: async () => {
            record({ type: 'configure-security' });
            return false;
          },
          roomSettings: { maxParticipants: 5, requireReceiveReview: false },
          onUpdateRoomSettings: async () => {
            record({ type: 'update-room-settings' });
            return false;
          },
          showToast: (msg) => record({ type: 'toast', msg }),
        })
      )
    );
  }

  return React.createElement(
    LazyMotion,
    { features: domAnimation, strict: true },
    React.createElement(
      I18nProvider,
      null,
      React.createElement(CommandPaletteModal, {
        isOpen,
        onClose: () => {
          record({ type: 'close' });
          setIsOpen(false);
        },
        theme: 'dark',
        isHost,
        files: MOCK_FILES,
        mobileDevices,
        onNavigate: (tab) => record({ type: 'navigate', tab }),
        onToggleTheme: () => record({ type: 'toggle-theme' }),
        onOpenQR: () => record({ type: 'open-qr' }),
        onOpenSecurity: () => record({ type: 'open-security' }),
        onRingDevice: (target, targetDeviceId, targetLabel) =>
          record({ type: 'ring', target, targetDeviceId, targetLabel }),
        onPingMac: () => record({ type: 'ping-mac' }),
        onDownloadFile: (file) => record({ type: 'download', name: file.name, isDirectory: Boolean(file.isDirectory) }),
        onDecryptFile: (file) => record({ type: 'decrypt', name: file.name }),
        onOpenFolder: (file) => record({ type: 'open-folder', name: file.name }),
        onPreviewFile: (file) => record({ type: 'preview', name: file.name }),
      })
    )
  );
}

createRoot(document.getElementById('root')).render(React.createElement(HarnessApp));
`;

async function main() {
  const vite = await createServer({
    root: frontendRoot,
    logLevel: 'error',
    server: { port: 0, strictPort: false, hmr: false },
    plugins: [
      {
        name: 'command-palette-flows-harness',
        resolveId(id) {
          if (id === '/@command-palette-flows-harness') return '\0command-palette-flows-harness';
          return null;
        },
        load(id) {
          if (id === '\0command-palette-flows-harness') return HARNESS_ENTRY;
          return null;
        },
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url && req.url.startsWith('/__harness')) {
              const html = await server.transformIndexHtml(req.url, HARNESS_HTML);
              res.statusCode = 200;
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
  const port = vite.httpServer.address().port;
  const baseUrl = `http://127.0.0.1:${port}/__harness`;

  const executablePath = resolveChromiumExecutable();
  const browser = await chromium.launch({
    ...(executablePath ? { executablePath } : {}),
    args: ['--no-sandbox'],
  });

  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();

    // 1. Host Command Palette: .abenc sub-menu + Backspace + Decrypt action
    await page.goto(`${baseUrl}?mode=palette&isHost=true`, { waitUntil: 'networkidle' });
    const combobox = page.locator('input[role="combobox"]');
    await combobox.waitFor({ state: 'visible' });
    await combobox.fill('quarterly-report');
    await page.keyboard.press('Enter');

    const breadcrumb = page.getByTestId('command-palette-breadcrumb');
    await breadcrumb.waitFor({ state: 'visible' });
    assert.ok((await breadcrumb.textContent()).includes('quarterly-report.pdf.abenc'));

    const options = page.locator('[role="option"]');
    assert.equal(await options.count(), 2);
    assert.ok((await options.nth(0).textContent()).includes('Decrypt and save'));
    assert.ok((await options.nth(1).textContent()).includes('Download raw .abenc'));

    // Screenshot: .abenc sub-menu
    await saveScreenshot(page, 'command-palette-abenc-submenu.png');

    // Verify aria-activedescendant updates on ArrowDown
    const initialActive = await combobox.getAttribute('aria-activedescendant');
    await page.keyboard.press('ArrowDown');
    const secondActive = await combobox.getAttribute('aria-activedescendant');
    assert.notEqual(initialActive, secondActive);

    // Backspace returns to root when query is empty
    await page.keyboard.press('Backspace');
    await breadcrumb.waitFor({ state: 'hidden' });

    // 1b. vault-item sub-view: focusing Back button and pressing Enter restores root view with zero unintended actions
    await page.evaluate(() => {
      window.__EVENTS__ = [];
    });
    await combobox.fill('quarterly-report');
    await page.keyboard.press('Enter');
    await breadcrumb.waitFor({ state: 'visible' });

    const backButton = page.getByTestId('command-palette-back');
    await backButton.focus();
    await saveScreenshot(page, 'command-palette-back-focus.png');
    await page.keyboard.press('Enter');
    await breadcrumb.waitFor({ state: 'hidden' });
    assert.equal(
      await page.evaluate(() => document.activeElement?.getAttribute('role')),
      'combobox',
      'Focus should return to combobox input after Enter on Back button in vault-item sub-view'
    );
    assert.deepEqual(
      await page.evaluate(() => window.__EVENTS__),
      [],
      'Pressing Enter on Back button in vault-item sub-view must not trigger any command'
    );

    // Space also activates the Back button in vault-item sub-view
    await combobox.fill('quarterly-report');
    await page.keyboard.press('Enter');
    await breadcrumb.waitFor({ state: 'visible' });
    await backButton.focus();
    await page.keyboard.press('Space');
    await breadcrumb.waitFor({ state: 'hidden' });
    assert.deepEqual(await page.evaluate(() => window.__EVENTS__), []);

    // 2. Folder sub-menu ("Browse folder" first, "Download as .zip" second)
    await combobox.fill('DesignAssets');
    await page.keyboard.press('Enter');
    await breadcrumb.waitFor({ state: 'visible' });
    assert.equal(await options.count(), 2);
    assert.ok((await options.nth(0).textContent()).includes('Browse folder'));
    assert.ok((await options.nth(1).textContent()).includes('Download as .zip'));
    await saveScreenshot(page, 'command-palette-folder-submenu.png');

    // Select "Browse folder"
    await page.keyboard.press('Enter');
    let events = await page.evaluate(() => window.__EVENTS__);
    assert.deepEqual(events[0], { type: 'open-folder', name: 'DesignAssets' });

    // 3. Find Phone ring picker (iPhone 16 Pro + Pixel 9 + Ring all mobile devices)
    await page.evaluate(() => {
      window.__EVENTS__ = [];
      window.__REOPEN__();
    });
    await combobox.waitFor({ state: 'visible' });
    await combobox.fill('Find My Phone');
    await page.keyboard.press('Enter');
    await breadcrumb.waitFor({ state: 'visible' });
    assert.equal(await options.count(), 3);
    assert.ok((await options.nth(0).textContent()).includes('iPhone 16 Pro'));
    assert.ok((await options.nth(0).textContent()).includes('iOS'));
    assert.ok((await options.nth(1).textContent()).includes('Pixel 9'));
    assert.ok((await options.nth(1).textContent()).includes('Android'));
    assert.ok((await options.nth(2).textContent()).includes('Ring all mobile devices'));
    await saveScreenshot(page, 'command-palette-ring-picker.png');

    // 3b. ring-picker sub-view: focusing Back button and pressing Enter restores root view with zero unintended actions
    await backButton.focus();
    await page.keyboard.press('Enter');
    await breadcrumb.waitFor({ state: 'hidden' });
    assert.equal(
      await page.evaluate(() => document.activeElement?.getAttribute('role')),
      'combobox',
      'Focus should return to combobox input after Enter on Back button in ring-picker sub-view'
    );
    assert.deepEqual(
      await page.evaluate(() => window.__EVENTS__),
      [],
      'Pressing Enter on Back button in ring-picker sub-view must not trigger any ring action'
    );

    // Re-enter ring-picker and verify programmatic focus on an option button fires activateItem only once
    await combobox.fill('Find My Phone');
    await page.keyboard.press('Enter');
    await breadcrumb.waitFor({ state: 'visible' });
    await options.nth(0).focus();
    await page.keyboard.press('Enter');
    events = await page.evaluate(() => window.__EVENTS__);
    assert.equal(
      events.filter((ev) => ev.type === 'ring').length,
      1,
      'Enter on a programmatically focused option button must only fire activateItem once'
    );
    assert.deepEqual(events[0], {
      type: 'ring',
      target: 'ios',
      targetDeviceId: 'dev-iphone',
      targetLabel: 'iPhone 16 Pro',
    });

    // 4. Non-host peer: Office Security command is hidden in Command Palette (empty-state a11y & keyboard checks)
    await page.goto(`${baseUrl}?mode=palette&isHost=false`, { waitUntil: 'networkidle' });
    await combobox.waitFor({ state: 'visible' });
    const listbox = page.locator('[role="listbox"]');
    const emptyState = page.getByTestId('command-palette-empty-state');

    // Verify persistent LiveStatusRegion is mounted and sr-only when results exist
    assert.equal(await listbox.count(), 1);
    assert.equal(await combobox.getAttribute('aria-expanded'), 'true');
    const populatedListboxId = await listbox.getAttribute('id');
    assert.ok(populatedListboxId);
    assert.equal(await combobox.getAttribute('aria-controls'), populatedListboxId);
    assert.equal(await emptyState.getAttribute('role'), 'status');
    assert.equal(await emptyState.getAttribute('aria-live'), 'polite');
    assert.equal(await emptyState.getAttribute('class'), 'sr-only');
    assert.equal((await emptyState.textContent())?.trim(), '');

    // Trigger empty search state
    await combobox.fill('Office Security');
    assert.equal(await options.count(), 0);
    assert.equal(await listbox.count(), 0, 'role="listbox" must not be rendered when there are no results');
    assert.equal(await combobox.getAttribute('aria-expanded'), 'false');
    assert.equal(await combobox.getAttribute('aria-controls'), null);
    assert.equal(await combobox.getAttribute('aria-activedescendant'), null);
    await emptyState.waitFor({ state: 'visible' });
    assert.equal(await emptyState.getAttribute('role'), 'status');
    assert.equal(await emptyState.getAttribute('aria-live'), 'polite');
    assert.ok((await emptyState.textContent())?.includes('No matching commands'));
    await saveScreenshot(page, 'command-palette-empty-search.png');

    // Run axe-core audit on empty search state
    const emptySearchAxe = await new AxeBuilder({ page })
      .withRules(['aria-required-children', 'aria-valid-attr', 'aria-valid-attr-value', 'aria-roles'])
      .analyze();
    assert.equal(
      emptySearchAxe.violations.length,
      0,
      `Expected 0 axe violations on empty command palette search, got: ${JSON.stringify(emptySearchAxe.violations, null, 2)}`
    );

    // ArrowDown, ArrowUp, Enter while empty must be safe no-ops
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('Enter');
    assert.equal(await combobox.isVisible(), true, 'Modal must remain open after Enter on empty state');
    assert.deepEqual(await page.evaluate(() => window.__EVENTS__), []);

    // Clearing the query restores role="listbox", aria-expanded, aria-controls, and collapses LiveStatusRegion
    await combobox.fill('');
    assert.equal(await listbox.count(), 1);
    assert.ok((await options.count()) > 0);
    assert.equal(await combobox.getAttribute('aria-expanded'), 'true');
    assert.equal(await combobox.getAttribute('aria-controls'), populatedListboxId);
    assert.ok(await combobox.getAttribute('aria-activedescendant'));
    assert.equal(await emptyState.getAttribute('class'), 'sr-only');
    assert.equal((await emptyState.textContent())?.trim(), '');

    // 4b. Empty ring-picker sub-view: no listbox, visible role="status", axe clean, Backspace returns to root
    await page.goto(`${baseUrl}?mode=palette&isHost=true&mobileDevices=empty`, { waitUntil: 'networkidle' });
    await combobox.waitFor({ state: 'visible' });
    await combobox.fill('Find My Phone');
    await page.keyboard.press('Enter');
    await breadcrumb.waitFor({ state: 'visible' });
    assert.equal(await options.count(), 0);
    assert.equal(await listbox.count(), 0, 'role="listbox" must not be rendered in empty ring-picker sub-view');
    assert.equal(await combobox.getAttribute('aria-expanded'), 'false');
    assert.equal(await combobox.getAttribute('aria-controls'), null);
    assert.equal(await combobox.getAttribute('aria-activedescendant'), null);
    await emptyState.waitFor({ state: 'visible' });
    assert.ok((await emptyState.textContent())?.includes('No matching commands'));
    await saveScreenshot(page, 'command-palette-empty-ring-picker.png');

    const emptyRingPickerAxe = await new AxeBuilder({ page })
      .withRules(['aria-required-children', 'aria-valid-attr', 'aria-valid-attr-value', 'aria-roles'])
      .analyze();
    assert.equal(
      emptyRingPickerAxe.violations.length,
      0,
      `Expected 0 axe violations on empty ring-picker sub-view, got: ${JSON.stringify(emptyRingPickerAxe.violations, null, 2)}`
    );

    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('Enter');
    assert.equal(await breadcrumb.isVisible(), true);
    assert.deepEqual(await page.evaluate(() => window.__EVENTS__), []);

    await page.keyboard.press('Backspace');
    await breadcrumb.waitFor({ state: 'hidden' });
    assert.equal(await listbox.count(), 1);
    assert.equal(await combobox.getAttribute('aria-expanded'), 'true');
    assert.ok(await combobox.getAttribute('aria-controls'));
    assert.equal(await emptyState.getAttribute('class'), 'sr-only');

    // 5. Non-host peer: OfficeSecuritySettingsModal has disabled controls + host-only notice
    await page.goto(`${baseUrl}?mode=security&isHost=false`, { waitUntil: 'networkidle' });
    const notice = page.getByTestId('office-security-host-only-notice');
    await notice.waitFor({ state: 'visible' });
    const switches = page.locator('button[role="switch"]');
    assert.equal(await switches.nth(0).isDisabled(), true);
    assert.equal(await switches.nth(1).isDisabled(), true);
    const limitInput = page.locator('input[type="number"]');
    assert.equal(await limitInput.isDisabled(), true);
    for (const label of ['Unlimited', '2', '5', '10', '20']) {
      assert.equal(await page.getByRole('button', { name: label, exact: true }).isDisabled(), true);
    }
    const regenBtn = page.getByRole('button', { name: /New PIN/i });
    assert.equal(await regenBtn.isDisabled(), true);
    await saveScreenshot(page, 'office-security-non-host.png');

    console.log('PASS: All Command Palette sub-action, ring picker, and non-host security Playwright checks passed.');
  } finally {
    await browser.close();
    await vite.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
