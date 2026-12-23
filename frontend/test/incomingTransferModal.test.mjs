import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright';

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

      if (captureScreenshots) {
        await page.screenshot({ path: '/tmp/receive-modal-initial.png' });
      }

      // Backdrop click must NOT decline
      await page.mouse.click(12, 12);
      assert.deepEqual(JSON.parse(await page.getByTestId('responses-json').textContent()), []);

      // Stray Escape at modal level must NOT decline
      await page.keyboard.press('Escape');
      assert.deepEqual(JSON.parse(await page.getByTestId('responses-json').textContent()), []);

      // Folder override Escape cancels inline edit only
      await page.getByRole('button', { name: 'Override folder' }).click();
      const folderInput = page.getByLabel('Session destination folder override');
      await folderInput.fill('/tmp/cancelled-folder');
      await page.keyboard.press('Escape');
      await folderInput.waitFor({ state: 'hidden' });
      assert.deepEqual(JSON.parse(await page.getByTestId('responses-json').textContent()), []);

      // Inline filename rename Escape cancels inline edit only
      await page.getByRole('button', { name: 'Rename Design_Assets/hero.png' }).click();
      const renameInput = page.getByLabel('Edit filename for Design_Assets/hero.png');
      await renameInput.fill('Design_Assets/cancelled.png');
      await page.keyboard.press('Escape');
      await renameInput.waitFor({ state: 'hidden' });
      assert.deepEqual(JSON.parse(await page.getByTestId('responses-json').textContent()), []);

      // Inline rename commit triggers live collision preview and clears Conflict badge
      await page.getByRole('button', { name: 'Rename Design_Assets/hero.png' }).click();
      const renameInput2 = page.getByLabel('Edit filename for Design_Assets/hero.png');
      await renameInput2.fill('Design_Assets/hero_v2.png');
      await page.keyboard.press('Enter');
      await page.getByText('Conflict', { exact: true }).waitFor({ state: 'hidden' });
      assert.equal(await page.getByText('Conflict', { exact: true }).count(), 0);

      // Folder override to /all-conflicts surfaces 2 collisions
      await page.getByRole('button', { name: 'Override folder' }).click();
      const folderInput2 = page.getByLabel('Session destination folder override');
      await folderInput2.fill('/all-conflicts');
      await page.keyboard.press('Enter');
      await page.getByText('2 file name conflict(s) detected').waitFor({ state: 'visible' });
      assert.equal(await page.getByText('Conflict', { exact: true }).count(), 2);

      // Skipping all files disables Accept (0)
      const skipButtons = page.getByRole('button', { name: 'Skip' });
      assert.equal(await skipButtons.count(), 2);
      await skipButtons.nth(0).click();
      await skipButtons.nth(1).click();

      const acceptBtn = page.getByRole('button', { name: 'Accept (0)' });
      assert.equal(await acceptBtn.isDisabled(), true, 'Accept button must be disabled when acceptedCount === 0');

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
      const acceptEnabledBtn = page.getByRole('button', { name: 'Accept (2)' });
      assert.equal(await acceptEnabledBtn.isDisabled(), false, 'Accept button should re-enable after collisions clear');

      // Invalid folder override shows inline alert and keeps modal open
      await page.getByRole('button', { name: 'Override folder' }).click();
      await page.getByLabel('Session destination folder override').fill('/unwritable-folder');
      await page.keyboard.press('Enter');
      const alert = page.getByRole('alert');
      await alert.waitFor({ state: 'visible' });
      assert.match(await alert.textContent(), /Destination folder is not writable/);
      assert.deepEqual(JSON.parse(await page.getByTestId('responses-json').textContent()), []);

      await page.close();
      console.log('PASS: IncomingTransferModal Escape, backdrop, collision preview, stale guard, and 0-file disable');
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
