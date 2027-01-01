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

// Minimal 1x1 PNG bytes for deterministic test captures
const SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

const HARNESS_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>AirBridge CameraRapidSnap Shared Upload Pipeline Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@camera-rapid-snap-harness.tsx"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useState, useEffect, useCallback } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, MotionConfig, domAnimation } from 'framer-motion';
import '/src/index.css';
import { I18nProvider, useTranslation } from '/src/i18n/index.ts';
import { LiveAnnouncerProvider } from '/src/components/LiveAnnouncer.tsx';
import { TransferManagerProvider } from '/src/contexts/TransferManagerContext.tsx';
import { useTransferManager } from '/src/hooks/useTransferManager.ts';
import { CameraRapidSnap } from '/src/components/CameraRapidSnap.tsx';
import { TransferTray } from '/src/components/TransferTray.tsx';

function HarnessInner() {
  const { t } = useTranslation();
  const [isCameraOpen, setIsCameraOpen] = useState(true);
  const [toasts, setToasts] = useState([]);
  const { jobs, enqueueUpload, setCallbacks } = useTransferManager();

  const showToast = useCallback((message, type = 'info') => {
    setToasts((prev) => [...prev, { message, type }]);
  }, []);

  useEffect(() => {
    setCallbacks({ onToast: showToast });
  }, [setCallbacks, showToast]);

  const handleSendSnap = useCallback(
    (files) => {
      if (!files.length) return;
      enqueueUpload({
        items: files,
        sender: 'Pixel 9 Pro',
        label: files[0].file.name,
        targetIds: [],
      });
    },
    [enqueueUpload]
  );

  return (
    <div className="min-h-screen bg-[#F8FAFC] dark:bg-[#0B0D12] text-[#0F1115] dark:text-[#F3F4F6] p-4 pb-44">
      <header className="flex items-center justify-between pb-3 mb-4 border-b border-black/[0.08] dark:border-white/[0.08]">
        <div className="flex items-center gap-2">
          <span className="font-display font-bold text-base">AirBridge</span>
          <span className="text-[11px] px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 font-medium">
            Host Vault
          </span>
        </div>
        <button
          type="button"
          data-testid="open-camera-btn"
          onClick={() => setIsCameraOpen(true)}
          className="ab-btn ab-btn-ghost h-8 px-3 text-xs"
        >
          {t('camera.title')}
        </button>
      </header>

      <main className="space-y-3">
        <p className="text-xs font-semibold uppercase tracking-wider text-[#64748B] dark:text-[#94A3B8]">
          Shared Files (2)
        </p>
        <div className="rounded-xl border border-black/[0.08] dark:border-white/[0.08] bg-white dark:bg-[#131722] divide-y divide-black/[0.06] dark:divide-white/[0.06]">
          <div className="px-4 py-3 text-sm font-medium">Q3_Product_Roadmap.pdf</div>
          <div className="px-4 py-3 text-sm font-medium">Whiteboard_Architecture.png</div>
        </div>

        <div data-testid="toast-log" className="space-y-1.5 pt-2">
          {toasts.map((toast, idx) => (
            <div
              key={idx}
              data-testid="toast-item"
              data-toast-type={toast.type}
              className="text-xs px-3 py-2 rounded-lg border"
              style={{
                borderColor:
                  toast.type === 'error'
                    ? 'rgba(244, 63, 94, 0.35)'
                    : toast.type === 'success'
                      ? 'rgba(16, 185, 129, 0.35)'
                      : 'var(--border)',
                background:
                  toast.type === 'error'
                    ? 'rgba(244, 63, 94, 0.08)'
                    : toast.type === 'success'
                      ? 'rgba(16, 185, 129, 0.08)'
                      : 'var(--surface)',
              }}
            >
              {toast.message}
            </div>
          ))}
        </div>
      </main>

      {jobs.length > 0 && <TransferTray showToast={showToast} />}

      {isCameraOpen && (
        <CameraRapidSnap
          isOpen={isCameraOpen}
          onClose={() => setIsCameraOpen(false)}
          onSendSnap={handleSendSnap}
        />
      )}
    </div>
  );
}

createRoot(document.getElementById('root')).render(
  <LazyMotion features={domAnimation}>
    <MotionConfig reducedMotion="user">
      <I18nProvider>
        <LiveAnnouncerProvider>
          <TransferManagerProvider>
            <HarnessInner />
          </TransferManagerProvider>
        </LiveAnnouncerProvider>
      </I18nProvider>
    </MotionConfig>
  </LazyMotion>
);
`;

function createHarnessPlugin() {
  return {
    name: 'camera-rapid-snap-harness',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if (req.url === '/camera-rapid-snap-harness.html') {
          const html = await server.transformIndexHtml(req.url, HARNESS_HTML);
          res.statusCode = 200;
          res.setHeader('Content-Type', 'text/html');
          res.end(html);
          return;
        }
        next();
      });
    },
    resolveId(id) {
      if (id === '/@camera-rapid-snap-harness.tsx') return id;
      return null;
    },
    load(id) {
      if (id === '/@camera-rapid-snap-harness.tsx') return HARNESS_ENTRY;
      return null;
    },
  };
}

function parseCssColor(colorStr) {
  const match = String(colorStr).match(
    /rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/
  );
  if (!match) {
    throw new Error(`Unable to parse computed CSS color: ${colorStr}`);
  }
  return {
    r: Number(match[1]),
    g: Number(match[2]),
    b: Number(match[3]),
    a: match[4] === undefined ? 1 : Number(match[4]),
  };
}

function compositeOver(fg, bg) {
  const alpha = fg.a + bg.a * (1 - fg.a);
  if (alpha === 0) return { r: 0, g: 0, b: 0, a: 0 };
  return {
    r: (fg.r * fg.a + bg.r * bg.a * (1 - fg.a)) / alpha,
    g: (fg.g * fg.a + bg.g * bg.a * (1 - fg.a)) / alpha,
    b: (fg.b * fg.a + bg.b * bg.a * (1 - fg.a)) / alpha,
    a: alpha,
  };
}

function relativeLuminance(rgb) {
  const toLinear = (channel) => {
    const s = channel / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * toLinear(rgb.r) + 0.7152 * toLinear(rgb.g) + 0.0722 * toLinear(rgb.b);
}

function contrastRatio(fgColor, bgColor) {
  const bg = parseCssColor(bgColor);
  const fg = compositeOver(parseCssColor(fgColor), bg);
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

async function run() {
  const viteServer = await createServer({
    root: frontendRoot,
    configFile: path.join(frontendRoot, 'vite.config.ts'),
    plugins: [createHarnessPlugin()],
    server: { host: '127.0.0.1', port: 0, strictPort: false },
    logLevel: 'silent',
    optimizeDeps: { force: false },
  });

  await viteServer.listen();
  const address = viteServer.httpServer.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const executablePath = resolveChromiumExecutable();
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });

  const samplePath = path.join('/tmp', `airbridge-camera-snap-test-${Date.now()}.png`);
  fs.writeFileSync(samplePath, Buffer.from(SAMPLE_PNG_BASE64, 'base64'));

  try {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    page.on('pageerror', (err) => console.error('PAGEERROR:', err));

    let preflightDecision = 'hold';
    let sessionSeq = 0;
    const uploadHeadersSeen = [];
    const uploadSnapHits = [];

    await page.route('**/api/upload-snap', async (route) => {
      uploadSnapHits.push(route.request().url());
      await route.fulfill({ status: 500, body: 'Should not call /api/upload-snap' });
    });

    await page.route('**/api/upload-preflight', async (route) => {
      sessionSeq += 1;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ status: 'pending', sessionId: `snap_sess_${sessionSeq}` }),
      });
    });

    await page.route('**/api/upload-preflight/*/status*', async (route) => {
      if (preflightDecision === 'hold') {
        await new Promise((r) => setTimeout(r, 120));
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ status: 'pending' }),
        });
        return;
      }
      if (preflightDecision === 'approve') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            status: 'approved',
            transferToken: `tok_snap_${sessionSeq}`,
          }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          status: 'declined',
          errorCode: 'PREFLIGHT_TRANSFER_DECLINED',
          error: 'Transfer declined by host',
        }),
      });
    });

    await page.route('**/api/upload', async (route) => {
      uploadHeadersSeen.push(route.request().headers());
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          files: [{ name: 'Receipt - Team Lunch.png', size: 68 }],
        }),
      });
    });

    await page.goto(`${baseUrl}/camera-rapid-snap-harness.html`, { waitUntil: 'networkidle' });

    // 1. Verify localized initial modal state and WCAG 2.2 AA contrast across light & dark themes
    const dialog = page.getByRole('dialog');
    await dialog.waitFor({ state: 'visible' });
    const captureBtn = dialog.getByRole('button', { name: 'Capture & Beam' });
    const subtitle = dialog.getByText('Capture photos directly from your camera into the shared vault.');
    const tapHint = dialog.getByText('Tap to open camera and take picture');
    assert.ok(await captureBtn.isVisible(), 'Expected camera.capture on initial shutter');
    assert.ok(await tapHint.isVisible(), 'Expected localized camera.tapHint');

    // Temporarily disable CSS transitions so computed colors settle deterministically across theme switches
    await page.evaluate(() => {
      const style = document.createElement('style');
      style.id = 'test-disable-transitions';
      style.textContent = '*, *::before, *::after { transition-duration: 0s !important; }';
      document.head.appendChild(style);
    });

    const themeMatrix = [
      { mode: 'light', surfaceStyle: null, label: 'light/default' },
      { mode: 'light', surfaceStyle: 'soft', label: 'light/soft' },
      { mode: 'light', surfaceStyle: 'crisp', label: 'light/crisp' },
      { mode: 'dark', surfaceStyle: null, label: 'dark/default' },
      { mode: 'dark', surfaceStyle: 'soft', label: 'dark/soft' },
      { mode: 'dark', surfaceStyle: 'crisp', label: 'dark/crisp' },
    ];

    for (const theme of themeMatrix) {
      await page.evaluate(({ mode, surfaceStyle }) => {
        document.documentElement.classList.toggle('dark', mode === 'dark');
        if (surfaceStyle) {
          document.documentElement.setAttribute('data-surface-style', surfaceStyle);
        } else {
          document.documentElement.removeAttribute('data-surface-style');
        }
      }, theme);

      await page.mouse.move(0, 0);
      const restStyles = await page.evaluate(() => {
        const panel = document.querySelector('[role="dialog"]');
        const btn = Array.from(panel.querySelectorAll('button')).find((b) =>
          b.textContent?.includes('Capture & Beam')
        );
        const paragraphs = Array.from(panel.querySelectorAll('p'));
        const sub = paragraphs.find((p) =>
          p.textContent?.includes('Capture photos directly from your camera')
        );
        const hint = paragraphs.find((p) =>
          p.textContent?.includes('Tap to open camera and take picture')
        );
        const panelStyle = getComputedStyle(panel);
        const btnStyle = getComputedStyle(btn);
        const subStyle = getComputedStyle(sub);
        const hintStyle = getComputedStyle(hint);
        return {
          modalBg: panelStyle.backgroundColor,
          btnBg: btnStyle.backgroundColor,
          btnText: btnStyle.color,
          btnBorder: btnStyle.borderTopColor,
          subText: subStyle.color,
          hintText: hintStyle.color,
        };
      });

      await captureBtn.hover();
      const hoverBg = await captureBtn.evaluate((el) => getComputedStyle(el).backgroundColor);

      const restTextContrast = contrastRatio(restStyles.btnText, restStyles.btnBg);
      const hoverTextContrast = contrastRatio(restStyles.btnText, hoverBg);
      const borderContrast = contrastRatio(restStyles.btnBorder, restStyles.modalBg);
      const subtitleContrast = contrastRatio(restStyles.subText, restStyles.modalBg);
      const tapHintContrast = contrastRatio(restStyles.hintText, restStyles.modalBg);

      assert.ok(
        restTextContrast >= 4.5,
        `[${theme.label}] Capture button text contrast ${restTextContrast.toFixed(2)}:1 < 4.5:1`
      );
      assert.ok(
        hoverTextContrast >= 4.5,
        `[${theme.label}] Capture button hover text contrast ${hoverTextContrast.toFixed(2)}:1 < 4.5:1`
      );
      assert.ok(
        borderContrast >= 3.0,
        `[${theme.label}] Capture button border contrast ${borderContrast.toFixed(2)}:1 < 3.0:1`
      );
      assert.ok(
        subtitleContrast >= 4.5,
        `[${theme.label}] Modal subtitle contrast ${subtitleContrast.toFixed(2)}:1 < 4.5:1`
      );
      assert.ok(
        tapHintContrast >= 4.5,
        `[${theme.label}] Tap hint contrast ${tapHintContrast.toFixed(2)}:1 < 4.5:1`
      );
    }

    // Reset to light/default theme and re-enable transitions
    await page.evaluate(() => {
      document.documentElement.classList.remove('dark');
      document.documentElement.removeAttribute('data-surface-style');
      document.getElementById('test-disable-transitions')?.remove();
    });
    await page.mouse.move(0, 0);
    assert.ok(await subtitle.isVisible(), 'Expected modal subtitle to remain visible');

    // 2. Select photo, verify post-capture uses camera.send ("Send to Vault") and camera.retake
    const fileInput = dialog.locator('input[type="file"]');
    await fileInput.setInputFiles(samplePath);
    await dialog.getByRole('button', { name: 'Send to Vault' }).waitFor({ state: 'visible' });
    assert.equal(
      await dialog.getByRole('button', { name: 'Capture & Beam' }).count(),
      0,
      'Post-capture CTA must use camera.send instead of camera.capture'
    );
    assert.ok(
      await dialog.getByRole('button', { name: 'Retake' }).isVisible(),
      'Expected localized Retake button'
    );

    // 2b. Activate Clear Photo via keyboard and verify focus returns deterministically to Capture & Beam
    const clearPhotoBtn = dialog.getByRole('button', { name: 'Clear captured photo' });
    await clearPhotoBtn.focus();
    await page.keyboard.press('Enter');
    await captureBtn.waitFor({ state: 'visible' });
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    );
    const activeAfterClear = await page.evaluate(() => ({
      tag: document.activeElement?.tagName,
      text: document.activeElement?.textContent?.trim(),
      ariaLabel: document.activeElement?.getAttribute('aria-label'),
    }));
    assert.equal(
      activeAfterClear.text,
      'Capture & Beam',
      `Expected focus to move to Capture & Beam after Clear Photo, got ${JSON.stringify(activeAfterClear)}`
    );

    if (captureScreenshots) {
      await page.screenshot({ path: '/tmp/camera-snap-focus-restored.png' });
    }

    // Re-select photo to continue the Retake & Send pipeline checks
    await fileInput.setInputFiles(samplePath);
    await dialog.getByRole('button', { name: 'Send to Vault' }).waitFor({ state: 'visible' });

    // 3. Click Retake -> verify file input value is reset so re-selecting the same file succeeds
    await page.evaluate(() => {
      const input = document.querySelector('input[type="file"]');
      if (input) {
        input.addEventListener(
          'click',
          (e) => {
            e.preventDefault();
          },
          { once: true }
        );
      }
    });
    await dialog.getByRole('button', { name: 'Retake' }).click();
    const inputValueAfterRetake = await fileInput.evaluate((el) => el.value);
    assert.equal(inputValueAfterRetake, '', 'Expected fileInputRef.current.value to reset on Retake');
    await fileInput.setInputFiles(samplePath);

    // 4. Add label note and click Send to Vault -> modal closes immediately, TransferTray shows Waiting for host approval
    await dialog.getByLabel('Optional photo label').fill('Receipt - Team Lunch');
    await dialog.getByRole('button', { name: 'Send to Vault' }).click();

    await dialog.waitFor({ state: 'hidden' });

    const tray = page.getByTestId('transfer-tray');
    await tray.waitFor({ state: 'visible' });
    await tray.getByText('Waiting for host approval...').waitFor({ state: 'visible' });
    assert.ok(await tray.getByText('Pending').isVisible(), 'Expected Pending badge while awaiting Receive Review');
    assert.ok(
      await tray.getByText(/Receipt - Team Lunch_\d+\.png/).isVisible(),
      'Expected sanitized label prefix in TransferTray card'
    );
    assert.ok(
      await tray.getByRole('button', { name: /Cancel/i }).isVisible(),
      'Expected Cancel button while awaiting approval'
    );

    if (captureScreenshots) {
      await page.screenshot({ path: '/tmp/camera-snap-waiting-approval.png' });
    }

    // 5. Approve preflight -> verify X-Airbridge-Preflight-Token attached, upload completes, success toast emitted
    preflightDecision = 'approve';
    await page.locator('[data-testid="transfer-tray-item"][data-transfer-status="completed"]').waitFor({
      state: 'visible',
      timeout: 5000,
    });
    assert.equal(uploadSnapHits.length, 0, 'Must never call isolated /api/upload-snap');
    assert.equal(uploadHeadersSeen.length, 1, 'Expected one shared /api/upload request');
    assert.equal(
      uploadHeadersSeen[0]['x-airbridge-preflight-token'],
      'tok_snap_1',
      'Expected X-Airbridge-Preflight-Token header on shared upload'
    );
    await page.locator('[data-testid="toast-item"][data-toast-type="success"]').waitFor({
      state: 'visible',
    });

    // 6. Second snap: host declines -> localized error in TransferTray, error toast, Retry succeeds
    preflightDecision = 'decline';
    await page.getByTestId('open-camera-btn').click();
    await dialog.waitFor({ state: 'visible' });
    await dialog.locator('input[type="file"]').setInputFiles(samplePath);
    await dialog.getByLabel('Optional photo label').fill('Passport');
    await dialog.getByRole('button', { name: 'Send to Vault' }).click();
    await dialog.waitFor({ state: 'hidden' });

    const failedItem = page.locator('[data-testid="transfer-tray-item"][data-transfer-status="failed"]');
    await failedItem.waitFor({ state: 'visible', timeout: 5000 });
    assert.ok(
      await failedItem.getByText('Transfer was declined by the host.').isVisible(),
      'Expected localized decline error in TransferTray'
    );
    assert.ok(
      await failedItem.getByRole('button', { name: /Retry/i }).isVisible(),
      'Expected Retry button on declined transfer'
    );
    await page.locator('[data-testid="toast-item"][data-toast-type="error"]').waitFor({
      state: 'visible',
    });

    if (captureScreenshots) {
      await page.screenshot({ path: '/tmp/camera-snap-declined-retry.png' });
    }

    // Retry and approve
    preflightDecision = 'approve';
    await failedItem.getByRole('button', { name: /Retry/i }).click();
    await page.waitForFunction(
      () => document.querySelectorAll('[data-testid="transfer-tray-item"][data-transfer-status="completed"]').length === 2,
      { timeout: 5000 }
    );
    assert.equal(uploadHeadersSeen.length, 2, 'Expected retry to execute shared /api/upload');
    assert.ok(
      uploadHeadersSeen[1]['x-airbridge-preflight-token']?.startsWith('tok_snap_'),
      'Expected fresh preflight token on retry'
    );

    console.log('CameraRapidSnap shared upload pipeline Playwright suite passed.');
    await context.close();
  } finally {
    fs.rmSync(samplePath, { force: true });
    await browser.close();
    await viteServer.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
