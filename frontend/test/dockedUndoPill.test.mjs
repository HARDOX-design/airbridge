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
  getNextToastTimeoutMs,
  getNextUndoWarningTimeoutMs,
  isActiveUndoExpiringSoon,
  markExpiringUndoToasts,
  pauseUndoToasts,
  pruneExpiredToasts,
  pushToastEntry,
  resumeUndoToasts,
  setUndoToastsPinned,
} from '/src/utils/toastQueue.ts';
import {
  createDeferredRemovalQueue,
  findFallbackRoomDirectoryFocusTarget,
  findRoomDirectoryRowFocusTarget,
} from '/src/utils/roomDirectory.ts';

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
  const [isUndoPaused, setIsUndoPaused] = useState(false);
  const [isUndoPinned, setIsUndoPinned] = useState(false);
  const [isUndoExpiringSoon, setIsUndoExpiringSoon] = useState(false);

  const queueRef = useRef(createEmptyToastQueue());
  const toastTimeoutRef = useRef(null);
  const toastIdRef = useRef(0);
  const undoDurationRef = useRef(5000);
  const pausedRef = useRef(false);
  const pinnedRef = useRef(false);
  const committedRemovalsRef = useRef([]);
  const deferredQueueRef = useRef(null);

  const getDeferredQueue = useCallback(() => {
    if (!deferredQueueRef.current) {
      deferredQueueRef.current = createDeferredRemovalQueue({
        delayMs: undoDurationRef.current,
        onCommit: (deviceId) => {
          committedRemovalsRef.current.push(deviceId);
        },
      });
    }
    return deferredQueueRef.current;
  }, []);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
  }, [theme]);

  const syncQueue = useCallback((nextQueue) => {
    const apply = (candidate) => {
      if (toastTimeoutRef.current) {
        clearTimeout(toastTimeoutRef.current);
        toastTimeoutRef.current = null;
      }
      const now = Date.now();
      const pruned = pruneExpiredToasts(candidate, now);
      const { state: marked } = markExpiringUndoToasts(pruned, now);
      queueRef.current = marked;
      const standardTop = getActiveStandardToastEntry(marked);
      setActiveToast(standardTop ? standardTop.toast : null);
      setUndoToasts(marked.undo.map((e) => e.toast));
      if (marked.undo.length === 0) {
        pausedRef.current = false;
        pinnedRef.current = false;
        setIsUndoPaused(false);
        setIsUndoPinned(false);
        setIsUndoExpiringSoon(false);
      } else {
        setIsUndoExpiringSoon(isActiveUndoExpiringSoon(marked, now));
      }
      const nextExpiry = getNextToastTimeoutMs(marked, now);
      const nextWarn = getNextUndoWarningTimeoutMs(marked, now);
      const nextDelay =
        nextExpiry !== null && nextWarn !== null
          ? Math.min(nextExpiry, nextWarn)
          : nextExpiry ?? nextWarn;
      if (nextDelay !== null) {
        toastTimeoutRef.current = setTimeout(() => {
          toastTimeoutRef.current = null;
          apply(queueRef.current);
        }, nextDelay);
      }
    };
    apply(nextQueue);
  }, []);

  const pauseUndoTimers = useCallback(() => {
    if (queueRef.current.undo.length === 0) return;
    pausedRef.current = true;
    setIsUndoPaused(true);
    setIsUndoExpiringSoon(false);
    deferredQueueRef.current?.pauseAll();
    syncQueue(pauseUndoToasts(queueRef.current, Date.now()));
  }, [syncQueue]);

  const resumeUndoTimers = useCallback(() => {
    pausedRef.current = false;
    setIsUndoPaused(false);
    deferredQueueRef.current?.resumeAll();
    if (queueRef.current.undo.length === 0) return;
    syncQueue(resumeUndoToasts(queueRef.current, Date.now()));
  }, [syncQueue]);

  const setUndoPinned = useCallback(
    (pinned) => {
      pinnedRef.current = pinned;
      setIsUndoPinned(pinned);
      if (pinned) setIsUndoExpiringSoon(false);
      deferredQueueRef.current?.setPinned(pinned);
      if (queueRef.current.undo.length === 0) return;
      syncQueue(setUndoToastsPinned(queueRef.current, pinned, Date.now()));
    },
    [syncQueue]
  );

  const showToast = useCallback(
    (message, type = 'info', options) => {
      toastIdRef.current += 1;
      const toastId = toastIdRef.current;
      const isUndoable = Boolean(options?.onAction);
      const durationMs = options?.durationMs ?? (isUndoable ? undoDurationRef.current : 4500);
      const toastObj = {
        id: toastId,
        message,
        type,
        ...(options?.lang ? { lang: options.lang } : {}),
        ...(options?.actionLabel ? { actionLabel: options.actionLabel } : {}),
        ...(options?.restoreFocusTarget ? { restoreFocusTarget: options.restoreFocusTarget } : {}),
        ...(options?.dismissFocusTarget ? { dismissFocusTarget: options.dismissFocusTarget } : {}),
        ...(options?.onAction
          ? {
              onAction: () => {
                const remaining = dismissToastEntry(queueRef.current, toastId, Date.now());
                syncQueue(remaining);
                options.onAction();
              },
              onDismiss: () => {
                const remaining = dismissToastEntry(queueRef.current, toastId, Date.now());
                syncQueue(remaining);
                options.onDismiss?.();
              },
            }
          : {}),
      };
      const now = Date.now();
      const nextQueue = pushToastEntry(
        queueRef.current,
        {
          id: toastId,
          toast: toastObj,
          expiresAt: now + durationMs,
          durationMs,
          remainingMs: durationMs,
          paused: isUndoable ? pausedRef.current : false,
          pinned: isUndoable ? pinnedRef.current : false,
          isUndoable,
        },
        now
      );
      syncQueue(nextQueue);
    },
    [syncQueue]
  );

  window.__setTransferring = (val) => setIsTransferring(Boolean(val));
  window.__pushInfoToast = (msg) => showToast(msg, 'info');
  window.__setUndoDurationMs = (ms) => {
    undoDurationRef.current = ms;
    deferredQueueRef.current = createDeferredRemovalQueue({
      delayMs: ms,
      onCommit: (deviceId) => {
        committedRemovalsRef.current.push(deviceId);
      },
    });
  };
  window.__getCommittedRemovals = () => [...committedRemovalsRef.current];
  window.__forceExpireUndo = () => {
    const expired = {
      standard: queueRef.current.standard,
      undo: [],
    };
    syncQueue(expired);
  };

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
          isUndoPaused,
          isUndoPinned,
          isUndoExpiringSoon,
          onPauseUndoTimers: pauseUndoTimers,
          onResumeUndoTimers: resumeUndoTimers,
          onSetUndoPinned: setUndoPinned,
          onToggleTheme: () => {},
          onOpenQR: () => {},
          onUpdateName: () => {},
          onRingDevice: () => {},
          onPingMac: () => {},
          onShowToast: showToast,
        }),
        React.createElement(
          'main',
          {
            id: 'main-content',
            tabIndex: -1,
            className: 'max-w-3xl mx-auto px-4 pb-16 space-y-6',
            style: { paddingTop: '148px' },
          },
          React.createElement(
            'button',
            {
              type: 'button',
              'data-testid': 'top-main-control',
              className: 'px-3 py-1.5 rounded-lg border text-xs font-medium',
            },
            'Top Main Control'
          ),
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
                const ordered = directory.map((d) => d.deviceId);
                const idx = ordered.indexOf(deviceId);
                const preferredSurviving = [
                  ...ordered.slice(idx + 1),
                  ...ordered.slice(0, Math.max(0, idx)).reverse(),
                ];
                getDeferredQueue().schedule(target);
                setDirectory((prev) => prev.filter((d) => d.deviceId !== deviceId));
                showToast(
                  'Removed ' + (target.roomAlias || target.lastKnownName) + ' from room directory',
                  'info',
                  {
                    actionLabel: 'Undo',
                    durationMs: undoDurationRef.current,
                    onAction: () => {
                      deferredQueueRef.current?.cancel(deviceId);
                      setDirectory((prev) => [...prev, target]);
                    },
                    onDismiss: () => {
                      deferredQueueRef.current?.commitNow(deviceId);
                    },
                    restoreFocusTarget: () => findRoomDirectoryRowFocusTarget(deviceId),
                    dismissFocusTarget: () => findFallbackRoomDirectoryFocusTarget(preferredSurviving),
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
          }),
          React.createElement('div', { style: { height: '1400px' } }),
          React.createElement(
            'button',
            {
              type: 'button',
              'data-testid': 'bottom-main-control',
              className: 'px-3 py-1.5 rounded-lg border text-xs font-medium',
            },
            'Bottom Main Control'
          )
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

    // Keyboard activation (focus + Enter) restores iPad Air, dismisses pill, and restores focus to row (never BODY)
    const undoBtn = undoPill.getByRole('button', { name: 'Undo' });
    await undoBtn.focus();
    const isFocused = await undoBtn.evaluate((el) => document.activeElement === el);
    assert.equal(isFocused, true, 'Undo button in docked pill must be keyboard focusable');
    await page.keyboard.press('Enter');
    await undoPill.waitFor({ state: 'hidden' });
    await page.getByText('iPad Air', { exact: true }).waitFor({ state: 'visible' });
    await page.waitForTimeout(60);
    const activeAfterUndo = await page.evaluate(() => ({
      tagName: document.activeElement?.tagName,
      ariaLabel: document.activeElement?.getAttribute('aria-label'),
    }));
    assert.notEqual(activeAfterUndo.tagName, 'BODY', 'Focus must not drop to BODY after Undo');
    assert.equal(
      activeAfterUndo.ariaLabel,
      'More options for iPad Air',
      'Focus must restore to the restored iPad Air row trigger after Undo'
    );
    console.log('  [PASS] Rapid consecutive removals, count badge, resurfacing, keyboard activation, and focus restoration');

    // 5. Pause on hover & focus, Keep open toggle, pre-expiry warning, Dismiss commit, and expiry focus recovery
    console.log('5. Verifying timer pause on hover/focus, Keep open, pre-expiry warning, Dismiss, and expiry focus recovery...');
    await page.evaluate(() => window.__setUndoDurationMs(900));
    await page.getByRole('button', { name: 'More options for iPad Air' }).click();
    await page.getByRole('menuitem', { name: 'Remove from room' }).click();
    await undoPill.waitFor({ state: 'visible' });

    // Hover pauses timer beyond original 900ms window
    await undoPill.hover();
    const statusLabel = page.getByTestId('docked-undo-pill-status');
    await statusLabel.waitFor({ state: 'visible' });
    assert.match((await statusLabel.textContent()) || '', /Paused/);
    await page.waitForTimeout(1050);
    assert.equal(await undoPill.isVisible(), true, 'Undo pill must stay open while hovered');

    // Move mouse away -> timer resumes and enters pre-expiry warning window
    await page.mouse.move(10, 750);
    await page.waitForFunction(() => {
      const el = document.querySelector('[data-testid="docked-undo-pill-status"]');
      return Boolean(el && /Expiring soon/i.test(el.textContent || ''));
    });

    // Focus Keep open -> pauses again; activate Keep open -> stays open after focus leaves
    const keepOpenBtn = page.getByTestId('docked-undo-pill-keep-open');
    await keepOpenBtn.focus();
    assert.equal(await keepOpenBtn.getAttribute('aria-pressed'), 'false');
    await keepOpenBtn.click();
    assert.equal(await keepOpenBtn.getAttribute('aria-pressed'), 'true');

    if (captureScreenshots) {
      await page.screenshot({ path: '/tmp/docked-undo-pill-desktop-paused.png' });
    }

    // Verify all 3 controls meet WCAG 2.2 SC 2.5.8 24x24 CSS px target size
    for (const control of [
      keepOpenBtn,
      undoPill.getByRole('button', { name: 'Undo' }),
      page.getByTestId('docked-undo-pill-dismiss'),
    ]) {
      const box = await control.boundingBox();
      assert.ok(box && box.width >= 24 && box.height >= 24, `Expected >=24x24 target size, got ${JSON.stringify(box)}`);
    }

    // Move focus away from pill -> stays open because Keep open is active
    await page.getByTestId('top-main-control').focus();
    await page.waitForTimeout(1050);
    assert.equal(await undoPill.isVisible(), true, 'Pinned Undo pill must remain open after focus leaves');

    // Click Dismiss -> commits immediately and moves focus to valid element in <main> (not BODY)
    const dismissBtn = page.getByTestId('docked-undo-pill-dismiss');
    await dismissBtn.focus();
    await page.keyboard.press('Enter');
    await undoPill.waitFor({ state: 'hidden' });
    await page.waitForTimeout(60);
    const committedAfterDismiss = await page.evaluate(() => window.__getCommittedRemovals());
    assert.ok(committedAfterDismiss.includes('dev-ipad-air'), 'Dismiss must commit deferred removal immediately');
    const activeAfterDismiss = await page.evaluate(() => ({
      tagName: document.activeElement?.tagName,
      inMain: Boolean(document.activeElement && document.querySelector('main')?.contains(document.activeElement)),
    }));
    assert.notEqual(activeAfterDismiss.tagName, 'BODY', 'Focus must not drop to BODY after Dismiss');
    assert.equal(activeAfterDismiss.inMain, true, 'Focus must move inside <main> after Dismiss');

    // Expiry while focused recovers focus to valid element in <main> (not BODY)
    await page.evaluate(() => window.__setUndoDurationMs(5000));
    await page.getByRole('button', { name: 'More options for Studio Pixel' }).click();
    await page.getByRole('menuitem', { name: 'Remove from room' }).click();
    await undoPill.waitFor({ state: 'visible' });
    await undoPill.getByRole('button', { name: 'Undo' }).focus();
    await page.evaluate(() => window.__forceExpireUndo());
    await undoPill.waitFor({ state: 'hidden' });
    await page.waitForTimeout(60);
    const activeAfterExpire = await page.evaluate(() => ({
      tagName: document.activeElement?.tagName,
      inMain: Boolean(document.activeElement && document.querySelector('main')?.contains(document.activeElement)),
    }));
    assert.notEqual(activeAfterExpire.tagName, 'BODY', 'Focus must not drop to BODY after timer expiry');
    assert.equal(activeAfterExpire.inMain, true, 'Focus must recover into <main> after timer expiry');

    // 6. Dynamic --ab-header-height & scroll-padding-top on Desktop (1280x800)
    console.log('6. Verifying dynamic --ab-header-height and scroll-padding-top on desktop (1280x800)...');
    const headerHeightBefore = await page.evaluate(() =>
      parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--ab-header-height') || '0')
    );
    await page.getByRole('button', { name: 'Remove iPad Pro from favorites' }).click();
    await undoPill.waitFor({ state: 'visible' });
    await page.waitForTimeout(50);
    const desktopMetrics = await page.evaluate(() => {
      const pillRect = document.querySelector('[data-testid="docked-undo-pill"]').getBoundingClientRect();
      const headerVar = parseFloat(
        getComputedStyle(document.documentElement).getPropertyValue('--ab-header-height') || '0'
      );
      const scrollPadTop = parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop || '0');
      return { pillBottom: pillRect.bottom, headerVar, scrollPadTop };
    });
    assert.ok(
      desktopMetrics.headerVar > headerHeightBefore,
      `Expected --ab-header-height (${desktopMetrics.headerVar}) to grow above baseline (${headerHeightBefore})`
    );
    assert.ok(
      desktopMetrics.scrollPadTop >= desktopMetrics.pillBottom,
      `Expected desktop scroll-padding-top (${desktopMetrics.scrollPadTop}) >= pillBottom (${desktopMetrics.pillBottom})`
    );

    // Scroll to bottom, then focus a top RoomDirectoryCard control -> browser must scroll it below the Undo pill
    await page.getByTestId('bottom-main-control').scrollIntoViewIfNeeded();
    const desktopRowBtn = page.getByRole('button', { name: 'More options for Studio MacBook Pro' });
    await desktopRowBtn.focus();
    await page.waitForTimeout(60);
    const desktopFocusRect = await page.evaluate(() => {
      const el = document.activeElement;
      const elRect = el.getBoundingClientRect();
      const pillRect = document.querySelector('[data-testid="docked-undo-pill"]').getBoundingClientRect();
      return { elTop: elRect.top, pillBottom: pillRect.bottom };
    });
    assert.ok(
      desktopFocusRect.elTop >= desktopFocusRect.pillBottom,
      `Expected desktop focused control top (${desktopFocusRect.elTop}) >= pillBottom (${desktopFocusRect.pillBottom})`
    );
    console.log('  [PASS] Desktop dynamic --ab-header-height and scroll-padding-top prevent obscured focus');

    await context.close();

    // ── Mobile viewport check (375x812, dark theme) ──
    console.log('7. Verifying docked Undo pill on mobile viewport (375x812)...');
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
    await mobilePage.waitForTimeout(50);
    const mobilePillBox = await mobilePill.boundingBox();
    assert.ok(mobilePillBox, 'Expected bounding box for mobile docked Undo pill');
    assert.ok(
      mobilePillBox.x >= 0 && mobilePillBox.x + mobilePillBox.width <= 375,
      `Expected mobile docked Undo pill to fit within 375px viewport (got x=${mobilePillBox.x}, width=${mobilePillBox.width})`
    );

    const mobileScrollMetrics = await mobilePage.evaluate(() => {
      const pillRect = document.querySelector('[data-testid="docked-undo-pill"]').getBoundingClientRect();
      const headerVar = parseFloat(
        getComputedStyle(document.documentElement).getPropertyValue('--ab-header-height') || '0'
      );
      const scrollPadTop = parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop || '0');
      return { pillBottom: pillRect.bottom, headerVar, scrollPadTop };
    });
    assert.ok(
      mobileScrollMetrics.scrollPadTop >= mobileScrollMetrics.pillBottom,
      `Expected mobile scroll-padding-top (${mobileScrollMetrics.scrollPadTop}) >= pillBottom (${mobileScrollMetrics.pillBottom})`
    );

    // Scroll down then focus a RoomDirectoryCard control on 375x812 mobile -> must not be obscured by pill
    await mobilePage.getByTestId('bottom-main-control').scrollIntoViewIfNeeded();
    const mobileRowBtn = mobilePage.getByRole('button', { name: 'More options for Studio MacBook Pro' });
    await mobileRowBtn.focus();
    await mobilePage.waitForTimeout(60);
    const mobileFocusRect = await mobilePage.evaluate(() => {
      const el = document.activeElement;
      const elRect = el.getBoundingClientRect();
      const pillRect = document.querySelector('[data-testid="docked-undo-pill"]').getBoundingClientRect();
      return { elTop: elRect.top, pillBottom: pillRect.bottom };
    });
    assert.ok(
      mobileFocusRect.elTop >= mobileFocusRect.pillBottom,
      `Expected mobile focused control top (${mobileFocusRect.elTop}) >= pillBottom (${mobileFocusRect.pillBottom})`
    );

    if (captureScreenshots) {
      await mobilePage.getByTestId('docked-undo-pill-keep-open').click();
      await mobilePage.screenshot({ path: '/tmp/docked-undo-pill-mobile-paused.png' });
    }

    const mobileUndoBtn = mobilePill.getByRole('button', { name: 'Undo' });
    await mobileUndoBtn.focus();
    await mobilePage.keyboard.press('Enter');
    await mobilePill.waitFor({ state: 'hidden' });
    await mobilePage.getByText('iPad Air', { exact: true }).waitFor({ state: 'visible' });
    await mobileContext.close();
    console.log('  [PASS] Mobile viewport layout, scroll-padding-top, keyboard focus, and live region verified');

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
