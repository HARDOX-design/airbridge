import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright';
import AxeBuilder from '@axe-core/playwright';
import { waitForActiveLiveRegion } from './liveRegionHelpers.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');
const SCREENSHOT_DIR = process.env.DIRECT_DROP_A11Y_SCREENSHOT_DIR || '';

const HARNESS_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>AirBridge DirectDropManager A11y Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@direct-drop-a11y-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { I18nProvider } from '/src/i18n/index.ts';
import { loadLocaleCatalog } from '/src/i18n/locale.ts';
import { LiveAnnouncerProvider } from '/src/components/LiveAnnouncer.tsx';
import { AccessibleModal } from '/src/components/AccessibleModal.tsx';
import { DirectDropManager } from '/src/components/DirectDropManager.tsx';
import { setAutoAcceptPeer } from '/src/utils/directPrefs.ts';

window.__setAutoAcceptPeer = setAutoAcceptPeer;
window.__dispatchDirectEvent = (detail) => {
  window.dispatchEvent(new CustomEvent('airbridge_direct_event', { detail }));
};
try {
  Object.defineProperty(window, 'showDirectoryPicker', {
    value: undefined,
    configurable: true,
    writable: true,
  });
} catch {}
// The a11y harness drives Direct Pipe UI states with synthetic SSE events
// (direct_pipe_progress / direct_pipe_done) and empty /api/direct-pipe/ route mocks,
// so simulate unavailable persistent staging headroom to keep native SSE-driven mode active.
try {
  if (navigator.storage) {
    Object.defineProperty(navigator.storage, 'estimate', {
      value: async () => ({ quota: 1024 * 1024, usage: 1024 * 1024 }),
      configurable: true,
      writable: true,
    });
  }
} catch {}

function DirectDropA11yHarness() {
  const [pendingSend, setPendingSend] = React.useState(null);
  const [composerRequest, setComposerRequest] = React.useState(null);
  const [guardModalOpen, setGuardModalOpen] = React.useState(false);
  const [showRemovableBtn, setShowRemovableBtn] = React.useState(true);
  const [disableableDisabled, setDisableableDisabled] = React.useState(false);
  const [guardTick, setGuardTick] = React.useState(0);
  const [childModalOpen, setChildModalOpen] = React.useState(false);
  const nonceRef = React.useRef(1);

  React.useEffect(() => {
    window.__sentSignals = [];
    window.__toasts = [];
    window.__startPendingSend = (peerId, peerName, fileSpecs) => {
      const files = fileSpecs.map((spec) => new File([new Uint8Array(spec.size)], spec.name, { type: spec.type || 'application/octet-stream' }));
      nonceRef.current += 1;
      setPendingSend({ peerId, peerName, files, nonce: nonceRef.current });
    };
    window.__openComposer = (peerId, peerName, fileSpecs) => {
      const items = fileSpecs.map((spec) => ({
        file: new File([new Uint8Array(spec.size)], spec.name, { type: spec.type || 'application/octet-stream' }),
        relativePath: spec.relativePath || spec.name,
      }));
      nonceRef.current += 1;
      setComposerRequest({ peerId, peerName, items, nonce: nonceRef.current });
    };
    window.__openGuardModal = () => {
      setShowRemovableBtn(true);
      setDisableableDisabled(false);
      setChildModalOpen(false);
      setGuardModalOpen(true);
    };
    window.__closeGuardModal = () => {
      setChildModalOpen(false);
      setGuardModalOpen(false);
    };
    window.__mutateGuardModal = () => {
      setGuardTick((n) => n + 1);
    };
    window.__setChildGuardModal = (open) => {
      setChildModalOpen(Boolean(open));
    };
  }, []);

  return React.createElement(
    React.StrictMode,
    null,
    React.createElement(
      LiveAnnouncerProvider,
      null,
      React.createElement(
        LazyMotion,
        { features: domAnimation, strict: true },
        React.createElement(
          'main',
          {
            className: 'min-h-screen p-6',
            style: { background: 'var(--surface)', color: 'var(--text-primary)' },
          },
          React.createElement('h1', { className: 'sr-only' }, 'Direct Drop Accessibility Harness'),
          React.createElement(DirectDropManager, {
            myDeviceName: 'Test MacBook',
            httpPort: null,
            sendDirectSignal: (targetId, signal) => {
              window.__sentSignals.push({ targetId, signal });
              return true;
            },
            pendingSend,
            onClearPendingSend: () => setPendingSend(null),
            composerRequest,
            onClearComposerRequest: () => setComposerRequest(null),
            showToast: (msg, type) => {
              window.__toasts.push({ msg, type });
            },
          }),
          React.createElement(
            AccessibleModal,
            {
              isOpen: guardModalOpen,
              onClose: () => setGuardModalOpen(false),
              ariaLabel: 'Focus Guard Test Modal',
              className: 'max-w-sm w-full p-4',
            },
            React.createElement('p', { 'data-testid': 'guard-tick' }, 'Tick ' + guardTick),
            React.createElement(
              'button',
              { type: 'button', 'data-testid': 'guard-first-btn' },
              'First Action'
            ),
            showRemovableBtn
              ? React.createElement(
                  'button',
                  {
                    type: 'button',
                    'data-testid': 'guard-removable-btn',
                    onClick: () => setShowRemovableBtn(false),
                  },
                  'Remove Self'
                )
              : null,
            React.createElement(
              'button',
              {
                type: 'button',
                'data-testid': 'guard-disableable-btn',
                disabled: disableableDisabled,
                onClick: () => setDisableableDisabled(true),
              },
              'Disable Self'
            )
          ),
          React.createElement(
            AccessibleModal,
            {
              isOpen: childModalOpen,
              onClose: () => setChildModalOpen(false),
              ariaLabel: 'Nested Child Modal',
              className: 'max-w-xs w-full p-4',
            },
            React.createElement(
              'button',
              { type: 'button', 'data-testid': 'child-modal-btn' },
              'Child Action'
            )
          )
        )
      )
    )
  );
}

const requestedLocale = new URLSearchParams(window.location.search).get('locale') || 'en';
if (requestedLocale !== 'en') {
  try {
    localStorage.setItem('airbridge_ui_prefs', JSON.stringify({ language: requestedLocale }));
  } catch {}
}

loadLocaleCatalog(requestedLocale).then(() => {
  createRoot(document.getElementById('root')).render(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(DirectDropA11yHarness)
    )
  );
});
`;

async function startHarnessServer() {
  const server = await createServer({
    root: frontendRoot,
    logLevel: 'error',
    server: { port: 0, host: '127.0.0.1' },
    plugins: [
      {
        name: 'direct-drop-a11y-harness',
        resolveId(id) {
          if (id === '/@direct-drop-a11y-harness') return '\0direct-drop-a11y-harness';
          return null;
        },
        load(id) {
          if (id === '\0direct-drop-a11y-harness') return HARNESS_ENTRY;
          return null;
        },
        configureServer(viteServer) {
          viteServer.middlewares.use(async (req, res, next) => {
            if (req.url?.startsWith('/direct-drop-a11y.html')) {
              const html = await viteServer.transformIndexHtml(req.url, HARNESS_HTML);
              res.setHeader('Content-Type', 'text/html');
              res.end(html);
              return;
            }
            if (req.url?.startsWith('/api/direct-pipe/')) {
              res.statusCode = 200;
              res.setHeader('Content-Type', 'application/octet-stream');
              res.end('');
              return;
            }
            next();
          });
        },
      },
    ],
  });
  await server.listen();
  const addr = server.httpServer.address();
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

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
  for (const candidate of ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

async function maybeScreenshot(page, filename) {
  if (!SCREENSHOT_DIR) return;
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, filename) });
}

async function assertZeroAxeViolations(page, label) {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  assert.deepEqual(
    results.violations,
    [],
    `Expected 0 axe violations for ${label}, found:\n${JSON.stringify(results.violations, null, 2)}`
  );
}

async function runThemeSuite(browser, baseUrl, theme) {
  console.log(`Testing DirectDropManager accessibility in ${theme} theme...`);
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
    acceptDownloads: false,
  });

  try {
    const page = await context.newPage();

    // Prevent native anchor downloads from navigating or failing in headless harness
    await page.route('**/api/direct-pipe/**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/octet-stream', body: '' });
    });

    await page.goto(`${baseUrl}/direct-drop-a11y.html`);
    await page.waitForFunction(() => typeof window.__dispatchDirectEvent === 'function');

    await page.evaluate((isDark) => {
      document.documentElement.classList.toggle('dark', isDark);
      localStorage.clear();
    }, theme === 'dark');

    // 1. Incoming state
    await page.evaluate(() => {
      window.__dispatchDirectEvent({
        type: 'direct_pipe_offer',
        offer: {
          pipeId: 'pipe-incoming-1',
          senderId: 'peer-alice',
          senderName: 'Alice MacBook',
          targetId: 'peer-local',
          filename: 'quarterly-report.pdf',
          size: 10 * 1024 * 1024,
          contentType: 'application/pdf',
          expiresAt: Date.now() + 60000,
        },
      });
    });

    const dialog = page.locator('[role="dialog"]');
    await dialog.waitFor({ state: 'visible', timeout: 5000 });

    const statusRegion = dialog.locator('[data-testid="direct-drop-status"]');
    const errorRegion = dialog.locator('[data-testid="direct-drop-error"]');

    // Colocated status live region is mounted with role="status" aria-live="polite"
    await waitForActiveLiveRegion(statusRegion, { expectedText: 'Live Relay (no disk)' });
    assert.equal(await statusRegion.getAttribute('role'), 'status');
    assert.equal(await statusRegion.getAttribute('aria-live'), 'polite');
    assert.equal(await statusRegion.getAttribute('aria-atomic'), 'true');

    // Error alert region is persistently mounted BEFORE any error appears, hidden via sr-only
    assert.equal(await errorRegion.count(), 1, 'Assertive error region must be pre-mounted');
    assert.equal(await errorRegion.getAttribute('role'), 'alert');
    assert.equal(await errorRegion.getAttribute('aria-live'), 'assertive');
    assert.equal(await errorRegion.getAttribute('aria-atomic'), 'true');
    assert.equal(
      await errorRegion.evaluate((el) => el.classList.contains('sr-only') && (el.textContent || '').trim() === ''),
      true,
      'Idle error region must be sr-only and empty'
    );

    await assertZeroAxeViolations(page, `${theme}/incoming`);
    await maybeScreenshot(page, `direct-drop-${theme}-incoming.png`);

    // 2. Accept with "Always accept" checked -> transitions to transferring + autoAccepted
    const alwaysAcceptCheckbox = dialog.locator('input[type="checkbox"]');
    await alwaysAcceptCheckbox.check();
    await dialog.getByRole('button', { name: 'Accept' }).click();

    await waitForActiveLiveRegion(statusRegion, { expectedText: 'Live Relay (native speed)' });

    // Send progress tick (42%)
    await page.evaluate(() => {
      window.__dispatchDirectEvent({
        type: 'direct_pipe_progress',
        pipeId: 'pipe-incoming-1',
        transferred: 4_404_019,
        total: 10 * 1024 * 1024,
        speedBps: 12 * 1024 * 1024,
        etaSecs: 5,
      });
    });

    const progressbar = dialog.locator('[role="progressbar"]');
    await progressbar.waitFor({ state: 'visible' });
    await page.waitForFunction(
      () => document.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow') === '42',
      undefined,
      { timeout: 5000 }
    );
    assert.equal(await progressbar.getAttribute('aria-valuemin'), '0');
    assert.equal(await progressbar.getAttribute('aria-valuemax'), '100');
    assert.equal(await progressbar.getAttribute('aria-valuenow'), '42');
    assert.equal(await progressbar.getAttribute('aria-valuetext'), '42%');
    const pbLabel = await progressbar.getAttribute('aria-label');
    assert.ok(pbLabel && pbLabel.includes('quarterly-report.pdf'), `Progressbar label "${pbLabel}" must include filename`);

    // Verify high-frequency byte/speed/ETA counters are NOT inside any live region
    const countersInLiveRegion = await dialog.evaluate((root) => {
      const paragraphs = Array.from(root.querySelectorAll('p'));
      const counterParagraphs = paragraphs.filter((p) => /MB\/s|42%/.test(p.textContent || ''));
      return counterParagraphs.some((p) => Boolean(p.closest('[aria-live], [role="status"], [role="alert"]')));
    });
    assert.equal(countersInLiveRegion, false, 'High-frequency byte/speed/ETA counters must stay outside live regions');

    // Verify Stop auto-accepting button meets WCAG 2.2 SC 2.5.8 (>= 24x24 CSS px)
    const stopAutoAcceptBtn = dialog.getByRole('button', { name: /Stop auto-accepting from Alice MacBook/i });
    await stopAutoAcceptBtn.waitFor({ state: 'visible' });
    const btnBox = await stopAutoAcceptBtn.boundingBox();
    assert.ok(btnBox, 'Stop auto-accepting button must have a bounding box');
    assert.ok(
      btnBox.height >= 24 && btnBox.width >= 24,
      `Stop auto-accepting button must be at least 24x24 CSS px, got ${btnBox.width}x${btnBox.height}`
    );

    await assertZeroAxeViolations(page, `${theme}/transferring-auto-accepted`);
    await maybeScreenshot(page, `direct-drop-${theme}-transferring.png`);

    // 3. Done state
    await page.evaluate(() => {
      window.__dispatchDirectEvent({
        type: 'direct_pipe_done',
        pipeId: 'pipe-incoming-1',
        transferred: 10 * 1024 * 1024,
        total: 10 * 1024 * 1024,
        speedBps: 15 * 1024 * 1024,
      });
    });

    await waitForActiveLiveRegion(statusRegion, { expectedText: 'Complete' });
    assert.equal(await progressbar.getAttribute('aria-valuenow'), '100');
    assert.equal(await progressbar.getAttribute('aria-valuetext'), 'Complete, 100%');

    await assertZeroAxeViolations(page, `${theme}/done`);
    await maybeScreenshot(page, `direct-drop-${theme}-done.png`);

    // 4. Error state (assertive live region announces error with var(--danger) contrast)
    // Start a fresh active transfer (peer-alice is trusted, so it auto-accepts into transferring_pipe)
    // because completed is a terminal state and ignores late direct_pipe_error events.
    await page.evaluate(() => {
      window.__dispatchDirectEvent({
        type: 'direct_pipe_offer',
        offer: {
          pipeId: 'pipe-error-1',
          senderId: 'peer-alice',
          senderName: 'Alice MacBook',
          targetId: 'peer-local',
          filename: 'quarterly-report.pdf',
          size: 10 * 1024 * 1024,
          contentType: 'application/pdf',
          expiresAt: Date.now() + 60000,
        },
      });
    });
    await waitForActiveLiveRegion(statusRegion, { expectedText: 'Live Relay (native speed)' });

    await page.evaluate(() => {
      window.__dispatchDirectEvent({
        type: 'direct_pipe_error',
        pipeId: 'pipe-error-1',
        error: 'Connection interrupted by peer',
      });
    });

    await waitForActiveLiveRegion(statusRegion, { expectedText: 'Failed' });
    await waitForActiveLiveRegion(errorRegion, { expectedText: 'Connection interrupted by peer' });
    assert.equal(await errorRegion.evaluate((el) => el.classList.contains('sr-only')), false);

    await assertZeroAxeViolations(page, `${theme}/error`);
    await maybeScreenshot(page, `direct-drop-${theme}-error.png`);

    // 5. Edge case: closing resets error, and zero-byte transfer clamps progressbar value safely to 0
    await dialog.getByRole('button', { name: 'Done' }).click();
    await dialog.waitFor({ state: 'detached' });

    await page.evaluate(() => {
      window.__dispatchDirectEvent({
        type: 'direct_pipe_offer',
        offer: {
          pipeId: 'pipe-zero-1',
          senderId: 'peer-alice',
          senderName: 'Alice MacBook',
          targetId: 'peer-local',
          filename: 'empty.txt',
          size: 0,
          contentType: 'text/plain',
          expiresAt: Date.now() + 60000,
        },
      });
    });

    await dialog.waitFor({ state: 'visible' });
    // Because peer-alice was trusted earlier, it auto-accepts into receiving/pipe mode
    const zeroPb = dialog.locator('[role="progressbar"]');
    await zeroPb.waitFor({ state: 'visible' });
    assert.equal(await zeroPb.getAttribute('aria-valuenow'), '0');
    assert.equal(await zeroPb.getAttribute('aria-valuetext'), '0%');
    assert.equal(
      await dialog.locator('[data-testid="direct-drop-error"]').evaluate((el) => el.classList.contains('sr-only') && (el.textContent || '').trim() === ''),
      true,
      'Error live region must collapse back to empty sr-only after reset'
    );
  } finally {
    await context.close();
  }
}

async function runSenderMultiFileRelaySuite(browser, baseUrl) {
  console.log('Testing DirectDropManager multi-file Live Relay sender batch & disconnect propagation...');
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
    acceptDownloads: false,
  });

  try {
    const page = await context.newPage();
    let offerCounter = 0;
    let releaseUpload = null;
    let uploadMode = 'ok';
    const uploadedPipeIds = [];

    await page.route('**/api/direct-pipe/offer', async (route) => {
      const body = route.request().postDataJSON();
      offerCounter += 1;
      const pipeId = `dp_batch_${offerCounter}`;
      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          offer: {
            pipeId,
            senderId: 'peer-sender',
            senderName: body.senderName || 'Test MacBook',
            targetId: body.targetId,
            filename: body.filename,
            size: body.size,
            contentType: body.contentType,
            expiresAt: Date.now() + 60000,
            batchId: body.batchId,
            batchIndex: body.batchIndex,
            batchTotal: body.batchTotal,
          },
          downloadToken: `tok_${pipeId}`,
        }),
      });
    });

    await page.route('**/api/direct-pipe/*/upload', async (route) => {
      const url = route.request().url();
      const match = url.match(/\/api\/direct-pipe\/([^/]+)\/upload/);
      const pipeId = match ? match[1] : 'unknown';
      uploadedPipeIds.push(pipeId);

      await new Promise((resolve) => {
        releaseUpload = resolve;
      });
      releaseUpload = null;

      if (uploadMode === 'disconnect') {
        await route.fulfill({
          status: 502,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Connection closed during transfer' }),
        });
        return;
      }

      const size = pipeId === 'dp_batch_1' ? 1024 : 2048;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          bytes: size,
          transferred: size,
          total: size,
          speedBps: 5 * 1024 * 1024,
        }),
      });
    });

    await page.goto(`${baseUrl}/direct-drop-a11y.html`);
    await page.waitForFunction(() => typeof window.__startPendingSend === 'function');

    // 1. Start a 2-file Live Relay batch to a mobile receiver
    await page.evaluate(() => {
      window.__startPendingSend('peer-mobile', 'iPhone 16', [
        { name: 'photo-1.jpg', size: 1024, type: 'image/jpeg' },
        { name: 'photo-2.jpg', size: 2048, type: 'image/jpeg' },
      ]);
    });

    const dialog = page.locator('[role="dialog"]');
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    const statusRegion = dialog.locator('[data-testid="direct-drop-status"]');

    // Wait for invite 1 and accept as mobile so Live Relay starts
    await page.waitForFunction(() => window.__sentSignals.length === 1);
    const invite1 = await page.evaluate(() => window.__sentSignals[0]);
    assert.equal(invite1.signal.kind, 'invite');
    assert.equal(invite1.signal.batchIndex, 1);
    assert.equal(invite1.signal.batchTotal, 2);

    await page.evaluate((sessionId) => {
      window.__dispatchDirectEvent({
        type: 'direct_signal',
        fromId: 'peer-mobile',
        fromName: 'iPhone 16',
        signal: { kind: 'accept', sessionId, mobile: true },
      });
    }, invite1.signal.sessionId);

    // Wait until upload 1 is in-flight
    await page.waitForFunction(() => true);
    const waitForRelease = async () => {
      const deadline = Date.now() + 5000;
      while (!releaseUpload && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.ok(releaseUpload, 'Expected upload XHR to be in-flight');
    };
    await waitForRelease();
    await waitForActiveLiveRegion(statusRegion, { expectedText: 'Live Relay (native speed) · 1/2' });

    // Record every status/button mutation during the batch transition to prove Complete/Done never flashes
    await page.evaluate(() => {
      window.__sawPrematureComplete = false;
      window.__sawPrematureDoneBtn = false;
      const root = document.getElementById('root');
      const check = () => {
        const status = document.querySelector('[data-testid="direct-drop-status"]')?.textContent || '';
        if (status.includes('Complete')) {
          window.__sawPrematureComplete = true;
        }
        const buttons = Array.from(document.querySelectorAll('button')).map((b) => (b.textContent || '').trim());
        if (buttons.includes('Done')) {
          window.__sawPrematureDoneBtn = true;
        }
      };
      window.__batchObserver = new MutationObserver(check);
      window.__batchObserver.observe(root, { childList: true, subtree: true, characterData: true });
    });

    // Backward-compat guard: a legacy server emitting direct_pipe_done to the sender must NOT abort upload 1 or flash Complete
    await page.evaluate(() => {
      window.__dispatchDirectEvent({
        type: 'direct_pipe_done',
        pipeId: 'dp_batch_1',
        transferred: 1024,
        total: 1024,
        speedBps: 5 * 1024 * 1024,
      });
    });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(await page.evaluate(() => window.__sawPrematureComplete), false, 'Legacy direct_pipe_done must not complete sender');

    // Release upload 1 -> transitions to advancing (never Complete/Done) -> sends invite 2
    releaseUpload();

    await page.waitForFunction(() => window.__sentSignals.length === 2, undefined, { timeout: 5000 });
    const invite2 = await page.evaluate(() => window.__sentSignals[1]);
    assert.equal(invite2.signal.kind, 'invite');
    assert.equal(invite2.signal.name, 'photo-2.jpg');
    assert.equal(invite2.signal.batchIndex, 2);
    assert.equal(invite2.signal.batchTotal, 2);

    assert.equal(
      await page.evaluate(() => window.__sawPrematureComplete),
      false,
      'Modal must never flash Complete between queued files'
    );
    assert.equal(
      await page.evaluate(() => window.__sawPrematureDoneBtn),
      false,
      'Modal must never flash Done button between queued files'
    );

    // Stop premature-complete observer before completing the final file
    await page.evaluate(() => window.__batchObserver?.disconnect());

    // Accept file 2 and release upload 2
    await page.evaluate((sessionId) => {
      window.__dispatchDirectEvent({
        type: 'direct_signal',
        fromId: 'peer-mobile',
        fromName: 'iPhone 16',
        signal: { kind: 'accept', sessionId, mobile: true },
      });
    }, invite2.signal.sessionId);

    await waitForRelease();
    await waitForActiveLiveRegion(statusRegion, { expectedText: 'Live Relay (native speed) · 2/2' });
    await maybeScreenshot(page, 'direct-drop-batch-file2-transferring.png');

    releaseUpload();

    await waitForActiveLiveRegion(statusRegion, { expectedText: 'Complete · 2/2' });
    await dialog.getByRole('button', { name: 'Done' }).waitFor({ state: 'visible' });
    await maybeScreenshot(page, 'direct-drop-batch-complete.png');

    const toasts = await page.evaluate(() => window.__toasts);
    assert.equal(toasts.length, 1);
    assert.match(toasts[0].msg, /2 files via live relay/i);
    assert.deepEqual(uploadedPipeIds, ['dp_batch_1', 'dp_batch_2']);

    // Close modal
    await dialog.getByRole('button', { name: 'Done' }).click();
    await dialog.waitFor({ state: 'detached' });

    // 2. Receiver disconnect on file 1 (HTTP 502) surfaces Failed and does NOT advance to file 2
    uploadMode = 'disconnect';
    await page.evaluate(() => {
      window.__sentSignals = [];
      window.__toasts = [];
      window.__startPendingSend('peer-mobile', 'iPhone 16', [
        { name: 'fail-1.bin', size: 1024, type: 'application/octet-stream' },
        { name: 'never-sent-2.bin', size: 2048, type: 'application/octet-stream' },
      ]);
    });

    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    await page.waitForFunction(() => window.__sentSignals.length === 1);
    const failInvite1 = await page.evaluate(() => window.__sentSignals[0]);
    await page.evaluate((sessionId) => {
      window.__dispatchDirectEvent({
        type: 'direct_signal',
        fromId: 'peer-mobile',
        fromName: 'iPhone 16',
        signal: { kind: 'accept', sessionId, mobile: true },
      });
    }, failInvite1.signal.sessionId);

    await waitForRelease();
    releaseUpload();

    const errorRegion = dialog.locator('[data-testid="direct-drop-error"]');
    await waitForActiveLiveRegion(statusRegion, { expectedText: 'Failed' });
    await waitForActiveLiveRegion(errorRegion, { expectedText: 'Connection closed during transfer' });
    await maybeScreenshot(page, 'direct-drop-disconnect-error.png');

    // Wait longer than QUEUE_ADVANCE_DELAY_MS (250ms) and verify file 2 was never invited
    await new Promise((r) => setTimeout(r, 350));
    const signalCountAfterFail = await page.evaluate(() => window.__sentSignals.length);
    assert.equal(signalCountAfterFail, 1, 'Sender must not advance to file 2 after receiver disconnect');
  } finally {
    await context.close();
  }
}

async function waitForAnimationFrames(page, count = 2) {
  await page.evaluate(
    (n) =>
      new Promise((resolve) => {
        let remaining = n;
        const step = () => {
          remaining -= 1;
          if (remaining <= 0) {
            resolve();
          } else {
            window.requestAnimationFrame(step);
          }
        };
        window.requestAnimationFrame(step);
      }),
    count
  );
}

async function runComposerAndBatchFocusSuite(browser, baseUrl) {
  console.log('Testing DirectDropManager composer focus retention, ScrollableRegion, labels, and phase transitions...');
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
    acceptDownloads: false,
  });

  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/direct-drop-a11y.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => typeof window.__openComposer === 'function');

    await page.evaluate(() => {
      window.__sentSignals = [];
      window.__openComposer('peer-studio', 'Studio iPad', [
        { name: 'alpha.png', size: 2048, type: 'image/png' },
        { name: 'beta.pdf', size: 4096, type: 'application/pdf' },
        { name: 'gamma.txt', size: 1024, type: 'text/plain' },
      ]);
    });

    const dialog = page.locator('[role="dialog"]');
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    await waitForAnimationFrames(page, 2);

    // 1. Composer scrollable list exposes ScrollableRegion semantics
    const composerList = dialog.locator('[data-testid="direct-composer-list"]');
    assert.equal(await composerList.getAttribute('role'), 'region');
    assert.equal(await composerList.getAttribute('tabindex'), '0');
    assert.equal(await composerList.getAttribute('aria-label'), 'Staged files');
    assert.equal(
      await composerList.evaluate((el) => el.classList.contains('ab-focus-inset')),
      true,
      'direct-composer-list must include .ab-focus-inset'
    );

    // 2. Row remove buttons expose file-specific accessible names
    const removeAlpha = dialog.getByRole('button', { name: 'Remove alpha.png' });
    const removeBeta = dialog.getByRole('button', { name: 'Remove beta.pdf' });
    const removeGamma = dialog.getByRole('button', { name: 'Remove gamma.txt' });
    assert.equal(await removeAlpha.count(), 1);
    assert.equal(await removeBeta.count(), 1);
    assert.equal(await removeGamma.count(), 1);

    await assertZeroAxeViolations(page, 'composer-staged-files');
    await maybeScreenshot(page, 'direct-drop-composer-a11y.png');

    // 3. Removing first item by keyboard focuses next row's remove button (never document.body)
    await removeAlpha.focus();
    await page.keyboard.press('Enter');
    await waitForAnimationFrames(page, 2);
    let activeInfo = await page.evaluate(() => ({
      tag: document.activeElement?.tagName || '',
      ariaLabel: document.activeElement?.getAttribute('aria-label') || '',
      text: (document.activeElement?.textContent || '').trim(),
      isBody: document.activeElement === document.body,
    }));
    assert.equal(activeInfo.isBody, false, 'Focus must not drop to document.body after removing first staged file');
    assert.equal(activeInfo.ariaLabel, 'Remove beta.pdf', 'Focus must move to next row remove button');

    // 4. Removing last item by keyboard focuses previous row's remove button
    await removeGamma.focus();
    await page.keyboard.press('Enter');
    await waitForAnimationFrames(page, 2);
    activeInfo = await page.evaluate(() => ({
      tag: document.activeElement?.tagName || '',
      ariaLabel: document.activeElement?.getAttribute('aria-label') || '',
      text: (document.activeElement?.textContent || '').trim(),
      isBody: document.activeElement === document.body,
    }));
    assert.equal(activeInfo.isBody, false, 'Focus must not drop to document.body after removing last staged file');
    assert.equal(activeInfo.ariaLabel, 'Remove beta.pdf', 'Focus must move to previous row remove button');

    // 5. Removing final remaining item moves focus to the Send files toolbar button
    await page.keyboard.press('Enter');
    await waitForAnimationFrames(page, 2);
    activeInfo = await page.evaluate(() => ({
      tag: document.activeElement?.tagName || '',
      ariaLabel: document.activeElement?.getAttribute('aria-label') || '',
      text: (document.activeElement?.textContent || '').trim(),
      isBody: document.activeElement === document.body,
    }));
    assert.equal(activeInfo.isBody, false, 'Focus must not drop to document.body when staged list becomes empty');
    assert.equal(activeInfo.text, 'Send files', 'Focus must move to add-files button when list becomes empty');

    // 6. Re-open composer and submit via keyboard -> Composer -> Batch Session keeps portal mounted & focus inside dialog
    await page.evaluate(() => {
      window.__sentSignals = [];
      window.__openComposer('peer-studio', 'Studio iPad', [
        { name: 'hero.png', size: 2048, type: 'image/png' },
        { name: 'slides.pdf', size: 4096, type: 'application/pdf' },
      ]);
    });
    await composerList.waitFor({ state: 'visible', timeout: 5000 });
    await page.evaluate(() => {
      window.__composerPortalRef = document.querySelector('[data-accessible-modal-portal]');
    });

    const submitBtn = dialog.locator('[data-testid="direct-composer-submit"]');
    await submitBtn.focus();
    await page.keyboard.press('Enter');

    const batchList = dialog.locator('[data-testid="direct-batch-list"]');
    await batchList.waitFor({ state: 'visible', timeout: 5000 });
    await waitForAnimationFrames(page, 2);

    const transitionState = await page.evaluate(() => {
      const dialogEl = document.querySelector('[role="dialog"]');
      const portalEl = document.querySelector('[data-accessible-modal-portal]');
      return {
        samePortal: portalEl === window.__composerPortalRef,
        focusInsideDialog: Boolean(dialogEl && document.activeElement && dialogEl.contains(document.activeElement)),
        isBody: document.activeElement === document.body,
      };
    });
    assert.equal(transitionState.samePortal, true, 'Composer -> Batch Session must not unmount modal portal');
    assert.equal(transitionState.isBody, false, 'Focus must not drop to document.body on Composer -> Batch Session');
    assert.equal(transitionState.focusInsideDialog, true, 'Focus must land inside Batch Session dialog');

    // 7. Batch list exposes ScrollableRegion semantics & status is a plain <p>
    assert.equal(await batchList.getAttribute('role'), 'region');
    assert.equal(await batchList.getAttribute('tabindex'), '0');
    assert.equal(await batchList.getAttribute('aria-label'), 'Transfer files');
    assert.equal(
      await batchList.evaluate((el) => el.classList.contains('ab-focus-inset')),
      true,
      'direct-batch-list must include .ab-focus-inset'
    );

    const batchStatusMeta = await dialog.locator('[data-testid="direct-drop-status"]').evaluate((el) => ({
      tag: el.tagName,
      role: el.getAttribute('role'),
      ariaLive: el.getAttribute('aria-live'),
      ariaAtomic: el.getAttribute('aria-atomic'),
    }));
    assert.equal(batchStatusMeta.tag, 'P', 'Batch status subtitle must render inside a <p>');
    assert.equal(batchStatusMeta.role, 'status', 'Batch status subtitle must expose role="status"');
    assert.equal(batchStatusMeta.ariaLive, 'polite', 'Batch status subtitle must expose aria-live="polite"');
    assert.equal(batchStatusMeta.ariaAtomic, 'true', 'Batch status subtitle must expose aria-atomic="true"');

    await assertZeroAxeViolations(page, 'batch-session-sending');
    await maybeScreenshot(page, 'direct-drop-batch-session-a11y.png');
  } finally {
    await context.close();
  }
}

async function runIncomingAndLiveAnnouncerMilestoneSuite(browser, baseUrl) {
  console.log('Testing Incoming -> Receiving focus retention and milestone-only LiveAnnouncer updates...');
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
    acceptDownloads: false,
  });

  let releaseMilestonePipe = () => {};
  const milestonePipeGate = new Promise((resolve) => {
    releaseMilestonePipe = resolve;
  });
  let releaseFailPipe = () => {};
  const failPipeGate = new Promise((resolve) => {
    releaseFailPipe = resolve;
  });

  try {
    const page = await context.newPage();
    await page.route('**/api/direct-pipe/**', async (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname.startsWith('/api/direct-pipe/pipe_milestone_f1/')) {
        await milestonePipeGate;
      } else if (pathname.startsWith('/api/direct-pipe/pipe_fail_f1/')) {
        await failPipeGate;
      }
      try {
        await route.fulfill({ status: 200, contentType: 'application/octet-stream', body: '' });
      } catch {
        // Ignore if context already closed during teardown
      }
    });

    await page.goto(`${baseUrl}/direct-drop-a11y.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => typeof window.__dispatchDirectEvent === 'function');

    // Observe all non-empty live-announcer-polite and live-announcer-assertive mutations
    await page.evaluate(() => {
      window.__politeAnnouncements = [];
      window.__assertiveAnnouncements = [];
      const attach = (testId, targetArr) => {
        const el = document.querySelector(`[data-testid="${testId}"]`);
        if (!el) throw new Error(`Missing ${testId}`);
        const obs = new MutationObserver(() => {
          const text = (el.textContent || '').trim();
          if (text) targetArr.push(text);
        });
        obs.observe(el, { childList: true, subtree: true, characterData: true });
      };
      attach('live-announcer-polite', window.__politeAnnouncements);
      attach('live-announcer-assertive', window.__assertiveAnnouncements);
    });

    // 1. Incoming batch offer (single flat file so native pipe SSE events drive progress/completion)
    await page.evaluate(() => {
      Object.defineProperty(window, 'showDirectoryPicker', {
        value: undefined,
        configurable: true,
        writable: true,
      });
      window.__dispatchDirectEvent({
        type: 'direct_signal',
        fromId: 'peer-macbook',
        fromName: 'MacBook Pro',
        signal: {
          kind: 'batch_offer',
          batchId: 'batch_milestone_1',
          sessionId: 'sess_milestone_1',
          folderName: 'release-assets',
          totalSize: 1000,
          files: [
            {
              fileId: 'f1',
              name: 'bundle.zip',
              relativePath: 'bundle.zip',
              size: 1000,
              mime: 'application/zip',
            },
          ],
        },
      });
    });

    const dialog = page.locator('[role="dialog"]');
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    await page.waitForFunction(
      () => {
        const dialogEl = document.querySelector('[role="dialog"]');
        return Boolean(dialogEl && document.activeElement && dialogEl.contains(document.activeElement));
      },
      undefined,
      { timeout: 5000 }
    );
    await waitForAnimationFrames(page, 2);
    await page.evaluate(() => {
      window.__incomingPortalRef = document.querySelector('[data-accessible-modal-portal]');
    });

    // Accept via keyboard -> Incoming -> Receiving
    const acceptBtn = dialog.locator('[data-testid="batch-accept-btn"]');
    await acceptBtn.waitFor({ state: 'visible', timeout: 5000 });
    await acceptBtn.focus();
    await page.waitForFunction(
      () => document.activeElement?.getAttribute('data-testid') === 'batch-accept-btn',
      undefined,
      { timeout: 5000 }
    );
    await page.keyboard.press('Enter');
    await acceptBtn.waitFor({ state: 'detached', timeout: 5000 });
    await waitForAnimationFrames(page, 2);

    const incomingTransition = await page.evaluate(() => {
      const dialogEl = document.querySelector('[role="dialog"]');
      const portalEl = document.querySelector('[data-accessible-modal-portal]');
      return {
        samePortal: portalEl === window.__incomingPortalRef,
        focusInsideDialog: Boolean(dialogEl && document.activeElement && dialogEl.contains(document.activeElement)),
        isBody: document.activeElement === document.body,
      };
    });
    assert.equal(incomingTransition.samePortal, true, 'Incoming -> Receiving must not unmount modal portal');
    assert.equal(incomingTransition.isBody, false, 'Focus must not drop to document.body on Incoming -> Receiving');
    assert.equal(incomingTransition.focusInsideDialog, true, 'Focus must remain inside dialog after Accept');

    // Wait for the LiveAnnouncer start announcement to commit
    await page.waitForFunction(
      () => window.__politeAnnouncements.includes('Downloading release-assets'),
      undefined,
      { timeout: 5000 }
    );

    // Emit pipe offer for f1 and wait for transferring_pipe state commit
    await page.evaluate(() => {
      window.__dispatchDirectEvent({
        type: 'direct_pipe_offer',
        offer: {
          pipeId: 'pipe_milestone_f1',
          senderId: 'peer-macbook',
          senderName: 'MacBook Pro',
          targetId: 'peer-local',
          filename: 'bundle.zip',
          size: 1000,
          contentType: 'application/zip',
          batchId: 'batch_milestone_1',
          fileId: 'f1',
          expiresAt: Date.now() + 60000,
        },
      });
    });
    await page.waitForFunction(
      () => document.querySelector('[data-testid="direct-drop-status"]')?.textContent?.includes('Live Relay'),
      undefined,
      { timeout: 5000 }
    );

    const milestones = new Set([25, 50, 75]);
    const ticks = [10, 20, 25, 35, 50, 62, 75, 88];
    for (const pct of ticks) {
      await page.evaluate((transferred) => {
        window.__dispatchDirectEvent({
          type: 'direct_pipe_progress',
          pipeId: 'pipe_milestone_f1',
          transferred,
          total: 1000,
          speedBps: 5 * 1024 * 1024,
          etaSecs: 2,
        });
      }, pct * 10);
      await page.waitForFunction(
        (expectedPct) =>
          document.querySelector('[data-testid="direct-drop-status"]')?.textContent?.includes(`${expectedPct}%`),
        pct,
        { timeout: 5000 }
      );
      if (milestones.has(pct)) {
        await page.waitForFunction(
          (expectedPct) =>
            window.__politeAnnouncements.includes(`Downloading release-assets, ${expectedPct}% complete`),
          pct,
          { timeout: 5000 }
        );
      }
    }

    // Complete transfer
    releaseMilestonePipe();
    await page.evaluate(() => {
      window.__dispatchDirectEvent({
        type: 'direct_pipe_done',
        pipeId: 'pipe_milestone_f1',
        transferred: 1000,
        total: 1000,
        speedBps: 8 * 1024 * 1024,
      });
    });
    await page.waitForFunction(
      () => window.__politeAnnouncements.includes('Download complete: release-assets'),
      undefined,
      { timeout: 5000 }
    );

    const politeLog = await page.evaluate(() => window.__politeAnnouncements.slice());
    const assertiveLog = await page.evaluate(() => window.__assertiveAnnouncements.slice());
    assert.deepEqual(
      politeLog,
      [
        'Downloading release-assets',
        'Downloading release-assets, 25% complete',
        'Downloading release-assets, 50% complete',
        'Downloading release-assets, 75% complete',
        'Download complete: release-assets',
      ],
      `Expected milestone-only polite announcements, got: ${JSON.stringify(politeLog)}`
    );
    assert.deepEqual(assertiveLog, [], 'Successful transfer must not emit assertive announcements');

    // Close completed modal
    await dialog.getByRole('button', { name: 'Done' }).click();
    await dialog.waitFor({ state: 'detached' });

    // 2. Rapid failure cancels pending polite progress announcement and announces assertively
    await page.evaluate(() => {
      window.__politeAnnouncements.length = 0;
      window.__assertiveAnnouncements.length = 0;
      window.__dispatchDirectEvent({
        type: 'direct_signal',
        fromId: 'peer-macbook',
        fromName: 'MacBook Pro',
        signal: {
          kind: 'batch_offer',
          batchId: 'batch_fail_1',
          sessionId: 'sess_fail_1',
          folderName: 'broken-kit',
          totalSize: 1000,
          files: [
            {
              fileId: 'f_err',
              name: 'broken.bin',
              relativePath: 'broken.bin',
              size: 1000,
              mime: 'application/octet-stream',
            },
          ],
        },
      });
    });
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    await dialog.locator('[data-testid="batch-accept-btn"]').click();
    await page.waitForFunction(
      () => window.__politeAnnouncements.includes('Downloading broken-kit'),
      undefined,
      { timeout: 5000 }
    );

    // Clear start announcement, attach pipe offer, then emit 25% progress + immediate failure within 50ms
    await page.evaluate(() => {
      window.__politeAnnouncements.length = 0;
      window.__assertiveAnnouncements.length = 0;
      window.__dispatchDirectEvent({
        type: 'direct_pipe_offer',
        offer: {
          pipeId: 'pipe_fail_f1',
          senderId: 'peer-macbook',
          senderName: 'MacBook Pro',
          targetId: 'peer-local',
          filename: 'broken.bin',
          size: 1000,
          contentType: 'application/octet-stream',
          batchId: 'batch_fail_1',
          fileId: 'f_err',
          expiresAt: Date.now() + 60000,
        },
      });
    });
    await page.waitForFunction(
      () => document.querySelector('[data-testid="direct-drop-status"]')?.textContent?.includes('Live Relay'),
      undefined,
      { timeout: 5000 }
    );
    await page.evaluate(() => {
      return new Promise((resolve) => {
        const statusEl = document.querySelector('[data-testid="direct-drop-status"]');
        let dispatchedError = false;
        const dispatchErrorOnce = () => {
          if (dispatchedError) return;
          dispatchedError = true;
          obs.disconnect();
          // Run right after React's passive useEffect schedules the 50ms polite milestone timer
          window.setTimeout(() => {
            window.__dispatchDirectEvent({
              type: 'direct_pipe_error',
              pipeId: 'pipe_fail_f1',
              error: 'Peer disconnected',
            });
            resolve();
          }, 0);
        };
        const obs = new MutationObserver(() => {
          if (statusEl?.textContent?.includes('30%')) {
            dispatchErrorOnce();
          }
        });
        if (statusEl) {
          obs.observe(statusEl, { childList: true, subtree: true, characterData: true });
        }
        window.__dispatchDirectEvent({
          type: 'direct_pipe_progress',
          pipeId: 'pipe_fail_f1',
          transferred: 300,
          total: 1000,
          speedBps: 1024 * 1024,
          etaSecs: 2,
        });
      });
    });
    await page.waitForFunction(
      () => window.__assertiveAnnouncements.length >= 1,
      undefined,
      { timeout: 5000 }
    );
    // Allow more than ANNOUNCE_DELAY_MS (50ms) to confirm no stale polite progress announcement fires
    await page.waitForTimeout(100);

    const failLogs = await page.evaluate(() => ({
      polite: window.__politeAnnouncements.slice(),
      assertive: window.__assertiveAnnouncements.slice(),
    }));
    assert.deepEqual(
      failLogs.polite,
      [],
      `Pending polite progress announcement must be canceled on rapid failure, got: ${JSON.stringify(failLogs.polite)}`
    );
    assert.equal(failLogs.assertive.length, 1, 'Failure must emit one assertive announcement');
    assert.match(failLogs.assertive[0], /Download failed: Peer disconnected/);
  } finally {
    releaseMilestonePipe();
    releaseFailPipe();
    await context.close();
  }
}

async function runModalFocusLossGuardSuite(browser, baseUrl) {
  console.log('Testing useModalFocusTrap active-element loss guard, clipboard helper, and nested modal handling...');
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
  });

  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/direct-drop-a11y.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => typeof window.__openGuardModal === 'function');

    await page.evaluate(() => window.__openGuardModal());
    const removableBtn = page.locator('[data-testid="guard-removable-btn"]');
    await removableBtn.waitFor({ state: 'visible', timeout: 5000 });

    // 1. Unmounting a focused button without local focus handoff recovers focus to first focusable control
    await removableBtn.focus();
    await page.keyboard.press('Enter');
    await waitForAnimationFrames(page, 2);
    const recoveredTestId = await page.evaluate(() => document.activeElement?.getAttribute('data-testid'));
    assert.equal(
      recoveredTestId,
      'guard-first-btn',
      'Focus-loss guard must restore focus to first focusable control when focused node unmounts'
    );

    // 1b. Disabling a focused button inside the modal recovers focus to first focusable control
    const disableableBtn = page.locator('[data-testid="guard-disableable-btn"]');
    await disableableBtn.focus();
    await page.keyboard.press('Enter');
    await waitForAnimationFrames(page, 2);
    const disabledRecoveredTestId = await page.evaluate(() =>
      document.activeElement?.getAttribute('data-testid')
    );
    assert.equal(
      disabledRecoveredTestId,
      'guard-first-btn',
      'Focus-loss guard must restore focus to first focusable control when focused button becomes disabled'
    );

    // 2. Clipboard helper input outside the modal is ignored during modal DOM mutations
    await page.evaluate(() => {
      const helper = document.createElement('input');
      helper.dataset.clipboardHelper = 'true';
      helper.setAttribute('data-testid', 'clipboard-helper-input');
      document.body.appendChild(helper);
      helper.focus();
      window.__mutateGuardModal();
    });
    await waitForAnimationFrames(page, 2);
    const helperFocused = await page.evaluate(
      () => document.activeElement?.getAttribute('data-testid') === 'clipboard-helper-input'
    );
    assert.equal(helperFocused, true, 'Focus-loss guard must ignore data-clipboard-helper="true" inputs');
    await page.evaluate(() => {
      document.querySelector('[data-testid="clipboard-helper-input"]')?.remove();
    });

    // 3. Nested child modal retains focus when parent modal mutates
    await page.evaluate(() => window.__setChildGuardModal(true));
    const childBtn = page.locator('[data-testid="child-modal-btn"]');
    await childBtn.waitFor({ state: 'visible', timeout: 5000 });
    await waitForAnimationFrames(page, 2);
    assert.equal(
      await page.evaluate(() => document.activeElement?.getAttribute('data-testid')),
      'child-modal-btn'
    );
    await page.evaluate(() => window.__mutateGuardModal());
    await waitForAnimationFrames(page, 2);
    assert.equal(
      await page.evaluate(() => document.activeElement?.getAttribute('data-testid')),
      'child-modal-btn',
      'Parent modal guard must not steal focus from a nested child modal'
    );
  } finally {
    await context.close();
  }
}

async function runIncomingOfferKeyboardShortcutsSuite(browser, baseUrl) {
  console.log('Testing DirectDropManager incoming single and batch offer Enter/Escape keyboard shortcuts...');
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
    acceptDownloads: false,
  });

  try {
    const page = await context.newPage();
    await page.route('**/api/direct-pipe/**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/octet-stream', body: '' });
    });

    await page.goto(`${baseUrl}/direct-drop-a11y.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => typeof window.__dispatchDirectEvent === 'function');
    await page.evaluate(() => localStorage.clear());

    const dialog = page.locator('[role="dialog"]');

    // 1. Single incoming offer: initialFocusRef on Accept, aria-keyshortcuts, kbd hints, Enter accepts
    await page.evaluate(() => {
      window.__sentSignals = [];
      window.__dispatchDirectEvent({
        type: 'direct_pipe_offer',
        offer: {
          pipeId: 'pipe-kb-accept-1',
          senderId: 'peer-kb-single',
          senderName: 'Casey Laptop',
          targetId: 'peer-local',
          filename: 'slides.pdf',
          size: 4096,
          contentType: 'application/pdf',
          expiresAt: Date.now() + 60000,
        },
      });
    });
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    await waitForAnimationFrames(page, 2);

    const singleAcceptBtn = dialog.getByRole('button', { name: 'Accept', exact: true });
    const singleDeclineBtn = dialog.getByRole('button', { name: 'Decline', exact: true });
    assert.equal(await singleAcceptBtn.getAttribute('aria-keyshortcuts'), 'Enter');
    assert.equal(await singleDeclineBtn.getAttribute('aria-keyshortcuts'), 'Escape');
    assert.equal((await singleAcceptBtn.locator('kbd[aria-hidden="true"]').textContent()).trim(), 'Enter');
    assert.equal((await singleDeclineBtn.locator('kbd[aria-hidden="true"]').textContent()).trim(), 'Esc');
    await page.waitForFunction(
      () => document.activeElement?.getAttribute('aria-keyshortcuts') === 'Enter'
    );

    await page.keyboard.press('Enter');
    await waitForActiveLiveRegion(dialog.locator('[data-testid="direct-drop-status"]'), {
      expectedText: 'Live Relay (native speed)',
    });
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await dialog.waitFor({ state: 'detached' });

    // 2. Single incoming offer: Escape declines and closes modal
    await page.evaluate(() => {
      window.__dispatchDirectEvent({
        type: 'direct_pipe_offer',
        offer: {
          pipeId: 'pipe-kb-esc-1',
          senderId: 'peer-kb-single',
          senderName: 'Casey Laptop',
          targetId: 'peer-local',
          filename: 'notes.txt',
          size: 1024,
          contentType: 'text/plain',
          expiresAt: Date.now() + 60000,
        },
      });
    });
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });

    // 3. Single incoming offer: focusing Decline and pressing Enter declines instead of accepting
    await page.evaluate(() => {
      window.__dispatchDirectEvent({
        type: 'direct_pipe_offer',
        offer: {
          pipeId: 'pipe-kb-decline-focus-1',
          senderId: 'peer-kb-single',
          senderName: 'Casey Laptop',
          targetId: 'peer-local',
          filename: 'photo.png',
          size: 2048,
          contentType: 'image/png',
          expiresAt: Date.now() + 60000,
        },
      });
    });
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    await dialog.getByRole('button', { name: 'Decline', exact: true }).focus();
    await page.keyboard.press('Enter');
    await dialog.waitFor({ state: 'detached' });

    // 4. Batch incoming offer: initialFocusRef on primary Accept, zero-selected guard, Save as ZIP focus preservation, Escape decline, Enter accept
    await page.evaluate(() => {
      window.__directoryPickerCalls = 0;
      window.showDirectoryPicker = async () => {
        window.__directoryPickerCalls += 1;
        return {
          name: 'PickedFolder',
          getDirectoryHandle: async () => {
            throw new Error('not needed');
          },
          getFileHandle: async () => {
            throw new Error('not needed');
          },
        };
      };
      window.__sentSignals = [];
      window.__dispatchDirectEvent({
        type: 'direct_signal',
        fromId: 'peer-kb-batch',
        fromName: 'Studio Desktop',
        signal: {
          kind: 'batch_offer',
          batchId: 'batch_kb_1',
          sessionId: 'sess_kb_1',
          folderName: 'design-kit',
          totalSize: 6144,
          files: [
            {
              fileId: 'bf1',
              name: 'logo.svg',
              relativePath: 'design-kit/logo.svg',
              size: 2048,
              mime: 'image/svg+xml',
            },
            {
              fileId: 'bf2',
              name: 'spec.pdf',
              relativePath: 'design-kit/spec.pdf',
              size: 4096,
              mime: 'application/pdf',
            },
          ],
        },
      });
    });
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    await waitForAnimationFrames(page, 2);

    const batchAcceptBtn = dialog.locator('[data-testid="batch-accept-btn"]');
    const batchDeclineBtn = dialog.getByRole('button', { name: 'Decline', exact: true });
    assert.equal(await batchAcceptBtn.getAttribute('aria-keyshortcuts'), 'Enter');
    assert.equal(await batchDeclineBtn.getAttribute('aria-keyshortcuts'), 'Escape');
    assert.equal((await batchAcceptBtn.locator('kbd[aria-hidden="true"]').textContent()).trim(), 'Enter');
    assert.equal((await batchDeclineBtn.locator('kbd[aria-hidden="true"]').textContent()).trim(), 'Esc');
    await page.waitForFunction(
      () => document.activeElement?.getAttribute('data-testid') === 'batch-accept-btn'
    );
    await maybeScreenshot(page, 'direct-drop-batch-incoming-shortcuts.png');

    // Deselect all via Enter on focused Deselect all button (focused-button preservation)
    const toggleAllBtn = dialog.locator('[data-testid="batch-toggle-all"]');
    await toggleAllBtn.focus();
    await page.keyboard.press('Enter');
    assert.equal(await batchAcceptBtn.isDisabled(), true, 'Batch Accept must disable when 0 files are selected');
    assert.equal(
      await page.evaluate(() => window.__sentSignals.filter((s) => s.signal.kind === 'batch_accept').length),
      0
    );

    // Pressing Enter when 0 files are selected must NOT accept
    await dialog.locator('[data-testid="direct-batch-list"]').focus();
    await page.keyboard.press('Enter');
    await page.waitForTimeout(80);
    assert.equal(
      await page.evaluate(() => window.__sentSignals.filter((s) => s.signal.kind === 'batch_accept').length),
      0,
      'Enter must not accept when 0 batch files selected'
    );

    // Re-select all via Enter on Select all button, then focus Save as ZIP and press Enter (must NOT trigger folder picker)
    await toggleAllBtn.focus();
    await page.keyboard.press('Enter');
    const saveAsZipBtn = dialog.locator('[data-testid="batch-accept-zip-btn"]');
    await saveAsZipBtn.waitFor({ state: 'visible', timeout: 5000 });
    await saveAsZipBtn.focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => window.__sentSignals.some((s) => s.signal.kind === 'batch_accept'));
    assert.equal(
      await page.evaluate(() => window.__directoryPickerCalls),
      0,
      'Enter on focused Save as ZIP must activate ZIP save instead of folder picker'
    );
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await dialog.waitFor({ state: 'detached' });

    // 5. Batch incoming offer: Enter on open accepts via folder path
    await page.evaluate(() => {
      window.__directoryPickerCalls = 0;
      window.__sentSignals = [];
      window.__dispatchDirectEvent({
        type: 'direct_signal',
        fromId: 'peer-kb-batch',
        fromName: 'Studio Desktop',
        signal: {
          kind: 'batch_offer',
          batchId: 'batch_kb_2',
          sessionId: 'sess_kb_2',
          folderName: 'release-kit',
          totalSize: 2048,
          files: [
            {
              fileId: 'bf3',
              name: 'a.txt',
              relativePath: 'release-kit/a.txt',
              size: 1024,
              mime: 'text/plain',
            },
            {
              fileId: 'bf4',
              name: 'b.txt',
              relativePath: 'release-kit/b.txt',
              size: 1024,
              mime: 'text/plain',
            },
          ],
        },
      });
    });
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    await page.waitForFunction(
      () => document.activeElement?.getAttribute('data-testid') === 'batch-accept-btn'
    );
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => window.__sentSignals.some((s) => s.signal.kind === 'batch_accept'));
    assert.equal(
      await page.evaluate(() => window.__directoryPickerCalls),
      1,
      'Enter on batch incoming offer must invoke primary folder accept'
    );
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await dialog.waitFor({ state: 'detached' });

    // 6. Batch incoming offer: Escape declines
    await page.evaluate(() => {
      window.__sentSignals = [];
      window.__dispatchDirectEvent({
        type: 'direct_signal',
        fromId: 'peer-kb-batch',
        fromName: 'Studio Desktop',
        signal: {
          kind: 'batch_offer',
          batchId: 'batch_kb_3',
          sessionId: 'sess_kb_3',
          folderName: 'decline-kit',
          totalSize: 1024,
          files: [
            {
              fileId: 'bf5',
              name: 'c.txt',
              relativePath: 'decline-kit/c.txt',
              size: 1024,
              mime: 'text/plain',
            },
          ],
        },
      });
    });
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
    assert.equal(
      await page.evaluate(() => window.__sentSignals.some((s) => s.signal.kind === 'batch_decline')),
      true,
      'Escape on batch incoming offer must send batch_decline'
    );
  } finally {
    await context.close();
  }
}

async function runBatchRowErrorLangSuite(browser, baseUrl) {
  console.log('Testing DirectDropManager failed batch row lang="en" in non-English locales...');
  const cases = [
    { locale: 'es', expectedLang: 'en', screenshot: 'direct-drop-batch-row-error-es.png' },
    { locale: 'en', expectedLang: null, screenshot: null },
  ];

  for (const testCase of cases) {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      serviceWorkers: 'block',
      reducedMotion: 'reduce',
      acceptDownloads: false,
    });

    try {
      const page = await context.newPage();
      let releaseLangDownloads = [];
      await page.route('**/api/direct-pipe/**', async (route) => {
        await new Promise((resolve) => {
          releaseLangDownloads.push(resolve);
        });
        await route.fulfill({ status: 200, contentType: 'application/octet-stream', body: '' }).catch(() => {});
      });
      const flushLangDownloads = () => {
        const pending = releaseLangDownloads;
        releaseLangDownloads = [];
        for (const resolve of pending) resolve();
      };

      const url =
        testCase.locale === 'en'
          ? `${baseUrl}/direct-drop-a11y.html`
          : `${baseUrl}/direct-drop-a11y.html?locale=${testCase.locale}`;
      await page.goto(url, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => typeof window.__dispatchDirectEvent === 'function');
      await page.waitForFunction(
        (expectedDocLang) => document.documentElement.lang === expectedDocLang,
        testCase.locale,
        { timeout: 5000 }
      );

      const batchId = `batch_lang_${testCase.locale}`;
      const pipeId = `pipe_lang_${testCase.locale}`;
      const fileId = `f_lang_${testCase.locale}`;

      await page.evaluate(
        ({ bId, fId }) => {
          window.__dispatchDirectEvent({
            type: 'direct_signal',
            fromId: 'peer-macbook',
            fromName: 'MacBook Pro',
            signal: {
              kind: 'batch_offer',
              batchId: bId,
              sessionId: `sess_${bId}`,
              folderName: 'release-kit',
              totalSize: 1000,
              files: [
                {
                  fileId: fId,
                  name: 'broken.bin',
                  relativePath: 'release-kit/broken.bin',
                  size: 1000,
                  mime: 'application/octet-stream',
                },
              ],
            },
          });
        },
        { bId: batchId, fId: fileId }
      );

      const dialog = page.locator('[role="dialog"]');
      await dialog.waitFor({ state: 'visible', timeout: 5000 });
      await dialog.locator('[data-testid="batch-accept-btn"]').click();

      const statusRegion = dialog.locator('[data-testid="direct-drop-status"]');
      assert.equal(await statusRegion.getAttribute('role'), 'status');
      assert.equal(await statusRegion.getAttribute('aria-live'), 'polite');
      assert.equal(await statusRegion.getAttribute('aria-atomic'), 'true');

      await page.evaluate(
        ({ bId, pId, fId }) => {
          window.__dispatchDirectEvent({
            type: 'direct_pipe_offer',
            offer: {
              pipeId: pId,
              senderId: 'peer-macbook',
              senderName: 'MacBook Pro',
              targetId: 'peer-local',
              filename: 'broken.bin',
              size: 1000,
              contentType: 'application/octet-stream',
              batchId: bId,
              fileId: fId,
              expiresAt: Date.now() + 60000,
            },
          });
        },
        { bId: batchId, pId: pipeId, fId: fileId }
      );

      await page.waitForFunction(
        (fId) => {
          const row = document.querySelector(`[data-testid="batch-row-${fId}"]`);
          return Boolean(row && row.querySelector('[role="progressbar"]'));
        },
        fileId,
        { timeout: 5000 }
      );

      await page.evaluate((pId) => {
        window.__dispatchDirectEvent({
          type: 'direct_pipe_error',
          pipeId: pId,
          error: 'Peer disconnected',
        });
      }, pipeId);

      const rowErrorParagraph = dialog
        .locator(`[data-testid="batch-row-${fileId}"] p`)
        .filter({ hasText: 'Peer disconnected' });
      await rowErrorParagraph.waitFor({ state: 'visible', timeout: 5000 });
      assert.equal(
        await rowErrorParagraph.getAttribute('lang'),
        testCase.expectedLang,
        `Expected failed batch row error <p> lang=${JSON.stringify(testCase.expectedLang)} in locale "${testCase.locale}"`
      );

      await assertZeroAxeViolations(page, `batch-row-error-lang-${testCase.locale}`);
      if (testCase.screenshot) {
        await maybeScreenshot(page, testCase.screenshot);
      }
      flushLangDownloads();
    } finally {
      await context.close();
    }
  }
}

async function run() {
  const { server, baseUrl } = await startHarnessServer();
  const executablePath = resolveChromiumExecutable();
  const browser = await chromium.launch({
    headless: true,
    executablePath,
    args: ['--no-sandbox', '--disable-gpu'],
  });

  try {
    await runThemeSuite(browser, baseUrl, 'light');
    await runThemeSuite(browser, baseUrl, 'dark');
    await runSenderMultiFileRelaySuite(browser, baseUrl);
    await runComposerAndBatchFocusSuite(browser, baseUrl);
    await runIncomingAndLiveAnnouncerMilestoneSuite(browser, baseUrl);
    await runIncomingOfferKeyboardShortcutsSuite(browser, baseUrl);
    await runBatchRowErrorLangSuite(browser, baseUrl);
    await runModalFocusLossGuardSuite(browser, baseUrl);
    console.log('All DirectDropManager WCAG 2.2 accessibility checks passed!');
  } finally {
    await browser.close();
    await server.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
