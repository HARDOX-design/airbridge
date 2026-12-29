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
<html lang="en" class="dark">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>AirBridge Destructive Guards &amp; Undo Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@destructive-guards-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { ConfirmModal } from '/src/components/ConfirmModal.tsx';
import { UniversalClipboard } from '/src/components/UniversalClipboard.tsx';
import { PeerChat } from '/src/components/PeerChat.tsx';
import { RoomDirectoryCard } from '/src/components/RoomDirectoryCard.tsx';
import { Header } from '/src/components/Header.tsx';
import { LiveAnnouncerProvider } from '/src/components/LiveAnnouncer.tsx';

const INITIAL_CLIPS = [
  {
    id: 'clip-inv-1',
    kind: 'text',
    text: 'Invoice INV-2025-0418 — Client: Northstar Studio | Amount: $2,450.00 | Due: May 15, 2025',
    from: 'MacBook Pro',
    timestamp: Date.now() - 120_000,
    pinned: false,
  },
  {
    id: 'clip-inv-2',
    kind: 'text',
    text: 'https://billing.acme.io/invoices/inv_9f83k201a/download?format=pdf',
    from: 'iPhone 16 Pro',
    timestamp: Date.now() - 1_080_000,
    pinned: false,
  },
  {
    id: 'clip-inv-3',
    kind: 'text',
    text: 'Please remit payment for invoice #4092 via ACH routing 021000021. Reference: Q2 Design Retainer.',
    from: 'MacBook Pro',
    timestamp: Date.now() - 3_600_000,
    pinned: false,
  },
  {
    id: 'clip-inv-pinned',
    kind: 'text',
    text: 'Pinned invoice template — do not delete',
    from: 'MacBook Pro',
    timestamp: Date.now() - 7_200_000,
    pinned: true,
  },
  {
    id: 'clip-other-1',
    kind: 'text',
    text: 'Weekly team standup notes — unrelated to search',
    from: 'Pixel 9 Pro',
    timestamp: Date.now() - 900_000,
    pinned: false,
  },
];

const INITIAL_CHAT = [
  {
    id: 'msg-broadcast-1',
    text: 'Design review starts in 5 minutes',
    from: 'MacBook Pro',
    fromId: 'dev-host',
    timestamp: Date.now() - 60_000,
  },
  {
    id: 'msg-dm-1',
    text: 'Private DM that must stay intact',
    from: 'Pixel 9 Pro',
    fromId: 'dev-pixel',
    targetId: 'dev-host',
    timestamp: Date.now() - 30_000,
  },
];

const INITIAL_DIRECTORY = [
  {
    deviceId: 'dev-server-1',
    roomAlias: 'Studio Pixel',
    isPinned: false,
    lastKnownName: 'Pixel 9 Pro',
    os: 'Android',
    lastSeenAt: Date.now() - 60_000,
    isOnline: false,
    battery: null,
  },
];

const INITIAL_PREFS = {
  'dev-local-ipad': {
    deviceId: 'dev-local-ipad',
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
  { id: 'dev-pixel', name: 'Pixel 9 Pro', os: 'Android', isOnline: true },
];

function HarnessApp() {
  const view = new URLSearchParams(window.location.search).get('view') || 'clipboard';
  const [clips, setClips] = useState(INITIAL_CLIPS);
  const [chatMessages, setChatMessages] = useState(INITIAL_CHAT);
  const [directory, setDirectory] = useState(INITIAL_DIRECTORY);
  const [pendingRemovals, setPendingRemovals] = useState([]);
  const [peerPreferences, setPeerPreferences] = useState(INITIAL_PREFS);
  const [activeToast, setActiveToast] = useState(null);
  const [batchDeleteCalls, setBatchDeleteCalls] = useState([]);
  const [singleDeleteCalls, setSingleDeleteCalls] = useState([]);

  // Async ConfirmModal test controls
  const [asyncModalOpen, setAsyncModalOpen] = useState(false);
  const [asyncMode, setAsyncMode] = useState('reject');

  const showToast = (message, type = 'info', options) => {
    setActiveToast({
      id: Date.now(),
      message,
      type,
      ...(options?.actionLabel ? { actionLabel: options.actionLabel } : {}),
      ...(options?.onAction
        ? {
            onAction: () => {
              setActiveToast(null);
              options.onAction();
            },
          }
        : {}),
    });
  };

  window.__setToastForScreenshot = (msg) => {
    showToast(msg, 'info', { actionLabel: 'Undo', onAction: () => {} });
  };
  window.__setAsyncMode = (mode) => setAsyncMode(mode);
  window.__getClipIds = () => clips.map((c) => c.id);
  window.__getChatIds = () => chatMessages.map((m) => m.id);
  window.__getClipboardDeleteStats = () => ({ batchDeleteCalls, singleDeleteCalls });

  return React.createElement(
    LiveAnnouncerProvider,
    null,
    React.createElement(
      'div',
      {
        className: 'min-h-screen',
        style: { background: 'var(--bg)', color: 'var(--text-primary)' },
      },
      React.createElement(Header, {
        isConnected: true,
        devices: MOCK_DEVICES,
        myDeviceId: 'dev-host',
        deviceName: 'MacBook Pro',
        serverInfo: { isHost: true, platform: 'darwin', hostname: 'MacBook Pro' },
        officeSecurityEnabled: false,
        officePin: null,
        roomSettings: { roomName: 'AirBridge Room', memberLimit: 5, allowUploads: true, allowClipboard: true, allowChat: true },
        uiPrefs: { accentColor: 'blue', confettiEnabled: false, soundEnabled: false, compactStage: false, language: 'en', desktopNotificationsEnabled: false, autoClearCompletedTransfers: false },
        onUpdateUiPrefs: () => {},
        onUpdateRoomSettings: async () => true,
        theme: 'dark',
        activeTab: view === 'chat' ? 'chat' : view === 'directory' ? 'files' : 'clipboard',
        onTabChange: () => {},
        activeToast,
        onToggleTheme: () => {},
        onOpenQR: () => {},
        onUpdateName: () => {},
        onRingDevice: () => {},
        onPingMac: () => {},
      }),
      React.createElement(
        'main',
        { className: 'max-w-4xl mx-auto px-6 pb-16 space-y-6', style: { paddingTop: '112px' } },
        view === 'clipboard' &&
          React.createElement(UniversalClipboard, {
            items: clips,
            onSendClipboard: () => true,
            onDeleteClipboardItem: async (id) => {
              setSingleDeleteCalls((prev) => [...prev, id]);
              await new Promise((r) => setTimeout(r, 25));
              setClips((prev) => prev.filter((item) => item.id !== id));
              return true;
            },
            onDeleteClipboardItems: async (ids) => {
              setBatchDeleteCalls((prev) => [...prev, [...ids]]);
              await new Promise((r) => setTimeout(r, 25));
              const idSet = new Set(ids);
              setClips((prev) => prev.filter((item) => !idSet.has(item.id)));
              return { deletedIds: [...ids], failedIds: [] };
            },
            onClearClipboard: async () => {
              setClips((prev) => prev.filter((item) => item.pinned));
              return true;
            },
            myDeviceId: 'dev-host',
            isMac: true,
            isHost: true,
            showToast,
          }),
        view === 'chat' &&
          React.createElement(PeerChat, {
            devices: MOCK_DEVICES,
            myDeviceId: 'dev-host',
            deviceName: 'MacBook Pro',
            chatMessages,
            onSendMessage: () => true,
            onClearChat: async () => {
              await new Promise((r) => setTimeout(r, 40));
              setChatMessages((prev) => prev.filter((m) => Boolean(m.targetId)));
              return true;
            },
            onRingDevice: () => {},
            isHost: true,
            showToast,
            isMac: true,
          }),
        view === 'directory' &&
          React.createElement(RoomDirectoryCard, {
            entries: directory,
            isHost: true,
            myDeviceId: 'dev-host',
            isConnected: true,
            pendingRemovals,
            peerPreferences,
            onRemoveEntry: async (deviceId) => {
              const target = directory.find((d) => d.deviceId === deviceId);
              if (target) {
                setDirectory((prev) => prev.filter((d) => d.deviceId !== deviceId));
                setPendingRemovals((prev) => [...prev, target]);
                showToast('Removed ' + (target.roomAlias || target.lastKnownName) + ' from room directory', 'info', {
                  actionLabel: 'Undo',
                  durationMs: 5000,
                  onAction: () => {
                    setPendingRemovals((prev) => prev.filter((d) => d.deviceId !== deviceId));
                    setDirectory((prev) => [...prev, target]);
                  },
                });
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
        view === 'async-modal' &&
          React.createElement(
            'div',
            { className: 'p-6 rounded-2xl border', style: { borderColor: 'var(--border)' } },
            React.createElement(
              'button',
              {
                id: 'open-async-modal',
                type: 'button',
                onClick: () => setAsyncModalOpen(true),
                className: 'ab-btn ab-btn-primary px-4 h-9 text-xs',
              },
              'Delete 3 Selected Items'
            ),
            React.createElement(ConfirmModal, {
              isOpen: asyncModalOpen,
              title: 'Delete 3 Items?',
              message: 'Permanently delete 3 selected item(s) from AirBridge storage?',
              itemName: '3 selected items',
              itemType: 'file',
              confirmLabel: 'Delete 3',
              pendingLabel: 'Deleting...',
              onConfirm: async () => {
                await new Promise((r) => setTimeout(r, 150));
                if (asyncMode === 'reject') {
                  throw new Error('Permission denied: file is locked by another process');
                }
                if (asyncMode === 'false') {
                  return false;
                }
                return true;
              },
              onClose: () => setAsyncModalOpen(false),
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
        name: 'destructive-guards-harness',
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
          if (id === '/@destructive-guards-harness') return '\0destructive-guards-harness';
          return null;
        },
        load(id) {
          if (id === '\0destructive-guards-harness') return HARNESS_ENTRY;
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
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();

  try {
    // 1. Async ConfirmModal: pending lock, error banner on failure, focus restoration on success
    console.log('1. Verifying async ConfirmModal pending lock, error banner, and focus restoration...');
    await page.goto(`${baseUrl}?view=async-modal`, { waitUntil: 'networkidle' });
    const triggerBtn = page.locator('#open-async-modal');
    await triggerBtn.focus();
    await triggerBtn.click();

    const dialog = page.getByRole('alertdialog');
    await dialog.waitFor({ state: 'visible' });

    // Click Delete 3 while asyncMode === 'reject'
    await dialog.getByRole('button', { name: 'Delete 3' }).click();

    // While pending: button shows Deleting..., Cancel disabled, Escape does NOT close dialog
    await dialog.getByRole('button', { name: 'Deleting...' }).waitFor({ state: 'visible' });
    assert.equal(await dialog.getByRole('button', { name: 'Cancel' }).isDisabled(), true);
    await page.keyboard.press('Escape');
    assert.equal(await dialog.isVisible(), true);

    // After rejection: dialog stays open and displays role="alert" error banner
    const errorAlert = dialog.getByRole('alert');
    await errorAlert.waitFor({ state: 'visible' });
    const alertText = await errorAlert.textContent();
    assert.match(alertText || '', /Permission denied: file is locked/);

    if (captureScreenshots) {
      await page.screenshot({ path: '/tmp/verify-confirm-modal-error.png' });
    }

    // Switch to resolve true -> dialog closes and restores focus to trigger button
    await page.evaluate(() => window.__setAsyncMode('resolve'));
    await dialog.getByRole('button', { name: 'Delete 3' }).click();
    await dialog.waitFor({ state: 'hidden' });
    const focusedId = await page.evaluate(() => document.activeElement?.id || null);
    assert.equal(focusedId, 'open-async-modal');
    console.log('  [PASS] Async ConfirmModal pending lock, error banner, and focus restoration');

    // 2. PeerChat broadcast-only scope copy
    console.log('2. Verifying PeerChat broadcast-only scope copy...');
    await page.goto(`${baseUrl}?view=chat`, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'Clear Room Broadcast history?' }).click();
    const chatDialog = page.getByRole('alertdialog');
    await chatDialog.waitFor({ state: 'visible' });
    const chatDialogText = await chatDialog.textContent();
    assert.match(chatDialogText || '', /Clear Room Broadcast history\?/);
    assert.match(chatDialogText || '', /Private direct messages stay intact/);

    if (captureScreenshots) {
      await page.screenshot({ path: '/tmp/verify-peerchat-broadcast-modal.png' });
    }

    await chatDialog.getByRole('button', { name: 'Clear Broadcast' }).click();
    await chatDialog.waitFor({ state: 'hidden' });
    const remainingChatIds = await page.evaluate(() => window.__getChatIds());
    assert.deepEqual(remainingChatIds, ['msg-dm-1']);
    console.log('  [PASS] PeerChat broadcast-only scope copy and async clear');

    // 3. UniversalClipboard filtered Clear Matching
    console.log('3. Verifying UniversalClipboard filtered Clear Matching...');
    await page.goto(`${baseUrl}?view=clipboard`, { waitUntil: 'networkidle' });
    const searchInput = page.getByLabel('Search clipboard history');
    await searchInput.fill('invoice');

    const clearMatchingBtn = page.getByRole('button', { name: 'Clear Matching' });
    await clearMatchingBtn.waitFor({ state: 'visible' });
    await clearMatchingBtn.click();

    const clipDialog = page.getByRole('alertdialog');
    await clipDialog.waitFor({ state: 'visible' });
    const clipDialogText = await clipDialog.textContent();
    assert.match(clipDialogText || '', /Clear 3 matching clips\?/);
    assert.match(clipDialogText || '', /Only the 3 unpinned clips matching "invoice" will be deleted/);
    assert.match(clipDialogText || '', /3 matching unpinned clips/);

    if (captureScreenshots) {
      await page.evaluate(() => window.__setToastForScreenshot('Removed iPad Pro from saved favorites'));
      await page.waitForTimeout(150);
      await page.screenshot({ path: '/tmp/verify-clipboard-clear-matching.png' });
    }

    await clipDialog.getByRole('button', { name: 'Clear 3 matching' }).click();
    await clipDialog.waitFor({ state: 'hidden' });
    const remainingClipIds = await page.evaluate(() => window.__getClipIds());
    assert.deepEqual(remainingClipIds.sort(), ['clip-inv-pinned', 'clip-other-1']);
    const deleteStats = await page.evaluate(() => window.__getClipboardDeleteStats());
    assert.equal(deleteStats.batchDeleteCalls.length, 1);
    assert.deepEqual([...deleteStats.batchDeleteCalls[0]].sort(), ['clip-inv-1', 'clip-inv-2', 'clip-inv-3']);
    assert.equal(deleteStats.singleDeleteCalls.length, 0);
    console.log('  [PASS] UniversalClipboard Clear Matching deleted 3 matching unpinned clips in a single batch call');

    // 4 & 5. RoomDirectoryCard: no inline undo strip on server removal + 5s global undo toast for local-only offline favorite
    console.log('4. Verifying RoomDirectoryCard global undo toast (no inline strip) & local favorite undo...');
    await page.goto(`${baseUrl}?view=directory`, { waitUntil: 'networkidle' });

    // Remove server-backed device via More menu -> no inline pending removals region rendered
    await page.getByRole('button', { name: 'More options for Studio Pixel' }).click();
    await page.getByRole('menuitem', { name: 'Remove from room' }).click();
    assert.equal(await page.locator('[aria-label*="Pending removals"]').count(), 0);
    await page.getByRole('button', { name: 'Undo' }).waitFor({ state: 'visible' });
    await page.getByRole('button', { name: 'Undo' }).click();
    await page.getByText('Studio Pixel', { exact: true }).waitFor({ state: 'visible' });

    // Unfavorite local-only offline device (iPad Pro) -> disappears & global toast Undo restores it
    await page.getByText('iPad Pro', { exact: true }).waitFor({ state: 'visible' });
    await page.getByRole('button', { name: 'Remove iPad Pro from favorites' }).click();
    assert.equal(await page.getByText('iPad Pro', { exact: true }).count(), 0);
    await page.getByText('Removed iPad Pro from saved favorites').waitFor({ state: 'visible' });

    if (captureScreenshots) {
      await page.waitForTimeout(300);
      await page.screenshot({ path: '/tmp/verify-room-directory-favorite-undo.png' });
    }

    await page.getByRole('button', { name: 'Undo' }).click();
    await page.getByText('iPad Pro', { exact: true }).waitFor({ state: 'visible' });
    console.log('  [PASS] RoomDirectoryCard server removal & local favorite undo toast');

    console.log('\nAll destructive guard and centralized undo toast E2E tests passed.');
  } finally {
    await browser.close();
    await server.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
