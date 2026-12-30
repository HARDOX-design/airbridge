import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');

const HARNESS_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>AirBridge VaultInlineRenameForm Focus Ring Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@vault-inline-rename-focus-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import '/src/index.css';
import { VaultInlineRenameForm } from '/src/components/VaultInlineRenameForm.tsx';

function VaultInlineRenameHarness() {
  const noop = () => {};

  return React.createElement(
    'main',
    {
      className: 'min-h-screen p-6 space-y-6',
      style: { background: 'var(--surface)', color: 'var(--text-primary)' },
    },
    React.createElement('h1', { className: 'text-base font-semibold' }, 'Vault Inline Rename Focus Harness'),
    React.createElement(
      'section',
      { className: 'space-y-2' },
      React.createElement('h2', { className: 'text-xs font-semibold uppercase tracking-wide', style: { color: 'var(--text-secondary)' } }, 'List Row Variant'),
      React.createElement(
        'div',
        {
          className: 'rounded-2xl divide-y max-w-2xl',
          style: { border: '1px solid var(--border)', borderColor: 'var(--border)' },
        },
        React.createElement(
          'div',
          {
            className: 'px-3 sm:px-4 py-2.5 sm:py-3 flex flex-col gap-2 first:rounded-t-2xl last:rounded-b-2xl',
            style: { background: 'var(--surface)', borderColor: 'var(--border)' },
          },
          React.createElement(
            'div',
            { className: 'flex items-center gap-2 sm:gap-3 min-w-0 flex-1' },
            React.createElement(
              'button',
              {
                type: 'button',
                'data-testid': 'list-before-btn',
                className: 'w-6 h-6 rounded-md shrink-0 text-xs',
                style: { border: '1px solid var(--border)' },
              },
              'S'
            ),
            React.createElement(
              'div',
              { className: 'min-w-0 flex-1 space-y-1' },
              React.createElement(VaultInlineRenameForm, {
                targetPath: 'quarterly-report.pdf',
                initialName: 'quarterly-report.pdf',
                variant: 'list',
                testIdPrefix: 'vault-list-rename',
                fallbackError: 'Failed to rename',
                onRenamed: noop,
                onError: noop,
                onCancel: noop,
              }),
              React.createElement(
                'span',
                { className: 'block text-[11px] font-mono', style: { color: 'var(--text-tertiary)' } },
                'PDF · 1.4 MB'
              )
            )
          )
        )
      )
    ),
    React.createElement(
      'section',
      { className: 'space-y-2' },
      React.createElement('h2', { className: 'text-xs font-semibold uppercase tracking-wide', style: { color: 'var(--text-secondary)' } }, 'Grid Card Variant'),
      React.createElement(
        'div',
        { className: 'grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 max-w-2xl' },
        React.createElement(
          'div',
          {
            className: 'group rounded-2xl p-3 flex flex-col justify-between transition-colors',
            style: { background: 'var(--surface)', border: '1px solid var(--border)' },
          },
          React.createElement(
            'div',
            { className: 'flex items-center gap-2.5 min-w-0' },
            React.createElement(
              'button',
              {
                type: 'button',
                'data-testid': 'grid-before-btn',
                className: 'w-6 h-6 min-w-6 min-h-6 rounded-md shrink-0 text-xs',
                style: { border: '1px solid var(--border)' },
              },
              'S'
            ),
            React.createElement(
              'div',
              { className: 'min-w-0 flex-1' },
              React.createElement(VaultInlineRenameForm, {
                targetPath: 'design-assets.zip',
                initialName: 'design-assets.zip',
                variant: 'grid',
                testIdPrefix: 'vault-grid-rename',
                fallbackError: 'Failed to rename',
                onRenamed: noop,
                onError: noop,
                onCancel: noop,
              }),
              React.createElement(
                'p',
                { className: 'text-[11px] font-mono tabular-nums mt-0.5 truncate', style: { color: 'var(--text-tertiary)' } },
                'Archive · 4.2 MB'
              )
            )
          )
        )
      )
    )
  );
}

createRoot(document.getElementById('root')).render(React.createElement(VaultInlineRenameHarness));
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

async function resolveCssColor(page, varName) {
  return page.evaluate((name) => {
    const probe = document.createElement('div');
    probe.style.color = `var(${name})`;
    document.body.appendChild(probe);
    const resolved = getComputedStyle(probe).color;
    probe.remove();
    return resolved;
  }, varName);
}

async function readFocusMetrics(locator) {
  return locator.evaluate(async (el) => {
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    void getComputedStyle(el).borderTopColor;
    if (typeof el.getAnimations === 'function') {
      await Promise.all(
        el
          .getAnimations()
          .filter((anim) => anim.effect?.getTiming?.().iterations !== Infinity)
          .map((anim) => anim.finished.catch(() => {}))
      );
    }
    await new Promise((r) => requestAnimationFrame(r));
    const cs = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    const ringPad = 4; // 2px outline + 2px outline-offset
    let clipped = false;
    let clippingAncestor = null;
    let parent = el.parentElement;
    while (parent && parent !== document.documentElement) {
      const pcs = getComputedStyle(parent);
      const clipsX = ['hidden', 'clip', 'scroll', 'auto'].includes(pcs.overflowX);
      const clipsY = ['hidden', 'clip', 'scroll', 'auto'].includes(pcs.overflowY);
      if (clipsX || clipsY) {
        const prect = parent.getBoundingClientRect();
        if (
          (clipsX && (rect.left - ringPad < prect.left - 0.5 || rect.right + ringPad > prect.right + 0.5)) ||
          (clipsY && (rect.top - ringPad < prect.top - 0.5 || rect.bottom + ringPad > prect.bottom + 0.5))
        ) {
          clipped = true;
          clippingAncestor = parent.className || parent.tagName;
          break;
        }
      }
      parent = parent.parentElement;
    }
    return {
      isFocusVisible: el.matches(':focus-visible'),
      outlineStyle: cs.outlineStyle,
      outlineWidth: cs.outlineWidth,
      outlineColor: cs.outlineColor,
      borderTopColor: cs.borderTopColor,
      boxShadow: cs.boxShadow,
      clipped,
      clippingAncestor,
    };
  });
}

async function verifyVariantFocusCycle(page, { variant, beforeTestId, inputTestId, saveTestId, label, expectedFocusRing, expectedInputBorder }) {
  const beforeBtn = page.getByTestId(beforeTestId);
  const input = page.getByTestId(inputTestId);
  const saveBtn = page.getByTestId(saveTestId);

  // Blurred state (focus preceding button)
  await beforeBtn.focus();
  const blurred = await readFocusMetrics(input);
  assert.equal(blurred.isFocusVisible, false, `[${label}/${variant}] blurred input must not match :focus-visible`);
  assert.equal(blurred.outlineStyle, 'none', `[${label}/${variant}] blurred input must have outlineStyle none`);
  assert.equal(blurred.borderTopColor, expectedInputBorder, `[${label}/${variant}] blurred input must use resting --input-border`);
  assert.equal(blurred.boxShadow, 'none', `[${label}/${variant}] blurred input must not have static boxShadow`);

  // Keyboard Tab into input -> :focus-visible active
  await page.keyboard.press('Tab');
  await page.waitForFunction(
    (id) => document.activeElement?.getAttribute('data-testid') === id,
    inputTestId
  );

  const focused = await readFocusMetrics(input);
  assert.equal(focused.isFocusVisible, true, `[${label}/${variant}] input must match :focus-visible on Tab`);
  assert.equal(focused.outlineStyle, 'solid', `[${label}/${variant}] focused input must have solid outline`);
  assert.equal(focused.outlineWidth, '2px', `[${label}/${variant}] focused input must have 2px outlineWidth`);
  assert.equal(focused.outlineColor, expectedFocusRing, `[${label}/${variant}] focused input outlineColor must match --focus-ring`);
  assert.equal(focused.borderTopColor, expectedFocusRing, `[${label}/${variant}] focused input borderColor must match --focus-ring`);
  assert.notEqual(focused.borderTopColor, blurred.borderTopColor, `[${label}/${variant}] borderColor must change on focus`);
  assert.notEqual(focused.boxShadow, 'none', `[${label}/${variant}] focused input must render offset halo boxShadow`);
  assert.equal(focused.clipped, false, `[${label}/${variant}] focus ring must not be clipped (ancestor: ${focused.clippingAncestor})`);

  // Tab to Save button -> input loses :focus-visible and Save receives focus
  await page.keyboard.press('Tab');
  await page.waitForFunction(
    (id) => document.activeElement?.getAttribute('data-testid') === id,
    saveTestId
  );
  const afterTab = await readFocusMetrics(input);
  assert.equal(afterTab.isFocusVisible, false, `[${label}/${variant}] input must lose :focus-visible after tabbing to Save`);
  assert.equal(afterTab.outlineStyle, 'none', `[${label}/${variant}] input outlineStyle must return to none after blur`);
  assert.equal(await saveBtn.evaluate((el) => el.matches(':focus-visible')), true, `[${label}/${variant}] Save button must be :focus-visible`);
}

async function testVaultInlineRenameFocusRings(browser, baseUrl) {
  console.log('Testing VaultInlineRenameForm list & grid :focus-visible rings (light/dark, desktop/mobile)...');
  const configs = [
    { theme: 'light', viewport: { width: 1280, height: 900 }, label: 'light-desktop' },
    { theme: 'dark', viewport: { width: 1280, height: 900 }, label: 'dark-desktop' },
    { theme: 'light', viewport: { width: 390, height: 844 }, label: 'light-mobile' },
  ];

  for (const cfg of configs) {
    const context = await browser.newContext({ viewport: cfg.viewport, reducedMotion: 'reduce' });
    try {
      const page = await context.newPage();
      await page.goto(`${baseUrl}/vault-inline-rename-focus.html`);
      await page.waitForSelector('[data-testid="vault-list-rename-input"]', { timeout: 5000 });

      if (cfg.theme === 'dark') {
        await page.evaluate(() => document.documentElement.classList.add('dark'));
      } else {
        await page.evaluate(() => document.documentElement.classList.remove('dark'));
      }

      const expectedFocusRing = await resolveCssColor(page, '--focus-ring');
      const expectedInputBorder = await resolveCssColor(page, '--input-border');

      await verifyVariantFocusCycle(page, {
        variant: 'list',
        beforeTestId: 'list-before-btn',
        inputTestId: 'vault-list-rename-input',
        saveTestId: 'vault-list-rename-save',
        label: cfg.label,
        expectedFocusRing,
        expectedInputBorder,
      });

      await verifyVariantFocusCycle(page, {
        variant: 'grid',
        beforeTestId: 'grid-before-btn',
        inputTestId: 'vault-grid-rename-input',
        saveTestId: 'vault-grid-rename-save',
        label: cfg.label,
        expectedFocusRing,
        expectedInputBorder,
      });

      // Leave grid input keyboard-focused for visual screenshot inspection
      await page.getByTestId('grid-before-btn').focus();
      await page.keyboard.press('Tab');
      await maybeScreenshot(page, `vault-inline-rename-focus-${cfg.label}.png`);
    } finally {
      await context.close();
    }
  }

  console.log('  [PASS] VaultInlineRenameForm list & grid :focus-visible rings');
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
        name: 'airbridge-vault-inline-rename-focus-harness',
        configureServer(devServer) {
          devServer.middlewares.use(async (req, res, next) => {
            if (req.url && req.url.split('?')[0] === '/vault-inline-rename-focus.html') {
              const transformed = await devServer.transformIndexHtml(req.url, HARNESS_HTML);
              res.setHeader('Content-Type', 'text/html');
              res.end(transformed);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/@vault-inline-rename-focus-harness') return '\0vault-inline-rename-focus-harness';
          return null;
        },
        load(id) {
          if (id === '\0vault-inline-rename-focus-harness') return HARNESS_ENTRY;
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
    await testVaultInlineRenameFocusRings(browser, baseUrl);
  } finally {
    await browser.close();
    await server.close();
  }

  console.log('\nAll VaultInlineRenameForm focus ring tests passed.');
}

main().catch((err) => {
  console.error('VaultInlineRenameForm focus ring test failed:', err);
  process.exit(1);
});
