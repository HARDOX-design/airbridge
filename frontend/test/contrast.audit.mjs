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
    <title>AirBridge Contrast Audit Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@contrast-harness"></script>
  </body>
</html>`;

const HARNESS_ENTRY = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'framer-motion';
import '/src/index.css';
import { IncomingTransferModal } from '/src/components/IncomingTransferModal.tsx';
import { ShareLinkModal } from '/src/components/ShareLinkModal.tsx';
import { OfficeSecuritySettingsModal } from '/src/components/OfficeSecuritySettingsModal.tsx';
import { StagingQueueCard } from '/src/components/StagingQueueCard.tsx';
import { RoomDirectoryCard } from '/src/components/RoomDirectoryCard.tsx';
import { VaultInlineRenameForm } from '/src/components/VaultInlineRenameForm.tsx';
import { AccessibleSwitch } from '/src/components/AccessibleSwitch.tsx';
import { RemoteMediaCard } from '/src/components/RemoteMediaCard.tsx';

const MOCK_INCOMING_SESSION = {
  sessionId: 'audit-session-1',
  sender: 'Pixel 9 Pro',
  senderDeviceId: 'dev-android',
  createdAt: Date.now(),
  expiresAt: Date.now() + 300000,
  defaultDestinationDisplay: '~/Downloads/AirBridge',
  totalBytes: 1794048,
  collisionCount: 1,
  requireReceiveReview: true,
  files: [
    {
      relativePath: 'quarterly-report.pdf',
      name: 'quarterly-report.pdf',
      size: 245760,
      hasCollision: true,
    },
    {
      relativePath: 'design/hero-banner.png',
      name: 'hero-banner.png',
      size: 1548288,
      hasCollision: false,
    },
  ],
};

const MOCK_SHARE_TARGET = {
  relPath: 'quarterly-report.pdf',
  name: 'quarterly-report.pdf',
  size: 245760,
  isDirectory: false,
};

const MOCK_SHARE_SERVER_INFO = {
  primaryIp: '192.168.1.42',
  port: 5050,
  httpsPort: 5443,
  os: 'macOS',
  isMac: true,
  isWindows: false,
  isHost: true,
  downloadsDir: '~/Downloads/AirBridge',
  url: 'http://192.168.1.42:5050',
  allIps: [{ address: '192.168.1.42', interface: 'en0', isWifi: true }],
};

const MOCK_HOST_SETTINGS_SERVER_INFO = {
  primaryIp: '192.168.1.42',
  port: 5050,
  httpsPort: 5443,
  os: 'macOS',
  isMac: true,
  isWindows: false,
  isHost: true,
  downloadsDir: '~/Downloads/AirBridge',
  tlsFingerprint: 'AA:BB:CC:DD:EE:FF:11:22:33:44:55:66',
  allIps: [
    { address: '192.168.1.42', interface: 'en0', isWifi: true },
    { address: '172.17.0.1', interface: 'docker0', isWifi: false },
  ],
  officeSecurity: {
    enabled: true,
    pin: '1234',
    requireApproval: true,
    authenticated: true,
  },
  approvedDevices: [{ id: 'dev-ipad', name: 'iPad Pro' }],
  pendingApprovalRequests: [
    { id: 'req-audit-1', name: 'Pixel 9 Pro', ip: '192.168.1.77' },
  ],
};

const MOCK_STAGING_ITEMS = [
  {
    id: 'staged-1',
    file: new File(['demo'], 'product-demo-4k.mp4', { type: 'video/mp4' }),
    relativePath: 'product-demo-4k.mp4',
    name: 'product-demo-4k.mp4',
    folderPath: '',
    size: 620 * 1024 * 1024,
    mimeType: 'video/mp4',
    kind: 'video',
  },
  {
    id: 'staged-2',
    file: new File(['assets'], 'design-archive.zip', { type: 'application/zip' }),
    relativePath: 'design/design-archive.zip',
    name: 'design-archive.zip',
    folderPath: 'design',
    size: 280 * 1024 * 1024,
    mimeType: 'application/zip',
    kind: 'unknown',
  },
];

const MOCK_ROOM_DIRECTORY_ENTRIES = [
  {
    deviceId: 'dev-pinned-online',
    roomAlias: 'Design Mac',
    isPinned: true,
    lastKnownName: 'MacBook Pro',
    os: 'macOS',
    lastSeenAt: Date.now(),
    isOnline: true,
    battery: { level: 92, charging: true },
  },
  {
    deviceId: 'dev-pinned-offline',
    roomAlias: 'Studio iPad',
    isPinned: true,
    lastKnownName: 'iPad Pro',
    os: 'iPadOS',
    lastSeenAt: Date.now() - 45 * 60 * 1000,
    isOnline: false,
  },
  {
    deviceId: 'dev-unpinned-online',
    roomAlias: null,
    isPinned: false,
    lastKnownName: 'Pixel 9 Pro',
    os: 'Android',
    lastSeenAt: Date.now(),
    isOnline: true,
    battery: { level: 76, charging: false },
  },
  {
    deviceId: 'dev-unpinned-offline',
    roomAlias: null,
    isPinned: false,
    lastKnownName: 'ThinkPad X1',
    os: 'Linux',
    lastSeenAt: Date.now() - 3 * 60 * 60 * 1000,
    isOnline: false,
  },
];

function ContrastHarness() {
  const params = new URLSearchParams(window.location.search);
  const mode = params.get('mode') || 'install';

  if (mode === 'pills') {
    return React.createElement(
      'main',
      { className: 'min-h-screen p-6 space-y-4', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
      React.createElement(
        'div',
        { className: 'flex items-center gap-2' },
        React.createElement('span', { className: 'px-2.5 py-1 rounded-full text-xs font-semibold ab-badge-warning' }, 'Linux'),
        React.createElement('span', { className: 'px-2.5 py-1 rounded-full text-xs font-semibold ab-badge-success' }, 'Android')
      )
    );
  }

  if (mode === 'incoming-transfer') {
    return React.createElement(
      'main',
      { className: 'min-h-screen p-6', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
      React.createElement(IncomingTransferModal, {
        session: MOCK_INCOMING_SESSION,
        onPreview: async () => ({
          ok: true,
          destinationDisplay: MOCK_INCOMING_SESSION.defaultDestinationDisplay,
          collisionCount: MOCK_INCOMING_SESSION.collisionCount,
          files: MOCK_INCOMING_SESSION.files,
        }),
        onRespond: async () => ({ ok: true }),
      })
    );
  }

  if (mode === 'share-link-pending') {
    return React.createElement(
      'main',
      { className: 'min-h-screen p-6', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
      React.createElement(ShareLinkModal, {
        target: MOCK_SHARE_TARGET,
        onClose: () => {},
        serverInfo: MOCK_SHARE_SERVER_INFO,
      })
    );
  }

  if (mode === 'host-settings') {
    return React.createElement(
      'main',
      { className: 'min-h-screen p-6', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
      React.createElement(OfficeSecuritySettingsModal, {
        isOpen: true,
        onClose: () => {},
        officeSecurityEnabled: true,
        officePin: '1234',
        serverUrl: window.location.origin,
        serverInfo: MOCK_HOST_SETTINGS_SERVER_INFO,
        roomSettings: {
          roomName: 'AirBridge Room',
          maxParticipants: 0,
          allowUploads: true,
          allowChat: true,
          allowClipboard: true,
          requireReceiveReview: false,
        },
        onUpdateRoomSettings: async () => true,
        onUpdateVaultDestination: async () => ({ ok: true }),
        onConfigureSecurity: async () => true,
        onApproveDevice: async () => true,
        onUpdateHostClipboardPolicy: async () => ({ ok: true }),
        showToast: () => {},
      })
    );
  }

  if (mode === 'staging-queue-near-capacity') {
    return React.createElement(
      'main',
      { className: 'min-h-screen p-6', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
      React.createElement(
        'div',
        { className: 'ab-card max-w-2xl mx-auto' },
        React.createElement(StagingQueueCard, {
          items: MOCK_STAGING_ITEMS,
          recipientSummary: 'All peers (2)',
          hostName: 'MacBook Pro',
          availableUploadBytes: 1000 * 1024 * 1024,
          isDraggingStage: false,
          onPickFiles: () => {},
          onPickFolder: () => {},
          onPickPhotos: () => {},
          onRemoveItem: () => {},
          onRemoveItems: () => {},
          onClearAll: () => {},
          onSend: () => {},
          onToggleEncrypt: () => {},
          onChangeEncryptPassphrase: () => {},
        })
      )
    );
  }

  if (mode === 'room-directory-offline') {
    return React.createElement(
      'main',
      { className: 'min-h-screen p-6', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
      React.createElement(RoomDirectoryCard, {
        entries: MOCK_ROOM_DIRECTORY_ENTRIES,
        isHost: true,
        onToggleTargetDevice: () => {},
        onMessagePeer: () => {},
        onUpdateEntry: async () => true,
        onRemoveEntry: async () => true,
        className: 'max-w-3xl mx-auto',
      })
    );
  }

  if (mode === 'vault-inline-rename') {
    return React.createElement(
      'main',
      { className: 'min-h-screen p-6 space-y-4', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
      React.createElement(
        'div',
        { className: 'ab-card max-w-xl mx-auto p-4 space-y-4' },
        React.createElement(
          'div',
          { className: 'space-y-1.5' },
          React.createElement('p', { className: 'text-xs font-medium', style: { color: 'var(--text-secondary)' } }, 'List variant'),
          React.createElement(VaultInlineRenameForm, {
            targetPath: 'quarterly-report.pdf',
            initialName: 'quarterly-report.pdf',
            variant: 'list',
            testIdPrefix: 'vault-list-rename',
            fallbackError: 'Rename failed',
            onRenamed: () => {},
            onError: () => {},
            onCancel: () => {},
          })
        ),
        React.createElement(
          'div',
          { className: 'space-y-1.5 max-w-xs' },
          React.createElement('p', { className: 'text-xs font-medium', style: { color: 'var(--text-secondary)' } }, 'Grid variant'),
          React.createElement(VaultInlineRenameForm, {
            targetPath: 'design-assets',
            initialName: 'design-assets',
            isDirectory: true,
            variant: 'grid',
            testIdPrefix: 'vault-grid-rename',
            fallbackError: 'Rename failed',
            onRenamed: () => {},
            onError: () => {},
            onCancel: () => {},
          })
        )
      )
    );
  }

  if (mode === 'switch-async-focus') {
    const [successOn, setSuccessOn] = useState(true);
    const [successOff, setSuccessOff] = useState(false);
    const [accentOn, setAccentOn] = useState(true);
    const [busySwitch, setBusySwitch] = useState(false);
    const [remoteMediaAllowed, setRemoteMediaAllowed] = useState(false);
    const [saveCount, setSaveCount] = useState(0);

    const handleAsyncSwitchChange = (nextVal) => {
      setBusySwitch(true);
      setSaveCount((c) => c + 1);
      window.__resolveAsyncSwitch = () => {
        setSuccessOff(nextVal);
        setBusySwitch(false);
      };
    };

    const handleAsyncRemoteMedia = async (updates) => {
      setSaveCount((c) => c + 1);
      await new Promise((resolve) => {
        window.__resolveRemoteMedia = resolve;
      });
      if (typeof updates.allowRemoteMediaControl === 'boolean') {
        setRemoteMediaAllowed(updates.allowRemoteMediaControl);
      }
      return true;
    };

    return React.createElement(
      'main',
      { className: 'min-h-screen p-6 space-y-4', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
      React.createElement(
        'div',
        { className: 'ab-card max-w-xl mx-auto p-4 space-y-4', 'data-testid': 'switch-audit-panel', 'data-save-count': String(saveCount) },
        React.createElement(
          'div',
          { className: 'flex items-center justify-between gap-3' },
          React.createElement('span', { className: 'text-sm font-medium' }, 'Success On'),
          React.createElement(AccessibleSwitch, {
            checked: successOn,
            tone: 'success',
            'aria-label': 'Success On',
            onChange: setSuccessOn,
          })
        ),
        React.createElement(
          'div',
          { className: 'flex items-center justify-between gap-3' },
          React.createElement('span', { className: 'text-sm font-medium' }, 'Success Off Async'),
          React.createElement(AccessibleSwitch, {
            checked: successOff,
            busy: busySwitch,
            tone: 'success',
            'aria-label': 'Success Off Async',
            onChange: handleAsyncSwitchChange,
          })
        ),
        React.createElement(
          'div',
          { className: 'flex items-center justify-between gap-3' },
          React.createElement('span', { className: 'text-sm font-medium' }, 'Accent On'),
          React.createElement(AccessibleSwitch, {
            checked: accentOn,
            tone: 'accent',
            'aria-label': 'Accent On',
            onChange: setAccentOn,
          })
        )
      ),
      React.createElement(
        'div',
        { className: 'ab-card max-w-xl mx-auto' },
        React.createElement(RemoteMediaCard, {
          isConnected: true,
          isHost: true,
          hostLabel: 'MacBook Pro',
          allowRemoteMediaControl: remoteMediaAllowed,
          canUpdateRoomSettings: true,
          mediaState: null,
          onUpdateRoomSettings: handleAsyncRemoteMedia,
        })
      )
    );
  }

  return React.createElement(
    'main',
    { className: 'min-h-screen p-6', style: { background: 'var(--surface)', color: 'var(--text-primary)' } }
  );
}

document.documentElement.classList.toggle('dark', localStorage.getItem('airbridge_theme') === 'dark');
createRoot(document.getElementById('root')).render(
  React.createElement(LazyMotion, { features: domAnimation, strict: true }, React.createElement(ContrastHarness))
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

function createMockServerInfo({ isHost = true, officeEnabled = true } = {}) {
  return {
    primaryIp: '192.168.1.42',
    port: 5050,
    httpsPort: 5443,
    os: 'macOS',
    isMac: true,
    isWindows: false,
    isHost,
    downloadsDir: '~/Downloads/AirBridge',
    tlsFingerprint: 'AA:BB:CC:DD:EE:FF:11:22:33:44:55:66',
    allIps: [
      { address: '192.168.1.42', interface: 'en0', isWifi: true },
    ],
    officeSecurity: {
      enabled: officeEnabled,
      pin: isHost ? '1234' : undefined,
      authenticated: isHost,
      requiresAuth: officeEnabled && !isHost,
      isPendingApproval: false,
    },
    approvedDevices: [],
    pendingApprovalRequests: [],
  };
}

async function runContrastCheck(page, label, failures) {
  await page.waitForTimeout(260);
  const result = await new AxeBuilder({ page })
    .withRules(['color-contrast'])
    .analyze();

  if (result.violations.length > 0) {
    for (const violation of result.violations) {
      for (const node of violation.nodes) {
        failures.push({
          label,
          target: node.target.join(' > '),
          summary: node.failureSummary || violation.help,
          html: node.html,
        });
      }
    }
    console.error(`  [FAIL] ${label}: ${result.violations.reduce((sum, v) => sum + v.nodes.length, 0)} contrast node(s) failed`);
  } else {
    console.log(`  [PASS] ${label}`);
  }
}

async function runLabelInNameCheck(page, label, failures) {
  await page.waitForTimeout(180);
  const result = await new AxeBuilder({ page })
    .withRules(['label-content-name-mismatch'])
    .analyze();

  if (result.violations.length > 0) {
    for (const violation of result.violations) {
      for (const node of violation.nodes) {
        failures.push({
          label,
          target: node.target.join(' > '),
          summary: node.failureSummary || violation.help,
          html: node.html,
        });
      }
    }
    console.error(
      `  [FAIL] ${label}: ${result.violations.reduce((sum, v) => sum + v.nodes.length, 0)} label-content-name-mismatch node(s) failed`
    );
  } else {
    console.log(`  [PASS] ${label}`);
  }
}

async function setSurfaceStyleAndFlush(page, styleName, selector = 'button[role="switch"]') {
  await page.evaluate(async ({ style, sel }) => {
    if (style === 'default') {
      delete document.documentElement.dataset.surfaceStyle;
    } else {
      document.documentElement.dataset.surfaceStyle = style;
    }
    void document.documentElement.offsetHeight;
    for (const el of document.querySelectorAll(sel)) {
      void getComputedStyle(el).backgroundColor;
    }
    await Promise.all(
      document.getAnimations({ subtree: true }).map((anim) => anim.finished.catch(() => {}))
    );
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }, { style: styleName, sel: selector });
}

async function runSwitchTrackContrastCheck(
  page,
  label,
  failures,
  { selector = 'button[role="switch"]', minRatio = 3.0, minCount = 1 } = {}
) {
  await page.waitForTimeout(180);
  const checks = await page.evaluate((sel) => {
    function parseRgba(cssColor) {
      if (!cssColor || cssColor === 'transparent') {
        return { r: 0, g: 0, b: 0, a: 0 };
      }
      const match = cssColor.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/i);
      if (!match) return null;
      return {
        r: Number(match[1]),
        g: Number(match[2]),
        b: Number(match[3]),
        a: match[4] !== undefined ? Number(match[4]) : 1,
      };
    }

    function compositeOver(fg, bg) {
      const a = fg.a;
      return {
        r: fg.r * a + bg.r * (1 - a),
        g: fg.g * a + bg.g * (1 - a),
        b: fg.b * a + bg.b * (1 - a),
        a: 1,
      };
    }

    function resolveEffectiveBackground(element) {
      const layers = [];
      let current = element;
      while (current && current.nodeType === 1) {
        const parsed = parseRgba(getComputedStyle(current).backgroundColor);
        if (parsed && parsed.a > 0) {
          layers.push(parsed);
          if (parsed.a >= 0.999) break;
        }
        current = current.parentElement;
      }
      let result = { r: 255, g: 255, b: 255, a: 1 };
      for (let i = layers.length - 1; i >= 0; i -= 1) {
        result = compositeOver(layers[i], result);
      }
      return result;
    }

    function toLinear(channel) {
      const s = channel / 255;
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    }

    function relativeLuminance(color) {
      return 0.2126 * toLinear(color.r) + 0.7152 * toLinear(color.g) + 0.0722 * toLinear(color.b);
    }

    function contrastRatio(c1, c2) {
      const l1 = relativeLuminance(c1);
      const l2 = relativeLuminance(c2);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    }

    function toHex(color) {
      return (
        '#' +
        [color.r, color.g, color.b]
          .map((v) => Math.round(v).toString(16).padStart(2, '0'))
          .join('')
          .toUpperCase()
      );
    }

    const switches = Array.from(document.querySelectorAll(sel)).filter((el) => {
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    });

    return switches.map((btn, index) => {
      // Distinguish inline AccessibleSwitch (button IS the track, child span is thumb)
      // from whole-card switch buttons (child span[aria-hidden="true"] IS the track, grandchild is thumb).
      const directAriaHidden = btn.querySelector(':scope > span[aria-hidden="true"]');
      const hasNestedThumb = Boolean(directAriaHidden && directAriaHidden.firstElementChild);
      const trackEl = hasNestedThumb ? directAriaHidden : btn;
      const thumbEl = hasNestedThumb ? directAriaHidden.firstElementChild : directAriaHidden;
      const surfaceEl = hasNestedThumb ? btn : btn.parentElement;

      const surfaceBg = surfaceEl ? resolveEffectiveBackground(surfaceEl) : { r: 255, g: 255, b: 255, a: 1 };
      const trackBg = resolveEffectiveBackground(trackEl);
      const thumbBg = thumbEl ? resolveEffectiveBackground(thumbEl) : { r: 255, g: 255, b: 255, a: 1 };

      const trackVsSurface = contrastRatio(trackBg, surfaceBg);
      const trackVsThumb = contrastRatio(trackBg, thumbBg);
      const name = (btn.getAttribute('aria-label') || btn.textContent || `switch-${index}`).trim().slice(0, 60);

      return {
        index,
        name,
        checked: btn.getAttribute('aria-checked') === 'true',
        surfaceHex: toHex(surfaceBg),
        trackHex: toHex(trackBg),
        thumbHex: toHex(thumbBg),
        trackVsSurface: Number(trackVsSurface.toFixed(2)),
        trackVsThumb: Number(trackVsThumb.toFixed(2)),
        html: btn.outerHTML.slice(0, 260),
      };
    });
  }, selector);

  if (checks.length < minCount) {
    failures.push({
      label,
      target: selector,
      summary: `Expected at least ${minCount} switch control(s), found ${checks.length}.`,
      html: '',
    });
    console.error(`  [FAIL] ${label}: expected >= ${minCount} switches, found ${checks.length}`);
    return;
  }

  let failedCount = 0;
  for (const check of checks) {
    if (check.trackVsSurface < minRatio) {
      failedCount += 1;
      failures.push({
        label,
        target: `Switch[${check.index}] "${check.name}" (track vs surface)`,
        summary: `SC 1.4.11 non-text contrast failed: track ${check.trackHex} vs surface ${check.surfaceHex} is ${check.trackVsSurface}:1 (minimum ${minRatio.toFixed(1)}:1).`,
        html: check.html,
      });
    }
    if (check.trackVsThumb < minRatio) {
      failedCount += 1;
      failures.push({
        label,
        target: `Switch[${check.index}] "${check.name}" (track vs thumb)`,
        summary: `SC 1.4.11 non-text contrast failed: track ${check.trackHex} vs thumb ${check.thumbHex} is ${check.trackVsThumb}:1 (minimum ${minRatio.toFixed(1)}:1).`,
        html: check.html,
      });
    }
  }

  if (failedCount > 0) {
    console.error(`  [FAIL] ${label}: ${failedCount} SC 1.4.11 switch track contrast check(s) failed`);
  } else {
    const minSurface = Math.min(...checks.map((c) => c.trackVsSurface)).toFixed(2);
    const minThumb = Math.min(...checks.map((c) => c.trackVsThumb)).toFixed(2);
    console.log(
      `  [PASS] ${label} [${checks.length} switches, min track/surface ${minSurface}:1, min track/thumb ${minThumb}:1]`
    );
  }
}

async function runToggleCardContrastCheck(
  page,
  label,
  failures,
  { minTrackRatio = 3.0, minDescriptionRatio = 4.5, minCount = 5 } = {}
) {
  await page.waitForTimeout(180);
  const checks = await page.evaluate(() => {
    function parseRgba(cssColor) {
      if (!cssColor || cssColor === 'transparent') {
        return { r: 0, g: 0, b: 0, a: 0 };
      }
      const match = cssColor.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/i);
      if (!match) return null;
      return {
        r: Number(match[1]),
        g: Number(match[2]),
        b: Number(match[3]),
        a: match[4] !== undefined ? Number(match[4]) : 1,
      };
    }

    function compositeOver(fg, bg) {
      const a = fg.a;
      return {
        r: fg.r * a + bg.r * (1 - a),
        g: fg.g * a + bg.g * (1 - a),
        b: fg.b * a + bg.b * (1 - a),
        a: 1,
      };
    }

    function resolveEffectiveBackground(element) {
      const layers = [];
      let current = element;
      while (current && current.nodeType === 1) {
        const parsed = parseRgba(getComputedStyle(current).backgroundColor);
        if (parsed && parsed.a > 0) {
          layers.push(parsed);
          if (parsed.a >= 0.999) break;
        }
        current = current.parentElement;
      }
      let result = { r: 255, g: 255, b: 255, a: 1 };
      for (let i = layers.length - 1; i >= 0; i -= 1) {
        result = compositeOver(layers[i], result);
      }
      return result;
    }

    function toLinear(channel) {
      const s = channel / 255;
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    }

    function relativeLuminance(color) {
      return 0.2126 * toLinear(color.r) + 0.7152 * toLinear(color.g) + 0.0722 * toLinear(color.b);
    }

    function contrastRatio(c1, c2) {
      const l1 = relativeLuminance(c1);
      const l2 = relativeLuminance(c2);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    }

    function toHex(color) {
      return (
        '#' +
        [color.r, color.g, color.b]
          .map((v) => Math.round(v).toString(16).padStart(2, '0'))
          .join('')
          .toUpperCase()
      );
    }

    const switches = Array.from(document.querySelectorAll('button[role="switch"].ab-card'));
    return switches.map((btn, index) => {
      const labelledBy = btn.getAttribute('aria-labelledby');
      const describedBy = btn.getAttribute('aria-describedby');
      const hasAriaLabel = btn.hasAttribute('aria-label');
      const titleEl = labelledBy ? document.getElementById(labelledBy) : null;
      const descEl = describedBy ? document.getElementById(describedBy) : null;
      const trackEl = btn.querySelector(':scope > span[aria-hidden="true"]');
      const thumbEl = trackEl ? trackEl.firstElementChild : null;

      const cardBg = resolveEffectiveBackground(btn);
      const trackBg = trackEl ? resolveEffectiveBackground(trackEl) : null;
      const thumbBg = thumbEl ? resolveEffectiveBackground(thumbEl) : null;
      const descColorRaw = descEl ? parseRgba(getComputedStyle(descEl).color) : null;
      const descColor = descColorRaw ? compositeOver(descColorRaw, cardBg) : null;

      const trackVsCard = trackBg ? contrastRatio(trackBg, cardBg) : 0;
      const trackVsThumb = trackBg && thumbBg ? contrastRatio(trackBg, thumbBg) : 0;
      const descVsCard = descColor ? contrastRatio(descColor, cardBg) : 0;

      return {
        index,
        checked: btn.getAttribute('aria-checked') === 'true',
        hasAriaLabel,
        titleText: (titleEl?.textContent || '').trim(),
        cardBgHex: toHex(cardBg),
        trackHex: trackBg ? toHex(trackBg) : 'none',
        thumbHex: thumbBg ? toHex(thumbBg) : 'none',
        descHex: descColor ? toHex(descColor) : 'none',
        trackVsCard: Number(trackVsCard.toFixed(2)),
        trackVsThumb: Number(trackVsThumb.toFixed(2)),
        descVsCard: Number(descVsCard.toFixed(2)),
        html: btn.outerHTML.slice(0, 260),
      };
    });
  });

  if (checks.length < minCount) {
    failures.push({
      label,
      target: 'button[role="switch"].ab-card',
      summary: `Expected at least ${minCount} ToggleCard switches, found ${checks.length}.`,
      html: '',
    });
    console.error(`  [FAIL] ${label}: expected >= ${minCount} ToggleCard switches, found ${checks.length}`);
    return;
  }

  let failedCount = 0;
  for (const check of checks) {
    if (check.hasAriaLabel || !check.titleText) {
      failedCount += 1;
      failures.push({
        label,
        target: `ToggleCard[${check.index}] "${check.titleText}" (SC 2.5.3 title binding)`,
        summary: `ToggleCard must bind accessible name via aria-labelledby without aria-label override (hasAriaLabel=${check.hasAriaLabel}, titleText="${check.titleText}").`,
        html: check.html,
      });
    }
    if (check.trackVsCard < minTrackRatio) {
      failedCount += 1;
      failures.push({
        label,
        target: `ToggleCard[${check.index}] "${check.titleText}" (track vs card)`,
        summary: `SC 1.4.11 non-text contrast failed: track ${check.trackHex} vs card ${check.cardBgHex} is ${check.trackVsCard}:1 (minimum ${minTrackRatio.toFixed(1)}:1).`,
        html: check.html,
      });
    }
    if (check.trackVsThumb < minTrackRatio) {
      failedCount += 1;
      failures.push({
        label,
        target: `ToggleCard[${check.index}] "${check.titleText}" (track vs thumb)`,
        summary: `SC 1.4.11 non-text contrast failed: track ${check.trackHex} vs thumb ${check.thumbHex} is ${check.trackVsThumb}:1 (minimum ${minTrackRatio.toFixed(1)}:1).`,
        html: check.html,
      });
    }
    if (check.descVsCard < minDescriptionRatio) {
      failedCount += 1;
      failures.push({
        label,
        target: `ToggleCard[${check.index}] "${check.titleText}" (description vs card)`,
        summary: `SC 1.4.3 text contrast failed: description ${check.descHex} vs card ${check.cardBgHex} is ${check.descVsCard}:1 (minimum ${minDescriptionRatio.toFixed(1)}:1).`,
        html: check.html,
      });
    }
  }

  if (failedCount > 0) {
    console.error(`  [FAIL] ${label}: ${failedCount} ToggleCard contrast/binding check(s) failed`);
  } else {
    const minCard = Math.min(...checks.map((c) => c.trackVsCard)).toFixed(2);
    const minThumb = Math.min(...checks.map((c) => c.trackVsThumb)).toFixed(2);
    const minDesc = Math.min(...checks.map((c) => c.descVsCard)).toFixed(2);
    console.log(
      `  [PASS] ${label} [${checks.length} switches, min track/card ${minCard}:1, min track/thumb ${minThumb}:1, min desc ${minDesc}:1]`
    );
  }
}

async function runProgressBarContrastCheck(page, label, failures, minRatio = 3.0) {
  await page.waitForTimeout(260);
  const checks = await page.evaluate(() => {
    function parseRgba(cssColor) {
      if (!cssColor || cssColor === 'transparent') {
        return { r: 0, g: 0, b: 0, a: 0 };
      }
      const match = cssColor.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/i);
      if (!match) return null;
      return {
        r: Number(match[1]),
        g: Number(match[2]),
        b: Number(match[3]),
        a: match[4] !== undefined ? Number(match[4]) : 1,
      };
    }

    function compositeOver(fg, bg) {
      const a = fg.a;
      return {
        r: fg.r * a + bg.r * (1 - a),
        g: fg.g * a + bg.g * (1 - a),
        b: fg.b * a + bg.b * (1 - a),
        a: 1,
      };
    }

    function resolveEffectiveBackground(element) {
      const layers = [];
      let current = element;
      while (current && current.nodeType === 1) {
        const parsed = parseRgba(getComputedStyle(current).backgroundColor);
        if (parsed && parsed.a > 0) {
          layers.push(parsed);
          if (parsed.a >= 0.999) break;
        }
        current = current.parentElement;
      }
      let result = { r: 255, g: 255, b: 255, a: 1 };
      for (let i = layers.length - 1; i >= 0; i -= 1) {
        result = compositeOver(layers[i], result);
      }
      return result;
    }

    function toLinear(channel) {
      const s = channel / 255;
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    }

    function relativeLuminance(color) {
      return 0.2126 * toLinear(color.r) + 0.7152 * toLinear(color.g) + 0.0722 * toLinear(color.b);
    }

    function contrastRatio(c1, c2) {
      const l1 = relativeLuminance(c1);
      const l2 = relativeLuminance(c2);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    }

    function toHex(color) {
      return (
        '#' +
        [color.r, color.g, color.b]
          .map((v) => Math.round(v).toString(16).padStart(2, '0'))
          .join('')
          .toUpperCase()
      );
    }

    const bars = Array.from(document.querySelectorAll('[role="progressbar"]'));
    return bars.map((bar, index) => {
      const fill = bar.firstElementChild;
      const container = bar.parentElement;
      const fillColor = fill ? resolveEffectiveBackground(fill) : null;
      const trackColor = resolveEffectiveBackground(bar);
      const containerColor = container ? resolveEffectiveBackground(container) : trackColor;
      const fillVsTrack = fillColor ? contrastRatio(fillColor, trackColor) : 0;
      const fillVsContainer = fillColor ? contrastRatio(fillColor, containerColor) : 0;
      return {
        index,
        ariaLabel: bar.getAttribute('aria-label') || `progressbar-${index}`,
        fillHex: fillColor ? toHex(fillColor) : 'none',
        trackHex: toHex(trackColor),
        containerHex: toHex(containerColor),
        fillVsTrack: Number(fillVsTrack.toFixed(2)),
        fillVsContainer: Number(fillVsContainer.toFixed(2)),
        html: bar.outerHTML,
      };
    });
  });

  if (checks.length === 0) {
    failures.push({
      label,
      target: '[role="progressbar"]',
      summary: 'Expected at least one [role="progressbar"] element for SC 1.4.11 verification, found 0.',
      html: '',
    });
    console.error(`  [FAIL] ${label}: no [role="progressbar"] found`);
    return;
  }

  let failedCount = 0;
  for (const check of checks) {
    if (check.fillVsTrack < minRatio) {
      failedCount += 1;
      failures.push({
        label,
        target: `[role="progressbar"][aria-label="${check.ariaLabel}"] (fill vs track)`,
        summary: `SC 1.4.11 non-text contrast failed: fill ${check.fillHex} vs track ${check.trackHex} is ${check.fillVsTrack}:1 (minimum ${minRatio.toFixed(1)}:1).`,
        html: check.html,
      });
    }
    if (check.fillVsContainer < minRatio) {
      failedCount += 1;
      failures.push({
        label,
        target: `[role="progressbar"][aria-label="${check.ariaLabel}"] (fill vs outer container)`,
        summary: `SC 1.4.11 non-text contrast failed: fill ${check.fillHex} vs outer container ${check.containerHex} is ${check.fillVsContainer}:1 (minimum ${minRatio.toFixed(1)}:1).`,
        html: check.html,
      });
    }
  }

  if (failedCount > 0) {
    console.error(`  [FAIL] ${label}: ${failedCount} SC 1.4.11 progressbar contrast check(s) failed`);
  } else {
    const summary = checks
      .map((c) => `${c.fillHex} vs track ${c.trackHex} (${c.fillVsTrack}:1), vs strip ${c.containerHex} (${c.fillVsContainer}:1)`)
      .join('; ');
    console.log(`  [PASS] ${label} [${summary}]`);
  }
}

async function runControlBorderContrastCheck(
  page,
  label,
  selector,
  failures,
  { minRatio = 3.0, minCount = 1 } = {}
) {
  await page.waitForTimeout(180);
  const checks = await page.evaluate((sel) => {
    function parseRgba(cssColor) {
      if (!cssColor || cssColor === 'transparent') {
        return { r: 0, g: 0, b: 0, a: 0 };
      }
      const match = cssColor.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/i);
      if (!match) return null;
      return {
        r: Number(match[1]),
        g: Number(match[2]),
        b: Number(match[3]),
        a: match[4] !== undefined ? Number(match[4]) : 1,
      };
    }

    function compositeOver(fg, bg) {
      const a = fg.a;
      return {
        r: fg.r * a + bg.r * (1 - a),
        g: fg.g * a + bg.g * (1 - a),
        b: fg.b * a + bg.b * (1 - a),
        a: 1,
      };
    }

    function resolveEffectiveBackground(element) {
      const layers = [];
      let current = element;
      while (current && current.nodeType === 1) {
        const parsed = parseRgba(getComputedStyle(current).backgroundColor);
        if (parsed && parsed.a > 0) {
          layers.push(parsed);
          if (parsed.a >= 0.999) break;
        }
        current = current.parentElement;
      }
      let result = { r: 255, g: 255, b: 255, a: 1 };
      for (let i = layers.length - 1; i >= 0; i -= 1) {
        result = compositeOver(layers[i], result);
      }
      return result;
    }

    function toLinear(channel) {
      const s = channel / 255;
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    }

    function relativeLuminance(color) {
      return 0.2126 * toLinear(color.r) + 0.7152 * toLinear(color.g) + 0.0722 * toLinear(color.b);
    }

    function contrastRatio(c1, c2) {
      const l1 = relativeLuminance(c1);
      const l2 = relativeLuminance(c2);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    }

    function toHex(color) {
      return (
        '#' +
        [color.r, color.g, color.b]
          .map((v) => Math.round(v).toString(16).padStart(2, '0'))
          .join('')
          .toUpperCase()
      );
    }

    const elements = Array.from(document.querySelectorAll(sel));
    return elements.map((el, index) => {
      const style = getComputedStyle(el);
      const rawBorder = parseRgba(style.borderTopColor);
      const innerBg = resolveEffectiveBackground(el);
      const outerBg = el.parentElement ? resolveEffectiveBackground(el.parentElement) : innerBg;
      const borderOverInner = rawBorder ? compositeOver(rawBorder, innerBg) : null;
      const borderOverOuter = rawBorder ? compositeOver(rawBorder, outerBg) : null;
      const ratioVsInner = borderOverInner ? contrastRatio(borderOverInner, innerBg) : 0;
      const ratioVsOuter = borderOverOuter ? contrastRatio(borderOverOuter, outerBg) : 0;
      return {
        index,
        text: (el.textContent || '').trim().slice(0, 50),
        borderHex: borderOverInner ? toHex(borderOverInner) : 'none',
        innerBgHex: toHex(innerBg),
        outerBgHex: toHex(outerBg),
        ratioVsInner: Number(ratioVsInner.toFixed(2)),
        ratioVsOuter: Number(ratioVsOuter.toFixed(2)),
        html: el.outerHTML.slice(0, 240),
      };
    });
  }, selector);

  if (checks.length < minCount) {
    failures.push({
      label,
      target: selector,
      summary: `Expected at least ${minCount} element(s) matching "${selector}" for SC 1.4.11 border contrast verification, found ${checks.length}.`,
      html: '',
    });
    console.error(`  [FAIL] ${label}: expected >= ${minCount} element(s), found ${checks.length}`);
    return;
  }

  let failedCount = 0;
  for (const check of checks) {
    if (check.ratioVsInner < minRatio) {
      failedCount += 1;
      failures.push({
        label,
        target: `${selector}[${check.index}] "${check.text}" (border vs element bg)`,
        summary: `SC 1.4.11 non-text contrast failed: border ${check.borderHex} vs element bg ${check.innerBgHex} is ${check.ratioVsInner}:1 (minimum ${minRatio.toFixed(1)}:1).`,
        html: check.html,
      });
    }
    if (check.ratioVsOuter < minRatio) {
      failedCount += 1;
      failures.push({
        label,
        target: `${selector}[${check.index}] "${check.text}" (border vs parent bg)`,
        summary: `SC 1.4.11 non-text contrast failed: border ${check.borderHex} vs parent bg ${check.outerBgHex} is ${check.ratioVsOuter}:1 (minimum ${minRatio.toFixed(1)}:1).`,
        html: check.html,
      });
    }
  }

  if (failedCount > 0) {
    console.error(`  [FAIL] ${label}: ${failedCount} SC 1.4.11 border contrast check(s) failed`);
  } else {
    const minInner = Math.min(...checks.map((c) => c.ratioVsInner)).toFixed(2);
    const minOuter = Math.min(...checks.map((c) => c.ratioVsOuter)).toFixed(2);
    console.log(
      `  [PASS] ${label} [${checks.length} control(s), min border/inner ${minInner}:1, min border/outer ${minOuter}:1]`
    );
  }
}

async function runIconButtonContrastCheck(
  page,
  label,
  selector,
  failures,
  { minRatio = 3.0, minCount = 1 } = {}
) {
  await page.waitForTimeout(180);
  const checks = await page.evaluate((sel) => {
    function parseRgba(cssColor) {
      if (!cssColor || cssColor === 'transparent' || cssColor === 'none') {
        return null;
      }
      const match = cssColor.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/i);
      if (!match) return null;
      return {
        r: Number(match[1]),
        g: Number(match[2]),
        b: Number(match[3]),
        a: match[4] !== undefined ? Number(match[4]) : 1,
      };
    }

    function compositeOver(fg, bg) {
      const a = fg.a;
      return {
        r: fg.r * a + bg.r * (1 - a),
        g: fg.g * a + bg.g * (1 - a),
        b: fg.b * a + bg.b * (1 - a),
        a: 1,
      };
    }

    function resolveEffectiveBackground(element) {
      const layers = [];
      let current = element;
      while (current && current.nodeType === 1) {
        const parsed = parseRgba(getComputedStyle(current).backgroundColor);
        if (parsed && parsed.a > 0) {
          layers.push(parsed);
          if (parsed.a >= 0.999) break;
        }
        current = current.parentElement;
      }
      let result = { r: 255, g: 255, b: 255, a: 1 };
      for (let i = layers.length - 1; i >= 0; i -= 1) {
        result = compositeOver(layers[i], result);
      }
      return result;
    }

    function toLinear(channel) {
      const s = channel / 255;
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    }

    function relativeLuminance(color) {
      return 0.2126 * toLinear(color.r) + 0.7152 * toLinear(color.g) + 0.0722 * toLinear(color.b);
    }

    function contrastRatio(c1, c2) {
      const l1 = relativeLuminance(c1);
      const l2 = relativeLuminance(c2);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    }

    function toHex(color) {
      return (
        '#' +
        [color.r, color.g, color.b]
          .map((v) => Math.round(v).toString(16).padStart(2, '0'))
          .join('')
          .toUpperCase()
      );
    }

    const elements = Array.from(document.querySelectorAll(sel));
    return elements.map((el, index) => {
      const svg = el.querySelector('svg');
      const buttonBg = resolveEffectiveBackground(el);
      const svgStyle = svg ? getComputedStyle(svg) : null;
      const rawFg =
        (svgStyle && (parseRgba(svgStyle.stroke) || parseRgba(svgStyle.color))) ||
        parseRgba(getComputedStyle(el).color);
      const fgOverBg = rawFg ? compositeOver(rawFg, buttonBg) : null;
      const ratio = fgOverBg ? contrastRatio(fgOverBg, buttonBg) : 0;
      return {
        index,
        testId: el.getAttribute('data-testid') || `icon-btn-${index}`,
        fgHex: fgOverBg ? toHex(fgOverBg) : 'none',
        bgHex: toHex(buttonBg),
        ratio: Number(ratio.toFixed(2)),
        html: el.outerHTML.slice(0, 240),
      };
    });
  }, selector);

  if (checks.length < minCount) {
    failures.push({
      label,
      target: selector,
      summary: `Expected at least ${minCount} element(s) matching "${selector}" for SC 1.4.11 icon contrast verification, found ${checks.length}.`,
      html: '',
    });
    console.error(`  [FAIL] ${label}: expected >= ${minCount} element(s), found ${checks.length}`);
    return;
  }

  let failedCount = 0;
  for (const check of checks) {
    if (check.ratio < minRatio) {
      failedCount += 1;
      failures.push({
        label,
        target: `${selector}[data-testid="${check.testId}"] (icon fg vs button bg)`,
        summary: `SC 1.4.11 / G207 non-text contrast failed: icon ${check.fgHex} vs button bg ${check.bgHex} is ${check.ratio}:1 (minimum ${minRatio.toFixed(1)}:1).`,
        html: check.html,
      });
    }
  }

  if (failedCount > 0) {
    console.error(`  [FAIL] ${label}: ${failedCount} SC 1.4.11 icon contrast check(s) failed`);
  } else {
    const summary = checks.map((c) => `${c.testId}: ${c.fgHex} on ${c.bgHex} (${c.ratio}:1)`).join('; ');
    console.log(`  [PASS] ${label} [${summary}]`);
  }
}

async function setupAppRoutes(page, { isHost = true, officeEnabled = true, devices = [], sendRingRef = null } = {}) {
  const serverInfo = createMockServerInfo({ isHost, officeEnabled });
  const now = Date.now();

  await page.route('**/api/info', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(serverInfo),
    })
  );

  await page.route('**/api/files', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        files: [
          {
            name: 'quarterly-report.pdf',
            size: 245760,
            path: '/uploads/quarterly-report.pdf',
            modified: now,
            isDirectory: false,
          },
          {
            name: 'design-assets',
            size: 1048576,
            path: '/uploads/design-assets',
            modified: now,
            isDirectory: true,
            fileCount: 4,
          },
        ],
      }),
    })
  );

  await page.route('**/api/office/join-ticket', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ticket: 'sample-ticket-5m' }),
    })
  );

  await page.route('**/api/office/download-token', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ token: 'sample-download-token' }),
    })
  );

  await page.route('**/api/office/verify-pin', (route) =>
    route.fulfill({
      status: 401,
      contentType: 'application/json',
      body: JSON.stringify({ success: false, error: 'Invalid PIN. Check the code on the host screen.' }),
    })
  );

  await page.route('**/api/vault/destination', (route) =>
    route.fulfill({
      status: 400,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'Directory does not exist or is not writable.' }),
    })
  );

  const roomSettings = {
    roomName: 'AirBridge Room',
    maxParticipants: 0,
    allowUploads: true,
    allowChat: true,
    allowClipboard: true,
    allowRemoteMediaControl: true,
  };

  await page.route('**/api/room-settings', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(roomSettings),
    })
  );

  await page.route('**/api/share-links', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ links: [] }),
    })
  );

  await page.routeWebSocket(/\/ws/, (ws) => {
    const initPayload = {
      type: 'init',
      isHost,
      hostToken: isHost ? 'mock-host-token' : undefined,
      officeSecurity: serverInfo.officeSecurity,
      roomSettings,
      devices,
      chatHistory: [
        {
          id: 'chat-1',
          from: 'Pixel 9 Pro',
          fromId: 'dev-android',
          text: 'Open docs at https://airbridge.local/guide',
          timestamp: now,
        },
      ],
      clipboardHistory: [
        {
          id: 'clip-1',
          from: 'Pixel 9 Pro',
          text: 'https://airbridge.local/shared-link',
          isUrl: true,
          timestamp: now,
        },
      ],
      serverInfo,
    };

    ws.onMessage(() => {
      if (officeEnabled && !isHost) {
        ws.send(JSON.stringify({ type: 'auth_required', officeSecurity: true }));
        return;
      }
      // Respond to registration with initial room snapshot
      ws.send(JSON.stringify(initPayload));
    });

    if (sendRingRef) {
      sendRingRef.trigger = () => {
        ws.send(JSON.stringify({
          type: 'ring_device',
          target: 'all',
          from: 'Pixel 9 Pro',
        }));
      };
    }

    setTimeout(() => {
      try {
        if (officeEnabled && !isHost) {
          ws.send(JSON.stringify({ type: 'auth_required', officeSecurity: true }));
        } else {
          ws.send(JSON.stringify(initPayload));
        }
      } catch {
        // Ignore if socket already closed
      }
    }, 80);
  });
}

async function auditTheme(browser, baseUrl, theme, failures) {
  console.log(`\nAuditing theme: ${theme}`);

  const createThemedContext = async () => {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      serviceWorkers: 'block',
      reducedMotion: 'reduce',
    });
    await context.addInitScript((selectedTheme) => {
      localStorage.setItem('airbridge_theme', selectedTheme);
      localStorage.setItem('airbridge_active_tab', 'files');
      document.documentElement.classList.toggle('dark', selectedTheme === 'dark');
    }, theme);
    return context;
  };

  // Pass 1: Main tabs, DevicePairingQR, CommandPaletteModal, RingingModal
  const mainContext = await createThemedContext();
  try {
    const page = await mainContext.newPage();
    const sendRingRef = { trigger: null };
    const peerDevices = [
      { id: 'dev-linux', name: 'Ubuntu Workstation', os: 'Linux', connectedAt: Date.now() },
      { id: 'dev-android', name: 'Pixel 9 Pro', os: 'Android', connectedAt: Date.now(), battery: { level: 88, charging: true } },
    ];
    await setupAppRoutes(page, { isHost: true, officeEnabled: true, devices: peerDevices, sendRingRef });

    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    await page.waitForSelector('text=quarterly-report.pdf', { timeout: 10000 });
    await runContrastCheck(page, `${theme}: Files tab (list view)`, failures);
    await runLabelInNameCheck(page, `${theme}: Files tab (label-content-name-mismatch)`, failures);

    // Open Change Host Save Folder modal and trigger vault-folder-error
    await page.locator('[data-testid="vault-folder-pill"]').click();
    await page.waitForSelector('[data-testid="vault-folder-input"]', { timeout: 5000 });
    await page.fill('[data-testid="vault-folder-input"]', '/nonexistent/airbridge-vault');
    await page.locator('[data-testid="vault-folder-save"]').click();
    await page.waitForSelector('[data-testid="vault-folder-error"]', { timeout: 5000 });
    await runContrastCheck(page, `${theme}: Change Host Save Folder modal (error state)`, failures);
    if (process.env.CONTRAST_SCREENSHOT_DIR) {
      await page.screenshot({ path: path.join(process.env.CONTRAST_SCREENSHOT_DIR, `save-folder-error-${theme}.png`) });
    }
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);

    // Switch to Clipboard tab (wait for lazy UniversalClipboard content, not TabLoadingShell)
    await page.getByRole('button', { name: 'Clipboard' }).first().click();
    await page.waitForSelector('text=airbridge.local/shared-link', { timeout: 5000 });
    await page.waitForTimeout(250);
    await runContrastCheck(page, `${theme}: Clipboard tab`, failures);

    // Switch to Chat tab
    await page.getByRole('button', { name: 'Chat' }).first().click();
    await page.waitForSelector('text=airbridge.local/guide', { timeout: 5000 });
    await runContrastCheck(page, `${theme}: Chat tab`, failures);

    // Switch to Tools tab (defaults to Quick Utilities sub-view)
    await page.getByRole('button', { name: 'Tools' }).first().click();
    await page.waitForSelector('[data-testid="tools-quick-utilities-panel"]', { timeout: 5000 });
    await page.waitForTimeout(200);
    await runContrastCheck(page, `${theme}: Tools tab (Quick Utilities)`, failures);

    // Switch to Host Controls sub-view inside Tools
    await page.locator('[data-testid="tools-tab-host-controls"]').click();
    await page.waitForSelector('[data-testid="host-permissions-bar"]', { timeout: 5000 });
    await page.waitForSelector('[data-testid="remote-media-host-toggle"]', { timeout: 5000 });
    await page.waitForTimeout(200);
    await runContrastCheck(page, `${theme}: Tools tab (Host Controls)`, failures);
    for (const surfaceStyle of ['default', 'soft', 'crisp']) {
      await setSurfaceStyleAndFlush(page, surfaceStyle, '[data-testid="remote-media-host-toggle"]');
      await runSwitchTrackContrastCheck(
        page,
        `${theme}/${surfaceStyle}: Host Controls permission switches contrast`,
        failures,
        { selector: '[data-testid="host-permissions-bar"] button[role="switch"]', minCount: 3 }
      );
      await runSwitchTrackContrastCheck(
        page,
        `${theme}/${surfaceStyle}: RemoteMediaCard switch track contrast`,
        failures,
        { selector: '[data-testid="remote-media-host-toggle"]', minCount: 1 }
      );
    }
    await setSurfaceStyleAndFlush(page, 'default', '[data-testid="remote-media-host-toggle"]');

    // Open DevicePairingQR modal (wait for lazy modal content, not ModalLoadingShell)
    await page.locator('button[title="Pair Device via QR"]').first().click();
    await page.waitForSelector('text=Single-Use Join Link', { timeout: 5000 });
    await page.waitForTimeout(300);
    await runContrastCheck(page, `${theme}: DevicePairingQR modal`, failures);
    if (process.env.CONTRAST_SCREENSHOT_DIR) {
      await page.screenshot({ path: path.join(process.env.CONTRAST_SCREENSHOT_DIR, `pairing-${theme}.png`) });
    }
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);

    // Open CommandPaletteModal
    await page.keyboard.press('Control+k');
    await page.waitForSelector('input[placeholder*="Jump to files"]', { timeout: 5000 });
    await runContrastCheck(page, `${theme}: CommandPaletteModal`, failures);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);

    // Trigger RingingModal via WebSocket
    if (sendRingRef.trigger) {
      sendRingRef.trigger();
      await page.waitForSelector('text=Device Alert!', { timeout: 5000 });
      await runContrastCheck(page, `${theme}: RingingModal`, failures);
      await page.getByRole('button', { name: /I Found It/i }).click();
      await page.waitForTimeout(200);
    }
  } finally {
    await mainContext.close();
  }

  // Pass 2: Dynamic Island Quick QR (rendered when no other peers are connected)
  const quickQrContext = await createThemedContext();
  try {
    const page = await quickQrContext.newPage();
    await setupAppRoutes(page, { isHost: true, officeEnabled: false, devices: [] });
    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    await page.locator('button[title="Expand Dynamic Island"]').first().click();
    await page.getByRole('button', { name: 'Quick QR' }).click();
    await page.waitForSelector('text=Scan to join room', { timeout: 5000 });
    await runContrastCheck(page, `${theme}: Dynamic Island Quick QR`, failures);
    await runLabelInNameCheck(page, `${theme}: Dynamic Island Quick QR (label-content-name-mismatch)`, failures);
    if (process.env.CONTRAST_SCREENSHOT_DIR) {
      await page.screenshot({ path: path.join(process.env.CONTRAST_SCREENSHOT_DIR, `quickqr-${theme}.png`) });
    }
    await page.getByRole('tab', { name: /Room/i }).click();
    await page.waitForSelector('[role="tabpanel"] button[role="switch"]', { timeout: 5000 });
    await runContrastCheck(page, `${theme}: Dynamic Island Room tab`, failures);
    for (const surfaceStyle of ['default', 'soft', 'crisp']) {
      await setSurfaceStyleAndFlush(page, surfaceStyle, '[role="tabpanel"] button[role="switch"]');
      await runSwitchTrackContrastCheck(
        page,
        `${theme}/${surfaceStyle}: Header Room permission switches contrast`,
        failures,
        { selector: '[role="tabpanel"] button[role="switch"]', minCount: 4 }
      );
    }
    await setSurfaceStyleAndFlush(page, 'default', '[role="tabpanel"] button[role="switch"]');
    if (process.env.CONTRAST_SCREENSHOT_DIR) {
      await page.screenshot({ path: path.join(process.env.CONTRAST_SCREENSHOT_DIR, `dynamic-island-room-${theme}.png`) });
    }
  } finally {
    await quickQrContext.close();
  }

  // Pass 3: OfficeLockModal (locked non-host peer + invalid PIN error)
  const lockContext = await createThemedContext();
  try {
    const page = await lockContext.newPage();
    await setupAppRoutes(page, { isHost: false, officeEnabled: true, devices: [] });
    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    await page.waitForSelector('text=Office Room Protected', { timeout: 10000 });
    await page.fill('input[aria-label="4-digit Office Room PIN"]', '9999');
    await page.getByRole('button', { name: 'Unlock Workspace' }).click();
    await page.waitForSelector('#office-pin-error', { timeout: 5000 });
    await runContrastCheck(page, `${theme}: OfficeLockModal (PIN error)`, failures);
  } finally {
    await lockContext.close();
  }

  // Pass 3b: /join lazy React route (default, error, and pending approval success status)
  const joinContext = await createThemedContext();
  try {
    const page = await joinContext.newPage();
    let joinResponseMode = 'error';
    await page.route('**/api/office/redeem-code', (route) => {
      if (joinResponseMode === 'error') {
        return route.fulfill({
          status: 401,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Invalid or expired pairing code.' }),
        });
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          pendingApproval: true,
          message: 'Code verified. Waiting for host approval...',
        }),
      });
    });
    await page.route('**/api/office/approval-status', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ approved: false }) })
    );

    await page.goto(`${baseUrl}/join`, { waitUntil: 'networkidle' });
    await page.waitForSelector('h1:has-text("Enter 6-digit pairing code")', { timeout: 10000 });
    await runContrastCheck(page, `${theme}: JoinRoomPage (/join default)`, failures);

    for (const surfaceStyle of ['default', 'soft', 'crisp']) {
      await page.evaluate((style) => {
        if (style === 'default') {
          document.documentElement.removeAttribute('data-surface-style');
        } else {
          document.documentElement.setAttribute('data-surface-style', style);
        }
      }, surfaceStyle);
      await runControlBorderContrastCheck(
        page,
        `${theme} (${surfaceStyle}): JoinRoomPage (.ab-input SC 1.4.11 border contrast)`,
        '.ab-input',
        failures,
        { minRatio: 3.0, minCount: 1 }
      );
    }
    await page.evaluate(() => {
      document.documentElement.removeAttribute('data-surface-style');
    });

    await page.locator('.digit-input').first().focus();
    await page.keyboard.type('123456');
    await page.locator('#join-submit').click();
    await page.waitForSelector('[data-testid="join-status"]:has-text("Invalid or expired pairing code.")', { timeout: 5000 });
    await runContrastCheck(page, `${theme}: JoinRoomPage (/join error status)`, failures);

    joinResponseMode = 'success';
    await page.locator('.digit-input').first().focus();
    await page.keyboard.type('654321');
    await page.locator('#join-submit').click();
    await page.waitForSelector('[data-testid="join-status"]:has-text("Code verified. Waiting for host approval...")', { timeout: 5000 });
    await runContrastCheck(page, `${theme}: JoinRoomPage (/join success status)`, failures);
  } finally {
    await joinContext.close();
  }

  // Pass 4: DeviceOsIcon pills & modals
  const harnessContext = await createThemedContext();
  try {
    const page = await harnessContext.newPage();
    await page.goto(`${baseUrl}/contrast-harness.html?mode=pills`, { waitUntil: 'networkidle' });
    await page.waitForSelector('text=Linux', { timeout: 5000 });
    await runContrastCheck(page, `${theme}: DeviceOsIcon pills (Linux & Android)`, failures);

    // IncomingTransferModal with collision and non-collision files
    await page.goto(`${baseUrl}/contrast-harness.html?mode=incoming-transfer`, { waitUntil: 'networkidle' });
    await page.waitForSelector('text=Incoming Transfer from Pixel 9 Pro', { timeout: 5000 });
    await runContrastCheck(page, `${theme}: IncomingTransferModal (collision + ready files)`, failures);
    if (process.env.CONTRAST_SCREENSHOT_DIR) {
      await page.screenshot({ path: path.join(process.env.CONTRAST_SCREENSHOT_DIR, `incoming-transfer-${theme}.png`) });
    }

    // ShareLinkModal with pending Incoming Requests (default + hovered Accept button)
    const now = Date.now();
    const mockPendingLink = {
      id: 'share-audit-1',
      token: 'sample-share-token',
      sharePath: '/s/sample-share-token',
      mode: 'send',
      path: 'quarterly-report.pdf',
      items: [
        {
          index: 0,
          relPath: 'quarterly-report.pdf',
          name: 'quarterly-report.pdf',
          isDirectory: false,
          size: 245760,
          fileCount: null,
        },
      ],
      isBundle: false,
      dropFolder: null,
      name: 'quarterly-report.pdf',
      isDirectory: false,
      size: 245760,
      fileCount: null,
      createdAt: now - 60000,
      expiresAt: now + 3540000,
      expiresIn: '1h',
      requirePin: false,
      pin: null,
      singleUse: false,
      autoAccept: false,
      downloadCount: 0,
      uploadCount: 0,
      pendingRequests: [
        {
          id: 'req-audit-1',
          deviceLabel: 'Pixel 9 Pro',
          action: 'download',
          itemIndex: 0,
          summary: 'Download quarterly-report.pdf (240.0 KB)',
          status: 'pending',
          createdAt: now - 15000,
          expiresAt: now + 285000,
        },
      ],
      revoked: false,
    };
    await page.route('**/api/share-links*', (route) => {
      const url = route.request().url();
      if (url.includes('/api/share-links/share-audit-1')) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(mockPendingLink),
        });
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ links: [mockPendingLink] }),
      });
    });
    await page.goto(`${baseUrl}/contrast-harness.html?mode=share-link-pending`, { waitUntil: 'networkidle' });
    await page.waitForSelector('text=Incoming Requests', { timeout: 5000 });
    await page.waitForSelector('button:has-text("Accept")', { timeout: 5000 });
    await runContrastCheck(page, `${theme}: ShareLinkModal (pending requests)`, failures);
    for (const surfaceStyle of ['default', 'soft', 'crisp']) {
      await setSurfaceStyleAndFlush(page, surfaceStyle, 'button[role="switch"]');
      await runSwitchTrackContrastCheck(
        page,
        `${theme}/${surfaceStyle}: ShareLinkModal switch track contrast`,
        failures,
        { selector: 'button[role="switch"]', minCount: 2 }
      );
    }
    await setSurfaceStyleAndFlush(page, 'default', 'button[role="switch"]');
    if (process.env.CONTRAST_SCREENSHOT_DIR) {
      await page.screenshot({ path: path.join(process.env.CONTRAST_SCREENSHOT_DIR, `share-link-pending-${theme}.png`) });
    }
    await page.locator('button:has-text("Accept")').first().hover();
    await runContrastCheck(page, `${theme}: ShareLinkModal (Accept button hover)`, failures);

    // OfficeSecuritySettingsModal (Security tab with pending requests + hovered Accept + PIN card, and Network tab with ignored adapters)
    await page.route('**/api/office/security-audit*', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ events: [] }),
      })
    );
    await page.route('**/api/network-settings/autostart', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          supported: true,
          enabled: false,
          platform: 'darwin',
          method: 'launchd',
        }),
      })
    );
    await page.route('**/api/network-settings', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          networkSettings: {
            httpPort: 5050,
            httpsEnabled: true,
            httpsPort: 5443,
            interfaceFilterMode: 'blocklist',
            interfacePatterns: ['docker0'],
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
      })
    );
    await page.goto(`${baseUrl}/contrast-harness.html?mode=host-settings`, { waitUntil: 'networkidle' });
    await page.waitForSelector('button[title="Approve access"]', { timeout: 5000 });
    await page.waitForSelector('text=1234', { timeout: 5000 });
    await runContrastCheck(page, `${theme}: OfficeSecuritySettingsModal (Security tab)`, failures);
    await runLabelInNameCheck(
      page,
      `${theme}: OfficeSecuritySettingsModal (label-content-name-mismatch)`,
      failures
    );
    for (const surfaceStyle of ['default', 'soft', 'crisp']) {
      await page.evaluate(async (styleName) => {
        if (styleName === 'default') {
          delete document.documentElement.dataset.surfaceStyle;
        } else {
          document.documentElement.dataset.surfaceStyle = styleName;
        }
        // Flush style recalculation and any reduced-motion 0.01ms transitions
        void document.documentElement.offsetHeight;
        for (const el of document.querySelectorAll('button[role="switch"].ab-card')) {
          void getComputedStyle(el).backgroundColor;
        }
        await Promise.all(
          document.getAnimations({ subtree: true }).map((anim) => anim.finished.catch(() => {}))
        );
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      }, surfaceStyle);
      await runToggleCardContrastCheck(
        page,
        `${theme}/${surfaceStyle}: OfficeSecuritySettingsModal (ToggleCard track & description contrast)`,
        failures
      );
    }
    await page.evaluate(() => {
      delete document.documentElement.dataset.surfaceStyle;
    });
    if (process.env.CONTRAST_SCREENSHOT_DIR) {
      await page.locator('[data-testid="host-clipboard-privacy-section"]').scrollIntoViewIfNeeded();
      await page.screenshot({
        path: path.join(process.env.CONTRAST_SCREENSHOT_DIR, `host-clipboard-privacy-${theme}.png`),
      });
    }
    await runControlBorderContrastCheck(
      page,
      `${theme}: OfficeSecuritySettingsModal (unselected room limit preset borders)`,
      '.ab-card:has(input[type="number"]) button:not(.border-transparent)',
      failures,
      { minCount: 4 }
    );
    if (process.env.CONTRAST_SCREENSHOT_DIR) {
      await page.locator('.ab-card:has(input[type="number"])').scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(process.env.CONTRAST_SCREENSHOT_DIR, `host-settings-presets-${theme}.png`) });
      await page.locator('text=1234').scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(process.env.CONTRAST_SCREENSHOT_DIR, `host-settings-security-${theme}.png`) });
    }
    await page.locator('button[title="Approve access"]').first().hover();
    await runContrastCheck(page, `${theme}: OfficeSecuritySettingsModal (Accept button hover)`, failures);

    await page.getByRole('tab', { name: 'Network', exact: true }).click();
    await page.waitForSelector('text=docker0 · 172.17.0.1', { timeout: 5000 });
    await runContrastCheck(page, `${theme}: OfficeSecuritySettingsModal (Network tab - ignored adapters)`, failures);
    for (const surfaceStyle of ['default', 'soft', 'crisp']) {
      await setSurfaceStyleAndFlush(page, surfaceStyle, 'button[role="switch"]');
      await runSwitchTrackContrastCheck(
        page,
        `${theme}/${surfaceStyle}: NetworkTabPanel HTTPS switch contrast`,
        failures,
        { selector: 'button[role="switch"]', minCount: 1 }
      );
    }
    await setSurfaceStyleAndFlush(page, 'default', 'button[role="switch"]');
    if (process.env.CONTRAST_SCREENSHOT_DIR) {
      await page.screenshot({ path: path.join(process.env.CONTRAST_SCREENSHOT_DIR, `host-settings-network-${theme}.png`) });
    }

    await page.getByRole('tab', { name: 'System & About', exact: true }).click();
    await page.waitForSelector('[data-testid="about-updates-card"]', { timeout: 5000 });
    await runContrastCheck(page, `${theme}: OfficeSecuritySettingsModal (System & About tab)`, failures);
    for (const surfaceStyle of ['default', 'soft', 'crisp']) {
      await setSurfaceStyleAndFlush(page, surfaceStyle, 'button[role="switch"]');
      await runSwitchTrackContrastCheck(
        page,
        `${theme}/${surfaceStyle}: SystemAboutTabPanel Launch at Startup switch contrast`,
        failures,
        { selector: 'button[role="switch"]', minCount: 1 }
      );
    }
    await setSurfaceStyleAndFlush(page, 'default', 'button[role="switch"]');
    if (process.env.CONTRAST_SCREENSHOT_DIR) {
      await page.screenshot({ path: path.join(process.env.CONTRAST_SCREENSHOT_DIR, `host-settings-system-${theme}.png`) });
    }

    // AccessibleSwitch tones + RemoteMediaCard async focus preservation
    await page.goto(`${baseUrl}/contrast-harness.html?mode=switch-async-focus`, { waitUntil: 'networkidle' });
    await page.waitForSelector('[data-testid="switch-audit-panel"]', { timeout: 5000 });
    for (const surfaceStyle of ['default', 'soft', 'crisp']) {
      await setSurfaceStyleAndFlush(page, surfaceStyle, 'button[role="switch"]');
      await runSwitchTrackContrastCheck(
        page,
        `${theme}/${surfaceStyle}: AccessibleSwitch tones & RemoteMediaCard switch contrast`,
        failures,
        { selector: 'button[role="switch"]', minCount: 4 }
      );
    }
    await setSurfaceStyleAndFlush(page, 'default', 'button[role="switch"]');

    // Verify SC 2.4.3 / 4.1.2 async focus preservation on AccessibleSwitch
    const asyncSwitch = page.locator('button[role="switch"][aria-label="Success Off Async"]');
    await asyncSwitch.focus();
    await page.keyboard.press('Space');
    await page.waitForSelector('button[role="switch"][aria-label="Success Off Async"][aria-busy="true"]', { timeout: 3000 });
    await page.keyboard.press('Space'); // Duplicate activation while busy must be ignored
    const switchAsyncState = await page.evaluate(() => {
      const btn = document.querySelector('button[role="switch"][aria-label="Success Off Async"]');
      const panel = document.querySelector('[data-testid="switch-audit-panel"]');
      return {
        isFocused: document.activeElement === btn,
        nativeDisabled: btn?.disabled ?? true,
        ariaDisabled: btn?.getAttribute('aria-disabled'),
        ariaBusy: btn?.getAttribute('aria-busy'),
        saveCount: Number(panel?.getAttribute('data-save-count') || '0'),
      };
    });
    if (
      !switchAsyncState.isFocused ||
      switchAsyncState.nativeDisabled ||
      switchAsyncState.ariaDisabled !== 'true' ||
      switchAsyncState.ariaBusy !== 'true' ||
      switchAsyncState.saveCount !== 1
    ) {
      failures.push({
        label: `${theme}: AccessibleSwitch async focus preservation`,
        target: 'button[role="switch"][aria-label="Success Off Async"]',
        summary: `Expected focus retained with aria-busy=true, aria-disabled=true, disabled=false, saveCount=1; got ${JSON.stringify(switchAsyncState)}`,
        html: '',
      });
    } else {
      console.log(`  [PASS] ${theme}: AccessibleSwitch async focus preservation`);
    }
    await page.evaluate(() => window.__resolveAsyncSwitch?.());

    // Verify SC 2.4.3 / 4.1.2 async focus preservation on RemoteMediaCard switch
    const remoteToggle = page.locator('[data-testid="remote-media-host-toggle"]');
    await remoteToggle.focus();
    await page.keyboard.press('Space');
    await page.waitForSelector('[data-testid="remote-media-host-toggle"][aria-busy="true"]', { timeout: 3000 });
    await page.keyboard.press('Space'); // Duplicate activation while busy must be ignored
    const remoteAsyncState = await page.evaluate(() => {
      const btn = document.querySelector('[data-testid="remote-media-host-toggle"]');
      const panel = document.querySelector('[data-testid="switch-audit-panel"]');
      return {
        isFocused: document.activeElement === btn,
        nativeDisabled: btn?.disabled ?? true,
        ariaDisabled: btn?.getAttribute('aria-disabled'),
        ariaBusy: btn?.getAttribute('aria-busy'),
        saveCount: Number(panel?.getAttribute('data-save-count') || '0'),
      };
    });
    if (
      !remoteAsyncState.isFocused ||
      remoteAsyncState.nativeDisabled ||
      remoteAsyncState.ariaDisabled !== 'true' ||
      remoteAsyncState.ariaBusy !== 'true' ||
      remoteAsyncState.saveCount !== 2
    ) {
      failures.push({
        label: `${theme}: RemoteMediaCard switch async focus preservation`,
        target: '[data-testid="remote-media-host-toggle"]',
        summary: `Expected focus retained with aria-busy=true, aria-disabled=true, disabled=false, saveCount=2; got ${JSON.stringify(remoteAsyncState)}`,
        html: '',
      });
    } else {
      console.log(`  [PASS] ${theme}: RemoteMediaCard switch async focus preservation`);
    }
    await page.evaluate(() => window.__resolveRemoteMedia?.());
    if (process.env.CONTRAST_SCREENSHOT_DIR) {
      await page.screenshot({ path: path.join(process.env.CONTRAST_SCREENSHOT_DIR, `switches-audit-${theme}.png`) });
    }

    // StagingQueueCard (near-capacity state: SC 1.4.3 axe-core + SC 1.4.11 progress bar contrast)
    await page.goto(`${baseUrl}/contrast-harness.html?mode=staging-queue-near-capacity`, { waitUntil: 'networkidle' });
    await page.waitForSelector('[data-testid="staging-capacity-bar"][data-capacity-status="near"]', { timeout: 5000 });
    await runContrastCheck(page, `${theme}: StagingQueueCard (near-capacity)`, failures);
    await runProgressBarContrastCheck(page, `${theme}: StagingQueueCard (SC 1.4.11 near-capacity progressbar)`, failures);
    if (process.env.CONTRAST_SCREENSHOT_DIR) {
      await page.screenshot({ path: path.join(process.env.CONTRAST_SCREENSHOT_DIR, `staging-queue-near-capacity-${theme}.png`) });
    }

    // RoomDirectoryCard (pinned and unpinned offline + online device rows)
    await page.goto(`${baseUrl}/contrast-harness.html?mode=room-directory-offline`, { waitUntil: 'networkidle' });
    await page.waitForSelector('text=Studio iPad', { timeout: 5000 });
    await page.waitForSelector('text=Offline', { timeout: 5000 });
    await runContrastCheck(page, `${theme}: RoomDirectoryCard (online + offline rows)`, failures);
    if (process.env.CONTRAST_SCREENSHOT_DIR) {
      await page.screenshot({ path: path.join(process.env.CONTRAST_SCREENSHOT_DIR, `room-directory-offline-${theme}.png`) });
    }

    // VaultInlineRenameForm (list + grid Save icon non-text contrast per WCAG 2.2 SC 1.4.11 / G207)
    await page.goto(`${baseUrl}/contrast-harness.html?mode=vault-inline-rename`, { waitUntil: 'networkidle' });
    await page.waitForSelector('[data-testid="vault-list-rename-save"]', { timeout: 5000 });
    await page.waitForSelector('[data-testid="vault-grid-rename-save"]', { timeout: 5000 });
    await runContrastCheck(page, `${theme}: VaultInlineRenameForm (list + grid)`, failures);
    await runIconButtonContrastCheck(
      page,
      `${theme}: VaultInlineRenameForm (SC 1.4.11 Save icon contrast)`,
      '[data-testid$="-save"]',
      failures,
      { minRatio: 3.0, minCount: 2 }
    );
    if (process.env.CONTRAST_SCREENSHOT_DIR) {
      await page.screenshot({ path: path.join(process.env.CONTRAST_SCREENSHOT_DIR, `vault-inline-rename-${theme}.png`) });
    }
  } finally {
    await harnessContext.close();
  }

  // Pass 5: Guest ShareDownloadPage (single-use badge + PIN prompt)
  const shareContext = await createThemedContext();
  try {
    const page = await shareContext.newPage();
    await page.route('**/api/share/**/meta', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          name: 'quarterly-report.pdf',
          isDirectory: false,
          size: 245760,
          fileCount: null,
          expiresAt: Date.now() + 3600000,
          requirePin: true,
          singleUse: true,
          downloadCount: 0,
          verified: false,
        }),
      })
    );
    await page.goto(`${baseUrl}/s/sample-share-token`, { waitUntil: 'networkidle' });
    await page.waitForSelector('text=Single-use', { timeout: 5000 });
    await runContrastCheck(page, `${theme}: ShareDownloadPage (guest share)`, failures);
  } finally {
    await shareContext.close();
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
        name: 'airbridge-contrast-harness',
        configureServer(devServer) {
          devServer.middlewares.use(async (req, res, next) => {
            const reqPath = req.url ? req.url.split('?')[0] : '';
            if (reqPath === '/contrast-harness.html') {
              const transformed = await devServer.transformIndexHtml(req.url, HARNESS_HTML);
              res.setHeader('Content-Type', 'text/html');
              res.end(transformed);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/@contrast-harness') return '\0contrast-harness';
          return null;
        },
        load(id) {
          if (id === '\0contrast-harness') return HARNESS_ENTRY;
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
    await auditTheme(browser, baseUrl, 'light', failures);
    await auditTheme(browser, baseUrl, 'dark', failures);
  } finally {
    await browser.close();
    await server.close();
  }

  if (failures.length > 0) {
    console.error(`\nContrast audit failed with ${failures.length} violation(s):`);
    for (const f of failures) {
      console.error(`\n- [${f.label}] ${f.target}\n  ${f.summary}\n  HTML: ${f.html}`);
    }
    process.exit(1);
  }

  console.log('\nAll light and dark contrast checks passed with zero color-contrast violations.');
}

main().catch((err) => {
  console.error('Contrast audit encountered an unexpected error:', err);
  process.exit(1);
});
