import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright';
import AxeBuilder from '@axe-core/playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');
const extensionRoot = path.resolve(frontendRoot, '..', 'extension');

const EXTENSION_POPUP_FILES = new Map([
  ['/extension-popup/popup.html', { filePath: path.join(extensionRoot, 'popup.html'), contentType: 'text/html; charset=utf-8' }],
  ['/extension-popup/popup.css', { filePath: path.join(extensionRoot, 'popup.css'), contentType: 'text/css; charset=utf-8' }],
  ['/extension-popup/clipboard-client.js', { filePath: path.join(extensionRoot, 'clipboard-client.js'), contentType: 'text/javascript; charset=utf-8' }],
  ['/extension-popup/popup.js', { filePath: path.join(extensionRoot, 'popup.js'), contentType: 'text/javascript; charset=utf-8' }],
  ['/extension-popup/icons/airbridge-48.png', { filePath: path.join(extensionRoot, 'icons', 'airbridge-48.png'), contentType: 'image/png' }],
]);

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
import { OnTheGoModal } from '/src/components/OnTheGoModal.tsx';
import { IncomingTransferModal } from '/src/components/IncomingTransferModal.tsx';
import { ShareLinkModal } from '/src/components/ShareLinkModal.tsx';
import { OfficeSecuritySettingsModal } from '/src/components/OfficeSecuritySettingsModal.tsx';
import { StagingQueueCard } from '/src/components/StagingQueueCard.tsx';
import { RoomDirectoryCard } from '/src/components/RoomDirectoryCard.tsx';
import { getOsBadgeTheme } from '/src/utils/deviceOs.ts';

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
  const linuxBadge = getOsBadgeTheme('Linux');
  const androidBadge = getOsBadgeTheme('Android');

  if (mode === 'pills') {
    return React.createElement(
      'main',
      { className: 'min-h-screen p-6 space-y-4', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
      React.createElement(
        'div',
        { className: 'flex items-center gap-2' },
        React.createElement('span', { className: 'px-2.5 py-1 rounded-full text-xs font-semibold ' + linuxBadge.pill }, linuxBadge.label),
        React.createElement('span', { className: 'px-2.5 py-1 rounded-full text-xs font-semibold ' + androidBadge.pill }, androidBadge.label)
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

  return React.createElement(
    'main',
    { className: 'min-h-screen p-6', style: { background: 'var(--surface)', color: 'var(--text-primary)' } },
    React.createElement(OnTheGoModal, {
      isOpen: true,
      onClose: () => {},
      deferredPrompt: mode === 'install' ? {} : null,
      onInstallPwa: () => {},
    })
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

async function runHeadingOrderCheck(page, label, failures) {
  const headings = await page.evaluate(() => {
    const dialog = document.querySelector('[role="dialog"]');
    if (!dialog) return [];
    return Array.from(dialog.querySelectorAll('h1, h2, h3, h4, h5, h6')).map((el) => ({
      level: Number(el.tagName.slice(1)),
      tag: el.tagName.toLowerCase(),
      text: (el.textContent || '').trim(),
      html: el.outerHTML,
    }));
  });

  if (headings.length < 2) {
    failures.push({
      label,
      target: '[role="dialog"] headings',
      summary: `Expected an <h2> modal title and at least one <h3> section heading, found ${headings.length} heading(s).`,
      html: headings.map((h) => h.html).join('\n'),
    });
    console.error(`  [FAIL] ${label}: insufficient headings (${headings.length})`);
    return;
  }

  const issues = [];
  if (headings[0].level !== 2) {
    issues.push(`Expected first heading to be h2, found ${headings[0].tag} ("${headings[0].text}").`);
  }
  if (!headings.some((h) => h.level === 3)) {
    issues.push('Expected at least one h3 heading inside dialog, found none.');
  }
  for (let i = 1; i < headings.length; i += 1) {
    if (headings[i].level > headings[i - 1].level + 1) {
      issues.push(
        `Skipped heading level from ${headings[i - 1].tag} ("${headings[i - 1].text}") to ${headings[i].tag} ("${headings[i].text}").`
      );
    }
  }

  if (issues.length > 0) {
    for (const issue of issues) {
      failures.push({
        label,
        target: '[role="dialog"] headings',
        summary: `SC 1.3.1 heading hierarchy failed: ${issue}`,
        html: headings.map((h) => `<${h.tag}>${h.text}</${h.tag}>`).join(' '),
      });
    }
    console.error(`  [FAIL] ${label}: ${issues.length} heading hierarchy issue(s)`);
  } else {
    const outline = headings.map((h) => h.tag).join(' -> ');
    console.log(`  [PASS] ${label} [${outline}]`);
  }
}

async function runCheckableStepContrastCheck(page, label, failures, minRatio = 3.0) {
  const buttons = page.locator('[role="dialog"] button[aria-pressed]');
  const count = await buttons.count();
  for (let i = 0; i < count; i += 1) {
    const btn = buttons.nth(i);
    if ((await btn.getAttribute('aria-pressed')) === 'false') {
      await btn.click();
    }
  }

  await page.waitForFunction(() => {
    const checked = Array.from(document.querySelectorAll('[role="dialog"] button[aria-pressed="true"]'));
    if (checked.length === 0) return false;
    return checked.every((button) => {
      const circle = button.firstElementChild;
      if (!circle || typeof circle.getAnimations !== 'function') return true;
      return circle.getAnimations().every((anim) => anim.playState !== 'running');
    });
  }, { timeout: 3000 });
  await page.waitForTimeout(100);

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

    const checkedButtons = Array.from(document.querySelectorAll('[role="dialog"] button[aria-pressed="true"]'));
    return checkedButtons.map((button, index) => {
      const circle = button.firstElementChild;
      const surface = button.parentElement;
      const circleBg = circle ? resolveEffectiveBackground(circle) : null;
      const cardBg = surface ? resolveEffectiveBackground(surface) : { r: 255, g: 255, b: 255, a: 1 };
      const parsedFg = circle ? parseRgba(getComputedStyle(circle).color) : null;
      const iconFg = parsedFg && circleBg ? compositeOver(parsedFg, circleBg) : null;
      const circleVsCard = circleBg ? contrastRatio(circleBg, cardBg) : 0;
      const iconVsCircle = iconFg && circleBg ? contrastRatio(iconFg, circleBg) : 0;
      return {
        index,
        text: (button.textContent || '').trim().slice(0, 60),
        circleHex: circleBg ? toHex(circleBg) : 'none',
        cardHex: toHex(cardBg),
        iconHex: iconFg ? toHex(iconFg) : 'none',
        circleVsCard: Number(circleVsCard.toFixed(2)),
        iconVsCircle: Number(iconVsCircle.toFixed(2)),
        html: button.outerHTML,
      };
    });
  });

  if (checks.length === 0) {
    failures.push({
      label,
      target: '[role="dialog"] button[aria-pressed="true"]',
      summary: 'Expected at least one checked CheckableStep button for SC 1.4.11 verification, found 0.',
      html: '',
    });
    console.error(`  [FAIL] ${label}: no checked CheckableStep found`);
    return;
  }

  let failedCount = 0;
  for (const check of checks) {
    if (check.circleVsCard < minRatio) {
      failedCount += 1;
      failures.push({
        label,
        target: `CheckableStep[${check.index}] "${check.text}" (indicator vs card)`,
        summary: `SC 1.4.11 non-text contrast failed: indicator ${check.circleHex} vs card ${check.cardHex} is ${check.circleVsCard}:1 (minimum ${minRatio.toFixed(1)}:1).`,
        html: check.html,
      });
    }
    if (check.iconVsCircle < minRatio) {
      failedCount += 1;
      failures.push({
        label,
        target: `CheckableStep[${check.index}] "${check.text}" (checkmark vs indicator)`,
        summary: `SC 1.4.11 non-text contrast failed: checkmark ${check.iconHex} vs indicator ${check.circleHex} is ${check.iconVsCircle}:1 (minimum ${minRatio.toFixed(1)}:1).`,
        html: check.html,
      });
    }
  }

  if (failedCount > 0) {
    console.error(`  [FAIL] ${label}: ${failedCount} SC 1.4.11 CheckableStep contrast check(s) failed`);
  } else {
    const minCircleVsCard = Math.min(...checks.map((c) => c.circleVsCard)).toFixed(2);
    const minIconVsCircle = Math.min(...checks.map((c) => c.iconVsCircle)).toFixed(2);
    console.log(
      `  [PASS] ${label} [${checks.length} checked step(s), min indicator/card ${minCircleVsCard}:1, min check/indicator ${minIconVsCircle}:1]`
    );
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

  await page.route('**/api/room-settings', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        roomName: 'AirBridge Room',
        maxParticipants: 0,
        allowUploads: true,
        allowChat: true,
        allowClipboard: true,
      }),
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

    // Switch to Tools tab
    await page.getByRole('button', { name: 'Tools' }).first().click();
    await page.waitForTimeout(200);
    await runContrastCheck(page, `${theme}: Tools tab`, failures);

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
    if (process.env.CONTRAST_SCREENSHOT_DIR) {
      await page.screenshot({ path: path.join(process.env.CONTRAST_SCREENSHOT_DIR, `quickqr-${theme}.png`) });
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

  // Pass 4: OnTheGoModal (all 3 sub-tabs + Install CTA + Ready badge) & DeviceOsIcon pills
  const harnessContext = await createThemedContext();
  try {
    const page = await harnessContext.newPage();
    await page.goto(`${baseUrl}/contrast-harness.html?mode=pills`, { waitUntil: 'networkidle' });
    await page.waitForSelector('text=Linux', { timeout: 5000 });
    await runContrastCheck(page, `${theme}: DeviceOsIcon pills (Linux & Android)`, failures);

    await page.goto(`${baseUrl}/contrast-harness.html?mode=install`, { waitUntil: 'networkidle' });
    await page.waitForSelector('text=AirBridge "On The Go"', { timeout: 5000 });
    await runHeadingOrderCheck(page, `${theme}: OnTheGoModal (Install Apps - headings)`, failures);
    await runContrastCheck(page, `${theme}: OnTheGoModal (Install Apps - Install CTA)`, failures);
    await runCheckableStepContrastCheck(
      page,
      `${theme}: OnTheGoModal (Install Apps - checked steps)`,
      failures
    );
    await runContrastCheck(page, `${theme}: OnTheGoModal (Install Apps - checked text)`, failures);
    if (process.env.CONTRAST_SCREENSHOT_DIR) {
      await page.screenshot({ path: path.join(process.env.CONTRAST_SCREENSHOT_DIR, `onthego-${theme}.png`) });
    }

    await page.goto(`${baseUrl}/contrast-harness.html?mode=ready`, { waitUntil: 'networkidle' });
    await page.waitForSelector('text=AirBridge "On The Go"', { timeout: 5000 });
    await runContrastCheck(page, `${theme}: OnTheGoModal (Install Apps - Ready badge)`, failures);

    await page.getByRole('tab', { name: 'Hotspot Mode' }).click();
    await page.waitForSelector('text=Android Personal Hotspot', { timeout: 5000 });
    await runHeadingOrderCheck(page, `${theme}: OnTheGoModal (Hotspot Mode - headings)`, failures);
    await runContrastCheck(page, `${theme}: OnTheGoModal (Hotspot Mode)`, failures);
    await runCheckableStepContrastCheck(
      page,
      `${theme}: OnTheGoModal (Hotspot Mode - checked steps)`,
      failures
    );
    await runContrastCheck(page, `${theme}: OnTheGoModal (Hotspot Mode - checked text)`, failures);
    if (process.env.CONTRAST_SCREENSHOT_DIR) {
      await page.screenshot({ path: path.join(process.env.CONTRAST_SCREENSHOT_DIR, `onthego-hotspot-${theme}.png`) });
    }

    await page.getByRole('tab', { name: 'USB Cable' }).click();
    await page.waitForSelector('text=Zero Wi-Fi USB-C Cable Mode', { timeout: 5000 });
    await runHeadingOrderCheck(page, `${theme}: OnTheGoModal (USB Cable - headings)`, failures);
    await runContrastCheck(page, `${theme}: OnTheGoModal (USB Cable)`, failures);
    await runCheckableStepContrastCheck(
      page,
      `${theme}: OnTheGoModal (USB Cable - checked steps)`,
      failures
    );
    await runContrastCheck(page, `${theme}: OnTheGoModal (USB Cable - checked text)`, failures);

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
    if (process.env.CONTRAST_SCREENSHOT_DIR) {
      await page.locator('text=1234').scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(process.env.CONTRAST_SCREENSHOT_DIR, `host-settings-security-${theme}.png`) });
    }
    await page.locator('button[title="Approve access"]').first().hover();
    await runContrastCheck(page, `${theme}: OfficeSecuritySettingsModal (Accept button hover)`, failures);

    await page.getByRole('tab', { name: 'Network & Interfaces' }).click();
    await page.waitForSelector('text=docker0 · 172.17.0.1', { timeout: 5000 });
    await runContrastCheck(page, `${theme}: OfficeSecuritySettingsModal (Network tab - ignored adapters)`, failures);
    if (process.env.CONTRAST_SCREENSHOT_DIR) {
      await page.screenshot({ path: path.join(process.env.CONTRAST_SCREENSHOT_DIR, `host-settings-network-${theme}.png`) });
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

async function runExtensionPopupSwitchContrastCheck(page, label, state, failures, { checkFocus = false, minRatio = 3.0 } = {}) {
  await page.waitForTimeout(260);
  const measurement = await page.evaluate(({ includeFocus }) => {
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

    const row = document.querySelector('.switch-row');
    const toggle = document.querySelector('#toggle.power-switch[role="switch"]');
    const thumb = toggle ? toggle.querySelector('.switch-thumb') : null;
    if (!row || !toggle || !thumb) {
      return { missing: true };
    }

    const toggleStyle = getComputedStyle(toggle);
    const rowBg = resolveEffectiveBackground(row);
    const trackBg = resolveEffectiveBackground(toggle);
    const thumbBg = resolveEffectiveBackground(thumb);
    const parsedBorder = parseRgba(toggleStyle.borderTopColor);
    const borderVisible = toggleStyle.borderTopStyle !== 'none' && parseFloat(toggleStyle.borderTopWidth) > 0 && parsedBorder;
    const borderColor = borderVisible ? compositeOver(parsedBorder, rowBg) : null;

    let focusVisible = false;
    let outlineHex = null;
    let outlineVsRow = null;
    if (includeFocus) {
      focusVisible = toggle.matches(':focus-visible');
      const parsedOutline = parseRgba(toggleStyle.outlineColor);
      const outlineVisible = toggleStyle.outlineStyle !== 'none' && parseFloat(toggleStyle.outlineWidth) > 0 && parsedOutline;
      if (outlineVisible) {
        const outlineColor = compositeOver(parsedOutline, rowBg);
        outlineHex = toHex(outlineColor);
        outlineVsRow = Number(contrastRatio(outlineColor, rowBg).toFixed(2));
      }
    }

    return {
      missing: false,
      disabled: toggle.disabled,
      ariaChecked: toggle.getAttribute('aria-checked'),
      isOn: toggle.classList.contains('is-on'),
      rowHex: toHex(rowBg),
      trackHex: toHex(trackBg),
      thumbHex: toHex(thumbBg),
      borderHex: borderColor ? toHex(borderColor) : 'none',
      borderVsRow: borderColor ? Number(contrastRatio(borderColor, rowBg).toFixed(2)) : 0,
      borderVsTrack: borderColor ? Number(contrastRatio(borderColor, trackBg).toFixed(2)) : 0,
      trackVsRow: Number(contrastRatio(trackBg, rowBg).toFixed(2)),
      thumbVsTrack: Number(contrastRatio(thumbBg, trackBg).toFixed(2)),
      focusVisible,
      outlineHex,
      outlineVsRow,
      html: toggle.outerHTML,
    };
  }, { includeFocus: checkFocus });

  if (measurement.missing) {
    failures.push({
      label,
      target: '#toggle.power-switch[role="switch"]',
      summary: 'Expected .switch-row, #toggle.power-switch[role="switch"], and .switch-thumb in extension popup.',
      html: '',
    });
    console.error(`  [FAIL] ${label}: switch elements missing`);
    return;
  }

  const pairChecks = [];
  if (state === 'off') {
    if (!checkFocus) {
      pairChecks.push(
        { name: 'off border vs .switch-row', fg: measurement.borderHex, bg: measurement.rowHex, ratio: measurement.borderVsRow },
        { name: 'off border vs off track', fg: measurement.borderHex, bg: measurement.trackHex, ratio: measurement.borderVsTrack },
        { name: '.switch-thumb vs off track', fg: measurement.thumbHex, bg: measurement.trackHex, ratio: measurement.thumbVsTrack }
      );
    } else {
      if (!measurement.focusVisible || measurement.outlineVsRow === null) {
        failures.push({
          label,
          target: '#toggle.power-switch:focus-visible',
          summary: 'Expected #toggle.power-switch to match :focus-visible with a visible outline after keyboard Tab.',
          html: measurement.html,
        });
        console.error(`  [FAIL] ${label}: :focus-visible outline missing`);
        return;
      }
      pairChecks.push({
        name: ':focus-visible outline vs .switch-row',
        fg: measurement.outlineHex,
        bg: measurement.rowHex,
        ratio: measurement.outlineVsRow,
      });
    }
  } else {
    pairChecks.push(
      { name: 'on border vs .switch-row', fg: measurement.borderHex, bg: measurement.rowHex, ratio: measurement.borderVsRow },
      { name: 'on track vs .switch-row', fg: measurement.trackHex, bg: measurement.rowHex, ratio: measurement.trackVsRow },
      { name: '.switch-thumb vs on track', fg: measurement.thumbHex, bg: measurement.trackHex, ratio: measurement.thumbVsTrack }
    );
  }

  let failedCount = 0;
  for (const pair of pairChecks) {
    if (pair.ratio < minRatio) {
      failedCount += 1;
      failures.push({
        label,
        target: `#toggle.power-switch (${pair.name})`,
        summary: `SC 1.4.11 non-text contrast failed: ${pair.fg} vs ${pair.bg} is ${pair.ratio}:1 (minimum ${minRatio.toFixed(1)}:1).`,
        html: measurement.html,
      });
    }
  }

  if (failedCount > 0) {
    console.error(`  [FAIL] ${label}: ${failedCount} SC 1.4.11 popup switch contrast check(s) failed`);
  } else {
    const summary = pairChecks.map((p) => `${p.name} ${p.fg}/${p.bg} (${p.ratio}:1)`).join('; ');
    console.log(`  [PASS] ${label} [${summary}]`);
  }
}

async function runExtensionPopupComposerCheck(page, label, failures, { minRatio = 3.0 } = {}) {
  await page.waitForTimeout(260);

  const measureComposer = async () =>
    page.evaluate(() => {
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

      const card = document.querySelector('.quick-send-card');
      const composerBox = document.querySelector('.composer-box');
      const input = document.querySelector('#quick-send-input');
      const labelEl = document.querySelector('label[for="quick-send-input"]');
      const sendBtn = document.querySelector('#send-note-btn.send-btn');
      const statusEl = document.querySelector('#quick-send-status');
      const statusTextEl = document.querySelector('#quick-send-status-text');

      if (!card || !composerBox || !input || !sendBtn || !statusEl || !statusTextEl) {
        return { missing: true };
      }

      const cardBg = resolveEffectiveBackground(card);
      const boxBg = resolveEffectiveBackground(composerBox);
      const boxStyle = getComputedStyle(composerBox);
      const parsedBoxBorder = parseRgba(boxStyle.borderTopColor);
      const boxBorderVisible =
        boxStyle.borderTopStyle !== 'none' && parseFloat(boxStyle.borderTopWidth) > 0 && parsedBoxBorder;
      const boxBorderColor = boxBorderVisible ? compositeOver(parsedBoxBorder, cardBg) : null;

      const btnBg = resolveEffectiveBackground(sendBtn);
      const btnStyle = getComputedStyle(sendBtn);
      const parsedBtnBorder = parseRgba(btnStyle.borderTopColor);
      const btnBorderVisible =
        btnStyle.borderTopStyle !== 'none' && parseFloat(btnStyle.borderTopWidth) > 0 && parsedBtnBorder;
      const btnBorderColor = btnBorderVisible ? compositeOver(parsedBtnBorder, boxBg) : null;

      let labelVisible = false;
      let labelText = '';
      if (labelEl) {
        const labelStyle = getComputedStyle(labelEl);
        const rect = labelEl.getBoundingClientRect();
        labelText = (labelEl.textContent || '').trim();
        labelVisible =
          labelStyle.display !== 'none' &&
          labelStyle.visibility !== 'hidden' &&
          parseFloat(labelStyle.opacity) > 0 &&
          rect.width > 1 &&
          rect.height > 1 &&
          labelText.length > 0;
      }

      const statusStyle = getComputedStyle(statusEl);

      return {
        missing: false,
        cardHex: toHex(cardBg),
        boxHex: toHex(boxBg),
        boxBorderHex: boxBorderColor ? toHex(boxBorderColor) : 'none',
        boxBorderVsCard: boxBorderColor ? Number(contrastRatio(boxBorderColor, cardBg).toFixed(2)) : 0,
        boxBorderVsBox: boxBorderColor ? Number(contrastRatio(boxBorderColor, boxBg).toFixed(2)) : 0,
        btnHex: toHex(btnBg),
        btnBorderHex: btnBorderColor ? toHex(btnBorderColor) : 'none',
        btnBorderVsBtn: btnBorderColor ? Number(contrastRatio(btnBorderColor, btnBg).toFixed(2)) : 0,
        btnBorderVsBox: btnBorderColor ? Number(contrastRatio(btnBorderColor, boxBg).toFixed(2)) : 0,
        labelPresent: Boolean(labelEl),
        labelVisible,
        labelText,
        inputHasAriaLabel: input.hasAttribute('aria-label'),
        statusRole: statusEl.getAttribute('role'),
        statusAriaLive: statusEl.getAttribute('aria-live'),
        statusAriaAtomic: statusEl.getAttribute('aria-atomic'),
        statusHiddenAttr: statusEl.hasAttribute('hidden'),
        statusDisplay: statusStyle.display,
        statusHasEmptyClass: statusEl.classList.contains('is-empty'),
        statusHasErrorClass: statusEl.classList.contains('is-error'),
        statusText: (statusTextEl.textContent || '').trim(),
        composerHtml: composerBox.outerHTML,
        sendBtnHtml: sendBtn.outerHTML,
        statusHtml: statusEl.outerHTML,
      };
    });

  const resting = await measureComposer();
  if (resting.missing) {
    failures.push({
      label,
      target: '.quick-send-card .composer-box',
      summary: 'Expected .quick-send-card, .composer-box, #quick-send-input, #send-note-btn.send-btn, and #quick-send-status in extension popup.',
      html: '',
    });
    console.error(`  [FAIL] ${label}: composer elements missing`);
    return;
  }

  // Hover enabled .send-btn to verify hover border contrast
  await page.locator('#quick-send-input').fill('Sample note');
  await page.locator('#send-note-btn').hover();
  await page.waitForTimeout(200);
  const hovered = await measureComposer();
  await page.mouse.move(0, 0);
  await page.locator('#quick-send-input').fill('');

  const pairChecks = [
    {
      name: '.composer-box border vs .quick-send-card',
      target: '.composer-box',
      fg: resting.boxBorderHex,
      bg: resting.cardHex,
      ratio: resting.boxBorderVsCard,
      html: resting.composerHtml,
    },
    {
      name: '.composer-box border vs .composer-box fill',
      target: '.composer-box',
      fg: resting.boxBorderHex,
      bg: resting.boxHex,
      ratio: resting.boxBorderVsBox,
      html: resting.composerHtml,
    },
    {
      name: '.send-btn border vs .send-btn fill',
      target: '#send-note-btn.send-btn',
      fg: resting.btnBorderHex,
      bg: resting.btnHex,
      ratio: resting.btnBorderVsBtn,
      html: resting.sendBtnHtml,
    },
    {
      name: '.send-btn border vs .composer-box fill',
      target: '#send-note-btn.send-btn',
      fg: resting.btnBorderHex,
      bg: resting.boxHex,
      ratio: resting.btnBorderVsBox,
      html: resting.sendBtnHtml,
    },
    {
      name: '.send-btn:hover border vs .send-btn:hover fill',
      target: '#send-note-btn.send-btn:hover',
      fg: hovered.btnBorderHex,
      bg: hovered.btnHex,
      ratio: hovered.btnBorderVsBtn,
      html: hovered.sendBtnHtml,
    },
    {
      name: '.send-btn:hover border vs .composer-box fill',
      target: '#send-note-btn.send-btn:hover',
      fg: hovered.btnBorderHex,
      bg: hovered.boxHex,
      ratio: hovered.btnBorderVsBox,
      html: hovered.sendBtnHtml,
    },
  ];

  let failedCount = 0;
  for (const pair of pairChecks) {
    if (pair.ratio < minRatio) {
      failedCount += 1;
      failures.push({
        label,
        target: `${pair.target} (${pair.name})`,
        summary: `SC 1.4.11 non-text contrast failed: ${pair.fg} vs ${pair.bg} is ${pair.ratio}:1 (minimum ${minRatio.toFixed(1)}:1).`,
        html: pair.html,
      });
    }
  }

  // SC 3.3.2: Persistent visible <label for="quick-send-input">
  if (!resting.labelPresent || !resting.labelVisible) {
    failedCount += 1;
    failures.push({
      label,
      target: 'label[for="quick-send-input"]',
      summary: 'SC 3.3.2 failed: expected a persistent visible <label for="quick-send-input"> for #quick-send-input.',
      html: resting.composerHtml,
    });
  }
  if (resting.inputHasAriaLabel) {
    failedCount += 1;
    failures.push({
      label,
      target: '#quick-send-input',
      summary: 'Expected redundant aria-label to be removed from #quick-send-input now that a visible <label> exists.',
      html: resting.composerHtml,
    });
  }

  // SC 4.1.3: #quick-send-status stays mounted without hidden or display: none when empty
  if (
    resting.statusRole !== 'status' ||
    resting.statusAriaLive !== 'polite' ||
    resting.statusAriaAtomic !== 'true' ||
    resting.statusHiddenAttr ||
    resting.statusDisplay === 'none' ||
    !resting.statusHasEmptyClass
  ) {
    failedCount += 1;
    failures.push({
      label,
      target: '#quick-send-status (idle)',
      summary: `SC 4.1.3 failed: idle #quick-send-status must stay mounted (role="status", aria-live="polite", aria-atomic="true", no hidden, display !== "none", .is-empty). Got hidden=${resting.statusHiddenAttr}, display=${resting.statusDisplay}, is-empty=${resting.statusHasEmptyClass}.`,
      html: resting.statusHtml,
    });
  }

  // Trigger client-side validation feedback (>256 KiB payload) since blank input disables #send-note-btn
  await page.locator('#quick-send-input').fill('x'.repeat(256 * 1024 + 1));
  await page.locator('#send-note-btn').click();
  await page.waitForTimeout(100);
  const withFeedback = await measureComposer();
  if (
    withFeedback.statusHiddenAttr ||
    withFeedback.statusDisplay === 'none' ||
    withFeedback.statusHasEmptyClass ||
    !withFeedback.statusHasErrorClass ||
    !withFeedback.statusText
  ) {
    failedCount += 1;
    failures.push({
      label,
      target: '#quick-send-status (validation feedback)',
      summary: `SC 4.1.3 failed: validation feedback must remain mounted without hidden/display:none, remove .is-empty, add .is-error, and populate text. Got hidden=${withFeedback.statusHiddenAttr}, display=${withFeedback.statusDisplay}, is-empty=${withFeedback.statusHasEmptyClass}, text="${withFeedback.statusText}".`,
      html: withFeedback.statusHtml,
    });
  }

  if (failedCount > 0) {
    console.error(`  [FAIL] ${label}: ${failedCount} composer accessibility check(s) failed`);
  } else {
    const summary = pairChecks.map((p) => `${p.name} ${p.fg}/${p.bg} (${p.ratio}:1)`).join('; ');
    console.log(`  [PASS] ${label} [label="${resting.labelText}"; live-region mounted; ${summary}]`);
  }
}

async function auditExtensionPopup(browser, baseUrl, failures) {
  const popupContext = await browser.newContext({
    viewport: { width: 330, height: 520 },
    serviceWorkers: 'block',
  });
  await popupContext.addInitScript(() => {
    const params = new URLSearchParams(window.location.search);
    let running = params.get('running') === 'true';
    window.chrome = {
      runtime: {
        id: 'airbridge-audit-extension-id',
        getURL: (assetPath) => `/extension-popup/${assetPath}`,
        sendNativeMessage: async (_host, payload) => {
          if (payload?.action === 'getStatus') {
            return { ok: true, running };
          }
          if (payload?.action === 'ensureServer') {
            running = true;
            return { ok: true, running };
          }
          if (payload?.action === 'stopServer') {
            running = false;
            return { ok: true, running };
          }
          return { ok: true, running };
        },
      },
      tabs: {
        create: async () => ({ id: 1 }),
        query: async () => [{ url: 'https://airbridge.local/docs' }],
      },
    };
  });

  try {
    const page = await popupContext.newPage();

    // Off state (active interactive switch)
    await page.goto(`${baseUrl}/extension-popup/popup.html?running=false`, { waitUntil: 'networkidle' });
    await page.waitForSelector('#toggle.power-switch[aria-checked="false"]:not([disabled])', { timeout: 5000 });
    await runContrastCheck(page, 'extension-popup: off state (axe-core color-contrast)', failures);
    await runExtensionPopupSwitchContrastCheck(
      page,
      'extension-popup: off state (SC 1.4.11 switch contrast)',
      'off',
      failures
    );
    if (process.env.CONTRAST_SCREENSHOT_DIR) {
      await page.screenshot({
        path: path.join(process.env.CONTRAST_SCREENSHOT_DIR, 'extension-popup-off.png'),
        fullPage: true,
      });
    }

    // Composer contrast, visible label, and live status region checks
    await runExtensionPopupComposerCheck(
      page,
      'extension-popup: composer (SC 1.4.11, SC 3.3.2, SC 4.1.3)',
      failures
    );
    await runContrastCheck(page, 'extension-popup: validation feedback (axe-core color-contrast)', failures);
    if (process.env.CONTRAST_SCREENSHOT_DIR) {
      await page.screenshot({
        path: path.join(process.env.CONTRAST_SCREENSHOT_DIR, 'extension-popup-composer-error.png'),
        fullPage: true,
      });
    }

    // Keyboard focus state (:focus-visible outline)
    await page.goto(`${baseUrl}/extension-popup/popup.html?running=false`, { waitUntil: 'networkidle' });
    await page.waitForSelector('#toggle.power-switch[aria-checked="false"]:not([disabled])', { timeout: 5000 });
    for (let step = 0; step < 10; step += 1) {
      await page.keyboard.press('Tab');
      const isToggleFocused = await page.evaluate(() => document.activeElement?.id === 'toggle');
      if (isToggleFocused) break;
    }
    await runExtensionPopupSwitchContrastCheck(
      page,
      'extension-popup: focus-visible outline (SC 1.4.11 switch contrast)',
      'off',
      failures,
      { checkFocus: true }
    );
    if (process.env.CONTRAST_SCREENSHOT_DIR) {
      await page.screenshot({
        path: path.join(process.env.CONTRAST_SCREENSHOT_DIR, 'extension-popup-off-focus.png'),
        fullPage: true,
      });
    }

    // On state (.power-switch.is-on)
    await page.goto(`${baseUrl}/extension-popup/popup.html?running=true`, { waitUntil: 'networkidle' });
    await page.waitForSelector('#toggle.power-switch.is-on[aria-checked="true"]:not([disabled])', { timeout: 5000 });
    await runContrastCheck(page, 'extension-popup: on state (axe-core color-contrast)', failures);
    await runExtensionPopupSwitchContrastCheck(
      page,
      'extension-popup: on state (SC 1.4.11 switch contrast)',
      'on',
      failures
    );
    if (process.env.CONTRAST_SCREENSHOT_DIR) {
      await page.screenshot({
        path: path.join(process.env.CONTRAST_SCREENSHOT_DIR, 'extension-popup-on.png'),
        fullPage: true,
      });
    }
  } finally {
    await popupContext.close();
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
            const popupAsset = EXTENSION_POPUP_FILES.get(reqPath);
            if (popupAsset) {
              res.setHeader('Content-Type', popupAsset.contentType);
              res.end(fs.readFileSync(popupAsset.filePath));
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
    console.log('\n=== Auditing extension popup (dark-only) ===');
    await auditExtensionPopup(browser, baseUrl, failures);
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
