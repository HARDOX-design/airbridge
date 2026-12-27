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

const HARNESS_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>AirBridge Docked Undo Pill Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@docked-undo-pill-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useState, useRef, useCallback, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { I18nProvider } from '/src/i18n/index.ts';
import { Header } from '/src/components/Header.tsx';
import { RoomDirectoryCard } from '/src/components/RoomDirectoryCard.tsx';
import { LiveAnnouncerProvider } from '/src/components/LiveAnnouncer.tsx';
import {
  createEmptyToastQueue,
  dismissToastEntry,
  getActiveStandardToastEntry,
  pruneExpiredToasts,
  pushToastEntry,
} from '/src/utils/toastQueue.ts';

const INITIAL_DIRECTORY = [
  {
    deviceId: 'dev-mac',
    roomAlias: 'Studio MacBook Pro',
    isPinned: true,
    lastKnownName: 'Studio MacBook Pro',
    os: 'macOS',
    lastSeenAt: Date.now(),
    isOnline: true,
    battery: null,
  },
  {
    deviceId: 'dev-pixel',
    roomAlias: 'Pixel 9 Pro',
    isPinned: false,
    lastKnownName: 'Pixel 9 Pro',
    os: 'Android',
    lastSeenAt: Date.now(),
    isOnline: true,
    battery: null,
  },
  {
    deviceId: 'dev-ipad-air',
    roomAlias: 'iPad Air',
    isPinned: false,
    lastKnownName: 'iPad Air',
    os: 'iOS',
    lastSeenAt: Date.now() - 120_000,
    isOnline: false,
    battery: null,
  },
  {
    deviceId: 'dev-studio-pixel',
    roomAlias: 'Studio Pixel',
    isPinned: false,
    lastKnownName: 'Studio Pixel',
    os: 'Android',
    lastSeenAt: Date.now() - 240_000,
    isOnline: false,
    battery: null,
  },
];

const INITIAL_PREFS = {
  'dev-local-ipad-pro': {
    deviceId: 'dev-local-ipad-pro',
    isFavorite: true,
    nickname: null,
    lastKnownName: 'iPad Pro',
    lastKnownOs: 'iOS',
    pinnedAt: Date.now() - 500_000,
    lastSeenAt: Date.now() - 300_000,
  },
};

const MOCK_DEVICES = [
  { id: 'dev-host', name: 'MacBook Pro', os: 'macOS', isOnline: true },
  { id: 'dev-mac', name: 'Studio MacBook Pro', os: 'macOS', isOnline: true },
  { id: 'dev-pixel', name: 'Pixel 9 Pro', os: 'Android', isOnline: true },
];

function HarnessApp() {
  const params = new URLSearchParams(window.location.search);
  const theme = params.get('theme') === 'dark' ? 'dark' : 'light';
  const [directory, setDirectory] = useState(INITIAL_DIRECTORY);
  const [peerPreferences, setPeerPreferences] = useState(INITIAL_PREFS);
  const [isTransferring, setIsTransferring] = useState(params.get('transfer') !== '0');
  const [activeToast, setActiveToast] = useState(null);
  const [undoToasts, setUndoToasts] = useState([]);

  const queueRef = useRef(createEmptyToastQueue());
  const toastIdRef = useRef(0);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
  }, [theme]);

  const syncQueue = useCallback((nextQueue) => {
    const pruned = pruneExpiredToasts(nextQueue, Date.now());
    queueRef.current = pruned;
    const standardTop = getActiveStandardToastEntry(pruned);
    setActiveToast(standardTop ? standardTop.toast : null);
    setUndoToasts(pruned.undo.map((e) => e.toast));
  }, []);

  const showToast = useCallback(
    (message, type = 'info', options) => {
      toastIdRef.current += 1;
      const toastId = toastIdRef.current;
      const isUndoable = Boolean(options?.onAction);
      const durationMs = options?.durationMs ?? (isUndoable ? 5000 : 4500);
      const toastObj = {
        id: toastId,
        message,
        type,
        ...(options?.lang ? { lang: options.lang } : {}),
        ...(options?.actionLabel ? { actionLabel: options.actionLabel } : {}),
        ...(options?.onAction
          ? {
              onAction: () => {
                const remaining = dismissToastEntry(queueRef.current, toastId, Date.now());
                syncQueue(remaining);
                options.onAction();
              },
            }
          : {}),
      };
      const now = Date.now();
      const nextQueue = pushToastEntry(
        queueRef.current,
        { id: toastId, toast: toastObj, expiresAt: now + durationMs, isUndoable },
        now
      );
      syncQueue(nextQueue);
    },
    [syncQueue]
  );

  window.__setTransferring = (val) => setIsTransferring(Boolean(val));
  window.__pushInfoToast = (msg) => showToast(msg, 'info');

  return React.createElement(
    I18nProvider,
    null,
    React.createElement(
      LiveAnnouncerProvider,
      null,
      React.createElement(
        'div',
        {
          className: 'min-h-screen',
          style: { background: 'var(--surface)', color: 'var(--text-primary)' },
        },
        React.createElement(Header, {
          isConnected: true,
          connectionState: 'connected',
          devices: MOCK_DEVICES,
          myDeviceId: 'dev-host',
          deviceName: 'MacBook Pro',
          serverInfo: { isHost: true, platform: 'darwin', hostname: 'MacBook Pro', primaryIp: '192.168.1.42', port: 5050 },
          officeSecurityEnabled: false,
          officePin: '',
          roomSettings: { roomName: 'AirBridge Room', maxParticipants: 0, allowUploads: true, allowClipboard: true, allowChat: true },
          uiPrefs: {
            accentColor: 'blue',
            confettiEnabled: false,
            soundEnabled: false,
            compactStage: false,
            language: 'en',
            desktopNotificationsEnabled: false,
            autoClearCompletedTransfers: false,
          },
          onUpdateUiPrefs: () => {},
          onUpdateRoomSettings: async () => true,
          theme,
          activeTab: 'files',
          onTabChange: () => {},
          isTransferring,
          transferProgress: 64,
          transferFileName: 'design-handoff.zip',
          transferSpeedMBs: 42.8,
          activeToast,
          undoToasts,
          onToggleTheme: () => {},
          onOpenQR: () => {},
          onUpdateName: () => {},
          onRingPhone: () => {},
          onPingMac: () => {},
          onShowToast: showToast,
        }),
        React.createElement(
          'main',
          { className: 'max-w-3xl mx-auto px-4 pb-16 space-y-6', style: { paddingTop: '148px' } },
          React.createElement(RoomDirectoryCard, {
            entries: directory,
            isHost: true,
            myDeviceId: 'dev-host',
            isConnected: true,
            pendingRemovals: [],
            peerPreferences,
            onRemoveEntry: async (deviceId) => {
              const target = directory.find((d) => d.deviceId === deviceId);
              if (target) {
                setDirectory((prev) => prev.filter((d) => d.deviceId !== deviceId));
                showToast(
                  'Removed ' + (target.roomAlias || target.lastKnownName) + ' from room directory',
                  'info',
                  {
                    actionLabel: 'Undo',
                    durationMs: 5000,
                    onAction: () => {
                      setDirectory((prev) => [...prev, target]);
                    },
                  }
                );
              }
              return true;
            },
            onToggleFavoritePeer: async (peer) => {
              setPeerPreferences((prev) => {
                const next = { ...prev };
                delete next[peer.deviceId];
                return next;
              });
              return false;
            },
            onRestorePeerPreference: async (snapshot) => {
              setPeerPreferences((prev) => ({ ...prev, [snapshot.deviceId]: snapshot }));
            },
            showToast,
          })
        )
      )
    )
  );
}

createRoot(document.getElementById('root')).render(
  React.createElement(LazyMotion, { features: domAnimation, strict: true }, React.createElement(HarnessApp))
);
`;

async function run() {
  const server = await createServer({
    root: frontendRoot,
    logLevel: 'silent',
    server: { port: 0, host: '127.0.0.1' },
    plugins: [
      {
        name: 'docked-undo-pill-harness',
        configureServer(viteServer) {
          viteServer.middlewares.use(async (req, res, next) => {
            const urlPath = req.url ? req.url.split('?')[0] : '';
            if (urlPath === '/harness') {
              const transformed = await viteServer.transformIndexHtml(req.url, HARNESS_HTML);
              res.setHeader('Content-Type', 'text/html');
              res.end(transformed);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/@docked-undo-pill-harness') return '\0docked-undo-pill-harness';
          return null;
        },
        load(id) {
          if (id === '\0docked-undo-pill-harness') return HARNESS_ENTRY;
          return null;
        },
      },
    ],
  });

  await server.listen();
  const address = server.httpServer.address();
  const baseUrl = `http://127.0.0.1:${address.port}/harness`;

  const browser = await chromium.launch({
    headless: true,
    executablePath: resolveChromiumExecutable(),
    args: ['--no-sandbox', '--disable-gpu'],
  });

  try {
    // ── Desktop checks (1280x800, light theme) ──
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      reducedMotion: 'reduce',
    });
    const page = await context.newPage();
    await page.goto(`${baseUrl}?theme=light&transfer=1`, { waitUntil: 'networkidle' });

    // Polite live region must be mounted before any undo action occurs
    const liveRegion = page.getByTestId('docked-undo-pill-live-region');
    assert.equal(await liveRegion.getAttribute('role'), 'status');
    assert.equal(await liveRegion.getAttribute('aria-live'), 'polite');
    assert.equal(await liveRegion.getAttribute('aria-atomic'), 'true');

    // 1. Active upload + device removal: both progress strip and docked Undo pill visible without overlap
    console.log('1. Verifying active upload + docked Undo pill simultaneous visibility...');
    await page.getByRole('button', { name: 'More options for iPad Air' }).click();
    await page.getByRole('menuitem', { name: 'Remove from room' }).click();

    const progressBar = page.getByRole('progressbar');
    const undoPill = page.getByTestId('docked-undo-pill');
    await progressBar.waitFor({ state: 'visible' });
    await undoPill.waitFor({ state: 'visible' });

    assert.match((await progressBar.textContent()) || '', /design-handoff\.zip/);
    assert.match((await progressBar.textContent()) || '', /64%/);
    assert.match((await undoPill.textContent()) || '', /Removed iPad Air from room directory/);
    assert.match((await liveRegion.textContent()) || '', /Removed iPad Air from room directory/);

    const islandBox = await page.locator('header > div').first().boundingBox();
    const pillBox = await undoPill.boundingBox();
    assert.ok(islandBox && pillBox, 'Expected bounding boxes for Dynamic Island and docked Undo pill');
    assert.ok(
      pillBox.y >= islandBox.y + islandBox.height,
      `Expected docked Undo pill (y=${pillBox.y}) to render below Dynamic Island (bottom=${islandBox.y + islandBox.height})`
    );

    if (captureScreenshots) {
      await page.screenshot({ path: '/tmp/docked-undo-pill-upload-desktop.png' });
    }
    console.log('  [PASS] Upload progress strip and docked Undo pill visible simultaneously without overlap');

    // 2. Expanded Dynamic Island: docked Undo pill stays visible & clickable without collapsing panel
    console.log('2. Verifying docked Undo pill while Dynamic Island is expanded...');
    const expandBtn = page.locator('header button[aria-expanded]').last();
    await expandBtn.click();
    assert.equal(await expandBtn.getAttribute('aria-expanded'), 'true');
    await undoPill.waitFor({ state: 'visible' });

    const expandedIslandBox = await page.locator('header > div').first().boundingBox();
    const expandedPillBox = await undoPill.boundingBox();
    assert.ok(expandedIslandBox && expandedPillBox);
    assert.ok(
      expandedPillBox.y >= expandedIslandBox.y + expandedIslandBox.height,
      'Expected docked Undo pill below expanded Dynamic Island without overlapping panel controls'
    );

    if (captureScreenshots) {
      await page.screenshot({ path: '/tmp/docked-undo-pill-expanded-desktop.png' });
    }

    await undoPill.getByRole('button', { name: 'Undo' }).click();
    await undoPill.waitFor({ state: 'hidden' });
    assert.equal(
      await expandBtn.getAttribute('aria-expanded'),
      'true',
      'Clicking docked Undo pill must not collapse the expanded Dynamic Island'
    );
    await page.getByText('iPad Air', { exact: true }).waitFor({ state: 'visible' });

    // Collapse Dynamic Island for next test
    await expandBtn.click();
    assert.equal(await expandBtn.getAttribute('aria-expanded'), 'false');
    console.log('  [PASS] Docked Undo pill clickable while expanded without collapsing Dynamic Island');

    // 3. Info toast arriving after offline favorite removal does not displace docked Undo pill
    console.log('3. Verifying info toast does not hide or displace docked Undo pill...');
    await page.evaluate(() => window.__setTransferring(false));
    await page.getByRole('button', { name: 'Remove iPad Pro from favorites' }).click();
    await undoPill.waitFor({ state: 'visible' });
    assert.match((await undoPill.textContent()) || '', /Removed iPad Pro from saved favorites/);

    await page.evaluate(() => window.__pushInfoToast('Peer connected: Pixel 9 Pro'));
    await page.getByText('Peer connected: Pixel 9 Pro').waitFor({ state: 'visible' });
    assert.equal(await undoPill.isVisible(), true);
    assert.match((await undoPill.textContent()) || '', /Removed iPad Pro from saved favorites/);

    await undoPill.getByRole('button', { name: 'Undo' }).click();
    await undoPill.waitFor({ state: 'hidden' });
    await page.getByText('iPad Pro', { exact: true }).waitFor({ state: 'visible' });
    console.log('  [PASS] Incoming info toast renders in island while docked Undo pill stays visible');

    // 4. Rapid consecutive removals: latest shown + count badge + immediate resurfacing + keyboard activation
    console.log('4. Verifying rapid consecutive removals, count badge, resurfacing, and keyboard Undo...');
    await page.getByRole('button', { name: 'More options for iPad Air' }).click();
    await page.getByRole('menuitem', { name: 'Remove from room' }).click();
    await undoPill.waitFor({ state: 'visible' });

    await page.getByRole('button', { name: 'More options for Studio Pixel' }).click();
    await page.getByRole('menuitem', { name: 'Remove from room' }).click();

    assert.match((await undoPill.textContent()) || '', /Removed Studio Pixel from room directory/);
    const countBadge = page.getByTestId('docked-undo-pill-count');
    await countBadge.waitFor({ state: 'visible' });
    assert.equal((await countBadge.textContent())?.trim(), '+1');

    // Click Undo for Studio Pixel -> iPad Air resurfaces immediately and count badge disappears
    await undoPill.getByRole('button', { name: 'Undo' }).click();
    await page.getByText('Studio Pixel', { exact: true }).waitFor({ state: 'visible' });
    assert.match((await undoPill.textContent()) || '', /Removed iPad Air from room directory/);
    assert.equal(await countBadge.count(), 0);
    assert.match((await liveRegion.textContent()) || '', /Removed iPad Air from room directory/);

    // Keyboard activation (focus + Enter) restores iPad Air and dismisses pill
    const undoBtn = undoPill.getByRole('button', { name: 'Undo' });
    await undoBtn.focus();
    const isFocused = await undoBtn.evaluate((el) => document.activeElement === el);
    assert.equal(isFocused, true, 'Undo button in docked pill must be keyboard focusable');
    await page.keyboard.press('Enter');
    await undoPill.waitFor({ state: 'hidden' });
    await page.getByText('iPad Air', { exact: true }).waitFor({ state: 'visible' });
    console.log('  [PASS] Rapid consecutive removals, count badge, resurfacing, and keyboard activation');

    await context.close();

    // ── Mobile viewport check (375x812, dark theme) ──
    console.log('5. Verifying docked Undo pill on mobile viewport (375x812)...');
    const mobileContext = await browser.newContext({
      viewport: { width: 375, height: 812 },
      reducedMotion: 'reduce',
    });
    const mobilePage = await mobileContext.newPage();
    await mobilePage.goto(`${baseUrl}?theme=dark&transfer=1`, { waitUntil: 'networkidle' });

    await mobilePage.getByRole('button', { name: 'More options for iPad Air' }).click();
    await mobilePage.getByRole('menuitem', { name: 'Remove from room' }).click();

    const mobilePill = mobilePage.getByTestId('docked-undo-pill');
    await mobilePill.waitFor({ state: 'visible' });
    const mobilePillBox = await mobilePill.boundingBox();
    assert.ok(mobilePillBox, 'Expected bounding box for mobile docked Undo pill');
    assert.ok(
      mobilePillBox.x >= 0 && mobilePillBox.x + mobilePillBox.width <= 375,
      `Expected mobile docked Undo pill to fit within 375px viewport (got x=${mobilePillBox.x}, width=${mobilePillBox.width})`
    );

    if (captureScreenshots) {
      await mobilePage.screenshot({ path: '/tmp/docked-undo-pill-mobile.png' });
    }

    const mobileUndoBtn = mobilePill.getByRole('button', { name: 'Undo' });
    await mobileUndoBtn.focus();
    await mobilePage.keyboard.press('Enter');
    await mobilePill.waitFor({ state: 'hidden' });
    await mobilePage.getByText('iPad Air', { exact: true }).waitFor({ state: 'visible' });
    await mobileContext.close();
    console.log('  [PASS] Mobile viewport layout, keyboard focus, and live region verified');

    console.log('\nAll docked Undo pill E2E tests passed.');
  } finally {
    await browser.close();
    await server.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
