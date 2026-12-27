import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');
const SCREENSHOT_DIR = process.env.DRAG_DROP_SCREENSHOT_DIR || '';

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

async function saveScreenshot(page, filename) {
  if (!SCREENSHOT_DIR) return;
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, filename) });
}

const MOCK_SERVER_INFO = {
  primaryIp: '192.168.1.42',
  port: 5050,
  httpsPort: null,
  mdnsActive: true,
  localHostname: 'airbridge.local',
  hostname: 'Studio Mac',
  os: 'macOS',
  isMac: true,
  isWindows: false,
  isLinux: false,
  isHost: true,
  allIps: [{ address: '192.168.1.42', interface: 'en0', isWifi: true }],
};

const NOW = Date.now();
const MOCK_DEVICES = [
  {
    id: 'dev-host',
    name: 'Studio Mac',
    os: 'macOS',
    ip: '192.168.1.10',
    connectedAt: NOW - 120000,
    isHost: true,
  },
  {
    id: 'peer-macbook',
    name: 'MacBook Pro',
    os: 'macOS',
    ip: '192.168.1.42',
    connectedAt: NOW - 90000,
  },
  {
    id: 'peer-pixel',
    name: 'Pixel 9 Pro',
    os: 'Android',
    ip: '192.168.1.51',
    connectedAt: NOW - 60000,
  },
  {
    id: 'peer-ipad',
    name: 'iPad Air',
    os: 'iOS',
    ip: '192.168.1.58',
    connectedAt: NOW - 30000,
  },
];

const MOCK_ROOM_DIRECTORY = MOCK_DEVICES.map((d) => ({
  deviceId: d.id,
  roomAlias: null,
  isPinned: false,
  lastKnownName: d.name,
  os: d.os,
  lastSeenAt: d.connectedAt,
  isOnline: true,
  battery: null,
  ip: d.ip,
}));

async function setupMockedPage(context, theme = 'light') {
  const page = await context.newPage();
  await page.setViewportSize({ width: 1280, height: 900 });

  await page.addInitScript(({ initialTheme }) => {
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
    localStorage.setItem('airbridge_theme', initialTheme);
    localStorage.setItem('airbridge_device_id', 'dev-host');
    localStorage.setItem('airbridge_device_name', 'Studio Mac');
  }, { initialTheme: theme });

  // Catch-all API route registered first (lowest priority in Playwright)
  await page.route('**/api/**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({}),
    });
  });

  await page.route('**/api/info', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(MOCK_SERVER_INFO),
    });
  });

  await page.route('**/api/files', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ files: [] }),
    });
  });

  await page.route('**/api/share-links', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ links: [] }),
    });
  });

  await page.route('**/api/update/status', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ updateAvailable: false, currentVersion: '1.1.0' }),
    });
  });

  await page.routeWebSocket('**/ws**', (ws) => {
    const initPayload = JSON.stringify({
      type: 'init',
      deviceId: 'dev-host',
      devices: MOCK_DEVICES,
      roomDirectory: MOCK_ROOM_DIRECTORY,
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
    });
    setTimeout(() => {
      try {
        ws.send(initPayload);
      } catch {
        // Ignore if closed during teardown
      }
    }, 50);
  });

  return page;
}

async function dispatchFileDrag(page, targetSelector, eventType, options = {}) {
  await page.evaluate(
    ({ selector, type, fileName, relatedSelector }) => {
      const target = selector === 'window' ? window : document.querySelector(selector);
      if (!target) {
        throw new Error(`Target not found for selector: ${selector}`);
      }
      const dt = new DataTransfer();
      if (fileName) {
        dt.items.add(new File(['airbridge drag test payload'], fileName, { type: 'application/pdf' }));
      }
      const relatedTarget = relatedSelector
        ? relatedSelector === 'body'
          ? document.body
          : document.querySelector(relatedSelector)
        : null;
      const event = new DragEvent(type, {
        bubbles: true,
        cancelable: true,
        dataTransfer: dt,
        relatedTarget,
      });
      target.dispatchEvent(event);
    },
    {
      selector: targetSelector,
      type: eventType,
      fileName: options.fileName ?? 'brand-deck.pdf',
      relatedSelector: options.relatedSelector ?? null,
    }
  );
}

async function runTests() {
  const vite = await createServer({
    root: frontendRoot,
    server: { port: 0, strictPort: false, hmr: false },
    logLevel: 'error',
  });

  await vite.listen();
  const address = vite.httpServer?.address();
  assert.ok(address && typeof address === 'object', 'Expected Vite server address');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const browser = await chromium.launch({
    headless: true,
    executablePath: resolveChromiumExecutable(),
    args: ['--no-sandbox'],
  });

  try {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    const page = await setupMockedPage(context, 'light');

    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });

    // Wait for Room Directory peer rows to render
    const pixelRow = page.locator('[data-peer-drop-target="peer-pixel"]');
    const macbookRow = page.locator('[data-peer-drop-target="peer-macbook"]');
    await pixelRow.waitFor({ state: 'visible', timeout: 15000 });
    await macbookRow.waitFor({ state: 'visible', timeout: 5000 });

    // 1. Trigger global file drag on Transfer tab
    await dispatchFileDrag(page, 'window', 'dragenter');

    const portal = page.getByTestId('drag-drop-portal');
    const frame = page.getByTestId('drag-drop-frame');
    const pill = page.getByTestId('drag-drop-pill');
    await portal.waitFor({ state: 'visible', timeout: 5000 });
    await frame.waitFor({ state: 'visible', timeout: 5000 });
    await pill.waitFor({ state: 'visible', timeout: 5000 });

    // Verify portal is non-occluding (transparent background, no backdrop blur, pointer-events: none)
    const portalStyles = await portal.evaluate((el) => {
      const cs = getComputedStyle(el);
      return {
        backgroundColor: cs.backgroundColor,
        pointerEvents: cs.pointerEvents,
        backdropFilter: cs.backdropFilter,
      };
    });
    assert.equal(portalStyles.backgroundColor, 'rgba(0, 0, 0, 0)', 'DragDropPortal must have transparent background');
    assert.equal(portalStyles.pointerEvents, 'none', 'DragDropPortal must be pointer-events-none');
    assert.ok(
      portalStyles.backdropFilter === 'none' || portalStyles.backdropFilter === '',
      `DragDropPortal must not blur the viewport, got: ${portalStyles.backdropFilter}`
    );

    const pillText = await pill.textContent();
    assert.ok(pillText?.includes('Drop to beam to AirBridge'), `Expected dragOverlayTitle in pill, got: ${pillText}`);

    // Verify online peer rows stay unobstructed and display dashed drop-ready borders
    assert.equal(await macbookRow.getAttribute('data-global-drop-ready'), 'true');
    assert.equal(await pixelRow.getAttribute('data-global-drop-ready'), 'true');
    const macbookBorderStyle = await macbookRow.evaluate((el) => getComputedStyle(el).borderTopStyle);
    assert.equal(macbookBorderStyle, 'dashed', 'Online peer row should have dashed border during global drag');

    const hitInsidePixelRow = await pixelRow.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      const topEl = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return Boolean(topEl && el.contains(topEl));
    });
    assert.equal(hitInsidePixelRow, true, 'Peer row must remain unobstructed by DragDropPortal');

    // 2. Hover Pixel 9 Pro peer row and verify dropToSend status & child dragleave guard
    await dispatchFileDrag(page, '[data-peer-drop-target="peer-pixel"]', 'dragover');
    assert.equal(await pixelRow.getAttribute('data-drop-hover'), 'true');
    const pixelTextHovered = await pixelRow.textContent();
    assert.ok(
      pixelTextHovered?.includes('Drop files to send directly'),
      `Expected dropToSend text on hovered peer, got: ${pixelTextHovered}`
    );

    await saveScreenshot(page, 'transfer-active-drag-light.png');

    // Leaving to a child element inside the peer row must NOT clear hover state
    await dispatchFileDrag(page, '[data-peer-drop-target="peer-pixel"]', 'dragleave', {
      relatedSelector: '[data-peer-drop-target="peer-pixel"] p',
    });
    assert.equal(
      await pixelRow.getAttribute('data-drop-hover'),
      'true',
      'onPeerDragLeave must not clear hover when relatedTarget is inside the peer row'
    );

    // Leaving outside the peer row must clear hover state
    await dispatchFileDrag(page, '[data-peer-drop-target="peer-pixel"]', 'dragleave', {
      relatedSelector: 'body',
    });
    assert.equal(await pixelRow.getAttribute('data-drop-hover'), null);

    // 3. Verify window dragleave clears isGlobalDragging and clamps dragCounter at 0
    await dispatchFileDrag(page, 'window', 'dragleave');
    await portal.waitFor({ state: 'detached', timeout: 5000 });
    assert.equal(await macbookRow.getAttribute('data-global-drop-ready'), null);

    // Extra dragleave should clamp counter at 0 so next single dragenter activates immediately
    await dispatchFileDrag(page, 'window', 'dragleave');
    await dispatchFileDrag(page, 'window', 'dragenter');
    await portal.waitFor({ state: 'visible', timeout: 5000 });

    // Window blur clears global dragging
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await portal.waitFor({ state: 'detached', timeout: 5000 });

    // Window dragend clears global dragging
    await dispatchFileDrag(page, 'window', 'dragenter');
    await portal.waitFor({ state: 'visible', timeout: 5000 });
    await page.evaluate(() => window.dispatchEvent(new DragEvent('dragend')));
    await portal.waitFor({ state: 'detached', timeout: 5000 });

    // Fallback window drop still stages files in Transfer and clears global dragging
    await dispatchFileDrag(page, 'window', 'dragenter');
    await portal.waitFor({ state: 'visible', timeout: 5000 });
    await dispatchFileDrag(page, 'window', 'drop', { fileName: 'brand-deck.pdf' });
    await portal.waitFor({ state: 'detached', timeout: 5000 });
    await page.getByText('brand-deck.pdf', { exact: true }).waitFor({ state: 'visible', timeout: 5000 });

    // 4. Switch to Chat tab and verify DragDropPortal hides while Chat's z-20 overlay is active
    await page.locator('header').getByRole('button', { name: /^Chat$/i }).first().click();
    const chatDropzone = page.getByTestId('peer-chat-dropzone');
    const chatOverlay = page.getByTestId('peer-chat-drag-overlay');
    await chatDropzone.waitFor({ state: 'visible', timeout: 10000 });

    // Global drag enters window outside Chat -> DragDropPortal visible
    await dispatchFileDrag(page, 'window', 'dragenter');
    await portal.waitFor({ state: 'visible', timeout: 5000 });
    assert.equal(await chatOverlay.count(), 0);

    // Drag enters Chat thread -> Chat z-20 overlay visible, DragDropPortal hidden
    await dispatchFileDrag(page, '[data-testid="peer-chat-dropzone"]', 'dragenter');
    await chatOverlay.waitFor({ state: 'visible', timeout: 5000 });
    await portal.waitFor({ state: 'detached', timeout: 5000 });

    await saveScreenshot(page, 'chat-active-drag-light.png');

    // Drag leaves Chat back to window -> Chat overlay hidden, DragDropPortal returns
    await dispatchFileDrag(page, '[data-testid="peer-chat-dropzone"]', 'dragleave');
    await chatOverlay.waitFor({ state: 'detached', timeout: 5000 });
    await portal.waitFor({ state: 'visible', timeout: 5000 });

    // Drag enters Chat and cursor exits browser (blur) -> both overlays clear cleanly
    await dispatchFileDrag(page, '[data-testid="peer-chat-dropzone"]', 'dragenter');
    await chatOverlay.waitFor({ state: 'visible', timeout: 5000 });
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await chatOverlay.waitFor({ state: 'detached', timeout: 5000 });
    assert.equal(await portal.count(), 0, 'DragDropPortal must stay cleared after blur from inside Chat');

    // 5. Capture dark-mode Transfer active drag screenshot when requested
    if (SCREENSHOT_DIR) {
      const darkPage = await setupMockedPage(context, 'dark');
      await darkPage.goto(baseUrl, { waitUntil: 'domcontentloaded' });
      const darkPixelRow = darkPage.locator('[data-peer-drop-target="peer-pixel"]');
      await darkPixelRow.waitFor({ state: 'visible', timeout: 15000 });
      await dispatchFileDrag(darkPage, 'window', 'dragenter');
      await darkPage.getByTestId('drag-drop-portal').waitFor({ state: 'visible', timeout: 5000 });
      await dispatchFileDrag(darkPage, '[data-peer-drop-target="peer-pixel"]', 'dragover');
      await saveScreenshot(darkPage, 'transfer-active-drag-dark.png');
      await darkPage.close();
    }

    await context.close();
    console.log('dragDropVisibility.test.mjs: all assertions passed');
  } finally {
    await browser.close();
    await vite.close();
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
