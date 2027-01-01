import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import AxeBuilder from '@axe-core/playwright';
import { chromium } from 'playwright';
import { createServer } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_DIR = path.resolve(__dirname, '..');
const SCREENSHOT_DIR = process.env.HTTPS_SWITCH_SCREENSHOT_DIR || '';

const HARNESS_HTML = `<!doctype html>
<html lang="en" class="dark">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>HTTPS Switch Modal Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/https-switch-harness.js"></script>
  </body>
</html>`;

const HARNESS_JS = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { I18nProvider } from '/src/i18n/index.ts';
import { HttpsSwitchModal } from '/src/components/HttpsSwitchModal.tsx';

const params = new URLSearchParams(window.location.search);
const theme = params.get('theme') || 'dark';
const probeMode = params.get('probe') || 'untrusted';

if (theme === 'light') {
  document.documentElement.classList.remove('dark');
} else {
  document.documentElement.classList.add('dark');
}

const serverInfo = {
  primaryIp: '192.168.1.42',
  port: 5050,
  httpsPort: 5443,
  localHostname: 'airbridge.local',
  mdnsUrl: 'http://airbridge.local:5050',
  mdnsHttpsUrl: 'https://airbridge.local:5443',
  mdnsActive: true,
  tlsFingerprint: 'AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99',
  isHost: false,
  allIps: [{ interface: 'en0', address: '192.168.1.42', isWifi: true }],
};

window.__httpsSwitchEvents = [];
window.__probeMode = probeMode;

const fakeFetch = async (_url, init) => {
  const mode = window.__probeMode;
  if (mode === 'reachable') {
    return new Response(null, { status: 200 });
  }
  if (mode === 'timeout') {
    return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        reject(new DOMException('Aborted', 'AbortError'));
      });
    });
  }
  throw new TypeError('Failed to fetch');
};

function Harness() {
  const [isOpen, setIsOpen] = React.useState(true);
  return React.createElement(
    I18nProvider,
    null,
    React.createElement(
      'main',
      {
        className: 'min-h-screen p-6',
        style: { background: 'var(--bg-canvas)', color: 'var(--text-primary)' },
      },
      React.createElement(
        'button',
        {
          type: 'button',
          'data-testid': 'reopen-https-modal',
          onClick: () => setIsOpen(true),
        },
        'Open HTTPS Switch Modal'
      ),
      React.createElement(HttpsSwitchModal, {
        isOpen,
        httpsSwitchUrl: 'https://192.168.1.42:5443/',
        serverInfo,
        probeTimeoutMs: 350,
        probeFetchImpl: fakeFetch,
        onConfirmSwitch: () => {
          window.__httpsSwitchEvents.push('confirm-switch');
          return true;
        },
        onClose: () => {
          window.__httpsSwitchEvents.push('close');
          setIsOpen(false);
        },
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
      name: 'https-switch-harness',
      resolveId(id) {
        if (id === '/https-switch-harness.js') return '\0https-switch-harness.js';
      },
      load(id) {
        if (id === '\0https-switch-harness.js') return HARNESS_JS;
      },
      configureServer(server) {
        server.middlewares.use(async (req, res, next) => {
          const url = (req.url || '').split('?')[0];
          if (url === '/https-switch-harness.html') {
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
  args: ['--no-sandbox', '--disable-gpu'],
});

try {
  for (const theme of ['dark', 'light']) {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 860 },
      serviceWorkers: 'block',
      reducedMotion: 'reduce',
    });
    const page = await context.newPage();

    await page.goto(`${baseUrl}/https-switch-harness.html?theme=${theme}&probe=untrusted`, {
      waitUntil: 'domcontentloaded',
    });

    const trustSection = page.getByTestId('https-switch-trust-section');
    await trustSection.waitFor({ state: 'visible' });
    assert.equal(await trustSection.getAttribute('data-highlighted'), 'false');

    // Verify OS-aware cert download link switches between iOS .mobileconfig and Android Root CA
    await page.getByTestId('tls-trust-os-ios').click();
    const iosHref = await page.getByTestId('https-switch-cert-download').getAttribute('href');
    assert.ok(
      iosHref && iosHref.endsWith('/api/office/tls-cert?format=mobileconfig'),
      `Expected iOS cert link to end with ?format=mobileconfig, got: ${iosHref}`,
    );
    await page.getByTestId('tls-trust-install-qr').waitFor({ state: 'visible' });

    await page.getByTestId('tls-trust-os-android').click();
    const androidHref = await page.getByTestId('https-switch-cert-download').getAttribute('href');
    assert.ok(
      androidHref && androidHref.endsWith('/api/office/tls-cert'),
      `Expected Android cert link to end with /api/office/tls-cert, got: ${androidHref}`,
    );

    // 1. Untrusted / network error probe -> highlights trust setup, never blocks Switch to HTTPS anyway
    const checkBtn = page.getByTestId('https-reachability-check-btn');
    await checkBtn.click();
    await page.getByTestId('https-reachability-trust-needed').waitFor({ state: 'visible' });
    assert.equal(await trustSection.getAttribute('data-highlighted'), 'true');
    assert.equal(await checkBtn.getAttribute('aria-busy'), null);

    const confirmBtn = page.getByTestId('https-switch-confirm-btn');
    assert.equal(await confirmBtn.isDisabled(), false, 'Switch to HTTPS must never be disabled on untrusted probe');
    assert.match((await confirmBtn.textContent()) || '', /Switch to HTTPS anyway/i);

    const axeUntrusted = await new AxeBuilder({ page })
      .include('[role="dialog"]')
      .withRules(['aria-allowed-attr', 'color-contrast'])
      .analyze();
    assert.deepEqual(
      axeUntrusted.violations,
      [],
      `Expected zero axe violations in HttpsSwitchModal untrusted state (${theme}), got: ${JSON.stringify(axeUntrusted.violations, null, 2)}`,
    );

    if (SCREENSHOT_DIR && theme === 'dark') {
      fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
      await page.screenshot({
        path: path.join(SCREENSHOT_DIR, 'https-switch-modal-trust-needed-dark.png'),
      });
    }

    // 2. Timeout probe -> degrades gracefully without hanging in loading state
    await page.evaluate(() => {
      window.__probeMode = 'timeout';
    });
    await checkBtn.click();
    await page.getByTestId('https-reachability-timeout').waitFor({ state: 'visible', timeout: 3000 });
    assert.equal(await checkBtn.getAttribute('aria-busy'), null);
    assert.equal(await confirmBtn.isDisabled(), false, 'Switch to HTTPS must never be disabled on timeout');

    // 3. Reachable (pass) probe -> clears highlight and allows immediate redirect
    await page.evaluate(() => {
      window.__probeMode = 'reachable';
    });
    await checkBtn.click();
    await page.getByTestId('https-reachability-pass').waitFor({ state: 'visible' });
    assert.equal(await trustSection.getAttribute('data-highlighted'), 'false');
    assert.match((await confirmBtn.textContent()) || '', /^Switch to HTTPS$/i);

    const axePass = await new AxeBuilder({ page })
      .include('[role="dialog"]')
      .withRules(['aria-allowed-attr', 'color-contrast'])
      .analyze();
    assert.deepEqual(
      axePass.violations,
      [],
      `Expected zero axe violations in HttpsSwitchModal pass state (${theme}), got: ${JSON.stringify(axePass.violations, null, 2)}`,
    );

    if (SCREENSHOT_DIR && theme === 'light') {
      fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
      await page.screenshot({
        path: path.join(SCREENSHOT_DIR, 'https-switch-modal-verified-light.png'),
      });
    }

    await confirmBtn.click();
    const events = await page.evaluate(() => window.__httpsSwitchEvents);
    assert.deepEqual(events, ['confirm-switch', 'close']);

    await context.close();
  }

  console.log('[PASS] HttpsSwitchModal reachability probe, trust setup, and non-blocking switch tests');
} finally {
  await browser.close();
  await vite.close();
}
