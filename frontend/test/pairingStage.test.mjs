import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_DIR = path.resolve(__dirname, '..');
const SCREENSHOT_DIR = process.env.PAIRING_SCREENSHOT_DIR || '';

const HARNESS_HTML = `<!doctype html>
<html lang="en" class="dark">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Pairing Stage Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/pairing-stage-harness.js"></script>
  </body>
</html>`;

const HARNESS_JS = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { I18nProvider } from '/src/i18n/index.ts';
import { FirstRunPairingStage } from '/src/components/FirstRunPairingStage.tsx';
import { DevicePairingQR } from '/src/components/DevicePairingQR.tsx';

const params = new URLSearchParams(window.location.search);
const mode = params.get('mode') || 'stage';
const theme = params.get('theme') || 'dark';
const httpOnly = params.get('httpOnly') === '1';
const hostToken = params.get('hostToken') || '';
if (hostToken) {
  sessionStorage.setItem('airbridge_host_token', hostToken);
} else {
  sessionStorage.removeItem('airbridge_host_token');
}
if (theme === 'light') {
  document.documentElement.classList.remove('dark');
} else {
  document.documentElement.classList.add('dark');
}

const serverInfo = {
  primaryIp: '192.168.1.42',
  port: 5050,
  httpsPort: httpOnly ? null : 5443,
  localHostname: 'airbridge.local',
  mdnsUrl: 'http://airbridge.local:5050',
  mdnsHttpsUrl: httpOnly ? undefined : 'https://airbridge.local:5443',
  mdnsActive: true,
  tlsFingerprint: httpOnly ? undefined : 'AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99',
  isHost: true,
  allIps: [
    { interface: 'en0', address: '192.168.1.42', isWifi: true },
    { interface: 'en7', address: '10.0.0.15', isWifi: false, isEthernet: true },
  ],
};

window.__pairingEvents = [];

function Harness() {
  if (mode === 'modal') {
    return React.createElement(
      I18nProvider,
      null,
      React.createElement(
        'main',
        { className: 'min-h-screen p-6', style: { background: 'var(--bg-canvas)', color: 'var(--text-primary)' } },
        React.createElement(DevicePairingQR, {
          isOpen: true,
          onClose: () => window.__pairingEvents.push('close'),
          serverInfo,
          devices: [{ id: 'dev-host', name: 'MacBook Pro', os: 'macOS', isHost: true }],
          myDeviceId: 'dev-host',
          officeSecurityEnabled: true,
          officePin: '1234',
          onOpenDiagnostics: () => window.__pairingEvents.push('modal-diagnostics'),
        })
      )
    );
  }

  return React.createElement(
    I18nProvider,
    null,
    React.createElement(
      'main',
      { className: 'min-h-screen p-6 max-w-4xl mx-auto', style: { background: 'var(--bg-canvas)', color: 'var(--text-primary)' } },
      React.createElement(FirstRunPairingStage, {
        serverInfo,
        officeSecurityEnabled: true,
        officePin: '1234',
        onSkipToDropzone: () => window.__pairingEvents.push('skip'),
        onOpenDiagnostics: () => window.__pairingEvents.push('diagnostics'),
        onOpenOnTheGo: (tab) => window.__pairingEvents.push('onthego:' + tab),
        showToast: () => {},
      })
    )
  );
}

createRoot(document.getElementById('root')).render(
  React.createElement(LazyMotion, { features: domAnimation, strict: true }, React.createElement(Harness))
);
`;

function resolveChromiumExecutable() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  }
  const bundled = chromium.executablePath();
  if (bundled && fs.existsSync(bundled)) {
    return undefined;
  }
  for (const candidate of ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

const vite = await createServer({
  root: FRONTEND_DIR,
  server: { port: 0, strictPort: false, hmr: false },
  logLevel: 'error',
  plugins: [
    {
      name: 'pairing-stage-harness',
      resolveId(id) {
        if (id === '/pairing-stage-harness.js') return '\0pairing-stage-harness.js';
      },
      load(id) {
        if (id === '\0pairing-stage-harness.js') return HARNESS_JS;
      },
      configureServer(server) {
        server.middlewares.use(async (req, res, next) => {
          const url = (req.url || '').split('?')[0];
          if (url === '/pairing-stage-harness.html') {
            const html = await server.transformIndexHtml(req.url, HARNESS_HTML);
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            res.end(html);
            return;
          }
          next();
        });
      },
    },
  ],
});

await vite.listen();
const addr = vite.httpServer.address();
const baseUrl = `http://127.0.0.1:${addr.port}`;

const executablePath = resolveChromiumExecutable();
const browser = await chromium.launch({
  ...(executablePath ? { executablePath } : {}),
  args: ['--no-sandbox'],
});

try {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 860 },
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
  });
  const page = await context.newPage();

  let currentCode = '482917';
  await page.route('**/api/office/join-ticket', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ success: true, ticket: 'tkt_test_1', expiresInMs: 300000 }),
    });
  });
  await page.route('**/api/office/pairing-code', async (route) => {
    const body = route.request().postDataJSON?.() || {};
    if (body.force) {
      currentCode = '903154';
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        success: true,
        code: currentCode,
        expiresInMs: 272000,
        expiresAt: Date.now() + 272000,
      }),
    });
  });

  // 1. Test FirstRunPairingStage (dark mode)
  await page.goto(`${baseUrl}/pairing-stage-harness.html?mode=stage&theme=dark`, { waitUntil: 'networkidle' });

  // Switch to 6-Digit Code tab
  await page.getByRole('tab', { name: '6-Digit Code' }).click();
  await page.getByTestId('first-run-pairing-code').waitFor({ state: 'visible' });
  assert.equal((await page.getByTestId('first-run-pairing-code').textContent())?.trim(), '482 917');

  // Switch protocol to HTTPS (PWA) and verify TLS SHA-256 fingerprint + cert download
  await page.getByRole('button', { name: /HTTPS \(PWA\)/i }).click();
  await page.getByText('AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99').waitFor({ state: 'visible' });
  const certLinks = await page.locator('a[href*="/api/office/tls-cert"]').count();
  assert.ok(certLinks >= 2, 'Expected TLS cert download link in both fingerprint card and recovery drawer');

  if (SCREENSHOT_DIR) {
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'first-run-pairing-6digit-dark.png') });
  }

  // Click refresh code -> rotates to 903 154
  await page.getByTestId('first-run-code-refresh').click();
  await page.waitForFunction(() => {
    const el = document.querySelector('[data-testid="first-run-pairing-code"]');
    return el && el.textContent.trim() === '903 154';
  });

  // Test guided recovery drawer actions
  await page.getByRole('button', { name: /Run Diagnostics/i }).click();
  await page.getByRole('button', { name: /Hotspot Mode/i }).click();
  await page.getByRole('button', { name: /USB Cable/i }).click();
  const events = await page.evaluate(() => window.__pairingEvents);
  assert.deepEqual(events, ['diagnostics', 'onthego:hotspot', 'onthego:usb']);

  // Collapse and re-expand Connection Trouble? drawer
  await page.getByTestId('first-run-recovery-toggle').click();
  assert.equal(await page.getByTestId('first-run-recovery-grid').count(), 0);
  await page.getByTestId('first-run-recovery-toggle').click();
  assert.equal(await page.getByTestId('first-run-recovery-grid').count(), 1);

  // Switch back to Scan QR tab
  await page.getByRole('tab', { name: 'Scan QR' }).click();
  await page.locator('svg[aria-label*="QR code"]').waitFor({ state: 'visible' });

  // 2. Capture Light Mode screenshot of FirstRunPairingStage
  if (SCREENSHOT_DIR) {
    currentCode = '482917';
    await page.goto(`${baseUrl}/pairing-stage-harness.html?mode=stage&theme=light`, { waitUntil: 'networkidle' });
    await page.getByRole('tab', { name: '6-Digit Code' }).click();
    await page.getByTestId('first-run-pairing-code').waitFor({ state: 'visible' });
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'first-run-pairing-6digit-light.png') });
  }

  // 3. Test HTTP-only host omits Tile 4 (TLS Certificate) from Connection Trouble drawer
  currentCode = '482917';
  await page.goto(`${baseUrl}/pairing-stage-harness.html?mode=stage&theme=dark&httpOnly=1`, { waitUntil: 'networkidle' });
  assert.equal(await page.getByTestId('first-run-recovery-grid').count(), 1);
  assert.equal(
    await page.locator('a[href*="/api/office/tls-cert"]').count(),
    0,
    'HTTP-only host without tlsFingerprint must not render Tile 4 TLS cert link'
  );

  // 4. Test DevicePairingQR modal displays the same live 6-digit code & recovery link
  currentCode = '482917';
  await page.goto(`${baseUrl}/pairing-stage-harness.html?mode=modal&theme=dark`, { waitUntil: 'networkidle' });
  await page.getByTestId('pairing-modal-code-value').waitFor({ state: 'visible' });
  assert.equal((await page.getByTestId('pairing-modal-code-value').textContent())?.trim(), '482 917');
  await page.getByRole('button', { name: /Connection trouble\? Run diagnostics/i }).click();
  const modalEvents = await page.evaluate(() => window.__pairingEvents);
  assert.deepEqual(modalEvents, ['modal-diagnostics']);

  if (SCREENSHOT_DIR) {
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'device-pairing-modal-dark.png') });
  }

  // 5. Test host SSE credential_consumed event automatically rotates 6-digit code and QR ticket
  let ticketCounter = 1;
  await page.route('**/api/office/join-ticket', async (route) => {
    ticketCounter += 1;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ success: true, ticket: `tkt_test_${ticketCounter}`, expiresInMs: 300000 }),
    });
  });
  await page.route('**/api/office/pairing-events*', async (route) => {
    await route.fulfill({
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
      },
      body: 'event: credential_consumed\ndata: {"credentialType":"code"}\n\nevent: credential_consumed\ndata: {"credentialType":"ticket"}\n\n',
    });
  });
  currentCode = '482917';
  await page.goto(`${baseUrl}/pairing-stage-harness.html?mode=stage&theme=dark&hostToken=test_host_secret`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('tab', { name: '6-Digit Code' }).click();
  await page.waitForFunction(() => {
    const el = document.querySelector('[data-testid="first-run-pairing-code"]');
    return el && el.textContent.trim() === '903 154';
  });
  assert.ok(ticketCounter >= 3, 'Expected ticket to rotate upon credential_consumed SSE event');

  await context.close();
  console.log('[PASS] FirstRunPairingStage & DevicePairingQR 6-digit code and guided recovery drawer tests');
} finally {
  await browser.close();
  await vite.close();
}
