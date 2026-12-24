import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');

const HARNESS_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>AirBridge Stacked Modal & Peer Rename A11y Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@stacked-modal-peer-rename-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { I18nProvider } from '/src/i18n/index.ts';
import { ShareLinkModal } from '/src/components/ShareLinkModal.tsx';
import { AccessibleModal } from '/src/components/AccessibleModal.tsx';
import { RoomDirectoryCard } from '/src/components/RoomDirectoryCard.tsx';
import { Header } from '/src/components/Header.tsx';

const MOCK_SERVER_INFO = {
  primaryIp: '192.168.1.42',
  port: 5050,
  httpsPort: 5443,
  mdnsActive: true,
  localHostname: 'airbridge.local',
  os: 'macOS',
  isMac: true,
  isWindows: false,
  isLinux: false,
  isHost: true,
  tlsFingerprint: 'AA:BB:CC:DD:EE:FF:11:22:33:44:55:66',
  allIps: [{ address: '192.168.1.42', interface: 'en0', isWifi: true }],
};

const MOCK_ROOM_SETTINGS = {
  roomName: 'AirBridge Room',
  maxParticipants: 0,
  allowUploads: true,
  allowChat: true,
  allowClipboard: true,
};

function ShareLinkStackedHarness() {
  const [open, setOpen] = useState(true);

  return React.createElement(
    'main',
    { className: 'min-h-screen p-6', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
    React.createElement('h1', { className: 'text-lg font-semibold mb-4' }, 'ShareLinkModal Stacked Harness'),
    React.createElement(
      'button',
      {
        type: 'button',
        'data-testid': 'open-share-modal-btn',
        className: 'ab-btn ab-btn-primary px-3 py-1.5 text-xs',
        onClick: () => setOpen(true),
      },
      'Open Share Link'
    ),
    React.createElement(ShareLinkModal, {
      target: open
        ? {
            relPath: 'quarterly-report.pdf',
            name: 'quarterly-report.pdf',
            size: 1048576,
          }
        : null,
      onClose: () => setOpen(false),
      serverInfo: MOCK_SERVER_INFO,
    })
  );
}

function StackedFallbackHarness() {
  const [parentOpen, setParentOpen] = useState(true);
  const [childOpen, setChildOpen] = useState(false);
  const [triggerRemoved, setTriggerRemoved] = useState(false);
  const [triggerDisabled, setTriggerDisabled] = useState(false);
  const [hideParentButtons, setHideParentButtons] = useState(false);

  return React.createElement(
    'main',
    { className: 'min-h-screen p-6', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
    React.createElement('h1', { className: 'text-lg font-semibold' }, 'Stacked Fallback Harness'),
    React.createElement(
      AccessibleModal,
      {
        isOpen: parentOpen,
        onClose: () => setParentOpen(false),
        ariaLabel: 'Parent dialog',
        className: 'max-w-md p-6',
      },
      React.createElement(
        'div',
        { className: 'space-y-3' },
        React.createElement('h2', { className: 'text-sm font-semibold' }, 'Parent Dialog'),
        !hideParentButtons &&
          React.createElement(
            'button',
            {
              type: 'button',
              'data-testid': 'parent-first-btn',
              className: 'ab-btn ab-btn-ghost px-3 py-1.5 text-xs',
            },
            'Parent First Control'
          ),
        !hideParentButtons &&
          !triggerRemoved &&
          React.createElement(
            'button',
            {
              type: 'button',
              'data-testid': 'open-child-btn',
              disabled: triggerDisabled,
              className: 'ab-btn ab-btn-primary px-3 py-1.5 text-xs',
              onClick: () => setChildOpen(true),
            },
            'Open Nested Modal'
          )
      )
    ),
    React.createElement(
      AccessibleModal,
      {
        isOpen: childOpen,
        onClose: () => setChildOpen(false),
        ariaLabel: 'Nested dialog',
        wrapperClassName: 'fixed inset-0 z-[60] flex items-center justify-center p-4',
        className: 'max-w-xs p-5',
      },
      React.createElement(
        'div',
        { className: 'space-y-3' },
        React.createElement('h3', { className: 'text-sm font-semibold' }, 'Nested Dialog'),
        React.createElement(
          'button',
          {
            type: 'button',
            'data-testid': 'detach-and-close-btn',
            className: 'ab-btn ab-btn-ghost px-2.5 py-1 text-xs',
            onClick: () => {
              setTriggerRemoved(true);
              setChildOpen(false);
            },
          },
          'Detach trigger & close'
        ),
        React.createElement(
          'button',
          {
            type: 'button',
            'data-testid': 'disable-and-close-btn',
            className: 'ab-btn ab-btn-ghost px-2.5 py-1 text-xs',
            onClick: () => {
              setTriggerDisabled(true);
              setChildOpen(false);
            },
          },
          'Disable trigger & close'
        ),
        React.createElement(
          'button',
          {
            type: 'button',
            'data-testid': 'remove-all-parent-controls-and-close-btn',
            className: 'ab-btn ab-btn-ghost px-2.5 py-1 text-xs',
            onClick: () => {
              setHideParentButtons(true);
              setChildOpen(false);
            },
          },
          'Remove all parent controls & close'
        )
      )
    )
  );
}

function RoomDirectoryRenameHarness() {
  const [peerPreferences, setPeerPreferences] = useState({
    'peer-iphone': {
      deviceId: 'peer-iphone',
      nickname: 'Desk Phone',
      isFavorite: false,
      lastKnownName: 'iPhone 15',
      lastKnownOs: 'iOS',
      lastSeenAt: Date.now() - 5000,
    },
  });

  const entries = [
    {
      deviceId: 'dev-host',
      roomAlias: null,
      isPinned: false,
      lastKnownName: 'MacBook Pro',
      os: 'macOS',
      lastSeenAt: Date.now(),
      isOnline: true,
      battery: { level: 92, charging: true },
    },
    {
      deviceId: 'peer-iphone',
      roomAlias: null,
      isPinned: false,
      lastKnownName: 'iPhone 15',
      os: 'iOS',
      lastSeenAt: Date.now() - 1000,
      isOnline: true,
      battery: { level: 78, charging: false },
    },
  ];

  const handleSetPeerNickname = async (peer, nickname) => {
    setPeerPreferences((prev) => ({
      ...prev,
      [peer.deviceId]: {
        deviceId: peer.deviceId,
        nickname,
        isFavorite: prev[peer.deviceId]?.isFavorite ?? false,
        lastKnownName: peer.name,
        lastKnownOs: peer.os,
        lastSeenAt: peer.lastSeenAt,
      },
    }));
    return nickname;
  };

  return React.createElement(
    'main',
    { className: 'min-h-screen p-4', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
    React.createElement('h1', { className: 'text-base font-semibold mb-4' }, 'Room Directory Rename Harness'),
    React.createElement(RoomDirectoryCard, {
      entries,
      isHost: false,
      myDeviceId: 'dev-host',
      isConnected: true,
      peerPreferences,
      onSetPeerNickname: handleSetPeerNickname,
    })
  );
}

function HeaderRenameHarness() {
  const [peerPreferences, setPeerPreferences] = useState({});
  const [uiPrefs, setUiPrefs] = useState({
    accentColor: 'blue',
    confettiEnabled: false,
    soundEnabled: false,
    compactStage: false,
    language: 'auto',
    desktopNotificationsEnabled: false,
    autoClearCompletedTransfers: false,
  });

  const devices = [
    {
      id: 'dev-host',
      name: 'MacBook Pro',
      os: 'macOS',
      connectedAt: Date.now() - 60000,
      battery: { level: 92, charging: true },
    },
    {
      id: 'peer-pixel',
      name: 'Pixel 9',
      os: 'Android',
      connectedAt: Date.now() - 20000,
      battery: { level: 64, charging: false },
    },
  ];

  const handleSetPeerNickname = async (peer, nickname) => {
    setPeerPreferences((prev) => ({
      ...prev,
      [peer.deviceId]: {
        deviceId: peer.deviceId,
        nickname,
        isFavorite: prev[peer.deviceId]?.isFavorite ?? false,
        lastKnownName: peer.name,
        lastKnownOs: peer.os,
        lastSeenAt: peer.lastSeenAt,
      },
    }));
    return nickname;
  };

  return React.createElement(
    'div',
    { className: 'min-h-screen pt-24 px-4', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
    React.createElement(Header, {
      isConnected: true,
      connectionState: 'connected',
      devices,
      myDeviceId: 'dev-host',
      serverInfo: MOCK_SERVER_INFO,
      deviceName: 'MacBook Pro',
      roomSettings: MOCK_ROOM_SETTINGS,
      uiPrefs,
      onUpdateUiPrefs: (patch) => setUiPrefs((prev) => ({ ...prev, ...patch })),
      onUpdateRoomSettings: async () => true,
      theme: 'light',
      activeTab: 'files',
      onTabChange: () => {},
      onToggleTheme: () => {},
      onOpenQR: () => {},
      onOpenOnTheGo: () => {},
      onUpdateName: () => {},
      onRingPhone: () => {},
      onPingMac: () => {},
      peerPreferences,
      onSetPeerNickname: handleSetPeerNickname,
    }),
    React.createElement('main', { className: 'max-w-xl mx-auto' }, React.createElement('h1', null, 'Header Rename Harness'))
  );
}

function App() {
  const params = new URLSearchParams(window.location.search);
  const mode = params.get('mode') || 'share-link';
  let content;
  if (mode === 'fallback') {
    content = React.createElement(StackedFallbackHarness);
  } else if (mode === 'room-directory') {
    content = React.createElement(RoomDirectoryRenameHarness);
  } else if (mode === 'header') {
    content = React.createElement(HeaderRenameHarness);
  } else {
    content = React.createElement(ShareLinkStackedHarness);
  }
  return React.createElement(I18nProvider, null, content);
}

createRoot(document.getElementById('root')).render(
  React.createElement(LazyMotion, { features: domAnimation, strict: true }, React.createElement(App))
);
`;

function resolveChromiumExecutable() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  }
  try {
    const bundled = chromium.executablePath();
    if (bundled && fs.existsSync(bundled)) {
      return bundled;
    }
  } catch {
    // Fall through to system browsers
  }
  const fallbacks = ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  for (const candidate of fallbacks) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

async function maybeScreenshot(page, filename) {
  const dir = process.env.A11Y_SCREENSHOT_DIR;
  if (!dir) return;
  fs.mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: path.join(dir, filename) });
}

async function testShareLinkStackedModalFocusRestoration(browser, baseUrl) {
  console.log('Testing ShareLinkModal stacked QR Zoom modal focus restoration...');
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    reducedMotion: 'reduce',
    locale: 'en-US',
  });
  try {
    const page = await context.newPage();

    const mockLink = {
      id: 'link-stacked-test',
      mode: 'send',
      token: 'tok-stacked-1234',
      sharePath: '/s/tok-stacked-1234',
      relPath: 'quarterly-report.pdf',
      fileName: 'quarterly-report.pdf',
      fileSize: 1048576,
      createdAt: Date.now(),
      expiresAt: Date.now() + 3600_000,
      autoAccept: true,
      requirePin: false,
      pin: null,
      maxDownloads: 0,
      downloadCount: 0,
      pendingRequests: [],
    };

    await page.route('**/api/share-links**', async (route) => {
      const url = route.request().url();
      if (url.includes('/api/share-links/link-stacked-test')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(mockLink),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ links: [mockLink] }),
      });
    });

    await page.goto(`${baseUrl}/stacked-modal-peer-rename.html?mode=share-link`);
    const zoomBtn = page.getByTestId('share-qr-zoom-btn');
    await zoomBtn.waitFor({ state: 'visible', timeout: 5000 });

    // Focus and activate the QR Zoom button inside ShareLinkModal
    await zoomBtn.focus();
    await page.keyboard.press('Enter');

    const dialogs = page.locator('[role="dialog"]');
    await page.waitForFunction(() => document.querySelectorAll('[role="dialog"]').length === 2, { timeout: 5000 });
    assert.equal(await dialogs.count(), 2, 'Both ShareLinkModal and nested QR Zoom modal should be mounted');

    await maybeScreenshot(page, 'share-link-qr-zoom-stacked.png');

    // Close nested QR Zoom modal via Escape
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.querySelectorAll('[role="dialog"]').length === 1, { timeout: 5000 });

    const activeTestIdAfterEsc = await page.evaluate(() => document.activeElement?.getAttribute('data-testid'));
    assert.equal(
      activeTestIdAfterEsc,
      'share-qr-zoom-btn',
      'Closing nested QR Zoom modal via Escape must restore focus to share-qr-zoom-btn'
    );

    // Reopen QR Zoom and close via its Close button
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelectorAll('[role="dialog"]').length === 2, { timeout: 5000 });
    await dialogs.nth(1).getByRole('button', { name: 'Close' }).click();
    await page.waitForFunction(() => document.querySelectorAll('[role="dialog"]').length === 1, { timeout: 5000 });

    const activeTestIdAfterBtn = await page.evaluate(() => document.activeElement?.getAttribute('data-testid'));
    assert.equal(
      activeTestIdAfterBtn,
      'share-qr-zoom-btn',
      'Closing nested QR Zoom modal via Close button must restore focus to share-qr-zoom-btn'
    );

    console.log('  [PASS] ShareLinkModal stacked QR Zoom modal focus restoration');
  } finally {
    await context.close();
  }
}

async function testStackedModalFallbackWhenTriggerUnavailable(browser, baseUrl) {
  console.log('Testing stacked modal fallback focus when trigger is detached or disabled...');
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    reducedMotion: 'reduce',
    locale: 'en-US',
  });
  try {
    // 1. Trigger detached while parent modal remains open -> falls back to parent modal's first focusable control
    const page1 = await context.newPage();
    await page1.goto(`${baseUrl}/stacked-modal-peer-rename.html?mode=fallback`);
    const openChildBtn1 = page1.getByTestId('open-child-btn');
    await openChildBtn1.waitFor({ state: 'visible', timeout: 5000 });
    await openChildBtn1.click();
    await page1.getByTestId('detach-and-close-btn').click();
    await page1.waitForFunction(() => document.querySelectorAll('[role="dialog"]').length === 1, { timeout: 5000 });

    assert.equal(
      await page1.evaluate(() => document.activeElement?.getAttribute('data-testid')),
      'parent-first-btn',
      'Detached trigger must fall back to parent modal first focusable control'
    );
    await page1.close();

    // 2. Trigger disabled while parent modal remains open -> falls back to parent modal's first focusable control
    const page2 = await context.newPage();
    await page2.goto(`${baseUrl}/stacked-modal-peer-rename.html?mode=fallback`);
    const openChildBtn2 = page2.getByTestId('open-child-btn');
    await openChildBtn2.waitFor({ state: 'visible', timeout: 5000 });
    await openChildBtn2.click();
    await page2.getByTestId('disable-and-close-btn').click();
    await page2.waitForFunction(() => document.querySelectorAll('[role="dialog"]').length === 1, { timeout: 5000 });

    assert.equal(
      await page2.evaluate(() => document.activeElement?.getAttribute('data-testid')),
      'parent-first-btn',
      'Disabled trigger must fall back to parent modal first focusable control'
    );
    await page2.close();

    // 3. No focusable controls left in parent modal -> falls back to parent modal container (not document.body)
    const page3 = await context.newPage();
    await page3.goto(`${baseUrl}/stacked-modal-peer-rename.html?mode=fallback`);
    const openChildBtn3 = page3.getByTestId('open-child-btn');
    await openChildBtn3.waitFor({ state: 'visible', timeout: 5000 });
    await openChildBtn3.click();
    await page3.getByTestId('remove-all-parent-controls-and-close-btn').click();
    await page3.waitForFunction(() => document.querySelectorAll('[role="dialog"]').length === 1, { timeout: 5000 });

    const activeFallbackContainer = await page3.evaluate(() => ({
      role: document.activeElement?.getAttribute('role'),
      ariaLabel: document.activeElement?.getAttribute('aria-label'),
      tag: document.activeElement?.tagName,
    }));
    assert.deepEqual(
      activeFallbackContainer,
      { role: 'dialog', ariaLabel: 'Parent dialog', tag: 'DIV' },
      'Parent modal without focusable controls must receive container focus instead of document.body'
    );
    await page3.close();

    console.log('  [PASS] Stacked modal fallback focus when trigger is detached or disabled');
  } finally {
    await context.close();
  }
}

async function testPeerRenameInRoomDirectory(browser, baseUrl) {
  console.log('Testing PeerRenamePopover modal semantics & keyboard flows in RoomDirectoryCard...');
  const context = await browser.newContext({
    viewport: { width: 320, height: 640 },
    reducedMotion: 'reduce',
    locale: 'en-US',
  });
  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/stacked-modal-peer-rename.html?mode=room-directory`);

    const moreBtn = page.getByRole('button', { name: 'More options for Desk Phone' });
    await moreBtn.waitFor({ state: 'visible', timeout: 5000 });
    await moreBtn.click();

    const renameMenuItem = page.getByRole('menuitem', { name: 'Edit personal nickname' });
    await renameMenuItem.waitFor({ state: 'visible', timeout: 5000 });

    // Verify aria-haspopup="dialog" and absence of aria-expanded
    assert.equal(await renameMenuItem.getAttribute('aria-haspopup'), 'dialog', 'Edit personal nickname menuitem must have aria-haspopup="dialog"');
    assert.equal(await renameMenuItem.getAttribute('aria-expanded'), null, 'Edit personal nickname menuitem must not have aria-expanded');

    // Open rename modal
    await renameMenuItem.click();
    const dialog = page.getByRole('dialog', { name: 'Rename iPhone 15' });
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    assert.equal(await dialog.getAttribute('aria-modal'), 'true', 'PeerRenamePopover must have aria-modal="true"');

    // Verify compact layout on 320px viewport (no horizontal overflow)
    const layoutMetrics = await page.evaluate(() => {
      const dlg = document.querySelector('[role="dialog"]');
      const rect = dlg?.getBoundingClientRect();
      return {
        dialogLeft: rect?.left ?? -1,
        dialogRight: rect?.right ?? 9999,
        viewportWidth: window.innerWidth,
        docOverflow: document.documentElement.scrollWidth > window.innerWidth,
      };
    });
    assert.ok(layoutMetrics.dialogLeft >= 0, 'Dialog must not clip past left edge on 320px viewport');
    assert.ok(layoutMetrics.dialogRight <= layoutMetrics.viewportWidth, 'Dialog must fit within 320px viewport');
    assert.equal(layoutMetrics.docOverflow, false, 'Page must not overflow horizontally on 320px viewport');

    await maybeScreenshot(page, 'peer-rename-modal-room-directory-320px.png');

    // Focus must land on the nickname input
    assert.equal(
      await page.evaluate(() => document.activeElement?.tagName),
      'INPUT',
      'Initial focus must land on the nickname input'
    );

    // Tab cycling must stay trapped inside the dialog (Input -> Reset -> Cancel -> Save -> Input)
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), 'Reset');
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), 'Cancel');
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), 'Save');
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'INPUT', 'Tab from Save must wrap to input');
    await page.keyboard.press('Shift+Tab');
    assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), 'Save', 'Shift+Tab from input must wrap to Save');

    // Pressing Escape while focused on Save button must close the dialog and restore focus to More trigger
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached', timeout: 5000 });
    assert.equal(
      await page.evaluate(() => document.activeElement?.getAttribute('aria-label')),
      'More options for Desk Phone',
      'Escape from Save button must restore focus to triggering More button'
    );

    // Reopen, edit nickname, and Save -> closes and restores focus to the triggering More button
    await moreBtn.click();
    await renameMenuItem.waitFor({ state: 'visible', timeout: 5000 });
    await renameMenuItem.click();
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    const input = dialog.locator('input[type="text"]');
    await input.fill('Studio Phone');
    await dialog.getByRole('button', { name: 'Save' }).click();
    await dialog.waitFor({ state: 'detached', timeout: 5000 });

    assert.equal(
      await page.evaluate(() => document.activeElement?.getAttribute('aria-label')),
      'More options for Studio Phone',
      'Saving nickname must restore focus to triggering More button'
    );

    console.log('  [PASS] PeerRenamePopover modal semantics & keyboard flows in RoomDirectoryCard');
  } finally {
    await context.close();
  }
}

async function testPeerRenameInHeaderDynamicIsland(browser, baseUrl) {
  console.log('Testing PeerRenamePopover in Header Dynamic Island (Escape, backdrop, Save)...');
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    reducedMotion: 'reduce',
    locale: 'en-US',
  });
  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/stacked-modal-peer-rename.html?mode=header`);

    const leftToggle = page.locator('header button[aria-expanded]').first();
    await leftToggle.waitFor({ state: 'visible', timeout: 5000 });
    await leftToggle.click();
    assert.equal(await leftToggle.getAttribute('aria-expanded'), 'true', 'Dynamic Island must expand');

    const renameBtn = page.getByRole('button', { name: 'Rename Pixel 9' });
    await renameBtn.waitFor({ state: 'visible', timeout: 5000 });
    assert.equal(await renameBtn.getAttribute('aria-haspopup'), 'dialog', 'Header Rename button must have aria-haspopup="dialog"');
    assert.equal(await renameBtn.getAttribute('aria-expanded'), null, 'Header Rename button must not have aria-expanded');

    // 1. Open rename modal, move focus to Cancel button, press Escape -> closes modal, keeps Dynamic Island open, restores focus
    await renameBtn.click();
    const dialog = page.getByRole('dialog', { name: 'Rename Pixel 9' });
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    assert.equal(await dialog.getAttribute('aria-modal'), 'true');

    await maybeScreenshot(page, 'peer-rename-modal-header-desktop.png');

    await dialog.getByRole('button', { name: 'Cancel' }).focus();
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached', timeout: 5000 });

    assert.equal(
      await leftToggle.getAttribute('aria-expanded'),
      'true',
      'Pressing Escape in PeerRenamePopover must NOT close Header Dynamic Island'
    );
    assert.equal(
      await page.evaluate(() => document.activeElement?.getAttribute('aria-label')),
      'Rename Pixel 9',
      'Escape in Header PeerRenamePopover must restore focus to Rename button'
    );

    // 2. Reopen rename modal and click modal backdrop -> closes modal, keeps Dynamic Island open, restores focus
    await renameBtn.click();
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    const backdrop = page.locator('[data-accessible-modal-portal] .ab-modal-backdrop');
    await backdrop.click({ position: { x: 16, y: 16 } });
    await dialog.waitFor({ state: 'detached', timeout: 5000 });

    assert.equal(
      await leftToggle.getAttribute('aria-expanded'),
      'true',
      'Clicking PeerRenamePopover backdrop must NOT close Header Dynamic Island'
    );
    assert.equal(
      await page.evaluate(() => document.activeElement?.getAttribute('aria-label')),
      'Rename Pixel 9',
      'Backdrop click in Header PeerRenamePopover must restore focus to Rename button'
    );

    // 3. Reopen rename modal, submit new nickname -> closes modal, keeps Dynamic Island open, restores focus
    await renameBtn.click();
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    const input = dialog.locator('input[type="text"]');
    await input.fill('Android Test');
    await page.keyboard.press('Enter');
    await dialog.waitFor({ state: 'detached', timeout: 5000 });

    assert.equal(
      await leftToggle.getAttribute('aria-expanded'),
      'true',
      'Saving PeerRenamePopover must NOT close Header Dynamic Island'
    );
    assert.equal(
      await page.evaluate(() => document.activeElement?.getAttribute('aria-label')),
      'Rename Android Test',
      'Saving in Header PeerRenamePopover must restore focus to Rename button'
    );

    console.log('  [PASS] PeerRenamePopover in Header Dynamic Island (Escape, backdrop, Save)');
  } finally {
    await context.close();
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
        name: 'airbridge-stacked-modal-peer-rename-harness',
        configureServer(devServer) {
          devServer.middlewares.use(async (req, res, next) => {
            if (req.url && req.url.split('?')[0] === '/stacked-modal-peer-rename.html') {
              const transformed = await devServer.transformIndexHtml(req.url, HARNESS_HTML);
              res.setHeader('Content-Type', 'text/html');
              res.end(transformed);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/@stacked-modal-peer-rename-harness') return '\0stacked-modal-peer-rename-harness';
          return null;
        },
        load(id) {
          if (id === '\0stacked-modal-peer-rename-harness') return HARNESS_ENTRY;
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

  try {
    await testShareLinkStackedModalFocusRestoration(browser, baseUrl);
    await testStackedModalFallbackWhenTriggerUnavailable(browser, baseUrl);
    await testPeerRenameInRoomDirectory(browser, baseUrl);
    await testPeerRenameInHeaderDynamicIsland(browser, baseUrl);
  } finally {
    await browser.close();
    await server.close();
  }

  console.log('\nAll stacked modal and PeerRenamePopover accessibility tests passed.');
}

main().catch((err) => {
  console.error('Stacked modal and PeerRenamePopover accessibility test failed:', err);
  process.exit(1);
});
