import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');

const MIN_TARGET_PX = 24;

const VIEWPORTS = [
  { name: 'desktop', width: 1280, height: 800, hasTouch: false },
  { name: 'mobile', width: 390, height: 844, hasTouch: true },
];

const HARNESS_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>AirBridge Target Size Audit Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@target-size-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { I18nProvider } from '/src/i18n/index.ts';
import { OfficeSecuritySettingsModal } from '/src/components/OfficeSecuritySettingsModal.tsx';
import { Header } from '/src/components/Header.tsx';
import { PeerChat } from '/src/components/PeerChat.tsx';
import { TransferTray } from '/src/components/TransferTray.tsx';
import { ShareLinkModal } from '/src/components/ShareLinkModal.tsx';
import { FirstRunPairingStage } from '/src/components/FirstRunPairingStage.tsx';
import { ShareDownloadPage } from '/src/components/ShareDownloadPage.tsx';
import { NetworkTroubleshooterModal } from '/src/components/NetworkTroubleshooterModal.tsx';
import { RoomDirectoryCard } from '/src/components/RoomDirectoryCard.tsx';
import { TransferManagerContext } from '/src/hooks/useTransferManager.ts';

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
  allIps: [
    { address: '192.168.1.42', interface: 'en0', isWifi: true },
    { address: '172.17.0.1', interface: 'docker0', isWifi: false },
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

const MOCK_DEVICES = [
  {
    id: 'dev-host',
    name: 'MacBook Pro Host',
    os: 'macOS',
    connectedAt: Date.now() - 60000,
    battery: { level: 92, charging: true },
  },
  {
    id: 'dev-peer',
    name: 'Pixel 9 Pro',
    os: 'Android',
    connectedAt: Date.now() - 30000,
    battery: { level: 74, charging: false },
  },
];

const MOCK_ROOM_SETTINGS = {
  roomName: 'AirBridge Room',
  maxParticipants: 0,
  allowUploads: true,
  allowChat: true,
  allowClipboard: true,
};

const MOCK_UI_PREFS = {
  accentColor: 'blue',
  confettiEnabled: false,
  soundEnabled: false,
  compactStage: false,
  language: 'en',
  desktopNotificationsEnabled: false,
  autoClearCompletedTransfers: false,
};

const MOCK_CHAT_MESSAGES = [
  {
    id: 'msg-url-1',
    from: 'Pixel 9 Pro',
    senderId: 'dev-peer',
    text: 'Check out the latest build notes at https://airbridge.local:5443/docs/release-notes before testing.',
    timestamp: Date.now() - 12000,
  },
];

const MOCK_TRANSFER_SNAPSHOT = {
  jobs: [
    {
      id: 'job-failed-batch',
      kind: 'upload',
      label: 'Design Assets (2 files)',
      status: 'partial',
      percent: 50,
      totalFiles: 2,
      uploadedCount: 1,
      failedCount: 1,
      skippedCount: 0,
      loadedBytes: 1048576,
      totalBytes: 2097152,
      canRetry: true,
      createdAt: Date.now() - 15000,
      updatedAt: Date.now() - 2000,
      files: [
        {
          fileKey: 'file-ok',
          name: 'mockup-overview.png',
          relativePath: 'mockup-overview.png',
          size: 1048576,
          status: 'completed',
          percent: 100,
          loadedBytes: 1048576,
          canRetry: false,
        },
        {
          fileKey: 'file-failed',
          name: 'quarterly-presentation.pdf',
          relativePath: 'quarterly-presentation.pdf',
          size: 1048576,
          status: 'failed',
          percent: 42,
          loadedBytes: 440401,
          error: 'Connection interrupted during chunk upload',
          canRetry: true,
        },
      ],
    },
  ],
  activeCount: 0,
  queuedCount: 0,
  completedCount: 0,
  failedCount: 1,
  isTransferring: false,
  primaryActiveJob: null,
  overallPercent: 50,
  hasClearableJobs: false,
};

const MOCK_TRANSFER_CONTEXT = {
  ...MOCK_TRANSFER_SNAPSHOT,
  enqueueUpload: () => 'noop',
  enqueueDownload: () => 'noop',
  enqueueBatchZipDownload: () => 'noop',
  recordCompletedDownload: () => 'noop',
  pauseTransfer: () => {},
  resumeTransfer: () => {},
  cancelTransfer: () => {},
  retryTransfer: () => {},
  retryTransferFile: () => {},
  skipTransferFile: () => {},
  redownloadTransfer: () => {},
  dismissTransfer: () => {},
  clearCompleted: () => {},
  setCallbacks: () => {},
  getActiveDownloadForKey: () => undefined,
};

const MOCK_SHARE_TARGET = {
  relPath: 'quarterly-presentation.pdf',
  name: 'quarterly-presentation.pdf',
  size: 2097152,
  isDirectory: false,
};

const MOCK_OFFLINE_CHAT_MESSAGES = [
  {
    id: 'msg-offline-1',
    from: 'iPad Air',
    fromId: 'dev-offline',
    targetId: 'dev-host',
    targetName: 'MacBook Pro Host',
    text: 'Ping me when the build finishes.',
    timestamp: Date.now() - 45000,
  },
  {
    id: 'msg-peer-1',
    from: 'Pixel 9 Pro',
    fromId: 'dev-peer',
    targetId: 'dev-host',
    targetName: 'MacBook Pro Host',
    text: 'Ready for the updated deck.',
    timestamp: Date.now() - 20000,
  },
];

const MOCK_OUTBOX_MESSAGES = [
  {
    id: 'outbox-1',
    text: 'Uploading the final design deck now.',
    from: 'MacBook Pro Host',
    fromId: 'dev-host',
    targetId: 'dev-peer',
    targetName: 'Pixel 9 Pro',
    timestamp: Date.now() - 5000,
    status: 'rejected',
    errorReason: 'Peer briefly disconnected',
  },
];

const MOCK_ROOM_DIRECTORY_ENTRIES = [
  {
    deviceId: 'dev-peer',
    roomAlias: 'Pixel 9 Pro',
    isPinned: true,
    lastKnownName: 'Pixel 9 Pro',
    os: 'Android',
    lastSeenAt: Date.now() - 5000,
    isOnline: true,
    battery: { level: 74, charging: false },
  },
  {
    deviceId: 'dev-offline',
    roomAlias: null,
    isPinned: false,
    lastKnownName: 'iPad Air',
    os: 'iOS',
    lastSeenAt: Date.now() - 120000,
    isOnline: false,
    battery: null,
  },
];

function TargetSizeHarness() {
  const params = new URLSearchParams(window.location.search);
  const view = params.get('view') || 'security';
  const savedTheme = localStorage.getItem('airbridge_theme');
  document.documentElement.classList.toggle('dark', savedTheme === 'dark');

  let content = null;

  if (view === 'security' || view === 'security-network') {
    content = React.createElement(
      'main',
      { className: 'min-h-screen p-4', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
      React.createElement(OfficeSecuritySettingsModal, {
        isOpen: true,
        onClose: () => {},
        officeSecurityEnabled: true,
        officePin: '1234',
        serverUrl: '',
        serverInfo: MOCK_SERVER_INFO,
        roomSettings: MOCK_ROOM_SETTINGS,
        onConfigureSecurity: async () => true,
        showToast: () => {},
      })
    );
  } else if (view === 'header' || view === 'header-qr-error' || view === 'header-toast') {
    content = React.createElement(
      'main',
      { className: 'min-h-screen', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
      React.createElement(Header, {
        isConnected: true,
        connectionState: 'connected',
        devices: [MOCK_DEVICES[0]],
        myDeviceId: 'dev-host',
        serverInfo: MOCK_SERVER_INFO,
        deviceName: 'MacBook Pro Host',
        officeSecurityEnabled: true,
        officePin: '1234',
        roomSettings: MOCK_ROOM_SETTINGS,
        uiPrefs: MOCK_UI_PREFS,
        onUpdateUiPrefs: () => {},
        onUpdateRoomSettings: async () => true,
        theme: savedTheme === 'dark' ? 'dark' : 'light',
        activeTab: 'files',
        onTabChange: () => {},
        activeToast:
          view === 'header-toast'
            ? {
                message: 'File deleted from vault',
                type: 'info',
                actionLabel: 'Undo',
                onAction: () => {},
              }
            : null,
        onToggleTheme: () => {},
        onOpenQR: () => {},
        onOpenOnTheGo: () => {},
        onUpdateName: () => {},
        onRingPhone: () => {},
        onPingMac: () => {},
      })
    );
  } else if (view === 'peer-chat-host' || view === 'peer-chat-peer') {
    const isHost = view === 'peer-chat-host';
    content = React.createElement(
      'main',
      { className: 'min-h-screen max-w-2xl mx-auto p-4', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
      React.createElement(PeerChat, {
        devices: MOCK_DEVICES,
        myDeviceId: isHost ? 'dev-host' : 'dev-peer',
        deviceName: isHost ? 'MacBook Pro Host' : 'Pixel 9 Pro',
        chatMessages: MOCK_CHAT_MESSAGES,
        onSendMessage: () => true,
        onRingDevice: () => {},
        isHost,
        showToast: () => {},
        isMac: isHost,
        serverInfo: { ...MOCK_SERVER_INFO, isHost },
      })
    );
  } else if (view === 'transfer-tray') {
    content = React.createElement(
      TransferManagerContext,
      { value: MOCK_TRANSFER_CONTEXT },
      React.createElement(
        'main',
        { className: 'min-h-screen p-4', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
        React.createElement(TransferTray, {
          showToast: () => {},
        })
      )
    );
  } else if (view === 'share-link') {
    content = React.createElement(
      'main',
      { className: 'min-h-screen p-4', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
      React.createElement(ShareLinkModal, {
        target: MOCK_SHARE_TARGET,
        onClose: () => {},
        serverInfo: MOCK_SERVER_INFO,
        showToast: () => {},
      })
    );
  } else if (view === 'first-run-pairing') {
    content = React.createElement(
      'main',
      { className: 'min-h-screen max-w-4xl mx-auto p-4', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
      React.createElement(FirstRunPairingStage, {
        serverInfo: MOCK_SERVER_INFO,
        officeSecurityEnabled: true,
        officePin: '1234',
        onSkipToDropzone: () => {},
        showToast: () => {},
      })
    );
  } else if (view === 'peer-chat-outbox') {
    content = React.createElement(
      'main',
      { className: 'min-h-screen max-w-2xl mx-auto p-4', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
      React.createElement(PeerChat, {
        devices: MOCK_DEVICES,
        myDeviceId: 'dev-host',
        deviceName: 'MacBook Pro Host',
        chatMessages: MOCK_OFFLINE_CHAT_MESSAGES,
        outboxMessages: MOCK_OUTBOX_MESSAGES,
        activeChannelId: 'dev-peer',
        onSelectChannel: () => {},
        onSendMessage: () => true,
        onRetryOutboxMessage: () => true,
        onUpdateOutboxMessage: () => true,
        onCancelOutboxMessage: () => {},
        onRingDevice: () => {},
        isHost: true,
        showToast: () => {},
        isMac: true,
        serverInfo: MOCK_SERVER_INFO,
      })
    );
  } else if (view === 'share-download-receive') {
    content = React.createElement(ShareDownloadPage, {
      token: 'mock-receive-token',
    });
  } else if (view === 'network-troubleshooter') {
    content = React.createElement(
      'main',
      { className: 'min-h-screen p-4', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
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
  } else if (view === 'room-directory') {
    content = React.createElement(
      'main',
      { className: 'min-h-screen max-w-3xl mx-auto p-4', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
      React.createElement(RoomDirectoryCard, {
        entries: MOCK_ROOM_DIRECTORY_ENTRIES,
        isHost: true,
        myDeviceId: 'dev-host',
        isConnected: true,
        selectedTargetIds: ['dev-peer'],
        onToggleTargetDevice: () => {},
        onClearTargetDevices: () => {},
        onMessagePeer: () => {},
      })
    );
  }

  return React.createElement(I18nProvider, null, content);
}

createRoot(document.getElementById('root')).render(
  React.createElement(LazyMotion, { features: domAnimation, strict: true }, React.createElement(TargetSizeHarness))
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

async function setupMockRoutes(page, options = {}) {
  const { ticketError = false } = options;

  await page.route('**/api/network-settings/autostart', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        supported: true,
        enabled: false,
        platform: 'darwin',
        method: 'launchd',
      }),
    });
  });

  await page.route('**/api/network-settings', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        networkSettings: {
          httpPort: 5050,
          httpsEnabled: true,
          httpsPort: 5443,
          interfaceFilterMode: 'blocklist',
          interfacePatterns: ['172.17.*', 'utun*', 'docker0'],
        },
        activeRuntime: {
          httpPort: 5050,
          httpsPort: 5443,
          httpsEnabled: true,
        },
        restartRequired: false,
        preview: {
          allIps: [
            { address: '192.168.1.42', interface: 'en0', isWifi: true },
            { address: '172.17.0.1', interface: 'docker0', isWifi: false },
          ],
        },
      }),
    });
  });

  await page.route('**/api/office/security-audit*', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        events: [
          {
            id: 'audit-event-1',
            type: 'pin_verified',
            ip: '192.168.1.45',
            detail: 'Pixel 9 Pro verified the Office PIN from local Wi-Fi.',
            timestamp: Date.now() - 15000,
          },
        ],
      }),
    });
  });

  await page.route('**/api/office/join-ticket*', async (route) => {
    if (ticketError) {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Ticket service unavailable' }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ticket: 'mock-ticket-123', expiresAt: Date.now() + 300000 }),
    });
  });

  await page.route('**/api/pairing-ticket*', async (route) => {
    if (ticketError) {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Ticket service unavailable' }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ticket: 'mock-ticket-123', expiresAt: Date.now() + 300000 }),
    });
  });

  await page.route('**/api/share/*/meta*', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        mode: 'receive',
        name: 'Guest Upload Drop',
        isDirectory: false,
        isBundle: false,
        size: 0,
        fileCount: 0,
        items: [],
        expiresAt: Date.now() + 3600000,
        requirePin: false,
        singleUse: false,
        autoAccept: true,
        downloadCount: 0,
        uploadCount: 0,
        verified: true,
        httpsPort: 5443,
      }),
    });
  });

  await page.route('**/api/share/*/events*', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      body: ': ok\n\n',
    });
  });

  await page.route('**/api/info*', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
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
        allIps: [{ address: '192.168.1.42', interface: 'en0', isWifi: true }],
      }),
    });
  });

  await page.route('**/api/diagnostics*', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        timestamp: Date.now(),
        hostname: 'airbridge.local',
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
        websocket: {
          activeClients: 2,
          uniqueDevices: 2,
          maxClients: 50,
        },
        officeSecurity: {
          enabled: true,
          requireApproval: false,
        },
        roomSettings: {
          maxParticipants: 0,
        },
        firewall: {
          hostOs: 'macos',
          commands: {
            macos: [{ label: 'Allow Node in macOS Firewall', command: 'sudo /usr/libexec/ApplicationFirewall/socketfilterfw --add $(which node)' }],
            windows: [{ label: 'Allow port 5050 in Windows Firewall', command: 'netsh advfirewall firewall add rule name="AirBridge" dir=in action=allow protocol=TCP localport=5050' }],
            linux: [{ label: 'Allow port 5050 in UFW', command: 'sudo ufw allow 5050/tcp' }],
          },
        },
      }),
    });
  });

  await page.route('**/api/health*', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, status: 'healthy' }),
    });
  });

  await page.route('**/api/share-links*', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        links: [
          {
            id: 'link-mock-1',
            token: 'mock-share-token',
            sharePath: '/s/mock-share-token',
            mode: 'send',
            path: 'quarterly-presentation.pdf',
            items: [
              {
                index: 0,
                relPath: 'quarterly-presentation.pdf',
                name: 'quarterly-presentation.pdf',
                isDirectory: false,
                size: 2097152,
                fileCount: null,
              },
            ],
            isBundle: false,
            dropFolder: null,
            name: 'quarterly-presentation.pdf',
            isDirectory: false,
            size: 2097152,
            fileCount: null,
            createdAt: Date.now() - 10000,
            expiresAt: Date.now() + 3600000,
            expiresIn: '1h',
            requirePin: true,
            pin: '4829',
            singleUse: false,
            autoAccept: false,
            downloadCount: 0,
            uploadCount: 0,
            pendingRequests: [],
            revoked: false,
          },
        ],
      }),
    });
  });

  await page.route('**/api/share/mock-upload-token/meta*', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        mode: 'receive',
        name: 'Guest Drop Folder',
        isDirectory: false,
        isBundle: false,
        size: 0,
        fileCount: null,
        items: [],
        expiresAt: Date.now() + 3600000,
        requirePin: false,
        singleUse: false,
        autoAccept: true,
        downloadCount: 0,
        uploadCount: 0,
        verified: true,
      }),
    });
  });

  await page.route('**/api/share/mock-upload-token/events*', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      body: ': connected\n\n',
    });
  });

  await page.route('**/api/info', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        primaryIp: '192.168.1.42',
        port: 5050,
        httpsPort: 5443,
        mdnsActive: true,
        localHostname: 'airbridge.local',
      }),
    });
  });

  await page.route('**/api/diagnostics', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        httpPort: 5050,
        httpsPort: 5443,
        httpsEnabled: true,
        mdnsActive: true,
        localHostname: 'airbridge.local',
        interfaces: [{ address: '192.168.1.42', interface: 'en0', isWifi: true }],
      }),
    });
  });
}

const VIEW_SPECS = [
  {
    view: 'security',
    name: 'OfficeSecuritySettingsModal (Host Security tab & Audit Log)',
    async prepare(page) {
      await page
        .locator('[role="region"][aria-label="Security audit log"] button[aria-expanded]')
        .first()
        .waitFor({ state: 'visible', timeout: 10000 });
    },
    requiredSelectors: [
      'button:has-text("New PIN")',
      'button:has-text("Refresh")',
      '[role="region"][aria-label="Security audit log"] button[aria-expanded]',
    ],
  },
  {
    view: 'security-network',
    name: 'OfficeSecuritySettingsModal (Host Network filter chips & custom bandwidth input)',
    async prepare(page) {
      const networkTab = page.getByRole('tab', { name: /network/i });
      if (await networkTab.count()) {
        await networkTab.first().click();
      }
      await page.locator('button[aria-label="Remove 172.17.*"]').waitFor({ state: 'visible', timeout: 10000 });
    },
    requiredSelectors: [
      'button[role="switch"]',
      '#airbridge-transfer-speed-limit',
      'button[aria-label="Remove 172.17.*"]',
      'button[aria-label="Remove utun*"]',
      'button[aria-label="Remove docker0"]',
    ],
    async extraChecks(page, label, failures) {
      // Verify filter chips and custom bandwidth input do not overflow their containers horizontally
      const overflowIssues = await page.evaluate(() => {
        const issues = [];
        const removeButtons = document.querySelectorAll('button[aria-label^="Remove "]');
        for (const btn of removeButtons) {
          const chip = btn.closest('span');
          const container = chip?.parentElement;
          if (!chip || !container) continue;
          const chipRect = chip.getBoundingClientRect();
          const containerRect = container.getBoundingClientRect();
          if (chipRect.right > containerRect.right + 1.5) {
            issues.push(
              `Chip "${chip.textContent?.trim()}" overflows container (${chipRect.right.toFixed(1)} > ${containerRect.right.toFixed(1)})`
            );
          }
        }
        const speedInput = document.getElementById('airbridge-transfer-speed-limit');
        const speedWrapper = speedInput?.parentElement;
        if (speedInput && speedWrapper) {
          const inputRect = speedInput.getBoundingClientRect();
          const wrapperRect = speedWrapper.getBoundingClientRect();
          if (inputRect.right > wrapperRect.right + 1.5 || inputRect.bottom > wrapperRect.bottom + 1.5) {
            issues.push(
              `#airbridge-transfer-speed-limit overflows its .ab-input wrapper (${inputRect.width.toFixed(1)}x${inputRect.height.toFixed(1)} in ${wrapperRect.width.toFixed(1)}x${wrapperRect.height.toFixed(1)})`
            );
          }
        }
        return issues;
      });
      for (const issue of overflowIssues) {
        failures.push({ label, reason: issue });
      }
    },
  },
  {
    view: 'header',
    name: 'Header (Dynamic Island Quick QR toggles)',
    async prepare(page) {
      const expandBtn = page.locator('button[aria-expanded="false"]').first();
      await expandBtn.waitFor({ state: 'visible', timeout: 10000 });
      await expandBtn.click();
      const quickQrBtn = page.getByRole('button', { name: /Quick QR/i });
      await quickQrBtn.waitFor({ state: 'visible', timeout: 10000 });
      await quickQrBtn.click();
      await page.locator('div[role="group"][aria-label="Quick QR protocol"] button').first().waitFor({ state: 'visible', timeout: 10000 });
    },
    requiredSelectors: [
      'div[role="group"][aria-label="Quick QR protocol"] button:has-text("HTTPS")',
      'div[role="group"][aria-label="Quick QR protocol"] button:has-text("HTTP")',
      'div[role="group"][aria-label="Quick QR address mode"] button:has-text(".local")',
      'div[role="group"][aria-label="Quick QR address mode"] button:has-text("IP")',
    ],
    async extraChecks(page, label, failures) {
      // Verify adjacent segmented buttons have non-overlapping horizontal separation
      const gapIssues = await page.evaluate(() => {
        const issues = [];
        const groups = document.querySelectorAll(
          'div[role="group"][aria-label="Quick QR protocol"], div[role="group"][aria-label="Quick QR address mode"]'
        );
        for (const group of groups) {
          const buttons = Array.from(group.querySelectorAll('button'));
          for (let i = 1; i < buttons.length; i++) {
            const prev = buttons[i - 1].getBoundingClientRect();
            const curr = buttons[i].getBoundingClientRect();
            const gap = curr.left - prev.right;
            if (gap < 2) {
              issues.push(
                `${group.getAttribute('aria-label')}: gap between "${buttons[i - 1].textContent?.trim()}" and "${buttons[i].textContent?.trim()}" is ${gap.toFixed(2)}px (< 2px)`
              );
            }
          }
        }
        return issues;
      });
      for (const issue of gapIssues) {
        failures.push({ label, reason: issue });
      }
    },
  },
  {
    view: 'peer-chat-host',
    name: 'PeerChat (Host URL preview Copy/Open)',
    async prepare(page) {
      await page.getByRole('button', { name: /^Open$/i }).waitFor({ state: 'visible', timeout: 10000 });
    },
    requiredSelectors: [
      'button:has-text("Copy")',
      'button:has-text("Open")',
    ],
  },
  {
    view: 'peer-chat-peer',
    name: 'PeerChat (Peer URL preview Copy/Open link)',
    async prepare(page) {
      await page.locator('a[target="_blank"]:has-text("Open")').waitFor({ state: 'visible', timeout: 10000 });
    },
    requiredSelectors: [
      'button:has-text("Copy")',
      'a[target="_blank"]:has-text("Open")',
    ],
  },
  {
    view: 'transfer-tray',
    name: 'TransferTray (Per-file failure Retry/Skip)',
    async prepare(page) {
      await page.locator('button[aria-label="Retry quarterly-presentation.pdf"]').waitFor({ state: 'visible', timeout: 10000 });
      await page.locator('button[aria-label="Skip quarterly-presentation.pdf"]').waitFor({ state: 'visible', timeout: 10000 });
    },
    requiredSelectors: [
      'button[aria-label="Retry quarterly-presentation.pdf"]',
      'button[aria-label="Skip quarterly-presentation.pdf"]',
    ],
  },
  {
    view: 'share-link',
    name: 'ShareLinkModal (PIN enabled switches & Regenerate PIN)',
    async prepare(page) {
      await page.locator('button[aria-label="Regenerate PIN"]').waitFor({ state: 'visible', timeout: 10000 });
      await page.locator('button[role="switch"]').first().waitFor({ state: 'visible', timeout: 10000 });
    },
    requiredSelectors: [
      'button[role="switch"][aria-checked="true"]',
      'button[aria-label="Regenerate PIN"]',
      'button[role="switch"][aria-checked="false"]',
    ],
    async extraChecks(page, label, failures) {
      const issues = await page.evaluate(() => {
        const problems = [];
        const switches = Array.from(document.querySelectorAll('button[role="switch"]'));
        if (switches.length < 3) {
          problems.push(`Expected at least 3 switch controls in ShareLinkModal, found ${switches.length}`);
        }
        const regenBtn = document.querySelector('button[aria-label="Regenerate PIN"]');
        if (regenBtn) {
          const regenRect = regenBtn.getBoundingClientRect();
          for (const sw of switches) {
            const swRect = sw.getBoundingClientRect();
            const overlapsX = regenRect.left < swRect.right && regenRect.right > swRect.left;
            const overlapsY = regenRect.top < swRect.bottom && regenRect.bottom > swRect.top;
            if (overlapsX && overlapsY) {
              problems.push(`Regenerate PIN overlaps switch "${sw.getAttribute('aria-label') || ''}"`);
            }
          }
        }
        return problems;
      });
      for (const issue of issues) {
        failures.push({ label, reason: issue });
      }
    },
  },
  {
    view: 'first-run-pairing',
    name: 'FirstRunPairingStage (Pairing actions & Skip to dropzone)',
    async prepare(page) {
      await page.locator('button:has-text("Skip to dropzone")').waitFor({ state: 'visible', timeout: 10000 });
    },
    requiredSelectors: [
      'button:has-text("Skip to dropzone")',
    ],
  },
  {
    view: 'header-qr-error',
    name: 'Header (Dynamic Island Quick QR error Retry)',
    routeOptions: { ticketError: true },
    async prepare(page) {
      const expandBtn = page.locator('button[aria-expanded="false"]').first();
      await expandBtn.waitFor({ state: 'visible', timeout: 10000 });
      await expandBtn.click();
      const quickQrBtn = page.getByRole('button', { name: /Quick QR/i });
      await quickQrBtn.waitFor({ state: 'visible', timeout: 10000 });
      await quickQrBtn.click();
      await page.locator('[data-testid="quick-qr-error"] button').waitFor({ state: 'visible', timeout: 10000 });
    },
    requiredSelectors: [
      '[data-testid="quick-qr-error"] button',
    ],
    async extraChecks(page, label, failures) {
      const clippingIssues = await page.evaluate(() => {
        const container = document.querySelector('[data-testid="quick-qr-error"]');
        const retryBtn = container?.querySelector('button');
        if (!container || !retryBtn) return [];
        const cRect = container.getBoundingClientRect();
        const bRect = retryBtn.getBoundingClientRect();
        const issues = [];
        if (bRect.left < cRect.left - 1 || bRect.right > cRect.right + 1 || bRect.top < cRect.top - 1 || bRect.bottom > cRect.bottom + 1) {
          issues.push(
            `Quick QR error Retry button (${bRect.width.toFixed(1)}x${bRect.height.toFixed(1)}px) overflows container (${cRect.width.toFixed(1)}x${cRect.height.toFixed(1)}px)`
          );
        }
        return issues;
      });
      for (const issue of clippingIssues) {
        failures.push({ label, reason: issue });
      }
    },
  },
  {
    view: 'header-toast',
    name: 'Header (Dynamic Island toast action button)',
    async prepare(page) {
      await page.getByRole('button', { name: 'Undo' }).waitFor({ state: 'visible', timeout: 10000 });
    },
    requiredSelectors: [
      'button:has-text("Undo")',
    ],
    async extraChecks(page, label, failures) {
      const clippingIssues = await page.evaluate(() => {
        const undoBtn = Array.from(document.querySelectorAll('button')).find(
          (btn) => btn.textContent?.trim() === 'Undo'
        );
        const strip = undoBtn?.parentElement;
        if (!undoBtn || !strip) return ['Undo toast action button or strip container not found'];
        const bRect = undoBtn.getBoundingClientRect();
        const cRect = strip.getBoundingClientRect();
        const issues = [];
        if (bRect.left < cRect.left - 1 || bRect.right > cRect.right + 1 || bRect.top < cRect.top - 1 || bRect.bottom > cRect.bottom + 1) {
          issues.push(
            `Toast Undo button (${bRect.width.toFixed(1)}x${bRect.height.toFixed(1)}px) overflows strip (${cRect.width.toFixed(1)}x${cRect.height.toFixed(1)}px)`
          );
        }
        return issues;
      });
      for (const issue of clippingIssues) {
        failures.push({ label, reason: issue });
      }
    },
  },
  {
    view: 'peer-chat-outbox',
    name: 'PeerChat (Offline tab dismiss sibling, outbox Retry/Edit/Cancel, editing banner Cancel)',
    async prepare(page) {
      await page.locator('button[aria-label="Dismiss iPad Air channel"]').waitFor({ state: 'visible', timeout: 10000 });
      await page.getByRole('button', { name: 'Retry' }).waitFor({ state: 'visible', timeout: 10000 });
      await page.getByRole('button', { name: 'Edit' }).click();
      await page.locator('text=Editing queued message').waitFor({ state: 'visible', timeout: 10000 });
    },
    requiredSelectors: [
      'button[aria-label="Dismiss iPad Air channel"]',
      'button:has-text("Retry")',
      'button:has-text("Edit")',
      'button:has-text("Cancel")',
    ],
    async extraChecks(page, label, failures) {
      const issues = await page.evaluate(() => {
        const problems = [];
        const nestedInteractive = document.querySelectorAll('button button, button [role="button"], button span[title*="Dismiss"]');
        if (nestedInteractive.length > 0) {
          problems.push(`Found ${nestedInteractive.length} nested interactive control(s) inside a <button> in PeerChat`);
        }

        const offlineTab = Array.from(document.querySelectorAll('[role="tab"]')).find((el) =>
          el.textContent?.includes('iPad Air')
        );
        const dismissBtn = document.querySelector('button[aria-label="Dismiss iPad Air channel"]');
        if (offlineTab && dismissBtn) {
          if (offlineTab.contains(dismissBtn) || dismissBtn.closest('[role="tab"]')) {
            problems.push('Offline channel dismiss button must not nest inside parent tab button');
          }
          if (dismissBtn.closest('[role="tablist"]')) {
            problems.push('Offline channel dismiss button must sit outside [role="tablist"] to preserve ARIA required-children');
          }
          const tabRect = offlineTab.getBoundingClientRect();
          const dismissRect = dismissBtn.getBoundingClientRect();
          const gap = dismissRect.left - tabRect.right;
          if (gap < 2) {
            problems.push(`Gap between offline tab and sibling dismiss button is ${gap.toFixed(2)}px (< 2px)`);
          }
        } else {
          problems.push('Offline channel tab or sibling dismiss button not found');
        }

        const retryBtn = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Retry');
        const editBtn = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Edit');
        const cancelBtns = Array.from(document.querySelectorAll('button')).filter((b) => b.textContent?.trim() === 'Cancel');
        if (cancelBtns.length < 2) {
          problems.push(`Expected both outbox Cancel and editing banner Cancel buttons, found ${cancelBtns.length}`);
        }
        const outboxRowBtns = [retryBtn, editBtn, cancelBtns[0]].filter(Boolean);
        for (let i = 1; i < outboxRowBtns.length; i++) {
          const prev = outboxRowBtns[i - 1].getBoundingClientRect();
          const curr = outboxRowBtns[i].getBoundingClientRect();
          const gap = curr.left - prev.right;
          if (gap < 2) {
            problems.push(
              `Outbox buttons "${outboxRowBtns[i - 1].textContent?.trim()}" and "${outboxRowBtns[i].textContent?.trim()}" gap is ${gap.toFixed(2)}px (< 2px)`
            );
          }
        }
        return problems;
      });
      for (const issue of issues) {
        failures.push({ label, reason: issue });
      }
    },
  },
  {
    view: 'share-download-receive',
    name: 'ShareDownloadPage (Staged guest upload remove buttons)',
    async prepare(page) {
      const fileInput = page.locator('input[type="file"]').first();
      await fileInput.waitFor({ state: 'attached', timeout: 10000 });
      await fileInput.setInputFiles([
        { name: 'quarterly-report.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 mock report') },
        { name: 'release-notes.txt', mimeType: 'text/plain', buffer: Buffer.from('Release notes content') },
      ]);
      await page.locator('button[aria-label="Remove quarterly-report.pdf"]').waitFor({ state: 'visible', timeout: 10000 });
      await page.locator('button[aria-label="Remove release-notes.txt"]').waitFor({ state: 'visible', timeout: 10000 });
    },
    requiredSelectors: [
      'button[aria-label="Remove quarterly-report.pdf"]',
      'button[aria-label="Remove release-notes.txt"]',
    ],
    async extraChecks(page, label, failures) {
      const issues = await page.evaluate(() => {
        const problems = [];
        const firstBtn = document.querySelector('button[aria-label="Remove quarterly-report.pdf"]');
        const secondBtn = document.querySelector('button[aria-label="Remove release-notes.txt"]');
        if (firstBtn && secondBtn) {
          const r1 = firstBtn.getBoundingClientRect();
          const r2 = secondBtn.getBoundingClientRect();
          if (r2.top < r1.bottom - 0.5) {
            problems.push(`Staged upload remove buttons overlap vertically (${r2.top.toFixed(1)} < ${r1.bottom.toFixed(1)})`);
          }
        }
        return problems;
      });
      for (const issue of issues) {
        failures.push({ label, reason: issue });
      }
    },
  },
  {
    view: 'network-troubleshooter',
    name: 'NetworkTroubleshooterModal (Recent Connection Logs toggle)',
    async prepare(page) {
      const logsToggle = page.locator('button[aria-expanded][aria-controls]:has-text("Recent Connection Logs")');
      await logsToggle.waitFor({ state: 'visible', timeout: 10000 });
      await page.waitForTimeout(200);
      await page.evaluate(() => {
        const btn = Array.from(document.querySelectorAll('button')).find((b) =>
          b.textContent?.includes('Recent Connection Logs')
        );
        btn?.scrollIntoView({ block: 'center', behavior: 'instant' });
      });
    },
    requiredSelectors: [
      'button[aria-expanded][aria-controls]:has-text("Recent Connection Logs")',
    ],
    async extraChecks(page, label, failures) {
      const issues = await page.evaluate(() => {
        const problems = [];
        const toggleBtn = Array.from(document.querySelectorAll('button')).find((b) =>
          b.textContent?.includes('Recent Connection Logs')
        );
        const copyBtn = Array.from(document.querySelectorAll('button')).find((b) =>
          b.textContent?.toLowerCase().includes('copy logs')
        );
        if (toggleBtn && copyBtn) {
          const tRect = toggleBtn.getBoundingClientRect();
          const cRect = copyBtn.getBoundingClientRect();
          const overlapsX = tRect.left < cRect.right && tRect.right > cRect.left;
          const overlapsY = tRect.top < cRect.bottom && tRect.bottom > cRect.top;
          if (overlapsX && overlapsY) {
            problems.push('Recent Connection Logs toggle overlaps Copy Logs button');
          }
        }
        return problems;
      });
      for (const issue of issues) {
        failures.push({ label, reason: issue });
      }
    },
  },
  {
    view: 'room-directory',
    name: 'RoomDirectoryCard (Clear target button)',
    async prepare(page) {
      await page.getByRole('button', { name: 'Clear target' }).waitFor({ state: 'visible', timeout: 10000 });
    },
    requiredSelectors: [
      'button:has-text("Clear target")',
    ],
    async extraChecks(page, label, failures) {
      const issues = await page.evaluate(() => {
        const problems = [];
        const clearBtn = Array.from(document.querySelectorAll('button')).find(
          (b) => b.textContent?.trim() === 'Clear target'
        );
        const card = clearBtn?.closest('section, div.ab-card, main');
        if (clearBtn && card) {
          const bRect = clearBtn.getBoundingClientRect();
          const cRect = card.getBoundingClientRect();
          if (bRect.right > cRect.right + 1.5 || bRect.left < cRect.left - 1.5) {
            problems.push(`Clear target button overflows container (${bRect.right.toFixed(1)} > ${cRect.right.toFixed(1)})`);
          }
        }
        return problems;
      });
      for (const issue of issues) {
        failures.push({ label, reason: issue });
      }
    },
  },
];

async function measureInteractiveTargets(page) {
  return page.evaluate((minPx) => {
    const elements = Array.from(
      document.querySelectorAll('button, a[href], [role="button"], [role="switch"], input:not([type="hidden"])')
    );
    const checked = [];
    const violations = [];
    const visibleItems = [];

    const CLIPPING_OVERFLOW = new Set(['hidden', 'clip', 'auto', 'scroll']);

    function getClippingAncestors(el, elStyle) {
      if (elStyle.position === 'fixed') return [];
      const clippers = [];
      let parent = el.parentElement;
      while (parent && parent !== document.body && parent !== document.documentElement) {
        const ps = window.getComputedStyle(parent);
        const clipX = CLIPPING_OVERFLOW.has(ps.overflowX);
        const clipY = CLIPPING_OVERFLOW.has(ps.overflowY);
        if (clipX || clipY) {
          clippers.push({
            el: parent,
            rect: parent.getBoundingClientRect(),
            clipX,
            clipY,
          });
        }
        if (ps.position === 'fixed') break;
        parent = parent.parentElement;
      }
      return clippers;
    }

    function clipRectRelativeToOther(rect, clippers, otherEl) {
      let left = rect.left;
      let right = rect.right;
      let top = rect.top;
      let bottom = rect.bottom;
      for (const clipper of clippers) {
        // Shared clipping ancestors scroll/clip both elements together; only clip against
        // ancestors that contain this element without containing the other element.
        if (clipper.el.contains(otherEl)) continue;
        if (clipper.clipX) {
          left = Math.max(left, clipper.rect.left);
          right = Math.min(right, clipper.rect.right);
        }
        if (clipper.clipY) {
          top = Math.max(top, clipper.rect.top);
          bottom = Math.min(bottom, clipper.rect.bottom);
        }
      }
      if (right <= left || bottom <= top) {
        return null;
      }
      return { left, right, top, bottom };
    }

    for (const el of elements) {
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity) === 0) {
        continue;
      }
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) {
        continue;
      }

      // Skip visually hidden inputs (e.g., sr-only or 1x1px clip-rect file inputs delegated to visible buttons/labels)
      if (
        el.tagName === 'INPUT' &&
        (el.classList.contains('sr-only') ||
          (el.getAttribute('type') === 'file' && (rect.width <= 1 || rect.height <= 1)) ||
          (rect.width <= 1 &&
            rect.height <= 1 &&
            (style.overflow === 'hidden' || style.clip === 'rect(0px, 0px, 0px, 0px)' || style.clipPath === 'inset(50%)')))
      ) {
        continue;
      }

      // Documented WCAG 2.2 SC 2.5.8 Inline exception:
      // Inline text links inside a sentence (<p>) are constrained by line-height of surrounding non-target text.
      if (el.tagName === 'A' && style.display === 'inline' && el.closest('p')) {
        continue;
      }

      const text = (
        el.getAttribute('aria-label') ||
        el.textContent ||
        el.getAttribute('title') ||
        el.getAttribute('placeholder') ||
        el.getAttribute('id') ||
        ''
      )
        .trim()
        .replace(/\s+/g, ' ')
        .slice(0, 60);
      const entry = {
        tag: el.tagName.toLowerCase(),
        text: text || '(unlabeled)',
        width: Number(rect.width.toFixed(2)),
        height: Number(rect.height.toFixed(2)),
      };
      checked.push(entry);

      if (rect.width < minPx - 0.05 || rect.height < minPx - 0.05) {
        violations.push(entry);
      }

      // Compute coarse-pointer expanded hit box based on utility classes
      const hasCoarseAll = el.classList.contains('ab-compact-coarse-hit');
      const hasCoarseY =
        el.classList.contains('ab-compact-coarse-hit-y') ||
        el.classList.contains('ab-switch-coarse-hit');
      const expandX = hasCoarseAll ? 10 : 0;
      const expandY = hasCoarseAll || hasCoarseY ? 10 : 0;

      visibleItems.push({
        el,
        label: `<${entry.tag}> "${entry.text}"`,
        rect,
        clippers: getClippingAncestors(el, style),
        hasCoarseExpansion: hasCoarseAll || hasCoarseY,
        coarseRect: {
          left: rect.left - expandX,
          right: rect.right + expandX,
          top: rect.top - expandY,
          bottom: rect.bottom + expandY,
        },
      });
    }

    const overlaps = [];
    const EPSILON = 0.5;
    for (let i = 0; i < visibleItems.length; i++) {
      for (let j = i + 1; j < visibleItems.length; j++) {
        const a = visibleItems[i];
        const b = visibleItems[j];
        if (a.el.contains(b.el) || b.el.contains(a.el)) continue;

        const aRect = clipRectRelativeToOther(a.rect, a.clippers, b.el);
        const bRect = clipRectRelativeToOther(b.rect, b.clippers, a.el);
        if (aRect && bRect) {
          const baseOverlapX = Math.min(aRect.right, bRect.right) - Math.max(aRect.left, bRect.left);
          const baseOverlapY = Math.min(aRect.bottom, bRect.bottom) - Math.max(aRect.top, bRect.top);
          if (baseOverlapX > EPSILON && baseOverlapY > EPSILON) {
            overlaps.push(
              `Bounding-box overlap (${baseOverlapX.toFixed(1)}x${baseOverlapY.toFixed(1)}px) between ${a.label} and ${b.label}`
            );
            continue;
          }
        }

        if (a.hasCoarseExpansion || b.hasCoarseExpansion) {
          const aCoarse = clipRectRelativeToOther(a.coarseRect, a.clippers, b.el);
          const bCoarse = clipRectRelativeToOther(b.coarseRect, b.clippers, a.el);
          if (aCoarse && bCoarse) {
            const coarseOverlapX =
              Math.min(aCoarse.right, bCoarse.right) -
              Math.max(aCoarse.left, bCoarse.left);
            const coarseOverlapY =
              Math.min(aCoarse.bottom, bCoarse.bottom) -
              Math.max(aCoarse.top, bCoarse.top);
            if (coarseOverlapX > EPSILON && coarseOverlapY > EPSILON) {
              overlaps.push(
                `Coarse-pointer hit-area overlap (${coarseOverlapX.toFixed(1)}x${coarseOverlapY.toFixed(1)}px) between ${a.label} and ${b.label}`
              );
            }
          }
        }
      }
    }

    return { checked, violations, overlaps };
  }, MIN_TARGET_PX);
}

async function auditViewport(browser, baseUrl, viewport, failures) {
  console.log(`\nAuditing pointer target sizes at ${viewport.name} (${viewport.width}x${viewport.height}):`);
  const screenshotDir = process.env.TARGET_SIZE_SCREENSHOT_DIR || '';

  for (const spec of VIEW_SPECS) {
    const label = `${viewport.name}/${spec.view}`;
    const context = await browser.newContext({
      viewport: { width: viewport.width, height: viewport.height },
      hasTouch: Boolean(viewport.hasTouch),
      serviceWorkers: 'block',
      reducedMotion: 'reduce',
    });
    await context.addInitScript(() => {
      localStorage.setItem('airbridge_theme', 'light');
      document.documentElement.classList.remove('dark');
    });

    try {
      const page = await context.newPage();
      await setupMockRoutes(page, spec.routeOptions);
      await page.goto(`${baseUrl}/target-size-harness.html?view=${encodeURIComponent(spec.view)}`, {
        waitUntil: 'domcontentloaded',
      });
      await spec.prepare(page);
      // Allow any layout/transition frames to settle
      await page.waitForTimeout(150);

      for (const selector of spec.requiredSelectors) {
        const loc = page.locator(selector).first();
        const count = await loc.count();
        if (count === 0) {
          failures.push({ label, reason: `Required target not found: ${selector}` });
          continue;
        }
        const box = await loc.boundingBox();
        if (!box) {
          failures.push({ label, reason: `Required target has no bounding box: ${selector}` });
          continue;
        }
        if (box.width < MIN_TARGET_PX - 0.05 || box.height < MIN_TARGET_PX - 0.05) {
          failures.push({
            label,
            reason: `Required target ${selector} measures ${box.width.toFixed(2)}x${box.height.toFixed(2)}px (< ${MIN_TARGET_PX}x${MIN_TARGET_PX}px)`,
          });
        }
      }

      const { checked, violations, overlaps } = await measureInteractiveTargets(page);
      if (checked.length === 0) {
        failures.push({ label, reason: 'No visible interactive controls were audited.' });
      }
      for (const v of violations) {
        failures.push({
          label,
          reason: `<${v.tag}> "${v.text}" measures ${v.width}x${v.height}px (< ${MIN_TARGET_PX}x${MIN_TARGET_PX}px)`,
        });
      }
      for (const overlap of overlaps) {
        failures.push({ label, reason: overlap });
      }

      if (spec.extraChecks) {
        await spec.extraChecks(page, label, failures);
      }

      if (screenshotDir) {
        fs.mkdirSync(screenshotDir, { recursive: true });
        await page.screenshot({
          path: path.join(screenshotDir, `target-size-${viewport.name}-${spec.view}.png`),
          fullPage: false,
        });
      }

      const viewFailures = failures.filter((f) => f.label === label).length;
      if (viewFailures === 0) {
        console.log(`  PASS ${spec.name}: ${checked.length} interactive target(s) >= ${MIN_TARGET_PX}x${MIN_TARGET_PX}px`);
      } else {
        console.error(`  FAIL ${spec.name}: ${viewFailures} violation(s) out of ${checked.length} target(s)`);
      }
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
        name: 'airbridge-target-size-harness',
        configureServer(devServer) {
          devServer.middlewares.use(async (req, res, next) => {
            if (req.url && req.url.split('?')[0] === '/target-size-harness.html') {
              const transformed = await devServer.transformIndexHtml(req.url, HARNESS_HTML);
              res.setHeader('Content-Type', 'text/html');
              res.end(transformed);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/@target-size-harness') return '\0target-size-harness';
          return null;
        },
        load(id) {
          if (id === '\0target-size-harness') return HARNESS_ENTRY;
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
    for (const viewport of VIEWPORTS) {
      await auditViewport(browser, baseUrl, viewport, failures);
    }
  } finally {
    await browser.close();
    await server.close();
  }

  if (failures.length > 0) {
    console.error(`\nTarget-size audit failed with ${failures.length} issue(s):`);
    for (const f of failures) {
      console.error(`- [${f.label}] ${f.reason}`);
    }
    process.exit(1);
  }

  console.log(`\nAll desktop and mobile WCAG 2.2 SC 2.5.8 target-size checks (>= ${MIN_TARGET_PX}x${MIN_TARGET_PX}px) passed.`);
}

main().catch((err) => {
  console.error('Target-size audit encountered an unexpected error:', err);
  process.exit(1);
});
