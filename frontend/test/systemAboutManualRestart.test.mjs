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
    <title>System About Manual Restart Harness</title>
  </head>
  <body class="bg-[#0B0B0C] text-white">
    <div id="root"></div>
    <script type="module" src="/@system-about-manual-restart-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { OfficeSecuritySettingsModal } from '/src/components/OfficeSecuritySettingsModal.tsx';

function App() {
  const params = new URLSearchParams(window.location.search);
  const canApplyUpdateRestart = params.get('canApplyUpdateRestart') === 'true';

  return React.createElement(
    'main',
    { className: 'min-h-screen p-6' },
    React.createElement(OfficeSecuritySettingsModal, {
      isOpen: true,
      onClose: () => {},
      officeSecurityEnabled: false,
      officePin: '4821',
      serverUrl: 'http://127.0.0.1:5050',
      serverInfo: {
        isHost: true,
        downloadsDir: '~/Downloads/AirBridge',
        port: 5050,
        version: '1.2.0',
        capabilities: {
          vaultDestination: true,
          roomSettings: true,
          folderPicker: false,
          networkSettings: true,
          autostart: true,
          updateApplyRestart: canApplyUpdateRestart,
        },
      },
      roomSettings: {
        roomName: 'Studio',
        maxParticipants: 0,
        allowUploads: true,
        allowChat: true,
        allowClipboard: true,
        requireReceiveReview: false,
        collisionPolicy: 'auto_suffix',
      },
      onConfigureSecurity: async () => true,
      showToast: () => {},
    })
  );
}

createRoot(document.getElementById('root')).render(
  React.createElement(LazyMotion, { features: domAnimation, strict: true }, React.createElement(App))
);
`;

function createHarnessPlugin() {
  return {
    name: 'system-about-manual-restart-harness',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const reqPath = (req.url || '').split('?')[0];
        if (reqPath === '/__system_about_manual_restart_harness') {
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
      if (id === '/@system-about-manual-restart-harness') {
        return '\0system-about-manual-restart-harness';
      }
      return null;
    },
    load(id) {
      if (id === '\0system-about-manual-restart-harness') {
        return HARNESS_ENTRY;
      }
      return null;
    },
  };
}

async function openSystemAboutTab(browser, baseUrl, { canApplyUpdateRestart, updateStatusPayload }) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  await page.route('**/api/**', (route) => {
    const url = route.request().url();
    if (url.includes('/api/update/status')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(updateStatusPayload),
      });
    }
    if (url.includes('/api/autostart')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ enabled: false, supported: true }),
      });
    }
    if (url.includes('/api/network-settings')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          httpPort: 5050,
          httpsEnabled: false,
          httpsPort: 5443,
          interfaceFilterMode: 'all',
          interfaceFilterPatterns: [],
          transferRateLimitBytesPerSec: 0,
          activeRuntime: { httpPort: 5050, httpsPort: 0 },
          adapters: [],
        }),
      });
    }
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ events: [] }),
    });
  });

  await page.goto(
    `${baseUrl}/__system_about_manual_restart_harness?canApplyUpdateRestart=${canApplyUpdateRestart}`,
    { waitUntil: 'domcontentloaded' }
  );

  const systemTab = page.getByRole('tab', { name: /System/i });
  await systemTab.waitFor({ state: 'visible' });
  await systemTab.click();

  const callout = page.getByTestId('about-updates-ready-callout');
  await callout.waitFor({ state: 'visible' });
  return page;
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
    ...(executablePath ? { executablePath, args: ['--no-sandbox', '--disable-gpu'] } : {}),
  });
  const captureScreenshots = process.env.CAPTURE_SCREENSHOTS === '1';

  try {
    // 1. Standalone Go payload: isStandalone: true, updateApplyRestart: false
    {
      const page = await openSystemAboutTab(browser, baseUrl, {
        canApplyUpdateRestart: false,
        updateStatusPayload: {
          status: 'ready',
          enabled: true,
          isStandalone: true,
          currentVersion: '1.2.0',
          latestVersion: '1.3.0',
          downloadedVersion: '1.3.0',
        },
      });

      const manualNote = page.getByTestId('about-updates-manual-restart-note');
      await manualNote.waitFor({ state: 'visible' });
      const noteText = (await manualNote.textContent())?.trim() ?? '';
      assert.match(noteText, /Automatic restart is unavailable in this build/i);
      assert.equal(await page.getByTestId('about-updates-restart-btn').count(), 0);

      if (captureScreenshots) {
        await page.waitForTimeout(250);
        await page.screenshot({ path: '/tmp/system-about-go-standalone-manual-restart.png' });
      }

      await page.close();
      console.log('PASS: Standalone Go ready update shows manual restart guidance and hides restart button');
    }

    // 2. Non-standalone or legacy payload without updateApplyRestart: isStandalone: false, updateApplyRestart: false
    {
      const page = await openSystemAboutTab(browser, baseUrl, {
        canApplyUpdateRestart: false,
        updateStatusPayload: {
          status: 'ready',
          enabled: false,
          isStandalone: false,
          currentVersion: '1.2.0',
          latestVersion: '1.3.0',
          downloadedVersion: '1.3.0',
        },
      });

      const manualNote = page.getByTestId('about-updates-manual-restart-note');
      await manualNote.waitFor({ state: 'visible' });
      assert.equal(await page.getByTestId('about-updates-restart-btn').count(), 0);

      await page.close();
      console.log('PASS: Non-standalone build without updateApplyRestart shows manual restart guidance');
    }

    // 3. Node standalone payload: isStandalone: true, updateApplyRestart: true
    {
      const page = await openSystemAboutTab(browser, baseUrl, {
        canApplyUpdateRestart: true,
        updateStatusPayload: {
          status: 'ready',
          enabled: true,
          isStandalone: true,
          currentVersion: '1.2.0',
          latestVersion: '1.3.0',
          downloadedVersion: '1.3.0',
        },
      });

      const restartBtn = page.getByTestId('about-updates-restart-btn');
      await restartBtn.waitFor({ state: 'visible' });
      assert.equal(await page.getByTestId('about-updates-manual-restart-note').count(), 0);

      if (captureScreenshots) {
        await page.waitForTimeout(250);
        await page.screenshot({ path: '/tmp/system-about-node-standalone-restart-btn.png' });
      }

      await page.close();
      console.log('PASS: Node standalone ready update continues to show Restart to Apply Update button');
    }

    // 4. Non-standalone Node payload: isStandalone: false, updateApplyRestart: true
    {
      const page = await openSystemAboutTab(browser, baseUrl, {
        canApplyUpdateRestart: true,
        updateStatusPayload: {
          status: 'ready',
          enabled: false,
          isStandalone: false,
          currentVersion: '1.2.0',
          latestVersion: '1.3.0',
          downloadedVersion: '1.3.0',
        },
      });

      assert.equal(await page.getByTestId('about-updates-restart-btn').count(), 0);
      assert.equal(await page.getByTestId('about-updates-manual-restart-note').count(), 0);

      await page.close();
      console.log('PASS: Non-standalone Node build preserves CLI-only ready callout');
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
