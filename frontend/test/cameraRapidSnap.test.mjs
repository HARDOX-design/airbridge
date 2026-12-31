import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');
const captureScreenshots = process.env.CAPTURE_SCREENSHOTS === '1';

function resolveChromiumExecutable() {
  const candidates = [
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

// 1x1 PNG sample buffer (valid image for DataURL preview)
const SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const HARNESS_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>AirBridge CameraRapidSnap Harness</title>
  </head>
  <body class="bg-[#F8FAFC] dark:bg-[#0B0F17] min-h-screen">
    <div id="root"></div>
    <script type="module" src="/@camera-rapid-snap-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useState, useEffect, useCallback } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, MotionConfig, domAnimation } from 'framer-motion';
import '/src/index.css';
import { I18nProvider, useTranslation } from '/src/i18n/index.ts';
import { CameraRapidSnap } from '/src/components/CameraRapidSnap.tsx';

function HarnessInner() {
  const params = new URLSearchParams(window.location.search);
  const initialLang = params.get('lang') || 'en';
  const theme = params.get('theme') === 'dark' ? 'dark' : 'light';
  const { setLanguagePreference } = useTranslation();

  const [isOpen, setIsOpen] = useState(true);
  const [toasts, setToasts] = useState([]);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
  }, [theme]);

  useEffect(() => {
    setLanguagePreference(initialLang);
  }, [initialLang, setLanguagePreference]);

  const showToast = useCallback((msg, type = 'info') => {
    setToasts((prev) => [...prev, { msg, type }]);
    window.__CAMERA_SNAP_TOASTS__ = [...(window.__CAMERA_SNAP_TOASTS__ || []), { msg, type }];
  }, []);

  window.__CAMERA_SNAP_OPEN__ = () => setIsOpen(true);

  return React.createElement(
    'div',
    { className: 'min-h-screen p-4 bg-[#F8FAFC] dark:bg-[#0B0F17] text-[#0F1115] dark:text-[#F3F4F6]' },
    React.createElement(
      'div',
      { 'data-testid': 'harness-status', className: 'text-xs' },
      isOpen ? 'open' : 'closed'
    ),
    React.createElement(
      'button',
      {
        type: 'button',
        'data-testid': 'reopen-modal-btn',
        onClick: () => setIsOpen(true),
        className: 'mt-2 px-3 py-1.5 rounded-lg bg-blue-600 text-white text-xs',
      },
      'Reopen'
    ),
    React.createElement(
      'div',
      { 'data-testid': 'toast-log', className: 'sr-only' },
      JSON.stringify(toasts)
    ),
    React.createElement(CameraRapidSnap, {
      isOpen,
      onClose: () => setIsOpen(false),
      deviceName: 'Pixel 9 Pro',
      showToast,
      confettiEnabled: false,
    })
  );
}

function HarnessRoot() {
  return React.createElement(
    LazyMotion,
    { features: domAnimation },
    React.createElement(
      MotionConfig,
      { reducedMotion: 'always' },
      React.createElement(
        I18nProvider,
        null,
        React.createElement(HarnessInner)
      )
    )
  );
}

createRoot(document.getElementById('root')).render(React.createElement(HarnessRoot));
`;

async function startHarnessServer() {
  const server = await createServer({
    root: frontendRoot,
    configFile: path.join(frontendRoot, 'vite.config.ts'),
    logLevel: 'silent',
    server: { host: '127.0.0.1', port: 0 },
    plugins: [
      {
        name: 'camera-rapid-snap-harness',
        configureServer(viteServer) {
          viteServer.middlewares.use(async (req, res, next) => {
            if (req.url && req.url.split('?')[0] === '/camera-snap-harness') {
              const transformed = await viteServer.transformIndexHtml(req.url, HARNESS_HTML);
              res.statusCode = 200;
              res.setHeader('Content-Type', 'text/html');
              res.end(transformed);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/@camera-rapid-snap-harness') return '\0camera-rapid-snap-harness';
          return null;
        },
        load(id) {
          if (id === '\0camera-rapid-snap-harness') return HARNESS_ENTRY;
          return null;
        },
      },
    ],
  });
  await server.listen();
  const address = server.httpServer.address();
  const port = typeof address === 'object' && address ? address.port : 5173;
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

async function runTests() {
  const { server, baseUrl } = await startHarnessServer();
  const executablePath = resolveChromiumExecutable();
  const browser = await chromium.launch({
    headless: true,
    executablePath,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });

  try {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();

    // Scenario 1: Shutter state, post-capture Send Photo CTA, Receive Review pending + Cancel + Approve
    let preflightMode = 'pending-then-cancel';
    let statusPollCount = 0;
    let lastUploadToken = null;
    let releasePendingPoll = null;

    await page.route('**/api/upload-preflight', async (route) => {
      if (preflightMode === 'pending-then-cancel' || preflightMode === 'pending-then-approve') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ status: 'pending', sessionId: 'sess-ui-1' }),
        });
        return;
      }
      if (preflightMode === 'decline') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ status: 'pending', sessionId: 'sess-ui-decline' }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ status: 'approved', transferToken: 'tok-direct-507' }),
      });
    });

    await page.route('**/api/upload-preflight/*/status*', async (route) => {
      statusPollCount += 1;
      if (preflightMode === 'pending-then-cancel') {
        await new Promise((resolve) => {
          releasePendingPoll = resolve;
          setTimeout(resolve, 4000);
        });
        try {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ status: 'pending' }),
          });
        } catch {
          // Route may already be aborted by Cancel button
        }
        return;
      }
      if (preflightMode === 'pending-then-approve') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ status: 'approved', transferToken: 'tok-approved-123' }),
        });
        return;
      }
      if (preflightMode === 'decline') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ status: 'declined', errorCode: 'PREFLIGHT_TRANSFER_DECLINED' }),
        });
      }
    });

    await page.route('**/api/upload-snap', async (route) => {
      lastUploadToken = route.request().headers()['x-airbridge-preflight-token'] || null;
      if (preflightMode === 'disk-507') {
        await route.fulfill({
          status: 507,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Insufficient disk space on host storage' }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true }),
      });
    });

    await page.goto(`${baseUrl}/camera-snap-harness?lang=en&theme=light`, {
      waitUntil: 'networkidle',
    });

    // Verify initial shutter state copy
    await page.getByText('Rapid Camera Snap').waitFor({ state: 'visible' });
    await page.getByText('Capture & Beam').waitFor({ state: 'visible' });
    await page.getByText('Tap to open camera and take picture').waitFor({ state: 'visible' });

    // Select a photo via hidden file input
    const sampleBuffer = Buffer.from(SAMPLE_PNG_BASE64, 'base64');
    const fileInput = page.locator('input[type="file"]');
    await fileInput.setInputFiles({
      name: 'receipt.png',
      mimeType: 'image/png',
      buffer: sampleBuffer,
    });

    // Verify post-capture CTA is "Send Photo" (NOT "Capture & Beam")
    await page.getByRole('button', { name: 'Send Photo' }).waitFor({ state: 'visible' });
    assert.equal(await page.getByText('Capture & Beam').count(), 0);

    // Fill optional note
    const noteInput = page.getByPlaceholder('Optional label (e.g. Receipt, Passport, Note)...');
    await noteInput.fill('Receipt - Team Lunch');

    // Click Send Photo -> Receive Review pending banner appears
    await page.getByRole('button', { name: 'Send Photo' }).click();
    const pendingBanner = page.getByTestId('camera-snap-pending-banner');
    await pendingBanner.waitFor({ state: 'visible' });
    await page.getByText('Waiting for host approval...').waitFor({ state: 'visible' });
    await page.getByText('Receive Review is active on Host Vault').waitFor({ state: 'visible' });

    if (captureScreenshots) {
      await page.screenshot({ path: '/tmp/camera-rapid-snap-pending-mobile.png' });
    }

    // Cancel during host approval -> stops polling, keeps modal open, preview + note intact
    await pendingBanner.getByRole('button', { name: 'Cancel' }).click();
    if (releasePendingPoll) releasePendingPoll();
    await pendingBanner.waitFor({ state: 'hidden' });
    assert.equal(await page.getByTestId('harness-status').textContent(), 'open');
    assert.equal(await noteInput.inputValue(), 'Receipt - Team Lunch');
    assert.equal(await page.getByRole('button', { name: 'Send Photo' }).isEnabled(), true);
    assert.equal(await page.getByRole('button', { name: 'Retake' }).isEnabled(), true);

    // Scenario 2: Declined Receive Review shows inline error banner + error toast, preserves preview & note
    preflightMode = 'decline';
    await page.getByRole('button', { name: 'Send Photo' }).click();
    const errorBanner = page.getByTestId('camera-snap-error-banner');
    await errorBanner.waitFor({ state: 'visible' });
    assert.match(
      (await errorBanner.textContent()) || '',
      /declined by the host/i
    );
    assert.equal(await noteInput.inputValue(), 'Receipt - Team Lunch');
    await page.getByRole('button', { name: 'Retry Send' }).waitFor({ state: 'visible' });

    let toasts = await page.evaluate(() => window.__CAMERA_SNAP_TOASTS__ || []);
    assert.equal(toasts[toasts.length - 1]?.type, 'error');

    // Scenario 3: HTTP 507 disk quota error shows server message inline + error toast
    preflightMode = 'disk-507';
    await errorBanner.getByRole('button', { name: 'Retry' }).click();
    await errorBanner.getByText('Insufficient disk space on host storage').waitFor({ state: 'visible' });
    assert.equal(await noteInput.inputValue(), 'Receipt - Team Lunch');

    if (captureScreenshots) {
      await page.screenshot({ path: '/tmp/camera-rapid-snap-error-mobile.png' });
    }

    toasts = await page.evaluate(() => window.__CAMERA_SNAP_TOASTS__ || []);
    assert.equal(toasts[toasts.length - 1]?.type, 'error');
    assert.equal(toasts[toasts.length - 1]?.msg, 'Insufficient disk space on host storage');

    // Scenario 4: Clear photo resets fileInput.value = '' so re-selecting same file triggers onChange
    await page.getByRole('button', { name: 'Clear photo' }).click();
    assert.equal(await fileInput.evaluate((el) => el.value), '');
    await fileInput.setInputFiles({
      name: 'receipt.png',
      mimeType: 'image/png',
      buffer: sampleBuffer,
    });
    await page.getByRole('button', { name: 'Send Photo' }).waitFor({ state: 'visible' });

    // Scenario 5: Approved Receive Review attaches X-Airbridge-Preflight-Token, emits success toast, closes modal
    preflightMode = 'pending-then-approve';
    await page.getByRole('button', { name: 'Send Photo' }).click();
    await page.waitForFunction(
      () => document.querySelector('[data-testid="harness-status"]')?.textContent === 'closed'
    );
    assert.equal(lastUploadToken, 'tok-approved-123');
    assert.ok(statusPollCount >= 1);
    toasts = await page.evaluate(() => window.__CAMERA_SNAP_TOASTS__ || []);
    assert.equal(toasts[toasts.length - 1]?.type, 'success');
    assert.equal(toasts[toasts.length - 1]?.msg, 'Photo beamed straight to your Host Vault');

    // Scenario 6: RTL Arabic localization renders localized copy with zero English strings
    await page.goto(`${baseUrl}/camera-snap-harness?lang=ar&theme=light`, {
      waitUntil: 'networkidle',
    });
    await page.getByText('التقاط سريع بالكاميرا').waitFor({ state: 'visible' });
    await page.getByText('انقر لفتح الكاميرا والتقاط صورة').waitFor({ state: 'visible' });
    await page.locator('input[type="file"]').setInputFiles({
      name: 'receipt.png',
      mimeType: 'image/png',
      buffer: sampleBuffer,
    });
    await page.getByRole('button', { name: 'إرسال الصورة' }).waitFor({ state: 'visible' });
    await page.getByRole('button', { name: 'إعادة الالتقاط' }).waitFor({ state: 'visible' });
    preflightMode = 'pending-then-cancel';
    await page.getByRole('button', { name: 'إرسال الصورة' }).click();
    await page.getByText('بانتظار موافقة المضيف...').waitFor({ state: 'visible' });

    if (captureScreenshots) {
      await page.screenshot({ path: '/tmp/camera-rapid-snap-ar-mobile.png' });
    }
    if (releasePendingPoll) releasePendingPoll();

    console.log('PASS: CameraRapidSnap preflight, error handling, reset, and i18n checks succeeded.');
  } finally {
    await browser.close();
    await server.close();
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
