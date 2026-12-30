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
    <title>AirBridge Docked Standard Toast Pill Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@docked-toast-pill-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useState, useRef, useCallback, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, MotionConfig, domAnimation } from 'framer-motion';
import '/src/index.css';
import { I18nProvider } from '/src/i18n/index.ts';
import { Header } from '/src/components/Header.tsx';
import { LiveAnnouncerProvider } from '/src/components/LiveAnnouncer.tsx';
import { useAnnouncer } from '/src/hooks/useAnnouncer.ts';
import {
  createEmptyToastQueue,
  dismissToastEntry,
  getActiveStandardToastEntry,
  getNextToastTimeoutMs,
  pauseStandardToast,
  pruneExpiredToasts,
  pushToastEntry,
  resumeStandardToast,
} from '/src/utils/toastQueue.ts';

const MOCK_DEVICES = [
  { id: 'dev-host', name: 'Linux PC', os: 'Linux', isOnline: true },
  { id: 'dev-mac', name: 'MacBook Pro', os: 'macOS', isOnline: true },
  { id: 'dev-pixel', name: 'Pixel 9 Pro', os: 'Android', isOnline: true },
];

function HarnessInner() {
  const params = new URLSearchParams(window.location.search);
  const theme = params.get('theme') === 'light' ? 'light' : 'dark';
  const { announce } = useAnnouncer();

  const [isTransferring, setIsTransferring] = useState(params.get('transfer') !== '0');
  const [activeToast, setActiveToast] = useState(null);
  const [undoToasts, setUndoToasts] = useState([]);

  const queueRef = useRef(createEmptyToastQueue());
  const toastTimeoutRef = useRef(null);
  const toastIdRef = useRef(0);
  const lastAnnouncedStandardIdRef = useRef(null);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
  }, [theme]);

  const syncQueue = useCallback(
    (nextQueue) => {
      const apply = (candidate) => {
        if (toastTimeoutRef.current) {
          clearTimeout(toastTimeoutRef.current);
          toastTimeoutRef.current = null;
        }
        const now = Date.now();
        const pruned = pruneExpiredToasts(candidate, now);
        queueRef.current = pruned;
        const standardTop = getActiveStandardToastEntry(pruned);
        setActiveToast(standardTop ? standardTop.toast : null);
        if (standardTop && standardTop.id !== lastAnnouncedStandardIdRef.current) {
          lastAnnouncedStandardIdRef.current = standardTop.id;
          const politeness =
            standardTop.toast.type === 'error' || standardTop.toast.type === 'warning'
              ? 'assertive'
              : 'polite';
          announce(standardTop.toast.message, politeness, standardTop.toast.lang);
        } else if (!standardTop) {
          lastAnnouncedStandardIdRef.current = null;
        }
        setUndoToasts(pruned.undo.map((e) => e.toast));
        const nextExpiry = getNextToastTimeoutMs(pruned, now);
        if (nextExpiry !== null) {
          toastTimeoutRef.current = setTimeout(() => {
            toastTimeoutRef.current = null;
            apply(queueRef.current);
          }, nextExpiry);
        }
      };
      apply(nextQueue);
    },
    [announce]
  );

  const pauseStandardToastTimer = useCallback(() => {
    if (!queueRef.current.standard) return;
    syncQueue(pauseStandardToast(queueRef.current, Date.now()));
  }, [syncQueue]);

  const resumeStandardToastTimer = useCallback(() => {
    if (!queueRef.current.standard) return;
    syncQueue(resumeStandardToast(queueRef.current, Date.now()));
  }, [syncQueue]);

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
        ...(options?.detail ? { detail: options.detail } : {}),
        ...(options?.detailTitle ? { detailTitle: options.detailTitle } : {}),
        ...(options?.actions ? { actions: options.actions } : {}),
        ...(options?.actionLabel ? { actionLabel: options.actionLabel } : {}),
        ...(options?.restoreFocusTarget ? { restoreFocusTarget: options.restoreFocusTarget } : {}),
        ...(options?.dismissFocusTarget ? { dismissFocusTarget: options.dismissFocusTarget } : {}),
        onDismiss: () => {
          const remaining = dismissToastEntry(queueRef.current, toastId, Date.now());
          syncQueue(remaining);
          options?.onDismiss?.();
        },
        ...(options?.onAction
          ? {
              onAction: () => {
                const remaining = dismissToastEntry(queueRef.current, toastId, Date.now());
                syncQueue(remaining);
                options.onAction?.();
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
          paused: false,
          pinned: false,
          isUndoable,
        },
        now
      );
      syncQueue(nextQueue);
      if (isUndoable) {
        announce(toastObj.message, 'polite', toastObj.lang);
      }
    },
    [announce, syncQueue]
  );

  useEffect(() => {
    window.__showToast = showToast;
    window.__clearStandardToast = () => {
      syncQueue({
        standard: null,
        undo: queueRef.current.undo,
      });
    };
    window.__setTransferring = setIsTransferring;
    window.__showUndoToast = (message) => {
      showToast(message, 'warning', {
        actionLabel: 'Undo',
        durationMs: 10000,
        onAction: () => {},
      });
    };
  }, [showToast]);

  return React.createElement(
    'div',
    {
      className: 'min-h-screen flex flex-col font-sans',
      style: { background: 'var(--surface)', color: 'var(--text-primary)' },
    },
    React.createElement(Header, {
      isConnected: true,
      connectionState: 'connected',
      devices: MOCK_DEVICES,
      myDeviceId: 'dev-host',
      serverInfo: {
        isHost: true,
        primaryIp: '192.168.1.42',
        port: 5050,
        httpsPort: 5443,
        url: 'http://192.168.1.42:5050',
        capabilities: { qrJoinTickets: true, roomSettings: true },
      },
      deviceName: 'Linux PC',
      officeSecurityEnabled: false,
      officePin: '',
      roomSettings: {
        roomName: 'AirBridge Room',
        maxParticipants: 0,
        allowUploads: true,
        allowClipboard: true,
        allowChat: true,
      },
      uiPrefs: {
        accent: 'blue',
        density: 'comfortable',
        compactHeader: false,
        reducedMotion: false,
        showConfetti: false,
        muteSounds: true,
        desktopNotificationsEnabled: false,
      },
      onUpdateUiPrefs: () => {},
      onUpdateRoomSettings: async () => true,
      theme,
      activeTab: 'files',
      onTabChange: () => {},
      chatCount: 2,
      clipboardCount: 3,
      latestClipboard: {
        id: 'clip-1',
        kind: 'image',
        imageId: 'img-1',
        imageUrl: '/api/clipboard/image/img-1',
        fromName: 'Pixel 9 Pro',
        timestamp: Date.now(),
      },
      isTransferring,
      transferProgress: 42,
      transferFileName: 'project-archive.zip',
      transferSpeedMBs: 18.4,
      transferElapsedSecs: 14,
      activeToast,
      undoToasts,
      onPauseStandardToast: pauseStandardToastTimer,
      onResumeStandardToast: resumeStandardToastTimer,
      onToggleTheme: () => {},
      onOpenQR: () => {},
      onUpdateName: () => {},
      onRingDevice: (_target, _targetDeviceId, targetLabel) => {
        showToast(targetLabel ? 'Ringing ' + targetLabel : 'Ringing all mobile devices', 'info');
      },
      onPingMac: () => {},
      onShowToast: showToast,
    }),
    React.createElement(
      'main',
      {
        id: 'main-content',
        tabIndex: -1,
        className: 'max-w-4xl w-full mx-auto px-4 pt-24 pb-16 space-y-6',
      },
      React.createElement(
        'div',
        { className: 'rounded-2xl border p-6', style: { borderColor: 'var(--border)' } },
        React.createElement('h1', { className: 'text-lg font-semibold mb-2' }, 'Transfer Stage'),
        React.createElement('p', { className: 'text-sm opacity-70' }, 'Drag and drop files or folders here.'),
        React.createElement(
          'div',
          { className: 'mt-4 flex items-center gap-3' },
          React.createElement(
            'button',
            {
              type: 'button',
              'data-testid': 'stage-primary-action',
              className: 'px-3 py-1.5 rounded-lg border text-xs font-medium',
            },
            'Select Files'
          ),
          React.createElement(
            'button',
            {
              type: 'button',
              'data-testid': 'stage-secondary-action',
              className: 'px-3 py-1.5 rounded-lg border text-xs font-medium',
            },
            'Browse Folder'
          )
        )
      )
    )
  );
}

function HarnessApp() {
  return React.createElement(
    I18nProvider,
    null,
    React.createElement(
      LiveAnnouncerProvider,
      null,
      React.createElement(
        MotionConfig,
        { reducedMotion: 'user' },
        React.createElement(
          LazyMotion,
          { features: domAnimation, strict: true },
          React.createElement(HarnessInner)
        )
      )
    )
  );
}

createRoot(document.getElementById('root')).render(React.createElement(HarnessApp));
`;

async function run() {
  const server = await createServer({
    root: frontendRoot,
    configFile: path.join(frontendRoot, 'vite.config.ts'),
    server: { port: 0, host: '127.0.0.1' },
    logLevel: 'silent',
    plugins: [
      {
        name: 'docked-toast-pill-harness',
        configureServer(srv) {
          srv.middlewares.use(async (req, res, next) => {
            const urlPath = (req.url || '').split('?')[0];
            if (urlPath === '/harness') {
              const transformed = await srv.transformIndexHtml(req.url, HARNESS_HTML);
              res.statusCode = 200;
              res.setHeader('Content-Type', 'text/html');
              res.end(transformed);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/@docked-toast-pill-harness') return '\0docked-toast-pill-harness';
          return null;
        },
        load(id) {
          if (id === '\0docked-toast-pill-harness') return HARNESS_ENTRY;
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
    // ── 1. Desktop Dark Mode (1280x800): active transfer + expanded island + docked warning toast ──
    const desktopCtx = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      reducedMotion: 'reduce',
    });
    const page = await desktopCtx.newPage();
    await page.goto(`${baseUrl}?theme=dark&transfer=1`, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => typeof window.__showToast === 'function');

    console.log('1. Verifying active transfer + docked standard toast simultaneous visibility...');
    await page.evaluate(() =>
      window.__showToast('Use Download on HTTP or open HTTPS to copy images', 'warning', {
        durationMs: 6000,
      })
    );

    const progressBar = page.getByRole('progressbar');
    const toastPill = page.getByTestId('docked-toast-pill');
    await progressBar.waitFor({ state: 'visible' });
    await toastPill.waitFor({ state: 'visible' });

    assert.match((await progressBar.textContent()) || '', /project-archive\.zip/);
    assert.match((await progressBar.textContent()) || '', /42%/);
    assert.match((await progressBar.textContent()) || '', /18\.4 MB\/s/);
    assert.match(
      (await toastPill.textContent()) || '',
      /Use Download on HTTP or open HTTPS to copy images/
    );

    // Verify no duplicate live-region attributes on the standard toast pill container or lane,
    // and no detail live span when toast.detail is absent
    assert.equal(await toastPill.getAttribute('role'), null);
    assert.equal(await toastPill.getAttribute('aria-live'), null);
    const toastLane = page.getByTestId('docked-toast-pill-lane');
    assert.equal(await toastLane.getAttribute('role'), null);
    assert.equal(await toastLane.getAttribute('aria-live'), null);
    assert.equal(
      await page.getByTestId('docked-toast-pill-detail-live').count(),
      0,
      'Detail live span must not render when toast.detail is absent'
    );

    // Verify LiveAnnouncer assertive region announced the warning toast
    await page.waitForTimeout(80);
    const assertiveText = await page.getByTestId('live-announcer-assertive').textContent();
    assert.match(assertiveText || '', /Use Download on HTTP or open HTTPS to copy images/);

    const compactIslandBox = await page.locator('header > div').first().boundingBox();
    const compactToastBox = await toastPill.boundingBox();
    assert.ok(compactIslandBox && compactToastBox);
    assert.ok(
      compactToastBox.y >= compactIslandBox.y + compactIslandBox.height,
      `Expected docked toast pill (y=${compactToastBox.y}) below Dynamic Island (bottom=${compactIslandBox.y + compactIslandBox.height})`
    );
    console.log('  [PASS] Active transfer + docked standard toast visible simultaneously without duplicate live region');

    // 2. Expanded Dynamic Island + active transfer + docked warning toast
    console.log('2. Verifying docked standard toast while Dynamic Island is expanded...');
    const expandBtn = page.locator('header button[aria-expanded]').last();
    await expandBtn.click();
    assert.equal(await expandBtn.getAttribute('aria-expanded'), 'true');
    await progressBar.waitFor({ state: 'visible' });
    await toastPill.waitFor({ state: 'visible' });

    const expandedIslandBox = await page.locator('header > div').first().boundingBox();
    const expandedToastBox = await toastPill.boundingBox();
    assert.ok(expandedIslandBox && expandedToastBox);
    assert.ok(
      expandedToastBox.y >= expandedIslandBox.y + expandedIslandBox.height,
      'Expected docked toast pill below expanded Dynamic Island'
    );
    assert.ok(
      expandedToastBox.y + expandedToastBox.height <= 800,
      'Expected docked toast pill within 1280x800 desktop viewport'
    );

    if (captureScreenshots) {
      await page.screenshot({ path: '/tmp/docked-toast-expanded-transfer-dark.png' });
    }

    // Dismissing the docked toast pill must remove it immediately without collapsing the expanded drawer
    const dismissBtn = page.getByTestId('docked-toast-pill-dismiss');
    const dismissBox = await dismissBtn.boundingBox();
    assert.ok(
      dismissBox && dismissBox.width >= 24 && dismissBox.height >= 24,
      `Expected dismiss button >= 24x24px, got ${JSON.stringify(dismissBox)}`
    );
    await dismissBtn.click();
    await toastPill.waitFor({ state: 'hidden' });
    assert.equal(
      await expandBtn.getAttribute('aria-expanded'),
      'true',
      'Clicking docked toast dismiss button must not collapse the expanded Dynamic Island'
    );

    // Triggering a drawer action (Ring all mobile devices) while expanded displays a docked toast without closing drawer
    await page.getByRole('button', { name: /Ring all mobile devices/i }).click();
    await toastPill.waitFor({ state: 'visible' });
    assert.equal(await expandBtn.getAttribute('aria-expanded'), 'true');
    await dismissBtn.click();
    await toastPill.waitFor({ state: 'hidden' });
    await expandBtn.click();
    assert.equal(await expandBtn.getAttribute('aria-expanded'), 'false');
    console.log('  [PASS] Expanded Dynamic Island keeps docked toast visible and stays open on dismiss');

    // 3. Hover and focus pause auto-dismiss; queuing behind warning preserves both toasts
    console.log('3. Verifying hover/focus pause and warning-queue promotion...');
    await page.evaluate(() =>
      window.__showToast('Failed to copy image', 'error', { durationMs: 700 })
    );
    await toastPill.waitFor({ state: 'visible' });
    await toastPill.hover();
    await page.waitForTimeout(900);
    assert.equal(await toastPill.isVisible(), true, 'Standard toast must remain visible while hovered');

    // Queue an info toast while error is active -> error stays visible
    await page.evaluate(() =>
      window.__showToast('Pairing link copied', 'success', { durationMs: 4000 })
    );
    assert.match((await toastPill.textContent()) || '', /Failed to copy image/);

    // Focus a dashboard control first, then move focus to dismiss button and move mouse away -> still paused due to focus
    const stagePrimaryBtn = page.getByTestId('stage-primary-action');
    await stagePrimaryBtn.focus();
    await dismissBtn.focus();
    await page.mouse.move(10, 750);
    await page.waitForTimeout(900);
    assert.equal(await toastPill.isVisible(), true, 'Standard toast must remain visible while focused');

    // Dismissing error via Enter immediately promotes queued success toast, announces it politely,
    // and keeps keyboard focus on the dismiss button (no remount focus drop)
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => {
      const el = document.querySelector('[data-testid="docked-toast-pill"]');
      return Boolean(el && /Pairing link copied/.test(el.textContent || ''));
    });
    const activeAfterPromotion = await page.evaluate(() => ({
      tagName: document.activeElement?.tagName,
      testId: document.activeElement?.getAttribute('data-testid'),
    }));
    assert.equal(
      activeAfterPromotion.testId,
      'docked-toast-pill-dismiss',
      `Expected focus to stay on docked-toast-pill-dismiss after queued promotion, got ${JSON.stringify(activeAfterPromotion)}`
    );
    await page.waitForTimeout(80);
    const politeText = await page.getByTestId('live-announcer-polite').textContent();
    assert.match(politeText || '', /Pairing link copied/);

    // Dismissing the final toast via Enter restores focus to the pre-entry dashboard control (never BODY)
    await page.keyboard.press('Enter');
    await toastPill.waitFor({ state: 'hidden' });
    await page.waitForTimeout(60);
    const activeAfterFinalEnter = await page.evaluate(() => ({
      tagName: document.activeElement?.tagName,
      testId: document.activeElement?.getAttribute('data-testid'),
    }));
    assert.notEqual(
      activeAfterFinalEnter.tagName,
      'BODY',
      'Focus must not drop to BODY after dismissing the final toast'
    );
    assert.equal(
      activeAfterFinalEnter.testId,
      'stage-primary-action',
      `Expected focus to return to pre-entry control stage-primary-action, got ${JSON.stringify(activeAfterFinalEnter)}`
    );

    // Dismissing via Space with explicit dismissFocusTarget moves focus to that target
    await page.evaluate(() =>
      window.__showToast('Transfer queued', 'info', {
        durationMs: 4000,
        dismissFocusTarget: () => document.querySelector('[data-testid="stage-secondary-action"]'),
      })
    );
    await toastPill.waitFor({ state: 'visible' });
    await stagePrimaryBtn.focus();
    await dismissBtn.focus();
    await page.keyboard.press('Space');
    await toastPill.waitFor({ state: 'hidden' });
    await page.waitForTimeout(60);
    const activeAfterSpaceDismiss = await page.evaluate(() => ({
      tagName: document.activeElement?.tagName,
      testId: document.activeElement?.getAttribute('data-testid'),
    }));
    assert.equal(
      activeAfterSpaceDismiss.testId,
      'stage-secondary-action',
      `Expected focus to move to dismissFocusTarget stage-secondary-action, got ${JSON.stringify(activeAfterSpaceDismiss)}`
    );

    // Programmatic clear while focused with no pre-entry element falls back to #main-content (never BODY)
    await page.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
      window.__showToast('Background sync finished', 'info', { durationMs: 4000 });
    });
    await toastPill.waitFor({ state: 'visible' });
    await dismissBtn.focus();
    await page.evaluate(() => window.__clearStandardToast());
    await toastPill.waitFor({ state: 'hidden' });
    await page.waitForTimeout(60);
    const activeAfterProgrammaticClear = await page.evaluate(() => ({
      tagName: document.activeElement?.tagName,
      id: document.activeElement?.id,
    }));
    assert.notEqual(
      activeAfterProgrammaticClear.tagName,
      'BODY',
      'Focus must not drop to BODY when a focused toast clears programmatically'
    );
    assert.equal(
      activeAfterProgrammaticClear.id,
      'main-content',
      `Expected focus fallback to #main-content, got ${JSON.stringify(activeAfterProgrammaticClear)}`
    );
    console.log('  [PASS] Hover/focus pause, error queuing, promotion focus retention, and final focus recovery verified');

    // 3b. Rich toast with toast.detail exposes a colocated visually hidden polite live span
    console.log('3b. Verifying colocated sr-only role="status" live span for rich toast detail...');
    const detailPreview = 'docs.example.com/guide/getting-started';
    await page.evaluate((detail) =>
      window.__showToast('MacBook Pro shared a link', 'info', {
        detail,
        detailTitle: `https://${detail}`,
        durationMs: 15000,
      }),
      detailPreview
    );
    await toastPill.waitFor({ state: 'visible' });
    const visibleDetail = page.getByTestId('docked-toast-pill-detail');
    await visibleDetail.waitFor({ state: 'visible' });
    assert.equal((await visibleDetail.textContent())?.trim(), detailPreview);

    const detailLive = page.getByTestId('docked-toast-pill-detail-live');
    assert.equal(await detailLive.count(), 1, 'Expected colocated live span when toast.detail is non-empty');
    assert.equal(await detailLive.getAttribute('role'), 'status');
    assert.equal(await detailLive.getAttribute('aria-live'), 'polite');
    assert.equal(await detailLive.getAttribute('aria-atomic'), 'true');
    assert.equal(
      await detailLive.evaluate((el) => el.classList.contains('sr-only')),
      true,
      'Detail live span must be visually hidden with sr-only'
    );
    assert.equal((await detailLive.textContent())?.trim(), detailPreview);
    assert.equal(await toastPill.getAttribute('role'), null);
    assert.equal(await toastPill.getAttribute('aria-live'), null);

    await page.waitForTimeout(80);
    const richPoliteText = await page.getByTestId('live-announcer-polite').textContent();
    assert.match(richPoliteText || '', /MacBook Pro shared a link/);

    if (captureScreenshots) {
      await page.screenshot({ path: '/tmp/docked-toast-rich-detail-dark.png' });
    }

    await dismissBtn.click();
    await toastPill.waitFor({ state: 'hidden' });
    assert.equal(await detailLive.count(), 0);
    console.log('  [PASS] Rich toast exposes colocated sr-only role="status" live span for toast.detail');

    await desktopCtx.close();

    // ── 4. Desktop Light Mode (1280x800): simultaneous Undo pill + standard toast pill stack ──
    console.log('4. Verifying simultaneous Undo pill and standard toast pill vertical stack (light theme)...');
    const lightCtx = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      reducedMotion: 'reduce',
    });
    const lightPage = await lightCtx.newPage();
    await lightPage.goto(`${baseUrl}?theme=light&transfer=1`, { waitUntil: 'networkidle' });
    await lightPage.waitForFunction(() => typeof window.__showToast === 'function');

    await lightPage.evaluate(() => {
      window.__showUndoToast('Removed iPad Air from room directory');
      window.__showToast('Use Download on HTTP or open HTTPS to copy images', 'warning', {
        durationMs: 8000,
      });
    });

    const undoPill = lightPage.getByTestId('docked-undo-pill');
    const lightToastPill = lightPage.getByTestId('docked-toast-pill');
    await undoPill.waitFor({ state: 'visible' });
    await lightToastPill.waitFor({ state: 'visible' });

    const undoBox = await undoPill.boundingBox();
    const stackedToastBox = await lightToastPill.boundingBox();
    assert.ok(undoBox && stackedToastBox);
    assert.ok(
      stackedToastBox.y >= undoBox.y + undoBox.height,
      `Expected stacked standard toast (y=${stackedToastBox.y}) below Undo pill (bottom=${undoBox.y + undoBox.height}) without overlap`
    );

    if (captureScreenshots) {
      await lightPage.screenshot({ path: '/tmp/docked-toast-and-undo-stack-light.png' });
    }
    await lightCtx.close();
    console.log('  [PASS] Undo pill and standard toast pill stack cleanly without overlap');

    // ── 5. Mobile Dark Mode (390x844): expanded Dynamic Island + docked standard toast pill ──
    console.log('5. Verifying mobile viewport (390x844) containment while expanded...');
    const mobileCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      reducedMotion: 'reduce',
    });
    const mobilePage = await mobileCtx.newPage();
    await mobilePage.goto(`${baseUrl}?theme=dark&transfer=1`, { waitUntil: 'networkidle' });
    await mobilePage.waitForFunction(() => typeof window.__showToast === 'function');

    const mobileExpandBtn = mobilePage.locator('header button[aria-expanded]').last();
    await mobileExpandBtn.click();
    await mobilePage.evaluate(() =>
      window.__showToast('Use Download on HTTP or open HTTPS to copy images', 'warning', {
        durationMs: 8000,
      })
    );

    const mobileToast = mobilePage.getByTestId('docked-toast-pill');
    await mobileToast.waitFor({ state: 'visible' });
    await mobilePage.waitForTimeout(100);

    const mobileIslandBox = await mobilePage.locator('header > div').first().boundingBox();
    const mobileToastBox = await mobileToast.boundingBox();
    assert.ok(mobileIslandBox && mobileToastBox);
    assert.ok(
      mobileToastBox.x >= 0 && mobileToastBox.x + mobileToastBox.width <= 390,
      `Expected mobile toast pill within 390px width (got x=${mobileToastBox.x}, width=${mobileToastBox.width})`
    );
    assert.ok(
      mobileToastBox.y >= mobileIslandBox.y + mobileIslandBox.height &&
        mobileToastBox.y + mobileToastBox.height <= 844,
      `Expected mobile toast pill below island and within 844px height (got y=${mobileToastBox.y}, bottom=${mobileToastBox.y + mobileToastBox.height})`
    );

    if (captureScreenshots) {
      await mobilePage.screenshot({ path: '/tmp/docked-toast-mobile-expanded-dark.png' });
    }
    await mobileCtx.close();
    console.log('  [PASS] Mobile (390x844) expanded Dynamic Island and docked toast pill fit cleanly');

    console.log('\nAll docked standard toast pill E2E tests passed.');
  } finally {
    await browser.close();
    await server.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
