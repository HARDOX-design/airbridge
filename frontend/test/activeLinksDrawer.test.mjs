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
    <title>AirBridge ActiveLinksDrawer Focus Trap Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@active-links-drawer-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { TransferManagerProvider } from '/src/contexts/TransferManagerContext.tsx';
import { FileTransfer } from '/src/components/FileTransfer.tsx';

function ActiveLinksDrawerHarness() {
  return React.createElement(
    TransferManagerProvider,
    null,
    React.createElement(
      'main',
      {
        className: 'min-h-screen p-6 max-w-5xl mx-auto',
        style: { background: 'var(--bg)', color: 'var(--text-primary)' },
      },
      React.createElement('h1', { className: 'sr-only' }, 'Vault'),
      React.createElement(FileTransfer, {
        isMac: true,
        serverInfo: {
          primaryIp: '192.168.1.42',
          port: 5050,
          httpsPort: null,
          isHost: true,
        },
        files: [
          {
            name: 'quarterly-report.pdf',
            size: 245760,
            path: '/uploads/quarterly-report.pdf',
            isDirectory: false,
            mtimeMs: Date.now() - 60_000,
          },
          {
            name: 'design-assets',
            size: 1024000,
            path: '/uploads/design-assets',
            isDirectory: true,
            fileCount: 4,
            mtimeMs: Date.now() - 120_000,
          },
        ],
        onOptimisticRemove: () => {},
        onRefreshFiles: () => {},
        autoReceiveDrops: false,
        onToggleAutoReceiveDrops: () => {},
        mobileTurboParallel: false,
        onToggleMobileTurboParallel: () => {},
        showToast: () => {},
      })
    )
  );
}

createRoot(document.getElementById('root')).render(
  React.createElement(LazyMotion, { features: domAnimation, strict: true }, React.createElement(ActiveLinksDrawerHarness))
);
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

async function maybeScreenshot(page, filename) {
  const dir = process.env.A11Y_SCREENSHOT_DIR;
  if (!dir) return;
  fs.mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: path.join(dir, filename) });
}

async function getRootInertState(page) {
  return page.evaluate(() => {
    const root = document.getElementById('root');
    return {
      hasInertAttr: root?.hasAttribute('inert') ?? false,
      inertProp: Boolean(root && 'inert' in root && root.inert),
      ariaHidden: root?.getAttribute('aria-hidden') ?? null,
    };
  });
}

async function getActiveElementInfo(page) {
  return page.evaluate(() => {
    const el = document.activeElement;
    const dialog = document.querySelector('[role="dialog"]');
    return {
      tagName: el?.tagName ?? null,
      ariaLabel: el?.getAttribute('aria-label') ?? null,
      text: el?.textContent?.trim() ?? '',
      insideDialog: Boolean(dialog && el && dialog.contains(el)),
      insideRoot: Boolean(el && document.getElementById('root')?.contains(el)),
    };
  });
}

async function mockShareLinksApi(page, links) {
  await page.route('**/api/share-links**', async (route) => {
    const req = route.request();
    const pathname = new URL(req.url()).pathname;
    if (req.method() === 'GET') {
      if (pathname !== '/api/share-links') {
        const matched = links.find((l) => pathname.endsWith(l.id)) || links[0] || null;
        await route.fulfill({
          status: matched ? 200 : 404,
          contentType: 'application/json',
          body: JSON.stringify(matched || { error: 'Not found' }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ links }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true }),
    });
  });
}

async function testPopulatedDrawerFocusAndHandoff(browser, baseUrl) {
  console.log('Testing ActiveLinksDrawer with active links (focus trap, inert, Escape, Edit handoff)...');
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    const now = Date.now();
    const mockLinks = [
      {
        id: 'link-1',
        token: 'tok-1',
        sharePath: '/s/tok-1',
        mode: 'send',
        path: 'quarterly-report.pdf',
        name: 'quarterly-report.pdf',
        isDirectory: false,
        size: 245760,
        fileCount: null,
        createdAt: now - 30_000,
        expiresAt: now + 3_600_000,
        expiresIn: '1h',
        requirePin: true,
        pin: '4281',
        singleUse: false,
        autoAccept: true,
        downloadCount: 2,
        revoked: false,
        pendingRequests: [],
      },
      {
        id: 'link-2',
        token: 'tok-2',
        sharePath: '/s/tok-2',
        mode: 'send',
        path: 'design-assets',
        name: 'design-assets',
        isDirectory: true,
        size: 1024000,
        fileCount: 4,
        createdAt: now - 60_000,
        expiresAt: now + 7_200_000,
        expiresIn: '24h',
        requirePin: false,
        pin: null,
        singleUse: true,
        autoAccept: true,
        downloadCount: 0,
        revoked: false,
        pendingRequests: [],
      },
    ];

    await mockShareLinksApi(page, mockLinks);
    await page.goto(`${baseUrl}/active-links-drawer.html`, { waitUntil: 'domcontentloaded' });

    const triggerButton = page.getByRole('button', { name: 'Active Links (2)' });
    await triggerButton.waitFor({ state: 'visible' });

    // Before opening, #root must not be inert
    const initialInert = await getRootInertState(page);
    assert.equal(initialInert.hasInertAttr, false);
    assert.equal(initialInert.ariaHidden, null);

    // Focus and activate the trigger button with keyboard
    await triggerButton.focus();
    await page.keyboard.press('Enter');

    // Dialog opens with accessible name from heading
    const dialog = page.getByRole('dialog', { name: 'Active Links (2)' });
    await dialog.waitFor({ state: 'visible' });
    assert.equal(await dialog.getAttribute('aria-modal'), 'true');
    const labelledBy = await dialog.getAttribute('aria-labelledby');
    assert.ok(labelledBy, 'Dialog should have aria-labelledby pointing to the heading');

    // #root must be inert and aria-hidden="true" while drawer is open
    const openInert = await getRootInertState(page);
    assert.equal(openInert.hasInertAttr, true, '#root must have inert attribute while drawer is open');
    assert.equal(openInert.inertProp, true, '#root.inert must be true while drawer is open');
    assert.equal(openInert.ariaHidden, 'true', '#root must have aria-hidden="true" while drawer is open');

    // Initial focus must be placed inside the drawer (on the close button)
    await page.waitForFunction(() => {
      const dlg = document.querySelector('[role="dialog"]');
      return Boolean(dlg && document.activeElement && dlg.contains(document.activeElement));
    });
    const firstFocused = await getActiveElementInfo(page);
    assert.equal(firstFocused.insideDialog, true, 'Initial focus must be inside the dialog');
    assert.equal(firstFocused.ariaLabel, 'Close Active Links drawer');

    // Capture screenshot of open drawer for visual verification
    await maybeScreenshot(page, 'a11y-active-links-drawer-open.png');

    // Run axe accessibility audit on the open drawer
    const axeResult = await new AxeBuilder({ page })
      .withRules(['button-name', 'aria-valid-attr', 'aria-valid-attr-value', 'aria-roles', 'aria-dialog-name'])
      .analyze();
    assert.equal(
      axeResult.violations.length,
      0,
      `Expected 0 axe violations on ActiveLinksDrawer, got: ${JSON.stringify(axeResult.violations, null, 2)}`
    );

    // Clicking empty space inside the drawer must NOT close it (barePanel guard)
    const dialogBox = await dialog.boundingBox();
    assert.ok(dialogBox, 'Dialog should have a bounding box');
    await page.mouse.click(dialogBox.x + 24, dialogBox.y + dialogBox.height - 140);
    assert.equal(await dialog.isVisible(), true, 'Clicking empty space inside drawer must not dismiss it');

    // Shift+Tab from the first focusable element wraps to the last focusable element inside the drawer
    await page.getByRole('button', { name: 'Close Active Links drawer' }).focus();
    await page.keyboard.press('Shift+Tab');
    const wrappedToLast = await getActiveElementInfo(page);
    assert.equal(wrappedToLast.insideDialog, true, 'Shift+Tab must stay trapped inside the dialog');
    assert.equal(wrappedToLast.text, 'Revoke', 'Shift+Tab from first element should wrap to last Revoke button');

    // Tab from the last focusable element wraps back to the first focusable element inside the drawer
    await page.keyboard.press('Tab');
    const wrappedToFirst = await getActiveElementInfo(page);
    assert.equal(wrappedToFirst.insideDialog, true, 'Tab must stay trapped inside the dialog');
    assert.equal(wrappedToFirst.ariaLabel, 'Close Active Links drawer', 'Tab from last element should wrap to close button');

    // Walk all focusable elements via Tab and verify focus never leaves the drawer
    for (let i = 0; i < 10; i += 1) {
      await page.keyboard.press('Tab');
      const info = await getActiveElementInfo(page);
      assert.equal(info.insideDialog, true, `Tab step ${i + 1} escaped the dialog`);
      assert.equal(info.insideRoot, false, `Tab step ${i + 1} focused an element inside #root`);
    }

    // Pressing Escape dismisses the drawer, restores #root inert state, and returns focus to trigger button
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });

    const closedInert = await getRootInertState(page);
    assert.equal(closedInert.hasInertAttr, false, '#root inert attribute must be removed after closing drawer');
    assert.equal(closedInert.inertProp, false, '#root.inert must be false after closing drawer');
    assert.equal(closedInert.ariaHidden, null, '#root aria-hidden must be removed after closing drawer');

    const restoredFocus = await getActiveElementInfo(page);
    assert.equal(restoredFocus.insideRoot, true, 'Focus must return inside #root');
    assert.equal(restoredFocus.text, 'Active Links (2)', 'Focus must return to the Active Links trigger button');

    // Test drawer-to-ShareLinkModal handoff via Edit button
    await page.keyboard.press('Enter');
    await dialog.waitFor({ state: 'visible' });
    await dialog.getByRole('button', { name: 'Edit' }).first().click();

    // ShareLinkModal should now be open and #root should still be inert
    const shareModal = page.getByRole('dialog', { name: /Share/i });
    await shareModal.waitFor({ state: 'visible' });
    const handoffInert = await getRootInertState(page);
    assert.equal(handoffInert.hasInertAttr, true, '#root should remain inert during drawer-to-modal handoff');
    assert.equal(handoffInert.ariaHidden, 'true');

    // Closing ShareLinkModal via Escape must cleanly remove inert state from #root
    await page.keyboard.press('Escape');
    await shareModal.waitFor({ state: 'hidden' });
    const postHandoffInert = await getRootInertState(page);
    assert.equal(postHandoffInert.hasInertAttr, false, '#root must not stay stuck inert after ShareLinkModal closes');
    assert.equal(postHandoffInert.ariaHidden, null);

    console.log('  [PASS] ActiveLinksDrawer (populated + Edit handoff)');
  } finally {
    await context.close();
  }
}

async function testEmptyDrawerFocusTrap(browser, baseUrl) {
  console.log('Testing ActiveLinksDrawer empty state (single focusable close button)...');
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    await mockShareLinksApi(page, []);
    await page.goto(`${baseUrl}/active-links-drawer.html`, { waitUntil: 'domcontentloaded' });

    const triggerButton = page.getByRole('button', { name: 'Active Links (0)' });
    await triggerButton.waitFor({ state: 'visible' });

    await triggerButton.focus();
    await page.keyboard.press('Enter');

    const dialog = page.getByRole('dialog', { name: 'Active Links (0)' });
    await dialog.waitFor({ state: 'visible' });

    await page.waitForFunction(() => {
      const dlg = document.querySelector('[role="dialog"]');
      return Boolean(dlg && document.activeElement && dlg.contains(document.activeElement));
    });

    const initialFocus = await getActiveElementInfo(page);
    assert.equal(initialFocus.insideDialog, true);
    assert.equal(initialFocus.ariaLabel, 'Close Active Links drawer');

    // Tab and Shift+Tab keep focus trapped on the close button
    await page.keyboard.press('Tab');
    const afterTab = await getActiveElementInfo(page);
    assert.equal(afterTab.insideDialog, true);
    assert.equal(afterTab.ariaLabel, 'Close Active Links drawer');

    await page.keyboard.press('Shift+Tab');
    const afterShiftTab = await getActiveElementInfo(page);
    assert.equal(afterShiftTab.insideDialog, true);
    assert.equal(afterShiftTab.ariaLabel, 'Close Active Links drawer');

    // Escape closes and returns focus to the Active Links (0) trigger
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });

    const restoredFocus = await getActiveElementInfo(page);
    assert.equal(restoredFocus.text, 'Active Links (0)');

    const closedInert = await getRootInertState(page);
    assert.equal(closedInert.hasInertAttr, false);
    assert.equal(closedInert.ariaHidden, null);

    console.log('  [PASS] ActiveLinksDrawer (empty state)');
  } finally {
    await context.close();
  }
}

async function testPendingRequestsGroupRole(browser, baseUrl) {
  console.log('Testing ActiveLinksDrawer pending requests container role="group" and aria-label...');
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    const now = Date.now();
    const mockLinks = [
      {
        id: 'link-pending-1',
        token: 'tok-pending-1',
        sharePath: '/s/tok-pending-1',
        mode: 'send',
        path: 'quarterly-report.pdf',
        name: 'quarterly-report.pdf',
        isDirectory: false,
        size: 245760,
        fileCount: null,
        createdAt: now - 30_000,
        expiresAt: now + 3_600_000,
        expiresIn: '1h',
        requirePin: false,
        pin: null,
        singleUse: false,
        autoAccept: false,
        downloadCount: 0,
        revoked: false,
        pendingRequests: [
          {
            id: 'req-1',
            linkId: 'link-pending-1',
            deviceLabel: 'iPhone 15',
            action: 'download',
            summary: 'Download quarterly-report.pdf',
            createdAt: now - 5_000,
            expiresAt: now + 60_000,
            status: 'pending',
          },
        ],
      },
    ];

    await mockShareLinksApi(page, mockLinks);
    await page.goto(`${baseUrl}/active-links-drawer.html`, { waitUntil: 'domcontentloaded' });

    const triggerButton = page.getByRole('button', { name: 'Active Links (1)' });
    await triggerButton.waitFor({ state: 'visible' });
    await triggerButton.click();

    const dialog = page.getByRole('dialog', { name: 'Active Links (1)' });
    await dialog.waitFor({ state: 'visible' });

    const pendingGroup = dialog.getByRole('group', { name: 'Pending requests for quarterly-report.pdf' });
    await pendingGroup.waitFor({ state: 'visible' });
    assert.equal(await pendingGroup.getAttribute('role'), 'group');
    assert.equal(
      await pendingGroup.getAttribute('aria-label'),
      'Pending requests for quarterly-report.pdf'
    );

    await maybeScreenshot(page, 'a11y-active-links-drawer-pending-requests.png');

    const axeResult = await new AxeBuilder({ page })
      .withRules([
        'button-name',
        'aria-valid-attr',
        'aria-valid-attr-value',
        'aria-prohibited-attr',
        'aria-roles',
        'aria-dialog-name',
      ])
      .analyze();
    assert.equal(
      axeResult.violations.length,
      0,
      `Expected 0 axe violations on ActiveLinksDrawer with pending requests, got: ${JSON.stringify(axeResult.violations, null, 2)}`
    );

    console.log('  [PASS] ActiveLinksDrawer pending requests role="group" and axe audit');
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
        name: 'airbridge-active-links-drawer-harness',
        configureServer(devServer) {
          devServer.middlewares.use(async (req, res, next) => {
            if (req.url && req.url.split('?')[0] === '/active-links-drawer.html') {
              const transformed = await devServer.transformIndexHtml(req.url, HARNESS_HTML);
              res.setHeader('Content-Type', 'text/html');
              res.end(transformed);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/@active-links-drawer-harness') return '\0active-links-drawer-harness';
          return null;
        },
        load(id) {
          if (id === '\0active-links-drawer-harness') return HARNESS_ENTRY;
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
    await testPopulatedDrawerFocusAndHandoff(browser, baseUrl);
    await testEmptyDrawerFocusTrap(browser, baseUrl);
    await testPendingRequestsGroupRole(browser, baseUrl);
  } finally {
    await browser.close();
    await server.close();
  }

  console.log('\nAll ActiveLinksDrawer keyboard and focus accessibility tests passed.');
}

main().catch((err) => {
  console.error('ActiveLinksDrawer accessibility test failed:', err);
  process.exit(1);
});
