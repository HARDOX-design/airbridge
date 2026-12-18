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
    <title>AirBridge LiveAnnouncer Flows Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@a11y-flows-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import '/src/index.css';
import { LiveAnnouncerProvider } from '/src/components/LiveAnnouncer.tsx';
import { NetworkTroubleshooterModal } from '/src/components/NetworkTroubleshooterModal.tsx';
import { ShareDownloadPage } from '/src/components/ShareDownloadPage.tsx';
import { ShareLinkModal } from '/src/components/ShareLinkModal.tsx';
import { FolderBrowser } from '/src/components/FolderBrowser.tsx';
import { ExtensionHostGate } from '/src/components/ExtensionHostGate.tsx';

function A11yFlowsHarness() {
  const params = new URLSearchParams(window.location.search);
  const flow = params.get('flow') || 'diagnostics';
  const token = params.get('token') || 'tok-pin';

  let content = null;

  if (flow === 'diagnostics') {
    content = React.createElement(
      'main',
      { className: 'min-h-screen p-6', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
      React.createElement(NetworkTroubleshooterModal, {
        isOpen: true,
        onClose: () => {},
        isConnected: true,
        connectionState: 'connected',
        lastCloseEvent: null,
        serverInfo: {
          primaryIp: '192.168.1.42',
          port: 5050,
          httpsPort: null,
          isMac: true,
          isWindows: false,
          isLinux: false,
          allIps: [{ address: '192.168.1.42', interface: 'en0', isWifi: true }],
        },
        onReconnect: () => {},
        onOpenOnTheGo: () => {},
      })
    );
  } else if (flow === 'share-download') {
    content = React.createElement(ShareDownloadPage, { token });
  } else if (flow === 'share-link') {
    content = React.createElement(
      'main',
      { className: 'min-h-screen p-6', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
      React.createElement(ShareLinkModal, {
        target: {
          relPath: 'quarterly-report.pdf',
          name: 'quarterly-report.pdf',
          size: 245760,
          isDirectory: false,
        },
        onClose: () => {},
        serverInfo: {
          primaryIp: '192.168.1.42',
          port: 5050,
          httpsPort: null,
        },
      })
    );
  } else if (flow === 'folder-browser') {
    content = React.createElement(
      'main',
      { className: 'min-h-screen p-6 max-w-2xl mx-auto', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
      React.createElement('h1', { className: 'sr-only' }, 'Folder Browser'),
      React.createElement(FolderBrowser, {
        folder: {
          name: 'ProjectDocs',
          archivePath: '/api/download-folder/ProjectDocs',
          totalBytes: 512000,
          files: [
            { name: 'report.pdf', size: 200000, path: '/uploads/ProjectDocs/report.pdf', isDirectory: false },
            { name: 'budget.xlsx', size: 150000, path: '/uploads/ProjectDocs/budget.xlsx', isDirectory: false },
            { name: 'notes.txt', size: 162000, path: '/uploads/ProjectDocs/notes.txt', isDirectory: false },
          ],
        },
        getActiveDownload: () => undefined,
        localDownloadTimings: {},
        onBack: () => {},
        onUpdateFolder: () => {},
        onDownload: () => {},
        onPreviewFile: () => {},
        onDecryptFile: () => {},
      })
    );
  } else if (flow === 'extension-gate') {
    content = React.createElement(
      ExtensionHostGate,
      null,
      React.createElement('div', null, 'Host Ready')
    );
  }

  return React.createElement(LiveAnnouncerProvider, null, content);
}

createRoot(document.getElementById('root')).render(React.createElement(A11yFlowsHarness));
`;

function resolveChromiumExecutable() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  }
  const bundled = chromium.executablePath();
  if (bundled && fs.existsSync(bundled)) {
    return undefined;
  }
  const fallbacks = ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  for (const candidate of fallbacks) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

async function waitForPoliteMessage(page, expectedSubstring, timeout = 5000) {
  const polite = page.getByTestId('live-announcer-polite');
  await page.waitForFunction(
    ([selector, expected]) => {
      const el = document.querySelector(selector);
      return Boolean(el && el.textContent && el.textContent.includes(expected));
    },
    ['[data-testid="live-announcer-polite"]', expectedSubstring],
    { timeout }
  );
  return (await polite.textContent()) || '';
}

async function runAxeAudit(page, label) {
  const result = await new AxeBuilder({ page })
    .withRules(['button-name', 'aria-valid-attr', 'aria-valid-attr-value', 'aria-roles'])
    .analyze();
  assert.equal(
    result.violations.length,
    0,
    `[${label}] Expected 0 axe violations, got: ${JSON.stringify(result.violations, null, 2)}`
  );
}

async function maybeScreenshot(page, filename) {
  const dir = process.env.A11Y_SCREENSHOT_DIR;
  if (!dir) return;
  fs.mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: path.join(dir, filename) });
}

async function testNetworkTroubleshooterModal(browser, baseUrl) {
  console.log('Testing NetworkTroubleshooterModal...');
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    let mode = 'pass';
    let releaseFirstProbe;
    let firstProbeHeld = true;
    const firstProbeGate = new Promise((resolve) => {
      releaseFirstProbe = resolve;
    });

    await page.route('**/api/info', async (route) => {
      if (firstProbeHeld) {
        firstProbeHeld = false;
        await firstProbeGate;
      }
      if (mode === 'fail') {
        await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'down' }) });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ primaryIp: '192.168.1.42', port: 5050 }),
      });
    });

    await page.route('**/api/diagnostics', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          timestamp: Date.now(),
          hostname: 'host-mac',
          platform: 'darwin',
          os: 'macOS',
          isHost: true,
          ports: { http: 5050, https: null },
          primaryIp: '192.168.1.42',
          interfaces: [
            {
              interface: 'en0',
              address: '192.168.1.42',
              isWifi: true,
              isEthernet: false,
              isHotspot: false,
              isVirtual: false,
              isVpn: mode === 'warn',
              isPrimary: true,
            },
          ],
          websocket: { activeClients: 1, uniqueDevices: 1, maxClients: 20 },
          officeSecurity: { enabled: false, requireApproval: false },
          roomSettings: { maxParticipants: 0 },
          firewall: { hostOs: 'macos', commands: { macos: [], windows: [], linux: [] } },
        }),
      });
    });

    await page.goto(`${baseUrl}/a11y-flows-harness.html?flow=diagnostics`, { waitUntil: 'domcontentloaded' });

    const startMsg = await waitForPoliteMessage(page, 'Running network diagnostics');
    assert.match(startMsg, /Running network diagnostics/);

    releaseFirstProbe();

    const passMsg = await waitForPoliteMessage(page, 'All Checks Passed');
    assert.match(passMsg, /Network diagnostics complete: All Checks Passed\. Completed in \d+\.\d{2}s\./);
    await maybeScreenshot(page, 'a11y-network-troubleshooter.png');
    await runAxeAudit(page, 'NetworkTroubleshooterModal (pass)');

    mode = 'warn';
    await page.getByRole('button', { name: 'Re-run Diagnostics' }).click();
    const warnMsg = await waitForPoliteMessage(page, 'Attention Needed');
    assert.match(warnMsg, /Network diagnostics complete: Attention Needed \(1 warning\)\. Completed in \d+\.\d{2}s\./);

    mode = 'fail';
    await page.getByRole('button', { name: 'Re-run Diagnostics' }).click();
    const failMsg = await waitForPoliteMessage(page, 'Issues Detected');
    assert.match(failMsg, /Network diagnostics complete: Issues Detected \(\d+ failed\)\. Completed in \d+\.\d{2}s\./);

    console.log('  [PASS] NetworkTroubleshooterModal');
  } finally {
    await context.close();
  }
}

async function testShareDownloadPage(browser, baseUrl) {
  console.log('Testing ShareDownloadPage...');
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();

    await page.addInitScript(() => {
      // Prevent anchor click from triggering actual navigation in headless test
      HTMLAnchorElement.prototype.click = function () {};
    });

    let releaseMeta;
    const metaGate = new Promise((resolve) => {
      releaseMeta = resolve;
    });

    let releaseVerify;
    const verifyGate = new Promise((resolve) => {
      releaseVerify = resolve;
    });

    await page.route('**/api/share/tok-pin/meta', async (route) => {
      await metaGate;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          mode: 'send',
          name: 'quarterly-report.pdf',
          isDirectory: false,
          isBundle: false,
          size: 245760,
          fileCount: null,
          items: [],
          expiresAt: Date.now() + 3600000,
          requirePin: true,
          singleUse: true,
          autoAccept: true,
          downloadCount: 0,
          uploadCount: 0,
          verified: false,
        }),
      });
    });

    await page.route('**/api/share/tok-pin/verify', async (route) => {
      await verifyGate;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ verified: true, accessToken: 'acc-123' }),
      });
    });

    await page.route('**/api/share/tok-pin/download**', async (route) => {
      await route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'application/pdf', 'Content-Length': '245760' },
        body: '',
      });
    });

    await page.route('**/api/share/tok-pin/events**', async (route) => {
      await route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
        body: ': connected\n\n',
      });
    });

    await page.goto(`${baseUrl}/a11y-flows-harness.html?flow=share-download&token=tok-pin`, {
      waitUntil: 'domcontentloaded',
    });

    const loadingMsg = await waitForPoliteMessage(page, 'Loading shared item');
    assert.equal(loadingMsg, 'Loading shared item');

    releaseMeta();

    const pinInput = page.getByLabel('4-digit share PIN');
    await pinInput.waitFor({ state: 'visible' });
    await pinInput.fill('4281');

    const unlockButton = page.getByRole('button', { name: 'Unlock' });
    await unlockButton.click();

    const verifyingButton = page.getByRole('button', { name: 'Verifying PIN' });
    await verifyingButton.waitFor({ state: 'visible' });
    assert.equal(await verifyingButton.getAttribute('aria-busy'), 'true');
    assert.equal(await verifyingButton.locator('svg').getAttribute('aria-hidden'), 'true');
    await maybeScreenshot(page, 'a11y-share-download-verifying-pin.png');
    await runAxeAudit(page, 'ShareDownloadPage (verifyingPin)');

    releaseVerify();

    const verifiedMsg = await waitForPoliteMessage(page, 'PIN verified');
    assert.match(verifiedMsg, /PIN verified/);

    await page.getByRole('button', { name: 'Download' }).click();
    const downloadMsg = await waitForPoliteMessage(page, 'Download started');
    assert.match(downloadMsg, /Download started.*single-use/i);
    await runAxeAudit(page, 'ShareDownloadPage (unlocked)');

    console.log('  [PASS] ShareDownloadPage');
  } finally {
    await context.close();
  }
}

async function testShareLinkModal(browser, baseUrl) {
  console.log('Testing ShareLinkModal...');
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    let pinCallCount = 0;
    let currentLink = null;

    await page.route('**/api/share-links**', async (route) => {
      const req = route.request();
      const pathname = new URL(req.url()).pathname;
      if (req.method() === 'GET') {
        if (pathname !== '/api/share-links' && currentLink) {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify(currentLink),
          });
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ links: currentLink ? [currentLink] : [] }),
        });
        return;
      }
      if (req.method() === 'DELETE') {
        currentLink = null;
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
        return;
      }
      const body = req.postDataJSON();
      let pin = null;
      if (body.requirePin) {
        pinCallCount += 1;
        pin = pinCallCount === 1 ? '4281' : '9037';
      }
      currentLink = {
        id: `link-${pinCallCount}-${body.requirePin ? 'pin' : 'open'}`,
        token: `tok-${pinCallCount}`,
        sharePath: `/s/tok-${pinCallCount}`,
        path: body.path || 'quarterly-report.pdf',
        name: 'quarterly-report.pdf',
        isDirectory: false,
        size: 245760,
        fileCount: null,
        createdAt: Date.now(),
        expiresAt: Date.now() + 3600000,
        expiresIn: body.expiresIn,
        requirePin: Boolean(body.requirePin),
        pin,
        singleUse: Boolean(body.singleUse),
        autoAccept: Boolean(body.autoAccept),
        downloadCount: 0,
        revoked: false,
        pendingRequests: [],
      };
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(currentLink),
      });
    });

    await page.goto(`${baseUrl}/a11y-flows-harness.html?flow=share-link`);

    const createBtn = page.getByRole('button', { name: 'Create Share Link' });
    await createBtn.waitFor({ state: 'visible' });
    await createBtn.click();
    await waitForPoliteMessage(page, 'Share link created');

    const pinSwitch = page.getByRole('switch', { name: 'Require 4-digit PIN' });
    await pinSwitch.waitFor({ state: 'visible' });
    await page.waitForFunction(
      () => !document.querySelector('[role="switch"][aria-label="Require 4-digit PIN"]')?.hasAttribute('disabled')
    );

    await pinSwitch.click();
    const enabledMsg = await waitForPoliteMessage(page, '4 2 8 1');
    assert.match(enabledMsg, /PIN protection enabled\. PIN is 4 2 8 1/);
    await maybeScreenshot(page, 'a11y-share-link-modal-pin.png');
    await runAxeAudit(page, 'ShareLinkModal (PIN enabled)');

    await page.getByRole('button', { name: 'Regenerate PIN' }).click();
    const regenMsg = await waitForPoliteMessage(page, '9 0 3 7');
    assert.match(regenMsg, /New share PIN generated: 9 0 3 7/);

    await pinSwitch.click();
    const disabledMsg = await waitForPoliteMessage(page, 'PIN protection disabled');
    assert.equal(disabledMsg, 'PIN protection disabled');

    console.log('  [PASS] ShareLinkModal');
  } finally {
    await context.close();
  }
}

async function testFolderBrowser(browser, baseUrl) {
  console.log('Testing FolderBrowser...');
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/a11y-flows-harness.html?flow=folder-browser`);

    const searchInput = page.getByLabel('Search files in ProjectDocs');
    await searchInput.waitFor({ state: 'visible' });

    // No announcement on initial render
    await page.waitForTimeout(400);
    assert.equal((await page.getByTestId('live-announcer-polite').textContent()) || '', '');

    await searchInput.fill('report');
    // Should be debounced at 100ms
    await page.waitForTimeout(100);
    assert.equal((await page.getByTestId('live-announcer-polite').textContent()) || '', '');

    const matchMsg = await waitForPoliteMessage(page, '1 matching file');
    assert.match(matchMsg, /1 matching file in ProjectDocs/);

    await searchInput.fill('nonexistent');
    const emptyMsg = await waitForPoliteMessage(page, 'No matching files');
    assert.match(emptyMsg, /No matching files in ProjectDocs for "nonexistent"/);
    await runAxeAudit(page, 'FolderBrowser (no matches)');

    await page.getByRole('button', { name: 'Clear folder search' }).click();
    const clearedMsg = await waitForPoliteMessage(page, 'Search cleared');
    assert.match(clearedMsg, /Search cleared\. Showing all 3 files in ProjectDocs/);

    console.log('  [PASS] FolderBrowser');
  } finally {
    await context.close();
  }
}

async function testExtensionHostGate(browser, baseUrl) {
  console.log('Testing ExtensionHostGate...');
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', {
        value: {
          writeText: async () => {},
        },
        configurable: true,
      });
    });

    await page.route('**/api/info', (route) =>
      route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'offline' }) })
    );

    await page.goto(`${baseUrl}/a11y-flows-harness.html?flow=extension-gate`);
    await page.waitForSelector('text=Set up AirBridge', { timeout: 5000 });

    const copyBtn = page.getByRole('button', { name: /Copy .* setup command/i });
    await copyBtn.click();
    const copiedMsg = await waitForPoliteMessage(page, 'setup command to clipboard');
    assert.match(copiedMsg, /Copied (macOS|Windows|Linux) setup command to clipboard/);

    await page.getByRole('button', { name: 'Windows' }).click();
    await page.getByRole('button', { name: 'Copy Windows setup command' }).click();
    const winCopiedMsg = await waitForPoliteMessage(page, 'Copied Windows setup command to clipboard');
    assert.equal(winCopiedMsg, 'Copied Windows setup command to clipboard');
    await runAxeAudit(page, 'ExtensionHostGate (setup)');

    console.log('  [PASS] ExtensionHostGate');
  } finally {
    await context.close();
  }
}

async function main() {
  const server = await createServer({
    root: frontendRoot,
    logLevel: 'error',
    server: {
      host: '127.0.0.1',
      port: 0,
      strictPort: false,
    },
    plugins: [
      {
        name: 'airbridge-a11y-flows-harness',
        configureServer(devServer) {
          devServer.middlewares.use(async (req, res, next) => {
            if (req.url && req.url.split('?')[0] === '/a11y-flows-harness.html') {
              const transformed = await devServer.transformIndexHtml(req.url, HARNESS_HTML);
              res.setHeader('Content-Type', 'text/html');
              res.end(transformed);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/@a11y-flows-harness') return '\0a11y-flows-harness';
          return null;
        },
        load(id) {
          if (id === '\0a11y-flows-harness') return HARNESS_ENTRY;
          return null;
        },
      },
    ],
  });

  await server.listen();
  const address = server.httpServer?.address();
  const port = typeof address === 'object' && address ? address.port : 5173;
  const baseUrl = `http://127.0.0.1:${port}`;

  const executablePath = resolveChromiumExecutable();
  const browser = await chromium.launch({
    headless: true,
    executablePath,
    args: ['--no-sandbox', '--disable-gpu'],
  });

  try {
    await testNetworkTroubleshooterModal(browser, baseUrl);
    await testShareDownloadPage(browser, baseUrl);
    await testShareLinkModal(browser, baseUrl);
    await testFolderBrowser(browser, baseUrl);
    await testExtensionHostGate(browser, baseUrl);
  } finally {
    await browser.close();
    await server.close();
  }

  console.log('\nAll 5 LiveAnnouncerProvider accessibility flows passed.');
}

main().catch((err) => {
  console.error('LiveAnnouncerProvider flows test failed:', err);
  process.exit(1);
});
