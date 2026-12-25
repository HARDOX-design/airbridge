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
    <title>AirBridge Focus Handoff Flows Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@focus-handoff-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { I18nProvider } from '/src/i18n/index.ts';
import { OnTheGoModal } from '/src/components/OnTheGoModal.tsx';
import { RoomDirectoryCard } from '/src/components/RoomDirectoryCard.tsx';
import { SystemAboutTabPanel } from '/src/components/SystemAboutTabPanel.tsx';
import { NetworkTabPanel } from '/src/components/NetworkTabPanel.tsx';
import { PeerChat } from '/src/components/PeerChat.tsx';

function OnTheGoHarness() {
  const [open, setOpen] = useState(true);
  return React.createElement(
    'main',
    { className: 'min-h-screen p-6', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
    React.createElement('h1', { className: 'text-lg font-semibold mb-4' }, 'OnTheGo Focus Harness'),
    React.createElement(
      'button',
      {
        type: 'button',
        'data-testid': 'open-onthego-btn',
        className: 'ab-btn ab-btn-primary px-3 py-1.5 text-xs',
        onClick: () => setOpen(true),
      },
      'Open On The Go'
    ),
    React.createElement(OnTheGoModal, {
      isOpen: open,
      onClose: () => setOpen(false),
      deferredPrompt: null,
      onInstallPwa: () => {},
    })
  );
}

function RoomDirectoryHarness() {
  const [entries, setEntries] = useState([
    {
      deviceId: 'peer-1',
      roomAlias: null,
      isPinned: false,
      lastKnownName: 'iPhone 15',
      os: 'iOS',
      lastSeenAt: Date.now() - 1000,
      isOnline: true,
      battery: { level: 82, charging: false },
    },
    {
      deviceId: 'peer-2',
      roomAlias: 'Studio iPad',
      isPinned: false,
      lastKnownName: 'iPad Pro',
      os: 'iPadOS',
      lastSeenAt: Date.now() - 2000,
      isOnline: false,
      battery: null,
    },
    {
      deviceId: 'peer-3',
      roomAlias: null,
      isPinned: false,
      lastKnownName: 'Pixel 9',
      os: 'Android',
      lastSeenAt: Date.now() - 3000,
      isOnline: false,
      battery: null,
    },
  ]);

  const [peerPreferences, setPeerPreferences] = useState({
    'peer-1': {
      deviceId: 'peer-1',
      nickname: null,
      isFavorite: true,
      lastKnownName: 'iPhone 15',
      lastKnownOs: 'iOS',
      lastSeenAt: Date.now() - 1000,
    },
    'offline-fav': {
      deviceId: 'offline-fav',
      nickname: null,
      isFavorite: true,
      lastKnownName: 'Travel Laptop',
      lastKnownOs: 'macOS',
      lastSeenAt: Date.now() - 60000,
    },
  });

  const [pendingRemovals, setPendingRemovals] = useState([]);

  return React.createElement(
    'main',
    { className: 'min-h-screen p-6 space-y-4', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
    React.createElement(
      'button',
      {
        type: 'button',
        'data-testid': 'outside-btn',
        className: 'ab-btn ab-btn-ghost px-3 py-1.5 text-xs',
      },
      'Outside Control'
    ),
    React.createElement(RoomDirectoryCard, {
      entries,
      isHost: true,
      myDeviceId: 'host-self',
      isConnected: true,
      peerPreferences,
      pendingRemovals,
      onUpdateEntry: async (deviceId, updates) => {
        setEntries((prev) =>
          prev.map((item) => (item.deviceId === deviceId ? { ...item, ...updates } : item))
        );
        return true;
      },
      onRemoveEntry: async (deviceId) => {
        setEntries((prev) => {
          const removed = prev.find((item) => item.deviceId === deviceId);
          if (removed) {
            setPendingRemovals((curr) => [...curr, removed]);
          }
          return prev.filter((item) => item.deviceId !== deviceId);
        });
        return true;
      },
      onToggleFavoritePeer: async (peer) => {
        setPeerPreferences((prev) => {
          const existing = prev[peer.deviceId];
          const nextFav = !existing?.isFavorite;
          return {
            ...prev,
            [peer.deviceId]: {
              deviceId: peer.deviceId,
              nickname: existing?.nickname ?? null,
              isFavorite: nextFav,
              lastKnownName: peer.name,
              lastKnownOs: peer.os,
              lastSeenAt: peer.lastSeenAt,
            },
          };
        });
        return true;
      },
      onSetPeerNickname: async () => null,
    })
  );
}

function SystemAboutHarness() {
  const [confirmingStop, setConfirmingStop] = useState(false);

  return React.createElement(
    'main',
    { className: 'min-h-screen p-6 space-y-4', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
    React.createElement(
      'button',
      {
        type: 'button',
        'data-testid': 'mount-sentinel',
        autoFocus: true,
        className: 'ab-btn ab-btn-ghost px-3 py-1.5 text-xs',
      },
      'Mount Sentinel'
    ),
    React.createElement(SystemAboutTabPanel, {
      tabPanelProps: { id: 'sys-panel', role: 'tabpanel', 'aria-labelledby': 'sys-tab' },
      shouldReduceMotion: true,
      autostartEnabled: false,
      autostartSupported: true,
      autostartLoading: false,
      isTogglingAutostart: false,
      netActiveRuntime: { httpPort: 5050, httpsPort: 5443 },
      confirmingStop,
      isStoppingServer: false,
      isRestartingServer: false,
      systemError: '',
      installedVersionTag: 'v1.1.0',
      readyVersionTag: '',
      releaseNotesUrl: 'https://example.com',
      updateStatusBusy: false,
      updateStatusSummary: 'Up to date',
      lastCheckedLabel: 'Just now',
      isUpdateReady: false,
      updateCheckError: '',
      onToggleAutostart: () => {},
      onStartStopConfirm: () => setConfirmingStop(true),
      onCancelStopConfirm: () => setConfirmingStop(false),
      onConfirmStopServer: () => setConfirmingStop(false),
      onCheckForUpdates: () => {},
    })
  );
}

function NetworkTabHarness() {
  const [patterns, setPatterns] = useState(['eth0', 'wlan0', 'docker0']);
  const [patternInput, setPatternInput] = useState('');
  const customSpeedRef = useRef(null);

  return React.createElement(
    'main',
    { className: 'min-h-screen p-6 space-y-4', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
    React.createElement(
      'button',
      {
        type: 'button',
        'data-testid': 'mount-sentinel',
        autoFocus: true,
        className: 'ab-btn ab-btn-ghost px-3 py-1.5 text-xs',
      },
      'Mount Sentinel'
    ),
    React.createElement(NetworkTabPanel, {
      tabPanelProps: { id: 'net-panel', role: 'tabpanel', 'aria-labelledby': 'net-tab' },
      shouldReduceMotion: true,
      netHttpPort: '5050',
      netHttpsEnabled: true,
      netHttpsPort: '5443',
      netSpeedPreset: 'unlimited',
      netCustomSpeedMBs: '',
      customSpeedInputRef: customSpeedRef,
      netFilterMode: 'blocklist',
      netPatterns: patterns,
      netPatternInput: patternInput,
      netActiveRuntime: { httpPort: 5050, httpsPort: 5443 },
      adapterPreview: { adapters: [], primaryIp: '192.168.1.42', allIgnored: false },
      showRestartBanner: false,
      parsedPendingHttp: 5050,
      parsedPendingHttps: 5443,
      networkInputsDisabled: false,
      loadingNetwork: false,
      refreshingAdapters: false,
      netLoadFailed: false,
      netError: '',
      isRestartingServer: false,
      isSavingNetwork: false,
      isStoppingServer: false,
      onHttpPortChange: () => {},
      onHttpsEnabledChange: () => {},
      onHttpsPortChange: () => {},
      onSelectSpeedPreset: () => {},
      onCustomSpeedChange: () => {},
      onFilterModeChange: () => {},
      onPatternInputChange: setPatternInput,
      onAddPattern: () => {},
      onRemovePattern: (p) => setPatterns((prev) => prev.filter((item) => item !== p)),
      onRefreshAdapters: () => {},
      onRetryLoad: () => {},
      onApplyAndRestart: () => {},
    })
  );
}

function PeerChatHarness() {
  const mode = new URLSearchParams(window.location.search).get('uploadMode') || 'cancel';
  const [messages] = useState([]);

  return React.createElement(
    'main',
    { className: 'min-h-screen p-6 space-y-4', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
    React.createElement(
      'button',
      {
        type: 'button',
        'data-testid': 'mount-sentinel',
        autoFocus: true,
        className: 'ab-btn ab-btn-ghost px-3 py-1.5 text-xs',
      },
      'Mount Sentinel'
    ),
    React.createElement(PeerChat, {
      devices: [
        {
          id: 'host-self',
          name: 'MacBook Pro',
          os: 'macOS',
          deviceType: 'desktop',
          ip: '192.168.1.42',
          connectedAt: Date.now(),
          lastSeen: Date.now(),
        },
        {
          id: 'peer-1',
          name: 'iPhone 15',
          os: 'iOS',
          deviceType: 'mobile',
          ip: '192.168.1.50',
          connectedAt: Date.now(),
          lastSeen: Date.now(),
        },
      ],
      myDeviceId: 'host-self',
      deviceName: 'MacBook Pro',
      chatMessages: messages,
      onSendMessage: () => (mode === 'fail-send' ? false : true),
      onUploadChatAttachments: async (files, _targetId, options) => {
        if (mode === 'cancel') {
          return await new Promise((resolve) => {
            options?.onProgress?.({
              loadedBytes: 512,
              totalBytes: 1024,
              percent: 50,
              fileCount: files.length,
              phase: 'uploading',
            });
            options?.signal?.addEventListener('abort', () => {
              setTimeout(() => resolve(null), 30);
            });
          });
        }
        return files.map((file, idx) => ({
          id: 'att-' + idx,
          name: file.name,
          size: file.size,
          mimeType: file.type || 'text/plain',
          downloadUrl: '/api/download/' + encodeURIComponent(file.name),
          isImage: false,
        }));
      },
      allowUploads: true,
      allowChat: true,
      isConnected: true,
      onRingDevice: () => {},
      isHost: true,
      showToast: () => {},
      isMac: true,
    })
  );
}

const params = new URLSearchParams(window.location.search);
const view = params.get('view') || 'onthego';

function App() {
  let content = null;
  if (view === 'onthego') content = React.createElement(OnTheGoHarness);
  else if (view === 'directory') content = React.createElement(RoomDirectoryHarness);
  else if (view === 'system') content = React.createElement(SystemAboutHarness);
  else if (view === 'network') content = React.createElement(NetworkTabHarness);
  else if (view === 'chat') content = React.createElement(PeerChatHarness);

  return React.createElement(
    I18nProvider,
    null,
    React.createElement(LazyMotion, { features: domAnimation }, content)
  );
}

createRoot(document.getElementById('root')).render(React.createElement(App));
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
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

async function waitForRafs(page, count = 3) {
  await page.evaluate(
    (n) =>
      new Promise((resolve) => {
        let remaining = n;
        const tick = () => {
          remaining -= 1;
          if (remaining <= 0) resolve();
          else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }),
    count
  );
}

async function getActiveSummary(page) {
  return page.evaluate(() => {
    const el = document.activeElement;
    if (!el) return null;
    return {
      tag: el.tagName,
      role: el.getAttribute('role'),
      ariaLabel: el.getAttribute('aria-label'),
      text: (el.textContent || '').trim(),
      testId: el.getAttribute('data-testid'),
      isBody: el === document.body,
      className: typeof el.className === 'string' ? el.className : '',
    };
  });
}

async function testOnTheGoModal(browser, baseUrl, screenshotDir) {
  const context = await browser.newContext({ viewport: { width: 1024, height: 768 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    await page.addInitScript(() => {
      localStorage.removeItem('airbridge_on_the_go_setup_v1');
    });
    await page.goto(`${baseUrl}/__focus-handoff-harness?view=onthego`, { waitUntil: 'networkidle' });
    await page.waitForSelector('button:has-text("Continue to Setup")', { timeout: 10000 });

    // Initial mount must stay inside dialog, not steal to body
    const initialActive = await getActiveSummary(page);
    assert.equal(initialActive?.isBody, false, 'OnTheGoModal initial focus must not be document.body');

    // Step 1 -> Step 2 via Continue to Setup (waits for AnimatePresence mode="wait")
    const continueBtn = page.locator('button:has-text("Continue to Setup")');
    await continueBtn.focus();
    await page.keyboard.press('Enter');
    await page.waitForSelector('h3:has-text("Setup Progress")', { timeout: 5000 });
    await waitForRafs(page, 4);

    const step2Active = await getActiveSummary(page);
    assert.equal(step2Active?.isBody, false, 'Step 1 -> Step 2 must not drop focus to document.body');
    assert.equal(step2Active?.tag, 'H3', 'Step 1 -> Step 2 should focus Step 2 heading');
    assert.match(step2Active?.text || '', /Setup Progress/i);

    // Check first checklist step, then activate Reset Progress -> focus moves to first checklist step
    const firstChecklistBtn = page.locator('button[aria-pressed]').first();
    await firstChecklistBtn.click();
    const resetBtn = page.locator('button:has-text("Reset Progress")');
    assert.equal(await resetBtn.isDisabled(), false);
    await resetBtn.focus();
    await page.keyboard.press('Enter');
    await waitForRafs(page, 4);

    assert.equal(await resetBtn.isDisabled(), true, 'Reset Progress should disable after resetting');
    const afterResetActive = await getActiveSummary(page);
    assert.equal(afterResetActive?.isBody, false, 'Reset Progress must not drop focus to document.body');
    assert.equal(afterResetActive?.tag, 'BUTTON', 'Reset Progress should focus first checklist step button');
    assert.match(afterResetActive?.text || '', /^1/);

    if (screenshotDir) {
      fs.mkdirSync(screenshotDir, { recursive: true });
      await page.screenshot({ path: path.join(screenshotDir, 'focus-handoff-onthego-step2.png') });
    }

    // Step 2 -> Step 1 via Back to Devices
    const backBtn = page.locator('button:has-text("Back to Devices")');
    await backBtn.focus();
    await page.keyboard.press('Enter');
    await page.waitForSelector('button:has-text("Continue to Setup")', { timeout: 5000 });
    await waitForRafs(page, 4);

    const step1Active = await getActiveSummary(page);
    assert.equal(step1Active?.isBody, false, 'Step 2 -> Step 1 must not drop focus to document.body');
    assert.equal(step1Active?.tag, 'H3', 'Step 2 -> Step 1 should focus Step 1 heading');
    assert.match(step1Active?.text || '', /Computer/i);

    // Step 1 -> Step 2 via step header button, then Step 2 -> Step 1 via Change Devices
    const step2HeaderBtn = page.locator('button:has-text("Setup")').first();
    await step2HeaderBtn.focus();
    await page.keyboard.press('Enter');
    await page.waitForSelector('button:has-text("Change Devices")', { timeout: 5000 });
    await waitForRafs(page, 4);
    assert.equal((await getActiveSummary(page))?.tag, 'H3');

    const changeDevicesBtn = page.locator('button:has-text("Change Devices")');
    await changeDevicesBtn.focus();
    await page.keyboard.press('Enter');
    await page.waitForSelector('button:has-text("Continue to Setup")', { timeout: 5000 });
    await waitForRafs(page, 4);
    assert.equal((await getActiveSummary(page))?.tag, 'H3');

    console.log('  [PASS] OnTheGoModal: step transitions & Reset Progress focus handoff');
  } finally {
    await context.close();
  }
}

async function testRoomDirectoryCard(browser, baseUrl, screenshotDir) {
  const context = await browser.newContext({ viewport: { width: 1024, height: 768 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/__focus-handoff-harness?view=directory`, { waitUntil: 'networkidle' });
    await page.waitForSelector('button[aria-haspopup="menu"]', { timeout: 10000 });

    const iphoneMoreBtn = page.locator('button[aria-haspopup="menu"][aria-label*="iPhone 15"]');
    await iphoneMoreBtn.focus();

    // ArrowDown opens menu and focuses first enabled menuitem
    await page.keyboard.press('ArrowDown');
    await page.waitForSelector('[role="menu"]', { timeout: 3000 });
    await waitForRafs(page, 3);
    let active = await getActiveSummary(page);
    assert.equal(active?.role, 'menuitem', 'ArrowDown on More trigger must focus first enabled menuitem');
    assert.match(active?.text || '', /Edit personal nickname/i);

    // End jumps to last enabled menuitem; Home jumps back to first
    await page.keyboard.press('End');
    active = await getActiveSummary(page);
    assert.match(active?.text || '', /Edit shared alias/i);

    await page.keyboard.press('Home');
    active = await getActiveSummary(page);
    assert.match(active?.text || '', /Edit personal nickname/i);

    if (screenshotDir) {
      fs.mkdirSync(screenshotDir, { recursive: true });
      await page.screenshot({ path: path.join(screenshotDir, 'focus-handoff-room-directory-menu.png') });
    }

    // Escape closes menu and restores focus to trigger
    await page.keyboard.press('Escape');
    await waitForRafs(page, 3);
    assert.equal(await page.locator('[role="menu"]').count(), 0);
    active = await getActiveSummary(page);
    assert.match(active?.ariaLabel || '', /iPhone 15/i, 'Escape must restore focus to More trigger');

    // ArrowUp opens menu and focuses last enabled menuitem
    await page.keyboard.press('ArrowUp');
    await page.waitForSelector('[role="menu"]', { timeout: 3000 });
    await waitForRafs(page, 3);
    active = await getActiveSummary(page);
    assert.equal(active?.role, 'menuitem', 'ArrowUp on More trigger must focus last enabled menuitem');
    assert.match(active?.text || '', /Edit shared alias/i);

    // Clicking outside dismisses menu without stealing focus back to trigger
    await page.locator('[data-testid="outside-btn"]').click();
    await waitForRafs(page, 3);
    assert.equal(await page.locator('[role="menu"]').count(), 0);
    active = await getActiveSummary(page);
    assert.equal(active?.testId, 'outside-btn', 'Outside click should not steal focus from clicked control');

    // Pin in room restores focus to iPhone 15 More trigger even after moving to Pinned section
    await iphoneMoreBtn.focus();
    await page.keyboard.press('ArrowDown');
    await page.waitForSelector('[role="menu"]', { timeout: 3000 });
    await page.locator('[role="menuitem"]:has-text("Pin in room")').click();
    await waitForRafs(page, 4);
    active = await getActiveSummary(page);
    assert.equal(active?.isBody, false, 'Pinning must not drop focus to document.body');
    assert.match(active?.ariaLabel || '', /iPhone 15/i, 'Pinning must restore focus to row More trigger');

    // Edit shared alias -> Cancel via Escape restores focus to More trigger
    await page.keyboard.press('ArrowUp');
    await page.waitForSelector('[role="menu"]', { timeout: 3000 });
    await page.locator('[role="menuitem"]:has-text("Edit shared alias")').click();
    await page.waitForSelector('input[aria-label*="iPhone 15"]', { timeout: 3000 });
    await page.keyboard.press('Escape');
    await waitForRafs(page, 4);
    active = await getActiveSummary(page);
    assert.match(active?.ariaLabel || '', /iPhone 15/i, 'Canceling alias edit must restore focus to More trigger');

    // Edit shared alias -> Save restores focus to More trigger
    await page.keyboard.press('ArrowUp');
    await page.waitForSelector('[role="menu"]', { timeout: 3000 });
    await page.locator('[role="menuitem"]:has-text("Edit shared alias")').click();
    const aliasInput = page.locator('input[aria-label*="iPhone 15"]');
    await aliasInput.fill('Desk iPhone');
    await page.keyboard.press('Enter');
    await waitForRafs(page, 4);
    active = await getActiveSummary(page);
    assert.equal(active?.isBody, false, 'Saving alias must not drop focus to document.body');
    assert.match(active?.ariaLabel || '', /Desk iPhone/i, 'Saving alias must restore focus to row More trigger');

    // Remove from favorites on server-backed row restores focus to trigger
    await page.keyboard.press('ArrowDown');
    await page.waitForSelector('[role="menu"]', { timeout: 3000 });
    await page.locator('[role="menuitem"]:has-text("Remove from favorites")').click();
    await waitForRafs(page, 4);
    active = await getActiveSummary(page);
    assert.equal(active?.isBody, false, 'Remove from favorites must not drop focus to document.body');
    assert.match(active?.ariaLabel || '', /Desk iPhone/i);

    // Remove offline row (Studio iPad) moves focus to next surviving row (Pixel 9)
    const ipadMoreBtn = page.locator('button[aria-haspopup="menu"][aria-label*="Studio iPad"]');
    await ipadMoreBtn.focus();
    await page.keyboard.press('ArrowUp');
    await page.waitForSelector('[role="menu"]', { timeout: 3000 });
    await page.locator('[role="menuitem"]:has-text("Remove from room")').click();
    await waitForRafs(page, 4);
    active = await getActiveSummary(page);
    assert.equal(active?.isBody, false, 'Removing row must not drop focus to document.body');
    assert.match(active?.ariaLabel || '', /Pixel 9/i, 'Removing row should focus next surviving row trigger');

    console.log('  [PASS] RoomDirectoryCard: useMenuButton keyboard nav & action/removal focus handoff');
  } finally {
    await context.close();
  }
}

async function testSystemAboutTabPanel(browser, baseUrl) {
  const context = await browser.newContext({ viewport: { width: 1024, height: 768 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/__focus-handoff-harness?view=system`, { waitUntil: 'networkidle' });
    await page.waitForSelector('button:has-text("Stop Server")', { timeout: 10000 });
    await waitForRafs(page, 3);

    // No mount-time focus steal
    let active = await getActiveSummary(page);
    assert.equal(active?.testId, 'mount-sentinel', 'SystemAboutTabPanel must not steal focus on mount');

    // Stop Server -> focuses Cancel
    const stopBtn = page.locator('button:has-text("Stop Server")');
    await stopBtn.focus();
    await page.keyboard.press('Enter');
    await page.waitForSelector('button:has-text("Cancel")', { timeout: 3000 });
    await waitForRafs(page, 3);

    active = await getActiveSummary(page);
    assert.equal(active?.isBody, false);
    assert.equal(active?.text, 'Cancel', 'Activating Stop Server must focus Cancel');

    // Cancel -> restores focus to Stop Server
    await page.keyboard.press('Enter');
    await page.waitForSelector('button:has-text("Stop Server")', { timeout: 3000 });
    await waitForRafs(page, 3);

    active = await getActiveSummary(page);
    assert.equal(active?.isBody, false);
    assert.match(active?.text || '', /Stop Server/i, 'Activating Cancel must restore focus to Stop Server');

    console.log('  [PASS] SystemAboutTabPanel: Stop Server <-> Cancel focus handoff without mount steal');
  } finally {
    await context.close();
  }
}

async function testNetworkTabPanel(browser, baseUrl) {
  const context = await browser.newContext({ viewport: { width: 1024, height: 768 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/__focus-handoff-harness?view=network`, { waitUntil: 'networkidle' });
    await page.waitForSelector('button[aria-label*="eth0"]', { timeout: 10000 });
    await waitForRafs(page, 3);

    // No mount-time focus steal
    let active = await getActiveSummary(page);
    assert.equal(active?.testId, 'mount-sentinel', 'NetworkTabPanel must not steal focus on mount');

    // Remove first chip (eth0) -> focuses next chip (wlan0)
    await page.locator('button[aria-label*="eth0"]').focus();
    await page.keyboard.press('Enter');
    await waitForRafs(page, 3);
    active = await getActiveSummary(page);
    assert.match(active?.ariaLabel || '', /wlan0/, 'Removing eth0 should focus next chip wlan0');

    // Remove last chip (docker0) -> focuses previous chip (wlan0)
    await page.locator('button[aria-label*="docker0"]').focus();
    await page.keyboard.press('Enter');
    await waitForRafs(page, 3);
    active = await getActiveSummary(page);
    assert.match(active?.ariaLabel || '', /wlan0/, 'Removing docker0 should focus previous chip wlan0');

    // Remove final chip (wlan0) -> focuses pattern input
    await page.keyboard.press('Enter');
    await waitForRafs(page, 3);
    active = await getActiveSummary(page);
    assert.equal(active?.tag, 'INPUT', 'Removing final filter chip should focus pattern input');

    console.log('  [PASS] NetworkTabPanel: filter chip removal next/previous/input focus handoff');
  } finally {
    await context.close();
  }
}

async function testPeerChat(browser, baseUrl) {
  const context = await browser.newContext({ viewport: { width: 1024, height: 768 }, reducedMotion: 'reduce' });
  try {
    // 1. Staged file removal & upload cancel
    const page = await context.newPage();
    await page.goto(`${baseUrl}/__focus-handoff-harness?view=chat&uploadMode=cancel`, { waitUntil: 'networkidle' });
    await page.waitForSelector('textarea', { timeout: 10000 });
    await waitForRafs(page, 3);

    let active = await getActiveSummary(page);
    assert.equal(active?.testId, 'mount-sentinel', 'PeerChat must not steal focus on mount');

    const fileInput = page.locator('input[type="file"]');
    await fileInput.setInputFiles([
      { name: 'alpha.txt', mimeType: 'text/plain', buffer: Buffer.from('alpha') },
      { name: 'beta.txt', mimeType: 'text/plain', buffer: Buffer.from('beta') },
      { name: 'gamma.txt', mimeType: 'text/plain', buffer: Buffer.from('gamma') },
    ]);
    await page.waitForSelector('button[aria-label*="alpha.txt"]', { timeout: 3000 });

    // Remove first staged file -> focuses next sibling (beta.txt)
    await page.locator('button[aria-label*="alpha.txt"]').focus();
    await page.keyboard.press('Enter');
    await waitForRafs(page, 3);
    active = await getActiveSummary(page);
    assert.match(active?.ariaLabel || '', /beta\.txt/, 'Removing alpha.txt should focus beta.txt remove button');

    // Remove last staged file (gamma.txt) -> focuses previous sibling (beta.txt)
    await page.locator('button[aria-label*="gamma.txt"]').focus();
    await page.keyboard.press('Enter');
    await waitForRafs(page, 3);
    active = await getActiveSummary(page);
    assert.match(active?.ariaLabel || '', /beta\.txt/, 'Removing gamma.txt should focus beta.txt remove button');

    // Remove remaining staged file -> focuses composer textarea
    await page.keyboard.press('Enter');
    await waitForRafs(page, 3);
    active = await getActiveSummary(page);
    assert.equal(active?.tag, 'TEXTAREA', 'Removing last staged file must focus composer textarea');

    // Stage a file, start upload, cancel upload -> restores focus to composer textarea once re-enabled
    await fileInput.setInputFiles([
      { name: 'upload.txt', mimeType: 'text/plain', buffer: Buffer.from('upload-body') },
    ]);
    await page.locator('button[type="submit"]').click();
    const cancelUploadBtn = page.locator('button:has-text("Cancel")');
    await cancelUploadBtn.waitFor({ state: 'visible', timeout: 3000 });
    await cancelUploadBtn.focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => {
      const ta = document.querySelector('textarea');
      return Boolean(ta && !ta.disabled);
    }, { timeout: 3000 });
    await waitForRafs(page, 4);
    active = await getActiveSummary(page);
    assert.equal(active?.tag, 'TEXTAREA', 'Canceling upload must restore focus to composer textarea');

    // 2. Discard pending uploaded attachments -> restores focus to composer textarea
    await page.goto(`${baseUrl}/__focus-handoff-harness?view=chat&uploadMode=fail-send`, { waitUntil: 'networkidle' });
    await page.waitForSelector('textarea', { timeout: 10000 });
    await page.locator('input[type="file"]').setInputFiles([
      { name: 'retry.txt', mimeType: 'text/plain', buffer: Buffer.from('retry-body') },
    ]);
    await page.locator('button[type="submit"]').click();
    const discardBtn = page.locator('button:has-text("Discard")');
    await discardBtn.waitFor({ state: 'visible', timeout: 3000 });
    await discardBtn.focus();
    await page.keyboard.press('Enter');
    await waitForRafs(page, 4);
    active = await getActiveSummary(page);
    assert.equal(active?.tag, 'TEXTAREA', 'Discarding pending attachments must restore focus to composer textarea');

    console.log('  [PASS] PeerChat: staged removal, upload cancel, and pending discard focus handoff');
  } finally {
    await context.close();
  }
}

async function testJoinRoomNetworkError(browser, baseUrl) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    await page.route('**/api/office/redeem-code', async (route) => {
      await route.abort('failed');
    });

    await page.goto(`${baseUrl}/join`, { waitUntil: 'networkidle' });
    await page.waitForSelector('.digit-input', { timeout: 10000 });

    await page.locator('.digit-input').first().focus();
    await page.keyboard.type('123456');
    await page.locator('#join-submit').click();

    await page.waitForSelector('[data-testid="join-status"]', { timeout: 5000 });
    await page.waitForFunction(() => {
      const first = document.querySelector('.digit-input');
      return Boolean(first && !first.disabled);
    }, { timeout: 5000 });
    await waitForRafs(page, 4);

    const active = await page.evaluate(() => {
      const el = document.activeElement;
      return {
        isBody: el === document.body,
        dataIndex: el?.getAttribute?.('data-index') ?? null,
        isDigitInput: el?.classList?.contains('digit-input') ?? false,
      };
    });
    assert.equal(active.isBody, false, 'JoinRoomPage network error must not leave focus on document.body');
    assert.equal(active.isDigitInput, true, 'JoinRoomPage network error must focus a digit input');
    assert.equal(active.dataIndex, '0', 'JoinRoomPage network error must restore focus to first digit input');

    console.log('  [PASS] JoinRoomPage: network error restores focus to first digit input');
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
        name: 'focus-handoff-harness',
        configureServer(viteServer) {
          viteServer.middlewares.use(async (req, res, next) => {
            if (req.url && req.url.split('?')[0] === '/__focus-handoff-harness') {
              const transformed = await viteServer.transformIndexHtml(req.url, HARNESS_HTML);
              res.statusCode = 200;
              res.setHeader('Content-Type', 'text/html');
              res.end(transformed);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/@focus-handoff-harness') return '\0focus-handoff-harness';
          return null;
        },
        load(id) {
          if (id === '\0focus-handoff-harness') return HARNESS_ENTRY;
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

  const screenshotDir = process.env.FOCUS_SCREENSHOT_DIR || '';

  try {
    console.log('\nRunning focus handoff & menu button accessibility flow tests:');
    await testOnTheGoModal(browser, baseUrl, screenshotDir);
    await testRoomDirectoryCard(browser, baseUrl, screenshotDir);
    await testSystemAboutTabPanel(browser, baseUrl);
    await testNetworkTabPanel(browser, baseUrl);
    await testPeerChat(browser, baseUrl);
    await testJoinRoomNetworkError(browser, baseUrl);
    console.log('\nAll focus handoff and menu button flow tests passed.');
  } finally {
    await browser.close();
    await server.close();
  }
}

main().catch((err) => {
  console.error('focusHandoffFlows test failed:', err);
  process.exit(1);
});
