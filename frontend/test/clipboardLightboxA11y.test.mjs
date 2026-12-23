import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');

const MOCK_SVG_IMAGE = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="500" viewBox="0 0 800 500">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#1e293b"/>
      <stop offset="100%" stop-color="#0f172a"/>
    </linearGradient>
  </defs>
  <rect width="800" height="500" rx="24" fill="url(#bg)"/>
  <rect x="60" y="60" width="680" height="380" rx="16" fill="#334155" opacity="0.45"/>
  <circle cx="240" cy="250" r="72" fill="#38bdf8" opacity="0.85"/>
  <rect x="360" y="190" width="300" height="32" rx="8" fill="#e2e8f0" opacity="0.9"/>
  <rect x="360" y="242" width="220" height="20" rx="6" fill="#94a3b8" opacity="0.8"/>
  <rect x="360" y="280" width="260" height="20" rx="6" fill="#64748b" opacity="0.8"/>
</svg>`;

const HARNESS_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>AirBridge Clipboard Lightbox A11y Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@clipboard-lightbox-a11y-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { UniversalClipboard } from '/src/components/UniversalClipboard.tsx';

const INITIAL_ITEMS = [
  {
    id: 'clip-img-1',
    kind: 'image',
    text: '',
    from: 'MacBook Pro',
    timestamp: Date.now(),
    imageId: 'test_screenshot_1',
    imageUrl: '/api/clipboard/image/test_screenshot_1',
    filename: 'architecture-diagram.png',
    size: 48120,
  },
];

function ClipboardLightboxHarness() {
  const [items, setItems] = useState(INITIAL_ITEMS);

  window.__removeClipboardItems = () => setItems([]);
  window.__resetClipboardItems = () => setItems(INITIAL_ITEMS);

  return React.createElement(
    'main',
    {
      className: 'min-h-screen p-6',
      style: { background: 'var(--surface)', color: 'var(--text-primary)' },
    },
    React.createElement(UniversalClipboard, {
      items,
      onSendClipboard: () => true,
      isMac: true,
      isHost: true,
      showToast: () => {},
    })
  );
}

createRoot(document.getElementById('root')).render(
  React.createElement(
    LazyMotion,
    { features: domAnimation, strict: true },
    React.createElement(ClipboardLightboxHarness)
  )
);
`;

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

async function testClipboardLightboxKeyboardAccessibility(browser, baseUrl) {
  console.log('Testing UniversalClipboard image lightbox keyboard accessibility...');
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    reducedMotion: 'reduce',
  });

  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/clipboard-lightbox-a11y.html`);

    const thumbnailButton = page.getByRole('button', {
      name: /Preview architecture-diagram\.png/i,
    });
    await thumbnailButton.waitFor({ state: 'visible', timeout: 5000 });
    await maybeScreenshot(page, 'clipboard-before-lightbox.png');

    // Open lightbox via keyboard from the thumbnail button
    await thumbnailButton.focus();
    await page.keyboard.press('Enter');

    const dialog = page.getByRole('dialog', { name: 'architecture-diagram.png' });
    await dialog.waitFor({ state: 'visible', timeout: 5000 });

    // Verify portal rendering and background inert / aria-hidden isolation
    const portalAndInertState = await page.evaluate(() => {
      const root = document.getElementById('root');
      const dlg = document.querySelector('[role="dialog"][aria-modal="true"]');
      return {
        dialogExists: Boolean(dlg),
        portaledOutsideRoot: Boolean(dlg && root && !root.contains(dlg)),
        hasPortalWrapper: Boolean(dlg?.closest('[data-accessible-modal-portal]')),
        rootInertAttr: root?.hasAttribute('inert') ?? false,
        rootInertProp: Boolean(root && 'inert' in root && root.inert),
        rootAriaHidden: root?.getAttribute('aria-hidden') ?? null,
      };
    });

    assert.equal(portalAndInertState.dialogExists, true, 'Lightbox dialog must render with role="dialog" and aria-modal="true"');
    assert.equal(portalAndInertState.portaledOutsideRoot, true, 'Lightbox dialog must be portaled outside #root');
    assert.equal(portalAndInertState.hasPortalWrapper, true, 'Lightbox dialog must be rendered via AccessibleModal portal');
    assert.equal(portalAndInertState.rootInertAttr, true, 'Background #root must have inert attribute while lightbox is open');
    assert.equal(portalAndInertState.rootInertProp, true, 'Background #root must have inert property true while lightbox is open');
    assert.equal(portalAndInertState.rootAriaHidden, 'true', 'Background #root must have aria-hidden="true" while lightbox is open');

    // 1. Verify initial focus lands on the close button
    await page.waitForFunction(
      () => document.activeElement?.getAttribute('aria-label') === 'Close image preview',
      null,
      { timeout: 3000 }
    );
    await maybeScreenshot(page, 'clipboard-lightbox-open-initial-focus.png');

    // 2. Verify Tab cycles through Close -> Copy Image -> Download -> wraps to Close
    await page.keyboard.press('Tab');
    assert.equal(
      await page.evaluate(() => document.activeElement?.textContent?.trim()),
      'Copy Image',
      'First Tab must move focus from Close button to Copy Image button'
    );

    await page.keyboard.press('Tab');
    assert.equal(
      await page.evaluate(() => document.activeElement?.textContent?.trim()),
      'Download',
      'Second Tab must move focus from Copy Image button to Download link'
    );

    await page.keyboard.press('Tab');
    assert.equal(
      await page.evaluate(() => document.activeElement?.getAttribute('aria-label')),
      'Close image preview',
      'Third Tab must wrap focus back to Close button'
    );

    // 3. Verify Shift+Tab wraps backwards: Close -> Download -> Copy Image -> Close
    await page.keyboard.press('Shift+Tab');
    assert.equal(
      await page.evaluate(() => document.activeElement?.textContent?.trim()),
      'Download',
      'Shift+Tab from Close button must wrap focus to Download link'
    );

    await page.keyboard.press('Shift+Tab');
    assert.equal(
      await page.evaluate(() => document.activeElement?.textContent?.trim()),
      'Copy Image',
      'Shift+Tab from Download link must move focus to Copy Image button'
    );

    await page.keyboard.press('Shift+Tab');
    assert.equal(
      await page.evaluate(() => document.activeElement?.getAttribute('aria-label')),
      'Close image preview',
      'Shift+Tab from Copy Image button must move focus back to Close button'
    );

    // 4. Verify clicking the preview image does NOT dismiss the lightbox
    await dialog.locator('img').click();
    assert.equal(await dialog.isVisible(), true, 'Clicking the preview image must keep the lightbox open');

    // 5. Verify Escape dismisses the lightbox, clears background inert, and restores focus to thumbnail button
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached', timeout: 5000 });

    const afterEscapeState = await page.evaluate(() => {
      const root = document.getElementById('root');
      return {
        rootInertAttr: root?.hasAttribute('inert') ?? false,
        rootAriaHidden: root?.getAttribute('aria-hidden') ?? null,
        activeAriaLabel: document.activeElement?.getAttribute('aria-label') ?? null,
        activeTag: document.activeElement?.tagName ?? null,
      };
    });

    assert.equal(afterEscapeState.rootInertAttr, false, 'Background #root inert attribute must be removed after Escape');
    assert.equal(afterEscapeState.rootAriaHidden, null, 'Background #root aria-hidden must be removed after Escape');
    assert.equal(afterEscapeState.activeTag, 'BUTTON', 'Focus must return to the thumbnail button after Escape');
    assert.match(
      afterEscapeState.activeAriaLabel || '',
      /Preview architecture-diagram\.png/i,
      'Focus must return to the triggering thumbnail button after Escape'
    );
    await maybeScreenshot(page, 'clipboard-after-escape-focus-restored.png');

    // 6. Verify backdrop click dismisses the lightbox and restores focus to thumbnail button
    await thumbnailButton.click();
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    await page.locator('.ab-modal-backdrop').click({ position: { x: 12, y: 12 }, force: true });
    await dialog.waitFor({ state: 'detached', timeout: 5000 });
    assert.match(
      (await page.evaluate(() => document.activeElement?.getAttribute('aria-label'))) || '',
      /Preview architecture-diagram\.png/i,
      'Focus must return to the triggering thumbnail button after backdrop click'
    );

    // 7. Edge case: if triggering item is removed while lightbox is open, Escape restores focus safely to fallback container
    await thumbnailButton.click();
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    await page.evaluate(() => window.__removeClipboardItems());
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached', timeout: 5000 });
    const fallbackState = await page.evaluate(() => ({
      tag: document.activeElement?.tagName ?? null,
      id: document.activeElement?.id ?? null,
    }));
    assert.equal(
      fallbackState.tag === 'MAIN' || fallbackState.id === 'root',
      true,
      `Focus must fall back to <main> or #root when triggering thumbnail is unmounted (got ${fallbackState.tag}#${fallbackState.id})`
    );

    console.log('  [PASS] UniversalClipboard image lightbox keyboard accessibility');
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
        name: 'airbridge-clipboard-lightbox-a11y-harness',
        configureServer(devServer) {
          devServer.middlewares.use(async (req, res, next) => {
            const urlPath = req.url ? req.url.split('?')[0] : '';
            if (urlPath === '/clipboard-lightbox-a11y.html') {
              const transformed = await devServer.transformIndexHtml(req.url, HARNESS_HTML);
              res.setHeader('Content-Type', 'text/html');
              res.end(transformed);
              return;
            }
            if (urlPath === '/api/clipboard/image/test_screenshot_1') {
              res.setHeader('Content-Type', 'image/svg+xml');
              res.end(MOCK_SVG_IMAGE);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/@clipboard-lightbox-a11y-harness') return '\0clipboard-lightbox-a11y-harness';
          return null;
        },
        load(id) {
          if (id === '\0clipboard-lightbox-a11y-harness') return HARNESS_ENTRY;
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
    await testClipboardLightboxKeyboardAccessibility(browser, baseUrl);
  } finally {
    await browser.close();
    await server.close();
  }

  console.log('\nAll UniversalClipboard lightbox accessibility tests passed.');
}

main().catch((err) => {
  console.error('Clipboard lightbox accessibility test failed:', err);
  process.exit(1);
});
