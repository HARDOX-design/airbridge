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
    <title>AirBridge IncomingTransferModal Escape Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@incoming-transfer-escape-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { IncomingTransferModal } from '/src/components/IncomingTransferModal.tsx';
import { AccessibleModal } from '/src/components/AccessibleModal.tsx';

const MOCK_SESSION = {
  sessionId: 'sess-escape-test',
  sender: 'MacBook Pro',
  defaultDestinationDisplay: '~/Downloads/AirBridge',
  totalBytes: 307200,
  collisionCount: 1,
  files: [
    {
      relativePath: 'proposal.pdf',
      size: 204800,
      hasCollision: false,
    },
    {
      relativePath: 'design-mockup.png',
      size: 102400,
      hasCollision: true,
    },
  ],
};

function IncomingTransferHarness() {
  const [isOpen, setIsOpen] = useState(true);

  window.__respondCalls = window.__respondCalls || [];

  const handlePreview = async (_sessionId, payload) => ({
    ok: true,
    destinationDisplay: payload?.destinationOverride || MOCK_SESSION.defaultDestinationDisplay,
    collisionCount: MOCK_SESSION.collisionCount,
    files: MOCK_SESSION.files,
  });

  const handleRespond = async (sessionId, decision) => {
    window.__respondCalls.push({ sessionId, decision });
    setIsOpen(false);
    return { ok: true };
  };

  return React.createElement(
    'main',
    { className: 'min-h-screen p-6', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
    React.createElement('h1', null, 'Incoming Transfer Harness'),
    isOpen
      ? React.createElement(IncomingTransferModal, {
          session: MOCK_SESSION,
          onPreview: handlePreview,
          onRespond: handleRespond,
        })
      : React.createElement('p', { 'data-testid': 'modal-closed' }, 'Modal closed')
  );
}

function DefaultPreventedGuardHarness() {
  const [isOpen, setIsOpen] = useState(true);
  const [escapeHandledCount, setEscapeHandledCount] = useState(0);

  window.__guardCloseCount = window.__guardCloseCount || 0;

  return React.createElement(
    'main',
    { className: 'min-h-screen p-6' },
    React.createElement('h1', null, 'DefaultPrevented Guard Harness'),
    isOpen
      ? React.createElement(
          AccessibleModal,
          {
            isOpen: true,
            onClose: () => {
              window.__guardCloseCount += 1;
              setIsOpen(false);
            },
            ariaLabel: 'Guard test dialog',
          },
          React.createElement(
            'div',
            { className: 'p-4 space-y-3' },
            React.createElement('input', {
              type: 'text',
              'aria-label': 'Prevent-default only input',
              onKeyDown: (e) => {
                if (e.key === 'Escape') {
                  e.preventDefault();
                  setEscapeHandledCount((c) => c + 1);
                }
              },
            }),
            React.createElement('button', { type: 'button' }, 'Neutral button'),
            React.createElement('span', { 'data-testid': 'escape-count' }, String(escapeHandledCount))
          )
        )
      : React.createElement('p', { 'data-testid': 'guard-modal-closed' }, 'Guard modal closed')
  );
}

function App() {
  const params = new URLSearchParams(window.location.search);
  const mode = params.get('mode') || 'incoming';
  if (mode === 'default-prevented') {
    return React.createElement(DefaultPreventedGuardHarness);
  }
  return React.createElement(IncomingTransferHarness);
}

createRoot(document.getElementById('root')).render(
  React.createElement(LazyMotion, { features: domAnimation, strict: true }, React.createElement(App))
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

async function testIncomingTransferModalEscapeAndFocus(browser, baseUrl) {
  console.log('Testing IncomingTransferModal Escape handling and focus restoration...');
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/incoming-transfer-escape.html?mode=incoming`);
    await page.waitForSelector('[role="dialog"]', { timeout: 5000 });

    // 1. Folder override input: Escape cancels without declining and restores focus to "Override folder"
    const overrideBtn = page.getByRole('button', { name: 'Override folder' });
    await overrideBtn.click();
    const folderInput = page.getByLabel('Session destination folder override');
    await folderInput.waitFor({ state: 'visible' });
    await folderInput.focus();
    await folderInput.fill('~/Downloads/CustomDraft');
    await maybeScreenshot(page, 'incoming-modal-folder-edit.png');

    await page.keyboard.press('Escape');

    await folderInput.waitFor({ state: 'detached' });
    assert.equal(await page.locator('[role="dialog"]').count(), 1, 'Modal must stay open after Escape in folder input');
    const callsAfterFolderEsc = await page.evaluate(() => window.__respondCalls);
    assert.equal(callsAfterFolderEsc.length, 0, 'onRespond must not be called on Escape in folder input');
    assert.equal(
      await page.evaluate(() => document.activeElement?.textContent?.trim()),
      'Override folder',
      'Focus must return to Override folder button after Escape'
    );
    await maybeScreenshot(page, 'incoming-modal-folder-restored-focus.png');

    // Verify draft was discarded (effective folder display remains default)
    assert.equal(
      await page.getByText('~/Downloads/CustomDraft').count(),
      0,
      'Discarded folder override draft must not be applied'
    );

    // 2. Folder override input: Enter still applies override
    await overrideBtn.click();
    await folderInput.waitFor({ state: 'visible' });
    await folderInput.focus();
    await folderInput.fill('~/Downloads/AirBridge/DesignReview');
    await page.keyboard.press('Enter');
    await folderInput.waitFor({ state: 'detached' });
    assert.equal(
      await page.getByText('~/Downloads/AirBridge/DesignReview').count(),
      1,
      'Enter in folder override input must still apply override'
    );

    // 3. Inline rename input on first file: Escape cancels without committing or declining and restores focus
    const renameFirstBtn = page.getByRole('button', { name: 'Rename proposal.pdf' });
    await renameFirstBtn.click();
    const firstRenameInput = page.getByLabel('Edit filename for proposal.pdf');
    await firstRenameInput.waitFor({ state: 'visible' });
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Edit filename for proposal.pdf');
    await firstRenameInput.fill('should-not-commit.pdf');
    await maybeScreenshot(page, 'incoming-modal-rename-edit.png');

    await page.keyboard.press('Escape');

    await firstRenameInput.waitFor({ state: 'detached' });
    assert.equal(await page.locator('[role="dialog"]').count(), 1, 'Modal must stay open after Escape in rename input');
    const callsAfterRenameEsc = await page.evaluate(() => window.__respondCalls);
    assert.equal(callsAfterRenameEsc.length, 0, 'onRespond must not be called on Escape in rename input');
    assert.equal(
      await page.getByText('should-not-commit.pdf').count(),
      0,
      'Draft filename must not be committed on Escape (onBlur guard)'
    );
    assert.equal(
      await page.evaluate(() => document.activeElement?.getAttribute('aria-label')),
      'Rename proposal.pdf',
      'Focus must return to the matching file rename button after Escape'
    );
    await maybeScreenshot(page, 'incoming-modal-rename-restored-focus.png');

    // 4. Inline rename input on second file: Escape restores focus to the second file's rename button
    const renameSecondBtn = page.getByRole('button', { name: 'Rename design-mockup.png' });
    await renameSecondBtn.click();
    const secondRenameInput = page.getByLabel('Edit filename for design-mockup.png');
    await secondRenameInput.waitFor({ state: 'visible' });
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Edit filename for design-mockup.png');
    await secondRenameInput.fill('discarded-mockup.png');

    await page.keyboard.press('Escape');

    await secondRenameInput.waitFor({ state: 'detached' });
    assert.equal(
      await page.getByText('discarded-mockup.png').count(),
      0,
      'Second file draft must not be committed on Escape'
    );
    assert.equal(
      await page.evaluate(() => document.activeElement?.getAttribute('aria-label')),
      'Rename design-mockup.png',
      'Focus must return to the second file rename button after Escape'
    );

    // 5. Inline rename input: Enter still commits rename
    await renameFirstBtn.click();
    await firstRenameInput.waitFor({ state: 'visible' });
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Edit filename for proposal.pdf');
    await firstRenameInput.fill('proposal-v2.pdf');
    await page.keyboard.press('Enter');
    await firstRenameInput.waitFor({ state: 'detached' });
    assert.equal(
      await page.getByText('proposal-v2.pdf').count(),
      1,
      'Enter in inline rename input must still commit rename'
    );

    // 5b. Quick Actions popover: Escape closes popover without declining and restores focus to Quick actions button
    const quickActionsBtn = page.getByRole('button', { name: 'Quick actions' });
    await quickActionsBtn.click();
    const quickActionsPopover = page.getByRole('dialog', { name: 'Quick actions' });
    await quickActionsPopover.waitFor({ state: 'visible' });
    const prefixInput = quickActionsPopover.getByLabel('Prefix (optional)');
    await prefixInput.focus();
    await prefixInput.fill('draft_');

    await page.keyboard.press('Escape');

    await quickActionsPopover.waitFor({ state: 'detached' });
    assert.equal(await page.locator('[role="dialog"]').count(), 1, 'Modal must stay open after Escape in Quick Actions popover');
    const callsAfterPopoverEsc = await page.evaluate(() => window.__respondCalls);
    assert.equal(callsAfterPopoverEsc.length, 0, 'onRespond must not be called on Escape in Quick Actions popover');
    assert.equal(
      await page.evaluate(() => document.activeElement?.textContent?.trim()),
      'Quick actions',
      'Focus must return to Quick actions button after Escape from popover input'
    );

    // Re-open Quick Actions, focus Random tab, and press Escape
    await quickActionsBtn.click();
    await quickActionsPopover.waitFor({ state: 'visible' });
    await quickActionsPopover.getByRole('tab', { name: 'Random' }).focus();
    await page.keyboard.press('Escape');
    await quickActionsPopover.waitFor({ state: 'detached' });
    assert.equal(
      await page.evaluate(() => document.activeElement?.textContent?.trim()),
      'Quick actions',
      'Focus must return to Quick actions button after Escape from popover tab'
    );
    assert.equal(
      (await page.evaluate(() => window.__respondCalls)).length,
      0,
      'onRespond must not be called on Escape from popover tab'
    );

    // 6. Modal-level Escape with no inline input active declines and closes the modal
    await page.keyboard.press('Escape');
    await page.waitForSelector('[data-testid="modal-closed"]', { timeout: 5000 });
    const finalCalls = await page.evaluate(() => window.__respondCalls);
    assert.equal(finalCalls.length, 1, 'Modal-level Escape must invoke onRespond once');
    assert.deepEqual(finalCalls[0], {
      sessionId: 'sess-escape-test',
      decision: { approved: false },
    });

    console.log('  [PASS] IncomingTransferModal Escape handling and focus restoration');
  } finally {
    await context.close();
  }
}

async function testUseModalFocusTrapDefaultPreventedGuard(browser, baseUrl) {
  console.log('Testing useModalFocusTrap e.defaultPrevented guard...');
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/incoming-transfer-escape.html?mode=default-prevented`);
    await page.waitForSelector('[role="dialog"]', { timeout: 5000 });

    const input = page.getByLabel('Prevent-default only input');
    await input.focus();
    await page.keyboard.press('Escape');

    assert.equal(
      await page.locator('[data-testid="escape-count"]').textContent(),
      '1',
      'Child Escape handler must run'
    );
    assert.equal(
      await page.locator('[role="dialog"]').count(),
      1,
      'Modal must stay open when child calls e.preventDefault() without stopPropagation()'
    );
    assert.equal(
      await page.evaluate(() => window.__guardCloseCount),
      0,
      'onClose must not be called when Escape event is defaultPrevented'
    );

    // Moving focus to a neutral button and pressing Escape must still close the modal
    await page.getByRole('button', { name: 'Neutral button' }).focus();
    await page.keyboard.press('Escape');
    await page.waitForSelector('[data-testid="guard-modal-closed"]', { timeout: 5000 });
    assert.equal(
      await page.evaluate(() => window.__guardCloseCount),
      1,
      'onClose must be called when Escape is not defaultPrevented'
    );

    console.log('  [PASS] useModalFocusTrap e.defaultPrevented guard');
  } finally {
    await context.close();
  }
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

async function testIncomingTransferModalKeyboardFocusRing(browser, baseUrl) {
  console.log('Testing IncomingTransferModal inline input :focus-visible rings (light/dark, desktop/mobile)...');
  const configs = [
    { theme: 'light', viewport: { width: 1280, height: 900 }, label: 'light-desktop' },
    { theme: 'dark', viewport: { width: 1280, height: 900 }, label: 'dark-desktop' },
    { theme: 'light', viewport: { width: 390, height: 844 }, label: 'light-mobile' },
  ];

  for (const cfg of configs) {
    const context = await browser.newContext({ viewport: cfg.viewport, reducedMotion: 'reduce' });
    try {
      const page = await context.newPage();
      await page.goto(`${baseUrl}/incoming-transfer-escape.html?mode=incoming`);
      await page.waitForSelector('[role="dialog"]', { timeout: 5000 });

      if (cfg.theme === 'dark') {
        await page.evaluate(() => document.documentElement.classList.add('dark'));
      } else {
        await page.evaluate(() => document.documentElement.classList.remove('dark'));
      }

      const expectedFocusRing = await resolveCssColor(page, '--focus-ring');
      const expectedInputBorder = await resolveCssColor(page, '--input-border');

      // 1. Folder override input: compare blurred vs keyboard-focused (:focus-visible)
      const overrideBtn = page.getByRole('button', { name: 'Override folder' });
      await overrideBtn.click();
      const folderInput = page.getByLabel('Session destination folder override');
      await folderInput.waitFor({ state: 'visible' });

      // Ensure blurred state first (focus Reset button)
      const resetBtn = page.getByRole('button', { name: 'Reset' });
      await resetBtn.focus();
      const folderBlurred = await readFocusMetrics(folderInput);
      assert.equal(folderBlurred.isFocusVisible, false, `[${cfg.label}] folder input should not be :focus-visible when blurred`);
      assert.equal(folderBlurred.outlineStyle, 'none', `[${cfg.label}] blurred folder input should have outlineStyle none`);
      assert.equal(folderBlurred.borderTopColor, expectedInputBorder, `[${cfg.label}] blurred folder input should use resting --input-border`);

      // Keyboard-focus folder input via Shift+Tab from Apply button
      const applyBtn = page.getByRole('button', { name: 'Apply' });
      await applyBtn.focus();
      await page.keyboard.press('Shift+Tab');
      await page.waitForFunction(
        () => document.activeElement?.getAttribute('aria-label') === 'Session destination folder override'
      );

      const folderFocused = await readFocusMetrics(folderInput);
      assert.equal(folderFocused.isFocusVisible, true, `[${cfg.label}] folder input must match :focus-visible on keyboard Tab`);
      assert.equal(folderFocused.outlineStyle, 'solid', `[${cfg.label}] focused folder input must have solid outline`);
      assert.equal(folderFocused.outlineWidth, '2px', `[${cfg.label}] focused folder input must have 2px outlineWidth`);
      assert.equal(folderFocused.outlineColor, expectedFocusRing, `[${cfg.label}] focused folder input outlineColor must match --focus-ring`);
      assert.equal(folderFocused.borderTopColor, expectedFocusRing, `[${cfg.label}] focused folder input borderColor must match --focus-ring`);
      assert.notEqual(folderFocused.borderTopColor, folderBlurred.borderTopColor, `[${cfg.label}] folder input borderColor must change on focus`);
      assert.notEqual(folderFocused.boxShadow, 'none', `[${cfg.label}] focused folder input must render offset halo boxShadow`);
      assert.equal(folderFocused.clipped, false, `[${cfg.label}] folder input focus ring must not be clipped (ancestor: ${folderFocused.clippingAncestor})`);

      // 2. Inline file rename input: keep folder input visible (unfocused) while keyboard-focusing inline rename input
      const renameBtn = page.getByRole('button', { name: 'Rename proposal.pdf' });
      await renameBtn.focus();
      await page.keyboard.press('Enter');
      const renameInput = page.getByLabel('Edit filename for proposal.pdf');
      await renameInput.waitFor({ state: 'visible' });
      await page.waitForFunction(
        () => document.activeElement?.getAttribute('aria-label') === 'Edit filename for proposal.pdf'
      );

      const renameFocused = await readFocusMetrics(renameInput);
      assert.equal(renameFocused.isFocusVisible, true, `[${cfg.label}] inline rename input must match :focus-visible`);
      assert.equal(renameFocused.outlineStyle, 'solid', `[${cfg.label}] focused inline rename input must have solid outline`);
      assert.equal(renameFocused.outlineWidth, '2px', `[${cfg.label}] focused inline rename input must have 2px outlineWidth`);
      assert.equal(renameFocused.outlineColor, expectedFocusRing, `[${cfg.label}] focused inline rename input outlineColor must match --focus-ring`);
      assert.equal(renameFocused.borderTopColor, expectedFocusRing, `[${cfg.label}] focused inline rename input borderColor must match --focus-ring`);
      assert.notEqual(renameFocused.borderTopColor, expectedInputBorder, `[${cfg.label}] focused inline rename input borderColor must differ from resting --input-border`);
      assert.notEqual(renameFocused.boxShadow, 'none', `[${cfg.label}] focused inline rename input must render offset halo boxShadow`);
      assert.equal(renameFocused.clipped, false, `[${cfg.label}] inline rename input focus ring must not be clipped (ancestor: ${renameFocused.clippingAncestor})`);

      await maybeScreenshot(page, `incoming-modal-focus-ring-${cfg.label}.png`);
    } finally {
      await context.close();
    }
  }

  console.log('  [PASS] IncomingTransferModal inline input :focus-visible rings');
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
        name: 'airbridge-incoming-transfer-escape-harness',
        configureServer(devServer) {
          devServer.middlewares.use(async (req, res, next) => {
            if (req.url && req.url.split('?')[0] === '/incoming-transfer-escape.html') {
              const transformed = await devServer.transformIndexHtml(req.url, HARNESS_HTML);
              res.setHeader('Content-Type', 'text/html');
              res.end(transformed);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/@incoming-transfer-escape-harness') return '\0incoming-transfer-escape-harness';
          return null;
        },
        load(id) {
          if (id === '\0incoming-transfer-escape-harness') return HARNESS_ENTRY;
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
    await testIncomingTransferModalEscapeAndFocus(browser, baseUrl);
    await testIncomingTransferModalKeyboardFocusRing(browser, baseUrl);
    await testUseModalFocusTrapDefaultPreventedGuard(browser, baseUrl);
  } finally {
    await browser.close();
    await server.close();
  }

  console.log('\nAll IncomingTransferModal Escape and focus restoration tests passed.');
}

main().catch((err) => {
  console.error('IncomingTransferModal Escape test failed:', err);
  process.exit(1);
});
