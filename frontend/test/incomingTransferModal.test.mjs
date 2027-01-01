import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright';
import { waitForActiveLiveRegion } from './liveRegionHelpers.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');

const HARNESS_HTML = `<!doctype html>
<html lang="en" class="dark">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>IncomingTransferModal Harness</title>
  </head>
  <body class="bg-[#0B0B0C] text-white">
    <div id="root"></div>
    <script type="module" src="/@incoming-transfer-modal-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { AccessibleModal } from '/src/components/AccessibleModal.tsx';
import { IncomingTransferModal } from '/src/components/IncomingTransferModal.tsx';

function EscapeGuardHarness() {
  const [open, setOpen] = useState(true);
  const [escapedInput, setEscapedInput] = useState(false);

  return React.createElement(
    'main',
    { className: 'min-h-screen p-8' },
    React.createElement('div', { 'data-testid': 'modal-state' }, open ? 'open' : 'closed'),
    React.createElement('div', { 'data-testid': 'input-escaped' }, escapedInput ? 'yes' : 'no'),
    React.createElement(
      AccessibleModal,
      {
        isOpen: open,
        onClose: () => setOpen(false),
        ariaLabel: 'Dismissible escape guard test modal',
      },
      React.createElement(
        'div',
        { className: 'p-6 space-y-4 bg-white dark:bg-[#141416] text-black dark:text-white rounded-xl' },
        React.createElement('input', {
          type: 'text',
          'aria-label': 'Child escape input',
          onKeyDown: (e) => {
            if (e.key === 'Escape') {
              e.preventDefault();
              setEscapedInput(true);
            }
          },
        }),
        React.createElement('button', { type: 'button' }, 'Focusable button')
      )
    )
  );
}

function IncomingModalHarness() {
  const params = new URLSearchParams(window.location.search);
  const queueCount = Number(params.get('queueCount') || '3');
  const [responses, setResponses] = useState([]);
  const [previewCalls, setPreviewCalls] = useState([]);

  const session = {
    sessionId: 'sess-review-1',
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

  const handlePreview = async (sessionId, payload) => {
    setPreviewCalls((prev) => [...prev, { sessionId, payload }]);
    const override = payload.destinationOverride || '';
    const renames = payload.renames || {};

    if (override === '/slow-override') {
      await new Promise((r) => setTimeout(r, 180));
      return {
        ok: true,
        destinationDisplay: '/slow-override',
        collisionCount: 2,
        files: session.files.map((f) => ({ ...f, hasCollision: true })),
      };
    }

    if (override === '/fast-override') {
      await new Promise((r) => setTimeout(r, 20));
      return {
        ok: true,
        destinationDisplay: '/fast-override',
        collisionCount: 0,
        files: session.files.map((f) => ({ ...f, hasCollision: false })),
      };
    }

    if (override === '/unwritable-folder') {
      return {
        ok: false,
        error: 'Destination folder is not writable',
      };
    }

    if (override === '/all-conflicts') {
      return {
        ok: true,
        destinationDisplay: '/all-conflicts',
        collisionCount: 2,
        files: session.files.map((f) => ({ ...f, hasCollision: true })),
      };
    }

    const updatedFiles = session.files.map((f) => {
      const effective = renames[f.relativePath] || f.relativePath;
      const hasCollision = effective === 'Design_Assets/hero.png' && !override;
      return { ...f, hasCollision };
    });
    const collisionCount = updatedFiles.filter((f) => f.hasCollision).length;
    return {
      ok: true,
      destinationDisplay: override || session.defaultDestinationDisplay,
      collisionCount,
      files: updatedFiles,
    };
  };

  const handleRespond = async (sessionId, decision) => {
    setResponses((prev) => [...prev, { sessionId, decision }]);
    return { ok: true, status: decision.approved ? 'approved' : 'declined' };
  };

  return React.createElement(
    'main',
    { className: 'min-h-screen p-6' },
    React.createElement('div', { 'data-testid': 'responses-json', className: 'sr-only' }, JSON.stringify(responses)),
    React.createElement('div', { 'data-testid': 'previews-json', className: 'sr-only' }, JSON.stringify(previewCalls)),
    React.createElement(IncomingTransferModal, {
      session,
      queueCount,
      onPreview: handlePreview,
      onRespond: handleRespond,
    })
  );
}

function App() {
  const params = new URLSearchParams(window.location.search);
  const mode = params.get('mode') || 'incoming';
  return mode === 'escape-guard'
    ? React.createElement(EscapeGuardHarness)
    : React.createElement(IncomingModalHarness);
}

createRoot(document.getElementById('root')).render(
  React.createElement(LazyMotion, { features: domAnimation, strict: true }, React.createElement(App))
);
`;

function createHarnessPlugin() {
  return {
    name: 'incoming-transfer-modal-harness',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const reqPath = (req.url || '').split('?')[0];
        if (reqPath === '/__incoming_modal_harness') {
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
      if (id === '/@incoming-transfer-modal-harness') {
        return '\0incoming-transfer-modal-harness';
      }
      return null;
    },
    load(id) {
      if (id === '\0incoming-transfer-modal-harness') {
        return HARNESS_ENTRY;
      }
      return null;
    },
  };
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

  const defaultExec = chromium.executablePath();
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
    ? process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
    : fs.existsSync(defaultExec)
      ? undefined
      : fs.existsSync('/usr/bin/google-chrome')
        ? '/usr/bin/google-chrome'
        : undefined;
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath, args: ['--no-sandbox'] } : {}),
  });
  const captureScreenshots = process.env.CAPTURE_SCREENSHOTS === '1';

  try {
    // 1. Verify useModalFocusTrap respects consumed Escape (e.defaultPrevented)
    {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await page.goto(`${baseUrl}/__incoming_modal_harness?mode=escape-guard`, { waitUntil: 'networkidle' });

      const input = page.getByLabel('Child escape input');
      await input.focus();
      await page.keyboard.press('Escape');

      assert.equal(await page.getByTestId('input-escaped').textContent(), 'yes');
      assert.equal(await page.getByTestId('modal-state').textContent(), 'open', 'Consumed Escape must not close modal');

      // Pressing Escape on a non-consuming button still closes the dismissible modal
      await page.getByRole('button', { name: 'Focusable button' }).focus();
      await page.keyboard.press('Escape');
      assert.equal(await page.getByTestId('modal-state').textContent(), 'closed', 'Unconsumed Escape should close dismissible modal');
      await page.close();
      console.log('PASS: useModalFocusTrap respects consumed Escape events');
    }

    // 2. Verify IncomingTransferModal Escape safety, backdrop safety, queue badge, live collision preview, and 0-file disable
    {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await page.goto(`${baseUrl}/__incoming_modal_harness?mode=incoming&queueCount=3`, { waitUntil: 'networkidle' });

      // Header close button and queue badge (sr-only accessible text + aria-hidden visual count)
      await page.getByRole('button', { name: 'Close' }).waitFor({ state: 'visible' });
      const queueBadgeSrOnly = page.locator('[role="dialog"] .sr-only', {
        hasText: '3 transfers queued for review',
      });
      assert.equal(await queueBadgeSrOnly.count(), 1);
      const queueBadgeVisual = queueBadgeSrOnly.locator('..').locator('span[aria-hidden="true"]');
      assert.equal((await queueBadgeVisual.textContent()).trim(), '1 / 3');

      // Initial focus lands on the Accept button with keycap hints and unchanged accessible names
      const initialAcceptBtn = page.getByRole('button', { name: 'Accept (2)', exact: true });
      const initialDeclineBtn = page.getByRole('button', { name: 'Decline', exact: true });
      assert.equal(await initialAcceptBtn.getAttribute('aria-keyshortcuts'), 'Enter');
      assert.equal(await initialDeclineBtn.getAttribute('aria-keyshortcuts'), 'Escape');
      assert.equal(
        (await initialAcceptBtn.locator('kbd[aria-hidden="true"]').textContent()).trim(),
        'Enter'
      );
      assert.equal(
        (await initialDeclineBtn.locator('kbd[aria-hidden="true"]').textContent()).trim(),
        'Esc'
      );
      await page.waitForFunction(
        () => document.activeElement?.getAttribute('aria-keyshortcuts') === 'Enter'
      );

      if (captureScreenshots) {
        await page.screenshot({ path: '/tmp/receive-modal-initial.png' });
      }

      // Backdrop click must NOT decline
      await page.mouse.click(12, 12);
      assert.deepEqual(JSON.parse(await page.getByTestId('responses-json').textContent()), []);

      // Focused non-Accept button (Override folder) preserves Enter behavior instead of accepting
      const overrideBtn = page.getByRole('button', { name: 'Override folder' });
      await overrideBtn.focus();
      await page.keyboard.press('Enter');
      const folderInput = page.getByLabel('Session destination folder override');
      await folderInput.waitFor({ state: 'visible' });
      assert.deepEqual(JSON.parse(await page.getByTestId('responses-json').textContent()), []);

      // Folder override Escape cancels inline edit only (must not decline modal)
      await folderInput.fill('/tmp/cancelled-folder');
      await page.keyboard.press('Escape');
      await folderInput.waitFor({ state: 'hidden' });
      assert.deepEqual(JSON.parse(await page.getByTestId('responses-json').textContent()), []);

      // Focused non-Accept button (Rename) preserves Enter behavior instead of accepting
      const renameBtn = page.getByRole('button', { name: 'Rename Design_Assets/hero.png' });
      await renameBtn.focus();
      await page.keyboard.press('Enter');
      const renameInput = page.getByLabel('Edit filename for Design_Assets/hero.png');
      await renameInput.waitFor({ state: 'visible' });
      assert.deepEqual(JSON.parse(await page.getByTestId('responses-json').textContent()), []);

      // Inline filename rename Escape cancels inline edit only (must not decline modal)
      await renameInput.fill('Design_Assets/cancelled.png');
      await page.keyboard.press('Escape');
      await renameInput.waitFor({ state: 'hidden' });
      assert.deepEqual(JSON.parse(await page.getByTestId('responses-json').textContent()), []);

      // Inline rename commit triggers live collision preview and clears Conflict badge (must not accept modal)
      await page.getByRole('button', { name: 'Rename Design_Assets/hero.png' }).click();
      const renameInput2 = page.getByLabel('Edit filename for Design_Assets/hero.png');
      await renameInput2.fill('Design_Assets/hero_v2.png');
      await page.keyboard.press('Enter');
      await page.getByText('Conflict', { exact: true }).waitFor({ state: 'hidden' });
      assert.equal(await page.getByText('Conflict', { exact: true }).count(), 0);
      assert.deepEqual(JSON.parse(await page.getByTestId('responses-json').textContent()), []);

      // Folder override to /all-conflicts surfaces 2 collisions
      await page.getByRole('button', { name: 'Override folder' }).click();
      const folderInput2 = page.getByLabel('Session destination folder override');
      await folderInput2.fill('/all-conflicts');
      await page.keyboard.press('Enter');
      await page.getByText('2 file name conflict(s) detected').waitFor({ state: 'visible' });
      assert.equal(await page.getByText('Conflict', { exact: true }).count(), 2);

      // Focused Skip buttons preserve Enter behavior and skipping all files disables Accept (0)
      const skipButtons = page
        .getByRole('region', { name: 'Incoming transfer files' })
        .getByRole('button', { name: 'Skip' });
      assert.equal(await skipButtons.count(), 2);
      await skipButtons.nth(0).focus();
      await page.keyboard.press('Enter');
      await skipButtons.nth(1).focus();
      await page.keyboard.press('Enter');

      const acceptBtn = page.getByRole('button', { name: 'Accept (0)', exact: true });
      assert.equal(await acceptBtn.isDisabled(), true, 'Accept button must be disabled when acceptedCount === 0');

      // Pressing Enter when acceptedCount === 0 must be ignored
      await page.locator('[role="region"]').focus();
      await page.keyboard.press('Enter');
      assert.deepEqual(
        JSON.parse(await page.getByTestId('responses-json').textContent()),
        [],
        'Enter must not accept when acceptedCount === 0'
      );

      if (captureScreenshots) {
        await page.waitForTimeout(250);
        await page.screenshot({ path: '/tmp/receive-modal-zero-files.png' });
      }

      // Stale response guard: trigger /slow-override then immediately /fast-override
      await page.getByRole('button', { name: 'Override folder' }).click();
      await page.getByLabel('Session destination folder override').fill('/slow-override');
      await page.keyboard.press('Enter');

      await page.getByRole('button', { name: 'Override folder' }).click();
      await page.getByLabel('Session destination folder override').fill('/fast-override');
      await page.keyboard.press('Enter');

      // Wait longer than slow-override (180ms) to ensure stale response was discarded
      await page.waitForTimeout(300);
      assert.equal(await page.getByText('Conflict', { exact: true }).count(), 0);
      assert.equal(await page.getByText('file name conflict(s) detected').count(), 0);
      const acceptEnabledBtn = page.getByRole('button', { name: 'Accept (2)', exact: true });
      assert.equal(await acceptEnabledBtn.isDisabled(), false, 'Accept button should re-enable after collisions clear');

      // Invalid folder override shows inline alert and keeps modal open
      await page.getByRole('button', { name: 'Override folder' }).click();
      await page.getByLabel('Session destination folder override').fill('/unwritable-folder');
      await page.keyboard.press('Enter');
      const alert = page.getByRole('alert');
      await waitForActiveLiveRegion(alert);
      assert.match(await alert.textContent(), /Destination folder is not writable/);
      assert.deepEqual(JSON.parse(await page.getByTestId('responses-json').textContent()), []);

      await page.close();
      console.log('PASS: IncomingTransferModal backdrop, inline edit protection, collision preview, stale guard, and 0-file disable');
    }

    // 3. Verify IncomingTransferModal modal-level Enter accept, Escape decline, and Decline button Enter preservation
    {
      // 3a. Enter on open accepts immediately (initialFocusRef is on Accept, not Close)
      const acceptPage = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await acceptPage.goto(`${baseUrl}/__incoming_modal_harness?mode=incoming`, { waitUntil: 'networkidle' });
      await acceptPage.waitForFunction(
        () => document.activeElement?.getAttribute('aria-keyshortcuts') === 'Enter'
      );
      await acceptPage.keyboard.press('Enter');
      await acceptPage.waitForFunction(
        () => JSON.parse(document.querySelector('[data-testid="responses-json"]')?.textContent || '[]').length === 1
      );
      const acceptResponses = JSON.parse(await acceptPage.getByTestId('responses-json').textContent());
      assert.equal(acceptResponses.length, 1);
      assert.equal(acceptResponses[0].decision.approved, true, 'Enter on open must accept transfer');
      await acceptPage.close();

      // 3b. Escape at modal level with no inline edit declines
      const escPage = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await escPage.goto(`${baseUrl}/__incoming_modal_harness?mode=incoming`, { waitUntil: 'networkidle' });
      await escPage.waitForSelector('[role="dialog"]', { state: 'visible' });
      await escPage.keyboard.press('Escape');
      await escPage.waitForFunction(
        () => JSON.parse(document.querySelector('[data-testid="responses-json"]')?.textContent || '[]').length === 1
      );
      const escResponses = JSON.parse(await escPage.getByTestId('responses-json').textContent());
      assert.equal(escResponses.length, 1);
      assert.equal(escResponses[0].decision.approved, false, 'Modal-level Escape must decline transfer');
      await escPage.close();

      // 3c. Enter while focused on Decline activates Decline instead of Accept
      const declineFocusPage = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await declineFocusPage.goto(`${baseUrl}/__incoming_modal_harness?mode=incoming`, { waitUntil: 'networkidle' });
      await declineFocusPage.getByRole('button', { name: 'Decline', exact: true }).focus();
      await declineFocusPage.keyboard.press('Enter');
      await declineFocusPage.waitForFunction(
        () => JSON.parse(document.querySelector('[data-testid="responses-json"]')?.textContent || '[]').length === 1
      );
      const declineResponses = JSON.parse(await declineFocusPage.getByTestId('responses-json').textContent());
      assert.equal(declineResponses.length, 1);
      assert.equal(declineResponses[0].decision.approved, false, 'Enter on focused Decline must decline, not accept');
      await declineFocusPage.close();

      console.log('PASS: IncomingTransferModal Enter accept, Escape decline, and focused Decline preservation');
    }

    // 4. Verify batch Quick Actions (Counter, Random, invalid prefix, Reset all) and bulk conflict controls
    {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await page.goto(`${baseUrl}/__incoming_modal_harness?mode=incoming&queueCount=2`, { waitUntil: 'networkidle' });

      const filesRegion = page.getByRole('region', { name: 'Incoming transfer files' });
      const quickActionsBtn = page.getByRole('button', { name: 'Quick actions' });
      const resetAllBtn = page.getByRole('button', { name: 'Reset all' });

      assert.equal(await resetAllBtn.count(), 0, 'Reset all button should be hidden before any renames');

      // Start an inline edit and ensure opening Quick actions cancels it cleanly without committing
      await page.getByRole('button', { name: 'Rename Q4_Roadmap.pdf' }).click();
      const inlineInput = page.getByLabel('Edit filename for Q4_Roadmap.pdf');
      await inlineInput.waitFor({ state: 'visible' });
      await inlineInput.fill('stale-draft.pdf');

      await quickActionsBtn.click();
      await inlineInput.waitFor({ state: 'detached' });
      assert.equal(await page.getByText('stale-draft.pdf').count(), 0, 'Stale inline draft must not commit');

      const popover = page.getByRole('dialog', { name: 'Quick actions' });
      await popover.waitFor({ state: 'visible' });

      // Invalid prefix disables Apply rename and shows alert
      const prefixInput = popover.getByLabel('Prefix (optional)');
      const applyRenameBtn = popover.getByRole('button', { name: 'Apply rename' });
      await prefixInput.fill('bad/prefix');
      assert.equal(await applyRenameBtn.isDisabled(), true, 'Apply must be disabled for path separator in prefix');
      await prefixInput.fill('.hidden');
      assert.equal(await applyRenameBtn.isDisabled(), true, 'Apply must be disabled for leading dot in prefix');

      // Valid Counter rename with prefix, zero-pad, and alphabetical sort
      await prefixInput.fill('shot_');
      assert.equal(await applyRenameBtn.isDisabled(), false, 'Apply must re-enable for valid prefix');
      await popover.getByLabel('Sort alphabetically').check();

      if (captureScreenshots) {
        await page.screenshot({ path: '/tmp/receive-modal-quick-actions-popover.png' });
      }

      await applyRenameBtn.click();
      await popover.waitFor({ state: 'hidden' });

      // Collision clears immediately via runCollisionPreview and Reset all appears
      await page.getByText('Conflict', { exact: true }).waitFor({ state: 'hidden' });
      assert.equal(await filesRegion.getByText('Design_Assets/shot_01.png', { exact: true }).count(), 1);
      assert.equal(await filesRegion.getByText('shot_02.pdf', { exact: true }).count(), 1);
      assert.equal(await resetAllBtn.count(), 1);

      const previewsAfterCounter = JSON.parse(await page.getByTestId('previews-json').textContent());
      assert.deepEqual(previewsAfterCounter.at(-1).payload.renames, {
        'Design_Assets/hero.png': 'Design_Assets/shot_01.png',
        'Q4_Roadmap.pdf': 'shot_02.pdf',
      });

      // Reset all clears renames and refreshes collision preview
      await resetAllBtn.click();
      await page.getByText('Conflict', { exact: true }).waitFor({ state: 'visible' });
      assert.equal(await filesRegion.getByText('Design_Assets/hero.png', { exact: true }).count(), 1);
      assert.equal(await filesRegion.getByText('Q4_Roadmap.pdf', { exact: true }).count(), 1);
      assert.equal(await resetAllBtn.count(), 0);

      const previewsAfterReset = JSON.parse(await page.getByTestId('previews-json').textContent());
      assert.deepEqual(previewsAfterReset.at(-1).payload.renames, {});

      // Random rename preserves folder and extensions and clears collision
      await quickActionsBtn.click();
      await popover.waitFor({ state: 'visible' });
      await popover.getByRole('tab', { name: 'Random' }).click();
      await popover.getByRole('button', { name: 'Apply rename' }).click();
      await popover.waitFor({ state: 'hidden' });
      await page.getByText('Conflict', { exact: true }).waitFor({ state: 'hidden' });

      const previewsAfterRandom = JSON.parse(await page.getByTestId('previews-json').textContent());
      const randomRenames = previewsAfterRandom.at(-1).payload.renames;
      assert.match(randomRenames['Design_Assets/hero.png'], /^Design_Assets\/[a-zA-Z0-9_-]+\.png$/);
      assert.match(randomRenames['Q4_Roadmap.pdf'], /^[a-zA-Z0-9_-]+\.pdf$/);

      // Reset and trigger /all-conflicts to verify bulk conflict controls
      await resetAllBtn.click();
      await page.getByRole('button', { name: 'Override folder' }).click();
      await page.getByLabel('Session destination folder override').fill('/all-conflicts');
      await page.keyboard.press('Enter');
      await page.getByText('2 file name conflict(s) detected').waitFor({ state: 'visible' });

      const bulkGroup = page.getByRole('group', { name: 'Apply to all conflicts' });
      await bulkGroup.waitFor({ state: 'visible' });

      if (captureScreenshots) {
        await page.screenshot({ path: '/tmp/receive-modal-bulk-conflicts.png' });
      }

      // Bulk Skip disables Accept (0) and marks all row Skip buttons pressed
      await bulkGroup.getByRole('button', { name: 'Skip' }).click();
      assert.equal(await page.getByRole('button', { name: 'Accept (0)', exact: true }).isDisabled(), true);
      const rowSkipButtons = filesRegion.getByRole('button', { name: 'Skip' });
      assert.equal(await rowSkipButtons.nth(0).getAttribute('aria-pressed'), 'true');
      assert.equal(await rowSkipButtons.nth(1).getAttribute('aria-pressed'), 'true');

      // Bulk Replace re-enables Accept (2) and marks all row Replace buttons pressed
      await bulkGroup.getByRole('button', { name: 'Replace' }).click();
      assert.equal(await page.getByRole('button', { name: 'Accept (2)', exact: true }).isDisabled(), false);
      const rowReplaceButtons = filesRegion.getByRole('button', { name: 'Replace' });
      assert.equal(await rowReplaceButtons.nth(0).getAttribute('aria-pressed'), 'true');
      assert.equal(await rowReplaceButtons.nth(1).getAttribute('aria-pressed'), 'true');

      // Bulk Keep Both marks all row Keep Both buttons pressed
      await bulkGroup.getByRole('button', { name: 'Keep Both' }).click();
      const rowKeepBothButtons = filesRegion.getByRole('button', { name: 'Keep Both' });
      assert.equal(await rowKeepBothButtons.nth(0).getAttribute('aria-pressed'), 'true');
      assert.equal(await rowKeepBothButtons.nth(1).getAttribute('aria-pressed'), 'true');

      await page.close();
      console.log('PASS: IncomingTransferModal batch Quick Actions, Reset all, and bulk conflict controls');
    }
  } finally {
    await browser.close();
    await viteServer.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
