import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import AxeBuilder from '@axe-core/playwright';
import { chromium } from 'playwright';
import { createServer } from 'vite';
import { waitForActiveLiveRegion } from './liveRegionHelpers.mjs';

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
import { SecurityTabPanel } from '/src/components/SecurityTabPanel.tsx';

const params = new URLSearchParams(window.location.search);
const mode = params.get('mode') || 'stage';
const theme = params.get('theme') || 'dark';
const tlsEnabled = params.get('tls') !== '0' && params.get('httpOnly') !== '1';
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
  httpsPort: tlsEnabled ? 5443 : null,
  localHostname: 'airbridge.local',
  mdnsUrl: 'http://airbridge.local:5050',
  mdnsHttpsUrl: tlsEnabled ? 'https://airbridge.local:5443' : undefined,
  mdnsActive: true,
  tlsFingerprint: tlsEnabled ? 'AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99' : undefined,
  isHost: true,
  allIps: [
    { interface: 'en0', address: '192.168.1.42', isWifi: true },
    { interface: 'en7', address: '10.0.0.15', isWifi: false, isEthernet: true },
  ],
};

window.__pairingEvents = [];

function Harness() {
  const [copiedFp, setCopiedFp] = React.useState(false);

  if (mode === 'security-remote') {
    const remoteServerInfo = { ...serverInfo, isHost: false };
    return React.createElement(
      I18nProvider,
      null,
      React.createElement(
        'main',
        { className: 'min-h-screen p-6 max-w-2xl mx-auto', style: { background: 'var(--bg-canvas)', color: 'var(--text-primary)' } },
        React.createElement(SecurityTabPanel, {
          shouldReduceMotion: true,
          isHost: false,
          serverInfo: remoteServerInfo,
          officePin: '1234',
          customPin: '',
          localEnabled: true,
          localRequireApproval: false,
          localRequireReceiveReview: false,
          defaultFolderInput: '',
          isSavingDefaultFolder: false,
          defaultFolderError: '',
          customLimit: '0',
          approvingId: null,
          isGeneratingPin: false,
          copiedPin: false,
          copiedLink: false,
          copiedFingerprint: copiedFp,
          auditState: { loading: false, error: null, events: [] },
          auditViewState: 'empty',
          expandedAuditIds: new Set(),
          installedVersionTag: 'v1.2.0',
          hasUpdateVaultDestination: false,
          hasUpdateRoomSettings: false,
          hasApproveDevice: false,
          onToggleProtection: () => {},
          onDefaultFolderInputChange: () => {},
          onSaveDefaultFolder: (e) => e.preventDefault(),
          onToggleReceiveReview: () => {},
          onCustomLimitChange: () => {},
          onCustomLimitBlur: () => {},
          onSelectRoomLimitPreset: () => {},
          onToggleRequireApproval: () => {},
          onApproveDeviceDecision: async () => {},
          onGenerateNewPin: () => {},
          onCopyPin: () => {},
          onCopyLink: () => {},
          onCopyFingerprint: () => {
            setCopiedFp(true);
            window.__pairingEvents.push('remote-copy-fingerprint');
          },
          onRefreshAuditEvents: () => {},
          onToggleExpandedAuditId: () => {},
        })
      )
    );
  }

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
  let pairingCodeHandler = null;
  let ticketSeq = 0;
  let codeMintSeq = 0;
  await page.route('**/api/office/join-ticket', async (route) => {
    ticketSeq += 1;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ success: true, ticket: `tkt_test_${ticketSeq}`, expiresInMs: 300000 }),
    });
  });
  await page.route('**/api/office/pairing-code', async (route) => {
    if (pairingCodeHandler) {
      await pairingCodeHandler(route);
      return;
    }
    const body = route.request().postDataJSON?.() || {};
    if (body.force) {
      codeMintSeq += 1;
      currentCode = codeMintSeq === 1 ? '903154' : `71820${codeMintSeq}`;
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

  async function assertRefreshLabelInName(buttonLocator, expectedPattern) {
    const visibleText = (await buttonLocator.locator('span').textContent())?.trim() || '';
    const ariaLabel = await buttonLocator.getAttribute('aria-label');
    assert.match(visibleText, expectedPattern, `Unexpected visible refresh button text: ${visibleText}`);
    assert.ok(ariaLabel, 'Expected refresh button to define an aria-label');
    assert.ok(
      ariaLabel.startsWith(visibleText),
      `Expected aria-label "${ariaLabel}" to start with visible text "${visibleText}" (WCAG 2.5.3)`
    );
    assert.equal(ariaLabel, `${visibleText}. Refresh pairing code`);
  }

  // 1. Test FirstRunPairingStage (dark mode)
  await page.goto(`${baseUrl}/pairing-stage-harness.html?mode=stage&theme=dark`, { waitUntil: 'networkidle' });

  // Switch to 6-Digit Code tab
  await page.getByRole('tab', { name: '6-Digit Code' }).click();
  await page.getByTestId('first-run-pairing-code').waitFor({ state: 'visible' });
  assert.equal((await page.getByTestId('first-run-pairing-code').textContent())?.trim(), '482 917');
  await assertRefreshLabelInName(page.getByTestId('first-run-code-refresh'), /^Expires in \d+:\d{2}$/);

  // Switch protocol to HTTPS (PWA) and verify 4x4 visual TLS fingerprint grid, hex toggle, copy action, and cert download
  await page.getByRole('button', { name: /HTTPS \(PWA\)/i }).click();
  const fpGrid = page.getByTestId('tls-fingerprint-grid');
  await fpGrid.waitFor({ state: 'visible' });
  assert.equal(await fpGrid.locator('[data-testid="tls-fingerprint-cell"]').count(), 16, 'Expected 4x4 (16-cell) visual TLS fingerprint grid');
  assert.equal(await fpGrid.getAttribute('dir'), 'ltr', 'Expected 4x4 visual grid to force LTR spatial order');

  const fpToggle = page.getByTestId('tls-fingerprint-toggle');
  assert.equal(await fpToggle.getAttribute('aria-expanded'), 'false');
  assert.equal(await fpToggle.getAttribute('aria-controls'), null);
  assert.equal(await page.getByTestId('tls-fingerprint-hex').count(), 0);

  await fpToggle.click();
  const fpHex = page.getByTestId('tls-fingerprint-hex');
  await fpHex.waitFor({ state: 'visible' });
  assert.equal(await fpToggle.getAttribute('aria-expanded'), 'true');
  assert.equal(await fpToggle.getAttribute('aria-controls'), await fpHex.getAttribute('id'));
  assert.equal((await fpHex.textContent())?.trim(), 'AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99');

  await page.evaluate(() => {
    window.__copiedTexts = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text) => {
          window.__copiedTexts.push(text);
        },
      },
    });
  });
  const fpCopy = page.getByTestId('tls-fingerprint-copy');
  await fpCopy.click();
  await page.waitForFunction(() => {
    const btn = document.querySelector('[data-testid="tls-fingerprint-copy"]');
    return btn && btn.textContent?.includes('Copied');
  });
  const copiedTexts = await page.evaluate(() => window.__copiedTexts);
  assert.deepEqual(copiedTexts, ['AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99']);

  const certLinks = await page.locator('a[href*="/api/office/tls-cert"]').count();
  assert.ok(certLinks >= 2, 'Expected TLS cert download link in both fingerprint card and recovery drawer');

  if (SCREENSHOT_DIR) {
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'first-run-pairing-6digit-dark.png') });
  }

  // Collapse hex panel back
  await fpToggle.click();
  assert.equal(await fpToggle.getAttribute('aria-expanded'), 'false');
  assert.equal(await page.getByTestId('tls-fingerprint-hex').count(), 0);

  // Click refresh code -> rotates to 903 154
  await page.getByTestId('first-run-code-refresh').click();
  await page.waitForFunction(() => {
    const el = document.querySelector('[data-testid="first-run-pairing-code"]');
    return el && el.textContent.trim() === '903 154';
  });

  // Test guided recovery drawer actions
  await page.getByRole('button', { name: /Run Diagnostics/i }).click();
  const events = await page.evaluate(() => window.__pairingEvents);
  assert.deepEqual(events, ['diagnostics']);

  // Collapse and re-expand Connection Trouble? drawer and verify aria-controls lifecycle
  const recoveryToggle = page.getByTestId('first-run-recovery-toggle');
  const recoveryGrid = page.getByTestId('first-run-recovery-grid');
  assert.equal(await recoveryToggle.getAttribute('aria-expanded'), 'true');
  const openRecoveryControls = await recoveryToggle.getAttribute('aria-controls');
  assert.ok(openRecoveryControls, 'Expanded recovery toggle must expose aria-controls');
  assert.equal(
    await recoveryGrid.getAttribute('id'),
    openRecoveryControls,
    'Expanded recovery toggle aria-controls must match the mounted recovery panel ID'
  );

  await recoveryToggle.click();
  assert.equal(await recoveryGrid.count(), 0);
  assert.equal(await recoveryToggle.getAttribute('aria-expanded'), 'false');
  assert.equal(
    await recoveryToggle.getAttribute('aria-controls'),
    null,
    'Collapsed recovery toggle must omit aria-controls while panel is unmounted'
  );

  await recoveryToggle.click();
  assert.equal(await recoveryGrid.count(), 1);
  assert.equal(await recoveryToggle.getAttribute('aria-expanded'), 'true');
  assert.equal(
    await recoveryToggle.getAttribute('aria-controls'),
    await recoveryGrid.getAttribute('id'),
    'Re-expanded recovery toggle aria-controls must match the mounted recovery panel ID'
  );

  // Dispatch pairing_credential_consumed for 6-digit code -> auto-rotates within 1s and shows confirmation note
  await page.evaluate(() => {
    window.dispatchEvent(
      new CustomEvent('airbridge_pairing_credential_consumed', {
        detail: { kind: 'code', deviceName: 'iPhone', consumedAt: Date.now() },
      })
    );
  });
  await page.waitForFunction(
    () => {
      const el = document.querySelector('[data-testid="first-run-pairing-code"]');
      return el && el.textContent.trim() === '718 202';
    },
    null,
    { timeout: 1000 }
  );
  await waitForActiveLiveRegion(page.getByTestId('first-run-code-rotated-notice'), { timeout: 1000 });

  // Switch back to Scan QR tab and dispatch pairing_credential_consumed for QR ticket -> rotates ticket within 1s
  await page.getByRole('tab', { name: 'Scan QR' }).click();
  await page.locator('svg[aria-label*="QR code"]').waitFor({ state: 'visible' });
  const ticketSeqBefore = ticketSeq;
  const ticketRotationResponse = page.waitForResponse(
    (response) => response.url().includes('/api/office/join-ticket') && response.status() === 200,
    { timeout: 1000 }
  );
  await page.evaluate(() => {
    window.dispatchEvent(
      new CustomEvent('airbridge_pairing_credential_consumed', {
        detail: { kind: 'ticket', deviceName: 'Android Phone', consumedAt: Date.now() },
      })
    );
  });
  await ticketRotationResponse;
  await waitForActiveLiveRegion(page.getByTestId('first-run-ticket-rotated-notice'), { timeout: 1000 });
  assert.ok(ticketSeq > ticketSeqBefore, 'Expected QR ticket to rotate after pairing_credential_consumed event');

  // 1b. Test FirstRunPairingStage on HTTP-only host (no tlsFingerprint) in both light and dark themes:
  // zero /api/office/tls-cert links, valid ARIA semantics, full opacity, and AA contrast
  for (const theme of ['light', 'dark']) {
    currentCode = '482917';
    await page.goto(`${baseUrl}/pairing-stage-harness.html?mode=stage&theme=${theme}&tls=0`, {
      waitUntil: 'networkidle',
    });
    const tlsNotice = page.getByTestId('first-run-tls-unavailable');
    await tlsNotice.waitFor({ state: 'visible' });
    assert.equal(
      await page.locator('a[href*="/api/office/tls-cert"]').count(),
      0,
      `HTTP-only host (${theme}) must not render any link to /api/office/tls-cert`
    );
    assert.equal(
      await tlsNotice.getAttribute('aria-disabled'),
      null,
      `HTTP-only TLS notice (${theme}) must not set aria-disabled on a generic div`
    );
    assert.equal(
      await tlsNotice.evaluate((el) => window.getComputedStyle(el).opacity),
      '1',
      `HTTP-only TLS notice (${theme}) must render at full opacity to preserve AA contrast`
    );
    const axeResults = await new AxeBuilder({ page })
      .include('[data-testid="first-run-recovery-grid"]')
      .withRules(['aria-allowed-attr', 'color-contrast'])
      .analyze();
    assert.deepEqual(
      axeResults.violations,
      [],
      `Expected zero aria-allowed-attr/color-contrast violations in recovery grid (${theme}), got: ${JSON.stringify(axeResults.violations, null, 2)}`
    );
    if (SCREENSHOT_DIR) {
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, `first-run-pairing-http-only-${theme}.png`) });
    }
  }

  // 2. Capture Light Mode screenshot of FirstRunPairingStage (with HTTPS visual TLS fingerprint expanded)
  if (SCREENSHOT_DIR) {
    currentCode = '482917';
    await page.goto(`${baseUrl}/pairing-stage-harness.html?mode=stage&theme=light`, { waitUntil: 'networkidle' });
    await page.getByRole('tab', { name: '6-Digit Code' }).click();
    await page.getByTestId('first-run-pairing-code').waitFor({ state: 'visible' });
    await page.getByRole('button', { name: /HTTPS \(PWA\)/i }).click();
    await page.getByTestId('tls-fingerprint-grid').waitFor({ state: 'visible' });
    await page.getByTestId('tls-fingerprint-toggle').click();
    await page.getByTestId('tls-fingerprint-hex').waitFor({ state: 'visible' });
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'first-run-pairing-6digit-light.png') });
  }

  // 3. Test DevicePairingQR modal displays the same live 6-digit code, rotates on event, recovery link,
  // and satisfies WCAG 2.5.3 Label in Name across refreshing, active, expired, and retry states
  currentCode = '482917';
  let releaseInitialModalCode;
  const initialModalCodeGate = new Promise((resolve) => {
    releaseInitialModalCode = resolve;
  });
  pairingCodeHandler = async (route) => {
    await initialModalCodeGate;
    pairingCodeHandler = null;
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
  };

  await page.goto(`${baseUrl}/pairing-stage-harness.html?mode=modal&theme=dark`, { waitUntil: 'domcontentloaded' });
  const modalRefreshButton = page.getByTestId('pairing-modal-code-refresh');
  await modalRefreshButton.waitFor({ state: 'visible' });

  // 3a. Refreshing state
  await page.waitForFunction(() => {
    const btn = document.querySelector('[data-testid="pairing-modal-code-refresh"]');
    return btn && btn.textContent?.trim() === 'Refreshing...';
  });
  await assertRefreshLabelInName(modalRefreshButton, /^Refreshing\.\.\.$/);

  // Release initial code -> 3b. Active countdown state
  releaseInitialModalCode();
  await page.getByTestId('pairing-modal-code-value').waitFor({ state: 'visible' });
  assert.equal((await page.getByTestId('pairing-modal-code-value').textContent())?.trim(), '482 917');
  await assertRefreshLabelInName(modalRefreshButton, /^Expires in \d+:\d{2}$/);

  await page.evaluate(() => {
    window.dispatchEvent(
      new CustomEvent('airbridge_pairing_credential_consumed', {
        detail: { kind: 'code', deviceName: 'Colleague Laptop', consumedAt: Date.now() },
      })
    );
  });
  await page.waitForFunction(
    () => {
      const el = document.querySelector('[data-testid="pairing-modal-code-value"]');
      return el && el.textContent.trim() === '718 203';
    },
    null,
    { timeout: 1000 }
  );
  await waitForActiveLiveRegion(page.getByTestId('pairing-modal-code-rotated-notice'), { timeout: 1000 });
  await page.getByRole('button', { name: /Connection trouble\? Run diagnostics/i }).click();
  const modalEvents = await page.evaluate(() => window.__pairingEvents);
  assert.deepEqual(modalEvents, ['modal-diagnostics']);

  // Verify DevicePairingQR join link copy announces polite status and preserves Label in Name
  const modalCopyBtn = page.getByTestId('pairing-modal-copy-link');
  assert.equal(await modalCopyBtn.getAttribute('aria-label'), null, 'DevicePairingQR copy button must not set static aria-label');
  const modalCopyDescId = await modalCopyBtn.getAttribute('aria-describedby');
  assert.ok(modalCopyDescId, 'DevicePairingQR copy button must expose aria-describedby');
  await modalCopyBtn.click();
  await page.waitForFunction(() => {
    const btn = document.querySelector('[data-testid="pairing-modal-copy-link"]');
    return btn && btn.textContent?.includes('Copied');
  });
  await page.waitForFunction(() => {
    const status = document.querySelector('[data-testid="pairing-modal-copy-link-status"]');
    return (
      status &&
      status.getAttribute('role') === 'status' &&
      status.getAttribute('aria-live') === 'polite' &&
      status.classList.contains('sr-only') &&
      status.textContent?.trim() === 'Pairing link copied'
    );
  });

  // Verify DevicePairingQR HTTPS mode renders the 4x4 visual TLS fingerprint card, unique grid aria-describedby while collapsed, and copy live region
  await page.getByRole('button', { name: /HTTPS \(PWA\)/i }).click();
  const modalFpGrid = page.getByTestId('tls-fingerprint-grid');
  await modalFpGrid.waitFor({ state: 'visible' });
  assert.equal(await modalFpGrid.locator('[data-testid="tls-fingerprint-cell"]').count(), 16);
  const modalFpDescId = await modalFpGrid.getAttribute('aria-describedby');
  assert.ok(modalFpDescId, 'TLS visual grid must expose aria-describedby while hex panel is collapsed');
  const modalFpDescText = await page.evaluate(
    (id) => document.getElementById(id)?.textContent?.trim() || '',
    modalFpDescId
  );
  assert.ok(
    modalFpDescText.includes('AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99'),
    `Expected TLS visual grid description to include fingerprint digest, got: ${modalFpDescText}`
  );
  const modalFpCopyBtn = page.getByTestId('tls-fingerprint-copy');
  assert.equal(await modalFpCopyBtn.getAttribute('aria-label'), null, 'TlsFingerprintCard copy button must not set static aria-label');
  await modalFpCopyBtn.click();
  await page.waitForFunction(() => {
    const status = document.querySelector('[data-testid="tls-fingerprint-copy-status"]');
    return (
      status &&
      status.getAttribute('role') === 'status' &&
      status.getAttribute('aria-live') === 'polite' &&
      status.classList.contains('sr-only') &&
      status.textContent?.trim() === 'Copied TLS SHA-256 fingerprint'
    );
  });

  await page.getByTestId('tls-fingerprint-toggle').click();
  await page.getByTestId('tls-fingerprint-hex').waitFor({ state: 'visible' });
  assert.equal((await page.getByTestId('tls-fingerprint-hex').textContent())?.trim(), 'AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99');

  if (SCREENSHOT_DIR) {
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'device-pairing-modal-dark.png') });
  }

  // 3c. Expired state -> 3d. Retry (error) state
  let releaseAutoRefreshAsError;
  const autoRefreshErrorGate = new Promise((resolve) => {
    releaseAutoRefreshAsError = resolve;
  });
  let expiryFlowRequests = 0;
  pairingCodeHandler = async (route) => {
    expiryFlowRequests += 1;
    if (expiryFlowRequests === 1) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          code: '551209',
          expiresInMs: 1100,
          expiresAt: Date.now() + 1100,
        }),
      });
      return;
    }
    await autoRefreshErrorGate;
    await route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'Host unavailable' }),
    });
  };

  await modalRefreshButton.click();
  await page.waitForFunction(
    () => {
      const btn = document.querySelector('[data-testid="pairing-modal-code-refresh"]');
      return btn && btn.textContent?.trim() === 'Expired';
    },
    null,
    { timeout: 5000 }
  );
  await assertRefreshLabelInName(modalRefreshButton, /^Expired$/);

  releaseAutoRefreshAsError();
  await page.waitForFunction(
    () => {
      const btn = document.querySelector('[data-testid="pairing-modal-code-refresh"]');
      return btn && btn.textContent?.trim() === 'Retry';
    },
    null,
    { timeout: 5000 }
  );
  await assertRefreshLabelInName(modalRefreshButton, /^Retry$/);
  pairingCodeHandler = null;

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
  codeMintSeq = 0;
  currentCode = '482917';
  await page.goto(`${baseUrl}/pairing-stage-harness.html?mode=stage&theme=dark&hostToken=test_host_secret`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('tab', { name: '6-Digit Code' }).click();
  await page.waitForFunction(() => {
    const el = document.querySelector('[data-testid="first-run-pairing-code"]');
    return el && el.textContent.trim() === '903 154';
  });
  assert.ok(ticketCounter >= 3, 'Expected ticket to rotate upon credential_consumed SSE event');

  // 6. Test SecurityTabPanel exposes 4x4 visual TLS fingerprint card, cert download, Trust Setup drawer, and phone install QR to non-host remote clients while keeping audit log host-only
  await page.goto(`${baseUrl}/pairing-stage-harness.html?mode=security-remote&theme=dark`, { waitUntil: 'domcontentloaded' });
  await page.getByTestId('tls-fingerprint-grid').waitFor({ state: 'visible' });
  assert.equal(await page.getByTestId('tls-fingerprint-grid').locator('[data-testid="tls-fingerprint-cell"]').count(), 16);
  const secCertLink = page.getByTestId('tls-cert-install-link');
  await secCertLink.waitFor({ state: 'visible' });
  assert.ok(((await secCertLink.getAttribute('href')) || '').includes('/api/office/tls-cert'));
  await page.getByTestId('tls-trust-drawer-toggle').click();
  await page.getByTestId('tls-trust-drawer').waitFor({ state: 'visible' });
  await page.getByTestId('tls-trust-os-ios').click();
  await page.getByTestId('tls-trust-install-qr').waitFor({ state: 'visible' });
  assert.equal(
    (await page.getByTestId('tls-trust-install-qr-url').textContent())?.trim(),
    'http://airbridge.local:5050/api/office/tls-cert?format=mobileconfig',
  );
  await page.getByTestId('tls-trust-os-android').click();
  assert.equal(
    (await page.getByTestId('tls-trust-install-qr-url').textContent())?.trim(),
    'http://airbridge.local:5050/api/office/tls-cert',
  );
  const axeSecTrust = await new AxeBuilder({ page })
    .include('[data-testid="tls-fingerprint-card"]')
    .withRules(['aria-allowed-attr', 'color-contrast'])
    .analyze();
  assert.deepEqual(
    axeSecTrust.violations,
    [],
    `Expected zero axe violations in SecurityTabPanel trust drawer, got: ${JSON.stringify(axeSecTrust.violations, null, 2)}`,
  );
  await page.getByTestId('tls-fingerprint-toggle').click();
  await page.getByTestId('tls-fingerprint-hex').waitFor({ state: 'visible' });
  assert.equal((await page.getByTestId('tls-fingerprint-hex').textContent())?.trim(), 'AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99');
  await page.getByTestId('tls-fingerprint-copy').click();
  await page.waitForFunction(() => {
    const btn = document.querySelector('[data-testid="tls-fingerprint-copy"]');
    return btn && btn.textContent?.includes('Copied');
  });
  assert.equal(
    await page.getByTestId('tls-fingerprint-copy-status').count(),
    0,
    'SecurityTabPanel must suppress local TlsFingerprintCard live status region when showToast handles confirmation'
  );
  const remoteEvents = await page.evaluate(() => window.__pairingEvents);
  assert.deepEqual(remoteEvents, ['remote-copy-fingerprint']);
  assert.equal(await page.getByText('Live Security Audit Log').count(), 0, 'Host-only Live Security Audit Log must remain hidden for remote clients');
  if (SCREENSHOT_DIR) {
    fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'security-tab-remote-dark.png'), fullPage: true });
  }

  // 6b. Test FirstRunPairingStage and DevicePairingQR expose Trust Setup & selectable target OS while HTTP is default (useHttps=false)
  await page.goto(`${baseUrl}/pairing-stage-harness.html?mode=stage&theme=dark`, { waitUntil: 'domcontentloaded' });
  await page.getByTestId('tls-trust-drawer-toggle').waitFor({ state: 'visible' });
  await page.getByTestId('first-run-recovery-os-ios').click();
  assert.ok(
    ((await page.getByTestId('first-run-tls-install-link').getAttribute('href')) || '').endsWith(
      '/api/office/tls-cert?format=mobileconfig',
    ),
    'Selecting iOS target OS in FirstRunPairingStage recovery tile must route to .mobileconfig',
  );
  await page.getByTestId('tls-trust-drawer-toggle').click();
  await page.getByTestId('tls-trust-os-ios').click();
  await page.getByTestId('tls-trust-install-qr').waitFor({ state: 'visible' });
  if (SCREENSHOT_DIR) {
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'first-run-http-trust-setup-dark.png'), fullPage: true });
  }

  await page.goto(`${baseUrl}/pairing-stage-harness.html?mode=modal&theme=dark`, { waitUntil: 'domcontentloaded' });
  await page.getByTestId('tls-trust-drawer-toggle').waitFor({ state: 'visible' });
  await page.getByTestId('tls-trust-drawer-toggle').click();
  await page.getByTestId('tls-trust-os-android').click();
  await page.getByTestId('tls-trust-install-qr').waitFor({ state: 'visible' });

  await context.close();

  // 7. Test OS-aware HTTPS trust setup drawer for iOS (.mobileconfig) and Android (inline CA cert)
  for (const scenario of [
    {
      name: 'ios',
      theme: 'dark',
      userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
      expectedHrefSuffix: '/api/office/tls-cert?format=mobileconfig',
      expectedOsTab: 'tls-trust-os-ios',
      expectedStepText: 'Certificate Trust Settings',
    },
    {
      name: 'android',
      theme: 'light',
      userAgent:
        'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Mobile Safari/537.36',
      expectedHrefSuffix: '/api/office/tls-cert',
      expectedOsTab: 'tls-trust-os-android',
      expectedStepText: 'Encryption & credentials',
    },
  ]) {
    const osCtx = await browser.newContext({
      viewport: { width: 1280, height: 860 },
      userAgent: scenario.userAgent,
      serviceWorkers: 'block',
      reducedMotion: 'reduce',
    });
    const osPage = await osCtx.newPage();
    await osPage.route('**/api/office/join-ticket', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, ticket: 'tkt_os_test', expiresInMs: 300000 }),
      });
    });
    await osPage.route('**/api/office/pairing-code', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, code: '482917', expiresInMs: 120000 }),
      });
    });

    await osPage.goto(
      `${baseUrl}/pairing-stage-harness.html?mode=stage&theme=${scenario.theme}`,
      { waitUntil: 'domcontentloaded' },
    );
    await osPage.getByRole('button', { name: /HTTPS \(PWA\)/i }).click();
    const headerInstallLink = osPage.getByTestId('tls-cert-install-link');
    await headerInstallLink.waitFor({ state: 'visible' });
    const headerHref = await headerInstallLink.getAttribute('href');
    assert.ok(
      headerHref && headerHref.endsWith(scenario.expectedHrefSuffix),
      `Expected ${scenario.name} header install href ending with ${scenario.expectedHrefSuffix}, got ${headerHref}`,
    );
    assert.equal(
      await headerInstallLink.getAttribute('download'),
      null,
      `Expected ${scenario.name} install link to omit forced download attribute`,
    );

    const recoveryInstallLink = osPage.getByTestId('first-run-tls-install-link');
    await recoveryInstallLink.waitFor({ state: 'visible' });
    const recoveryHref = await recoveryInstallLink.getAttribute('href');
    assert.ok(
      recoveryHref && recoveryHref.endsWith(scenario.expectedHrefSuffix),
      `Expected ${scenario.name} recovery tile href ending with ${scenario.expectedHrefSuffix}, got ${recoveryHref}`,
    );

    // Open Trust Setup drawer and verify OS default tab, ARIA semantics, and contrast
    const trustToggle = osPage.getByTestId('tls-trust-drawer-toggle');
    assert.equal(await trustToggle.getAttribute('aria-expanded'), 'false');
    await trustToggle.click();
    const trustDrawer = osPage.getByTestId('tls-trust-drawer');
    await trustDrawer.waitFor({ state: 'visible' });
    assert.equal(await trustToggle.getAttribute('aria-expanded'), 'true');
    assert.equal(
      await trustToggle.getAttribute('aria-controls'),
      await trustDrawer.getAttribute('id'),
    );
    assert.equal(
      await osPage.getByTestId(scenario.expectedOsTab).getAttribute('aria-pressed'),
      'true',
    );
    assert.ok(
      ((await trustDrawer.textContent()) || '').includes(scenario.expectedStepText),
      `Expected ${scenario.name} trust step text containing "${scenario.expectedStepText}"`,
    );
    const drawerInstallHref = await osPage
      .getByTestId('tls-trust-drawer-install-link')
      .getAttribute('href');
    assert.ok(
      drawerInstallHref && drawerInstallHref.endsWith(scenario.expectedHrefSuffix),
      `Expected ${scenario.name} drawer install href ending with ${scenario.expectedHrefSuffix}, got ${drawerInstallHref}`,
    );

    const axeTrust = await new AxeBuilder({ page: osPage })
      .include('[data-testid="tls-fingerprint-card"]')
      .withRules(['aria-allowed-attr', 'color-contrast'])
      .analyze();
    assert.deepEqual(
      axeTrust.violations,
      [],
      `Expected zero axe violations in trust setup drawer (${scenario.name}/${scenario.theme}), got: ${JSON.stringify(axeTrust.violations, null, 2)}`,
    );

    if (SCREENSHOT_DIR) {
      fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
      await osPage.screenshot({
        path: path.join(SCREENSHOT_DIR, `tls-trust-drawer-${scenario.name}-${scenario.theme}.png`),
        fullPage: true,
      });
    }

    await osCtx.close();
  }

  console.log('[PASS] FirstRunPairingStage & DevicePairingQR 6-digit code and guided recovery drawer tests');
} finally {
  await browser.close();
  await vite.close();
}
