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
    <title>AirBridge Outbox Transitions Test Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@outbox-transitions-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { I18nProvider, loadLocaleCatalog } from '/src/i18n/index.ts';
import { useWebSocket } from '/src/hooks/useWebSocket.ts';
import { PeerChat } from '/src/components/PeerChat.tsx';
import { putOutboxMessage, clearOutboxMessages, clearChatHistory } from '/src/utils/historyStore.ts';
import { ROOM_BROADCAST_CHANNEL } from '/src/utils/chatChannels.ts';

window.__historyStore = {
  putOutboxMessage,
  clearAllHistory: async () => {
    await clearOutboxMessages();
    await clearChatHistory();
  },
};

function HookHarness() {
  const wsState = useWebSocket();
  useEffect(() => {
    window.__hook = wsState;
  }, [wsState]);
  return React.createElement(
    'div',
    { id: 'hook-ready', 'data-outbox-count': String(wsState.outboxMessages.length) },
    JSON.stringify(wsState.outboxMessages.map((m) => ({ id: m.id, status: m.status, text: m.text })))
  );
}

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

function PeerChatHarness() {
  const params = new URLSearchParams(window.location.search);
  const initialChannel = params.get('channel') || 'peer-offline';
  const [activeChannelId, setActiveChannelId] = useState(initialChannel);
  const [devices] = useState([
    { id: 'dev-host', name: 'MacBook Pro', os: 'macOS', connectedAt: Date.now() - 120000 },
    { id: 'peer-online', name: 'Pixel 8', os: 'Android', connectedAt: Date.now() - 60000 },
  ]);
  const [outboxMessages, setOutboxMessages] = useState([
    {
      id: 'q-online-1',
      text: 'Queued item while peer is online',
      from: 'MacBook Pro',
      fromId: 'dev-host',
      targetId: 'peer-online',
      targetName: 'Pixel 8',
      timestamp: Date.now() - 5000,
      status: 'queued',
    },
    {
      id: 'q-online-2',
      text: 'Rejected item while peer is online',
      from: 'MacBook Pro',
      fromId: 'dev-host',
      targetId: 'peer-online',
      targetName: 'Pixel 8',
      timestamp: Date.now() - 4000,
      status: 'rejected',
      errorReason: 'peer_offline',
    },
    {
      id: 'q-offline-1',
      text: 'Pending note for offline iPad',
      from: 'MacBook Pro',
      fromId: 'dev-host',
      targetId: 'peer-offline',
      targetName: 'iPad Air',
      timestamp: Date.now() - 3000,
      status: 'queued',
    },
  ]);
  const [retriedIds, setRetriedIds] = useState([]);

  useEffect(() => {
    window.__retriedIds = retriedIds;
  }, [retriedIds]);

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
      chatMessages: [
        {
          id: 'hist-1',
          from: 'iPad Air',
          fromId: 'peer-offline',
          targetId: 'dev-host',
          targetName: 'MacBook Pro',
          text: 'Earlier message from iPad Air',
          timestamp: Date.now() - 20000,
        },
      ],
      outboxMessages,
      onSendMessage: () => true,
      onQueueMessage: () => true,
      onUpdateOutboxMessage: () => true,
      onCancelOutboxMessage: (id) => {
        setOutboxMessages((prev) => prev.filter((item) => item.id !== id));
      },
      onRetryOutboxMessage: (id) => {
        setRetriedIds((prev) => [...prev, id]);
        return true;
      },
      onRingDevice: () => {},
      isHost: true,
      showToast: () => {},
      isMac: true,
      serverInfo: MOCK_SERVER_INFO,
      activeChannelId,
      onSelectChannel: setActiveChannelId,
      unreadByChannel: { [ROOM_BROADCAST_CHANNEL]: 0 },
    })
  );
}

async function boot() {
  await loadLocaleCatalog('en');
  const params = new URLSearchParams(window.location.search);
  const mode = params.get('mode') || 'hook';
  const rootEl = document.getElementById('root');

  if (mode === 'seed') {
    window.__seedReady = true;
    return;
  }

  createRoot(rootEl).render(
    React.createElement(
      LazyMotion,
      { features: domAnimation, strict: true },
      React.createElement(
        I18nProvider,
        null,
        mode === 'peerchat' ? React.createElement(PeerChatHarness) : React.createElement(HookHarness)
      )
    )
  );
}

void boot();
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

function getMockBrowserInitScript() {
  return () => {
    window.__wsSentMessages = [];
    window.__wsSendShouldThrow = false;
    window.__wsInstances = [];
    const isLockedMode = window.location.search.includes('locked=1');
    window.__mockInfo = {
      primaryIp: '192.168.1.42',
      port: 5050,
      httpsPort: 5443,
      mdnsActive: true,
      localHostname: 'airbridge.local',
      os: 'macOS',
      isMac: true,
      isWindows: false,
      isLinux: false,
      isHost: !isLockedMode,
      allIps: [{ address: '192.168.1.42', interface: 'en0', isWifi: true }],
      officeSecurity: isLockedMode
        ? { enabled: true, requireApproval: false, requiresAuth: true }
        : { enabled: false, requireApproval: false, requiresAuth: false },
      roomSettings: {
        roomName: 'Test Room',
        maxParticipants: 0,
        allowUploads: true,
        allowChat: true,
        allowClipboard: true,
      },
    };

    const origFetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.url;
      if (url.includes('/api/info')) {
        return new Response(JSON.stringify(window.__mockInfo), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/api/office/verify')) {
        return new Response(
          JSON.stringify({
            success: true,
            token: 'session-tok-1',
            deviceToken: 'dev-tok-1',
            downloadToken: 'dl-tok-1',
            pendingApproval: false,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/api/files')) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return origFetch(input, init);
    };

    class MockWebSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;

      constructor(url) {
        this.url = url;
        this.readyState = MockWebSocket.CONNECTING;
        this.onopen = null;
        this.onmessage = null;
        this.onclose = null;
        this.onerror = null;
        window.__wsInstances.push(this);
        window.__ws = this;
        queueMicrotask(() => {
          if (this.readyState === MockWebSocket.CONNECTING) {
            this.readyState = MockWebSocket.OPEN;
            if (typeof this.onopen === 'function') {
              this.onopen({ type: 'open' });
            }
          }
        });
      }

      send(raw) {
        if (window.__wsSendShouldThrow) {
          throw new Error('Simulated synchronous ws.send failure');
        }
        try {
          window.__wsSentMessages.push(JSON.parse(raw));
        } catch {
          window.__wsSentMessages.push({ raw });
        }
      }

      close() {
        this.readyState = MockWebSocket.CLOSED;
        if (typeof this.onclose === 'function') {
          this.onclose({ code: 1000, reason: 'closed' });
        }
      }
    }

    window.WebSocket = MockWebSocket;
    window.__wsEmit = (msg) => {
      if (window.__ws && typeof window.__ws.onmessage === 'function') {
        window.__ws.onmessage({ data: JSON.stringify(msg) });
      }
    };
  };
}

async function createHookPage(browser) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    reducedMotion: 'reduce',
    locale: 'en-US',
    serviceWorkers: 'block',
  });
  await context.addInitScript(getMockBrowserInitScript());
  const page = await context.newPage();
  return { context, page };
}

async function testHydrationFlushOnReload(browser, baseUrl) {
  console.log('1. Testing reload hydration updates outboxMessagesRef synchronously before flush...');
  const { context, page } = await createHookPage(browser);
  try {
    // Seed IndexedDB before mounting useWebSocket
    await page.goto(`${baseUrl}/outbox-transitions.html?mode=seed`);
    await page.waitForFunction(() => window.__seedReady === true, null, { timeout: 5000 });
    await page.evaluate(async () => {
      await window.__historyStore.clearAllHistory();
      await window.__historyStore.putOutboxMessage({
        id: 'hydrated-msg-1',
        text: 'Persisted before reload',
        from: 'MacBook',
        fromId: 'dev-me',
        targetId: 'peer-1',
        targetName: 'Pixel 8',
        timestamp: Date.now() - 1000,
        status: 'queued',
      });
    });

    // Navigate to hook harness (simulating app reload)
    await page.goto(`${baseUrl}/outbox-transitions.html?mode=hook`);
    await page.waitForSelector('#hook-ready', { timeout: 5000 });
    await page.waitForFunction(() => window.__ws && window.__ws.readyState === 1, null, { timeout: 5000 });

    // Deliver init with online peer-1
    await page.evaluate(() => {
      window.__wsEmit({
        type: 'init',
        clientId: 'dev-me',
        isHost: true,
        roomSettings: { allowChat: true, allowUploads: true, allowClipboard: true, roomName: 'Test', maxParticipants: 0 },
        officeSecurity: { enabled: false },
        devices: [
          { id: 'dev-me', name: 'MacBook', os: 'macOS', connectedAt: Date.now() },
          { id: 'peer-1', name: 'Pixel 8', os: 'Android', connectedAt: Date.now() },
        ],
        chatHistory: [],
        clipboardHistory: [],
      });
    });

    // Verify hydrated message flushed immediately via ws.send
    await page.waitForFunction(
      () => window.__wsSentMessages.some((m) => m.type === 'send_message' && m.payload?.id === 'hydrated-msg-1'),
      null,
      { timeout: 5000 }
    );
    const sent = await page.evaluate(() =>
      window.__wsSentMessages.find((m) => m.type === 'send_message' && m.payload?.id === 'hydrated-msg-1')
    );
    assert.equal(sent.payload.text, 'Persisted before reload');
    console.log('  [PASS] Hydration flushed persisted outbox item immediately');
  } finally {
    await context.close();
  }
}

async function testEditFlushAndSendErrorRollback(browser, baseUrl) {
  console.log('2. Testing edit flush for online peer and ws.send error rollback in flush & retry...');
  const { context, page } = await createHookPage(browser);
  try {
    await page.goto(`${baseUrl}/outbox-transitions.html?mode=seed`);
    await page.waitForFunction(() => window.__seedReady === true, null, { timeout: 5000 });
    await page.evaluate(() => window.__historyStore.clearAllHistory());

    await page.goto(`${baseUrl}/outbox-transitions.html?mode=hook`);
    await page.waitForSelector('#hook-ready', { timeout: 5000 });
    await page.waitForFunction(() => window.__ws && window.__ws.readyState === 1, null, { timeout: 5000 });

    // Start with peer-1 offline
    await page.evaluate(() => {
      window.__wsEmit({
        type: 'init',
        clientId: 'dev-me',
        isHost: true,
        roomSettings: { allowChat: true, allowUploads: true, allowClipboard: true, roomName: 'Test', maxParticipants: 0 },
        officeSecurity: { enabled: false },
        devices: [{ id: 'dev-me', name: 'MacBook', os: 'macOS', connectedAt: Date.now() }],
        chatHistory: [],
        clipboardHistory: [],
      });
    });

    // Queue a message while peer-1 is offline
    const queuedId = await page.evaluate(() => {
      window.__hook.queueChatMessage('Original offline message', 'peer-1', 'Pixel 8');
      return window.__hook.outboxMessages[0]?.id;
    });
    await page.waitForFunction(() => window.__hook.outboxMessages.length === 1, null, { timeout: 3000 });
    const msgId = queuedId || (await page.evaluate(() => window.__hook.outboxMessages[0].id));

    // 2a. Synchronous ws.send error during flushOutboxForDevices must revert status to 'queued'
    await page.evaluate(() => {
      window.__wsSendShouldThrow = true;
      window.__wsEmit({
        type: 'devices_update',
        devices: [
          { id: 'dev-me', name: 'MacBook', os: 'macOS', connectedAt: Date.now() },
          { id: 'peer-1', name: 'Pixel 8', os: 'Android', connectedAt: Date.now() },
        ],
      });
    });

    await page.waitForFunction(
      (id) => window.__hook.outboxMessages.find((m) => m.id === id)?.status === 'queued',
      msgId,
      { timeout: 3000 }
    );
    const statusAfterFlushThrow = await page.evaluate(
      (id) => window.__hook.outboxMessages.find((m) => m.id === id)?.status,
      msgId
    );
    assert.equal(statusAfterFlushThrow, 'queued', 'flushOutboxForDevices catch must revert status to queued');

    // 2b. Synchronous ws.send error during retryOutboxMessage must revert status to 'queued' and return false
    const retryResultWhenThrowing = await page.evaluate((id) => window.__hook.retryOutboxMessage(id), msgId);
    assert.equal(retryResultWhenThrowing, false, 'retryOutboxMessage must return false when ws.send throws');
    const statusAfterRetryThrow = await page.evaluate(
      (id) => window.__hook.outboxMessages.find((m) => m.id === id)?.status,
      msgId
    );
    assert.equal(statusAfterRetryThrow, 'queued', 'retryOutboxMessage catch must revert status to queued');

    // 2c. Editing a queued message while peer is online must flush immediately
    await page.evaluate((id) => {
      window.__wsSendShouldThrow = false;
      window.__wsSentMessages = [];
      window.__hook.updateOutboxMessage(id, 'Edited queued message');
    }, msgId);

    await page.waitForFunction(
      (id) =>
        window.__wsSentMessages.some(
          (m) => m.type === 'send_message' && m.payload?.id === id && m.payload?.text === 'Edited queued message'
        ),
      msgId,
      { timeout: 3000 }
    );

    // 2d. Simulate rejection, then edit rejected message while peer is still online -> must flush immediately
    await page.evaluate((id) => {
      window.__wsEmit({
        type: 'chat_message_rejected',
        id,
        reason: 'peer_offline',
      });
    }, msgId);

    await page.waitForFunction(
      (id) => window.__hook.outboxMessages.find((m) => m.id === id)?.status === 'rejected',
      msgId,
      { timeout: 3000 }
    );

    await page.evaluate((id) => {
      window.__wsSentMessages = [];
      window.__hook.updateOutboxMessage(id, 'Edited rejected message');
    }, msgId);

    await page.waitForFunction(
      (id) =>
        window.__wsSentMessages.some(
          (m) => m.type === 'send_message' && m.payload?.id === id && m.payload?.text === 'Edited rejected message'
        ),
      msgId,
      { timeout: 3000 }
    );

    console.log('  [PASS] Edit flush and ws.send rollback in flushOutboxForDevices & retryOutboxMessage');
  } finally {
    await context.close();
  }
}

async function testOfficeUnlockAndAllowChatFlush(browser, baseUrl) {
  console.log('3. Testing outbox flush on Office PIN unlock and room_settings_updated(allowChat: true)...');
  const { context, page } = await createHookPage(browser);
  try {
    // 3a. Office PIN unlock flush
    await page.goto(`${baseUrl}/outbox-transitions.html?mode=seed`);
    await page.waitForFunction(() => window.__seedReady === true, null, { timeout: 5000 });
    await page.evaluate(async () => {
      await window.__historyStore.clearAllHistory();
      await window.__historyStore.putOutboxMessage({
        id: 'unlock-msg-1',
        text: 'Queued while locked',
        from: 'Pixel Client',
        fromId: 'dev-client',
        targetId: 'peer-host',
        targetName: 'MacBook',
        timestamp: Date.now() - 1000,
        status: 'queued',
      });
    });

    await page.goto(`${baseUrl}/outbox-transitions.html?mode=hook&locked=1`);
    await page.waitForSelector('#hook-ready', { timeout: 5000 });
    await page.waitForFunction(() => window.__ws && window.__ws.readyState === 1, null, { timeout: 5000 });

    // Lock the office workspace first, wait for lock state, then populate live devices
    await page.evaluate(() => {
      window.__wsEmit({ type: 'auth_required', officeSecurity: true });
    });
    await page.waitForFunction(() => window.__hook.isOfficeLocked === true, null, { timeout: 3000 });
    await page.evaluate(() => {
      window.__wsEmit({
        type: 'devices_update',
        devices: [
          { id: 'dev-client', name: 'Pixel Client', os: 'Android', connectedAt: Date.now() },
          { id: 'peer-host', name: 'MacBook', os: 'macOS', connectedAt: Date.now() },
        ],
      });
    });
    // Ensure message was NOT sent while locked
    const sentWhileLocked = await page.evaluate(() =>
      window.__wsSentMessages.some((m) => m.type === 'send_message' && m.payload?.id === 'unlock-msg-1')
    );
    assert.equal(sentWhileLocked, false, 'Outbox must not flush while isOfficeLocked is true');

    // Unlock via verifyAndSetOfficePin
    await page.evaluate(async () => {
      await window.__hook.verifyAndSetOfficePin('1234');
    });

    await page.waitForFunction(
      () => window.__wsSentMessages.some((m) => m.type === 'send_message' && m.payload?.id === 'unlock-msg-1'),
      null,
      { timeout: 5000 }
    );
    console.log('  [PASS] Office PIN unlock flushed queued outbox item');

    // 3b. room_settings_updated enabling allowChat for non-host
    await page.goto(`${baseUrl}/outbox-transitions.html?mode=seed`);
    await page.waitForFunction(() => window.__seedReady === true, null, { timeout: 5000 });
    await page.evaluate(async () => {
      await window.__historyStore.clearAllHistory();
      await window.__historyStore.putOutboxMessage({
        id: 'allowchat-msg-1',
        text: 'Queued while chat disabled',
        from: 'Pixel Client',
        fromId: 'dev-client',
        targetId: 'peer-host',
        targetName: 'MacBook',
        timestamp: Date.now() - 1000,
        status: 'queued',
      });
    });

    await page.goto(`${baseUrl}/outbox-transitions.html?mode=hook`);
    await page.waitForSelector('#hook-ready', { timeout: 5000 });
    await page.waitForFunction(() => window.__ws && window.__ws.readyState === 1, null, { timeout: 5000 });

    await page.evaluate(() => {
      window.__wsEmit({
        type: 'init',
        clientId: 'dev-client',
        isHost: false,
        roomSettings: { allowChat: false, allowUploads: true, allowClipboard: true, roomName: 'Test', maxParticipants: 0 },
        officeSecurity: { enabled: false },
        devices: [
          { id: 'dev-client', name: 'Pixel Client', os: 'Android', connectedAt: Date.now() },
          { id: 'peer-host', name: 'MacBook', os: 'macOS', connectedAt: Date.now() },
        ],
        chatHistory: [],
        clipboardHistory: [],
      });
    });

    await page.waitForFunction(() => window.__hook.outboxMessages.length === 1, null, { timeout: 3000 });
    const sentWhileDisabled = await page.evaluate(() =>
      window.__wsSentMessages.some((m) => m.type === 'send_message' && m.payload?.id === 'allowchat-msg-1')
    );
    assert.equal(sentWhileDisabled, false, 'Outbox must not flush for non-host while allowChat is false');

    // Host enables allowChat via room_settings_updated
    await page.evaluate(() => {
      window.__wsEmit({
        type: 'room_settings_updated',
        roomSettings: { allowChat: true, allowUploads: true, allowClipboard: true, roomName: 'Test', maxParticipants: 0 },
      });
    });

    await page.waitForFunction(
      () => window.__wsSentMessages.some((m) => m.type === 'send_message' && m.payload?.id === 'allowchat-msg-1'),
      null,
      { timeout: 5000 }
    );
    console.log('  [PASS] room_settings_updated(allowChat: true) flushed queued outbox item');
  } finally {
    await context.close();
  }
}

async function testPeerChatRetryAndDismissBlocking(browser, baseUrl) {
  console.log('4. Testing PeerChat Retry on queued/rejected items and offline tab dismissal blocking...');
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    reducedMotion: 'reduce',
    locale: 'en-US',
    serviceWorkers: 'block',
  });
  try {
    const page = await context.newPage();

    // 4a. Check offline peer tab with queued message cannot be dismissed until canceled
    await page.goto(`${baseUrl}/outbox-transitions.html?mode=peerchat&channel=peer-offline`);
    await page.waitForSelector('[role="tablist"]', { timeout: 5000 });

    const blockedTooltip = 'Cancel queued messages before dismissing this tab';
    const headerDismissBtn = page.getByRole('button', { name: blockedTooltip });
    assert.equal(await headerDismissBtn.count(), 1, 'Blocked header dismiss button must have accessible blocked label');
    assert.equal(await headerDismissBtn.isDisabled(), true, 'Header dismiss button must be disabled when queuedCount > 0');
    assert.equal(await headerDismissBtn.getAttribute('title'), blockedTooltip);

    // Tab close icon inside offline tab must have blocked tooltip and refuse click
    const tabCloseIcon = page.locator(`[role="tab"] span[title="${blockedTooltip}"]`);
    assert.equal(await tabCloseIcon.count(), 1, 'Offline tab close icon must show blocked tooltip');
    await tabCloseIcon.click({ force: true });
    assert.equal(await page.locator('[role="tab"]').count(), 3, 'Clicking blocked tab close icon must not dismiss tab');

    // Pressing Delete on offline tab must not dismiss it
    const offlineTab = page.locator('[role="tab"]').nth(2);
    await offlineTab.focus();
    await page.keyboard.press('Delete');
    assert.equal(await page.locator('[role="tab"]').count(), 3, 'Pressing Delete on queued offline tab must not dismiss tab');

    if (process.env.OUTBOX_SCREENSHOT_DIR) {
      fs.mkdirSync(process.env.OUTBOX_SCREENSHOT_DIR, { recursive: true });
      await page.screenshot({ path: path.join(process.env.OUTBOX_SCREENSHOT_DIR, 'peerchat-dismiss-blocked.png') });
    }

    // Cancel the queued message -> dismiss button becomes enabled and works
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    const enabledDismissBtn = page.getByRole('button', { name: 'Dismiss iPad Air channel' });
    await enabledDismissBtn.waitFor({ state: 'visible', timeout: 3000 });
    assert.equal(await enabledDismissBtn.isDisabled(), false, 'Header dismiss button must enable after canceling queued items');
    await enabledDismissBtn.click();
    assert.equal(await page.locator('[role="tab"]').count(), 2, 'Offline tab must dismiss once queued items are canceled');

    // 4b. Switch to online peer (Pixel 8) and verify Retry renders for BOTH queued and rejected items
    await page.getByRole('tab', { name: 'Pixel 8' }).click();
    const retryButtons = page.getByRole('button', { name: 'Retry' });
    assert.equal(await retryButtons.count(), 2, 'PeerChat must render Retry for both queued and rejected items when peer is online');

    if (process.env.OUTBOX_SCREENSHOT_DIR) {
      await page.screenshot({ path: path.join(process.env.OUTBOX_SCREENSHOT_DIR, 'peerchat-queued-retry.png') });
    }

    await retryButtons.nth(0).click();
    await retryButtons.nth(1).click();
    const retriedIds = await page.evaluate(() => window.__retriedIds);
    assert.deepEqual(retriedIds, ['q-online-1', 'q-online-2']);

    console.log('  [PASS] PeerChat Retry visibility and offline tab dismissal blocking');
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
        name: 'airbridge-outbox-transitions-harness',
        configureServer(devServer) {
          devServer.middlewares.use(async (req, res, next) => {
            if (req.url && req.url.split('?')[0] === '/outbox-transitions.html') {
              const transformed = await devServer.transformIndexHtml(req.url, HARNESS_HTML);
              res.setHeader('Content-Type', 'text/html');
              res.end(transformed);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/@outbox-transitions-harness') return '\0outbox-transitions-harness';
          return null;
        },
        load(id) {
          if (id === '\0outbox-transitions-harness') return HARNESS_ENTRY;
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
    await testHydrationFlushOnReload(browser, baseUrl);
    await testEditFlushAndSendErrorRollback(browser, baseUrl);
    await testOfficeUnlockAndAllowChatFlush(browser, baseUrl);
    await testPeerChatRetryAndDismissBlocking(browser, baseUrl);
  } finally {
    await browser.close();
    await server.close();
  }

  console.log('\nAll outbox transition and tab dismissal tests passed.');
}

main().catch((err) => {
  console.error('Outbox transition test failed:', err);
  process.exit(1);
});
