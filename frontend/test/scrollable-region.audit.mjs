import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright';
import AxeBuilder from '@axe-core/playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');

const HARNESS_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>AirBridge ScrollableRegion Audit Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@scrollable-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { NetworkTroubleshooterModal } from '/src/components/NetworkTroubleshooterModal.tsx';
import { FilePreviewModal } from '/src/components/FilePreviewModal.tsx';
import { UniversalClipboard } from '/src/components/UniversalClipboard.tsx';
import { OfficeSecuritySettingsModal } from '/src/components/OfficeSecuritySettingsModal.tsx';
import { DevicePairingQR } from '/src/components/DevicePairingQR.tsx';

const MOCK_SERVER_INFO = {
  primaryIp: '192.168.1.42',
  port: 5050,
  httpsPort: 5443,
  os: 'macOS',
  isMac: true,
  isWindows: false,
  isLinux: false,
  isHost: true,
  tlsFingerprint: 'AA:BB:CC:DD:EE:FF:11:22:33:44:55:66',
  allIps: [
    { address: '192.168.1.42', interface: 'en0', isWifi: true },
  ],
  officeSecurity: {
    enabled: true,
    pin: '1234',
    authenticated: true,
    requiresAuth: false,
    isPendingApproval: false,
  },
  approvedDevices: [],
  pendingApprovalRequests: [],
};

const LONG_CLIPBOARD_TEXT = Array.from(
  { length: 28 },
  (_, i) => 'Line ' + String(i + 1).padStart(2, '0') + ': AirBridge clipboard sync payload for keyboard scroll verification.'
).join('\\n');

const MANY_DEVICES = Array.from({ length: 8 }, (_, i) => ({
  id: 'dev-' + (i + 1),
  name: i === 0 ? 'MacBook Pro Host' : 'Office Peer Device ' + (i + 1),
  os: i % 3 === 0 ? 'macOS' : i % 3 === 1 ? 'Android' : 'Linux',
  connectedAt: Date.now() - i * 10000,
  battery: { level: Math.max(20, 95 - i * 8), charging: i % 2 === 0 },
}));

const PREVIEW_FILE = {
  name: 'server-diagnostics.log',
  size: 12000,
  path: '/api/files/server-diagnostics.log',
  modified: Date.now(),
  isDirectory: false,
};

function ScrollableHarness() {
  const params = new URLSearchParams(window.location.search);
  const view = params.get('view') || 'troubleshooter';
  const savedTheme = localStorage.getItem('airbridge_theme');
  document.documentElement.classList.toggle('dark', savedTheme === 'dark');

  if (view === 'troubleshooter') {
    return React.createElement(
      'main',
      { className: 'min-h-screen p-6', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
      React.createElement(NetworkTroubleshooterModal, {
        isOpen: true,
        onClose: () => {},
        isConnected: true,
        connectionState: 'connected',
        lastCloseEvent: null,
        serverInfo: MOCK_SERVER_INFO,
        onReconnect: () => {},
        onOpenOnTheGo: () => {},
        showToast: () => {},
      })
    );
  }

  if (view === 'preview') {
    return React.createElement(
      'main',
      { className: 'min-h-screen p-6', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
      React.createElement(FilePreviewModal, {
        file: PREVIEW_FILE,
        files: [PREVIEW_FILE],
        onSelectFile: () => {},
        onDownload: () => {},
        onClose: () => {},
        showToast: () => {},
      })
    );
  }

  if (view === 'clipboard') {
    return React.createElement(
      'main',
      { className: 'min-h-screen max-w-2xl mx-auto p-6', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
      React.createElement(UniversalClipboard, {
        items: [
          {
            id: 'clip-overflow-1',
            from: 'Pixel 9 Pro',
            text: LONG_CLIPBOARD_TEXT,
            isUrl: false,
            timestamp: Date.now(),
          },
        ],
        onSendClipboard: () => true,
        isMac: true,
        isHost: true,
        showToast: () => {},
      })
    );
  }

  if (view === 'security') {
    return React.createElement(
      'main',
      { className: 'min-h-screen p-6', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
      React.createElement(OfficeSecuritySettingsModal, {
        isOpen: true,
        onClose: () => {},
        officeSecurityEnabled: true,
        officePin: '1234',
        serverUrl: '',
        serverInfo: MOCK_SERVER_INFO,
        roomSettings: {
          roomName: 'AirBridge Room',
          maxParticipants: 0,
          allowUploads: true,
          allowChat: true,
          allowClipboard: true,
        },
        onConfigureSecurity: async () => true,
        showToast: () => {},
      })
    );
  }

  return React.createElement(
    'main',
    { className: 'min-h-screen p-6', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
    React.createElement(DevicePairingQR, {
      isOpen: true,
      onClose: () => {},
      serverInfo: MOCK_SERVER_INFO,
      devices: MANY_DEVICES,
      myDeviceId: 'dev-1',
      officeSecurityEnabled: true,
      officePin: '1234',
    })
  );
}

createRoot(document.getElementById('root')).render(
  React.createElement(LazyMotion, { features: domAnimation, strict: true }, React.createElement(ScrollableHarness))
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
  const fallbacks = ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  for (const candidate of fallbacks) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

async function setupMockRoutes(page) {
  const longLogText = Array.from(
    { length: 120 },
    (_, i) => `[2026-12-18T00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}Z] INFO AirBridge transfer stream chunk ${i + 1} verified with SHA-256 checksum.`
  ).join('\n');

  const auditEvents = Array.from({ length: 12 }, (_, i) => ({
    id: `audit-${i + 1}`,
    timestamp: new Date(Date.now() - i * 30000).toISOString(),
    type: i % 2 === 0 ? 'PIN_VERIFIED' : 'DEVICE_APPROVED',
    ip: `192.168.1.${50 + i}`,
    detail: `Audit log entry #${i + 1}: Verified local peer connection on en0`,
  }));

  await page.route('**/api/files-raw/server-diagnostics.log*', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'text/plain; charset=utf-8',
      body: longLogText,
    })
  );

  await page.route('**/api/office/security-audit*', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ events: auditEvents }),
    })
  );

  await page.route('**/api/office/join-ticket*', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ticket: 'sample-ticket-5m' }),
    })
  );

  await page.route('**/api/info*', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        primaryIp: '192.168.1.42',
        port: 5050,
        httpsPort: 5443,
        os: 'macOS',
        isMac: true,
        isHost: true,
      }),
    })
  );

  await page.route('**/api/network-settings/autostart', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        supported: true,
        enabled: false,
        platform: 'darwin',
        method: 'launchd',
      }),
    })
  );

  await page.route('**/api/network-settings*', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        networkSettings: {
          port: 5050,
          httpsPort: 5443,
          httpsEnabled: true,
          preferredInterface: null,
          maxUploadBytes: 0,
        },
        interfaces: [
          {
            interface: 'en0',
            address: '192.168.1.42',
            isWifi: true,
            isEthernet: false,
            isHotspot: false,
            isVirtual: false,
            isVpn: false,
            isPrimary: true,
          },
        ],
      }),
    })
  );

  await page.route('**/api/diagnostics*', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        timestamp: Date.now(),
        hostname: 'macbook-pro.local',
        platform: 'darwin',
        os: 'macOS',
        isHost: true,
        ports: { http: 5050, https: 5443 },
        primaryIp: '192.168.1.42',
        interfaces: [
          {
            interface: 'en0',
            address: '192.168.1.42',
            isWifi: true,
            isEthernet: false,
            isHotspot: false,
            isVirtual: false,
            isVpn: false,
            isPrimary: true,
          },
        ],
        websocket: { activeClients: 2, uniqueDevices: 2, maxClients: 20 },
        officeSecurity: { enabled: true, requireApproval: false },
        roomSettings: { maxParticipants: 0 },
        firewall: {
          hostOs: 'macos',
          commands: {
            macos: [
              {
                label: 'Allow Node.js through macOS Application Firewall',
                command: 'sudo /usr/libexec/ApplicationFirewall/socketfilterfw --add "$(which node)" && sudo /usr/libexec/ApplicationFirewall/socketfilterfw --unblockapp "$(which node)"',
              },
              {
                label: 'Verify AirBridge is listening on port 5050',
                command: 'lsof -nP -iTCP:5050,5443 -sTCP:LISTEN && netstat -anv -p tcp | grep -E "5050|5443" | awk "{print $1, $4, $6}"',
              },
            ],
            windows: [],
            linux: [],
          },
        },
      }),
    })
  );
}

async function tabUntilFocused(page, selector, maxTabs = 45) {
  for (let i = 0; i < maxTabs; i += 1) {
    await page.keyboard.press('Tab');
    const isFocused = await page.evaluate((sel) => {
      const target = document.querySelector(sel);
      return Boolean(target && document.activeElement === target);
    }, selector);
    if (isFocused) {
      return true;
    }
  }
  return false;
}

async function verifyView(page, baseUrl, theme, spec, failures) {
  const label = `${theme}: ${spec.name}`;
  await page.goto(`${baseUrl}/scrollable-harness.html?view=${spec.view}`, { waitUntil: 'networkidle' });
  await page.waitForSelector(spec.selector, { timeout: 10000 });
  if (spec.waitForText) {
    await page.waitForSelector(`text=${spec.waitForText}`, { timeout: 10000 });
  }
  await page.waitForTimeout(280);

  // 1. Confirm the container genuinely overflows along its expected axis
  const metrics = await page.evaluate(({ sel, axis }) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    return {
      role: el.getAttribute('role'),
      ariaLabel: el.getAttribute('aria-label'),
      tabIndex: el.getAttribute('tabindex'),
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      overflows: axis === 'x' ? el.scrollWidth > el.clientWidth : el.scrollHeight > el.clientHeight,
    };
  }, { sel: spec.selector, axis: spec.axis });

  if (!metrics || !metrics.overflows) {
    failures.push({
      label,
      reason: `Expected overflowing container (${spec.axis}) for ${spec.selector}, got ${JSON.stringify(metrics)}`,
    });
    console.error(`  [FAIL] ${label}: container is not overflowing`);
    return;
  }

  if (metrics.role !== spec.expectedRole || !metrics.ariaLabel || metrics.tabIndex !== '0') {
    failures.push({
      label,
      reason: `Unexpected ARIA/tabindex attributes: ${JSON.stringify(metrics)}`,
    });
    console.error(`  [FAIL] ${label}: invalid ARIA/tabindex attributes`);
    return;
  }

  // 2. Run axe-core scrollable-region-focusable rule
  const axeResult = await new AxeBuilder({ page })
    .withRules(['scrollable-region-focusable'])
    .analyze();

  if (axeResult.violations.length > 0) {
    for (const violation of axeResult.violations) {
      for (const node of violation.nodes) {
        failures.push({
          label,
          reason: `axe scrollable-region-focusable: ${node.target.join(' > ')} - ${node.failureSummary || violation.help}`,
        });
      }
    }
    console.error(`  [FAIL] ${label}: ${axeResult.violations.length} axe violation(s)`);
    return;
  }

  // 3. Verify Tab reaches the scrollable region and triggers :focus-visible
  const reached = await tabUntilFocused(page, spec.selector);
  if (!reached) {
    failures.push({
      label,
      reason: `Could not focus ${spec.selector} via Tab key`,
    });
    console.error(`  [FAIL] ${label}: unreachable via Tab`);
    return;
  }

  // Wait two frames so reduced-motion 0.01ms transitions settle before reading computed styles
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

  const focusStyle = await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const style = window.getComputedStyle(el);
    return {
      matchesFocusVisible: el.matches(':focus-visible'),
      outlineStyle: style.outlineStyle,
      outlineWidth: style.outlineWidth,
      outlineColor: style.outlineColor,
      outlineOffset: style.outlineOffset,
      boxShadow: style.boxShadow,
      darkClass: document.documentElement.classList.contains('dark'),
    };
  }, spec.selector);

  if (
    !focusStyle?.matchesFocusVisible ||
    focusStyle.outlineStyle === 'none' ||
    focusStyle.outlineWidth === '0px' ||
    focusStyle.outlineOffset !== '-2px'
  ) {
    failures.push({
      label,
      reason: `Expected visible inset focus indicator on ${spec.selector}, got ${JSON.stringify(focusStyle)}`,
    });
    console.error(`  [FAIL] ${label}: focus-visible indicator missing or not inset`, focusStyle);
    return;
  }

  if (process.env.SCROLLABLE_SCREENSHOT_DIR) {
    fs.mkdirSync(process.env.SCROLLABLE_SCREENSHOT_DIR, { recursive: true });
    await page.screenshot({
      path: path.join(process.env.SCROLLABLE_SCREENSHOT_DIR, `${spec.view}-${theme}.png`),
    });
  }

  // Verify Shift+Tab and Tab round-trip back onto the scrollable region
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Tab');
  const refocused = await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    return Boolean(el && document.activeElement === el);
  }, spec.selector);

  if (!refocused) {
    failures.push({
      label,
      reason: `Shift+Tab followed by Tab did not restore focus to ${spec.selector}`,
    });
    console.error(`  [FAIL] ${label}: Shift+Tab round-trip failed`);
    return;
  }

  // 4. Verify keyboard arrow / page scrolling changes scrollLeft or scrollTop
  if (spec.axis === 'x') {
    const initial = await page.evaluate((sel) => document.querySelector(sel)?.scrollLeft ?? 0, spec.selector);
    for (let i = 0; i < 4; i += 1) {
      await page.keyboard.press('ArrowRight');
    }
    const scrolledRight = await page
      .waitForFunction(
        ({ sel, start }) => {
          const el = document.querySelector(sel);
          return Boolean(el && el.scrollLeft > start);
        },
        { sel: spec.selector, start: initial },
        { timeout: 2500 }
      )
      .then(() => true)
      .catch(() => false);
    await page.waitForTimeout(150);
    const afterRight = await page.evaluate((sel) => document.querySelector(sel)?.scrollLeft ?? 0, spec.selector);

    for (let i = 0; i < 6; i += 1) {
      await page.keyboard.press('ArrowLeft');
    }
    const scrolledLeft = await page
      .waitForFunction(
        ({ sel, peak }) => {
          const el = document.querySelector(sel);
          return Boolean(el && el.scrollLeft < peak);
        },
        { sel: spec.selector, peak: afterRight },
        { timeout: 2500 }
      )
      .then(() => true)
      .catch(() => false);
    const afterLeft = await page.evaluate((sel) => document.querySelector(sel)?.scrollLeft ?? 0, spec.selector);

    if (!(scrolledRight && scrolledLeft && afterRight > initial && afterLeft < afterRight)) {
      failures.push({
        label,
        reason: `ArrowRight/ArrowLeft did not scroll horizontally (initial=${initial}, afterRight=${afterRight}, afterLeft=${afterLeft})`,
      });
      console.error(`  [FAIL] ${label}: horizontal keyboard scroll failed`);
      return;
    }
  } else {
    const initial = await page.evaluate((sel) => document.querySelector(sel)?.scrollTop ?? 0, spec.selector);
    for (let i = 0; i < 3; i += 1) {
      await page.keyboard.press('ArrowDown');
    }
    const scrolledDown = await page
      .waitForFunction(
        ({ sel, start }) => {
          const el = document.querySelector(sel);
          return Boolean(el && el.scrollTop > start);
        },
        { sel: spec.selector, start: initial },
        { timeout: 2500 }
      )
      .then(() => true)
      .catch(() => false);
    await page.waitForTimeout(150);
    const afterDown = await page.evaluate((sel) => document.querySelector(sel)?.scrollTop ?? 0, spec.selector);

    await page.keyboard.press('PageDown');
    await page.waitForTimeout(250);
    const afterPageDown = await page.evaluate((sel) => document.querySelector(sel)?.scrollTop ?? 0, spec.selector);

    await page.keyboard.press('PageUp');
    await page.keyboard.press('ArrowUp');
    const scrolledUp = await page
      .waitForFunction(
        ({ sel, peak }) => {
          const el = document.querySelector(sel);
          return Boolean(el && el.scrollTop < peak);
        },
        { sel: spec.selector, peak: afterPageDown },
        { timeout: 2500 }
      )
      .then(() => true)
      .catch(() => false);
    const afterUp = await page.evaluate((sel) => document.querySelector(sel)?.scrollTop ?? 0, spec.selector);

    if (!(scrolledDown && scrolledUp && afterDown > initial && afterPageDown >= afterDown && afterUp < afterPageDown)) {
      failures.push({
        label,
        reason: `ArrowDown/PageDown/PageUp did not scroll vertically (initial=${initial}, afterDown=${afterDown}, afterPageDown=${afterPageDown}, afterUp=${afterUp})`,
      });
      console.error(`  [FAIL] ${label}: vertical keyboard scroll failed`);
      return;
    }
  }

  console.log(`  [PASS] ${label}`);
}

const VIEW_SPECS = [
  {
    view: 'troubleshooter',
    name: 'NetworkTroubleshooterModal firewall command',
    selector: 'pre[role="region"][tabindex="0"]',
    expectedRole: 'region',
    axis: 'x',
    waitForText: 'socketfilterfw',
  },
  {
    view: 'preview',
    name: 'FilePreviewModal text preview',
    selector: 'div[role="region"][aria-label^="File preview:"][tabindex="0"]',
    expectedRole: 'region',
    axis: 'y',
    waitForText: 'chunk 1 verified',
  },
  {
    view: 'clipboard',
    name: 'UniversalClipboard entry body',
    selector: 'div[role="group"][aria-label^="Clipboard entry from"][tabindex="0"]',
    expectedRole: 'group',
    axis: 'y',
    waitForText: 'Line 01:',
  },
  {
    view: 'security',
    name: 'OfficeSecuritySettingsModal audit log',
    selector: 'div[role="region"][aria-label="Security audit log"][tabindex="0"]',
    expectedRole: 'region',
    axis: 'y',
    waitForText: 'Audit log entry #1:',
  },
  {
    view: 'pairing',
    name: 'DevicePairingQR active devices list',
    selector: 'div[role="region"][aria-label="Active devices"][tabindex="0"]',
    expectedRole: 'region',
    axis: 'y',
    waitForText: 'Office Peer Device 8',
  },
];

async function auditTheme(browser, baseUrl, theme, failures) {
  console.log(`\nAuditing scrollable regions (${theme} theme):`);

  for (const spec of VIEW_SPECS) {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      serviceWorkers: 'block',
      reducedMotion: 'reduce',
    });
    await context.addInitScript((selectedTheme) => {
      localStorage.setItem('airbridge_theme', selectedTheme);
      document.documentElement.classList.toggle('dark', selectedTheme === 'dark');
    }, theme);

    try {
      const page = await context.newPage();
      await setupMockRoutes(page);
      await verifyView(page, baseUrl, theme, spec, failures);
    } finally {
      await context.close();
    }
  }
}

async function main() {
  const server = await createServer({
    root: frontendRoot,
    logLevel: 'error',
    server: {
      host: '127.0.0.1',
      port: 0,
      strictPort: false,
    },
    plugins: [
      {
        name: 'airbridge-scrollable-harness',
        configureServer(devServer) {
          devServer.middlewares.use(async (req, res, next) => {
            if (req.url && req.url.split('?')[0] === '/scrollable-harness.html') {
              const transformed = await devServer.transformIndexHtml(req.url, HARNESS_HTML);
              res.setHeader('Content-Type', 'text/html');
              res.end(transformed);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/@scrollable-harness') return '\0scrollable-harness';
          return null;
        },
        load(id) {
          if (id === '\0scrollable-harness') return HARNESS_ENTRY;
          return null;
        },
      },
    ],
  });

  await server.listen();
  const address = server.httpServer?.address();
  const port = typeof address === 'object' && address ? address.port : 5173;
  const baseUrl = `http://127.0.0.1:${port}`;

  const executablePath = resolveChromiumExecutable();
  const browser = await chromium.launch({
    headless: true,
    executablePath,
    args: ['--no-sandbox', '--disable-gpu'],
  });

  const failures = [];
  try {
    await auditTheme(browser, baseUrl, 'light', failures);
    await auditTheme(browser, baseUrl, 'dark', failures);
  } finally {
    await browser.close();
    await server.close();
  }

  if (failures.length > 0) {
    console.error(`\nScrollable-region audit failed with ${failures.length} issue(s):`);
    for (const f of failures) {
      console.error(`\n- [${f.label}] ${f.reason}`);
    }
    process.exit(1);
  }

  console.log('\nAll light and dark scrollable-region accessibility and keyboard scroll checks passed.');
}

main().catch((err) => {
  console.error('Scrollable-region audit encountered an unexpected error:', err);
  process.exit(1);
});
