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
    <title>AirBridge Colocated Live Regions Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@colocated-live-regions-harness"></script>
  </body>
</html>`;

// Intentionally renders every component WITHOUT LiveAnnouncerProvider to verify
// self-contained colocated role="status" live regions.
const HARNESS_ENTRY = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import '/src/index.css';
import { NetworkTroubleshooterModal } from '/src/components/NetworkTroubleshooterModal.tsx';
import { ShareDownloadPage } from '/src/components/ShareDownloadPage.tsx';
import { ShareLinkModal } from '/src/components/ShareLinkModal.tsx';
import { FolderBrowser } from '/src/components/FolderBrowser.tsx';
import { ExtensionHostGate } from '/src/components/ExtensionHostGate.tsx';
import { FileTransfer } from '/src/components/FileTransfer.tsx';
import { LiveAnnouncerProvider } from '/src/components/LiveAnnouncer.tsx';
import { TransferManagerContext } from '/src/hooks/useTransferManager.ts';

const MOCK_TRANSFER_MANAGER = {
  jobs: [],
  activeCount: 0,
  queuedCount: 0,
  completedCount: 0,
  failedCount: 0,
  enqueueUpload: () => 'job-1',
  enqueueDownload: () => 'job-1',
  enqueueBatchZipDownload: () => 'job-1',
  cancelTransfer: () => {},
  retryTransfer: () => {},
  retryTransferFile: () => {},
  skipTransferFile: () => {},
  dismissTransfer: () => {},
  clearCompleted: () => {},
  setCallbacks: () => {},
  getActiveDownloadForKey: () => undefined,
};

function ColocatedLiveRegionsHarness() {
  const params = new URLSearchParams(window.location.search);
  const flow = params.get('flow') || 'diagnostics';
  const token = params.get('token') || 'tok-pin';

  if (flow === 'diagnostics') {
    return React.createElement(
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
  }

  if (flow === 'share-download') {
    return React.createElement(ShareDownloadPage, { token });
  }

  if (flow === 'share-link' || flow === 'share-link-with-provider') {
    const content = React.createElement(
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
    if (flow === 'share-link-with-provider') {
      return React.createElement(LiveAnnouncerProvider, null, content);
    }
    return content;
  }

  if (flow === 'file-transfer') {
    return React.createElement(
      TransferManagerContext.Provider,
      { value: MOCK_TRANSFER_MANAGER },
      React.createElement(
        'main',
        { className: 'min-h-screen p-6 max-w-4xl mx-auto', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
        React.createElement('h1', { className: 'sr-only' }, 'Shared Vault'),
        React.createElement(FileTransfer, {
          isMac: true,
          serverInfo: {
            primaryIp: '192.168.1.42',
            port: 5050,
            httpsPort: null,
            isMac: true,
            isWindows: false,
            isLinux: false,
            isHost: true,
            downloadsDir: '/tmp/airbridge-vault',
            allIps: [{ address: '192.168.1.42', interface: 'en0', isWifi: true }],
          },
          files: [],
          onOptimisticRemove: () => {},
          onRefreshFiles: () => {},
          autoReceiveDrops: false,
          onToggleAutoReceiveDrops: () => {},
          mobileTurboParallel: false,
          onToggleMobileTurboParallel: () => {},
          showToast: () => {},
          onUpdateVaultDestination: async (destination) => {
            if (destination.includes('invalid')) {
              return { ok: false, error: 'Directory does not exist or is not writable' };
            }
            return { ok: true, downloadsDir: destination };
          },
        })
      )
    );
  }

  if (flow === 'folder-browser') {
    return React.createElement(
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
  }

  if (flow === 'extension-gate') {
    return React.createElement(
      ExtensionHostGate,
      null,
      React.createElement('div', null, 'Host Ready')
    );
  }

  return null;
}

createRoot(document.getElementById('root')).render(React.createElement(ColocatedLiveRegionsHarness));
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

async function waitForStatusText(page, selector, expectedSubstring, timeout = 5000) {
  await page.waitForFunction(
    ([sel, expected]) => {
      const el = document.querySelector(sel);
      return Boolean(el && el.textContent && el.textContent.includes(expected));
    },
    [selector, expectedSubstring],
    { timeout }
  );
  return (await page.locator(selector).first().textContent()) || '';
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
  console.log('Testing NetworkTroubleshooterModal (standalone)...');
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

    await page.goto(`${baseUrl}/colocated-live-regions.html?flow=diagnostics`, { waitUntil: 'domcontentloaded' });

    // Verify LiveAnnouncerProvider is NOT mounted
    assert.equal(await page.locator('[data-testid="live-announcer-polite"]').count(), 0);

    // Pre-mounted role="status" container exists while diagnostics are running
    const statusSelector = '[role="dialog"] [role="status"][aria-live="polite"][aria-atomic="true"]';
    await page.waitForSelector(statusSelector);
    await page.getByRole('button', { name: 'Running checks...' }).waitFor({ state: 'visible' });
    const runningText = (await page.locator(statusSelector).first().textContent()) || '';
    assert.ok(!runningText.includes('Completed in'), 'Status container should not show completion time while running');

    releaseFirstProbe();

    const passText = await waitForStatusText(page, statusSelector, 'All Checks Passed');
    assert.match(passText, /All Checks Passed/);
    assert.match(passText, /Completed in \d+\.\d{2}s\./);
    await maybeScreenshot(page, 'a11y-network-troubleshooter.png');
    await runAxeAudit(page, 'NetworkTroubleshooterModal (pass)');

    mode = 'warn';
    await page.getByRole('button', { name: 'Re-run Diagnostics' }).click();
    const warnText = await waitForStatusText(page, statusSelector, 'Attention Needed');
    assert.match(warnText, /Attention Needed/);
    assert.match(warnText, /Completed in \d+\.\d{2}s\./);

    mode = 'fail';
    await page.getByRole('button', { name: 'Re-run Diagnostics' }).click();
    const failText = await waitForStatusText(page, statusSelector, 'Issues Detected');
    assert.match(failText, /Issues Detected/);
    assert.match(failText, /Completed in \d+\.\d{2}s\./);

    console.log('  [PASS] NetworkTroubleshooterModal');
  } finally {
    await context.close();
  }
}

async function testShareDownloadPage(browser, baseUrl) {
  console.log('Testing ShareDownloadPage (standalone)...');
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();

    await page.addInitScript(() => {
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

    await page.goto(`${baseUrl}/colocated-live-regions.html?flow=share-download&token=tok-pin`, {
      waitUntil: 'domcontentloaded',
    });

    assert.equal(await page.locator('[data-testid="live-announcer-polite"]').count(), 0);

    // Loading state exposes role="status" aria-live="polite"
    const loadingStatus = page.locator('[role="status"][aria-live="polite"]');
    await loadingStatus.waitFor({ state: 'visible' });
    assert.match((await loadingStatus.textContent()) || '', /Loading shared link/);
    assert.equal(await loadingStatus.locator('svg').getAttribute('aria-hidden'), 'true');

    releaseMeta();

    const pinInput = page.getByLabel('4-digit share PIN');
    await pinInput.waitFor({ state: 'visible' });
    await pinInput.fill('4281');

    const unlockButton = page.getByRole('button', { name: 'Unlock' });
    await unlockButton.click();

    // PIN submit button retains accessible name and aria-busy="true" while verifying
    const verifyingButton = page.getByRole('button', { name: 'Verifying PIN' });
    await verifyingButton.waitFor({ state: 'visible' });
    assert.equal(await verifyingButton.getAttribute('aria-busy'), 'true');
    assert.equal(await verifyingButton.locator('svg').getAttribute('aria-hidden'), 'true');
    await maybeScreenshot(page, 'a11y-share-download-verifying-pin.png');
    await runAxeAudit(page, 'ShareDownloadPage (verifyingPin)');

    releaseVerify();

    // Download confirmation role="status" container is pre-mounted and empty before clicking Download
    const downloadBtn = page.getByRole('button', { name: 'Download' });
    await downloadBtn.waitFor({ state: 'visible' });
    const downloadStatusSelector = '[data-testid="share-download-status"][role="status"][aria-live="polite"][aria-atomic="true"]';
    assert.equal(await page.locator(downloadStatusSelector).count(), 1);
    assert.equal(((await page.locator(downloadStatusSelector).textContent()) || '').trim(), '');

    await downloadBtn.click();
    const downloadText = await waitForStatusText(page, downloadStatusSelector, 'Download started');
    assert.match(downloadText, /Download started.*single-use/i);
    await runAxeAudit(page, 'ShareDownloadPage (unlocked)');

    console.log('  [PASS] ShareDownloadPage');
  } finally {
    await context.close();
  }
}

async function testShareDownloadPendingAndReceive(browser, baseUrl) {
  console.log('Testing ShareDownloadPage pending approval & receive-mode upload (standalone)...');
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();

    let approvalReleased = false;
    await page.route('**/api/share/tok-receive/meta', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          mode: 'receive',
          name: 'Guest Dropbox',
          isDirectory: false,
          isBundle: false,
          size: 0,
          fileCount: null,
          items: [],
          expiresAt: Date.now() + 3600000,
          requirePin: false,
          singleUse: true,
          autoAccept: false,
          downloadCount: 0,
          uploadCount: 0,
          verified: true,
        }),
      });
    });

    await page.route('**/api/share/tok-receive/events**', async (route) => {
      await route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
        body: ': connected\n\n',
      });
    });

    await page.route('**/api/share/tok-receive/request-access', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ requestId: 'req-upload-1', status: 'pending' }),
      });
    });

    await page.route('**/api/share/tok-receive/request-status/req-upload-1', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(
          approvalReleased
            ? { status: 'approved', approvalToken: 'appr-upload-1' }
            : { status: 'pending' }
        ),
      });
    });

    await page.route('**/api/share/tok-receive/upload', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ uploadedCount: 1 }),
      });
    });

    await page.goto(`${baseUrl}/colocated-live-regions.html?flow=share-download&token=tok-receive`, {
      waitUntil: 'domcontentloaded',
    });

    assert.equal(await page.locator('[data-testid="live-announcer-polite"]').count(), 0);

    // Pre-mounted receive-mode upload status region exists empty and visually hidden before upload
    const uploadStatusSelector = '[data-testid="share-upload-status"][role="status"][aria-live="polite"][aria-atomic="true"]';
    await page.waitForSelector(uploadStatusSelector, { state: 'attached' });
    assert.equal(await page.locator(uploadStatusSelector).count(), 1);
    assert.equal(((await page.locator(uploadStatusSelector).textContent()) || '').trim(), '');
    const initialUploadClass = (await page.locator(uploadStatusSelector).getAttribute('class')) || '';
    assert.ok(initialUploadClass.includes('sr-only'), 'Pre-mounted upload status should be sr-only while idle');

    // Select a file and request host approval
    await page.locator('input[type="file"]').setInputFiles({
      name: 'notes.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('hello airbridge'),
    });
    const sendBtn = page.getByRole('button', { name: /Send 1 file/i });
    await sendBtn.waitFor({ state: 'visible' });
    await sendBtn.click();

    // Pending approval view exposes role="status" aria-live="polite" aria-atomic="true" and hides Loader2
    const pendingStatusSelector = '[data-testid="share-pending-approval-status"][role="status"][aria-live="polite"][aria-atomic="true"]';
    const pendingStatus = page.locator(pendingStatusSelector);
    await pendingStatus.waitFor({ state: 'visible' });
    const pendingText = (await pendingStatus.textContent()) || '';
    assert.match(pendingText, /Waiting for host approval/);
    assert.match(pendingText, /Uploading: notes\.txt/);
    assert.equal(await pendingStatus.locator('svg').getAttribute('aria-hidden'), 'true');
    await maybeScreenshot(page, 'a11y-share-download-pending-approval.png');
    await runAxeAudit(page, 'ShareDownloadPage (pendingApproval)');

    // Approve request and verify receive-mode upload completion live region populates
    approvalReleased = true;
    const uploadDoneText = await waitForStatusText(page, uploadStatusSelector, 'Uploaded 1 file to host vault');
    assert.match(uploadDoneText, /Uploaded 1 file to host vault/);
    assert.match(uploadDoneText, /Single-use link completed/);
    assert.equal(await page.locator(uploadStatusSelector).locator('svg').getAttribute('aria-hidden'), 'true');
    const doneUploadClass = (await page.locator(uploadStatusSelector).getAttribute('class')) || '';
    assert.ok(!doneUploadClass.includes('sr-only'), 'Upload status should become visible once upload finishes');
    await maybeScreenshot(page, 'a11y-share-download-receive-complete.png');
    await runAxeAudit(page, 'ShareDownloadPage (receive upload complete)');

    console.log('  [PASS] ShareDownloadPage (pending approval & receive upload)');
  } finally {
    await context.close();
  }
}

async function testShareLinkModal(browser, baseUrl) {
  console.log('Testing ShareLinkModal (standalone)...');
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

    await page.goto(`${baseUrl}/colocated-live-regions.html?flow=share-link`);

    assert.equal(await page.locator('[data-testid="live-announcer-polite"]').count(), 0);

    const createBtn = page.getByRole('button', { name: 'Create Share Link' });
    await createBtn.waitFor({ state: 'visible' });

    // Pre-mounted role="status" element exists inside the PIN setting container before toggling
    const pinStatusSelector = '[data-testid="share-link-pin-status"][role="status"][aria-live="polite"][aria-atomic="true"]';
    assert.equal(await page.locator(pinStatusSelector).count(), 1);
    assert.equal(((await page.locator(pinStatusSelector).textContent()) || '').trim(), '');

    // Pre-mounted role="status" element exists in the Incoming Requests section before any request arrives
    const requestsStatusSelector = '[data-testid="share-link-requests-status"][role="status"][aria-live="polite"][aria-atomic="true"].sr-only';
    assert.equal(await page.locator(requestsStatusSelector).count(), 1);
    assert.equal(((await page.locator(requestsStatusSelector).textContent()) || '').trim(), '');

    await createBtn.click();

    const pinSwitch = page.getByRole('switch', { name: 'Require 4-digit PIN' });
    await pinSwitch.waitFor({ state: 'visible' });
    await page.waitForFunction(
      () => !document.querySelector('[role="switch"][aria-label="Require 4-digit PIN"]')?.hasAttribute('disabled')
    );

    await pinSwitch.click();
    const enabledText = await waitForStatusText(page, pinStatusSelector, '4281');
    assert.match(enabledText, /PIN.*4281/);
    await maybeScreenshot(page, 'a11y-share-link-modal-pin.png');
    await runAxeAudit(page, 'ShareLinkModal (PIN enabled)');

    await page.getByRole('button', { name: 'Regenerate PIN' }).click();
    const regenText = await waitForStatusText(page, pinStatusSelector, '9037');
    assert.match(regenText, /9037/);

    await pinSwitch.click();
    const disabledText = await waitForStatusText(page, pinStatusSelector, 'PIN protection disabled');
    assert.equal(disabledText, 'PIN protection disabled');

    // Track mutations on the colocated incoming-requests status region across polls
    await page.evaluate((sel) => {
      window.__requestStatusMutations = 0;
      const target = document.querySelector(sel);
      if (!target) return;
      const observer = new MutationObserver(() => {
        window.__requestStatusMutations += 1;
      });
      observer.observe(target, { childList: true, characterData: true, subtree: true });
    }, requestsStatusSelector);

    let pollCountWithRequest = 0;
    await page.route('**/api/share-links/*', async (route) => {
      if (route.request().method() === 'GET' && currentLink) {
        pollCountWithRequest += 1;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(currentLink),
        });
        return;
      }
      await route.fallback();
    });

    currentLink = {
      ...currentLink,
      pendingRequests: [
        {
          id: 'req-guest-1',
          deviceLabel: 'Pixel 9',
          action: 'download',
          itemIndex: null,
          summary: 'quarterly-report.pdf',
          status: 'pending',
          createdAt: Date.now(),
          expiresAt: Date.now() + 120000,
        },
      ],
    };

    await page.evaluate((linkId) => {
      window.dispatchEvent(new CustomEvent('airbridge_share_links_updated', { detail: { id: linkId } }));
    }, currentLink.id);

    const reqAnnouncement = await waitForStatusText(page, requestsStatusSelector, 'Pixel 9', 6000);
    assert.match(reqAnnouncement, /New download request from Pixel 9 for quarterly-report\.pdf/);
    await maybeScreenshot(page, 'a11y-share-link-modal-incoming-request.png');
    await runAxeAudit(page, 'ShareLinkModal (incoming request)');

    // Trigger at least 2 more refreshes with unchanged request IDs and confirm no duplicate announcement
    const targetPollCount = pollCountWithRequest + 2;
    await page.waitForFunction(() => true);
    const deadline = Date.now() + 6000;
    while (pollCountWithRequest < targetPollCount && Date.now() < deadline) {
      await page.evaluate((linkId) => {
        window.dispatchEvent(new CustomEvent('airbridge_share_links_updated', { detail: { id: linkId } }));
      }, currentLink.id);
      await page.waitForTimeout(200);
    }
    assert.ok(pollCountWithRequest >= targetPollCount, 'Expected subsequent refreshes to execute');
    const mutationCount = await page.evaluate(() => window.__requestStatusMutations);
    assert.equal(mutationCount, 1, 'Expected incoming request to announce once and stay silent on unchanged polls');

    console.log('  [PASS] ShareLinkModal');
  } finally {
    await context.close();
  }
}

async function testShareLinkModalWithProvider(browser, baseUrl) {
  console.log('Testing ShareLinkModal incoming request announcement (with LiveAnnouncerProvider)...');
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    let currentLink = {
      id: 'link-prov-1',
      token: 'tok-prov-1',
      sharePath: '/s/tok-prov-1',
      mode: 'send',
      path: 'quarterly-report.pdf',
      items: [],
      isBundle: false,
      dropFolder: null,
      name: 'quarterly-report.pdf',
      isDirectory: false,
      size: 245760,
      fileCount: null,
      createdAt: Date.now(),
      expiresAt: Date.now() + 3600000,
      expiresIn: '1h',
      requirePin: false,
      pin: null,
      singleUse: false,
      autoAccept: false,
      downloadCount: 0,
      uploadCount: 0,
      revoked: false,
      pendingRequests: [],
    };

    await page.route('**/api/share-links**', async (route) => {
      const req = route.request();
      const pathname = new URL(req.url()).pathname;
      if (req.method() === 'GET') {
        if (pathname !== '/api/share-links') {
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
          body: JSON.stringify({ links: [currentLink] }),
        });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(currentLink) });
    });

    await page.goto(`${baseUrl}/colocated-live-regions.html?flow=share-link-with-provider`);

    const providerPoliteSelector = '[data-testid="live-announcer-polite"]';
    const colocatedRequestsSelector = '[data-testid="share-link-requests-status"]';
    await page.waitForSelector(providerPoliteSelector, { state: 'attached' });
    await page.waitForSelector(colocatedRequestsSelector, { state: 'attached' });

    // Deliver a new incoming request via poll
    currentLink = {
      ...currentLink,
      pendingRequests: [
        {
          id: 'req-prov-1',
          deviceLabel: 'iPad Air',
          action: 'upload',
          itemIndex: null,
          summary: '2 files',
          status: 'pending',
          createdAt: Date.now(),
          expiresAt: Date.now() + 120000,
        },
      ],
    };

    await page.evaluate((linkId) => {
      window.dispatchEvent(new CustomEvent('airbridge_share_links_updated', { detail: { id: linkId } }));
    }, currentLink.id);

    const announced = await waitForStatusText(page, providerPoliteSelector, 'iPad Air', 6000);
    assert.match(announced, /New upload request from iPad Air for 2 files/);
    const colocatedText = ((await page.locator(colocatedRequestsSelector).textContent()) || '').trim();
    assert.equal(colocatedText, '', 'Colocated status region must stay empty when LiveAnnouncerProvider is active');
    await runAxeAudit(page, 'ShareLinkModal (with LiveAnnouncerProvider)');

    console.log('  [PASS] ShareLinkModal (with LiveAnnouncerProvider)');
  } finally {
    await context.close();
  }
}

async function testFileTransferSaveFolderError(browser, baseUrl) {
  console.log('Testing FileTransfer save-folder validation error binding (standalone)...');
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();

    await page.route('**/api/share-links**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ links: [] }),
      });
    });

    await page.goto(`${baseUrl}/colocated-live-regions.html?flow=file-transfer`);

    assert.equal(await page.locator('[data-testid="live-announcer-polite"]').count(), 0);

    const folderPill = page.locator('[data-testid="vault-folder-pill"]');
    await folderPill.waitFor({ state: 'visible' });
    await folderPill.click();

    const folderInput = page.locator('#vault-folder-path-input');
    await folderInput.waitFor({ state: 'visible' });

    // Initial state: valid and no aria-describedby
    assert.equal(await folderInput.getAttribute('aria-invalid'), 'false');
    assert.equal(await folderInput.getAttribute('aria-describedby'), null);
    assert.equal(await page.locator('#vault-folder-error').count(), 0);

    // Submit an invalid directory path
    await folderInput.fill('/tmp/invalid-vault-dir');
    await page.getByRole('button', { name: 'Save Folder' }).click();

    const errorEl = page.locator('#vault-folder-error[role="alert"][data-testid="vault-folder-error"]');
    await errorEl.waitFor({ state: 'visible' });
    assert.equal((await errorEl.textContent())?.trim(), 'Directory does not exist or is not writable');
    assert.equal(await folderInput.getAttribute('aria-invalid'), 'true');
    assert.equal(await folderInput.getAttribute('aria-describedby'), 'vault-folder-error');
    await maybeScreenshot(page, 'a11y-file-transfer-folder-error.png');
    await runAxeAudit(page, 'FileTransfer (save-folder error)');

    // Editing the input clears the error, resets aria-invalid="false", and removes aria-describedby
    await folderInput.fill('/tmp/airbridge-vault-next');
    await page.waitForFunction(() => !document.querySelector('#vault-folder-error'));
    assert.equal(await folderInput.getAttribute('aria-invalid'), 'false');
    assert.equal(await folderInput.getAttribute('aria-describedby'), null);
    await runAxeAudit(page, 'FileTransfer (save-folder error cleared)');

    console.log('  [PASS] FileTransfer (save-folder error binding)');
  } finally {
    await context.close();
  }
}

async function testFolderBrowser(browser, baseUrl) {
  console.log('Testing FolderBrowser (standalone)...');
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/colocated-live-regions.html?flow=folder-browser`);

    assert.equal(await page.locator('[data-testid="live-announcer-polite"]').count(), 0);

    const searchInput = page.getByLabel('Search files in ProjectDocs');
    await searchInput.waitFor({ state: 'visible' });

    // Pre-mounted sr-only role="status" element exists near the search bar
    const searchStatusSelector = '[data-testid="folder-search-status"][role="status"][aria-live="polite"][aria-atomic="true"].sr-only';
    assert.equal(await page.locator(searchStatusSelector).count(), 1);

    // Metadata paragraph must NOT have aria-live
    const metadataHasAriaLive = await page.evaluate(() => {
      const paragraphs = Array.from(document.querySelectorAll('p'));
      return paragraphs.some((p) => p.textContent?.includes('3 files') && p.hasAttribute('aria-live'));
    });
    assert.equal(metadataHasAriaLive, false, 'Metadata paragraph must not have aria-live');

    // No announcement on initial render
    await page.waitForTimeout(350);
    assert.equal((await page.locator(searchStatusSelector).textContent()) || '', '');

    await searchInput.fill('report');
    // Debounced: should still be empty at 100ms
    await page.waitForTimeout(100);
    assert.equal((await page.locator(searchStatusSelector).textContent()) || '', '');

    const matchText = await waitForStatusText(page, searchStatusSelector, '1 matching file');
    assert.match(matchText, /1 matching file in ProjectDocs/);

    await searchInput.fill('nonexistent');
    const emptyText = await waitForStatusText(page, searchStatusSelector, 'No matching files');
    assert.match(emptyText, /No matching files in ProjectDocs for "nonexistent"/);
    await runAxeAudit(page, 'FolderBrowser (no matches)');

    await page.getByRole('button', { name: 'Clear folder search' }).click();
    const clearedText = await waitForStatusText(page, searchStatusSelector, 'Search cleared');
    assert.match(clearedText, /Search cleared\. Showing all 3 files in ProjectDocs/);

    console.log('  [PASS] FolderBrowser');
  } finally {
    await context.close();
  }
}

async function testExtensionHostGate(browser, baseUrl) {
  console.log('Testing ExtensionHostGate (standalone)...');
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

    await page.goto(`${baseUrl}/colocated-live-regions.html?flow=extension-gate`);
    await page.waitForSelector('text=Set up AirBridge', { timeout: 5000 });

    assert.equal(await page.locator('[data-testid="live-announcer-polite"]').count(), 0);

    // Pre-mounted sr-only role="status" element exists beside the copy button
    const copyStatusSelector = '[data-testid="extension-copy-status"][role="status"][aria-live="polite"].sr-only';
    assert.equal(await page.locator(copyStatusSelector).count(), 1);
    assert.equal((await page.locator(copyStatusSelector).textContent()) || '', '');

    const copyBtn = page.getByRole('button', { name: /Copy .* setup command/i });
    await copyBtn.click();
    const copiedText = await waitForStatusText(page, copyStatusSelector, 'setup command to clipboard');
    assert.match(copiedText, /Copied (macOS|Windows|Linux) setup command to clipboard/);

    await page.getByRole('button', { name: 'Windows' }).click();
    await page.getByRole('button', { name: 'Copy Windows setup command' }).click();
    const winCopiedText = await waitForStatusText(page, copyStatusSelector, 'Copied Windows setup command to clipboard');
    assert.equal(winCopiedText, 'Copied Windows setup command to clipboard');
    await runAxeAudit(page, 'ExtensionHostGate (setup)');

    // Verify existing role="alert" error element remains intact on the Join tab
    await page.getByRole('tab', { name: /Join a LAN host/i }).click();
    await page.getByRole('button', { name: /Open LAN host in browser tab/i }).click();
    const alertEl = page.locator('[role="alert"]');
    await alertEl.waitFor({ state: 'visible' });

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
        name: 'airbridge-colocated-live-regions-harness',
        configureServer(devServer) {
          devServer.middlewares.use(async (req, res, next) => {
            if (req.url && req.url.split('?')[0] === '/colocated-live-regions.html') {
              const transformed = await devServer.transformIndexHtml(req.url, HARNESS_HTML);
              res.setHeader('Content-Type', 'text/html');
              res.end(transformed);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/@colocated-live-regions-harness') return '\0colocated-live-regions-harness';
          return null;
        },
        load(id) {
          if (id === '\0colocated-live-regions-harness') return HARNESS_ENTRY;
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
    await testShareDownloadPendingAndReceive(browser, baseUrl);
    await testShareLinkModal(browser, baseUrl);
    await testShareLinkModalWithProvider(browser, baseUrl);
    await testFileTransferSaveFolderError(browser, baseUrl);
    await testFolderBrowser(browser, baseUrl);
    await testExtensionHostGate(browser, baseUrl);
  } finally {
    await browser.close();
    await server.close();
  }

  console.log('\nAll 8 colocated live region and error binding flows passed.');
}

main().catch((err) => {
  console.error('Colocated live regions test failed:', err);
  process.exit(1);
});
