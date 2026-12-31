import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright';
import AxeBuilder from '@axe-core/playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');
const SCREENSHOT_DIR = process.env.DIRECT_DROP_BATCH_SCREENSHOT_DIR || '';

const HARNESS_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>AirBridge Direct Drop Batch Session Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@direct-drop-batch-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, MotionConfig, domAnimation } from 'framer-motion';
import '/src/index.css';
import { loadLocaleCatalog } from '/src/i18n/locale.ts';
import { DirectDropManager } from '/src/components/DirectDropManager.tsx';

window.__sentSignals = [];
window.__vaultFallbacks = [];
window.__toasts = [];

function BatchHarness() {
  const [pendingSend, setPendingSend] = useState(null);
  const [composerRequest, setComposerRequest] = useState(null);

  useEffect(() => {
    window.__dispatchDirectEvent = (detail) => {
      window.dispatchEvent(new CustomEvent('airbridge_direct_event', { detail }));
    };
    window.__startPendingSend = (peerId, peerName, specs) => {
      const files = specs.map((s) => new File([new Uint8Array(s.size)], s.name, { type: s.mime || 'application/octet-stream' }));
      setPendingSend({ peerId, peerName, files, nonce: Date.now() + Math.random() });
    };
    window.__openComposer = (peerId, peerName, specs) => {
      const items = specs.map((s) => ({
        file: new File([new Uint8Array(s.size)], s.name, { type: s.mime || 'application/octet-stream' }),
        relativePath: s.relativePath || s.name,
      }));
      setComposerRequest({ peerId, peerName, items, nonce: Date.now() + Math.random() });
    };
    window.__openComposerWithFiles = (peerId, peerName, items) => {
      setComposerRequest({ peerId, peerName, items, nonce: Date.now() + Math.random() });
    };
    return () => {
      delete window.__dispatchDirectEvent;
      delete window.__startPendingSend;
      delete window.__openComposer;
      delete window.__openComposerWithFiles;
    };
  }, []);

  return React.createElement(
    React.StrictMode,
    null,
    React.createElement(
      LazyMotion,
      { features: domAnimation, strict: true },
      React.createElement(
        MotionConfig,
        { reducedMotion: 'user' },
        React.createElement(
          'main',
          {
            className: 'min-h-screen p-6',
            style: { background: 'var(--surface)', color: 'var(--text-primary)' },
          },
          React.createElement('h1', { className: 'sr-only' }, 'Direct Drop Batch Session Harness'),
          React.createElement(DirectDropManager, {
            myDeviceName: 'Studio Mac',
            sendDirectSignal: (targetId, signal) => {
              window.__sentSignals.push({ targetId, signal });
              return true;
            },
            pendingSend,
            onClearPendingSend: () => setPendingSend(null),
            composerRequest,
            onClearComposerRequest: () => setComposerRequest(null),
            onFallbackToVault: (items, targetPeerId) => {
              window.__vaultFallbacks.push({
                targetPeerId,
                names: items.map((i) => i.relativePath),
              });
            },
            showToast: (msg, type) => {
              window.__toasts.push({ msg, type });
            },
          })
        )
      )
    )
  );
}

loadLocaleCatalog('en').then(() => {
  createRoot(document.getElementById('root')).render(React.createElement(BatchHarness));
});
`;

function resolveChromiumExecutable() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  }
  try {
    const bundled = chromium.executablePath();
    if (bundled && fs.existsSync(bundled)) return bundled;
  } catch {
    // ignore
  }
  for (const candidate of ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

async function maybeScreenshot(page, filename) {
  if (!SCREENSHOT_DIR) return;
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, filename) });
}

async function assertZeroAxeViolations(page, label) {
  // Wait for CSS/WAAPI and Framer Motion opacity fades on modal panels and backdrops
  await page.evaluate(async () => {
    await Promise.all(
      document.getAnimations({ subtree: true }).map((anim) => anim.finished.catch(() => {}))
    );
  });
  await page.waitForFunction(
    () => {
      const nodes = document.querySelectorAll(
        '[role="dialog"], [role="alertdialog"], .ab-modal-backdrop'
      );
      return Array.from(nodes).every((el) => getComputedStyle(el).opacity === '1');
    },
    undefined,
    { timeout: 5000 }
  );
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  assert.deepEqual(
    results.violations,
    [],
    `Expected 0 axe violations for ${label}, found:\n${JSON.stringify(results.violations, null, 2)}`
  );
}

async function startServer() {
  const server = await createServer({
    root: frontendRoot,
    logLevel: 'error',
    server: { port: 0, host: '127.0.0.1', hmr: false },
    plugins: [
      {
        name: 'direct-drop-batch-harness',
        resolveId(id) {
          if (id === '/@direct-drop-batch-harness') return '\0direct-drop-batch-harness';
          return null;
        },
        load(id) {
          if (id === '\0direct-drop-batch-harness') return HARNESS_ENTRY;
          return null;
        },
        configureServer(viteServer) {
          viteServer.middlewares.use(async (req, res, next) => {
            if (req.url?.startsWith('/direct-drop-batch.html')) {
              const html = await viteServer.transformIndexHtml(req.url, HARNESS_HTML);
              res.setHeader('Content-Type', 'text/html');
              res.end(html);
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

async function testIncomingSelectiveAccept(browser, baseUrl, theme) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
  });
  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/direct-drop-batch.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => typeof window.__dispatchDirectEvent === 'function');
    await page.evaluate((isDark) => {
      document.documentElement.classList.toggle('dark', isDark);
      localStorage.clear();
      window.__sentSignals = [];
      window.__pickerCalls = [];
      window.showDirectoryPicker = async (opts) => {
        window.__pickerCalls.push(opts);
        const makeDir = (name) => ({
          name,
          getDirectoryHandle: async (child) => makeDir(child),
          getFileHandle: async (fname, fopts) => {
            if (!fopts?.create) {
              const e = new Error('Not found');
              e.name = 'NotFoundError';
              throw e;
            }
            return {
              name: fname,
              createWritable: async () => ({ write: async () => {}, close: async () => {} }),
            };
          },
        });
        return makeDir('PickedFolder');
      };
    }, theme === 'dark');

    await page.evaluate(() => {
      window.__dispatchDirectEvent({
        type: 'direct_signal',
        fromId: 'peer-macbook',
        fromName: 'MacBook Pro',
        signal: {
          kind: 'batch_offer',
          batchId: 'batch_kit_1',
          sessionId: 'sess_kit_1',
          folderName: 'design-kit',
          totalSize: 29_779_558,
          files: [
            { fileId: 'f1', name: 'hero-banner.png', relativePath: 'design-kit/hero-banner.png', size: 4_404_019, mime: 'image/png' },
            { fileId: 'f2', name: 'slides-q4.pdf', relativePath: 'design-kit/slides-q4.pdf', size: 13_421_772, mime: 'application/pdf' },
            { fileId: 'f3', name: 'demo-clip.mp4', relativePath: 'design-kit/demo-clip.mp4', size: 11_429_478, mime: 'video/mp4' },
            { fileId: 'f4', name: 'notes.md', relativePath: 'design-kit/notes.md', size: 524_288, mime: 'text/markdown' },
          ],
        },
      });
    });

    const dialog = page.locator('[role="dialog"]');
    await dialog.waitFor({ state: 'visible', timeout: 5000 });

    // Immediate batch_ack sent back to sender
    const ackSignals = await page.evaluate(() => window.__sentSignals);
    assert.equal(ackSignals.length, 1);
    assert.equal(ackSignals[0].signal.kind, 'batch_ack');

    // Uncheck demo-clip.mp4 (f3)
    const f3Checkbox = dialog.locator('[data-testid="batch-row-f3"] input[type="checkbox"]');
    await f3Checkbox.uncheck();

    const statusText = await dialog.locator('[data-testid="direct-drop-status"]').textContent();
    assert.ok(statusText?.includes('3 of 4 selected'), `Expected 3 of 4 selected, got: ${statusText}`);
    const f3RowText = await dialog.locator('[data-testid="batch-row-f3"]').textContent();
    assert.ok(f3RowText?.includes('Skipped'), `Expected Skipped on unchecked row, got: ${f3RowText}`);

    const acceptBtn = dialog.locator('[data-testid="batch-accept-btn"]');
    const acceptLabel = await acceptBtn.textContent();
    assert.ok(acceptLabel?.includes('Accept selected (3'), `Expected Accept selected (3 ...), got: ${acceptLabel}`);

    await assertZeroAxeViolations(page, `batch-incoming-${theme}`);
    await maybeScreenshot(page, `direct-drop-batch-incoming-${theme}.png`);

    // Accept selected -> prompts showDirectoryPicker({ mode: 'readwrite' }) and emits batch_accept with only f1, f2, f4
    await acceptBtn.click();
    await page.waitForFunction(
      () => window.__sentSignals.some((s) => s.signal.kind === 'batch_accept'),
      undefined,
      { timeout: 5000 }
    );
    const pickerCalls = await page.evaluate(() => window.__pickerCalls);
    assert.deepEqual(pickerCalls, [{ mode: 'readwrite' }]);
    const signalsAfterAccept = await page.evaluate(() => window.__sentSignals);
    const acceptSig = signalsAfterAccept.find((s) => s.signal.kind === 'batch_accept');
    assert.ok(acceptSig, 'Expected batch_accept signal');
    assert.deepEqual(acceptSig.signal.acceptedFileIds, ['f1', 'f2', 'f4']);
  } finally {
    await context.close();
  }
}

async function testPartialFailureAndPerFileRetry(browser, baseUrl) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
  });
  try {
    const page = await context.newPage();
    const uploadedFiles = [];
    let failSecondOnce = true;

    await page.route('**/api/direct-pipe/offer', async (route) => {
      const body = route.request().postDataJSON();
      const pipeId = `pipe_${body.fileId}_${uploadedFiles.length + 1}`;
      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          offer: {
            pipeId,
            senderId: 'dev-host',
            senderName: 'Studio Mac',
            targetId: body.targetId,
            filename: body.filename,
            size: body.size,
            contentType: body.contentType,
            batchId: body.batchId,
            fileId: body.fileId,
            expiresAt: Date.now() + 60000,
          },
        }),
      });
    });

    await page.route('**/api/direct-pipe/*/upload', async (route) => {
      const url = route.request().url();
      const match = url.match(/\/api\/direct-pipe\/([^/]+)\/upload/);
      const pipeId = match ? match[1] : 'unknown';
      uploadedFiles.push(pipeId);
      if (pipeId.includes('f_2') && failSecondOnce) {
        failSecondOnce = false;
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Transient network blip' }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, bytes: 1024 }),
      });
    });

    await page.goto(`${baseUrl}/direct-drop-batch.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => typeof window.__openComposer === 'function');

    await page.evaluate(() => {
      window.__sentSignals = [];
      window.__openComposer('peer-pixel', 'Pixel 9 Pro', [
        { name: 'logo.svg', size: 2048, mime: 'image/svg+xml' },
        { name: 'deck.pdf', size: 4096, mime: 'application/pdf' },
        { name: 'readme.md', size: 1024, mime: 'text/markdown' },
      ]);
    });

    const dialog = page.locator('[role="dialog"]');
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    await dialog.locator('[data-testid="direct-composer-submit"]').click();

    // Grab the batchId from the emitted batch_offer and reply with batch_accept (mobile: true -> live relay)
    const offerSig = await page.evaluate(() => window.__sentSignals.find((s) => s.signal.kind === 'batch_offer'));
    assert.ok(offerSig, 'Expected sender to emit batch_offer');

    await page.evaluate((batchId) => {
      window.__dispatchDirectEvent({
        type: 'direct_signal',
        fromId: 'peer-pixel',
        fromName: 'Pixel 9 Pro',
        signal: {
          kind: 'batch_accept',
          batchId,
          acceptedFileIds: ['f_1', 'f_2', 'f_3'],
          mobile: true,
        },
      });
    }, offerSig.signal.batchId);

    // Wait for Retry button on f_2 and Retry failed (1) in footer
    const retryRowBtn = dialog.locator('[data-testid="batch-retry-f_2"]');
    const retryFailedBtn = dialog.locator('[data-testid="batch-retry-failed-btn"]');
    await retryRowBtn.waitFor({ state: 'visible', timeout: 5000 });
    await retryFailedBtn.waitFor({ state: 'visible', timeout: 5000 });

    assert.ok((await dialog.locator('[data-testid="batch-row-f_1"]').textContent())?.includes('Done'));
    assert.ok((await dialog.locator('[data-testid="batch-row-f_3"]').textContent())?.includes('Done'));
    assert.equal(uploadedFiles.length, 3);

    await assertZeroAxeViolations(page, 'batch-partial-failure-light');
    await maybeScreenshot(page, 'direct-drop-batch-retry-light.png');

    // Click inline Retry on f_2 -> only f_2 is re-sent
    await retryRowBtn.click();
    await page.waitForFunction(
      () => document.querySelector('[data-testid="direct-drop-status"]')?.textContent?.includes('Complete'),
      undefined,
      { timeout: 5000 }
    );
    assert.equal(uploadedFiles.length, 4, 'Expected exactly 1 additional upload for retried file f_2');
    assert.ok(uploadedFiles[3].includes('f_2'), `Expected retried upload to be f_2, got ${uploadedFiles[3]}`);
    assert.equal(await retryFailedBtn.count(), 0);
  } finally {
    await context.close();
  }
}

async function testPeerCardDropOpensComposer(browser, baseUrl) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 860 },
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
  });
  try {
    const page = await context.newPage();
    await page.addInitScript(() => {
      localStorage.setItem(
        'airbridge_ui_prefs',
        JSON.stringify({
          accentColor: 'blue',
          confettiEnabled: false,
          soundEnabled: false,
          compactStage: false,
          language: 'en',
          desktopNotificationsEnabled: false,
          autoClearCompletedTransfers: false,
        })
      );
      localStorage.setItem('airbridge_active_tab', 'files');
      localStorage.setItem('airbridge_theme', 'light');
      localStorage.setItem('airbridge_device_id', 'dev-host');
      localStorage.setItem('airbridge_device_name', 'Studio Mac');
    });

    await page.route('**/api/**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({}) });
    });
    await page.route('**/api/info', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          primaryIp: '192.168.1.42',
          port: 5050,
          httpsPort: null,
          mdnsActive: true,
          directDropSupported: true,
          localHostname: 'airbridge.local',
          hostname: 'Studio Mac',
          os: 'macOS',
          isMac: true,
          isHost: true,
          allIps: [{ address: '192.168.1.42', interface: 'en0', isWifi: true }],
        }),
      });
    });
    await page.route('**/api/files', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ files: [] }) });
    });
    await page.route('**/api/share-links', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ links: [] }) });
    });
    await page.route('**/api/update/status', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ updateAvailable: false, currentVersion: '2.0.0' }),
      });
    });
    await page.routeWebSocket('**/ws**', (ws) => {
      const now = Date.now();
      const devices = [
        { id: 'dev-host', name: 'Studio Mac', os: 'macOS', ip: '192.168.1.10', connectedAt: now - 60000, isHost: true },
        { id: 'peer-macbook', name: 'MacBook Pro', os: 'macOS', ip: '192.168.1.18', connectedAt: now - 30000 },
        { id: 'peer-pixel', name: 'Pixel 9 Pro', os: 'Android', ip: '192.168.1.24', connectedAt: now - 20000 },
      ];
      setTimeout(() => {
        try {
          ws.send(
            JSON.stringify({
              type: 'init',
              deviceId: 'dev-host',
              devices,
              roomDirectory: devices.map((d) => ({
                deviceId: d.id,
                roomAlias: null,
                isPinned: false,
                lastKnownName: d.name,
                os: d.os,
                lastSeenAt: d.connectedAt,
                isOnline: true,
                battery: null,
                ip: d.ip,
              })),
              clipboard: [],
              chat: [],
              roomSettings: {
                roomName: 'Studio LAN',
                maxParticipants: 0,
                allowUploads: true,
                allowChat: true,
                allowClipboard: true,
              },
              officeSecurityEnabled: false,
              isAuthenticated: true,
              isHost: true,
              serverInfo: {
                primaryIp: '192.168.1.42',
                port: 5050,
                httpsPort: null,
                mdnsActive: true,
                directDropSupported: true,
                localHostname: 'airbridge.local',
                hostname: 'Studio Mac',
                os: 'macOS',
                isMac: true,
                isHost: true,
                allIps: [{ address: '192.168.1.42', interface: 'en0', isWifi: true }],
              },
            })
          );
        } catch {
          // ignore
        }
      }, 40);
    });

    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    const macbookRow = page.locator('[data-peer-drop-target="peer-macbook"]');
    await macbookRow.waitFor({ state: 'visible', timeout: 15000 });

    // Drop two files directly onto MacBook Pro peer card
    await page.evaluate(() => {
      const row = document.querySelector('[data-peer-drop-target="peer-macbook"]');
      const dt = new DataTransfer();
      dt.items.add(new File([new Uint8Array(4096)], 'hero-banner.png', { type: 'image/png' }));
      dt.items.add(new File([new Uint8Array(8192)], 'slides-q4.pdf', { type: 'application/pdf' }));
      row.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
    });

    const dialog = page.locator('[role="dialog"]');
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    assert.ok((await dialog.textContent())?.includes('Send to MacBook Pro'));
    assert.ok((await dialog.locator('[data-testid="direct-composer-summary"]').textContent())?.includes('2 files'));

    const modeSwitch = dialog.getByTestId('direct-composer-mode-switch');
    const directBtn = modeSwitch.getByRole('button', { name: /Direct Drop \(no disk\)/i });
    const vaultBtn = modeSwitch.getByRole('button', { name: /Room Vault/i });
    assert.equal(await directBtn.getAttribute('aria-pressed'), 'true');
    assert.equal(await vaultBtn.getAttribute('aria-pressed'), 'false');

    await assertZeroAxeViolations(page, 'peer-drop-composer-light');
    await maybeScreenshot(page, 'direct-drop-peer-composer-light.png');

    // Switching to Room Vault updates submit CTA
    await vaultBtn.click();
    assert.equal(await vaultBtn.getAttribute('aria-pressed'), 'true');
    assert.ok((await dialog.locator('[data-testid="direct-composer-submit"]').textContent())?.includes('Upload to Room Vault'));
  } finally {
    await context.close();
  }
}

async function testFolderReceiveDirectoryPickerAndZipFallback(browser, baseUrl) {
  // 1. Desktop Chromium folder picker receives nested identically-named files via HTTP Direct Pipe fetch
  const ctxDir = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
  });
  try {
    const page = await ctxDir.newPage();
    await page.route('**/api/direct-pipe/*/download**', async (route) => {
      const url = route.request().url();
      if (url.includes('pipe_a')) {
        await route.fulfill({
          status: 200,
          headers: {
            'Content-Type': 'text/plain',
            'X-AirBridge-Relative-Path': 'project/a/index.ts',
          },
          body: 'export const a = 1;',
        });
        return;
      }
      await route.fulfill({
        status: 200,
        headers: {
          'Content-Type': 'text/plain',
          'X-AirBridge-Relative-Path': '../project/b/index.ts',
        },
        body: 'export const b = 2;',
      });
    });

    await page.goto(`${baseUrl}/direct-drop-batch.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => typeof window.__dispatchDirectEvent === 'function');

    await page.evaluate(() => {
      localStorage.clear();
      window.__sentSignals = [];
      const written = {};
      window.__writtenFiles = written;
      const makeDir = (prefix) => ({
        name: prefix || 'TargetRoot',
        getDirectoryHandle: async (child) => makeDir(prefix ? `${prefix}/${child}` : child),
        getFileHandle: async (fname, opts) => {
          const full = prefix ? `${prefix}/${fname}` : fname;
          if (!opts?.create) {
            if (Object.prototype.hasOwnProperty.call(written, full)) {
              return { name: fname };
            }
            const err = new Error('NotFound');
            err.name = 'NotFoundError';
            throw err;
          }
          return {
            name: fname,
            createWritable: async () => {
              const parts = [];
              return {
                write: async (chunk) => {
                  parts.push(new Uint8Array(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk)));
                },
                close: async () => {
                  const total = parts.reduce((s, c) => s + c.byteLength, 0);
                  const merged = new Uint8Array(total);
                  let off = 0;
                  for (const p of parts) {
                    merged.set(p, off);
                    off += p.byteLength;
                  }
                  written[full] = new TextDecoder().decode(merged);
                },
              };
            },
          };
        },
      });
      window.showDirectoryPicker = async () => makeDir('');

      window.__dispatchDirectEvent({
        type: 'direct_signal',
        fromId: 'peer-mac',
        fromName: 'MacBook Pro',
        signal: {
          kind: 'batch_offer',
          batchId: 'batch_dir_1',
          sessionId: 'sess_dir_1',
          folderName: 'project',
          totalSize: 38,
          files: [
            { fileId: 'fa', name: 'index.ts', relativePath: 'project/a/index.ts', size: 19, mime: 'text/plain' },
            { fileId: 'fb', name: 'index.ts', relativePath: 'project/b/index.ts', size: 19, mime: 'text/plain' },
          ],
        },
      });
    });

    const dialog = page.locator('[role="dialog"]');
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    // Save as ZIP button should be visible alongside Accept selected
    await dialog.locator('[data-testid="batch-accept-zip-btn"]').waitFor({ state: 'visible', timeout: 5000 });
    await dialog.locator('[data-testid="batch-accept-btn"]').click();

    await page.waitForFunction(
      () => window.__sentSignals.some((s) => s.signal.kind === 'batch_accept'),
      undefined,
      { timeout: 5000 }
    );

    // Emit two HTTP Direct Pipe offers for project/a/index.ts and project/b/index.ts
    await page.evaluate(() => {
      window.__dispatchDirectEvent({
        type: 'direct_pipe_offer',
        downloadToken: 'tok_a',
        offer: {
          pipeId: 'pipe_a',
          senderId: 'peer-mac',
          senderName: 'MacBook Pro',
          targetId: 'self',
          filename: 'index.ts',
          relativePath: 'project/a/index.ts',
          size: 19,
          contentType: 'text/plain',
          batchId: 'batch_dir_1',
          fileId: 'fa',
          expiresAt: Date.now() + 60000,
        },
      });
    });
    await page.waitForFunction(
      () => Object.prototype.hasOwnProperty.call(window.__writtenFiles, 'project/a/index.ts'),
      undefined,
      { timeout: 5000 }
    );

    await page.evaluate(() => {
      window.__dispatchDirectEvent({
        type: 'direct_pipe_offer',
        downloadToken: 'tok_b',
        offer: {
          pipeId: 'pipe_b',
          senderId: 'peer-mac',
          senderName: 'MacBook Pro',
          targetId: 'self',
          filename: 'index.ts',
          relativePath: '../project/b/index.ts',
          size: 19,
          contentType: 'text/plain',
          batchId: 'batch_dir_1',
          fileId: 'fb',
          expiresAt: Date.now() + 60000,
        },
      });
    });
    await page.waitForFunction(
      () => Object.prototype.hasOwnProperty.call(window.__writtenFiles, 'project/b/index.ts'),
      undefined,
      { timeout: 5000 }
    );

    const writtenFiles = await page.evaluate(() => window.__writtenFiles);
    assert.deepEqual(writtenFiles, {
      'project/a/index.ts': 'export const a = 1;',
      'project/b/index.ts': 'export const b = 2;',
    });
  } finally {
    await ctxDir.close();
  }

  // 2. Browser without showDirectoryPicker falls back to a single ZIP archive preserving relative paths
  const ctxZip = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
    acceptDownloads: true,
  });
  try {
    const page = await ctxZip.newPage();
    await page.route('**/api/direct-pipe/*/download**', async (route) => {
      const url = route.request().url();
      const isA = url.includes('pipe_z1');
      await route.fulfill({
        status: 200,
        headers: {
          'Content-Type': 'text/plain',
          'X-AirBridge-Relative-Path': isA ? 'kit/sub1/readme.md' : 'kit/sub2/readme.md',
        },
        body: isA ? 'hello-sub1' : 'hello-sub2',
      });
    });

    await page.goto(`${baseUrl}/direct-drop-batch.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => typeof window.__dispatchDirectEvent === 'function');

    await page.evaluate(() => {
      localStorage.clear();
      window.__sentSignals = [];
      Object.defineProperty(window, 'showDirectoryPicker', {
        value: undefined,
        configurable: true,
        writable: true,
      });
      window.__dispatchDirectEvent({
        type: 'direct_signal',
        fromId: 'peer-safari',
        fromName: 'iPad Air',
        signal: {
          kind: 'batch_offer',
          batchId: 'batch_zip_1',
          sessionId: 'sess_zip_1',
          folderName: 'kit',
          totalSize: 20,
          files: [
            { fileId: 'z1', name: 'readme.md', relativePath: 'kit/sub1/readme.md', size: 10, mime: 'text/plain' },
            { fileId: 'z2', name: 'readme.md', relativePath: 'kit/sub2/readme.md', size: 10, mime: 'text/plain' },
          ],
        },
      });
    });

    const dialog = page.locator('[role="dialog"]');
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    // Without showDirectoryPicker, Save as ZIP button is hidden (Accept directly uses ZIP fallback)
    assert.equal(await dialog.locator('[data-testid="batch-accept-zip-btn"]').count(), 0);
    await dialog.locator('[data-testid="batch-accept-btn"]').click();

    await page.waitForFunction(
      () => window.__sentSignals.some((s) => s.signal.kind === 'batch_accept'),
      undefined,
      { timeout: 5000 }
    );

    const downloadPromise = page.waitForEvent('download', { timeout: 10000 });
    await page.evaluate(() => {
      window.__dispatchDirectEvent({
        type: 'direct_pipe_offer',
        downloadToken: 'tok_z1',
        offer: {
          pipeId: 'pipe_z1',
          senderId: 'peer-safari',
          senderName: 'iPad Air',
          targetId: 'self',
          filename: 'readme.md',
          relativePath: 'kit/sub1/readme.md',
          size: 10,
          contentType: 'text/plain',
          batchId: 'batch_zip_1',
          fileId: 'z1',
          expiresAt: Date.now() + 60000,
        },
      });
    });
    await page.waitForFunction(
      () => document.querySelector('[data-testid="batch-row-z1"]')?.textContent?.includes('Done'),
      undefined,
      { timeout: 5000 }
    );

    await page.evaluate(() => {
      window.__dispatchDirectEvent({
        type: 'direct_pipe_offer',
        downloadToken: 'tok_z2',
        offer: {
          pipeId: 'pipe_z2',
          senderId: 'peer-safari',
          senderName: 'iPad Air',
          targetId: 'self',
          filename: 'readme.md',
          relativePath: 'kit/sub2/readme.md',
          size: 10,
          contentType: 'text/plain',
          batchId: 'batch_zip_1',
          fileId: 'z2',
          expiresAt: Date.now() + 60000,
        },
      });
    });

    const dl = await downloadPromise;
    assert.equal(dl.suggestedFilename(), 'kit.zip');
    const dlPath = await dl.path();
    assert.ok(dlPath, 'Expected downloaded ZIP file path');
    const zipBytes = fs.readFileSync(dlPath);
    // Verify PKZIP header and both nested paths appear inside the archive
    assert.equal(zipBytes[0], 0x50); // 'P'
    assert.equal(zipBytes[1], 0x4b); // 'K'
    const zipAscii = zipBytes.toString('utf8');
    assert.ok(zipAscii.includes('kit/sub1/readme.md'), 'Expected kit/sub1/readme.md in ZIP');
    assert.ok(zipAscii.includes('kit/sub2/readme.md'), 'Expected kit/sub2/readme.md in ZIP');
  } finally {
    await ctxZip.close();
  }
}

async function testBatchAckWaitingAndTimeout(browser, baseUrl) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
  });
  try {
    const page = await context.newPage();
    await page.clock.install();
    await page.goto(`${baseUrl}/direct-drop-batch.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => typeof window.__openComposer === 'function');

    await page.evaluate(() => {
      window.__sentSignals = [];
      window.__openComposer('peer-pixel', 'Pixel 9 Pro', [
        { name: 'logo.svg', size: 2048, mime: 'image/svg+xml' },
        { name: 'deck.pdf', size: 4096, mime: 'application/pdf' },
      ]);
    });

    const dialog = page.locator('[role="dialog"]');
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    await dialog.locator('[data-testid="direct-composer-submit"]').click();

    const offerSig = await page.evaluate(() =>
      window.__sentSignals.find((s) => s.signal.kind === 'batch_offer')
    );
    assert.ok(offerSig, 'Expected initial batch_offer signal');
    const firstBatchId = offerSig.signal.batchId;

    // Waiting subtitle before batch_ack
    const statusBeforeAck = await dialog.locator('[data-testid="direct-drop-status"]').textContent();
    assert.ok(
      statusBeforeAck?.includes('Waiting for Pixel 9 Pro to accept'),
      `Expected waiting subtitle before ack, got: ${statusBeforeAck}`
    );

    // Receive batch_ack -> must keep waiting subtitle (NOT switch to Connecting...)
    await page.evaluate((batchId) => {
      window.__dispatchDirectEvent({
        type: 'direct_signal',
        fromId: 'peer-pixel',
        fromName: 'Pixel 9 Pro',
        signal: { kind: 'batch_ack', batchId },
      });
    }, firstBatchId);

    // Advance past 2.5s legacy fallback timeout -> still waiting, zero legacy invites
    await page.clock.runFor(5000);
    const statusAfterAck = await dialog.locator('[data-testid="direct-drop-status"]').textContent();
    assert.ok(
      statusAfterAck?.includes('Waiting for Pixel 9 Pro to accept'),
      `Expected waiting subtitle to remain after batch_ack, got: ${statusAfterAck}`
    );
    assert.equal(
      await page.evaluate(() => window.__sentSignals.filter((s) => s.signal.kind === 'invite').length),
      0,
      'Expected zero legacy invite signals after batch_ack'
    );

    // Advance past 30s acceptance timeout -> transitions cleanly to timed_out
    await page.clock.runFor(26000);
    const errorText = await dialog.locator('[data-testid="direct-drop-error"]').textContent();
    assert.ok(
      errorText?.includes('Pixel 9 Pro did not respond in time'),
      `Expected timeout error message, got: ${errorText}`
    );
    assert.equal(await dialog.locator('[data-testid^="batch-retry-"]').count(), 0);
    assert.equal(await dialog.locator('[data-testid="batch-retry-failed-btn"]').count(), 0);

    const resendBtn = dialog.locator('[data-testid="batch-resend-btn"]');
    await resendBtn.waitFor({ state: 'visible', timeout: 5000 });
    await assertZeroAxeViolations(page, 'batch-timed-out-light');
    await maybeScreenshot(page, 'direct-drop-batch-timed-out-light.png');

    // Click Resend batch -> emits new batch_offer with fresh batchId and zero invite signals
    await resendBtn.click();
    const signalsAfterResend = await page.evaluate(() => window.__sentSignals);
    const offers = signalsAfterResend.filter((s) => s.signal.kind === 'batch_offer');
    const invites = signalsAfterResend.filter((s) => s.signal.kind === 'invite');
    assert.equal(offers.length, 2, 'Expected second batch_offer on resend');
    assert.notEqual(offers[1].signal.batchId, firstBatchId, 'Expected a fresh batchId on resend');
    assert.equal(invites.length, 0, 'Expected zero legacy invite signals on resend');
    const statusAfterResend = await dialog.locator('[data-testid="direct-drop-status"]').textContent();
    assert.ok(
      statusAfterResend?.includes('Waiting for Pixel 9 Pro to accept'),
      `Expected waiting subtitle after resend, got: ${statusAfterResend}`
    );
  } finally {
    await context.close();
  }
}

async function testDeclineHidesPerRowRetryAndReoffers(browser, baseUrl, theme) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
  });
  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/direct-drop-batch.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => typeof window.__openComposer === 'function');
    await page.evaluate((isDark) => {
      document.documentElement.classList.toggle('dark', isDark);
      window.__sentSignals = [];
      window.__openComposer('peer-pixel', 'Pixel 9 Pro', [
        { name: 'logo.svg', size: 2048, mime: 'image/svg+xml' },
        { name: 'deck.pdf', size: 4096, mime: 'application/pdf' },
      ]);
    }, theme === 'dark');

    const dialog = page.locator('[role="dialog"]');
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    await dialog.locator('[data-testid="direct-composer-submit"]').click();

    const firstOffer = await page.evaluate(() =>
      window.__sentSignals.find((s) => s.signal.kind === 'batch_offer')
    );
    assert.ok(firstOffer, 'Expected batch_offer signal');
    const firstBatchId = firstOffer.signal.batchId;

    await page.evaluate((batchId) => {
      window.__dispatchDirectEvent({
        type: 'direct_signal',
        fromId: 'peer-pixel',
        fromName: 'Pixel 9 Pro',
        signal: { kind: 'batch_ack', batchId },
      });
      window.__dispatchDirectEvent({
        type: 'direct_signal',
        fromId: 'peer-pixel',
        fromName: 'Pixel 9 Pro',
        signal: { kind: 'batch_decline', batchId },
      });
    }, firstBatchId);

    const resendBtn = dialog.locator('[data-testid="batch-resend-btn"]');
    await resendBtn.waitFor({ state: 'visible', timeout: 5000 });

    const errorText = await dialog.locator('[data-testid="direct-drop-error"]').textContent();
    assert.ok(
      errorText?.includes('Pixel 9 Pro declined'),
      `Expected declined error message, got: ${errorText}`
    );
    assert.equal(await dialog.locator('[data-testid^="batch-retry-"]').count(), 0);
    assert.equal(await dialog.locator('[data-testid="batch-retry-failed-btn"]').count(), 0);

    await assertZeroAxeViolations(page, `batch-declined-${theme}`);
    await maybeScreenshot(page, `direct-drop-batch-declined-${theme}.png`);

    await resendBtn.click();
    const signalsAfterResend = await page.evaluate(() => window.__sentSignals);
    const offers = signalsAfterResend.filter((s) => s.signal.kind === 'batch_offer');
    const invites = signalsAfterResend.filter((s) => s.signal.kind === 'invite');
    assert.equal(offers.length, 2, 'Expected a new batch_offer after decline resend');
    assert.notEqual(offers[1].signal.batchId, firstBatchId, 'Expected new batchId after decline resend');
    assert.equal(invites.length, 0, 'Expected zero legacy invite signals after decline resend');
  } finally {
    await context.close();
  }
}

async function testCancelEmitsBatchCancelAndClosesReceiver(browser, baseUrl) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
  });
  try {
    const page = await context.newPage();

    // 1. Sender cancels during awaiting_accept -> emits batch_cancel
    await page.goto(`${baseUrl}/direct-drop-batch.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => typeof window.__openComposer === 'function');

    await page.evaluate(() => {
      window.__sentSignals = [];
      window.__openComposer('peer-pixel', 'Pixel 9 Pro', [
        { name: 'a.txt', size: 512, mime: 'text/plain' },
        { name: 'b.txt', size: 512, mime: 'text/plain' },
      ]);
    });

    const dialog = page.locator('[role="dialog"]');
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    await dialog.locator('[data-testid="direct-composer-submit"]').click();

    const firstOffer = await page.evaluate(() =>
      window.__sentSignals.find((s) => s.signal.kind === 'batch_offer')
    );
    assert.ok(firstOffer);
    await page.evaluate((batchId) => {
      window.__dispatchDirectEvent({
        type: 'direct_signal',
        fromId: 'peer-pixel',
        fromName: 'Pixel 9 Pro',
        signal: { kind: 'batch_ack', batchId },
      });
    }, firstOffer.signal.batchId);

    await dialog.locator('[data-testid="batch-cancel-or-done-btn"]').click();
    await dialog.waitFor({ state: 'hidden', timeout: 5000 });

    const cancelSigAwait = await page.evaluate(() =>
      window.__sentSignals.find((s) => s.signal.kind === 'batch_cancel')
    );
    assert.ok(cancelSigAwait, 'Expected batch_cancel when canceling during awaiting_accept');
    assert.equal(cancelSigAwait.signal.batchId, firstOffer.signal.batchId);

    // 2. Sender cancels during inter-file gap -> emits batch_cancel
    const gapPage = await context.newPage();
    await gapPage.clock.install();
    await gapPage.route('**/api/direct-pipe/offer', async (route) => {
      const body = route.request().postDataJSON();
      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          offer: {
            pipeId: `pipe_${body.fileId}`,
            senderId: 'dev-host',
            senderName: 'Studio Mac',
            targetId: body.targetId,
            filename: body.filename,
            size: body.size,
            contentType: body.contentType,
            batchId: body.batchId,
            fileId: body.fileId,
            expiresAt: Date.now() + 60000,
          },
        }),
      });
    });
    await gapPage.route('**/api/direct-pipe/*/upload', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, bytes: 512 }),
      });
    });

    await gapPage.goto(`${baseUrl}/direct-drop-batch.html`, { waitUntil: 'domcontentloaded' });
    await gapPage.waitForFunction(() => typeof window.__openComposer === 'function');
    await gapPage.evaluate(() => {
      window.__sentSignals = [];
      window.__openComposer('peer-pixel', 'Pixel 9 Pro', [
        { name: 'first.txt', size: 512, mime: 'text/plain' },
        { name: 'second.txt', size: 512, mime: 'text/plain' },
      ]);
    });
    const gapDialog = gapPage.locator('[role="dialog"]');
    await gapDialog.waitFor({ state: 'visible', timeout: 5000 });
    await gapDialog.locator('[data-testid="direct-composer-submit"]').click();

    const gapOffer = await gapPage.evaluate(() =>
      window.__sentSignals.find((s) => s.signal.kind === 'batch_offer')
    );
    assert.ok(gapOffer);

    // Pin wall-clock time first so real-time ticks during Playwright IPC cannot
    // advance the browser clock past pauseTimestamp before pauseAt() runs.
    const pauseTimestamp = Date.now();
    await gapPage.clock.setFixedTime(pauseTimestamp);
    await gapPage.clock.pauseAt(pauseTimestamp);
    await gapPage.evaluate((batchId) => {
      window.__dispatchDirectEvent({
        type: 'direct_signal',
        fromId: 'peer-pixel',
        fromName: 'Pixel 9 Pro',
        signal: {
          kind: 'batch_accept',
          batchId,
          acceptedFileIds: ['f_1', 'f_2'],
          mobile: true,
        },
      });
    }, gapOffer.signal.batchId);

    // Wait until f_1 is Done while f_2 is still Queued (clock freezes the 200ms inter-file gap)
    await gapDialog
      .locator('[data-testid="batch-row-f_1"]')
      .filter({ hasText: 'Done' })
      .waitFor({ state: 'visible', timeout: 5000 });
    const f2Text = await gapDialog.locator('[data-testid="batch-row-f_2"]').textContent();
    assert.ok(f2Text?.includes('Queued'), `Expected f_2 to still be Queued in gap, got: ${f2Text}`);

    await gapDialog.locator('[data-testid="batch-cancel-or-done-btn"]').click();
    await gapDialog.waitFor({ state: 'hidden', timeout: 5000 });

    const gapSignals = await gapPage.evaluate(() => window.__sentSignals);
    const cancelSigGap = gapSignals.find((s) => s.signal.kind === 'batch_cancel');
    assert.ok(
      cancelSigGap,
      `Expected batch_cancel when canceling during inter-file gap, got: ${JSON.stringify(gapSignals)}`
    );
    assert.equal(cancelSigGap.signal.batchId, gapOffer.signal.batchId);
    await gapPage.close();

    // 3. Receiver receives batch_cancel -> closes incoming modal and shows interruption toast
    await page.evaluate(() => {
      window.__sentSignals = [];
      window.__toasts = [];
      window.__dispatchDirectEvent({
        type: 'direct_signal',
        fromId: 'peer-macbook',
        fromName: 'MacBook Pro',
        signal: {
          kind: 'batch_offer',
          batchId: 'batch_cancel_rx',
          sessionId: 'sess_cancel_rx',
          totalSize: 1024,
          files: [
            { fileId: 'f1', name: 'a.png', relativePath: 'a.png', size: 512, mime: 'image/png' },
            { fileId: 'f2', name: 'b.png', relativePath: 'b.png', size: 512, mime: 'image/png' },
          ],
        },
      });
    });

    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    await page.evaluate(() => {
      window.__dispatchDirectEvent({
        type: 'direct_signal',
        fromId: 'peer-macbook',
        fromName: 'MacBook Pro',
        signal: {
          kind: 'batch_cancel',
          batchId: 'batch_cancel_rx',
          sessionId: 'sess_cancel_rx',
        },
      });
    });
    await dialog.waitFor({ state: 'hidden', timeout: 5000 });
    const toasts = await page.evaluate(() => window.__toasts);
    assert.ok(
      toasts.some((item) => item.msg.includes('Transfer interrupted')),
      `Expected Transfer interrupted toast on receiver, got: ${JSON.stringify(toasts)}`
    );
  } finally {
    await context.close();
  }
}

async function testResetAllClearsAcceptedBatchIdRef(browser, baseUrl) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
  });
  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/direct-drop-batch.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => typeof window.__dispatchDirectEvent === 'function');

    // Session 1: accept batch_stale_1, then cancel/close (triggers resetAll)
    await page.evaluate(() => {
      localStorage.clear();
      window.__sentSignals = [];
      window.__dispatchDirectEvent({
        type: 'direct_signal',
        fromId: 'peer-macbook',
        fromName: 'MacBook Pro',
        signal: {
          kind: 'batch_offer',
          batchId: 'batch_stale_1',
          sessionId: 'sess_stale_1',
          totalSize: 1024,
          files: [
            { fileId: 'f1', name: 'a.png', relativePath: 'a.png', size: 1024, mime: 'image/png' },
          ],
        },
      });
    });

    const dialog = page.locator('[role="dialog"]');
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    await dialog.locator('[data-testid="batch-accept-btn"]').click();
    await dialog.locator('[data-testid="batch-cancel-or-done-btn"]').click();
    await dialog.waitFor({ state: 'hidden', timeout: 5000 });

    // Session 2: a subsequent invite referencing the old batchId must NOT auto-accept
    await page.evaluate(() => {
      window.__sentSignals = [];
      window.__dispatchDirectEvent({
        type: 'direct_signal',
        fromId: 'peer-macbook',
        fromName: 'MacBook Pro',
        signal: {
          kind: 'invite',
          sessionId: 'sess_stale_2',
          batchId: 'batch_stale_1',
          fileId: 'f1',
          name: 'stale-check.png',
          size: 1024,
          mime: 'image/png',
        },
      });
    });

    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    const acceptButton = dialog.getByRole('button', { name: 'Accept' });
    await acceptButton.waitFor({ state: 'visible', timeout: 5000 });
    const autoAcceptedSignals = await page.evaluate(() =>
      window.__sentSignals.filter((s) => s.signal.kind === 'accept')
    );
    assert.equal(
      autoAcceptedSignals.length,
      0,
      'Expected consecutive session after resetAll NOT to auto-accept using stale acceptedBatchIdRef'
    );
  } finally {
    await context.close();
  }
}

async function testIncomingOfferThumbnailsAndFallback(browser, baseUrl, theme) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
  });
  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/direct-drop-batch.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => typeof window.__dispatchDirectEvent === 'function');

    // Generate two distinct valid raster thumbnails inside the browser canvas
    const { thumbSunset, thumbOcean, brokenPng } = await page.evaluate((isDark) => {
      document.documentElement.classList.toggle('dark', isDark);
      localStorage.clear();
      window.__sentSignals = [];

      const makeThumb = (c1, c2) => {
        const canvas = document.createElement('canvas');
        canvas.width = 96;
        canvas.height = 96;
        const ctx = canvas.getContext('2d');
        const grad = ctx.createLinearGradient(0, 0, 96, 96);
        grad.addColorStop(0, c1);
        grad.addColorStop(1, c2);
        ctx.fillStyle = grad;
        ctx.fillRect(0, 0, 96, 96);
        ctx.fillStyle = 'rgba(255,255,255,0.85)';
        ctx.beginPath();
        ctx.arc(48, 42, 18, 0, Math.PI * 2);
        ctx.fill();
        return canvas.toDataURL('image/webp', 0.8);
      };

      return {
        thumbSunset: makeThumb('#f97316', '#db2777'),
        thumbOcean: makeThumb('#0284c7', '#10b981'),
        // Valid base64 PNG prefix but invalid image bytes so <img> triggers onError
        brokenPng: 'data:image/png;base64,AAAA',
      };
    }, theme === 'dark');

    // 1. Incoming batch offer with valid thumbnails, a broken thumbnail, an SVG injection attempt, and a non-image file
    await page.evaluate(
      ({ thumbSunset, thumbOcean, brokenPng }) => {
        window.__dispatchDirectEvent({
          type: 'direct_signal',
          fromId: 'peer-iphone',
          fromName: 'iPhone 16 Pro',
          signal: {
            kind: 'batch_offer',
            batchId: 'batch_thumbs_1',
            sessionId: 'sess_thumbs_1',
            folderName: 'DCIM',
            totalSize: 12_450_000,
            files: [
              {
                fileId: 'p1',
                name: 'IMG_4821.JPG',
                relativePath: 'DCIM/IMG_4821.JPG',
                size: 4_200_000,
                mime: 'image/jpeg',
                thumbnailDataUrl: thumbSunset,
              },
              {
                fileId: 'p2',
                name: 'IMG_4822.JPG',
                relativePath: 'DCIM/IMG_4822.JPG',
                size: 3_850_000,
                mime: 'image/jpeg',
                thumbnailDataUrl: thumbOcean,
              },
              {
                fileId: 'p3',
                name: 'IMG_4823.JPG',
                relativePath: 'DCIM/IMG_4823.JPG',
                size: 2_900_000,
                mime: 'image/jpeg',
                thumbnailDataUrl: brokenPng,
              },
              {
                fileId: 'p4',
                name: 'IMG_4824.JPG',
                relativePath: 'DCIM/IMG_4824.JPG',
                size: 1_500_000,
                mime: 'image/jpeg',
                thumbnailDataUrl: 'data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+',
              },
            ],
          },
        });
      },
      { thumbSunset, thumbOcean, brokenPng }
    );

    const dialog = page.locator('[role="dialog"]');
    await dialog.waitFor({ state: 'visible', timeout: 5000 });

    // Valid rows render thumbnail <img> previews
    const p1Thumb = dialog.locator('[data-testid="batch-row-thumb-p1"]');
    const p2Thumb = dialog.locator('[data-testid="batch-row-thumb-p2"]');
    await p1Thumb.waitFor({ state: 'visible', timeout: 5000 });
    await p2Thumb.waitFor({ state: 'visible', timeout: 5000 });

    // Broken image bytes (p3) fall back to icon after onError; SVG (p4) is stripped immediately
    await page.waitForFunction(
      () => !document.querySelector('[data-testid="batch-row-thumb-p3"]'),
      undefined,
      { timeout: 5000 }
    );
    assert.equal(await dialog.locator('[data-testid="batch-row-thumb-p4"]').count(), 0);
    assert.ok(
      (await dialog.locator('[data-testid="batch-row-p3"] svg').count()) >= 1,
      'Expected fallback file icon on broken thumbnail row p3'
    );
    assert.ok(
      (await dialog.locator('[data-testid="batch-row-p4"] svg').count()) >= 1,
      'Expected fallback file icon on stripped SVG thumbnail row p4'
    );

    await assertZeroAxeViolations(page, `batch-incoming-thumbs-${theme}`);
    await maybeScreenshot(page, `direct-drop-batch-thumbs-${theme}.png`);

    // Close batch modal
    await dialog.getByRole('button', { name: 'Decline' }).click();
    await dialog.waitFor({ state: 'hidden', timeout: 5000 });

    // 2. Legacy single-file incoming invite with thumbnail preview above filename
    await page.evaluate((thumb) => {
      window.__dispatchDirectEvent({
        type: 'direct_signal',
        fromId: 'peer-iphone',
        fromName: 'iPhone 16 Pro',
        signal: {
          kind: 'invite',
          sessionId: 'sess_single_thumb_1',
          name: 'IMG_5001.JPG',
          size: 3_145_728,
          mime: 'image/jpeg',
          thumbnailDataUrl: thumb,
        },
      });
    }, thumbSunset);

    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    const singleThumb = dialog.locator('[data-testid="direct-drop-incoming-thumb"]');
    await singleThumb.waitFor({ state: 'visible', timeout: 5000 });
    await assertZeroAxeViolations(page, `single-incoming-thumb-${theme}`);
    await maybeScreenshot(page, `direct-drop-single-thumb-${theme}.png`);

    // Decline single invite
    await dialog.getByRole('button', { name: 'Decline' }).click();
    await dialog.waitFor({ state: 'hidden', timeout: 5000 });
  } finally {
    await context.close();
  }
}

async function testSenderGeneratesAndReusesOfferThumbnails(browser, baseUrl) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
  });
  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/direct-drop-batch.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => typeof window.__openComposerWithFiles === 'function');

    await page.evaluate(async () => {
      window.__sentSignals = [];
      const canvas = document.createElement('canvas');
      canvas.width = 320;
      canvas.height = 240;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#0ea5e9';
      ctx.fillRect(0, 0, 320, 240);
      ctx.fillStyle = '#facc15';
      ctx.fillRect(80, 60, 160, 120);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
      const photo = new File([blob], 'IMG_7777.png', { type: 'image/png' });
      const svg = new File(['<svg xmlns="http://www.w3.org/2000/svg"></svg>'], 'icon.svg', {
        type: 'image/svg+xml',
      });
      window.__openComposerWithFiles('peer-pixel', 'Pixel 9 Pro', [
        { file: photo, relativePath: 'Camera/IMG_7777.png' },
        { file: svg, relativePath: 'Camera/icon.svg' },
      ]);
    });

    const dialog = page.locator('[role="dialog"]');
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    await dialog.locator('[data-testid="direct-composer-submit"]').click();

    await page.waitForFunction(
      () => window.__sentSignals.some((s) => s.signal.kind === 'batch_offer'),
      undefined,
      { timeout: 5000 }
    );

    const firstOffer = await page.evaluate(() =>
      window.__sentSignals.find((s) => s.signal.kind === 'batch_offer')
    );
    assert.ok(firstOffer, 'Expected batch_offer with generated thumbnail');
    const photoItem = firstOffer.signal.files.find((f) => f.name === 'IMG_7777.png');
    const svgItem = firstOffer.signal.files.find((f) => f.name === 'icon.svg');
    assert.ok(
      typeof photoItem?.thumbnailDataUrl === 'string' &&
        /^data:image\/(webp|jpeg);base64,/.test(photoItem.thumbnailDataUrl) &&
        photoItem.thumbnailDataUrl.length <= 12 * 1024,
      `Expected bounded webp/jpeg thumbnailDataUrl for IMG_7777.png, got: ${photoItem?.thumbnailDataUrl?.slice(0, 40)}`
    );
    assert.equal(svgItem?.thumbnailDataUrl, undefined, 'Expected SVG file to have no thumbnailDataUrl');

    // Decline and resend -> stored thumbnail should be reused on the new batch_offer
    await page.evaluate((batchId) => {
      window.__dispatchDirectEvent({
        type: 'direct_signal',
        fromId: 'peer-pixel',
        fromName: 'Pixel 9 Pro',
        signal: { kind: 'batch_ack', batchId },
      });
      window.__dispatchDirectEvent({
        type: 'direct_signal',
        fromId: 'peer-pixel',
        fromName: 'Pixel 9 Pro',
        signal: { kind: 'batch_decline', batchId },
      });
    }, firstOffer.signal.batchId);

    const resendBtn = dialog.locator('[data-testid="batch-resend-btn"]');
    await resendBtn.waitFor({ state: 'visible', timeout: 5000 });
    await resendBtn.click();

    const offers = await page.evaluate(() =>
      window.__sentSignals.filter((s) => s.signal.kind === 'batch_offer')
    );
    assert.equal(offers.length, 2, 'Expected second batch_offer on resend');
    assert.equal(
      offers[1].signal.files[0].thumbnailDataUrl,
      photoItem.thumbnailDataUrl,
      'Expected resend batch_offer to reuse stored thumbnailDataUrl'
    );
  } finally {
    await context.close();
  }
}

async function run() {
  const { server, baseUrl } = await startServer();
  const browser = await chromium.launch({
    headless: true,
    executablePath: resolveChromiumExecutable(),
    args: ['--no-sandbox', '--disable-gpu'],
  });
  try {
    await testIncomingSelectiveAccept(browser, baseUrl, 'light');
    await testIncomingSelectiveAccept(browser, baseUrl, 'dark');
    await testFolderReceiveDirectoryPickerAndZipFallback(browser, baseUrl);
    await testPartialFailureAndPerFileRetry(browser, baseUrl);
    await testPeerCardDropOpensComposer(browser, baseUrl);
    await testBatchAckWaitingAndTimeout(browser, baseUrl);
    await testDeclineHidesPerRowRetryAndReoffers(browser, baseUrl, 'light');
    await testDeclineHidesPerRowRetryAndReoffers(browser, baseUrl, 'dark');
    await testCancelEmitsBatchCancelAndClosesReceiver(browser, baseUrl);
    await testResetAllClearsAcceptedBatchIdRef(browser, baseUrl);
    await testIncomingOfferThumbnailsAndFallback(browser, baseUrl, 'light');
    await testIncomingOfferThumbnailsAndFallback(browser, baseUrl, 'dark');
    await testSenderGeneratesAndReusesOfferThumbnails(browser, baseUrl);
    console.log('directDropBatchSession.test.mjs: all assertions passed!');
  } finally {
    await browser.close();
    await server.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
