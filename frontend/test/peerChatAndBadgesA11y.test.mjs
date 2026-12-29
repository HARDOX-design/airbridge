import assert from 'node:assert/strict';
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
    <title>AirBridge PeerChat &amp; Badges Accessibility Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@peerchat-badges-a11y-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useState, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { I18nProvider } from '/src/i18n/index.ts';
import { PeerChat } from '/src/components/PeerChat.tsx';
import { Header } from '/src/components/Header.tsx';
import { IncomingTransferModal } from '/src/components/IncomingTransferModal.tsx';
import { StageTextModal } from '/src/components/StageTextModal.tsx';
import { ROOM_BROADCAST_CHANNEL } from '/src/utils/chatChannels.ts';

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

const INITIAL_DEVICES = [
  {
    id: 'dev-host',
    name: 'MacBook Pro',
    os: 'macOS',
    connectedAt: Date.now() - 120000,
    battery: { level: 92, charging: true },
  },
  {
    id: 'peer-1',
    name: 'Pixel 8',
    os: 'Android',
    connectedAt: Date.now() - 90000,
    isPinned: true,
  },
  {
    id: 'peer-2',
    name: 'iPad Air',
    os: 'iOS',
    connectedAt: Date.now() - 60000,
  },
];

const INITIAL_MESSAGES = [
  {
    id: 'msg-1',
    from: 'Pixel 8',
    fromId: 'peer-1',
    text: 'Hello everyone in the room!',
    timestamp: Date.now() - 30000,
  },
  {
    id: 'msg-2',
    from: 'iPad Air',
    fromId: 'peer-2',
    targetId: 'dev-host',
    targetName: 'MacBook Pro',
    text: 'Private note from iPad Air',
    timestamp: Date.now() - 15000,
  },
];

const INITIAL_IMAGE_MESSAGES = [
  {
    id: 'msg-img-1',
    from: 'Pixel 8',
    fromId: 'peer-1',
    text: 'Check out this studio shot',
    timestamp: Date.now() - 20000,
    attachments: [
      {
        name: 'studio-photo.png',
        relativePath: 'studio-photo.png',
        size: 24576,
        mimetype: 'image/png',
        uploadedAt: Date.now() - 20000,
      },
    ],
  },
];

const MOCK_ROOM_SETTINGS = {
  roomName: 'AirBridge Room',
  maxParticipants: 0,
  allowUploads: true,
  allowChat: true,
  allowClipboard: true,
};

const MOCK_INCOMING_SESSION = {
  sessionId: 'sess-queue-1',
  sender: 'Pixel 8',
  defaultDestinationDisplay: '~/Downloads/AirBridge',
  totalBytes: 2048000,
  collisionCount: 0,
  files: [
    {
      relativePath: 'photo.jpg',
      size: 2048000,
      hasCollision: false,
    },
  ],
};

function HarnessApp() {
  const params = new URLSearchParams(window.location.search);
  const mode = params.get('mode') || 'chat';
  const theme = params.get('theme') === 'dark' ? 'dark' : 'light';
  const [devices, setDevices] = useState(INITIAL_DEVICES);
  const [activeChannelId, setActiveChannelId] = useState(ROOM_BROADCAST_CHANNEL);
  const [unreadByChannel] = useState({
    [ROOM_BROADCAST_CHANNEL]: 3,
    'peer-1': 2,
  });

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
  }, [theme]);

  useEffect(() => {
    window.__disconnectPeer = (peerId) => {
      setDevices((prev) => prev.filter((d) => d.id !== peerId));
    };
    window.__resetDevices = () => {
      setDevices(INITIAL_DEVICES);
    };
    return () => {
      delete window.__disconnectPeer;
      delete window.__resetDevices;
    };
  }, []);

  if (mode === 'header') {
    return React.createElement(
      'div',
      {
        className: 'min-h-screen pt-24 px-6',
        style: { background: 'var(--surface)', color: 'var(--text-primary)' },
      },
      React.createElement(Header, {
        isConnected: true,
        connectionState: 'connected',
        devices,
        myDeviceId: 'dev-host',
        serverInfo: MOCK_SERVER_INFO,
        deviceName: 'MacBook Pro',
        roomSettings: MOCK_ROOM_SETTINGS,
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
        theme: 'light',
        activeTab: 'files',
        onTabChange: () => {},
        onToggleTheme: () => {},
        onOpenQR: () => {},
        onUpdateName: () => {},
        onRingDevice: () => {},
        onPingMac: () => {},
      }),
      React.createElement(
        'main',
        { className: 'max-w-xl mx-auto' },
        React.createElement('h1', { className: 'text-lg font-semibold' }, 'Header Pinned Badge Harness')
      )
    );
  }

  if (mode === 'modal') {
    return React.createElement(
      'main',
      {
        className: 'min-h-screen p-6',
        style: { background: 'var(--surface)', color: 'var(--text-primary)' },
      },
      React.createElement('h1', { className: 'sr-only' }, 'Incoming Transfer Modal Harness'),
      React.createElement(IncomingTransferModal, {
        session: MOCK_INCOMING_SESSION,
        queueCount: 3,
        onPreview: async () => ({
          ok: true,
          files: MOCK_INCOMING_SESSION.files,
          collisionCount: 0,
          destinationDisplay: MOCK_INCOMING_SESSION.defaultDestinationDisplay,
        }),
        onRespond: async () => ({ ok: true }),
      })
    );
  }

  if (mode === 'stage-text') {
    return React.createElement(
      'main',
      {
        className: 'min-h-screen p-6',
        style: { background: 'var(--surface)', color: 'var(--text-primary)' },
      },
      React.createElement('h1', { className: 'sr-only' }, 'Stage Text Modal Harness'),
      React.createElement(StageTextModal, {
        isOpen: true,
        onSubmit: () => {},
        onClose: () => {},
      })
    );
  }

  return React.createElement(
    'main',
    {
      className: 'min-h-screen p-6',
      style: { background: 'var(--surface)', color: 'var(--text-primary)' },
    },
    React.createElement(PeerChat, {
      devices,
      myDeviceId: 'dev-host',
      deviceName: 'MacBook Pro',
      chatMessages: mode === 'chat-image' ? INITIAL_IMAGE_MESSAGES : INITIAL_MESSAGES,
      onSendMessage: () => true,
      onRingDevice: () => {},
      isHost: true,
      showToast: () => {},
      isMac: true,
      serverInfo: MOCK_SERVER_INFO,
      activeChannelId,
      onSelectChannel: setActiveChannelId,
      unreadByChannel,
    })
  );
}

createRoot(document.getElementById('root')).render(
  React.createElement(
    LazyMotion,
    { features: domAnimation, strict: true },
    React.createElement(I18nProvider, null, React.createElement(HarnessApp))
  )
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

async function assertTabState(page, expectedActiveIndex, expectedTabCount) {
  const state = await page.evaluate(() => {
    const tablist = document.querySelector('[role="tablist"]');
    const tabs = Array.from(tablist?.querySelectorAll('[role="tab"]') || []);
    const panel = document.querySelector('[role="tabpanel"]');
    return {
      tablistLabel: tablist?.getAttribute('aria-label'),
      panelId: panel?.id || null,
      panelLabelledBy: panel?.getAttribute('aria-labelledby') || null,
      activeElementId: document.activeElement?.id || null,
      tabs: tabs.map((tab) => ({
        id: tab.id,
        selected: tab.getAttribute('aria-selected'),
        tabIndex: tab.getAttribute('tabindex'),
        controls: tab.getAttribute('aria-controls'),
        text: (tab.textContent || '').replace(/\s+/g, ' ').trim(),
      })),
    };
  });

  assert.equal(state.tablistLabel, 'Chat channels', 'Tablist must expose localized aria-label');
  assert.equal(state.tabs.length, expectedTabCount, `Expected ${expectedTabCount} tabs`);
  assert.ok(state.panelId, 'Tabpanel must have an id');

  for (let i = 0; i < state.tabs.length; i++) {
    const tab = state.tabs[i];
    const isActive = i === expectedActiveIndex;
    assert.ok(tab.id, `Tab ${i} must have an id`);
    assert.equal(tab.selected, isActive ? 'true' : 'false', `Tab ${i} aria-selected mismatch`);
    assert.equal(tab.tabIndex, isActive ? '0' : '-1', `Tab ${i} roving tabIndex mismatch`);
    assert.equal(tab.controls, state.panelId, `Tab ${i} aria-controls must reference tabpanel id`);
  }

  const activeTab = state.tabs[expectedActiveIndex];
  assert.equal(
    state.panelLabelledBy,
    activeTab.id,
    'Tabpanel aria-labelledby must reference the active tab id'
  );
  return state;
}

async function testPeerChatTabListAndUnreadLabels(browser, baseUrl) {
  console.log('Testing PeerChat useTabList keyboard navigation, tabpanel wiring, and unread labels...');
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    reducedMotion: 'reduce',
    locale: 'en-US',
  });
  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/peerchat-badges-a11y.html?mode=chat`);
    await page.waitForSelector('[role="tablist"][aria-label="Chat channels"]', { timeout: 5000 });

    // 1. Initial state: Room (2) active, Pixel 8 has 2 unread, iPad Air active=false
    await assertTabState(page, 0, 3);

    const assertComposerLabel = async (expectedLabel) => {
      const info = await page.evaluate(() => {
        const textarea = document.querySelector('[role="tabpanel"] textarea');
        const id = textarea?.id || '';
        const label = id ? document.querySelector(`label[for="${CSS.escape(id)}"]`) : null;
        return {
          id,
          labelFor: label?.getAttribute('for') || null,
          labelClass: label?.className || '',
          labelText: label?.textContent?.trim() || null,
        };
      });
      assert.ok(info.id, 'PeerChat composer textarea must have a non-empty id');
      assert.equal(info.labelFor, info.id, 'PeerChat composer label htmlFor must match textarea id');
      assert.ok(
        info.labelClass.split(/\s+/).includes('sr-only'),
        'PeerChat composer label must use sr-only styling'
      );
      assert.equal(info.labelText, expectedLabel, 'PeerChat composer label text mismatch');
      assert.equal(
        await page.getByRole('textbox', { name: expectedLabel, exact: true }).count(),
        1,
        `PeerChat composer textarea must expose accessible name "${expectedLabel}"`
      );
    };

    // Verify broadcast channel composer label & axe-core label rule
    await assertComposerLabel('Message to everyone in the room');
    const broadcastAxeResults = await new AxeBuilder({ page })
      .withRules(['label'])
      .analyze();
    assert.deepEqual(
      broadcastAxeResults.violations,
      [],
      `Expected zero label violations on broadcast PeerChat, got: ${JSON.stringify(broadcastAxeResults.violations, null, 2)}`
    );

    // Ensure zero roleless span[aria-label] elements exist in PeerChat
    assert.equal(
      await page.locator('[role="tablist"] span[aria-label]').count(),
      0,
      'Unread dot spans must not carry aria-label on roleless <span> elements'
    );

    // Verify unread accessible name on Pixel 8 tab has proper spacing (not merged)
    const pixelTab = page.getByRole('tab', { name: 'Pixel 8 2 unread', exact: true });
    assert.equal(
      await pixelTab.count(),
      1,
      'Unread peer tab must expose spaced accessible name "Pixel 8 2 unread"'
    );

    // Verify unread dot is aria-hidden="true"
    assert.equal(
      await pixelTab.locator('span[aria-hidden="true"]').count(),
      1,
      'Unread dot indicator must be marked aria-hidden="true"'
    );

    // 2. Focus active tab and test ArrowRight, ArrowLeft, Home, End with wraparound
    const tabs = page.locator('[role="tablist"] [role="tab"]');
    await tabs.nth(0).focus();

    await page.keyboard.press('ArrowRight');
    const afterRight1 = await assertTabState(page, 1, 3);
    assert.equal(afterRight1.activeElementId, afterRight1.tabs[1].id, 'ArrowRight must focus Pixel 8 tab');
    await assertComposerLabel('Private message to Pixel 8');

    // Now that Room Broadcast is unselected, verify its unread accessible name has proper spacing
    const roomTabWithUnread = page.getByRole('tab', { name: 'Room Broadcast (2) 3 unread', exact: true });
    assert.equal(
      await roomTabWithUnread.count(),
      1,
      'Unselected broadcast tab must expose spaced accessible name "Room Broadcast (2) 3 unread"'
    );

    await maybeScreenshot(page, 'peerchat-tablist-unread-focus.png');

    await page.keyboard.press('ArrowRight');
    const afterRight2 = await assertTabState(page, 2, 3);
    assert.equal(afterRight2.activeElementId, afterRight2.tabs[2].id, 'ArrowRight must focus iPad Air tab');

    // Wraparound: ArrowRight from last tab -> first tab
    await page.keyboard.press('ArrowRight');
    const afterWrapRight = await assertTabState(page, 0, 3);
    assert.equal(afterWrapRight.activeElementId, afterWrapRight.tabs[0].id, 'ArrowRight must wrap to first tab');

    // Wraparound: ArrowLeft from first tab -> last tab
    await page.keyboard.press('ArrowLeft');
    const afterWrapLeft = await assertTabState(page, 2, 3);
    assert.equal(afterWrapLeft.activeElementId, afterWrapLeft.tabs[2].id, 'ArrowLeft must wrap to last tab');

    // Home -> first tab
    await page.keyboard.press('Home');
    const afterHome = await assertTabState(page, 0, 3);
    assert.equal(afterHome.activeElementId, afterHome.tabs[0].id, 'Home must focus first tab');

    // End -> last tab (iPad Air)
    await page.keyboard.press('End');
    const afterEnd = await assertTabState(page, 2, 3);
    assert.equal(afterEnd.activeElementId, afterEnd.tabs[2].id, 'End must focus last tab');

    // 3. Offline peer tab focus transition:
    // iPad Air (peer-2) is currently selected and focused. Disconnect it while viewing its thread.
    await page.evaluate(() => window.__disconnectPeer('peer-2'));
    await page.waitForFunction(
      () => document.querySelector('[role="tabpanel"]')?.textContent?.includes('Offline'),
      null,
      { timeout: 3000 }
    );
    // Offline peer tab remains trailing in tablist (index 2 of 3)
    await assertTabState(page, 2, 3);
    await assertComposerLabel('Queued private message for iPad Air');

    // Navigate away via ArrowLeft -> focus must move to Pixel 8 (index 1) and offline tab with DM history stays retained (3 tabs)
    await page.keyboard.press('ArrowLeft');
    const afterLeaveOffline = await assertTabState(page, 1, 3);
    assert.equal(
      afterLeaveOffline.activeElementId,
      afterLeaveOffline.tabs[1].id,
      'Leaving offline peer tab via ArrowLeft must move focus to target tab while retaining offline thread with history'
    );

    // 4. axe-core ARIA & label check on PeerChat (while DM channel & offline channel pill with dismiss button are visible)
    const axeResults = await new AxeBuilder({ page })
      .withRules(['aria-prohibited-attr', 'aria-required-children', 'aria-valid-attr-value', 'aria-roles', 'label'])
      .analyze();
    assert.deepEqual(
      axeResults.violations,
      [],
      `Expected zero ARIA/label violations in PeerChat, got: ${JSON.stringify(axeResults.violations, null, 2)}`
    );

    // Navigate back to offline iPad Air tab and dismiss via the accessible header button (2 tabs left)
    await page.keyboard.press('ArrowRight');
    await assertTabState(page, 2, 3);
    await page.getByRole('button', { name: 'Dismiss iPad Air channel' }).click();
    await assertTabState(page, 0, 2);

    console.log('  [PASS] PeerChat useTabList keyboard navigation, tabpanel wiring, offline tab focus, and unread labels');
  } finally {
    await context.close();
  }
}

async function testHeaderPinnedBadge(browser, baseUrl) {
  console.log('Testing Header pinned device badge sr-only replacement...');
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    reducedMotion: 'reduce',
    locale: 'en-US',
  });
  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/peerchat-badges-a11y.html?mode=header`);
    await page.waitForSelector('header button[aria-expanded]', { timeout: 5000 });

    // Open Dynamic Island to reveal the Devices list with pinned Pixel 8
    await page.locator('header button[aria-expanded]').first().click();
    await page.waitForSelector('span[title="Pinned in room"]', { timeout: 5000 });

    const pinnedInfo = await page.evaluate(() => {
      const badge = document.querySelector('span[title="Pinned in room"]');
      const svg = badge?.querySelector('svg');
      const srOnly = badge?.querySelector('.sr-only');
      return {
        hasAriaLabel: badge?.hasAttribute('aria-label') ?? true,
        svgAriaHidden: svg?.getAttribute('aria-hidden') ?? null,
        srOnlyText: srOnly?.textContent?.trim() ?? null,
      };
    });

    assert.equal(pinnedInfo.hasAriaLabel, false, 'Pinned badge span must not have aria-label');
    assert.equal(pinnedInfo.svgAriaHidden, 'true', 'Pinned icon SVG must keep aria-hidden="true"');
    assert.equal(pinnedInfo.srOnlyText, 'Pinned in room', 'Pinned badge must expose sr-only text');

    const axeResults = await new AxeBuilder({ page })
      .withRules(['aria-prohibited-attr'])
      .analyze();
    assert.deepEqual(
      axeResults.violations,
      [],
      `Expected zero aria-prohibited-attr violations in Header, got: ${JSON.stringify(axeResults.violations, null, 2)}`
    );

    console.log('  [PASS] Header pinned device badge sr-only replacement');
  } finally {
    await context.close();
  }
}

async function testIncomingTransferQueuePill(browser, baseUrl) {
  console.log('Testing IncomingTransferModal queue pill sr-only replacement...');
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    reducedMotion: 'reduce',
    locale: 'en-US',
  });
  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/peerchat-badges-a11y.html?mode=modal`);
    await page.waitForSelector('[role="dialog"]', { timeout: 5000 });

    const pillInfo = await page.evaluate(() => {
      const dialog = document.querySelector('[role="dialog"]');
      const srOnly = Array.from(dialog?.querySelectorAll('.sr-only') || []).find((el) =>
        el.textContent?.includes('transfers queued for review')
      );
      const pill = srOnly?.parentElement || null;
      const hiddenVisual = pill?.querySelector('span[aria-hidden="true"]');
      return {
        rolelessSpanAriaLabels: dialog?.querySelectorAll('span[aria-label]').length ?? -1,
        pillHasAriaLabel: pill?.hasAttribute('aria-label') ?? true,
        visualText: hiddenVisual?.textContent?.trim() ?? null,
        srOnlyText: srOnly?.textContent?.trim() ?? null,
      };
    });

    assert.equal(pillInfo.rolelessSpanAriaLabels, 0, 'IncomingTransferModal must have zero roleless span[aria-label]');
    assert.equal(pillInfo.pillHasAriaLabel, false, 'Queue pill span must not have aria-label');
    assert.equal(pillInfo.visualText, '1 / 3', 'Visual queue count must be wrapped in aria-hidden="true"');
    assert.equal(
      pillInfo.srOnlyText,
      '3 transfers queued for review',
      'Queue pill must expose sr-only text'
    );

    await maybeScreenshot(page, 'incoming-transfer-queue-pill.png');

    const axeResults = await new AxeBuilder({ page })
      .withRules(['aria-prohibited-attr'])
      .analyze();
    assert.deepEqual(
      axeResults.violations,
      [],
      `Expected zero aria-prohibited-attr violations in IncomingTransferModal, got: ${JSON.stringify(axeResults.violations, null, 2)}`
    );

    console.log('  [PASS] IncomingTransferModal queue pill sr-only replacement');
  } finally {
    await context.close();
  }
}

async function testStageTextModalLabel(browser, baseUrl) {
  console.log('Testing StageTextModal visible useId label association and axe-core label rule...');
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    reducedMotion: 'reduce',
    locale: 'en-US',
  });
  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/peerchat-badges-a11y.html?mode=stage-text`);
    await page.waitForSelector('[role="dialog"] [data-testid="stage-text-textarea"]', { timeout: 5000 });
    await page.waitForFunction(
      () => document.activeElement?.getAttribute('data-testid') === 'stage-text-textarea',
      null,
      { timeout: 3000 }
    );

    const modalLabelInfo = await page.evaluate(() => {
      const textarea = document.querySelector('[data-testid="stage-text-textarea"]');
      const id = textarea?.id || '';
      const label = id ? document.querySelector(`label[for="${CSS.escape(id)}"]`) : null;
      const rect = label?.getBoundingClientRect();
      return {
        id,
        labelFor: label?.getAttribute('for') || null,
        labelText: label?.textContent?.trim() || null,
        isVisible: Boolean(rect && rect.width > 0 && rect.height > 0),
        isFocused: document.activeElement === textarea,
      };
    });

    assert.ok(modalLabelInfo.id, 'StageTextModal textarea must have a non-empty id');
    assert.equal(
      modalLabelInfo.labelFor,
      modalLabelInfo.id,
      'StageTextModal label htmlFor must match textarea id'
    );
    assert.equal(modalLabelInfo.labelText, 'Text content', 'StageTextModal label text mismatch');
    assert.equal(modalLabelInfo.isVisible, true, 'StageTextModal label must be visible');
    assert.equal(modalLabelInfo.isFocused, true, 'StageTextModal textarea must receive focus on open');
    assert.equal(
      await page.getByLabel('Text content', { exact: true }).count(),
      1,
      'StageTextModal textarea must be queryable by its visible label'
    );

    await maybeScreenshot(page, 'stage-text-modal-label.png');

    const axeResults = await new AxeBuilder({ page })
      .withRules(['label'])
      .analyze();
    assert.deepEqual(
      axeResults.violations,
      [],
      `Expected zero label violations in StageTextModal, got: ${JSON.stringify(axeResults.violations, null, 2)}`
    );

    console.log('  [PASS] StageTextModal visible useId label association and axe-core label rule');
  } finally {
    await context.close();
  }
}

async function testPeerChatImagePreviewFocus(browser, baseUrl) {
  console.log('Testing PeerChat image attachment preview inset focus indicator (light & dark)...');
  const svgImage =
    '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180" viewBox="0 0 320 180">' +
    '<rect width="320" height="180" fill="#1e293b"/>' +
    '<circle cx="96" cy="90" r="42" fill="#38bdf8"/>' +
    '<rect x="160" y="56" width="116" height="68" rx="10" fill="#818cf8"/>' +
    '</svg>';

  for (const theme of ['light', 'dark']) {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      reducedMotion: 'reduce',
      locale: 'en-US',
    });
    try {
      const page = await context.newPage();
      await page.route('**/api/**', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'image/svg+xml',
          body: svgImage,
        });
      });

      await page.goto(`${baseUrl}/peerchat-badges-a11y.html?mode=chat-image&theme=${theme}`);
      const previewBtn = page.getByRole('button', { name: 'Preview: studio-photo.png' });
      await previewBtn.waitFor({ state: 'visible', timeout: 5000 });
      await page.waitForFunction(
        () => {
          const img = document.querySelector('button[aria-label="Preview: studio-photo.png"] img');
          return Boolean(img && img.complete && img.naturalWidth > 0);
        },
        null,
        { timeout: 5000 }
      );

      // Move focus via keyboard Tab so :focus-visible matches natively
      await page.locator('[role="tablist"] [role="tab"]').first().focus();
      let reachedPreview = false;
      for (let i = 0; i < 20; i++) {
        await page.keyboard.press('Tab');
        reachedPreview = await page.evaluate(
          () => document.activeElement?.getAttribute('aria-label') === 'Preview: studio-photo.png'
        );
        if (reachedPreview) break;
      }
      assert.equal(
        reachedPreview,
        true,
        `[${theme}] Keyboard Tab navigation must reach PeerChat image preview button`
      );

      await page.evaluate(async () => {
        const el = document.activeElement;
        if (el && typeof el.getAnimations === 'function') {
          await Promise.all(el.getAnimations().map((anim) => anim.finished.catch(() => {})));
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      });

      const focusStyle = await page.evaluate(() => {
        const el = document.activeElement;
        if (!el) return null;
        const style = window.getComputedStyle(el);
        return {
          hasInsetClass: el.classList.contains('ab-focus-inset'),
          outlineStyle: style.outlineStyle,
          outlineWidth: style.outlineWidth,
          outlineOffset: style.outlineOffset,
          boxShadow: style.boxShadow,
        };
      });

      assert.ok(focusStyle, `[${theme}] Image preview button must be focused`);
      assert.equal(focusStyle.hasInsetClass, true, `[${theme}] Image preview button must apply ab-focus-inset`);
      assert.equal(focusStyle.outlineStyle, 'solid', `[${theme}] Image preview button must have solid focus outline`);
      assert.equal(focusStyle.outlineWidth, '2px', `[${theme}] Image preview button must have 2px focus outline`);
      assert.equal(
        focusStyle.outlineOffset,
        '-2px',
        `[${theme}] Image preview button must use inset -2px outline-offset inside overflow-hidden card`
      );
      assert.ok(
        focusStyle.boxShadow.includes('inset'),
        `[${theme}] Image preview button must render inset two-color box-shadow, got: ${focusStyle.boxShadow}`
      );

      await maybeScreenshot(page, `peerchat-image-preview-focus-${theme}.png`);
    } finally {
      await context.close();
    }
  }
  console.log('  [PASS] PeerChat image attachment preview inset focus indicator (light & dark)');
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
        name: 'airbridge-peerchat-badges-a11y-harness',
        configureServer(devServer) {
          devServer.middlewares.use(async (req, res, next) => {
            if (req.url && req.url.split('?')[0] === '/peerchat-badges-a11y.html') {
              const transformed = await devServer.transformIndexHtml(req.url, HARNESS_HTML);
              res.setHeader('Content-Type', 'text/html');
              res.end(transformed);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/@peerchat-badges-a11y-harness') return '\0peerchat-badges-a11y-harness';
          return null;
        },
        load(id) {
          if (id === '\0peerchat-badges-a11y-harness') return HARNESS_ENTRY;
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
    await testPeerChatTabListAndUnreadLabels(browser, baseUrl);
    await testPeerChatImagePreviewFocus(browser, baseUrl);
    await testHeaderPinnedBadge(browser, baseUrl);
    await testIncomingTransferQueuePill(browser, baseUrl);
    await testStageTextModalLabel(browser, baseUrl);
  } finally {
    await browser.close();
    await server.close();
  }

  console.log('\nAll PeerChat tablist and badge accessibility tests passed.');
}

main().catch((err) => {
  console.error('PeerChat tablist and badge accessibility test failed:', err);
  process.exit(1);
});
