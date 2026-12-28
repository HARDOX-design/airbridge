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
import { loadLocaleCatalog } from '/src/i18n/locale.ts';
import { DirectDropManager } from '/src/components/DirectDropManager.tsx';
import { setAutoAcceptPeer } from '/src/utils/directPrefs.ts';

window.__setAutoAcceptPeer = setAutoAcceptPeer;
window.__dispatchDirectEvent = (detail) => {
  window.dispatchEvent(new CustomEvent('airbridge_direct_event', { detail }));
};

function DirectDropA11yHarness() {
  const [pendingSend, setPendingSend] = React.useState(null);
  const nonceRef = React.useRef(1);

  React.useEffect(() => {
    window.__sentSignals = [];
    window.__toasts = [];
    window.__startPendingSend = (peerId, peerName, fileSpecs) => {
      const files = fileSpecs.map((spec) => new File([new Uint8Array(spec.size)], spec.name, { type: spec.type || 'application/octet-stream' }));
      nonceRef.current += 1;
      setPendingSend({ peerId, peerName, files, nonce: nonceRef.current });
    };
  }, []);

  return React.createElement(
    React.StrictMode,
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
          showToast: (msg, type) => {
            window.__toasts.push({ msg, type });
          },
        })
      )
    )
  );
}

loadLocaleCatalog('en').then(() => {
  createRoot(document.getElementById('root')).render(
    React.createElement(DirectDropA11yHarness)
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
