import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright';
import AxeBuilder from '@axe-core/playwright';
import { waitForActiveLiveRegion } from './liveRegionHelpers.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');

const HARNESS_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>AirBridge Colocated Live Regions Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@colocated-live-regions-harness"></script>
  </body>
</html>`;

// Intentionally renders every component WITHOUT LiveAnnouncerProvider to verify
// self-contained colocated role="status" live regions.
const HARNESS_ENTRY = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { loadLocaleCatalog } from '/src/i18n/locale.ts';
import { NetworkTroubleshooterModal } from '/src/components/NetworkTroubleshooterModal.tsx';
import { ShareDownloadPage } from '/src/components/ShareDownloadPage.tsx';
import { ShareLinkModal } from '/src/components/ShareLinkModal.tsx';
import { FolderBrowser } from '/src/components/FolderBrowser.tsx';
import { FileTransfer } from '/src/components/FileTransfer.tsx';
import { OfficeSecuritySettingsModal } from '/src/components/OfficeSecuritySettingsModal.tsx';
import { StagingQueueCard } from '/src/components/StagingQueueCard.tsx';
import { TransferTray } from '/src/components/TransferTray.tsx';
import { DevicePairingQR } from '/src/components/DevicePairingQR.tsx';
import { FirstRunPairingStage } from '/src/components/FirstRunPairingStage.tsx';
import { IncomingTransferModal } from '/src/components/IncomingTransferModal.tsx';
import { LazyBoundary } from '/src/components/LazyBoundary.tsx';
import { LiveAnnouncerProvider } from '/src/components/LiveAnnouncer.tsx';
import { RoomDirectoryCard } from '/src/components/RoomDirectoryCard.tsx';
import { PeerChat } from '/src/components/PeerChat.tsx';
import { MediaPreviewSurface } from '/src/components/MediaPreviewSurface.tsx';
import { PassphraseInput } from '/src/components/PassphraseInput.tsx';
import { UploadEncryptionPanel } from '/src/components/UploadEncryptionControls.tsx';
import { VaultDecryptModal } from '/src/components/VaultDecryptModal.tsx';
import { TransferManagerContext } from '/src/hooks/useTransferManager.ts';

const MOCK_TRANSFER_MANAGER = {
  jobs: [],
  activeCount: 0,
  queuedCount: 0,
  pausedCount: 0,
  completedCount: 0,
  failedCount: 0,
  enqueueUpload: () => 'job-1',
  enqueueDownload: () => 'job-1',
  enqueueBatchZipDownload: () => 'job-1',
  recordCompletedDownload: () => 'job-1',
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

function makeStagedItem(id, name, size) {
  const file = new File(['x'], name, { type: 'application/octet-stream' });
  return {
    id,
    file,
    relativePath: name,
    name,
    folderPath: '',
    size,
    mimeType: 'application/octet-stream',
    kind: 'other',
  };
}

function StagingQueueHarness() {
  const MB = 1024 * 1024;
  const [items, setItems] = React.useState(() => [
    makeStagedItem('item-1', 'slides.pdf', 200 * MB),
  ]);

  return React.createElement(
    'main',
    { className: 'min-h-screen p-6 max-w-3xl mx-auto space-y-4', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
    React.createElement('h1', { className: 'sr-only' }, 'Staging Queue Harness'),
    React.createElement(
      'div',
      { className: 'flex flex-wrap gap-2' },
      React.createElement(
        'button',
        {
          type: 'button',
          onClick: () =>
            setItems((prev) => [
              ...prev,
              makeStagedItem('item-near', 'video-cut.mp4', 700 * MB),
            ]),
        },
        'Add 700 MB file'
      ),
      React.createElement(
        'button',
        {
          type: 'button',
          onClick: () =>
            setItems((prev) => [
              ...prev,
              makeStagedItem('item-over', 'raw-footage.mov', 200 * MB),
            ]),
        },
        'Add 200 MB file'
      )
    ),
    React.createElement(StagingQueueCard, {
      items,
      recipientSummary: 'Host Vault',
      hostName: 'Host Mac',
      availableUploadBytes: 1000 * MB,
      isDraggingStage: false,
      onPickFiles: () => {},
      onPickFolder: () => {},
      onPickPhotos: () => {},
      onRemoveItem: (id) => setItems((prev) => prev.filter((item) => item.id !== id)),
      onRemoveItems: (ids) => setItems((prev) => prev.filter((item) => !ids.has(item.id))),
      onClearAll: () => setItems([]),
      onSend: () => {},
    })
  );
}

function TransferTrayHarness() {
  const [job, setJob] = React.useState(() => ({
    id: 'job-upload-1',
    kind: 'upload',
    label: 'project-archive.zip',
    status: 'active',
    percent: 15,
    loadedBytes: 15 * 1024 * 1024,
    totalBytes: 100 * 1024 * 1024,
    speedMBs: 12.5,
    etaSecs: 7,
    canPause: true,
    canRetry: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }));
  const [tickCount, setTickCount] = React.useState(0);

  const managerValue = React.useMemo(() => {
    const jobs = [job];
    return {
      ...MOCK_TRANSFER_MANAGER,
      jobs,
      activeCount: job.status === 'active' ? 1 : 0,
      queuedCount: job.status === 'queued' ? 1 : 0,
      pausedCount: job.status === 'paused' ? 1 : 0,
      failedCount: job.status === 'failed' ? 1 : 0,
      pauseTransfer: () =>
        setJob((prev) => ({
          ...prev,
          status: 'paused',
          pausedReason: 'manual',
          speedMBs: 0,
          updatedAt: Date.now(),
        })),
      resumeTransfer: () =>
        setJob((prev) => ({
          ...prev,
          status: 'active',
          pausedReason: undefined,
          speedMBs: 11.2,
          updatedAt: Date.now(),
        })),
    };
  }, [job]);

  return React.createElement(
    TransferManagerContext,
    { value: managerValue },
    React.createElement(
      'main',
      { className: 'min-h-screen p-6 space-y-3', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
      React.createElement('h1', { className: 'sr-only' }, 'Transfer Tray Harness'),
      React.createElement(
        'div',
        { className: 'flex flex-wrap gap-2' },
        React.createElement(
          'button',
          {
            type: 'button',
            onClick: () =>
              setJob((prev) => ({
                ...prev,
                status: 'active',
                pausedReason: undefined,
                percent: Math.min(90, prev.percent + 15),
                loadedBytes: Math.min(90, prev.percent + 15) * 1024 * 1024,
                speedMBs: Number((prev.speedMBs + 1.3).toFixed(1)),
                updatedAt: Date.now(),
              })),
          },
          'Tick Progress'
        ),
        React.createElement(
          'button',
          {
            type: 'button',
            onClick: () =>
              setJob((prev) => ({
                ...prev,
                status: 'paused',
                pausedReason: 'manual',
                speedMBs: 0,
                updatedAt: Date.now(),
              })),
          },
          'Pause Manually'
        ),
        React.createElement(
          'button',
          {
            type: 'button',
            onClick: () => setTickCount((n) => n + 1),
          },
          'Rerender While Paused'
        ),
        React.createElement(
          'button',
          {
            type: 'button',
            onClick: () =>
              setJob((prev) => ({
                ...prev,
                status: 'paused',
                pausedReason: 'offline',
                speedMBs: 0,
                updatedAt: Date.now(),
              })),
          },
          'Pause Offline'
        ),
        React.createElement(
          'button',
          {
            type: 'button',
            onClick: () =>
              setJob((prev) => ({
                ...prev,
                status: 'active',
                pausedReason: undefined,
                speedMBs: 14.0,
                updatedAt: Date.now(),
              })),
          },
          'Resume Transfer'
        ),
        React.createElement('span', { className: 'sr-only', 'data-testid': 'harness-tick-count' }, String(tickCount))
      ),
      React.createElement(TransferTray, { showToast: () => {} })
    )
  );
}

function RoomDirectoryPendingRemovalsHarness() {
  const initialEntries = React.useMemo(
    () => [
      {
        deviceId: 'dev-peer-1',
        roomAlias: 'Studio iPad',
        isPinned: false,
        lastKnownName: 'iPad Pro',
        os: 'iOS',
        lastSeenAt: Date.now(),
        isOnline: true,
        battery: null,
      },
      {
        deviceId: 'dev-peer-2',
        roomAlias: 'Pixel 8',
        isPinned: false,
        lastKnownName: 'Pixel 8',
        os: 'Android',
        lastSeenAt: Date.now(),
        isOnline: false,
        battery: null,
      },
    ],
    []
  );
  const [entries, setEntries] = React.useState(initialEntries);
  const [pendingRemovals, setPendingRemovals] = React.useState([]);

  const queueRemoval = (deviceId) => {
    const target = entries.find((entry) => entry.deviceId === deviceId);
    if (!target) return;
    setEntries((prev) => prev.filter((entry) => entry.deviceId !== deviceId));
    setPendingRemovals((prev) => [...prev, target]);
  };

  const undoRemoval = (deviceId) => {
    const target = pendingRemovals.find((entry) => entry.deviceId === deviceId);
    if (!target) return;
    setPendingRemovals((prev) => prev.filter((entry) => entry.deviceId !== deviceId));
    setEntries((prev) => [...prev, target]);
  };

  const undoAll = () => {
    setEntries((prev) => [...prev, ...pendingRemovals]);
    setPendingRemovals([]);
  };

  return React.createElement(
    'main',
    { className: 'min-h-screen p-6 max-w-3xl mx-auto space-y-4', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
    React.createElement('h1', { className: 'sr-only' }, 'Room Directory Pending Removals Harness'),
    React.createElement(
      'div',
      { className: 'flex flex-wrap gap-2' },
      React.createElement('button', { type: 'button', onClick: () => queueRemoval('dev-peer-1') }, 'Queue Remove Studio iPad'),
      React.createElement('button', { type: 'button', onClick: () => queueRemoval('dev-peer-2') }, 'Queue Remove Pixel 8'),
      React.createElement('button', { type: 'button', onClick: () => undoRemoval('dev-peer-1') }, 'Undo removing Studio iPad'),
      React.createElement('button', { type: 'button', onClick: () => undoRemoval('dev-peer-2') }, 'Undo removing Pixel 8')
    ),
    React.createElement(RoomDirectoryCard, {
      entries,
      isHost: true,
      myDeviceId: 'dev-host',
      isConnected: true,
      pendingRemovals,
    })
  );
}

function PeerChatUploadHarness() {
  const sendShouldFailRef = React.useRef(false);
  const activeUploadRef = React.useRef(null);

  React.useEffect(() => {
    window.__setChatSendShouldFail = (next) => {
      sendShouldFailRef.current = Boolean(next);
    };
    window.__emitChatUploadProgress = (progress) => {
      activeUploadRef.current?.onProgress?.(progress);
    };
    window.__resolveChatUpload = (attachments) => {
      const current = activeUploadRef.current;
      activeUploadRef.current = null;
      current?.resolve(attachments);
    };
    window.__rejectChatUpload = (message) => {
      const current = activeUploadRef.current;
      activeUploadRef.current = null;
      current?.reject(new Error(message));
    };
    return () => {
      delete window.__setChatSendShouldFail;
      delete window.__emitChatUploadProgress;
      delete window.__resolveChatUpload;
      delete window.__rejectChatUpload;
    };
  }, []);

  const devices = React.useMemo(
    () => [
      { id: 'dev-host', name: 'MacBook Pro', os: 'macOS', connectedAt: Date.now() - 60000 },
      { id: 'peer-1', name: 'Pixel 8', os: 'Android', connectedAt: Date.now() - 30000 },
    ],
    []
  );

  return React.createElement(
    'main',
    { className: 'min-h-screen p-6 max-w-4xl mx-auto', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
    React.createElement('h1', { className: 'sr-only' }, 'PeerChat Upload Live Region Harness'),
    React.createElement(PeerChat, {
      chatMessages: [],
      devices,
      myDeviceId: 'dev-host',
      deviceName: 'MacBook Pro',
      isHost: true,
      isMac: true,
      onRingDevice: () => {},
      onSendMessage: () => !sendShouldFailRef.current,
      onUploadChatAttachments: (_files, _targetId, options) =>
        new Promise((resolve, reject) => {
          activeUploadRef.current = {
            resolve,
            reject,
            onProgress: options?.onProgress,
          };
          options?.signal?.addEventListener('abort', () => {
            activeUploadRef.current = null;
            resolve(null);
          });
        }),
      showToast: () => {},
    })
  );
}

function RoomDirectoryHarness() {
  const [isConnected, setIsConnected] = React.useState(true);
  const [saveAttempts, setSaveAttempts] = React.useState(0);
  const entries = React.useMemo(
    () => [
      {
        deviceId: 'dev-peer-1',
        roomAlias: 'Studio iPad',
        isPinned: false,
        lastKnownName: 'iPad Pro',
        os: 'iOS',
        lastSeenAt: Date.now(),
        isOnline: true,
        battery: null,
      },
    ],
    []
  );

  return React.createElement(
    React.StrictMode,
    null,
    React.createElement(
      LiveAnnouncerProvider,
      null,
      React.createElement(
        'main',
        { className: 'min-h-screen p-6 max-w-3xl mx-auto space-y-4', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
        React.createElement('h1', { className: 'sr-only' }, 'Room Directory Harness'),
        React.createElement(
          'div',
          { className: 'flex gap-2' },
          React.createElement(
            'button',
            {
              type: 'button',
              onClick: () => setIsConnected((prev) => !prev),
            },
            isConnected ? 'Go Offline' : 'Go Online'
          ),
          React.createElement('span', { 'data-testid': 'alias-save-attempts', className: 'sr-only' }, String(saveAttempts))
        ),
        React.createElement(RoomDirectoryCard, {
          entries,
          isHost: true,
          myDeviceId: 'dev-host',
          isConnected,
          onUpdateEntry: async () => {
            setSaveAttempts((n) => n + 1);
            return false;
          },
        })
      )
    )
  );
}

function MediaPreviewHarness() {
  const [mode, setMode] = React.useState('code');
  const [codeLoading, setCodeLoading] = React.useState(true);

  return React.createElement(
    React.StrictMode,
    null,
    React.createElement(
      LiveAnnouncerProvider,
      null,
      React.createElement(
        'main',
        { className: 'min-h-screen p-6 max-w-3xl mx-auto space-y-4', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
        React.createElement('h1', { className: 'sr-only' }, 'Media Preview Harness'),
        React.createElement(
          'div',
          { className: 'flex gap-2' },
          React.createElement(
            'button',
            {
              type: 'button',
              onClick: () => setCodeLoading(false),
            },
            'Finish Code Load'
          ),
          React.createElement(
            'button',
            {
              type: 'button',
              onClick: () => {
                setMode('image');
              },
            },
            'Switch To Image'
          )
        ),
        React.createElement(
          'div',
          { className: 'bg-[#0B0E14] rounded-2xl overflow-hidden', style: { height: '384px' } },
          mode === 'code'
            ? React.createElement(MediaPreviewSurface, {
                key: 'code',
                kind: 'code',
                fileName: 'server.ts',
                mediaUrl: '/mock/server.ts',
                zoomed: false,
                onToggleZoom: () => {},
                onDownload: () => {},
                codeLoading,
                codeContent: 'console.log("ready");',
              })
            : React.createElement(MediaPreviewSurface, {
                key: 'image',
                kind: 'image',
                fileName: 'diagram.png',
                mediaUrl: '/mock/slow-diagram.png',
                zoomed: false,
                onToggleZoom: () => {},
                onDownload: () => {},
              })
        )
      )
    )
  );
}

function UnlockPrimitivesHarness() {
  const [vaultOpen, setVaultOpen] = React.useState(false);
  const [vaultPassphrase, setVaultPassphrase] = React.useState('');
  const [vaultError, setVaultError] = React.useState(null);
  const [standalonePassphrase, setStandalonePassphrase] = React.useState('');
  const [standaloneError, setStandaloneError] = React.useState(null);
  const [uploadPassphrase, setUploadPassphrase] = React.useState('');

  return React.createElement(
    'main',
    { className: 'min-h-screen p-6 max-w-2xl mx-auto space-y-6', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
    React.createElement('h1', { className: 'text-base font-semibold' }, 'Unlock Primitives Harness'),
    React.createElement(
      'section',
      { className: 'space-y-2', 'data-testid': 'standalone-passphrase-section' },
      React.createElement('label', { htmlFor: 'standalone-passphrase', className: 'text-xs font-semibold block' }, 'Standalone passphrase'),
      React.createElement(PassphraseInput, {
        id: 'standalone-passphrase',
        value: standalonePassphrase,
        onChange: (e) => {
          setStandalonePassphrase(e.target.value);
          if (standaloneError) setStandaloneError(null);
        },
        'aria-describedby': 'standalone-passphrase-hint',
        errorMessage: standaloneError,
        errorTestId: 'standalone-passphrase-error',
        placeholder: 'Enter passphrase',
      }),
      React.createElement('p', { id: 'standalone-passphrase-hint', className: 'text-xs', style: { color: 'var(--text-secondary)' } }, 'Use at least 8 characters.'),
      React.createElement(
        'button',
        {
          type: 'button',
          'data-testid': 'trigger-standalone-error',
          className: 'ab-btn ab-btn-ghost h-8 px-3 text-xs',
          onClick: () => setStandaloneError('Incorrect passphrase'),
        },
        'Trigger Standalone Error'
      )
    ),
    React.createElement(
      'section',
      { className: 'space-y-2', 'data-testid': 'upload-controls-section' },
      React.createElement(UploadEncryptionPanel, {
        encryptEnabled: true,
        webCryptoReady: true,
        encryptPassphrase: uploadPassphrase,
        onChangeEncryptPassphrase: setUploadPassphrase,
        variant: 'staging',
      })
    ),
    React.createElement(
      'button',
      {
        type: 'button',
        'data-testid': 'open-vault-decrypt',
        className: 'ab-btn ab-btn-primary h-8 px-3 text-xs',
        onClick: () => setVaultOpen(true),
      },
      'Open Vault Decrypt Modal'
    ),
    vaultOpen
      ? React.createElement(VaultDecryptModal, {
          decryptTarget: {
            name: 'secrets.abenc',
            path: '/uploads/secrets.abenc',
            size: 1024,
          },
          webCryptoReady: true,
          httpsSwitchUrl: null,
          decryptPassphrase: vaultPassphrase,
          onPassphraseChange: (val) => {
            setVaultPassphrase(val);
            if (vaultError) setVaultError(null);
          },
          isDecrypting: false,
          decryptStage: 'idle',
          decryptProgress: null,
          decryptError: vaultError,
          onSubmit: (e) => {
            e.preventDefault();
            setVaultError('Wrong passphrase or corrupted file');
          },
          onClose: () => setVaultOpen(false),
        })
      : null
  );
}

function ColocatedLiveRegionsHarness() {
  const params = new URLSearchParams(window.location.search);
  const flow = params.get('flow') || 'diagnostics';
  const token = params.get('token') || 'tok-pin';
  const withProvider = params.get('provider') === '1';

  if (flow === 'diagnostics') {
    return React.createElement(
      'main',
      { className: 'min-h-screen p-6', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
      React.createElement(NetworkTroubleshooterModal, {
        isOpen: true,
        onClose: () => {},
        isConnected: true,
        connectionState: 'connected',
        lastCloseEvent: null,
        serverInfo: {
          primaryIp: '192.168.1.42',
          port: 5050,
          httpsPort: null,
          isMac: true,
          isWindows: false,
          isLinux: false,
          allIps: [{ address: '192.168.1.42', interface: 'en0', isWifi: true }],
        },
        onReconnect: () => {},
      })
    );
  }

  if (flow === 'share-download') {
    const content = React.createElement(ShareDownloadPage, { token });
    return withProvider ? React.createElement(LiveAnnouncerProvider, null, content) : content;
  }

  if (flow === 'share-link' || flow === 'share-link-with-provider') {
    const content = React.createElement(
      'main',
      { className: 'min-h-screen p-6', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
      React.createElement(ShareLinkModal, {
        target: {
          relPath: 'quarterly-report.pdf',
          name: 'quarterly-report.pdf',
          size: 245760,
          isDirectory: false,
        },
        onClose: () => {},
        serverInfo: {
          primaryIp: '192.168.1.42',
          port: 5050,
          httpsPort: null,
        },
      })
    );
    if (flow === 'share-link-with-provider') {
      return React.createElement(LiveAnnouncerProvider, null, content);
    }
    return content;
  }

  if (flow === 'file-transfer') {
    return React.createElement(
      TransferManagerContext,
      { value: MOCK_TRANSFER_MANAGER },
      React.createElement(
        'main',
        { className: 'min-h-screen p-6 max-w-4xl mx-auto', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
        React.createElement('h1', { className: 'sr-only' }, 'Shared Vault'),
        React.createElement(FileTransfer, {
          isMac: true,
          serverInfo: {
            primaryIp: '192.168.1.42',
            port: 5050,
            httpsPort: null,
            isMac: true,
            isWindows: false,
            isLinux: false,
            isHost: true,
            downloadsDir: '/tmp/airbridge-vault',
            allIps: [{ address: '192.168.1.42', interface: 'en0', isWifi: true }],
          },
          files: [],
          onOptimisticRemove: () => {},
          onRefreshFiles: () => {},
          autoReceiveDrops: false,
          onToggleAutoReceiveDrops: () => {},
          mobileTurboParallel: false,
          onToggleMobileTurboParallel: () => {},
          showToast: () => {},
          onUpdateVaultDestination: async (destination) => {
            if (destination.includes('invalid')) {
              return { ok: false, error: 'Directory does not exist or is not writable' };
            }
            return { ok: true, downloadsDir: destination };
          },
        })
      )
    );
  }

  if (flow === 'folder-browser') {
    return React.createElement(
      'main',
      { className: 'min-h-screen p-6 max-w-2xl mx-auto', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
      React.createElement('h1', { className: 'sr-only' }, 'Folder Browser'),
      React.createElement(FolderBrowser, {
        folder: {
          name: 'ProjectDocs',
          archivePath: '/api/download-folder/ProjectDocs',
          totalBytes: 512000,
          files: [
            { name: 'report.pdf', size: 200000, path: '/uploads/ProjectDocs/report.pdf', isDirectory: false },
            { name: 'budget.xlsx', size: 150000, path: '/uploads/ProjectDocs/budget.xlsx', isDirectory: false },
            { name: 'notes.txt', size: 162000, path: '/uploads/ProjectDocs/notes.txt', isDirectory: false },
          ],
        },
        getActiveDownload: () => undefined,
        localDownloadTimings: {},
        onBack: () => {},
        onUpdateFolder: () => {},
        onDownload: () => {},
        onPreviewFile: () => {},
        onDecryptFile: () => {},
      })
    );
  }

  if (flow === 'office-security-settings') {
    const httpsPortParam = params.get('httpsPort');
    const resolvedHttpsPort = httpsPortParam === 'null' ? null : 5443;
    const content = React.createElement(
      'main',
      { className: 'min-h-screen p-6', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
      React.createElement('h1', { className: 'sr-only' }, 'Office Security Settings'),
      React.createElement(OfficeSecuritySettingsModal, {
        isOpen: true,
        onClose: () => {},
        officeSecurityEnabled: false,
        officePin: '1234',
        serverUrl: 'http://192.168.1.42:5050',
        serverInfo: {
          isHost: true,
          port: 5050,
          httpsPort: resolvedHttpsPort,
          downloadsDir: '/tmp/airbridge-vault',
          allIps: [{ address: '192.168.1.42', interface: 'en0', isWifi: true }],
        },
        roomSettings: { maxParticipants: 0, requireReceiveReview: false },
        onUpdateVaultDestination: async (destination) => {
          if (destination.includes('invalid')) {
            return { ok: false, error: 'Directory does not exist or is not writable' };
          }
          return { ok: true, downloadsDir: destination };
        },
        onConfigureSecurity: async () => true,
        showToast: () => {},
      })
    );
    return withProvider ? React.createElement(LiveAnnouncerProvider, null, content) : content;
  }

  if (flow === 'room-directory') {
    return React.createElement(RoomDirectoryHarness);
  }

  if (flow === 'room-directory-removals') {
    return React.createElement(RoomDirectoryPendingRemovalsHarness);
  }

  if (flow === 'peer-chat-upload') {
    return React.createElement(PeerChatUploadHarness);
  }

  if (flow === 'media-preview') {
    return React.createElement(MediaPreviewHarness);
  }

  if (flow === 'staging-queue') {
    return React.createElement(StagingQueueHarness);
  }

  if (flow === 'transfer-tray') {
    return React.createElement(TransferTrayHarness);
  }

  if (flow === 'pairing-qr') {
    const mode = params.get('mode') || 'modal';
    const pairingServerInfo = {
      hostname: 'MacBook-Pro',
      primaryIp: '192.168.1.42',
      port: 5050,
      isHost: true,
      allIps: [{ interface: 'en0', address: '192.168.1.42', isWifi: true }],
    };
    if (mode === 'first-run') {
      const content = React.createElement(
        'main',
        { className: 'min-h-screen p-6 max-w-4xl mx-auto', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
        React.createElement('h1', { className: 'sr-only' }, 'First Run Pairing Harness'),
        React.createElement(FirstRunPairingStage, {
          serverInfo: pairingServerInfo,
          officeSecurityEnabled: true,
          officePin: '1234',
          onSkipToDropzone: () => {},
          showToast: () => {},
        })
      );
      return withProvider ? React.createElement(LiveAnnouncerProvider, null, content) : content;
    }
    return React.createElement(
      'main',
      { className: 'min-h-screen p-6', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
      React.createElement('h1', { className: 'sr-only' }, 'Device Pairing Modal Harness'),
      React.createElement(DevicePairingQR, {
        isOpen: true,
        onClose: () => {},
        serverInfo: pairingServerInfo,
        devices: [],
        myDeviceId: 'dev-host',
        officeSecurityEnabled: true,
        officePin: '1234',
      })
    );
  }

  if (flow === 'incoming-transfer-error') {
    const incomingSession = {
      sessionId: 'sess-err-1',
      sender: 'Pixel 9 Pro',
      senderDeviceId: 'dev-pixel-9',
      createdAt: Date.now(),
      expiresAt: Date.now() + 60000,
      defaultDestinationDisplay: '~/Downloads/AirBridge',
      totalBytes: 1048576,
      collisionCount: 0,
      requireReceiveReview: true,
      files: [
        {
          relativePath: 'Quarterly_Plan.pdf',
          name: 'Quarterly_Plan.pdf',
          size: 1048576,
          hasCollision: false,
        },
      ],
    };
    return React.createElement(
      'main',
      { className: 'min-h-screen p-6', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
      React.createElement('h1', { className: 'sr-only' }, 'Incoming Transfer Error Harness'),
      React.createElement(IncomingTransferModal, {
        session: incomingSession,
        queueCount: 1,
        onPreview: async () => ({
          ok: true,
          destinationDisplay: '~/Downloads/AirBridge',
          collisionCount: 0,
          files: incomingSession.files,
        }),
        onRespond: async () => ({
          ok: false,
          error: 'Destination folder is read-only',
        }),
      })
    );
  }

  if (flow === 'unlock-primitives') {
    return React.createElement(UnlockPrimitivesHarness);
  }

  if (flow === 'lazy-boundary') {
    const LazyClipboard = React.useMemo(
      () =>
        React.lazy(
          () =>
            new Promise((resolve) => {
              window.__resolveLazyClipboard = () =>
                resolve({
                  default: () =>
                    React.createElement(
                      'section',
                      { 'data-testid': 'lazy-clipboard-loaded', className: 'p-4 rounded-xl border' },
                      'Clipboard ready'
                    ),
                });
            })
        ),
      []
    );
    const LazyQr = React.useMemo(
      () =>
        React.lazy(
          () =>
            new Promise((resolve) => {
              window.__resolveLazyQr = () =>
                resolve({
                  default: () =>
                    React.createElement(
                      'div',
                      { 'data-testid': 'lazy-qr-loaded', className: 'w-[110px] h-[110px] rounded-xl border flex items-center justify-center text-xs' },
                      'QR Ready'
                    ),
                });
            })
        ),
      []
    );
    return React.createElement(
      'main',
      { className: 'min-h-screen p-6 max-w-2xl mx-auto space-y-6', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
      React.createElement('h1', { className: 'text-base font-semibold' }, 'LazyBoundary Harness'),
      React.createElement(
        LazyBoundary,
        { label: 'Loading clipboard...', delayMs: 60, 'data-testid': 'lazy-clipboard-status' },
        React.createElement(LazyClipboard)
      ),
      React.createElement(
        LazyBoundary,
        {
          label: 'Loading pairing QR code...',
          'data-testid': 'lazy-qr-status',
          visualFallback: React.createElement('div', {
            className: 'w-[110px] h-[110px] bg-white rounded-xl border border-black/10 shrink-0',
            'aria-hidden': 'true',
          }),
        },
        React.createElement(LazyQr)
      )
    );
  }

  return null;
}

loadLocaleCatalog('en').then(() => {
  createRoot(document.getElementById('root')).render(
    React.createElement(LazyMotion, { features: domAnimation, strict: true }, React.createElement(ColocatedLiveRegionsHarness))
  );
});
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

async function waitForStatusText(page, selector, expectedSubstring, timeout = 5000) {
  const handle = await page.waitForFunction(
    ([sel, expected]) => {
      const el = document.querySelector(sel);
      const text = el?.textContent || '';
      return text.includes(expected) ? text : false;
    },
    [selector, expectedSubstring],
    { timeout }
  );
  try {
    return (await handle.jsonValue()) || '';
  } finally {
    await handle.dispose().catch(() => {});
  }
}

async function runAxeAudit(page, label) {
  const result = await new AxeBuilder({ page })
    .withRules(['button-name', 'aria-valid-attr', 'aria-valid-attr-value', 'aria-roles'])
    .analyze();
  assert.equal(
    result.violations.length,
    0,
    `[${label}] Expected 0 axe violations, got: ${JSON.stringify(result.violations, null, 2)}`
  );
}

async function maybeScreenshot(page, filename) {
  const dir = process.env.A11Y_SCREENSHOT_DIR;
  if (!dir) return;
  fs.mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: path.join(dir, filename) });
}

async function testNetworkTroubleshooterModal(browser, baseUrl) {
  console.log('Testing NetworkTroubleshooterModal (standalone)...');
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    let mode = 'pass';
    let releaseFirstProbe;
    let firstProbeHeld = true;
    const firstProbeGate = new Promise((resolve) => {
      releaseFirstProbe = resolve;
    });

    await page.route('**/api/info', async (route) => {
      if (firstProbeHeld) {
        firstProbeHeld = false;
        await firstProbeGate;
      }
      if (mode === 'fail') {
        await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'down' }) });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ primaryIp: '192.168.1.42', port: 5050 }),
      });
    });

    await page.route('**/api/diagnostics', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          timestamp: Date.now(),
          hostname: 'host-mac',
          platform: 'darwin',
          os: 'macOS',
          isHost: true,
          ports: { http: 5050, https: null },
          primaryIp: '192.168.1.42',
          interfaces: [
            {
              interface: 'en0',
              address: '192.168.1.42',
              isWifi: true,
              isEthernet: false,
              isHotspot: false,
              isVirtual: false,
              isVpn: mode === 'warn',
              isPrimary: true,
            },
          ],
          websocket: { activeClients: 1, uniqueDevices: 1, maxClients: 20 },
          officeSecurity: { enabled: false, requireApproval: false },
          roomSettings: { maxParticipants: 0 },
          firewall: { hostOs: 'macos', commands: { macos: [], windows: [], linux: [] } },
        }),
      });
    });

    await page.route('**/api/office/security-audit**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ events: [] }),
      });
    });

    await page.goto(`${baseUrl}/colocated-live-regions.html?flow=diagnostics`, { waitUntil: 'domcontentloaded' });

    // Verify LiveAnnouncerProvider is NOT mounted
    assert.equal(await page.locator('[data-testid="live-announcer-polite"]').count(), 0);

    // Pre-mounted role="status" container exists while diagnostics are running
    const statusSelector = '[role="dialog"] [role="status"][aria-live="polite"][aria-atomic="true"]';
    await page.waitForSelector(statusSelector);
    await page.getByRole('button', { name: 'Running checks...' }).waitFor({ state: 'visible' });
    const runningText = (await page.locator(statusSelector).first().textContent()) || '';
    assert.ok(!runningText.includes('Completed in'), 'Status container should not show completion time while running');

    releaseFirstProbe();

    const passText = await waitForStatusText(page, statusSelector, 'All Checks Passed');
    assert.match(passText, /All Checks Passed/);
    assert.match(passText, /Completed in \d+\.\d{2}s\./);
    await maybeScreenshot(page, 'a11y-network-troubleshooter.png');
    await runAxeAudit(page, 'NetworkTroubleshooterModal (pass)');

    mode = 'warn';
    await page.getByRole('button', { name: 'Re-run Diagnostics' }).click();
    const warnText = await waitForStatusText(page, statusSelector, 'Attention Needed');
    assert.match(warnText, /Attention Needed/);
    assert.match(warnText, /Completed in \d+\.\d{2}s\./);

    mode = 'fail';
    await page.getByRole('button', { name: 'Re-run Diagnostics' }).click();
    const failText = await waitForStatusText(page, statusSelector, 'Issues Detected');
    assert.match(failText, /Issues Detected/);
    assert.match(failText, /Completed in \d+\.\d{2}s\./);

    console.log('  [PASS] NetworkTroubleshooterModal');
  } finally {
    await context.close();
  }
}

async function testShareDownloadPage(browser, baseUrl) {
  console.log('Testing ShareDownloadPage (standalone)...');
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();

    await page.addInitScript(() => {
      HTMLAnchorElement.prototype.click = function () {};
    });

    let releaseMeta;
    const metaGate = new Promise((resolve) => {
      releaseMeta = resolve;
    });

    let releaseVerify;
    const verifyGate = new Promise((resolve) => {
      releaseVerify = resolve;
    });

    await page.route('**/api/share/tok-pin/meta', async (route) => {
      await metaGate;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          mode: 'send',
          name: 'quarterly-report.pdf',
          isDirectory: false,
          isBundle: false,
          size: 245760,
          fileCount: null,
          items: [],
          expiresAt: Date.now() + 3600000,
          requirePin: true,
          singleUse: true,
          autoAccept: true,
          downloadCount: 0,
          uploadCount: 0,
          verified: false,
        }),
      });
    });

    await page.route('**/api/share/tok-pin/verify', async (route) => {
      const payload = route.request().postDataJSON();
      if (payload?.pin !== '4281') {
        await route.fulfill({
          status: 401,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Incorrect PIN' }),
        });
        return;
      }
      await verifyGate;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ verified: true, accessToken: 'acc-123' }),
      });
    });

    await page.route('**/api/share/tok-pin/download**', async (route) => {
      await route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'application/pdf', 'Content-Length': '245760' },
        body: '',
      });
    });

    await page.route('**/api/share/tok-pin/events**', async (route) => {
      await route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
        body: ': connected\n\n',
      });
    });

    await page.goto(`${baseUrl}/colocated-live-regions.html?flow=share-download&token=tok-pin`, {
      waitUntil: 'domcontentloaded',
    });

    assert.equal(await page.locator('[data-testid="live-announcer-polite"]').count(), 0);

    // Loading state exposes role="status" aria-live="polite"
    const loadingStatus = page.locator('[role="status"][aria-live="polite"]');
    await loadingStatus.waitFor({ state: 'visible' });
    assert.match((await loadingStatus.textContent()) || '', /Loading shared link/);
    assert.equal(await loadingStatus.locator('svg').getAttribute('aria-hidden'), 'true');

    releaseMeta();

    const pinInput = page.getByLabel('4-digit share PIN');
    await pinInput.waitFor({ state: 'visible' });
    const pinErrorRegion = page.locator('[data-testid="share-pin-error"]');
    assert.equal(await pinInput.getAttribute('aria-invalid'), 'false');
    assert.equal(await pinInput.getAttribute('aria-describedby'), null);

    // Invalid PIN sets aria-invalid="true" and links aria-describedby to the assertive error region
    await pinInput.fill('0000');
    await page.getByRole('button', { name: 'Unlock' }).click();
    await waitForActiveLiveRegion(pinErrorRegion);
    const pinErrorId = await pinErrorRegion.getAttribute('id');
    assert.ok(pinErrorId && pinErrorId.length > 0, 'Expected share-pin-error LiveStatusRegion to have a non-empty id');
    assert.equal(await pinInput.getAttribute('aria-invalid'), 'true');
    assert.equal(await pinInput.getAttribute('aria-describedby'), pinErrorId);
    await maybeScreenshot(page, 'a11y-share-download-pin-error.png');
    await runAxeAudit(page, 'ShareDownloadPage (PIN error)');

    // Typing a new PIN clears error association
    await pinInput.fill('4281');
    assert.equal(await pinInput.getAttribute('aria-invalid'), 'false');
    assert.equal(await pinInput.getAttribute('aria-describedby'), null);

    const unlockButton = page.getByRole('button', { name: 'Unlock' });
    await unlockButton.click();

    // PIN submit button retains accessible name and aria-busy="true" while verifying; input error attrs remain cleared
    const verifyingButton = page.getByRole('button', { name: 'Verifying PIN' });
    await verifyingButton.waitFor({ state: 'visible' });
    assert.equal(await pinInput.getAttribute('aria-invalid'), 'false');
    assert.equal(await pinInput.getAttribute('aria-describedby'), null);
    assert.equal(await verifyingButton.getAttribute('aria-busy'), 'true');
    assert.equal(await verifyingButton.locator('svg').getAttribute('aria-hidden'), 'true');
    await maybeScreenshot(page, 'a11y-share-download-verifying-pin.png');
    await runAxeAudit(page, 'ShareDownloadPage (verifyingPin)');

    releaseVerify();

    // Download confirmation role="status" container is pre-mounted and empty before clicking Download
    const downloadBtn = page.getByRole('button', { name: 'Download' });
    await downloadBtn.waitFor({ state: 'visible' });
    const downloadStatusSelector = '[data-testid="share-download-status"][role="status"][aria-live="polite"][aria-atomic="true"]';
    assert.equal(await page.locator(downloadStatusSelector).count(), 1);
    assert.equal(((await page.locator(downloadStatusSelector).textContent()) || '').trim(), '');

    await downloadBtn.click();
    const downloadText = await waitForStatusText(page, downloadStatusSelector, 'Download started');
    assert.match(downloadText, /Download started.*single-use/i);
    await runAxeAudit(page, 'ShareDownloadPage (unlocked)');

    console.log('  [PASS] ShareDownloadPage');
  } finally {
    await context.close();
  }
}

async function testShareDownloadPendingAndReceive(browser, baseUrl) {
  console.log('Testing ShareDownloadPage pending approval & receive-mode upload (standalone)...');
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();

    let approvalReleased = false;
    await page.route('**/api/share/tok-receive/meta', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          mode: 'receive',
          name: 'Guest Dropbox',
          isDirectory: false,
          isBundle: false,
          size: 0,
          fileCount: null,
          items: [],
          expiresAt: Date.now() + 3600000,
          requirePin: false,
          singleUse: true,
          autoAccept: false,
          downloadCount: 0,
          uploadCount: 0,
          verified: true,
        }),
      });
    });

    await page.route('**/api/share/tok-receive/events**', async (route) => {
      await route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
        body: ': connected\n\n',
      });
    });

    await page.route('**/api/share/tok-receive/request-access', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ requestId: 'req-upload-1', status: 'pending' }),
      });
    });

    await page.route('**/api/share/tok-receive/request-status/req-upload-1', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(
          approvalReleased
            ? { status: 'approved', approvalToken: 'appr-upload-1' }
            : { status: 'pending' }
        ),
      });
    });

    await page.route('**/api/share/tok-receive/upload', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ uploadedCount: 1 }),
      });
    });

    await page.goto(`${baseUrl}/colocated-live-regions.html?flow=share-download&token=tok-receive&provider=1`, {
      waitUntil: 'domcontentloaded',
    });

    const politeAnnouncerSelector = '[data-testid="live-announcer-polite"]';
    await page.waitForSelector(politeAnnouncerSelector, { state: 'attached' });

    // Pre-mounted receive-mode upload status region exists empty and visually hidden before upload
    const uploadStatusSelector = '[data-testid="share-upload-status"][role="status"][aria-live="polite"][aria-atomic="true"]';
    await page.waitForSelector(uploadStatusSelector, { state: 'attached' });
    assert.equal(await page.locator(uploadStatusSelector).count(), 1);
    assert.equal(((await page.locator(uploadStatusSelector).textContent()) || '').trim(), '');
    const initialUploadClass = (await page.locator(uploadStatusSelector).getAttribute('class')) || '';
    assert.ok(initialUploadClass.includes('sr-only'), 'Pre-mounted upload status should be sr-only while idle');

    // Select a regular file + hidden file; skipped hidden-file notice renders without role="status" and announces via LiveAnnouncerProvider
    await page.locator('input[type="file"]:not([webkitdirectory])').setInputFiles([
      {
        name: 'notes.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('hello airbridge'),
      },
      {
        name: '.DS_Store',
        mimeType: 'application/octet-stream',
        buffer: Buffer.from('hidden'),
      },
    ]);
    const hiddenNotice = page.locator('[data-testid="share-hidden-files-notice"]');
    await hiddenNotice.waitFor({ state: 'visible' });
    assert.equal(await hiddenNotice.getAttribute('role'), null, 'Hidden files notice must not have conditional role="status"');
    assert.equal(await hiddenNotice.getAttribute('aria-live'), null, 'Hidden files notice must not have conditional aria-live');
    const hiddenAnnouncement = await waitForStatusText(page, politeAnnouncerSelector, '1 hidden system file skipped');
    assert.match(hiddenAnnouncement, /1 hidden system file skipped/);

    const sendBtn = page.getByRole('button', { name: /Send 1 file/i });
    await sendBtn.waitFor({ state: 'visible' });
    await sendBtn.click();

    // Pending approval view renders without conditional role="status" and announces through LiveAnnouncerProvider
    const pendingStatus = page.locator('[data-testid="share-pending-approval-status"]');
    await pendingStatus.waitFor({ state: 'visible' });
    assert.equal(await pendingStatus.getAttribute('role'), null, 'Pending approval card must not have conditional role="status"');
    assert.equal(await pendingStatus.getAttribute('aria-live'), null, 'Pending approval card must not have conditional aria-live');
    assert.equal(await pendingStatus.getAttribute('aria-atomic'), null, 'Pending approval card must not have conditional aria-atomic');
    assert.equal(await pendingStatus.locator('svg').getAttribute('aria-hidden'), 'true');
    const pendingAnnouncement = await waitForStatusText(page, politeAnnouncerSelector, 'Waiting for host approval');
    assert.match(pendingAnnouncement, /Waiting for host approval/);
    assert.match(pendingAnnouncement, /Uploading: notes\.txt/);
    await maybeScreenshot(page, 'a11y-share-download-pending-approval.png');
    await runAxeAudit(page, 'ShareDownloadPage (pendingApproval)');

    // Approve request and verify receive-mode upload completion live region populates
    approvalReleased = true;
    const uploadDoneText = await waitForStatusText(page, uploadStatusSelector, 'Uploaded 1 file to host vault');
    assert.match(uploadDoneText, /Uploaded 1 file to host vault/);
    assert.match(uploadDoneText, /Single-use link completed/);
    assert.equal(await page.locator(uploadStatusSelector).locator('svg').getAttribute('aria-hidden'), 'true');
    const doneUploadClass = (await page.locator(uploadStatusSelector).getAttribute('class')) || '';
    assert.ok(!doneUploadClass.includes('sr-only'), 'Upload status should become visible once upload finishes');
    await maybeScreenshot(page, 'a11y-share-download-receive-complete.png');
    await runAxeAudit(page, 'ShareDownloadPage (receive upload complete)');

    console.log('  [PASS] ShareDownloadPage (pending approval & receive upload)');
  } finally {
    await context.close();
  }
}

async function testShareDownloadLightboxCoordination(browser, baseUrl) {
  console.log('Testing ShareDownloadPage lightbox playback, download feedback & SSE dismissal...');
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  try {
    // Part 1: Inline video/audio pause + in-modal download busy/error/approval/success/401-dismiss
    const page = await context.newPage();

    await page.addInitScript(() => {
      HTMLAnchorElement.prototype.click = function () {};
      window.__mediaPauseCalls = [];
      const origPause = HTMLMediaElement.prototype.pause;
      HTMLMediaElement.prototype.pause = function () {
        window.__mediaPauseCalls.push({
          tag: this.tagName,
          inDialog: Boolean(this.closest('[role="dialog"]')),
        });
        Object.defineProperty(this, 'paused', { value: true, configurable: true });
        return origPause.apply(this, arguments);
      };
    });

    await page.route('**/api/share/tok-video/meta', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          mode: 'send',
          name: 'demo-clip.mp4',
          isDirectory: false,
          isBundle: false,
          size: 1048576,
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

    await page.route('**/api/share/tok-video/events**', async (route) => {
      await route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
        body: ': connected\n\n',
      });
    });

    await page.route('**/api/share/tok-video/preview**', async (route) => {
      await route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'video/mp4' },
        body: '',
      });
    });

    let downloadMode = '500';
    let holdFirstDownload = true;
    let releaseFirstDownload;
    const firstDownloadGate = new Promise((resolve) => {
      releaseFirstDownload = resolve;
    });

    await page.route('**/api/share/tok-video/download**', async (route) => {
      if (holdFirstDownload) {
        holdFirstDownload = false;
        await firstDownloadGate;
      }
      if (downloadMode === '500') {
        await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'server error' }) });
        return;
      }
      if (downloadMode === '403') {
        await route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ error: 'approval required' }) });
        return;
      }
      if (downloadMode === '401') {
        await route.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ error: 'pin required' }) });
        return;
      }
      await route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'video/mp4', 'Content-Length': '1048576' },
        body: '',
      });
    });

    await page.goto(`${baseUrl}/colocated-live-regions.html?flow=share-download&token=tok-video`, {
      waitUntil: 'domcontentloaded',
    });

    const inlineVideo = page.locator('[data-testid="share-inline-preview"] video');
    await inlineVideo.waitFor({ state: 'visible' });

    // Opening lightbox while inline video is already paused is a safe no-op
    const previewBtn = page.getByRole('button', { name: 'Preview demo-clip.mp4' });
    await previewBtn.click();
    const dialog = page.locator('[role="dialog"]');
    await dialog.waitFor({ state: 'visible' });
    assert.equal(await page.evaluate(() => window.__mediaPauseCalls.length), 0, 'Already paused video should not be paused again');

    // Close lightbox, simulate playing inline video, and reopen
    await dialog.getByRole('button', { name: 'Close' }).click();
    await dialog.waitFor({ state: 'hidden' });

    await page.evaluate(() => {
      const vid = document.querySelector('[data-testid="share-inline-preview"] video');
      Object.defineProperty(vid, 'paused', { value: false, configurable: true });
    });

    await previewBtn.click();
    await dialog.waitFor({ state: 'visible' });

    const pauseCalls = await page.evaluate(() => window.__mediaPauseCalls);
    assert.equal(pauseCalls.length, 1, 'Opening lightbox should pause playing inline video');
    assert.equal(pauseCalls[0].tag, 'VIDEO');
    assert.equal(pauseCalls[0].inDialog, false);

    // Download inside lightbox: busy state -> HTTP 500 error banner inside modal
    const modalDownloadBtn = dialog.locator('[data-testid="share-preview-download-btn"]');
    await modalDownloadBtn.click();
    assert.equal(await modalDownloadBtn.isDisabled(), true, 'Lightbox Download button should be disabled while preflighting');
    assert.equal(await modalDownloadBtn.getAttribute('aria-busy'), 'true');

    releaseFirstDownload();

    const modalErrorSelector = '[role="dialog"] [data-testid="share-preview-download-error"][role="alert"]';
    const errText = await waitForStatusText(page, modalErrorSelector, 'Could not start download');
    assert.match(errText, /Could not start download/);
    assert.equal(await dialog.isVisible(), true, 'Lightbox should remain open on transient download error');
    await maybeScreenshot(page, 'share-lightbox-download-error.png');
    await runAxeAudit(page, 'ShareDownloadPage (lightbox download error)');

    // Download inside lightbox: HTTP 403 -> approval feedback inside modal
    downloadMode = '403';
    await modalDownloadBtn.click();
    const approvalText = await waitForStatusText(page, modalErrorSelector, 'Host approval is required');
    assert.match(approvalText, /Host approval is required/);
    assert.equal(await dialog.isVisible(), true);

    // Download inside lightbox: HTTP 200 -> download started banner inside modal
    downloadMode = '200';
    await modalDownloadBtn.click();
    const modalStatusSelector = '[role="dialog"] [data-testid="share-preview-download-status"][role="status"]';
    const startedText = await waitForStatusText(page, modalStatusSelector, 'Download started (demo-clip.mp4)');
    assert.match(startedText, /Download started \(demo-clip\.mp4\)/);
    await maybeScreenshot(page, 'share-lightbox-download-started.png');
    await runAxeAudit(page, 'ShareDownloadPage (lightbox download started)');

    // Download inside lightbox: HTTP 401 -> dismisses lightbox and returns to page-level PIN prompt
    downloadMode = '401';
    await modalDownloadBtn.click();
    await dialog.waitFor({ state: 'hidden' });
    await page.getByLabel('4-digit share PIN').waitFor({ state: 'visible' });

    // Part 2: Inline audio pause
    const audioPage = await context.newPage();
    await audioPage.addInitScript(() => {
      window.__mediaPauseCalls = [];
      const origPause = HTMLMediaElement.prototype.pause;
      HTMLMediaElement.prototype.pause = function () {
        window.__mediaPauseCalls.push({
          tag: this.tagName,
          inDialog: Boolean(this.closest('[role="dialog"]')),
        });
        Object.defineProperty(this, 'paused', { value: true, configurable: true });
        return origPause.apply(this, arguments);
      };
    });

    await audioPage.route('**/api/share/tok-audio/meta', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          mode: 'send',
          name: 'voice-memo.mp3',
          isDirectory: false,
          isBundle: false,
          size: 524288,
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

    await audioPage.route('**/api/share/tok-audio/events**', async (route) => {
      await route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
        body: ': connected\n\n',
      });
    });

    await audioPage.route('**/api/share/tok-audio/preview**', async (route) => {
      await route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'audio/mpeg' },
        body: '',
      });
    });

    await audioPage.goto(`${baseUrl}/colocated-live-regions.html?flow=share-download&token=tok-audio`, {
      waitUntil: 'domcontentloaded',
    });

    await audioPage.locator('[data-testid="share-inline-preview"] audio').waitFor({ state: 'visible' });
    await audioPage.evaluate(() => {
      const audioEl = document.querySelector('[data-testid="share-inline-preview"] audio');
      Object.defineProperty(audioEl, 'paused', { value: false, configurable: true });
    });

    await audioPage.getByRole('button', { name: 'Preview voice-memo.mp3' }).click();
    await audioPage.locator('[role="dialog"]').waitFor({ state: 'visible' });
    const audioPauseCalls = await audioPage.evaluate(() => window.__mediaPauseCalls);
    assert.equal(audioPauseCalls.length, 1, 'Opening lightbox should pause playing inline audio');
    assert.equal(audioPauseCalls[0].tag, 'AUDIO');
    assert.equal(audioPauseCalls[0].inDialog, false);

    // Part 3: SSE policy updates dismiss open code preview lightbox and abort in-flight preview fetch
    const ssePage = await context.newPage();
    await ssePage.addInitScript(() => {
      const instances = [];
      class MockEventSource {
        constructor(url) {
          this.url = url;
          this.listeners = new Map();
          this.closed = false;
          instances.push(this);
        }
        addEventListener(type, fn) {
          if (!this.listeners.has(type)) this.listeners.set(type, new Set());
          this.listeners.get(type).add(fn);
        }
        removeEventListener(type, fn) {
          this.listeners.get(type)?.delete(fn);
        }
        close() {
          this.closed = true;
        }
        emit(type, payload) {
          if (this.closed) return;
          const ev = new MessageEvent(type, { data: JSON.stringify(payload) });
          for (const fn of this.listeners.get(type) || []) {
            fn(ev);
          }
        }
      }
      window.EventSource = MockEventSource;
      window.__emitShareSseStatus = (payload) => {
        for (const es of instances) {
          es.emit('status', payload);
        }
      };

      window.__previewFetchCount = 0;
      window.__previewFetchAbortedCount = 0;
      const origFetch = window.fetch.bind(window);
      window.fetch = (input, init) => {
        const url = typeof input === 'string' ? input : input?.url || '';
        if (url.includes('/api/share/tok-sse/preview')) {
          window.__previewFetchCount += 1;
          return new Promise((_, reject) => {
            const onAbort = () => {
              window.__previewFetchAbortedCount += 1;
              reject(new DOMException('The operation was aborted.', 'AbortError'));
            };
            if (init?.signal?.aborted) {
              onAbort();
              return;
            }
            init?.signal?.addEventListener('abort', onAbort, { once: true });
          });
        }
        return origFetch(input, init);
      };
    });

    await ssePage.route('**/api/share/tok-sse/meta', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          mode: 'send',
          name: 'notes.ts',
          isDirectory: false,
          isBundle: false,
          size: 4096,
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

    await ssePage.goto(`${baseUrl}/colocated-live-regions.html?flow=share-download&token=tok-sse`, {
      waitUntil: 'domcontentloaded',
    });

    const ssePreviewBtn = ssePage.getByRole('button', { name: 'Preview notes.ts' });
    await ssePreviewBtn.waitFor({ state: 'visible' });
    await ssePreviewBtn.click();

    const sseDialog = ssePage.locator('[role="dialog"]');
    await sseDialog.waitFor({ state: 'visible' });
    await ssePage.waitForFunction(() => window.__previewFetchCount === 1);

    // Emit SSE updated with singleUse: true -> lightbox closes and in-flight code preview fetch aborts
    await ssePage.evaluate(() => {
      window.__emitShareSseStatus({ status: 'updated', singleUse: true, autoAccept: true });
    });
    await sseDialog.waitFor({ state: 'hidden' });
    await ssePage.waitForFunction(() => window.__previewFetchAbortedCount === 1);
    assert.equal(await ssePreviewBtn.count(), 0, 'Inline preview button should disappear when singleUse becomes true');

    // Re-enable previews via SSE updated, reopen lightbox, then disable via autoAccept: false
    await ssePage.evaluate(() => {
      window.__emitShareSseStatus({ status: 'updated', singleUse: false, autoAccept: true });
    });
    await ssePreviewBtn.waitFor({ state: 'visible' });
    await ssePreviewBtn.click();
    await sseDialog.waitFor({ state: 'visible' });
    await ssePage.waitForFunction(() => window.__previewFetchCount === 2);

    await ssePage.evaluate(() => {
      window.__emitShareSseStatus({ status: 'updated', singleUse: false, autoAccept: false });
    });
    await sseDialog.waitFor({ state: 'hidden' });
    await ssePage.waitForFunction(() => window.__previewFetchAbortedCount === 2);
    assert.equal(await ssePreviewBtn.count(), 0, 'Inline preview button should disappear when autoAccept becomes false');

    console.log('  [PASS] ShareDownloadPage (lightbox playback, download feedback & SSE dismissal)');
  } finally {
    await context.close();
  }
}

async function testShareLinkModal(browser, baseUrl) {
  console.log('Testing ShareLinkModal (standalone)...');
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    let pinCallCount = 0;
    let currentLink = null;

    await page.route('**/api/share-links**', async (route) => {
      const req = route.request();
      const pathname = new URL(req.url()).pathname;
      if (req.method() === 'GET') {
        if (pathname !== '/api/share-links' && currentLink) {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify(currentLink),
          });
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ links: currentLink ? [currentLink] : [] }),
        });
        return;
      }
      if (req.method() === 'DELETE') {
        currentLink = null;
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
        return;
      }
      const body = req.postDataJSON();
      let pin = null;
      if (body.requirePin) {
        pinCallCount += 1;
        pin = pinCallCount === 1 ? '4281' : '9037';
      }
      currentLink = {
        id: `link-${pinCallCount}-${body.requirePin ? 'pin' : 'open'}`,
        token: `tok-${pinCallCount}`,
        sharePath: `/s/tok-${pinCallCount}`,
        path: body.path || 'quarterly-report.pdf',
        name: 'quarterly-report.pdf',
        isDirectory: false,
        size: 245760,
        fileCount: null,
        createdAt: Date.now(),
        expiresAt: Date.now() + 3600000,
        expiresIn: body.expiresIn,
        requirePin: Boolean(body.requirePin),
        pin,
        singleUse: Boolean(body.singleUse),
        autoAccept: Boolean(body.autoAccept),
        downloadCount: 0,
        revoked: false,
        pendingRequests: [],
      };
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(currentLink),
      });
    });

    await page.goto(`${baseUrl}/colocated-live-regions.html?flow=share-link`);

    assert.equal(await page.locator('[data-testid="live-announcer-polite"]').count(), 0);

    const createBtn = page.getByRole('button', { name: 'Create Share Link' });
    await createBtn.waitFor({ state: 'visible' });

    // Pre-mounted role="status" element exists inside the PIN setting container before toggling
    const pinStatusSelector = '[data-testid="share-link-pin-status"][role="status"][aria-live="polite"][aria-atomic="true"]';
    assert.equal(await page.locator(pinStatusSelector).count(), 1);
    assert.equal(((await page.locator(pinStatusSelector).textContent()) || '').trim(), '');

    // Pre-mounted role="status" element exists in the Incoming Requests section before any request arrives
    const requestsStatusSelector = '[data-testid="share-link-requests-status"][role="status"][aria-live="polite"][aria-atomic="true"].sr-only';
    assert.equal(await page.locator(requestsStatusSelector).count(), 1);
    assert.equal(((await page.locator(requestsStatusSelector).textContent()) || '').trim(), '');

    await createBtn.click();

    const pinSwitch = page.getByRole('switch', { name: 'Require 4-digit PIN' });
    await pinSwitch.waitFor({ state: 'visible' });
    await page.waitForFunction(() => {
      const sw = document.querySelector('[role="switch"][aria-label="Require 4-digit PIN"]');
      return Boolean(
        sw &&
          !sw.hasAttribute('disabled') &&
          sw.getAttribute('aria-disabled') !== 'true' &&
          sw.getAttribute('aria-busy') !== 'true'
      );
    });

    await pinSwitch.click();
    const enabledText = await waitForStatusText(page, pinStatusSelector, '4281');
    assert.match(enabledText, /PIN.*4281/);
    await maybeScreenshot(page, 'a11y-share-link-modal-pin.png');
    await runAxeAudit(page, 'ShareLinkModal (PIN enabled)');

    await page.getByRole('button', { name: 'Regenerate PIN' }).click();
    const regenText = await waitForStatusText(page, pinStatusSelector, '9037');
    assert.match(regenText, /9037/);

    await pinSwitch.click();
    const disabledText = await waitForStatusText(page, pinStatusSelector, 'PIN protection disabled');
    assert.equal(disabledText, 'PIN protection disabled');

    // Track mutations on the colocated incoming-requests status region across polls
    await page.evaluate((sel) => {
      window.__requestStatusMutations = 0;
      const target = document.querySelector(sel);
      if (!target) return;
      const observer = new MutationObserver(() => {
        window.__requestStatusMutations += 1;
      });
      observer.observe(target, { childList: true, characterData: true, subtree: true });
    }, requestsStatusSelector);

    let pollCountWithRequest = 0;
    await page.route('**/api/share-links/*', async (route) => {
      if (route.request().method() === 'GET' && currentLink) {
        pollCountWithRequest += 1;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(currentLink),
        });
        return;
      }
      await route.fallback();
    });

    currentLink = {
      ...currentLink,
      pendingRequests: [
        {
          id: 'req-guest-1',
          deviceLabel: 'Pixel 9',
          action: 'download',
          itemIndex: null,
          summary: 'quarterly-report.pdf',
          status: 'pending',
          createdAt: Date.now(),
          expiresAt: Date.now() + 120000,
        },
      ],
    };

    await page.evaluate((linkId) => {
      window.dispatchEvent(new CustomEvent('airbridge_share_links_updated', { detail: { id: linkId } }));
    }, currentLink.id);

    const reqAnnouncement = await waitForStatusText(page, requestsStatusSelector, 'Pixel 9', 6000);
    assert.match(reqAnnouncement, /New download request from Pixel 9 for quarterly-report\.pdf/);
    await maybeScreenshot(page, 'a11y-share-link-modal-incoming-request.png');
    await runAxeAudit(page, 'ShareLinkModal (incoming request)');

    // Trigger at least 2 more refreshes with unchanged request IDs and confirm no duplicate announcement
    const targetPollCount = pollCountWithRequest + 2;
    await page.waitForFunction(() => true);
    const deadline = Date.now() + 6000;
    while (pollCountWithRequest < targetPollCount && Date.now() < deadline) {
      await page.evaluate((linkId) => {
        window.dispatchEvent(new CustomEvent('airbridge_share_links_updated', { detail: { id: linkId } }));
      }, currentLink.id);
      await page.waitForTimeout(200);
    }
    assert.ok(pollCountWithRequest >= targetPollCount, 'Expected subsequent refreshes to execute');
    const mutationCount = await page.evaluate(() => window.__requestStatusMutations);
    assert.equal(mutationCount, 1, 'Expected incoming request to announce once and stay silent on unchanged polls');

    console.log('  [PASS] ShareLinkModal');
  } finally {
    await context.close();
  }
}

async function testShareLinkModalWithProvider(browser, baseUrl) {
  console.log('Testing ShareLinkModal incoming request announcement (with LiveAnnouncerProvider)...');
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    let currentLink = {
      id: 'link-prov-1',
      token: 'tok-prov-1',
      sharePath: '/s/tok-prov-1',
      mode: 'send',
      path: 'quarterly-report.pdf',
      items: [],
      isBundle: false,
      dropFolder: null,
      name: 'quarterly-report.pdf',
      isDirectory: false,
      size: 245760,
      fileCount: null,
      createdAt: Date.now(),
      expiresAt: Date.now() + 3600000,
      expiresIn: '1h',
      requirePin: false,
      pin: null,
      singleUse: false,
      autoAccept: false,
      downloadCount: 0,
      uploadCount: 0,
      revoked: false,
      pendingRequests: [],
    };

    await page.route('**/api/share-links**', async (route) => {
      const req = route.request();
      const pathname = new URL(req.url()).pathname;
      if (req.method() === 'GET') {
        if (pathname !== '/api/share-links') {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify(currentLink),
          });
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ links: [currentLink] }),
        });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(currentLink) });
    });

    await page.goto(`${baseUrl}/colocated-live-regions.html?flow=share-link-with-provider`);

    const providerPoliteSelector = '[data-testid="live-announcer-polite"]';
    const colocatedRequestsSelector = '[data-testid="share-link-requests-status"]';
    await page.waitForSelector(providerPoliteSelector, { state: 'attached' });
    await page.waitForSelector(colocatedRequestsSelector, { state: 'attached' });

    // Deliver a new incoming request via poll
    currentLink = {
      ...currentLink,
      pendingRequests: [
        {
          id: 'req-prov-1',
          deviceLabel: 'iPad Air',
          action: 'upload',
          itemIndex: null,
          summary: '2 files',
          status: 'pending',
          createdAt: Date.now(),
          expiresAt: Date.now() + 120000,
        },
      ],
    };

    await page.evaluate((linkId) => {
      window.dispatchEvent(new CustomEvent('airbridge_share_links_updated', { detail: { id: linkId } }));
    }, currentLink.id);

    const announced = await waitForStatusText(page, providerPoliteSelector, 'iPad Air', 6000);
    assert.match(announced, /New upload request from iPad Air for 2 files/);
    const colocatedText = ((await page.locator(colocatedRequestsSelector).textContent()) || '').trim();
    assert.equal(colocatedText, '', 'Colocated status region must stay empty when LiveAnnouncerProvider is active');
    await runAxeAudit(page, 'ShareLinkModal (with LiveAnnouncerProvider)');

    console.log('  [PASS] ShareLinkModal (with LiveAnnouncerProvider)');
  } finally {
    await context.close();
  }
}

async function testShareLinkModalCustomCapAndErrors(browser, baseUrl) {
  console.log('Testing ShareLinkModal custom cap inline validation, live Save & non-reloading errors...');
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  try {
    // 1. Default Custom selection in Configure-Before-Create commits maxDownloads: 10 immediately
    const page1 = await context.newPage();
    let createdPayload1 = null;
    await page1.route('**/api/share-links**', async (route) => {
      const req = route.request();
      if (req.method() === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ links: [] }),
        });
        return;
      }
      if (req.method() === 'POST') {
        createdPayload1 = req.postDataJSON();
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            id: 'link-custom-10',
            token: 'tok-custom-10',
            sharePath: '/s/tok-custom-10',
            mode: 'send',
            path: 'quarterly-report.pdf',
            name: 'quarterly-report.pdf',
            isDirectory: false,
            size: 245760,
            fileCount: null,
            createdAt: Date.now(),
            expiresAt: Date.now() + 3600000,
            expiresIn: createdPayload1.expiresIn,
            requirePin: Boolean(createdPayload1.requirePin),
            pin: null,
            maxDownloads: createdPayload1.maxDownloads,
            singleUse: Boolean(createdPayload1.singleUse),
            autoAccept: Boolean(createdPayload1.autoAccept),
            downloadCount: 0,
            uploadCount: 0,
            revoked: false,
            pendingRequests: [],
          }),
        });
        return;
      }
      await route.fallback();
    });

    await page1.goto(`${baseUrl}/colocated-live-regions.html?flow=share-link`);
    const createBtn1 = page1.getByRole('button', { name: 'Create Share Link' });
    await createBtn1.waitFor({ state: 'visible' });

    await page1.getByRole('button', { name: 'Custom' }).click();
    const customInput1 = page1.locator('[data-testid="share-link-custom-limit-input"]');
    await customInput1.waitFor({ state: 'visible' });
    assert.equal(await customInput1.inputValue(), '10');
    assert.equal(await page1.locator('[data-testid="share-link-custom-limit-save"]').count(), 0);
    assert.equal(await page1.locator('[data-testid="share-link-limit-usage"]').textContent(), '0 / 10 used');

    await createBtn1.click();
    await page1.locator('[data-testid="share-link-custom-limit-save"]').waitFor({ state: 'visible' });
    assert.equal(createdPayload1?.maxDownloads, 10);
    await page1.close();

    // 2. Inline validation, sibling toggle preservation, live Save, and error banners
    const page = await context.newPage();
    let getListCount = 0;
    let patchCount = 0;
    let lastCreatedPayload = null;
    let lastPatchPayload = null;
    let failNextRevoke = false;
    let failNextPatchOnce = false;
    let currentLink = null;

    await page.route('**/api/share-links**', async (route) => {
      const req = route.request();
      const pathname = new URL(req.url()).pathname;
      if (req.method() === 'GET') {
        getListCount += 1;
        if (pathname !== '/api/share-links' && currentLink) {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify(currentLink),
          });
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ links: currentLink ? [currentLink] : [] }),
        });
        return;
      }
      if (req.method() === 'POST') {
        lastCreatedPayload = req.postDataJSON();
        currentLink = {
          id: 'link-custom-25',
          token: 'tok-custom-25',
          sharePath: '/s/tok-custom-25',
          mode: 'send',
          path: 'quarterly-report.pdf',
          name: 'quarterly-report.pdf',
          isDirectory: false,
          size: 245760,
          fileCount: null,
          createdAt: Date.now(),
          expiresAt: Date.now() + 86400000,
          expiresIn: lastCreatedPayload.expiresIn,
          requirePin: Boolean(lastCreatedPayload.requirePin),
          pin: lastCreatedPayload.requirePin ? '4281' : null,
          maxDownloads: lastCreatedPayload.maxDownloads,
          singleUse: Boolean(lastCreatedPayload.singleUse),
          autoAccept: Boolean(lastCreatedPayload.autoAccept),
          downloadCount: 0,
          uploadCount: 0,
          revoked: false,
          pendingRequests: [],
        };
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(currentLink),
        });
        return;
      }
      if (req.method() === 'PATCH') {
        patchCount += 1;
        if (failNextPatchOnce) {
          failNextPatchOnce = false;
          await route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'Temporary server error updating link' }),
          });
          return;
        }
        lastPatchPayload = req.postDataJSON();
        currentLink = {
          ...currentLink,
          expiresIn: lastPatchPayload.expiresIn,
          requirePin: Boolean(lastPatchPayload.requirePin),
          pin: lastPatchPayload.requirePin ? (currentLink.pin || '4281') : null,
          maxDownloads: lastPatchPayload.maxDownloads,
          singleUse: Boolean(lastPatchPayload.singleUse),
          autoAccept: Boolean(lastPatchPayload.autoAccept),
        };
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(currentLink),
        });
        return;
      }
      if (req.method() === 'DELETE') {
        if (failNextRevoke) {
          failNextRevoke = false;
          await route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'Could not revoke share link right now' }),
          });
          return;
        }
        currentLink = null;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true }),
        });
        return;
      }
      await route.fallback();
    });

    await page.goto(`${baseUrl}/colocated-live-regions.html?flow=share-link`);
    const createBtn = page.getByRole('button', { name: 'Create Share Link' });
    await createBtn.waitFor({ state: 'visible' });
    const initialGetCount = getListCount;

    // Persistent custom-limit alert LiveStatusRegion is pre-mounted empty (sr-only) even before clicking Custom
    const inlineError = page.locator(
      '[data-testid="share-link-custom-limit-error"][role="alert"][aria-live="assertive"][aria-atomic="true"]'
    );
    assert.equal(await inlineError.count(), 1, 'Custom limit error LiveStatusRegion must be pre-mounted');
    assert.equal(await inlineError.evaluate((el) => el.classList.contains('sr-only')), true);
    assert.equal(((await inlineError.textContent()) || '').trim(), '');

    await page.getByRole('button', { name: 'Custom' }).click();
    const customInput = page.locator('[data-testid="share-link-custom-limit-input"]');
    const modalError = page.locator('[data-testid="share-link-error"]');

    // Invalid value: 0
    await customInput.fill('0');
    await page.waitForFunction(
      () => {
        const el = document.querySelector('[data-testid="share-link-custom-limit-error"]');
        return Boolean(el && !el.classList.contains('sr-only') && (el.textContent || '').trim().length > 0);
      }
    );
    assert.equal(await customInput.getAttribute('aria-invalid'), 'true');
    const errorId = await inlineError.getAttribute('id');
    assert.ok(errorId);
    assert.equal(await customInput.getAttribute('aria-describedby'), errorId);
    assert.equal(await createBtn.isDisabled(), true);
    assert.equal(((await modalError.textContent()) || '').trim(), '');
    assert.equal(await modalError.getByRole('button', { name: 'Retry' }).count(), 0);
    assert.equal(getListCount, initialGetCount, 'Validation error must not reload modal');
    await maybeScreenshot(page, 'a11y-share-link-custom-invalid.png');
    await runAxeAudit(page, 'ShareLinkModal (custom limit invalid inline)');

    // Invalid value: 1001
    await customInput.fill('1001');
    assert.equal(await inlineError.isVisible(), true);
    assert.equal(await createBtn.isDisabled(), true);

    // Valid value: 25 + toggle sibling settings
    await customInput.fill('25');
    await page.waitForFunction(
      () => {
        const el = document.querySelector('[data-testid="share-link-custom-limit-error"]');
        return Boolean(el && el.classList.contains('sr-only') && (el.textContent || '').trim() === '');
      }
    );
    assert.equal(await customInput.getAttribute('aria-invalid'), null);
    assert.equal(await page.locator('[data-testid="share-link-limit-usage"]').textContent(), '0 / 25 used');
    assert.equal(await createBtn.isDisabled(), false);

    await page.getByRole('button', { name: '24h' }).click();
    await page.getByRole('switch', { name: 'Require 4-digit PIN' }).click();
    assert.equal(await customInput.inputValue(), '25');
    await maybeScreenshot(page, 'a11y-share-link-custom-valid.png');
    await runAxeAudit(page, 'ShareLinkModal (custom limit valid draft)');

    await createBtn.click();
    const saveBtn = page.locator('[data-testid="share-link-custom-limit-save"]');
    await saveBtn.waitFor({ state: 'visible' });
    assert.equal(lastCreatedPayload?.maxDownloads, 25);
    assert.equal(lastCreatedPayload?.expiresIn, '24h');
    assert.equal(lastCreatedPayload?.requirePin, true);

    // Live-link mode: Save disabled when unchanged
    assert.equal(await saveBtn.isDisabled(), true);
    assert.equal(patchCount, 0);

    // Typing 15 does not PATCH on keystroke and enables Save
    await customInput.fill('15');
    assert.equal(patchCount, 0);
    assert.equal(await saveBtn.isDisabled(), false);

    // Toggling sibling setting preserves unsubmitted '15' draft
    await page.getByRole('switch', { name: 'Auto-accept access' }).click();
    await page.waitForFunction(() => {
      const sw = document.querySelector('[role="switch"][aria-label="Auto-accept access"]');
      return (
        sw?.getAttribute('aria-checked') === 'true' &&
        !sw?.hasAttribute('disabled') &&
        sw?.getAttribute('aria-disabled') !== 'true' &&
        sw?.getAttribute('aria-busy') !== 'true'
      );
    });
    assert.equal(patchCount, 1);
    assert.equal(lastPatchPayload?.maxDownloads, 25);
    assert.equal(await customInput.inputValue(), '15');
    assert.equal(await saveBtn.isDisabled(), false);

    // Explicit Save persists 15
    await saveBtn.click();
    await page.waitForFunction(() => {
      const usage = document.querySelector('[data-testid="share-link-limit-usage"]');
      return usage?.textContent?.includes('0 / 15');
    });
    assert.equal(lastPatchPayload?.maxDownloads, 15);
    assert.equal(await saveBtn.isDisabled(), true);

    // Non-retryable revoke error shows dismissible banner with no Retry button
    failNextRevoke = true;
    await page.getByRole('button', { name: 'Revoke' }).click();
    await page.waitForFunction(() => {
      const el = document.querySelector('[data-testid="share-link-error"]');
      return el?.textContent?.includes('Could not revoke share link right now');
    });
    assert.equal(await modalError.getByRole('button', { name: 'Retry' }).count(), 0);
    const dismissBtn = page.locator('[data-testid="share-link-error-dismiss"]');
    await dismissBtn.waitFor({ state: 'visible' });
    await dismissBtn.click();
    assert.equal(((await modalError.textContent()) || '').trim(), '');
    assert.equal(getListCount, initialGetCount, 'Dismissing revoke error must not reload modal');

    // Real network PATCH error shows Retry button and retries only that PATCH
    failNextPatchOnce = true;
    const patchesBeforeFail = patchCount;
    await page.getByRole('button', { name: '7d' }).click();
    await page.waitForFunction(() => {
      const el = document.querySelector('[data-testid="share-link-error"]');
      return el?.textContent?.includes('Temporary server error updating link');
    });
    const retryBtn = modalError.getByRole('button', { name: 'Retry' });
    await retryBtn.waitFor({ state: 'visible' });
    await retryBtn.click();
    await page.waitForFunction(() => {
      const el = document.querySelector('[data-testid="share-link-error"]');
      return ((el?.textContent) || '').trim() === '';
    });
    assert.equal(patchCount, patchesBeforeFail + 2);
    assert.equal(lastPatchPayload?.expiresIn, '7d');
    assert.equal(getListCount, initialGetCount, 'Retrying failed update must not reload modal');

    console.log('  [PASS] ShareLinkModal custom cap inline validation, live Save & non-reloading errors');
  } finally {
    await context.close();
  }
}

async function testShareDownloadReceiveExhausted(browser, baseUrl) {
  console.log('Testing ShareDownloadPage receive-link exhaustion (SSE & HTTP 410)...');
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  try {
    // 1. Live SSE exhausted event on receive link
    const page = await context.newPage();
    await page.addInitScript(() => {
      const instances = [];
      class MockEventSource {
        constructor(url) {
          this.url = url;
          this.listeners = new Map();
          this.closed = false;
          instances.push(this);
        }
        addEventListener(type, fn) {
          if (!this.listeners.has(type)) this.listeners.set(type, new Set());
          this.listeners.get(type).add(fn);
        }
        removeEventListener(type, fn) {
          this.listeners.get(type)?.delete(fn);
        }
        emit(type, data) {
          const ev = new MessageEvent(type, { data: typeof data === 'string' ? data : JSON.stringify(data) });
          for (const fn of this.listeners.get(type) || []) fn(ev);
        }
        close() {
          this.closed = true;
        }
      }
      window.__mockEventSources = instances;
      window.EventSource = MockEventSource;
    });

    await page.route('**/api/share/tok-recv-sse/meta', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          mode: 'receive',
          name: 'Guest Dropbox',
          isDirectory: false,
          isBundle: false,
          size: 0,
          fileCount: null,
          items: [],
          expiresAt: Date.now() + 3600000,
          requirePin: false,
          maxDownloads: 2,
          singleUse: false,
          autoAccept: true,
          downloadCount: 0,
          uploadCount: 1,
          verified: true,
        }),
      });
    });

    await page.goto(`${baseUrl}/colocated-live-regions.html?flow=share-download&token=tok-recv-sse`);
    await page.getByRole('heading', { name: 'Send Files to Host' }).waitFor({ state: 'visible' });
    await page.waitForFunction(() => (window.__mockEventSources?.length || 0) >= 1);

    await page.evaluate(() => {
      window.__mockEventSources[0].emit('status', {
        status: 'exhausted',
        uploadCount: 2,
        maxDownloads: 2,
      });
    });

    const heading = page.locator('h1');
    await heading.filter({ hasText: 'Upload Limit Reached' }).waitFor({ state: 'visible' });
    const bodyText = await page.locator('main').textContent();
    assert.match(bodyText || '', /This receive link has reached its upload limit/);
    await maybeScreenshot(page, 'a11y-share-download-receive-exhausted.png');
    await runAxeAudit(page, 'ShareDownloadPage (receive SSE exhausted)');
    await page.close();

    // 2. Direct HTTP 410 load on already-exhausted receive link
    const page410 = await context.newPage();
    await page410.route('**/api/share/tok-recv-410/meta', async (route) => {
      await route.fulfill({
        status: 410,
        contentType: 'application/json',
        body: JSON.stringify({
          status: 'exhausted',
          mode: 'receive',
          error: 'This single-use receive link has already been used',
        }),
      });
    });

    await page410.goto(`${baseUrl}/colocated-live-regions.html?flow=share-download&token=tok-recv-410`);
    await page410.locator('h1').filter({ hasText: 'Upload Limit Reached' }).waitFor({ state: 'visible' });
    const bodyText410 = await page410.locator('main').textContent();
    assert.match(bodyText410 || '', /This single-use receive link has already been used/);
    await page410.close();

    console.log('  [PASS] ShareDownloadPage receive-link exhaustion (SSE & HTTP 410)');
  } finally {
    await context.close();
  }
}

async function testFileTransferSaveFolderError(browser, baseUrl) {
  console.log('Testing FileTransfer save-folder validation error binding (standalone)...');
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();

    await page.route('**/api/share-links**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ links: [] }),
      });
    });

    await page.goto(`${baseUrl}/colocated-live-regions.html?flow=file-transfer`);

    assert.equal(await page.locator('[data-testid="live-announcer-polite"]').count(), 0);

    const folderPill = page.locator('[data-testid="vault-folder-pill"]');
    await folderPill.waitFor({ state: 'visible' });
    await folderPill.click();

    const folderInput = page.locator('#vault-folder-path-input');
    await folderInput.waitFor({ state: 'visible' });

    // Initial state: valid, no aria-describedby, and persistent empty sr-only alert container
    assert.equal(await folderInput.getAttribute('aria-invalid'), 'false');
    assert.equal(await folderInput.getAttribute('aria-describedby'), null);
    const errorEl = page.locator('#vault-folder-error[role="alert"][aria-live="assertive"][aria-atomic="true"][data-testid="vault-folder-error"]');
    assert.equal(await errorEl.count(), 1, '#vault-folder-error must be pre-mounted as a persistent LiveStatusRegion');
    assert.equal(await errorEl.evaluate((el) => el.classList.contains('sr-only')), true);
    assert.equal(((await errorEl.textContent()) || '').trim(), '');

    // Submit an invalid directory path
    await folderInput.fill('/tmp/invalid-vault-dir');
    await page.getByRole('button', { name: 'Save Folder' }).click();

    await waitForActiveLiveRegion(errorEl);
    assert.equal(await errorEl.evaluate((el) => el.classList.contains('sr-only')), false);
    assert.equal((await errorEl.textContent())?.trim(), 'Directory does not exist or is not writable');
    assert.equal(await folderInput.getAttribute('aria-invalid'), 'true');
    assert.equal(await folderInput.getAttribute('aria-describedby'), 'vault-folder-error');
    await maybeScreenshot(page, 'a11y-file-transfer-folder-error.png');
    await runAxeAudit(page, 'FileTransfer (save-folder error)');

    // Editing the input clears the error, resets aria-invalid="false", removes aria-describedby, and keeps the persistent region mounted
    await folderInput.fill('/tmp/airbridge-vault-next');
    await page.waitForFunction(() => {
      const el = document.querySelector('#vault-folder-error');
      return Boolean(el && el.classList.contains('sr-only') && (el.textContent || '').trim() === '');
    });
    assert.equal(await errorEl.count(), 1);
    assert.equal(await folderInput.getAttribute('aria-invalid'), 'false');
    assert.equal(await folderInput.getAttribute('aria-describedby'), null);
    await runAxeAudit(page, 'FileTransfer (save-folder error cleared)');

    console.log('  [PASS] FileTransfer (save-folder error binding)');
  } finally {
    await context.close();
  }
}

async function testFolderBrowser(browser, baseUrl) {
  console.log('Testing FolderBrowser (standalone)...');
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/colocated-live-regions.html?flow=folder-browser`);

    assert.equal(await page.locator('[data-testid="live-announcer-polite"]').count(), 0);

    const searchInput = page.getByLabel('Search files in ProjectDocs');
    await searchInput.waitFor({ state: 'visible' });

    // Pre-mounted sr-only role="status" element exists near the search bar
    const searchStatusSelector = '[data-testid="folder-search-status"][role="status"][aria-live="polite"][aria-atomic="true"].sr-only';
    assert.equal(await page.locator(searchStatusSelector).count(), 1);

    // Metadata paragraph must NOT have aria-live
    const metadataHasAriaLive = await page.evaluate(() => {
      const paragraphs = Array.from(document.querySelectorAll('p'));
      return paragraphs.some((p) => p.textContent?.includes('3 files') && p.hasAttribute('aria-live'));
    });
    assert.equal(metadataHasAriaLive, false, 'Metadata paragraph must not have aria-live');

    // No announcement on initial render
    await page.waitForTimeout(350);
    assert.equal((await page.locator(searchStatusSelector).textContent()) || '', '');

    await searchInput.fill('report');
    // Debounced: should still be empty at 100ms
    await page.waitForTimeout(100);
    assert.equal((await page.locator(searchStatusSelector).textContent()) || '', '');

    const matchText = await waitForStatusText(page, searchStatusSelector, '1 matching file');
    assert.match(matchText, /1 matching file in ProjectDocs/);

    await searchInput.fill('nonexistent');
    const emptyText = await waitForStatusText(page, searchStatusSelector, 'No matching files');
    assert.match(emptyText, /No matching files in ProjectDocs for "nonexistent"/);
    await runAxeAudit(page, 'FolderBrowser (no matches)');

    await page.getByRole('button', { name: 'Clear folder search' }).click();
    const clearedText = await waitForStatusText(page, searchStatusSelector, 'Search cleared');
    assert.match(clearedText, /Search cleared\. Showing all 3 files in ProjectDocs/);

    console.log('  [PASS] FolderBrowser');
  } finally {
    await context.close();
  }
}

async function testOfficeSecuritySettingsModal(browser, baseUrl) {
  console.log('Testing OfficeSecuritySettingsModal (standalone)...');
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();

    const auditDetail = 'Blocked cross-site request from https://untrusted.example on corporate Wi-Fi';
    await page.route('**/api/office/security-audit**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          events: [
            {
              id: 'audit-evt-1',
              type: 'sec_fetch_blocked',
              ip: '192.168.1.99',
              timestamp: '2026-12-22T10:00:00.000Z',
              detail: auditDetail,
            },
          ],
        }),
      });
    });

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
            interfaceFilterMode: 'none',
            interfacePatterns: [],
          },
          activeRuntime: {
            httpPort: 5050,
            httpsEnabled: true,
            httpsPort: 5443,
          },
          restartRequired: false,
          preview: {
            allIps: [{ address: '192.168.1.42', interface: 'en0', isWifi: true }],
          },
        }),
      });
    });

    await page.goto(`${baseUrl}/colocated-live-regions.html?flow=office-security-settings`);
    await page.getByRole('dialog').waitFor({ state: 'visible' });

    // Verify LiveAnnouncerProvider is NOT mounted
    assert.equal(await page.locator('[data-testid="live-announcer-polite"]').count(), 0);

    // Audit event detail toggle button derives its accessible name from visible detail text (WCAG 2.2 SC 2.5.3)
    const auditDetailBtn = page.getByRole('button', { name: auditDetail, exact: true });
    await auditDetailBtn.waitFor({ state: 'visible' });
    assert.equal(await auditDetailBtn.getAttribute('aria-label'), null);
    assert.equal(await auditDetailBtn.getAttribute('aria-expanded'), 'false');
    await auditDetailBtn.click();
    assert.equal(await auditDetailBtn.getAttribute('aria-expanded'), 'true');
    assert.equal(await auditDetailBtn.getAttribute('aria-label'), null);
    await runAxeAudit(page, 'OfficeSecuritySettingsModal (audit detail expanded)');
    await auditDetailBtn.click();
    assert.equal(await auditDetailBtn.getAttribute('aria-expanded'), 'false');

    // Security tab: defaultFolderError container is pre-mounted and empty before validation fails
    const folderErrSelector = '[data-testid="default-folder-error"][role="alert"][aria-live="assertive"][aria-atomic="true"]';
    await page.waitForSelector(folderErrSelector, { state: 'attached' });
    assert.equal(await page.locator(folderErrSelector).count(), 1);
    assert.equal(((await page.locator(folderErrSelector).textContent()) || '').trim(), '');
    assert.ok(((await page.locator(folderErrSelector).getAttribute('class')) || '').includes('sr-only'));

    const folderInput = page.getByRole('textbox', { name: /Save Folder/i });
    await folderInput.fill('/tmp/invalid-default-folder');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    const folderErrText = await waitForStatusText(page, folderErrSelector, 'Directory does not exist or is not writable');
    assert.match(folderErrText, /Directory does not exist or is not writable/);
    assert.ok(!((await page.locator(folderErrSelector).getAttribute('class')) || '').includes('sr-only'));
    await runAxeAudit(page, 'OfficeSecuritySettingsModal (security folder error)');

    // Switch to Network tab
    await page.getByRole('tab', { name: 'Network', exact: true }).click();

    const allIgnoredSelector = '[data-testid="network-all-ignored-status"][role="status"][aria-live="polite"][aria-atomic="true"]';
    const restartSelector = '[data-testid="network-restart-status"][role="status"][aria-live="polite"][aria-atomic="true"]';
    const netErrorSelector = '[data-testid="network-settings-error"][role="alert"][aria-live="assertive"][aria-atomic="true"]';

    // All three live regions are pre-mounted, empty, and visually hidden before states activate
    for (const sel of [allIgnoredSelector, restartSelector, netErrorSelector]) {
      await page.waitForSelector(sel, { state: 'attached' });
      assert.equal(await page.locator(sel).count(), 1, `Expected 1 persistent node for ${sel}`);
      assert.equal(((await page.locator(sel).textContent()) || '').trim(), '', `Expected empty initial text for ${sel}`);
      assert.ok(((await page.locator(sel).getAttribute('class')) || '').includes('sr-only'), `Expected sr-only while empty for ${sel}`);
    }

    // Trigger netError via invalid pattern
    const patternInput = page.getByLabel('Add IP pattern or adapter');
    await patternInput.fill('invalid pattern!!!');
    await page.getByRole('button', { name: 'Add', exact: true }).click();
    const netErrorText = await waitForStatusText(page, netErrorSelector, 'Invalid pattern');
    assert.match(netErrorText, /Invalid pattern/);
    assert.ok(!((await page.locator(netErrorSelector).getAttribute('class')) || '').includes('sr-only'));

    // Trigger adapterPreview.allIgnored via blocklist matching all detected adapters
    await page.getByRole('button', { name: 'Blocklist' }).click();
    await patternInput.fill('192.168.1.*');
    await page.getByRole('button', { name: 'Add', exact: true }).click();
    const allIgnoredText = await waitForStatusText(page, allIgnoredSelector, 'All detected adapters are excluded');
    assert.match(allIgnoredText, /192\.168\.1\.42/);
    assert.ok(!((await page.locator(allIgnoredSelector).getAttribute('class')) || '').includes('sr-only'));
    assert.equal(((await page.locator(netErrorSelector).textContent()) || '').trim(), '');

    // Trigger showRestartBanner via HTTP port change
    const httpPortInput = page.locator('#airbridge-http-port');
    await httpPortInput.fill('5060');
    const restartText = await waitForStatusText(page, restartSelector, 'Restart required');
    assert.match(restartText, /Restart required/);
    assert.ok(!((await page.locator(restartSelector).getAttribute('class')) || '').includes('sr-only'));

    await maybeScreenshot(page, 'a11y-office-security-network-alerts.png');
    await runAxeAudit(page, 'OfficeSecuritySettingsModal (network alerts active)');

    console.log('  [PASS] OfficeSecuritySettingsModal');
  } finally {
    await context.close();
  }
}

async function testOfficeSecurityNetworkSettingsStates(browser, baseUrl) {
  console.log('Testing OfficeSecuritySettingsModal network defaults, load guards, retry, and adapter refresh...');
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();

    await page.route('**/api/office/security-audit**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ events: [] }),
      });
    });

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

    let getCount = 0;
    let releaseInitialGet;
    const initialGetGate = new Promise((resolve) => {
      releaseInitialGet = resolve;
    });

    await page.route('**/api/network-settings', async (route) => {
      if (route.request().method() !== 'GET') {
        await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Unexpected POST' }) });
        return;
      }
      getCount += 1;
      if (getCount === 1) {
        // Hold first GET open to verify pending load guards, then fail with 500
        await initialGetGate;
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Database unavailable' }),
        });
        return;
      }
      if (getCount === 2) {
        // Retry succeeds with persisted host settings (HTTPS disabled)
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            networkSettings: {
              httpPort: 5050,
              httpsEnabled: false,
              httpsPort: 5443,
              interfaceFilterMode: 'blocklist',
              interfacePatterns: ['docker0'],
            },
            activeRuntime: {
              httpPort: 5050,
              httpsEnabled: false,
              httpsPort: null,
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
        return;
      }
      // Adapters-only refresh returns updated adapter list alongside older persisted settings
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          networkSettings: {
            httpPort: 5050,
            httpsEnabled: false,
            httpsPort: 5443,
            interfaceFilterMode: 'blocklist',
            interfacePatterns: ['docker0'],
          },
          activeRuntime: {
            httpPort: 5050,
            httpsEnabled: false,
            httpsPort: null,
          },
          restartRequired: false,
          preview: {
            allIps: [
              { address: '192.168.1.42', interface: 'en0', isWifi: true },
              { address: '10.0.0.88', interface: 'en1', isWifi: false },
            ],
          },
        }),
      });
    });

    // 1. Mount with serverInfo.httpsPort === null while GET /api/network-settings is pending
    await page.goto(`${baseUrl}/colocated-live-regions.html?flow=office-security-settings&httpsPort=null`);
    await page.getByRole('dialog').waitFor({ state: 'visible' });
    await page.getByRole('tab', { name: 'Network', exact: true }).click();

    const restartSelector = '[data-testid="network-restart-status"][role="status"][aria-live="polite"][aria-atomic="true"]';
    const netErrorSelector = '[data-testid="network-settings-error"][role="alert"][aria-live="assertive"][aria-atomic="true"]';

    // No false restart banner when serverInfo.httpsPort is null
    assert.equal(((await page.locator(restartSelector).textContent()) || '').trim(), '');
    assert.ok(((await page.locator(restartSelector).getAttribute('class')) || '').includes('sr-only'));

    const httpPortInput = page.locator('#airbridge-http-port');
    const httpsSwitch = page.getByRole('switch', { name: 'Toggle HTTPS Encryption' });
    const httpsPortInput = page.locator('#airbridge-https-port');
    const offModeBtn = page.getByRole('button', { name: 'Off', exact: true });
    const allowlistBtn = page.getByRole('button', { name: 'Allowlist', exact: true });
    const blocklistBtn = page.getByRole('button', { name: 'Blocklist', exact: true });
    const patternInput = page.getByLabel('Add IP pattern or adapter');
    const addBtn = page.getByRole('button', { name: 'Add', exact: true });
    const saveBtn = page.getByRole('button', { name: 'Save Network Settings', exact: true });
    const refreshBtn = page.getByRole('button', { name: 'Refresh', exact: true });

    // 2. Verify HTTPS defaults to off and all inputs + Save stay disabled while GET is pending
    assert.equal(await httpsSwitch.getAttribute('aria-checked'), 'false');
    assert.equal(await httpPortInput.isDisabled(), true);
    assert.equal(await httpsSwitch.isDisabled(), true);
    assert.equal(await httpsPortInput.isDisabled(), true);
    assert.equal(await offModeBtn.isDisabled(), true);
    assert.equal(await allowlistBtn.isDisabled(), true);
    assert.equal(await blocklistBtn.isDisabled(), true);
    assert.equal(await patternInput.isDisabled(), true);
    assert.equal(await addBtn.isDisabled(), true);
    assert.equal(await saveBtn.isDisabled(), true);
    assert.equal(await refreshBtn.isDisabled(), true);

    // 3. Release initial GET as 500 error -> error + Retry shown, inputs + Save stay disabled
    releaseInitialGet();
    const loadErrText = await waitForStatusText(page, netErrorSelector, 'Database unavailable');
    assert.match(loadErrText, /Database unavailable/);
    const retryBtn = page.locator(netErrorSelector).getByRole('button', { name: 'Retry', exact: true });
    await retryBtn.waitFor({ state: 'visible' });
    assert.equal(await httpPortInput.isDisabled(), true);
    assert.equal(await httpsSwitch.isDisabled(), true);
    assert.equal(await saveBtn.isDisabled(), true);
    assert.equal(await refreshBtn.isDisabled(), false);

    await runAxeAudit(page, 'OfficeSecuritySettingsModal (network load error + retry)');

    // Click Retry -> succeeds with persisted settings and enables inputs
    await retryBtn.click();
    await page.locator('button[aria-label="Remove docker0"]').waitFor({ state: 'visible' });
    assert.equal(((await page.locator(netErrorSelector).textContent()) || '').trim(), '');
    assert.equal(((await page.locator(restartSelector).textContent()) || '').trim(), '');
    assert.equal(await httpPortInput.isDisabled(), false);
    assert.equal(await httpsSwitch.isDisabled(), false);
    assert.equal(await saveBtn.isDisabled(), false);
    assert.equal(await blocklistBtn.getAttribute('aria-pressed'), 'true');
    assert.equal(await httpsSwitch.getAttribute('aria-checked'), 'false');

    // 4. Edit unsaved drafts, then Refresh adapters -> new adapter appears without resetting drafts
    await httpPortInput.fill('5080');
    await httpsSwitch.click();
    await patternInput.fill('utun*');
    await addBtn.click();
    await page.locator('button[aria-label="Remove utun*"]').waitFor({ state: 'visible' });

    await refreshBtn.click();
    await page.locator('text=en1 · 10.0.0.88').waitFor({ state: 'visible' });
    assert.equal(await httpPortInput.inputValue(), '5080');
    assert.equal(await httpsSwitch.getAttribute('aria-checked'), 'true');
    assert.equal(await blocklistBtn.getAttribute('aria-pressed'), 'true');
    assert.equal(await page.locator('button[aria-label="Remove utun*"]').count(), 1);
    assert.equal(await page.locator('button[aria-label="Remove docker0"]').count(), 1);
    assert.equal(getCount, 3);

    await runAxeAudit(page, 'OfficeSecuritySettingsModal (network adapters refreshed)');

    // 5. Verify Refresh after initial load failure triggers full recovery load
    const recoveryPage = await context.newPage();
    await recoveryPage.route('**/api/office/security-audit**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ events: [] }) });
    });
    await recoveryPage.route('**/api/network-settings/autostart', async (route) => {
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
    let recoveryGets = 0;
    await recoveryPage.route('**/api/network-settings', async (route) => {
      recoveryGets += 1;
      if (recoveryGets === 1) {
        await route.abort('failed');
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          networkSettings: {
            httpPort: 5099,
            httpsEnabled: false,
            httpsPort: 5443,
            interfaceFilterMode: 'allowlist',
            interfacePatterns: ['en0'],
          },
          activeRuntime: { httpPort: 5050, httpsEnabled: false, httpsPort: null },
          restartRequired: true,
          preview: { allIps: [{ address: '192.168.1.42', interface: 'en0', isWifi: true }] },
        }),
      });
    });
    await recoveryPage.goto(`${baseUrl}/colocated-live-regions.html?flow=office-security-settings&httpsPort=null`);
    await recoveryPage.getByRole('dialog').waitFor({ state: 'visible' });
    await recoveryPage.getByRole('tab', { name: 'Network', exact: true }).click();
    await waitForStatusText(recoveryPage, netErrorSelector, 'Failed to load network settings');
    assert.equal(await recoveryPage.getByRole('button', { name: 'Save Network Settings', exact: true }).isDisabled(), true);

    await recoveryPage.getByRole('button', { name: 'Refresh', exact: true }).click();
    await recoveryPage.locator('button[aria-label="Remove en0"]').waitFor({ state: 'visible' });
    assert.equal(await recoveryPage.locator('#airbridge-http-port').inputValue(), '5099');
    assert.equal(await recoveryPage.getByRole('button', { name: 'Save Network Settings', exact: true }).isDisabled(), false);

    console.log('  [PASS] OfficeSecuritySettingsModal (network defaults, load guards, retry, refresh)');
  } finally {
    await context.close();
  }
}

async function testStagingQueueCard(browser, baseUrl) {
  console.log('Testing StagingQueueCard (standalone)...');
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/colocated-live-regions.html?flow=staging-queue`);

    // Verify LiveAnnouncerProvider is NOT mounted
    assert.equal(await page.locator('[data-testid="live-announcer-polite"]').count(), 0);

    const alertSelector = '[data-testid="staging-capacity-alert"][role="alert"][aria-live="assertive"][aria-atomic="true"]';
    const warningSelector = '[data-testid="staging-capacity-warning"][role="status"][aria-live="polite"][aria-atomic="true"]';

    // Both containers exist persistently before thresholds trigger
    await page.waitForSelector(alertSelector, { state: 'attached' });
    await page.waitForSelector(warningSelector, { state: 'attached' });
    assert.equal(await page.locator(alertSelector).count(), 1);
    assert.equal(await page.locator(warningSelector).count(), 1);
    assert.equal(((await page.locator(alertSelector).textContent()) || '').trim(), '');
    assert.equal(((await page.locator(warningSelector).textContent()) || '').trim(), '');
    assert.ok(((await page.locator(alertSelector).getAttribute('class')) || '').includes('sr-only'));
    assert.ok(((await page.locator(warningSelector).getAttribute('class')) || '').includes('sr-only'));

    const sendBtn = page.locator('[data-testid="staging-send-btn"]');
    assert.equal(await sendBtn.isDisabled(), false);

    // Cross near-capacity threshold (>= 85%)
    await page.getByRole('button', { name: 'Add 700 MB file' }).click();
    const warningText = await waitForStatusText(page, warningSelector, 'Host storage is nearly full');
    assert.match(warningText, /90% of available space/);
    assert.ok(!((await page.locator(warningSelector).getAttribute('class')) || '').includes('sr-only'));
    assert.equal(((await page.locator(alertSelector).textContent()) || '').trim(), '');
    assert.equal(await sendBtn.isDisabled(), false);
    await runAxeAudit(page, 'StagingQueueCard (near capacity)');

    // Cross over-capacity threshold (> 100%)
    await page.getByRole('button', { name: 'Add 200 MB file' }).click();
    const alertText = await waitForStatusText(page, alertSelector, 'Not enough space on host');
    assert.match(alertText, /Not enough space on host/);
    assert.ok(!((await page.locator(alertSelector).getAttribute('class')) || '').includes('sr-only'));
    assert.equal(((await page.locator(warningSelector).textContent()) || '').trim(), '');
    assert.ok(((await page.locator(warningSelector).getAttribute('class')) || '').includes('sr-only'));
    assert.equal(await sendBtn.isDisabled(), true);

    await maybeScreenshot(page, 'a11y-staging-queue-capacity-alert.png');
    await runAxeAudit(page, 'StagingQueueCard (over capacity)');

    console.log('  [PASS] StagingQueueCard');
  } finally {
    await context.close();
  }
}

async function testTransferTray(browser, baseUrl) {
  console.log('Testing TransferTray (standalone)...');
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/colocated-live-regions.html?flow=transfer-tray`);

    // Verify LiveAnnouncerProvider is NOT mounted
    assert.equal(await page.locator('[data-testid="live-announcer-polite"]').count(), 0);

    const pauseStatusSelector = '[data-testid="transfer-tray-pause-status"][role="status"][aria-live="polite"][aria-atomic="true"].sr-only';
    await page.waitForSelector(pauseStatusSelector, { state: 'attached' });
    assert.equal(await page.locator(pauseStatusSelector).count(), 1);
    assert.equal(((await page.locator(pauseStatusSelector).textContent()) || '').trim(), '');

    // Observe mutations on the pause status live region
    await page.evaluate((sel) => {
      window.__transferPauseMutations = 0;
      const target = document.querySelector(sel);
      if (!target) return;
      const observer = new MutationObserver(() => {
        window.__transferPauseMutations += 1;
      });
      observer.observe(target, { childList: true, characterData: true, subtree: true });
    }, pauseStatusSelector);

    // Active progress ticks must NOT mutate or announce in the live region
    const tickBtn = page.getByRole('button', { name: 'Tick Progress' });
    await tickBtn.click();
    await tickBtn.click();
    await tickBtn.click();
    assert.equal(await page.evaluate(() => window.__transferPauseMutations), 0, 'Progress ticks must not announce');
    assert.equal(((await page.locator(pauseStatusSelector).textContent()) || '').trim(), '');

    // Manual pause announces once without progress percentages or speed
    await page.getByRole('button', { name: 'Pause Manually' }).click();
    const manualPauseText = await waitForStatusText(page, pauseStatusSelector, 'project-archive.zip paused');
    assert.equal(manualPauseText.trim(), 'project-archive.zip paused');
    assert.ok(!manualPauseText.includes('%'), 'Pause announcement must not include progress percentage');
    assert.ok(!manualPauseText.includes('MB/s'), 'Pause announcement must not include speed');
    const mutationsAfterManual = await page.evaluate(() => window.__transferPauseMutations);
    assert.equal(mutationsAfterManual, 1, 'Expected single mutation for manual pause');

    // Unrelated rerenders while paused must not duplicate announcements
    await page.getByRole('button', { name: 'Rerender While Paused' }).click();
    assert.equal(await page.evaluate(() => window.__transferPauseMutations), 1, 'Expected no duplicate mutation while paused');

    // Offline pause announces transition cleanly
    await page.getByRole('button', { name: 'Pause Offline' }).click();
    const offlinePauseText = await waitForStatusText(page, pauseStatusSelector, 'paused (offline)');
    assert.equal(offlinePauseText.trim(), 'project-archive.zip paused (offline)');
    assert.ok(!offlinePauseText.includes('%'), 'Offline pause announcement must not include progress percentage');
    assert.equal(await page.evaluate(() => window.__transferPauseMutations), 2, 'Expected single mutation for offline pause');

    await maybeScreenshot(page, 'a11y-transfer-tray-paused.png');
    await runAxeAudit(page, 'TransferTray (paused offline)');

    console.log('  [PASS] TransferTray');
  } finally {
    await context.close();
  }
}

async function testPairingQrLiveRegions(browser, baseUrl) {
  console.log('Testing Pairing QR live regions & auto-refresh (DevicePairingQR + FirstRunPairingStage)...');
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();

    let callCount = 0;
    let failPairingCode = false;
    let releaseFirst;
    const firstGate = new Promise((resolve) => {
      releaseFirst = resolve;
    });

    await page.route('**/api/office/pairing-code**', async (route) => {
      if (failPairingCode) {
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Pairing code service unavailable' }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          code: '482913',
          expiresInMs: 300000,
          expiresAt: Date.now() + 300000,
          joinUrl: 'http://192.168.1.42:5050/join',
        }),
      });
    });

    await page.route('**/api/office/join-ticket', async (route) => {
      callCount += 1;
      if (callCount === 1) {
        await firstGate;
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Ticket service unavailable' }),
        });
        return;
      }
      if (callCount === 2) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ticket: 'tkt-initial-1', expiresInMs: 1200 }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ticket: `tkt-rotated-${callCount}`, expiresInMs: 300000 }),
      });
    });

    await page.goto(`${baseUrl}/colocated-live-regions.html?flow=pairing-qr&mode=modal`, { waitUntil: 'domcontentloaded' });

    const loadingSelector = '[data-testid="pairing-qr-loading"][role="status"][aria-live="polite"][aria-atomic="true"]';
    const errorSelector = '[data-testid="pairing-qr-error"][role="alert"][aria-live="assertive"][aria-atomic="true"]';
    const autoRefreshSelector = '[data-testid="pairing-qr-autorefresh-status"][role="status"][aria-live="polite"][aria-atomic="true"].sr-only';
    const modalTicketRotatedSel = '[data-testid="pairing-modal-ticket-rotated-notice"][role="status"][aria-live="polite"][aria-atomic="true"]';
    const modalCodeRotatedSel = '[data-testid="pairing-modal-code-rotated-notice"][role="status"][aria-live="polite"][aria-atomic="true"]';
    const modalCodeErrorSel = '[data-testid="pairing-modal-code-error"][role="alert"][aria-live="assertive"][aria-atomic="true"]';

    await page.locator(loadingSelector).waitFor({ state: 'visible' });
    assert.equal(await page.locator(errorSelector).count(), 1, 'Pairing error LiveStatusRegion must be pre-mounted');
    assert.equal(await page.locator(errorSelector).evaluate((el) => el.classList.contains('sr-only')), true);
    assert.equal(await page.locator(autoRefreshSelector).count(), 1, 'Pairing auto-refresh LiveStatusRegion must be pre-mounted');
    assert.equal(((await page.locator(autoRefreshSelector).textContent()) || '').trim(), '');
    assert.equal(await page.locator(modalTicketRotatedSel).count(), 1, 'Modal ticket rotated LiveStatusRegion must be pre-mounted');
    assert.equal(await page.locator(modalTicketRotatedSel).evaluate((el) => el.classList.contains('sr-only')), true);
    assert.equal(await page.locator(modalCodeRotatedSel).count(), 1, 'Modal code rotated LiveStatusRegion must be pre-mounted');
    assert.equal(await page.locator(modalCodeRotatedSel).evaluate((el) => el.classList.contains('sr-only')), true);
    assert.equal(await page.locator(modalCodeErrorSel).count(), 1, 'Modal code error LiveStatusRegion must be pre-mounted');
    assert.equal(await page.locator(modalCodeErrorSel).evaluate((el) => el.classList.contains('sr-only')), true);

    // Release first ticket fetch as 500 error
    releaseFirst();
    await waitForActiveLiveRegion(page.locator(errorSelector));
    assert.match((await page.locator(errorSelector).textContent()) || '', /Unable to generate QR ticket/);
    await maybeScreenshot(page, 'a11y-pairing-qr-error.png');
    await runAxeAudit(page, 'DevicePairingQR (ticket error)');

    // Retry -> valid short-lived ticket -> background auto-refresh announces politely
    await page.locator(errorSelector).getByRole('button', { name: 'Retry' }).click();
    await page.waitForFunction(
      (sel) => {
        const el = document.querySelector(sel);
        return Boolean(el && el.classList.contains('sr-only') && (el.textContent || '').trim() === '');
      },
      errorSelector
    );

    const refreshText = await waitForStatusText(page, autoRefreshSelector, 'Pairing QR code refreshed', 5000);
    assert.equal(refreshText.trim(), 'Pairing QR code refreshed');

    // Consumed credential events populate the pre-mounted modal rotation LiveStatusRegion shells
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent('airbridge_pairing_credential_consumed', {
          detail: { kind: 'ticket', deviceName: 'iPhone', consumedAt: Date.now() },
        })
      );
      window.dispatchEvent(
        new CustomEvent('airbridge_pairing_credential_consumed', {
          detail: { kind: 'code', deviceName: 'iPad', consumedAt: Date.now() },
        })
      );
    });
    await page.waitForFunction(
      (sel) => {
        const el = document.querySelector(sel);
        return Boolean(el && !el.classList.contains('sr-only') && (el.textContent || '').trim().length > 0);
      },
      modalTicketRotatedSel,
      { timeout: 3000 }
    );
    await page.waitForFunction(
      (sel) => {
        const el = document.querySelector(sel);
        return Boolean(el && !el.classList.contains('sr-only') && (el.textContent || '').trim().length > 0);
      },
      modalCodeRotatedSel,
      { timeout: 3000 }
    );

    // Trigger pairing code refresh failure -> populates pre-mounted assertive codeError LiveStatusRegion
    failPairingCode = true;
    await page.locator('[data-testid="pairing-modal-code-refresh"]').click();
    await page.waitForFunction(
      (sel) => {
        const el = document.querySelector(sel);
        return Boolean(el && !el.classList.contains('sr-only') && (el.textContent || '').includes('Unable to generate pairing code'));
      },
      modalCodeErrorSel,
      { timeout: 3000 }
    );
    assert.match((await page.locator(modalCodeErrorSel).textContent()) || '', /Unable to generate pairing code/);
    failPairingCode = false;
    await runAxeAudit(page, 'DevicePairingQR (auto-refreshed & code error)');

    // Verify FirstRunPairingStage also mounts persistent LiveStatusRegion containers and announces auto-refresh & rotations
    callCount = 1; // Next call returns short-lived ticket (callCount becomes 2), then auto-refreshes
    await page.goto(`${baseUrl}/colocated-live-regions.html?flow=pairing-qr&mode=first-run`, { waitUntil: 'domcontentloaded' });
    const firstRunError = '[data-testid="first-run-qr-error"][role="alert"][aria-live="assertive"][aria-atomic="true"]';
    const firstRunLoading = '[data-testid="first-run-qr-loading"][role="status"][aria-live="polite"][aria-atomic="true"]';
    const firstRunAutoRefresh = '[data-testid="first-run-qr-autorefresh-status"][role="status"][aria-live="polite"][aria-atomic="true"].sr-only';
    const firstRunTicketRotated = '[data-testid="first-run-ticket-rotated-notice"][role="status"][aria-live="polite"][aria-atomic="true"]';
    const firstRunCodeRotated = '[data-testid="first-run-code-rotated-notice"][role="status"][aria-live="polite"][aria-atomic="true"]';
    await page.locator(firstRunError).waitFor({ state: 'attached' });
    assert.equal(await page.locator(firstRunError).count(), 1);
    assert.equal(await page.locator(firstRunLoading).count(), 1);
    assert.equal(await page.locator(firstRunAutoRefresh).count(), 1);
    assert.equal(await page.locator(firstRunTicketRotated).count(), 1, 'FirstRun ticket rotated LiveStatusRegion must be pre-mounted');
    assert.equal(await page.locator(firstRunTicketRotated).evaluate((el) => el.classList.contains('sr-only')), true);
    assert.equal(await page.locator(firstRunCodeRotated).count(), 1, 'FirstRun code rotated LiveStatusRegion must be pre-mounted unconditionally');
    assert.equal(await page.locator(firstRunCodeRotated).evaluate((el) => el.classList.contains('sr-only')), true);
    const firstRunRefreshText = await waitForStatusText(page, firstRunAutoRefresh, 'Pairing QR code refreshed', 5000);
    assert.equal(firstRunRefreshText.trim(), 'Pairing QR code refreshed');

    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent('airbridge_pairing_credential_consumed', {
          detail: { kind: 'ticket', deviceName: 'Android Phone', consumedAt: Date.now() },
        })
      );
    });
    await page.waitForFunction(
      (sel) => {
        const el = document.querySelector(sel);
        return Boolean(el && !el.classList.contains('sr-only') && (el.textContent || '').trim().length > 0);
      },
      firstRunTicketRotated,
      { timeout: 3000 }
    );
    await page.getByRole('tab', { name: '6-Digit Code' }).click();
    await page.locator('[data-testid="first-run-pairing-code"]').waitFor({ state: 'visible' });
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent('airbridge_pairing_credential_consumed', {
          detail: { kind: 'code', deviceName: 'Laptop', consumedAt: Date.now() },
        })
      );
    });
    await page.waitForFunction(
      (sel) => {
        const el = document.querySelector(sel);
        return Boolean(el && !el.classList.contains('sr-only') && (el.textContent || '').trim().length > 0);
      },
      firstRunCodeRotated,
      { timeout: 3000 }
    );
    await runAxeAudit(page, 'FirstRunPairingStage (auto-refreshed & rotated)');

    console.log('  [PASS] Pairing QR live regions & auto-refresh');
  } finally {
    await context.close();
  }
}

async function testIncomingTransferModalError(browser, baseUrl) {
  console.log('Testing IncomingTransferModal persistent error live region (standalone)...');
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/colocated-live-regions.html?flow=incoming-transfer-error`);

    const errorSelector = '[data-testid="incoming-transfer-error"][role="alert"][aria-live="assertive"][aria-atomic="true"]';
    const errorEl = page.locator(errorSelector);
    await page.getByRole('dialog').waitFor({ state: 'visible' });

    // Pre-mounted empty sr-only alert before error occurs
    assert.equal(await errorEl.count(), 1);
    assert.equal(await errorEl.evaluate((el) => el.classList.contains('sr-only')), true);
    assert.equal(((await errorEl.textContent()) || '').trim(), '');

    await page.getByRole('button', { name: /Accept/i }).click();
    await waitForActiveLiveRegion(errorEl);
    assert.equal(await errorEl.evaluate((el) => el.classList.contains('sr-only')), false);
    assert.match((await errorEl.textContent()) || '', /Destination folder is read-only/);
    await maybeScreenshot(page, 'a11y-incoming-transfer-error.png');
    await runAxeAudit(page, 'IncomingTransferModal (error)');

    console.log('  [PASS] IncomingTransferModal persistent error live region');
  } finally {
    await context.close();
  }
}

async function testDecryptionProgressBar(browser, baseUrl) {
  console.log('Testing decryption ProgressBar & stage-only LiveStatusRegion (standalone)...');
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();

    // Intercept streamed encrypted download in-page so we can pause mid-stream at 50%.
    // Also stub window.showSaveFilePicker because headless Chromium auto-rejects the
    // native save dialog with AbortError, which would intentionally cancel submit.
    await page.addInitScript(() => {
      window.showSaveFilePicker = async () => ({
        createWritable: async () => ({
          write: async () => {},
          close: async () => {},
          abort: async () => {},
        }),
      });
      const originalFetch = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
        if (url.includes('/api/share/tok-enc/download')) {
          const totalBytes = 64;
          const half = new Uint8Array(32).fill(1);
          const secondHalf = new Uint8Array(32).fill(2);
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(half);
              window.__finishEncryptedStream = () => {
                controller.enqueue(secondHalf);
                controller.close();
              };
            },
          });
          return new Response(stream, {
            status: 200,
            headers: {
              'Content-Type': 'application/octet-stream',
              'Content-Length': String(totalBytes),
            },
          });
        }
        return originalFetch(input, init);
      };
    });

    await page.route('**/api/share/tok-enc/meta', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          mode: 'send',
          name: 'secret-notes.txt.abenc',
          isDirectory: false,
          isBundle: false,
          size: 64,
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

    await page.route('**/api/share/tok-enc/events**', async (route) => {
      await route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
        body: ': connected\n\n',
      });
    });

    await page.route('**/api/share/tok-enc/encrypted-header**', async (route) => {
      await route.fulfill({
        status: 415,
        contentType: 'application/json',
        body: JSON.stringify({
          error: 'Header preflight is only supported for ABENC2 encrypted files',
          code: 'unsupported_media_type',
        }),
      });
    });

    await page.goto(`${baseUrl}/colocated-live-regions.html?flow=share-download&token=tok-enc`, {
      waitUntil: 'domcontentloaded',
    });

    const stageSelector = '[data-testid="share-decrypt-stage-status"][role="status"][aria-live="polite"][aria-atomic="true"].sr-only';
    const errorSelector = '[data-testid="share-decrypt-error"][role="alert"][aria-live="assertive"][aria-atomic="true"]';
    const passphraseInput = page.locator('#share-passphrase');
    await passphraseInput.waitFor({ state: 'visible' });

    // Pre-mounted empty live regions before decryption begins; input is not invalid
    assert.equal(await page.locator(stageSelector).count(), 1);
    assert.equal(((await page.locator(stageSelector).textContent()) || '').trim(), '');
    assert.equal(await page.locator(errorSelector).count(), 1);
    assert.equal(await page.locator(errorSelector).evaluate((el) => el.classList.contains('sr-only')), true);
    assert.equal(await passphraseInput.getAttribute('aria-invalid'), 'false');
    assert.equal(await passphraseInput.getAttribute('aria-describedby'), null);

    await passphraseInput.fill('wrong-passphrase');
    await page.locator('form button[type="submit"]').click();

    // Progressbar exposes standard ARIA attributes while stage LiveStatusRegion omits percentage spam
    const progressBar = page.locator('[data-testid="share-decrypt-progressbar"][role="progressbar"]');
    await progressBar.waitFor({ state: 'visible' });
    assert.equal(await passphraseInput.getAttribute('aria-invalid'), 'false');
    assert.equal(await passphraseInput.getAttribute('aria-describedby'), null);
    await page.waitForFunction(() => {
      const bar = document.querySelector('[data-testid="share-decrypt-progressbar"]');
      return bar?.getAttribute('aria-valuenow') === '50';
    });
    assert.equal(await progressBar.getAttribute('aria-valuemin'), '0');
    assert.equal(await progressBar.getAttribute('aria-valuemax'), '100');
    assert.equal(await progressBar.getAttribute('aria-valuenow'), '50');
    assert.equal(await progressBar.getAttribute('aria-valuetext'), 'Downloading 50%');
    assert.equal(await progressBar.getAttribute('aria-label'), 'Encrypted file download progress');

    const stageText = ((await page.locator(stageSelector).textContent()) || '').trim();
    assert.equal(stageText, 'Downloading encrypted file...');
    assert.ok(!stageText.includes('%'), 'Decryption stage live region must not announce per-tick percentages');

    await maybeScreenshot(page, 'a11y-decryption-progressbar.png');
    await runAxeAudit(page, 'ShareDownloadPage (decryption progressbar)');

    // Finish stream -> invalid ciphertext triggers persistent alert error and binds aria-invalid + aria-describedby
    await page.evaluate(() => window.__finishEncryptedStream?.());
    await waitForActiveLiveRegion(page.locator(errorSelector));
    assert.equal(await page.locator(errorSelector).evaluate((el) => el.classList.contains('sr-only')), false);
    const decryptErrorId = await page.locator(errorSelector).getAttribute('id');
    assert.ok(decryptErrorId && decryptErrorId.length > 0, 'Expected share-decrypt-error LiveStatusRegion to have a non-empty id');
    assert.equal(await passphraseInput.getAttribute('aria-invalid'), 'true');
    assert.equal(await passphraseInput.getAttribute('aria-describedby'), decryptErrorId);
    await maybeScreenshot(page, 'a11y-decryption-error.png');
    await runAxeAudit(page, 'ShareDownloadPage (decryption error)');

    // Typing a new passphrase clears error association
    await passphraseInput.fill('retry-passphrase');
    assert.equal(await passphraseInput.getAttribute('aria-invalid'), 'false');
    assert.equal(await passphraseInput.getAttribute('aria-describedby'), null);

    console.log('  [PASS] Decryption ProgressBar & stage-only LiveStatusRegion');
  } finally {
    await context.close();
  }
}

async function testLazyBoundary(browser, baseUrl) {
  console.log('Testing LazyBoundary loading status & visualFallback (standalone)...');
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/colocated-live-regions.html?flow=lazy-boundary`, { waitUntil: 'domcontentloaded' });

    const clipboardStatus = page.locator('[data-testid="lazy-clipboard-status"][role="status"][aria-live="polite"][aria-busy="true"]');
    const qrStatus = page.locator('[data-testid="lazy-qr-status"][role="status"][aria-live="polite"][aria-busy="true"]');

    // Wait for delayed visual indicator to appear (delayMs=60)
    await page.waitForFunction(() => {
      const el = document.querySelector('[data-testid="lazy-clipboard-status"]');
      return Boolean(el && !el.classList.contains('sr-only'));
    });
    await clipboardStatus.waitFor({ state: 'visible' });
    assert.equal(((await clipboardStatus.textContent()) || '').trim(), 'Loading clipboard...');

    // Skeleton fallback keeps aria-hidden visual box + sr-only status label
    await qrStatus.waitFor({ state: 'visible' });
    assert.equal(((await qrStatus.textContent()) || '').trim(), 'Loading pairing QR code...');
    assert.equal(await qrStatus.locator('[aria-hidden="true"]').count(), 1);
    assert.equal(await qrStatus.locator('.sr-only').count(), 1);

    await maybeScreenshot(page, 'a11y-lazy-boundary.png');
    await runAxeAudit(page, 'LazyBoundary (loading)');

    // Resolve both lazy chunks
    await page.evaluate(() => {
      window.__resolveLazyClipboard?.();
      window.__resolveLazyQr?.();
    });
    await page.locator('[data-testid="lazy-clipboard-loaded"]').waitFor({ state: 'visible' });
    await page.locator('[data-testid="lazy-qr-loaded"]').waitFor({ state: 'visible' });
    assert.equal(await clipboardStatus.count(), 0);
    assert.equal(await qrStatus.count(), 0);
    await runAxeAudit(page, 'LazyBoundary (resolved)');

    console.log('  [PASS] LazyBoundary');
  } finally {
    await context.close();
  }
}

async function testLiveAnnouncerMigratedFlows(browser, baseUrl) {
  console.log('Testing migrated components routed through LiveAnnouncerProvider...');
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  try {
    const politeSel = '[data-testid="live-announcer-polite"]';
    const assertiveSel = '[data-testid="live-announcer-assertive"]';

    // 1. RoomDirectoryCard: offline status & repeated identical alias error
    const dirPage = await context.newPage();
    await dirPage.goto(`${baseUrl}/colocated-live-regions.html?flow=room-directory`);
    await dirPage.waitForSelector(politeSel, { state: 'attached' });
    await dirPage.waitForSelector(assertiveSel, { state: 'attached' });

    // Edit alias and submit twice to verify repeated identical errors announce via 50ms clear-and-reinsert
    await dirPage.getByRole('button', { name: /More options for/i }).click();
    await dirPage.getByRole('menuitem', { name: /Edit shared alias/i }).click();
    const aliasInput = dirPage.getByRole('textbox');
    await aliasInput.waitFor({ state: 'visible' });
    await aliasInput.fill('Desk iPad');
    await dirPage.getByRole('button', { name: 'Save', exact: true }).click();

    const firstAliasAlert = await waitForStatusText(dirPage, assertiveSel, 'Could not save alias');
    assert.match(firstAliasAlert, /Could not save alias/);
    assert.equal(await dirPage.locator('section [role="alert"]').count(), 0, 'Alias error must not mount conditional role="alert"');

    // Track mutations on assertive announcer for repeated identical error submission
    await dirPage.evaluate((sel) => {
      window.__assertiveMutations = 0;
      const target = document.querySelector(sel);
      if (!target) return;
      const observer = new MutationObserver(() => {
        window.__assertiveMutations += 1;
      });
      observer.observe(target, { childList: true, characterData: true, subtree: true });
    }, assertiveSel);

    await dirPage.getByRole('button', { name: 'Save', exact: true }).click();
    await dirPage.waitForFunction(() => window.__assertiveMutations >= 2, { timeout: 3000 });
    const repeatedAliasAlert = await waitForStatusText(dirPage, assertiveSel, 'Could not save alias');
    assert.match(repeatedAliasAlert, /Could not save alias/);

    // Toggle offline -> announces via polite region without conditional role="status" on offline banner
    await dirPage.getByRole('button', { name: 'Go Offline' }).click();
    const dirOfflineText = await waitForStatusText(dirPage, politeSel, 'Host offline');
    assert.match(dirOfflineText, /Host offline/);
    assert.equal(
      await dirPage.locator('section [role="status"]:not([data-testid="room-directory-pending-removals-status"])').count(),
      0,
      'Offline banner must not mount conditional role="status"'
    );
    await maybeScreenshot(dirPage, 'a11y-room-directory-live-announcer.png');
    await runAxeAudit(dirPage, 'RoomDirectoryCard (LiveAnnouncerProvider)');
    await dirPage.close();

    // 2. MediaPreviewSurface: code & image loading overlays without conditional role="status"
    const previewPage = await context.newPage();
    await previewPage.route('**/mock/slow-diagram.png**', async (route) => {
      // Hold image load so loading overlay stays visible during check
      await new Promise((resolve) => setTimeout(resolve, 4000));
      await route.abort();
    });
    await previewPage.goto(`${baseUrl}/colocated-live-regions.html?flow=media-preview`);
    const previewOverlay = previewPage.locator('[data-testid="preview-loading-overlay"]');
    await previewOverlay.waitFor({ state: 'visible' });
    assert.equal(await previewOverlay.getAttribute('role'), null, 'Code loading overlay must not have role="status"');
    assert.equal(await previewOverlay.getAttribute('aria-live'), null, 'Code loading overlay must not have aria-live');
    const codeLoadAnnouncement = await waitForStatusText(previewPage, politeSel, 'Loading preview...');
    assert.equal(codeLoadAnnouncement.trim(), 'Loading preview...');
    await runAxeAudit(previewPage, 'MediaPreviewSurface (code loading)');

    await previewPage.getByRole('button', { name: 'Finish Code Load' }).click();
    await previewOverlay.waitFor({ state: 'hidden' });
    await previewPage.evaluate((sel) => {
      window.__politeMutations = 0;
      window.__politeCleared = false;
      window.__politeReannounced = false;
      const target = document.querySelector(sel);
      if (!target) return;
      const observer = new MutationObserver(() => {
        window.__politeMutations += 1;
        const text = (target.textContent || '').trim();
        if (!text) {
          window.__politeCleared = true;
        } else if (window.__politeCleared) {
          window.__politeReannounced = true;
        }
      });
      observer.observe(target, { childList: true, characterData: true, subtree: true });
    }, politeSel);
    await previewPage.getByRole('button', { name: 'Switch To Image' }).click();
    await previewOverlay.waitFor({ state: 'visible' });
    assert.equal(await previewOverlay.getAttribute('role'), null, 'Image loading overlay must not have role="status"');
    await previewPage.waitForFunction(
      () => window.__politeMutations >= 2 && window.__politeCleared && window.__politeReannounced,
      undefined,
      { timeout: 3000 }
    );
    const imageLoadAnnouncement = await waitForStatusText(previewPage, politeSel, 'Loading preview...');
    assert.equal(imageLoadAnnouncement.trim(), 'Loading preview...');
    await runAxeAudit(previewPage, 'MediaPreviewSurface (image loading)');
    await previewPage.close();

    // 3. FirstRunPairingStage 6-digit code loading and error states
    const pairingPage = await context.newPage();
    let releaseCodeRequest;
    const codeGate = new Promise((resolve) => {
      releaseCodeRequest = resolve;
    });
    await pairingPage.route('**/api/office/join-ticket', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ticket: 'tkt-1', expiresInMs: 300000 }),
      });
    });
    await pairingPage.route('**/api/office/pairing-code**', async (route) => {
      await codeGate;
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Code service unavailable' }),
      });
    });
    await pairingPage.goto(`${baseUrl}/colocated-live-regions.html?flow=pairing-qr&mode=first-run&provider=1`);
    await pairingPage.getByRole('tab', { name: '6-Digit Code' }).click();
    const codePanel = pairingPage.locator('[data-testid="first-run-code-panel"]');
    await codePanel.waitFor({ state: 'visible' });
    assert.equal(await codePanel.locator('[role="status"]').count(), 0, 'Code loading block must not have conditional role="status"');
    const codeLoadingText = await waitForStatusText(pairingPage, politeSel, 'Generating 6-digit code...');
    assert.equal(codeLoadingText.trim(), 'Generating 6-digit code...');

    releaseCodeRequest();
    const codeErrorText = await waitForStatusText(pairingPage, assertiveSel, 'Unable to generate pairing code');
    assert.equal(codeErrorText.trim(), 'Unable to generate pairing code');
    assert.equal(await codePanel.locator('[role="alert"]').count(), 0, 'Code error block must not have conditional role="alert"');
    await maybeScreenshot(pairingPage, 'a11y-first-run-code-error-live-announcer.png');
    await runAxeAudit(pairingPage, 'FirstRunPairingStage (code error via LiveAnnouncerProvider)');
    await pairingPage.close();

    // 4. OfficeSecuritySettingsModal audit log loading state
    const auditPage = await context.newPage();
    let releaseAudit;
    const auditGate = new Promise((resolve) => {
      releaseAudit = resolve;
    });
    await auditPage.route('**/api/office/security-audit**', async (route) => {
      await auditGate;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ events: [] }),
      });
    });
    await auditPage.route('**/api/network-settings/autostart', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ supported: true, enabled: false, platform: 'darwin', method: 'launchd' }),
      });
    });
    await auditPage.route('**/api/network-settings', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          networkSettings: { httpPort: 5050, httpsEnabled: false, httpsPort: 5443, interfaceFilterMode: 'none', interfacePatterns: [] },
          activeRuntime: { httpPort: 5050, httpsEnabled: false, httpsPort: null },
          restartRequired: false,
          preview: { allIps: [{ address: '192.168.1.42', interface: 'en0', isWifi: true }] },
        }),
      });
    });
    await auditPage.goto(`${baseUrl}/colocated-live-regions.html?flow=office-security-settings&provider=1`);
    const auditLoading = auditPage.locator('[data-testid="audit-log-loading"]');
    await auditLoading.waitFor({ state: 'visible' });
    assert.equal(await auditLoading.getAttribute('role'), null, 'Audit loading skeleton must not have conditional role="status"');
    const auditLoadingText = await waitForStatusText(auditPage, politeSel, 'Loading security events...');
    assert.equal(auditLoadingText.trim(), 'Loading security events...');
    await runAxeAudit(auditPage, 'OfficeSecuritySettingsModal (audit loading via LiveAnnouncerProvider)');
    releaseAudit();
    await auditPage.close();

    console.log('  [PASS] LiveAnnouncerProvider migrated flows');
  } finally {
    await context.close();
  }
}

async function testRoomDirectoryPendingRemovalsStandalone(browser, baseUrl) {
  console.log('Testing RoomDirectoryCard persistent pending removals LiveStatusRegion (standalone)...');
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/colocated-live-regions.html?flow=room-directory-removals`);

    const liveSel = '[data-testid="room-directory-pending-removals-status"][role="status"][aria-live="polite"][aria-atomic="true"].sr-only';
    const liveEl = page.locator(liveSel);
    await liveEl.waitFor({ state: 'attached' });
    assert.equal(await liveEl.count(), 1, 'Pending removals LiveStatusRegion must be pre-mounted');
    assert.equal(((await liveEl.textContent()) || '').trim(), '');

    // Queue first removal -> announces device name without countdown seconds; inline Undo Strip is removed (centralized in global toast)
    await page.getByRole('button', { name: 'Queue Remove Studio iPad' }).click();
    assert.equal(
      await page.locator('[data-testid="room-directory-pending-removals-strip"]').count(),
      0,
      'Inline Pending Removals Undo Strip must not be rendered'
    );
    assert.equal(
      await page.locator('[role="status"] button, [role="alert"] button, [aria-live] button').count(),
      0,
      'No buttons may be nested inside live regions in RoomDirectoryCard'
    );
    const firstNotice = await waitForStatusText(page, liveSel, 'Removed Studio iPad from room directory');
    assert.doesNotMatch(firstNotice, /\d+s/, 'Pending removal announcement must not include countdown seconds');

    // Queue second removal -> announces newly added removal and shows Undo All outside live regions
    await page.getByRole('button', { name: 'Queue Remove Pixel 8' }).click();
    const secondNotice = await waitForStatusText(page, liveSel, 'Removed Pixel 8 from room directory');
    assert.doesNotMatch(secondNotice, /\d+s/);
    await maybeScreenshot(page, 'a11y-room-directory-pending-removals.png');
    await runAxeAudit(page, 'RoomDirectoryCard (pending removals standalone)');

    // Undo first removal -> must not re-announce Pixel 8
    await page.evaluate((sel) => {
      window.__removalMutations = 0;
      const target = document.querySelector(sel);
      if (!target) return;
      new MutationObserver(() => {
        window.__removalMutations += 1;
      }).observe(target, { childList: true, characterData: true, subtree: true });
    }, liveSel);
    await page.getByRole('button', { name: /Undo removing Studio iPad/i }).click();
    await page.waitForTimeout(100);
    assert.equal(await page.evaluate(() => window.__removalMutations), 0, 'Undoing one item must not re-announce remaining items');

    // Undo remaining removal -> clears announcement
    await page.getByRole('button', { name: /Undo removing Pixel 8/i }).click();
    await page.waitForFunction(
      (sel) => ((document.querySelector(sel)?.textContent) || '').trim() === '',
      liveSel
    );

    console.log('  [PASS] RoomDirectoryCard persistent pending removals LiveStatusRegion');
  } finally {
    await context.close();
  }
}

async function testPeerChatUploadLiveRegionsStandalone(browser, baseUrl) {
  console.log('Testing PeerChat persistent LiveStatusRegion shells & milestone throttling (standalone)...');
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/colocated-live-regions.html?flow=peer-chat-upload`);

    const politeSel = '[data-testid="peer-chat-upload-status"][role="status"][aria-live="polite"][aria-atomic="true"].sr-only';
    const assertiveSel = '[data-testid="peer-chat-upload-error"][role="alert"][aria-live="assertive"][aria-atomic="true"].sr-only';

    await page.locator(politeSel).waitFor({ state: 'attached' });
    await page.locator(assertiveSel).waitFor({ state: 'attached' });
    assert.equal(((await page.locator(politeSel).textContent()) || '').trim(), '');
    assert.equal(((await page.locator(assertiveSel).textContent()) || '').trim(), '');

    // Record every polite live region text change
    await page.evaluate((sel) => {
      window.__politeAnnouncements = [];
      const target = document.querySelector(sel);
      if (!target) return;
      new MutationObserver(() => {
        const text = (target.textContent || '').trim();
        if (text) window.__politeAnnouncements.push(text);
      }).observe(target, { childList: true, characterData: true, subtree: true });
    }, politeSel);

    const fileInput = page.locator('input[type="file"]');
    const sendBtn = page.locator('form button[type="submit"]');

    // 1. Milestone throttling + completion
    await fileInput.setInputFiles({
      name: 'report.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('hello world'),
    });
    await sendBtn.click();

    const uploadBanner = page.locator('[data-testid="peer-chat-upload-banner"]');
    await uploadBanner.waitFor({ state: 'visible' });
    assert.equal(await uploadBanner.getAttribute('role'), null, 'Upload banner must not have role="status"');
    assert.equal(await uploadBanner.getAttribute('aria-live'), null, 'Upload banner must not have aria-live');
    assert.equal(
      await page.locator('[role="status"] button, [role="alert"] button, [role="status"] [role="progressbar"], [role="alert"] [role="progressbar"]').count(),
      0,
      'Buttons and progressbar must not be inside live regions'
    );

    await waitForStatusText(page, politeSel, 'Uploading report.pdf');

    // Emit non-milestone and milestone ticks
    for (const percent of [10, 24, 25, 40, 50, 70, 75, 95]) {
      await page.evaluate((pct) => {
        window.__emitChatUploadProgress({
          loadedBytes: pct * 1024,
          totalBytes: 100 * 1024,
          percent: pct,
          fileCount: 1,
          phase: 'uploading',
        });
      }, percent);
      await page.waitForTimeout(20);
    }

    await maybeScreenshot(page, 'a11y-peer-chat-upload-banner.png');
    await runAxeAudit(page, 'PeerChat (active upload banner)');

    await page.evaluate(() => {
      window.__resolveChatUpload([
        { name: 'report.pdf', relativePath: 'report.pdf', path: '/uploads/report.pdf', size: 11 },
      ]);
    });
    await waitForStatusText(page, politeSel, 'Upload complete: report.pdf');

    const recorded = await page.evaluate(() => window.__politeAnnouncements);
    assert.deepEqual(recorded, [
      'Uploading report.pdf',
      'Uploading report.pdf, 25% complete',
      'Uploading report.pdf, 50% complete',
      'Uploading report.pdf, 75% complete',
      'Upload complete: report.pdf',
    ]);

    // 2. Cancellation announces politely
    await fileInput.setInputFiles({
      name: 'clip.mp4',
      mimeType: 'video/mp4',
      buffer: Buffer.from('video'),
    });
    await sendBtn.click();
    await uploadBanner.waitFor({ state: 'visible' });
    await page.getByRole('button', { name: 'Cancel' }).click();
    await waitForStatusText(page, politeSel, 'Upload canceled');

    // 3. Upload failure announces assertively
    await fileInput.setInputFiles({
      name: 'broken.zip',
      mimeType: 'application/zip',
      buffer: Buffer.from('zip'),
    });
    await sendBtn.click();
    await uploadBanner.waitFor({ state: 'visible' });
    await page.evaluate(() => window.__rejectChatUpload('Disk full'));
    await waitForStatusText(page, assertiveSel, 'Upload failed: Disk full');

    // 4. Send-failure recovery banner has no live region attributes and announces politely
    await page.evaluate(() => window.__setChatSendShouldFail(true));
    await fileInput.setInputFiles({
      name: 'slides.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('slides'),
    });
    await sendBtn.click();
    await uploadBanner.waitFor({ state: 'visible' });
    await page.evaluate(() => {
      window.__resolveChatUpload([
        { name: 'slides.pdf', relativePath: 'slides.pdf', path: '/uploads/slides.pdf', size: 6 },
      ]);
    });
    const recoveryBanner = page.locator('[data-testid="peer-chat-recovery-banner"]');
    await recoveryBanner.waitFor({ state: 'visible' });
    assert.equal(await recoveryBanner.getAttribute('role'), null, 'Recovery banner must not have role="status"');
    assert.equal(await recoveryBanner.getAttribute('aria-live'), null, 'Recovery banner must not have aria-live');
    assert.equal(
      await page.locator('[role="status"] button, [role="alert"] button').count(),
      0,
      'Retry Send and Discard Draft buttons must not be inside live regions'
    );
    await waitForStatusText(page, politeSel, 'Message not sent');
    await maybeScreenshot(page, 'a11y-peer-chat-recovery-banner.png');
    await runAxeAudit(page, 'PeerChat (recovery banner)');

    console.log('  [PASS] PeerChat persistent LiveStatusRegion shells & milestone throttling');
  } finally {
    await context.close();
  }
}

async function testUnlockInputPrimitivesErrorAssociation(browser, baseUrl) {
  console.log('Testing PassphraseInput, VaultDecryptModal, and UploadEncryptionControls error association...');
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/colocated-live-regions.html?flow=unlock-primitives`, { waitUntil: 'domcontentloaded' });

    // 1. UploadEncryptionControls (no error props) renders without aria-invalid="true" or empty aria-describedby
    const uploadPassphraseInput = page.locator('[data-testid="upload-encrypt-passphrase-panel"] input');
    await uploadPassphraseInput.waitFor({ state: 'attached' });
    assert.equal(await uploadPassphraseInput.getAttribute('aria-invalid'), null);
    assert.equal(await uploadPassphraseInput.getAttribute('aria-describedby'), null);

    // 2. Standalone PassphraseInput preserves caller aria-describedby and merges built-in LiveStatusRegion error id
    const standaloneInput = page.locator('#standalone-passphrase');
    const standaloneError = page.locator('[data-testid="standalone-passphrase-error"]');
    const standaloneErrorId = await standaloneError.getAttribute('id');
    assert.ok(standaloneErrorId && standaloneErrorId.length > 0, 'Expected built-in PassphraseInput LiveStatusRegion to generate an id');
    assert.equal(await standaloneInput.getAttribute('aria-invalid'), 'false');
    assert.equal(await standaloneInput.getAttribute('aria-describedby'), 'standalone-passphrase-hint');

    await page.locator('[data-testid="trigger-standalone-error"]').click();
    await waitForActiveLiveRegion(standaloneError);
    assert.equal(await standaloneInput.getAttribute('aria-invalid'), 'true');
    assert.equal(
      await standaloneInput.getAttribute('aria-describedby'),
      `standalone-passphrase-hint ${standaloneErrorId}`
    );
    await runAxeAudit(page, 'PassphraseInput (standalone built-in error)');

    await standaloneInput.fill('new-secret');
    assert.equal(await standaloneInput.getAttribute('aria-invalid'), 'false');
    assert.equal(await standaloneInput.getAttribute('aria-describedby'), 'standalone-passphrase-hint');

    // 3. VaultDecryptModal inherits EncryptedDecryptPanel error association
    await page.locator('[data-testid="open-vault-decrypt"]').click();
    const dialog = page.getByRole('dialog');
    const vaultInput = dialog.locator('input');
    const vaultError = dialog.locator('[data-testid="vault-decrypt-error"]');
    await vaultInput.waitFor({ state: 'visible' });
    assert.equal(await vaultInput.getAttribute('aria-invalid'), 'false');
    assert.equal(await vaultInput.getAttribute('aria-describedby'), null);

    await vaultInput.fill('bad-pass');
    await dialog.locator('button[type="submit"]').click();
    await waitForActiveLiveRegion(vaultError);
    const vaultErrorId = await vaultError.getAttribute('id');
    assert.ok(vaultErrorId && vaultErrorId.length > 0, 'Expected vault-decrypt-error LiveStatusRegion to have an id');
    assert.equal(await vaultInput.getAttribute('aria-invalid'), 'true');
    assert.equal(await vaultInput.getAttribute('aria-describedby'), vaultErrorId);
    await runAxeAudit(page, 'VaultDecryptModal (decryption error)');

    // Typing a new passphrase in VaultDecryptModal clears error association
    await vaultInput.fill('better-pass');
    assert.equal(await vaultInput.getAttribute('aria-invalid'), 'false');
    assert.equal(await vaultInput.getAttribute('aria-describedby'), null);

    console.log('  [PASS] Unlock input primitives error association (PassphraseInput, VaultDecryptModal, UploadEncryptionControls)');
  } finally {
    await context.close();
  }
}

async function testShareFolderBrowserLiveRegions(browser, baseUrl) {
  console.log('Testing ShareFolderBrowser live regions and bundle folder labels (standalone)...');
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();

    let releaseRootEntries;
    const rootEntriesGate = new Promise((resolve) => {
      releaseRootEntries = resolve;
    });

    let releaseEmptyEntries;
    const emptyEntriesGate = new Promise((resolve) => {
      releaseEmptyEntries = resolve;
    });

    await page.route('**/api/share/tok-folder-live/meta', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          mode: 'send',
          name: 'Shared Bundle',
          isDirectory: false,
          isBundle: true,
          size: 8192,
          fileCount: null,
          items: [
            { index: 0, name: 'Photos', isDirectory: true, size: 4096, fileCount: 2 },
            { index: 1, name: 'readme.txt', isDirectory: false, size: 4096, fileCount: null },
          ],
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

    await page.route('**/api/share/tok-folder-live/events**', async (route) => {
      await route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
        body: ': connected\n\n',
      });
    });

    await page.route('**/api/share/tok-folder-live/entries**', async (route) => {
      const url = new URL(route.request().url());
      const subPath = url.searchParams.get('path') || '';
      if (!subPath) {
        await rootEntriesGate;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            itemIndex: 0,
            rootName: 'Photos',
            path: '',
            entries: [
              { name: 'Empty', path: 'Empty', isDirectory: true, size: 0, fileCount: 0 },
              { name: 'Broken', path: 'Broken', isDirectory: true, size: 0, fileCount: 1 },
            ],
          }),
        });
        return;
      }
      if (subPath === 'Empty') {
        await emptyEntriesGate;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            itemIndex: 0,
            rootName: 'Photos',
            path: 'Empty',
            entries: [],
          }),
        });
        return;
      }
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Disk read error' }),
      });
    });

    await page.goto(`${baseUrl}/colocated-live-regions.html?flow=share-download&token=tok-folder-live`, {
      waitUntil: 'domcontentloaded',
    });

    const toggleBtn = page.locator('[data-testid="share-bundle-browse-0"]');
    await toggleBtn.waitFor({ state: 'visible', timeout: 5000 });
    assert.equal(await toggleBtn.getAttribute('aria-expanded'), 'false');
    assert.equal(await toggleBtn.getAttribute('aria-label'), 'Browse folder Photos');

    const bundleItem0 = page.locator('[data-testid="share-bundle-item-0"]');
    const zipBtn = bundleItem0.locator('button:has-text("Download ZIP")');
    const zipAriaLabel = await zipBtn.getAttribute('aria-label');
    assert.ok(zipAriaLabel && zipAriaLabel.includes('Download ZIP'), `Expected Download ZIP in aria-label, got ${zipAriaLabel}`);
    assert.ok(zipAriaLabel.includes('Photos'), `Expected folder name in aria-label, got ${zipAriaLabel}`);
    assert.equal(/[{}]/.test(zipAriaLabel), false);

    // Expand bundle folder
    await toggleBtn.click();
    assert.equal(await toggleBtn.getAttribute('aria-expanded'), 'true');
    const hideAriaLabel = await toggleBtn.getAttribute('aria-label');
    assert.ok(hideAriaLabel && hideAriaLabel.includes('Hide'), `Expected Hide in expanded aria-label, got ${hideAriaLabel}`);
    assert.equal(/[{}]/.test(hideAriaLabel), false);

    // All three live regions are mounted persistently before status transitions
    const loadingRegion = page.locator('[data-testid="share-folder-loading-item-0"]');
    const errorRegion = page.locator('[data-testid="share-folder-error-item-0"]');
    const emptyRegion = page.locator('[data-testid="share-folder-empty-item-0"]');

    await waitForActiveLiveRegion(loadingRegion, { timeout: 5000, expectedText: /Loading/i });
    assert.equal(await loadingRegion.getAttribute('role'), 'status');
    assert.equal(await loadingRegion.getAttribute('aria-live'), 'polite');
    assert.equal(await errorRegion.getAttribute('role'), 'alert');
    assert.equal(await errorRegion.getAttribute('aria-live'), 'assertive');
    assert.equal(await emptyRegion.getAttribute('role'), 'status');
    assert.equal(await emptyRegion.getAttribute('aria-live'), 'polite');

    releaseRootEntries();

    const emptyDirBtn = page.locator('[data-testid="share-folder-dir-Empty"]');
    await emptyDirBtn.waitFor({ state: 'visible', timeout: 5000 });
    assert.equal(await emptyDirBtn.getAttribute('aria-label'), 'Open folder Empty');

    // Navigate to Empty subfolder -> loading polite live region, then empty polite live region
    await emptyDirBtn.click();
    await waitForActiveLiveRegion(loadingRegion, { timeout: 5000, expectedText: /Loading/i });
    releaseEmptyEntries();
    await waitForActiveLiveRegion(emptyRegion, { timeout: 5000, expectedText: /This folder is empty/i });

    // Return to root and open Broken subfolder -> assertive alert live region
    await page.locator('[data-testid="share-folder-crumb-root-item-0"]').click();
    const brokenDirBtn = page.locator('[data-testid="share-folder-dir-Broken"]');
    await brokenDirBtn.waitFor({ state: 'visible', timeout: 5000 });
    await brokenDirBtn.click();
    await waitForActiveLiveRegion(errorRegion, { timeout: 5000, expectedText: /Could not load folder contents/i });

    console.log('  [PASS] ShareFolderBrowser: persistent polite loading/empty and assertive error live regions + clean bundle labels');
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
        name: 'airbridge-colocated-live-regions-harness',
        configureServer(devServer) {
          devServer.middlewares.use(async (req, res, next) => {
            if (req.url && req.url.split('?')[0] === '/colocated-live-regions.html') {
              const transformed = await devServer.transformIndexHtml(req.url, HARNESS_HTML);
              res.setHeader('Content-Type', 'text/html');
              res.end(transformed);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/@colocated-live-regions-harness') return '\0colocated-live-regions-harness';
          return null;
        },
        load(id) {
          if (id === '\0colocated-live-regions-harness') return HARNESS_ENTRY;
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
    await testNetworkTroubleshooterModal(browser, baseUrl);
    await testShareDownloadPage(browser, baseUrl);
    await testShareFolderBrowserLiveRegions(browser, baseUrl);
    await testShareDownloadPendingAndReceive(browser, baseUrl);
    await testShareDownloadLightboxCoordination(browser, baseUrl);
    await testShareLinkModal(browser, baseUrl);
    await testShareLinkModalWithProvider(browser, baseUrl);
    await testShareLinkModalCustomCapAndErrors(browser, baseUrl);
    await testShareDownloadReceiveExhausted(browser, baseUrl);
    await testFileTransferSaveFolderError(browser, baseUrl);
    await testFolderBrowser(browser, baseUrl);
    await testOfficeSecuritySettingsModal(browser, baseUrl);
    await testOfficeSecurityNetworkSettingsStates(browser, baseUrl);
    await testStagingQueueCard(browser, baseUrl);
    await testTransferTray(browser, baseUrl);
    await testPairingQrLiveRegions(browser, baseUrl);
    await testIncomingTransferModalError(browser, baseUrl);
    await testDecryptionProgressBar(browser, baseUrl);
    await testUnlockInputPrimitivesErrorAssociation(browser, baseUrl);
    await testLazyBoundary(browser, baseUrl);
    await testLiveAnnouncerMigratedFlows(browser, baseUrl);
    await testRoomDirectoryPendingRemovalsStandalone(browser, baseUrl);
    await testPeerChatUploadLiveRegionsStandalone(browser, baseUrl);
  } finally {
    await browser.close();
    await server.close();
  }

  console.log('\nAll 23 colocated live region and LiveAnnouncerProvider flows passed.');
}

main().catch((err) => {
  console.error('Colocated live regions test failed:', err);
  process.exit(1);
});
