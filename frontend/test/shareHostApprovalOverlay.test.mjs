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
    <title>AirBridge Share Host Approval Overlay Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@share-host-approval-overlay-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import '/src/index.css';
import { I18nProvider } from '/src/i18n/index.ts';
import { LiveAnnouncerProvider } from '/src/components/LiveAnnouncer.tsx';
import { ShareDownloadPage } from '/src/components/ShareDownloadPage.tsx';
import { encryptFileAesGcm } from '/src/utils/e2ee.ts';

window.__encryptTestFile = async (name, text, passphrase) => {
  const file = new File([text], name, { type: 'text/plain' });
  const encrypted = await encryptFileAesGcm(file, passphrase);
  return Array.from(new Uint8Array(await encrypted.arrayBuffer()));
};

const params = new URLSearchParams(window.location.search);
const token = params.get('token') || 'tok-folder';

createRoot(document.getElementById('root')).render(
  React.createElement(
    I18nProvider,
    null,
    React.createElement(
      LiveAnnouncerProvider,
      null,
      React.createElement(ShareDownloadPage, { token })
    )
  )
);
`;

function createHarnessPlugin() {
  const virtualId = '/@share-host-approval-overlay-harness';
  const resolvedVirtualId = `\0${virtualId}`;

  return {
    name: 'share-host-approval-overlay-harness',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if (!req.url || !req.url.startsWith('/share-host-approval-overlay.html')) {
          return next();
        }
        try {
          const transformed = await server.transformIndexHtml(req.url, HARNESS_HTML);
          res.statusCode = 200;
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          res.end(transformed);
        } catch (err) {
          next(err);
        }
      });
    },
    resolveId(id) {
      if (id === virtualId) return resolvedVirtualId;
      return null;
    },
    load(id) {
      if (id === resolvedVirtualId) return HARNESS_ENTRY;
      return null;
    },
  };
}

function resolveChromiumExecutable() {
  const candidates = [
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

async function runAxeAudit(page, label) {
  const results = await new AxeBuilder({ page }).analyze();
  const violations = results.violations.filter((v) => v.impact !== 'minor');
  if (violations.length > 0) {
    const details = violations
      .map((v) => `${v.id} (${v.impact}): ${v.help} -> ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)
      .join('\n');
    throw new Error(`Axe violations in ${label}:\n${details}`);
  }
}

function buildDeepFolderEntries() {
  const q4Entries = [];
  for (let i = 1; i <= 16; i += 1) {
    q4Entries.push({
      name: `report-${String(i).padStart(2, '0')}.pdf`,
      path: `Projects/Q4/report-${String(i).padStart(2, '0')}.pdf`,
      isDirectory: false,
      size: 1024 * (10 + i),
      fileCount: null,
    });
  }
  q4Entries.push({
    name: 'secret-budget.txt.abenc',
    path: 'Projects/Q4/secret-budget.txt.abenc',
    isDirectory: false,
    size: 4096,
    fileCount: null,
  });
  return {
    '': [
      {
        name: 'Projects',
        path: 'Projects',
        isDirectory: true,
        size: 1024 * 500,
        fileCount: 17,
      },
    ],
    Projects: [
      {
        name: 'Q4',
        path: 'Projects/Q4',
        isDirectory: true,
        size: 1024 * 500,
        fileCount: 17,
      },
    ],
    'Projects/Q4': q4Entries,
  };
}

async function testRootFolderApprovalOverlayAndEncryptedLifecycle(browser, baseUrl, captureScreenshots) {
  console.log('Testing root ShareFolderBrowser approval overlay, scroll/focus preservation, and encrypted unlock lifecycle...');
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    reducedMotion: 'reduce',
    serviceWorkers: 'block',
  });
  try {
    const page = await context.newPage();
    await page.addInitScript(() => {
      Object.defineProperty(window, 'showSaveFilePicker', {
        value: undefined,
        configurable: true,
        writable: true,
      });
    });
    const folderEntries = buildDeepFolderEntries();
    const entriesRequests = [];
    let requestCounter = 0;
    let encryptedPayloadBytes = null;
    const approvalStates = new Map();

    await page.route('**/api/share/tok-folder/meta', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          mode: 'send',
          name: 'Workspace Archive',
          isDirectory: true,
          isBundle: false,
          size: 1024 * 500,
          fileCount: 17,
          items: [],
          expiresAt: Date.now() + 3600000,
          requirePin: false,
          singleUse: false,
          autoAccept: false,
          downloadCount: 0,
          uploadCount: 0,
          verified: true,
        }),
      });
    });

    await page.route('**/api/share/tok-folder/events**', async (route) => {
      await route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
        body: ': connected\n\n',
      });
    });

    await page.route('**/api/share/tok-folder/entries**', async (route) => {
      const url = new URL(route.request().url());
      const subPath = url.searchParams.get('path') || '';
      entriesRequests.push(subPath);
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          itemIndex: null,
          rootName: 'Workspace Archive',
          path: subPath,
          entries: folderEntries[subPath] || [],
        }),
      });
    });

    await page.route('**/api/share/tok-folder/request-access', async (route) => {
      requestCounter += 1;
      const reqId = `req-folder-${requestCounter}`;
      approvalStates.set(reqId, { status: 'pending' });
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ requestId: reqId, status: 'pending' }),
      });
    });

    await page.route('**/api/share/tok-folder/request-status/**', async (route) => {
      const url = new URL(route.request().url());
      const reqId = url.pathname.split('/').pop();
      const state = approvalStates.get(reqId) || { status: 'pending' };
      await route.fulfill({
        status: state.httpStatus || 200,
        contentType: 'application/json',
        body: JSON.stringify(state.body || state),
      });
    });

    await page.route('**/api/share/tok-folder/encrypted-header**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/octet-stream',
        body: Buffer.from(encryptedPayloadBytes || []),
      });
    });

    await page.route('**/api/share/tok-folder/download**', async (route) => {
      const method = route.request().method();
      const url = new URL(route.request().url());
      const subPath = url.searchParams.get('path') || '';
      if (method === 'HEAD') {
        await route.fulfill({ status: 200, headers: { 'Content-Length': '1024' } });
        return;
      }
      if (subPath.endsWith('.abenc') && encryptedPayloadBytes) {
        await route.fulfill({
          status: 200,
          contentType: 'application/octet-stream',
          body: Buffer.from(encryptedPayloadBytes),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/pdf',
        body: Buffer.from('%PDF-1.4 test'),
      });
    });

    await page.goto(`${baseUrl}/share-host-approval-overlay.html?token=tok-folder`, {
      waitUntil: 'domcontentloaded',
    });

    // Generate a real ABENC2 payload using WebCrypto inside the page
    encryptedPayloadBytes = await page.evaluate(() =>
      window.__encryptTestFile('secret-budget.txt', 'Confidential Q4 budget figures', 'correct-passphrase')
    );
    assert.ok(Array.isArray(encryptedPayloadBytes) && encryptedPayloadBytes.length > 32);

    // Navigate deep into Projects -> Q4
    await page.getByTestId('share-folder-dir-Projects').click();
    await page.getByTestId('share-folder-dir-Projects/Q4').click();
    await page.getByTestId('share-folder-file-Projects/Q4/report-15.pdf').waitFor({ state: 'visible' });
    assert.equal(entriesRequests[entriesRequests.length - 1], 'Projects/Q4');
    const entriesCountBeforeApproval = entriesRequests.length;

    // Scroll down inside the folder list to report-15.pdf and record exact scrollTop
    const downloadBtn = page.getByTestId('share-folder-download-Projects/Q4/report-15.pdf');
    await downloadBtn.scrollIntoViewIfNeeded();
    const scrollBefore = await page.evaluate(() => {
      const scroller = document.querySelector('[data-testid="share-folder-browser-root"] .overflow-y-auto');
      return scroller ? scroller.scrollTop : -1;
    });
    assert.ok(scrollBefore >= 200, `Expected folder list to scroll, got ${scrollBefore}`);

    // Request approval-gated download on report-15.pdf
    await downloadBtn.click();

    const overlay = page.getByTestId('share-approval-overlay');
    await overlay.waitFor({ state: 'visible' });
    await page.getByTestId('share-pending-approval-status').waitFor({ state: 'visible' });

    // Verify background #root is inert & aria-hidden while ShareFolderBrowser stays mounted with scroll intact
    const bgState = await page.evaluate(() => {
      const root = document.getElementById('root');
      const scroller = document.querySelector('[data-testid="share-folder-browser-root"] .overflow-y-auto');
      const activeTestId = document.activeElement?.getAttribute('data-testid') || null;
      const overlayEl = document.querySelector('[data-testid="share-approval-overlay"]');
      return {
        rootInert: Boolean(root?.hasAttribute('inert')),
        rootAriaHidden: root?.getAttribute('aria-hidden'),
        browserMounted: Boolean(document.querySelector('[data-testid="share-folder-browser-root"]')),
        crumbQ4: document.querySelector('[data-testid="share-folder-crumb-1"]')?.textContent?.trim() || null,
        scrollTop: scroller ? scroller.scrollTop : -1,
        focusInsideOverlay: Boolean(overlayEl && document.activeElement && overlayEl.contains(document.activeElement)),
        activeTestId,
      };
    });
    assert.equal(bgState.rootInert, true, 'Background #root must be inert while approval overlay is open');
    assert.equal(bgState.rootAriaHidden, 'true', 'Background #root must have aria-hidden="true"');
    assert.equal(bgState.browserMounted, true, 'ShareFolderBrowser must remain mounted behind overlay');
    assert.equal(bgState.crumbQ4, 'Q4', 'Nested subfolder breadcrumb must remain intact');
    assert.equal(bgState.scrollTop, scrollBefore, 'Scroll offset must be preserved while overlay is open');
    assert.equal(bgState.focusInsideOverlay, true, 'Focus must move inside the approval overlay');
    assert.equal(bgState.activeTestId, 'share-pending-approval-cancel');

    await runAxeAudit(page, 'ShareDownloadPage root folder pending approval overlay');
    if (captureScreenshots) {
      await page.screenshot({ path: '/tmp/share-approval-overlay-desktop.png' });
    }

    // Cancel pending approval and verify state + focus restoration + zero refetches
    await page.getByTestId('share-pending-approval-cancel').click();
    await overlay.waitFor({ state: 'hidden' });

    const afterCancelState = await page.evaluate(() => {
      const root = document.getElementById('root');
      const scroller = document.querySelector('[data-testid="share-folder-browser-root"] .overflow-y-auto');
      return {
        rootInert: Boolean(root?.hasAttribute('inert')),
        crumbQ4: document.querySelector('[data-testid="share-folder-crumb-1"]')?.textContent?.trim() || null,
        scrollTop: scroller ? scroller.scrollTop : -1,
        activeTestId: document.activeElement?.getAttribute('data-testid') || null,
      };
    });
    assert.equal(afterCancelState.rootInert, false, 'Background #root must no longer be inert after cancel');
    assert.equal(afterCancelState.crumbQ4, 'Q4');
    assert.equal(afterCancelState.scrollTop, scrollBefore, 'Scroll offset must remain preserved after cancel');
    assert.equal(
      afterCancelState.activeTestId,
      'share-folder-download-Projects/Q4/report-15.pdf',
      'Focus must return to the triggering download button'
    );
    assert.equal(
      entriesRequests.length,
      entriesCountBeforeApproval,
      'Zero redundant /entries requests after canceling approval'
    );

    // Now test approval completion for regular file download
    await downloadBtn.click();
    await overlay.waitFor({ state: 'visible' });
    approvalStates.set(`req-folder-${requestCounter}`, {
      status: 'approved',
      approvalToken: 'appr-report-15',
    });
    await overlay.waitFor({ state: 'hidden', timeout: 5000 });
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="share-download-status"]')
          ?.textContent?.includes('report-15.pdf'),
      undefined,
      { timeout: 5000 }
    );
    const scrollAfterApprove = await page.evaluate(() => {
      const scroller = document.querySelector('[data-testid="share-folder-browser-root"] .overflow-y-auto');
      return scroller ? scroller.scrollTop : -1;
    });
    assert.equal(scrollAfterApprove, scrollBefore, 'Scroll offset must remain preserved after approved download');
    assert.equal(
      entriesRequests.length,
      entriesCountBeforeApproval,
      'Zero redundant /entries requests after approved download'
    );

    // Now test encrypted folder file: idle dismiss + error clearing + approval -> ready-to-save -> auto-collapse
    const encPath = 'Projects/Q4/secret-budget.txt.abenc';
    const unlockBtn = page.getByTestId(`share-folder-unlock-${encPath}`);
    await unlockBtn.click();
    const decryptForm = page.getByTestId(`share-folder-decrypt-form-${encPath}`);
    await decryptForm.waitFor({ state: 'visible' });

    const idleCancelBtn = page.getByTestId(`share-folder-decrypt-cancel-${encPath}`);
    await idleCancelBtn.waitFor({ state: 'visible' });
    await idleCancelBtn.click();
    await decryptForm.waitFor({ state: 'hidden' });
    await unlockBtn.waitFor({ state: 'visible' });

    // Re-open, submit wrong passphrase -> approve -> decrypt fails with error -> idle dismiss clears error
    await unlockBtn.click();
    await decryptForm.waitFor({ state: 'visible' });
    await page.getByTestId(`share-folder-passphrase-${encPath}`).fill('wrong-passphrase');
    await page.getByTestId(`share-folder-unlock-submit-${encPath}`).click();
    await overlay.waitFor({ state: 'visible' });

    approvalStates.set(`req-folder-${requestCounter}`, {
      status: 'approved',
      approvalToken: 'appr-secret-wrong',
    });
    const saveDecryptedBtn = page.getByTestId('share-approved-decrypt-btn');
    await saveDecryptedBtn.waitFor({ state: 'visible', timeout: 5000 });
    await page.waitForFunction(
      () => document.activeElement?.getAttribute('data-testid') === 'share-approved-decrypt-btn',
      undefined,
      { timeout: 3000 }
    );
    await saveDecryptedBtn.click();
    await overlay.waitFor({ state: 'hidden', timeout: 5000 });

    const errorRegion = page.getByTestId(`share-folder-decrypt-error-${encPath}`);
    await page.waitForFunction(
      (sel) => Boolean(document.querySelector(sel)?.textContent?.trim()),
      `[data-testid="share-folder-decrypt-error-${encPath}"]`,
      { timeout: 5000 }
    );

    // Dismiss idle form after error and confirm error is cleared upon reopening
    await page.getByTestId(`share-folder-decrypt-cancel-${encPath}`).click();
    await decryptForm.waitFor({ state: 'hidden' });

    await unlockBtn.click();
    await decryptForm.waitFor({ state: 'visible' });
    assert.equal(((await errorRegion.textContent()) || '').trim(), '', 'decryptError must be cleared on idle dismiss');

    // Submit correct passphrase -> approve -> confirm ready-to-save -> decryption succeeds
    await page.getByTestId(`share-folder-passphrase-${encPath}`).fill('correct-passphrase');
    await page.getByTestId(`share-folder-unlock-submit-${encPath}`).click();
    await overlay.waitFor({ state: 'visible', timeout: 5000 });
    approvalStates.set(`req-folder-${requestCounter}`, {
      status: 'approved',
      approvalToken: 'appr-secret-ok',
    });
    await saveDecryptedBtn.waitFor({ state: 'visible', timeout: 5000 });
    await saveDecryptedBtn.click();
    await overlay.waitFor({ state: 'hidden', timeout: 5000 });

    // Decryption succeeds -> inline unlock form collapses automatically & unlocked badge renders
    await decryptForm.waitFor({ state: 'hidden', timeout: 5000 });
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="share-download-status"]')
          ?.textContent?.includes('secret-budget.txt'),
      undefined,
      { timeout: 5000 }
    );

    // Verify unlocked CheckCircle2 icon is rendered in the entry badge and Unlock button is visible again
    await unlockBtn.waitFor({ state: 'visible' });
    const hasCheckCircle = await page.evaluate((sel) => {
      const row = document.querySelector(sel);
      return Boolean(row?.querySelector('svg.lucide-circle-check, svg.lucide-check-circle-2'));
    }, `[data-testid="share-folder-file-${encPath}"]`);
    assert.equal(hasCheckCircle, true, 'Unlocked badge icon must appear after folder file decryption succeeds');
    assert.equal(
      entriesRequests.length,
      entriesCountBeforeApproval,
      'Zero redundant /entries requests after encrypted unlock'
    );

    // Finally, verify link revocation during approval polling closes overlay and shows terminal error view
    await downloadBtn.click();
    await overlay.waitFor({ state: 'visible' });
    approvalStates.set(`req-folder-${requestCounter}`, {
      httpStatus: 410,
      body: { status: 'revoked', error: 'This link has been revoked.' },
    });
    await overlay.waitFor({ state: 'hidden', timeout: 5000 });
    await page.getByRole('heading', { name: /Link Revoked/i }).waitFor({ state: 'visible', timeout: 5000 });
    assert.equal(
      await page.getByTestId('share-folder-browser-root').count(),
      0,
      'ShareFolderBrowser must unmount when link is revoked'
    );

    console.log('  [PASS] Root folder approval overlay, scroll/focus preservation, encrypted lifecycle & revocation');
  } finally {
    await context.close();
  }
}

async function testBundleAndMobileApprovalOverlay(browser, baseUrl, captureScreenshots) {
  console.log('Testing bundle idle dismiss, bundle folder approval overlay, and narrow mobile viewport...');
  const context = await browser.newContext({
    viewport: { width: 375, height: 667 },
    reducedMotion: 'reduce',
    serviceWorkers: 'block',
  });
  try {
    const page = await context.newPage();
    const bundleEntriesRequests = [];

    await page.route('**/api/share/tok-bundle/meta', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          mode: 'send',
          name: 'Release Bundle',
          isDirectory: false,
          isBundle: true,
          size: 1024 * 200,
          fileCount: 2,
          items: [
            { index: 0, name: 'credentials.txt.abenc', isDirectory: false, size: 2048, fileCount: null },
            { index: 1, name: 'Docs', isDirectory: true, size: 1024 * 150, fileCount: 3 },
          ],
          expiresAt: Date.now() + 3600000,
          requirePin: false,
          singleUse: false,
          autoAccept: false,
          downloadCount: 0,
          uploadCount: 0,
          verified: true,
        }),
      });
    });

    await page.route('**/api/share/tok-bundle/events**', async (route) => {
      await route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
        body: ': connected\n\n',
      });
    });

    await page.route('**/api/share/tok-bundle/entries**', async (route) => {
      const url = new URL(route.request().url());
      const subPath = url.searchParams.get('path') || '';
      bundleEntriesRequests.push(subPath);
      const entries =
        subPath === ''
          ? [{ name: 'Specs', path: 'Specs', isDirectory: true, size: 1024 * 50, fileCount: 1 }]
          : [{ name: 'api-v2.pdf', path: 'Specs/api-v2.pdf', isDirectory: false, size: 1024 * 50, fileCount: null }];
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ itemIndex: 1, rootName: 'Docs', path: subPath, entries }),
      });
    });

    await page.route('**/api/share/tok-bundle/request-access', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ requestId: 'req-bundle-1', status: 'pending' }),
      });
    });

    await page.route('**/api/share/tok-bundle/request-status/**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ status: 'pending' }),
      });
    });

    await page.goto(`${baseUrl}/share-host-approval-overlay.html?token=tok-bundle`, {
      waitUntil: 'domcontentloaded',
    });

    // 1. Bundle encrypted item idle dismiss on narrow 375px mobile viewport
    const bundleUnlockBtn = page.getByTestId('share-bundle-unlock-0');
    await bundleUnlockBtn.click();
    const bundleDecryptForm = page.getByTestId('share-bundle-decrypt-form-0');
    await bundleDecryptForm.waitFor({ state: 'visible' });
    const bundleCancelBtn = page.getByTestId('share-bundle-decrypt-cancel-0');
    await bundleCancelBtn.waitFor({ state: 'visible' });

    const mobileUnlockOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth
    );
    assert.equal(mobileUnlockOverflow, false, 'Expanded compact decrypt form must not overflow 375px viewport');
    if (captureScreenshots) {
      await page.screenshot({ path: '/tmp/share-bundle-unlock-mobile.png' });
    }

    await bundleCancelBtn.click();
    await bundleDecryptForm.waitFor({ state: 'hidden' });
    await bundleUnlockBtn.waitFor({ state: 'visible' });

    // 2. Bundle folder browser nested subfolder + approval overlay on 375px mobile viewport
    await page.getByTestId('share-bundle-browse-1').click();
    await page.getByTestId('share-folder-dir-Specs').click();
    await page.getByTestId('share-folder-file-Specs/api-v2.pdf').waitFor({ state: 'visible' });
    const bundleEntriesCountBeforeApproval = bundleEntriesRequests.length;
    await page.getByTestId('share-folder-download-Specs/api-v2.pdf').click();

    const overlay = page.getByTestId('share-approval-overlay');
    await overlay.waitFor({ state: 'visible' });

    const mobileOverlayOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth
    );
    assert.equal(mobileOverlayOverflow, false, 'Approval overlay must not overflow 375px viewport');
    await runAxeAudit(page, 'ShareDownloadPage mobile bundle approval overlay');
    if (captureScreenshots) {
      await page.screenshot({ path: '/tmp/share-approval-overlay-mobile.png' });
    }

    await page.getByTestId('share-pending-approval-cancel').click();
    await overlay.waitFor({ state: 'hidden' });

    const specsStillMounted = await page.getByTestId('share-folder-file-Specs/api-v2.pdf').isVisible();
    assert.equal(specsStillMounted, true, 'Bundle ShareFolderBrowser must preserve nested Specs subfolder');
    assert.equal(
      bundleEntriesRequests.length,
      bundleEntriesCountBeforeApproval,
      'Zero redundant bundle folder refetches'
    );

    console.log('  [PASS] Bundle idle dismiss, bundle folder approval overlay & mobile viewport');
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
    ...(executablePath ? { executablePath, args: ['--no-sandbox', '--disable-gpu'] } : {}),
  });
  const captureScreenshots = process.env.CAPTURE_SCREENSHOTS === '1';

  try {
    await testRootFolderApprovalOverlayAndEncryptedLifecycle(browser, baseUrl, captureScreenshots);
    await testBundleAndMobileApprovalOverlay(browser, baseUrl, captureScreenshots);
    console.log('\nAll share host approval overlay tests passed.');
  } finally {
    await browser.close();
    await viteServer.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
