'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const {
  execFile: defaultExecFile,
  spawn: defaultSpawn,
} = require('node:child_process');
const { readHostRuntimeToken } = require('../security/hostRuntimeToken');
const { openBrowserUrl } = require('./openBrowserUrl');
const {
  MAX_CLIPBOARD_TEXT_BYTES,
  readOsClipboardWithStatus,
  runClipboardCommand,
  writeOsClipboard,
} = require('./osClipboard');

const SUPPORTED_TRAY_PLATFORMS = new Set(['darwin', 'win32', 'linux']);
const DEFAULT_POLL_INTERVAL_MS = 5000;
const DEFAULT_FALLBACK_POLL_INTERVAL_MS = 60000;
const DEFAULT_REFRESH_DEBOUNCE_MS = 50;
const REQUEST_TIMEOUT_MS = 3000;
const HOST_STAGE_TIMEOUT_MS = 30000;
const DEFAULT_FEEDBACK_DURATION_MS = 6000;
const TRAY_PROTOCOL_VERSION = 4;
const MAX_DROP_INPUT_PATHS = 500;
const MAX_VISIBLE_PEERS = 3;
const MAX_VISIBLE_PEERS_FLAT = MAX_VISIBLE_PEERS;
const MAX_VISIBLE_PEERS_SUBMENU = 12;
const MAX_ACTION_ID_BYTES = 63;
const MAX_PEER_LABEL_RUNES = 48;
const PEER_RING_ACTION_PREFIX = 'peer:ring:';
const PEER_MENU_ACTION_PREFIX = 'peer:menu:';
const ACTION_REVOKE_REMOTE_INPUT = 'revoke_remote_input';
const ACTION_SEND_CLIPBOARD_TO_PEERS = 'send_clipboard_to_peers';
const ACTION_CLIPBOARD_SETTINGS_SUBMENU = 'clipboard_settings_submenu';

const ACTION_FAILURE_MESSAGES = {
  revoke_remote_input: 'Failed to revoke remote control',
  open_dashboard: 'Failed to open AirBridge',
  copy_lan_url: 'Failed to copy LAN URL',
  copy_room_pin: 'Failed to copy Room PIN',
  send_clipboard_to_peers: 'Failed to send clipboard to peers',
  toggle_host_clipboard_sync: 'Failed to update Sync Host Clipboard',
  toggle_exclude_passwords: 'Failed to update Exclude Passwords',
  toggle_room_clipboard: 'Failed to update Allow Room Clipboard',
  toggle_autostart: 'Failed to update Launch at Startup',
  restart_server: 'Failed to restart server',
  quit_airbridge: 'Failed to quit AirBridge',
};

function isMobileOs(osName) {
  if (typeof osName !== 'string') return false;
  const normalized = osName.trim().toLowerCase();
  return normalized === 'android' || normalized === 'ios';
}

function buildBoundedPeerActionId(prefix, deviceId) {
  const id = typeof deviceId === 'string' ? deviceId.trim() : '';
  if (!id) return '';
  const direct = `${prefix}${id}`;
  if (Buffer.byteLength(direct, 'utf8') <= MAX_ACTION_ID_BYTES) {
    return direct;
  }
  const digest = crypto.createHash('sha256').update(id, 'utf8').digest('hex');
  return `${prefix}sha:${digest.slice(0, 16)}`;
}

function peerRingActionId(deviceId) {
  return buildBoundedPeerActionId(PEER_RING_ACTION_PREFIX, deviceId);
}

function peerMenuActionId(deviceId) {
  return buildBoundedPeerActionId(PEER_MENU_ACTION_PREFIX, deviceId);
}

function isPeerRingAction(actionId) {
  return (
    typeof actionId === 'string' &&
    actionId.startsWith(PEER_RING_ACTION_PREFIX) &&
    actionId.length > PEER_RING_ACTION_PREFIX.length
  );
}

function sanitizeMenuLabel(raw, maxChars = 0) {
  if (typeof raw !== 'string') return '';
  // Collapse control characters and whitespace into single spaces.
  const cleaned = raw
    .trim()
    .replace(/[\p{Cc}\s]+/gu, ' ')
    .trim();
  if (!cleaned || !Number.isInteger(maxChars) || maxChars <= 0) {
    return cleaned;
  }
  const chars = Array.from(cleaned);
  if (chars.length <= maxChars) {
    return cleaned;
  }
  if (maxChars <= 3) {
    return chars.slice(0, maxChars).join('');
  }
  return `${chars
    .slice(0, maxChars - 3)
    .join('')
    .trimEnd()}...`;
}

function redactPin(text, pin) {
  if (typeof text !== 'string' || !text || typeof pin !== 'string' || !pin) {
    return text;
  }
  let out = text.split(pin).join('[redacted]');
  const trimmedPin = pin.trim();
  if (trimmedPin && trimmedPin !== pin) {
    out = out.split(trimmedPin).join('[redacted]');
  }
  return out;
}

function parseHelperCapabilities(msg) {
  const defaults = {
    submenu: false,
    globalRevokeHotkey: false,
    statusBadge: false,
    dragDrop: false,
  };
  if (msg && typeof msg === 'object') {
    if (msg.capabilities && typeof msg.capabilities === 'object') {
      const hasSubmenu = typeof msg.capabilities.submenu === 'boolean';
      const hasGlobalHotkey =
        typeof msg.capabilities.globalRevokeHotkey === 'boolean';
      const hasStatusBadge = typeof msg.capabilities.statusBadge === 'boolean';
      const hasDragDrop = typeof msg.capabilities.dragDrop === 'boolean';
      if (hasSubmenu || hasGlobalHotkey || hasStatusBadge || hasDragDrop) {
        return {
          submenu: hasSubmenu
            ? msg.capabilities.submenu
            : Number.isInteger(msg.protocolVersion) && msg.protocolVersion >= 2,
          globalRevokeHotkey: hasGlobalHotkey
            ? msg.capabilities.globalRevokeHotkey
            : false,
          statusBadge: hasStatusBadge ? msg.capabilities.statusBadge : false,
          dragDrop: hasDragDrop ? msg.capabilities.dragDrop : false,
        };
      }
    }
    if (Number.isInteger(msg.protocolVersion) && msg.protocolVersion >= 2) {
      return {
        ...defaults,
        submenu: true,
      };
    }
  }
  return defaults;
}
function sanitizeLogDetail(errOrMessage, secrets = []) {
  let raw = '';
  if (errOrMessage instanceof Error) {
    raw = errOrMessage.message || errOrMessage.name || 'Error';
  } else if (typeof errOrMessage === 'string') {
    raw = errOrMessage;
  } else if (errOrMessage !== null && errOrMessage !== undefined) {
    raw = String(errOrMessage);
  }
  let cleaned = raw.replace(/\s+/g, ' ').trim();
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 0) {
      cleaned = cleaned.split(secret).join('[redacted]');
    }
  }
  if (cleaned.length > 200) {
    cleaned = `${cleaned.slice(0, 197)}...`;
  }
  return cleaned || null;
}

function isTruthyEnv(value) {
  if (typeof value !== 'string') return false;
  const normalized = value.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes';
}

function normalizePort(port) {
  const num = Number(port);
  if (!Number.isInteger(num) || num < 1 || num > 65535) {
    return null;
  }
  return num;
}

function parseServerCliFlags(argv = process.argv.slice(2), env = process.env) {
  const args = Array.isArray(argv) ? argv : [];
  const hiddenByFlag = args.includes('--hidden');
  const noTrayByFlag = args.includes('--no-tray');
  const hidden = hiddenByFlag || isTruthyEnv(env.AIRBRIDGE_HIDDEN);
  const noTray = noTrayByFlag || isTruthyEnv(env.AIRBRIDGE_NO_TRAY);
  const autoOpenDisabled =
    hidden ||
    env.AUTO_OPEN === 'false' ||
    isTruthyEnv(env.AIRBRIDGE_NO_AUTO_OPEN);

  return {
    hidden,
    noTray,
    autoOpenDisabled,
  };
}

function shouldEnableTray({
  platform = process.platform,
  env = process.env,
  argv = process.argv.slice(2),
} = {}) {
  const args = Array.isArray(argv) ? argv : [];
  if (args.includes('--no-tray')) {
    return { enabled: false, reason: 'disabled_by_flag' };
  }
  if (isTruthyEnv(env.AIRBRIDGE_NO_TRAY)) {
    return { enabled: false, reason: 'disabled_by_env' };
  }
  if (!SUPPORTED_TRAY_PLATFORMS.has(platform)) {
    return { enabled: false, reason: 'unsupported_platform' };
  }
  if (platform === 'linux') {
    const hasDisplay =
      typeof env.DISPLAY === 'string' && env.DISPLAY.trim().length > 0;
    const hasWayland =
      typeof env.WAYLAND_DISPLAY === 'string' &&
      env.WAYLAND_DISPLAY.trim().length > 0;
    if (!hasDisplay && !hasWayland) {
      return { enabled: false, reason: 'headless_linux' };
    }
  }
  return { enabled: true, reason: null };
}

function getTrayHelperTargetName(
  platform = process.platform,
  arch = process.arch,
) {
  if (platform === 'darwin') {
    return {
      target: arch === 'arm64' ? 'macos-arm64' : 'macos-x64',
      binName: 'airbridge-tray',
    };
  }
  if (platform === 'win32') {
    return { target: 'windows-x64', binName: 'airbridge-tray.exe' };
  }
  if (platform === 'linux') {
    return {
      target: arch === 'arm64' ? 'linux-arm64' : 'linux-x64',
      binName: 'airbridge-tray',
    };
  }
  return null;
}

function isReadableExecutable(filePath, platform = process.platform) {
  if (typeof filePath !== 'string' || !filePath.trim()) return false;
  try {
    const mode =
      platform === 'win32'
        ? fs.constants.R_OK
        : fs.constants.R_OK | fs.constants.X_OK;
    fs.accessSync(filePath, mode);
    return true;
  } catch {
    return false;
  }
}

function resolveTrayHelperPath({
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  projectRoot = path.resolve(__dirname, '../..'),
  accessCheck = isReadableExecutable,
} = {}) {
  if (
    typeof env.AIRBRIDGE_TRAY_HELPER_PATH === 'string' &&
    env.AIRBRIDGE_TRAY_HELPER_PATH.trim()
  ) {
    const explicitPath = path.resolve(env.AIRBRIDGE_TRAY_HELPER_PATH.trim());
    if (accessCheck(explicitPath, platform)) {
      return explicitPath;
    }
  }

  const spec = getTrayHelperTargetName(platform, arch);
  if (!spec) return null;

  const resolvedRoot = path.resolve(projectRoot);
  const candidates = [
    path.resolve(
      resolvedRoot,
      'tools',
      'tray-helper',
      'bin',
      spec.target,
      spec.binName,
    ),
    path.resolve(resolvedRoot, 'tools', 'tray-helper', spec.binName),
  ];

  for (const candidate of candidates) {
    if (
      candidate.startsWith(resolvedRoot + path.sep) &&
      accessCheck(candidate, platform)
    ) {
      return candidate;
    }
  }

  return null;
}

function buildTrayMenuModel({
  info = null,
  autostartEnabled = false,
  restarting = false,
  port = 5050,
  feedbackMessage = null,
  capabilities = null,
} = {}) {
  const submenuSupported = Boolean(
    capabilities && capabilities.submenu === true,
  );
  const safePort = normalizePort(info?.port) || normalizePort(port) || 5050;
  const lanUrl =
    typeof info?.url === 'string' && info.url.trim()
      ? info.url.trim()
      : `http://localhost:${safePort}`;
  const httpsUrl =
    typeof info?.httpsUrl === 'string' && info.httpsUrl.trim()
      ? info.httpsUrl.trim()
      : null;
  const rawPeers = Array.isArray(info?.peers)
    ? info.peers.filter((peer) => peer && typeof peer === 'object')
    : [];
  const reportedCount = Number.isInteger(info?.connectedCount)
    ? Math.max(0, info.connectedCount)
    : 0;
  const connectedCount = Math.max(reportedCount, rawPeers.length);
  const officeSecurityEnabled = Boolean(info?.officeSecurity?.enabled);
  const roomPin =
    typeof info?.officeSecurity?.pin === 'string' &&
    info.officeSecurity.pin.length > 0
      ? info.officeSecurity.pin
      : null;
  const hostClipboardPaused = Boolean(info?.hostClipboardSync?.paused === true);
  const excludePasswords = info?.hostClipboardSync?.excludePasswords !== false;
  const allowClipboard = info?.roomSettings?.allowClipboard !== false;
  const allowRemoteInput = Boolean(
    info?.roomSettings?.allowRemoteInput === true,
  );

  let normalizedFeedback =
    typeof feedbackMessage === 'string' && feedbackMessage.trim()
      ? feedbackMessage.trim()
      : null;
  if (normalizedFeedback && roomPin) {
    normalizedFeedback = redactPin(normalizedFeedback, roomPin);
  }

  const peerLabel = connectedCount === 1 ? '1 peer' : `${connectedCount} peers`;
  const statusLabel = restarting
    ? 'AirBridge Restarting...'
    : normalizedFeedback
      ? `AirBridge - ${normalizedFeedback}`
      : 'AirBridge Running';

  // Never include the room PIN in the top-level tooltip or menu item labels.
  let tooltip;
  if (restarting) {
    tooltip = 'AirBridge - Restarting...';
  } else if (normalizedFeedback) {
    tooltip = `AirBridge - ${normalizedFeedback}`;
  } else {
    tooltip = `AirBridge - Running (${lanUrl}, ${peerLabel})`;
    if (allowRemoteInput) {
      tooltip += ' - Remote Control Active';
    }
    if (hostClipboardPaused) {
      tooltip += ' - Clipboard paused';
    }
  }

  const items = [
    { type: 'item', id: 'status_header', label: statusLabel, enabled: false },
    {
      type: 'item',
      id: 'lan_url_info',
      label: `LAN: ${lanUrl}`,
      enabled: false,
    },
  ];

  if (httpsUrl) {
    items.push({
      type: 'item',
      id: 'https_url_info',
      label: `HTTPS: ${httpsUrl}`,
      enabled: false,
    });
  }

  if (allowRemoteInput) {
    items.push(
      { type: 'separator' },
      {
        type: 'item',
        id: ACTION_REVOKE_REMOTE_INPUT,
        label: 'Revoke Remote Control',
        enabled: true,
      },
    );
  }

  items.push({
    type: 'item',
    id: 'peers_info',
    label: `Connected Peers: ${connectedCount}`,
    enabled: false,
  });

  const maxVisiblePeers = submenuSupported
    ? MAX_VISIBLE_PEERS_SUBMENU
    : MAX_VISIBLE_PEERS_FLAT;
  const visiblePeers = rawPeers.slice(0, maxVisiblePeers);

  for (const peer of visiblePeers) {
    let displayName = sanitizeMenuLabel(peer.name, MAX_PEER_LABEL_RUNES);
    if (!displayName) {
      displayName = sanitizeMenuLabel(peer.id, 32);
    }
    if (!displayName) {
      displayName = 'LAN Device';
    }
    if (roomPin) {
      displayName = redactPin(displayName, roomPin);
    }

    const ringActionId = isMobileOs(peer.os) ? peerRingActionId(peer.id) : '';
    if (submenuSupported) {
      const childItems = [];
      if (ringActionId) {
        childItems.push({
          type: 'item',
          id: ringActionId,
          label: 'Ring Device',
          enabled: true,
        });
      }
      childItems.push({
        type: 'item',
        id: 'open_dashboard',
        label: 'Open in AirBridge',
        enabled: true,
      });
      const menuId = peerMenuActionId(peer.id);
      const submenuItem = {
        type: 'submenu',
        label: displayName,
        enabled: true,
        items: childItems,
      };
      if (menuId) {
        submenuItem.id = menuId;
      }
      items.push(submenuItem);
    } else if (ringActionId) {
      items.push({
        type: 'item',
        id: ringActionId,
        label: `Ring ${displayName}`,
        enabled: true,
      });
    } else {
      items.push({
        type: 'item',
        id: 'open_dashboard',
        label: `${displayName} (Open Dashboard)`,
        enabled: true,
      });
    }
  }

  if (connectedCount > maxVisiblePeers && visiblePeers.length > 0) {
    const remaining = connectedCount - visiblePeers.length;
    items.push({
      type: 'item',
      id: 'open_dashboard',
      label: `+${remaining} more in AirBridge...`,
      enabled: true,
    });
  }

  items.push(
    { type: 'separator' },
    {
      type: 'item',
      id: 'open_dashboard',
      label: 'Open AirBridge',
      enabled: true,
    },
    {
      type: 'item',
      id: 'copy_lan_url',
      label: 'Copy LAN URL',
      enabled: true,
    },
  );

  if (officeSecurityEnabled) {
    items.push({
      type: 'item',
      id: 'copy_room_pin',
      label: 'Copy Room PIN',
      enabled: true,
    });
  }

  const sendClipboardItem = {
    type: 'item',
    id: ACTION_SEND_CLIPBOARD_TO_PEERS,
    label: 'Send Clipboard to Peers',
    enabled: connectedCount > 0 && allowClipboard,
  };
  const syncHostClipboardItem = {
    type: 'checkbox',
    id: 'toggle_host_clipboard_sync',
    label: 'Sync Host Clipboard',
    enabled: true,
    checked: !hostClipboardPaused,
  };
  const excludePasswordsItem = {
    type: 'checkbox',
    id: 'toggle_exclude_passwords',
    label: 'Exclude Passwords',
    enabled: true,
    checked: excludePasswords,
  };
  const allowRoomClipboardItem = {
    type: 'checkbox',
    id: 'toggle_room_clipboard',
    label: 'Allow Room Clipboard',
    enabled: true,
    checked: allowClipboard,
  };

  items.push({ type: 'separator' });
  if (submenuSupported) {
    items.push({
      type: 'submenu',
      id: ACTION_CLIPBOARD_SETTINGS_SUBMENU,
      label: 'Clipboard Settings',
      enabled: true,
      items: [
        sendClipboardItem,
        { type: 'separator' },
        syncHostClipboardItem,
        excludePasswordsItem,
        allowRoomClipboardItem,
      ],
    });
  } else {
    items.push(
      {
        type: 'item',
        id: 'clipboard_header',
        label: 'Clipboard Settings',
        enabled: false,
      },
      sendClipboardItem,
      syncHostClipboardItem,
      excludePasswordsItem,
      allowRoomClipboardItem,
    );
  }

  items.push(
    { type: 'separator' },
    {
      type: 'checkbox',
      id: 'toggle_autostart',
      label: 'Launch at Startup',
      enabled: true,
      checked: Boolean(autostartEnabled),
    },
    {
      type: 'item',
      id: 'restart_server',
      label: 'Restart Server',
      enabled: !restarting,
    },
    {
      type: 'item',
      id: 'quit_airbridge',
      label: 'Quit AirBridge',
      enabled: true,
    },
  );

  return { tooltip, items, remoteInputActive: allowRemoteInput };
}

function defaultOpenUrl(
  url,
  { platform = process.platform, execFile = defaultExecFile } = {},
) {
  if (typeof url !== 'string' || !/^https?:\/\/localhost:\d+/i.test(url)) {
    return;
  }
  openBrowserUrl(url, { platform, execFile });
}

async function defaultWriteClipboard(
  text,
  {
    platform = process.platform,
    env = process.env,
    spawn = defaultSpawn,
    timeoutMs = 3000,
  } = {},
) {
  if (typeof text !== 'string' || text.length === 0) return false;
  if (platform === 'darwin' || platform === 'win32') {
    return Boolean(
      await writeOsClipboard(text, { platform, env, spawn, timeoutMs }),
    );
  }
  if (platform === 'linux') {
    const hasWayland =
      typeof env.WAYLAND_DISPLAY === 'string' &&
      env.WAYLAND_DISPLAY.trim().length > 0;
    const hasX11 =
      typeof env.DISPLAY === 'string' && env.DISPLAY.trim().length > 0;
    if (!hasWayland && !hasX11) {
      return false;
    }

    const candidates = hasWayland
      ? [
          { cmd: 'wl-copy', args: [] },
          { cmd: 'xclip', args: ['-selection', 'clipboard'] },
          { cmd: 'xsel', args: ['--clipboard', '--input'] },
        ]
      : [
          { cmd: 'xclip', args: ['-selection', 'clipboard'] },
          { cmd: 'xsel', args: ['--clipboard', '--input'] },
        ];

    for (const { cmd, args } of candidates) {
      const ok = await runClipboardCommand(
        spawn,
        cmd,
        args,
        text,
        { env, stdio: ['pipe', 'ignore', 'ignore'] },
        timeoutMs,
        { unref: true },
      );
      if (ok) {
        return true;
      }
    }
    return false;
  }
  return false;
}

function defaultRequestLocalApi({
  port,
  method = 'GET',
  pathname = '/api/info',
  token = null,
  body = null,
  timeoutMs = REQUEST_TIMEOUT_MS,
}) {
  return new Promise((resolve, reject) => {
    const safePort = normalizePort(port);
    if (!safePort) {
      reject(new Error(`Invalid local port: ${port}`));
      return;
    }

    const payload =
      body !== null && body !== undefined ? JSON.stringify(body) : null;
    const headers = {
      Accept: 'application/json',
    };
    if (typeof token === 'string' && token.length > 0) {
      headers['x-airbridge-host-token'] = token;
    }
    if (payload !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload, 'utf8');
    }

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: safePort,
        path: pathname,
        method,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          if (raw.length < 256 * 1024) {
            raw += chunk;
          }
        });
        res.on('end', () => {
          let json = null;
          try {
            json = raw ? JSON.parse(raw) : null;
          } catch {}
          resolve({
            ok: res.statusCode >= 200 && res.statusCode < 300,
            status: res.statusCode || 0,
            data: json,
          });
        });
      },
    );

    req.on('timeout', () => {
      req.destroy(new Error('Local API request timed out'));
    });
    req.on('error', reject);
    if (payload !== null) {
      req.write(payload);
    }
    req.end();
  });
}

function createTrayController(options = {}) {
  const {
    getPort = () => 5050,
    appDataDir = '',
    platform = process.platform,
    arch = process.arch,
    env = process.env,
    argv = process.argv.slice(2),
    projectRoot = path.resolve(__dirname, '../..'),
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    feedbackDurationMs = DEFAULT_FEEDBACK_DURATION_MS,
    fallbackPollIntervalMs,
    refreshDebounceMs = DEFAULT_REFRESH_DEBOUNCE_MS,
    getStateSnapshot = null,
    getAutostartStatus = null,
    getHostToken = null,
    ringPeer = null,
    sendClipboardToPeers = null,
    sendToDevice = null,
    getHostName = null,
    shareClipboardText = null,
    stageHostPaths = null,
    updateHostClipboardSync = null,
    updateRoomClipboard = null,
    revokeRemoteInput = null,
    helperPath: explicitHelperPath = null,
    spawnImpl = defaultSpawn,
    execFileImpl = defaultExecFile,
    requestLocalApi = defaultRequestLocalApi,
    readHostTokenImpl = readHostRuntimeToken,
    readClipboardWithStatusImpl = readOsClipboardWithStatus,
    writeClipboardImpl = defaultWriteClipboard,
    openUrlImpl = defaultOpenUrl,
    logger = console,
  } = options;

  const hasInProcessSnapshot = typeof getStateSnapshot === 'function';
  const effectivePollIntervalMs = hasInProcessSnapshot
    ? fallbackPollIntervalMs !== undefined
      ? fallbackPollIntervalMs
      : options.pollIntervalMs === 0
        ? 0
        : DEFAULT_FALLBACK_POLL_INTERVAL_MS
    : pollIntervalMs;

  let child = null;
  let pollTimer = null;
  let feedbackTimer = null;
  let debounceTimer = null;
  let retryTimer = null;
  let stopped = false;
  let warnedOnce = false;
  let ready = false;
  let restarting = false;
  let refreshInFlight = false;
  let refreshPromise = null;
  let pendingRefresh = false;
  let autostartLoaded = false;
  let currentPort = normalizePort(getPort()) || 5050;
  let lastInfo = null;
  let autostartEnabled = false;
  let feedbackMessage = null;
  let stdoutBuffer = '';
  let lastSentPayload = '';
  let helperCapabilities = {
    submenu: false,
    globalRevokeHotkey: false,
    statusBadge: false,
    dragDrop: false,
  };

  function warnOnce(message) {
    if (warnedOnce) return;
    warnedOnce = true;
    try {
      if (logger && typeof logger.warn === 'function') {
        logger.warn(`[AirBridge Tray] ${message}`);
      }
    } catch {}
  }

  function warnActionFailure(actionId, reason, detail = null) {
    try {
      if (logger && typeof logger.warn === 'function') {
        const parts = [`action=${actionId}`, `reason=${reason}`];
        if (detail) {
          parts.push(`detail=${detail}`);
        }
        logger.warn(`[AirBridge Tray] Action failed (${parts.join(', ')})`);
      }
    } catch {}
  }

  function clearFeedback({ push = false } = {}) {
    if (feedbackTimer) {
      clearTimeout(feedbackTimer);
      feedbackTimer = null;
    }
    if (feedbackMessage !== null) {
      feedbackMessage = null;
      if (push && !stopped) {
        pushMenuUpdate();
      }
    }
  }

  function setFeedback(message) {
    if (feedbackTimer) {
      clearTimeout(feedbackTimer);
      feedbackTimer = null;
    }
    feedbackMessage =
      typeof message === 'string' && message.trim() ? message.trim() : null;
    if (!stopped) {
      pushMenuUpdate();
    }
    if (
      feedbackMessage &&
      Number.isFinite(feedbackDurationMs) &&
      feedbackDurationMs > 0
    ) {
      feedbackTimer = setTimeout(() => {
        feedbackTimer = null;
        if (feedbackMessage !== null) {
          feedbackMessage = null;
          if (!stopped) {
            pushMenuUpdate();
          }
        }
      }, feedbackDurationMs);
      feedbackTimer.unref?.();
    }
  }

  function getActivePort() {
    const resolved = normalizePort(getPort());
    if (resolved) {
      currentPort = resolved;
    }
    return currentPort;
  }

  function readTokenForPort(port) {
    if (typeof getHostToken === 'function') {
      try {
        const token = getHostToken();
        if (typeof token === 'string' && token.length > 0) {
          return token;
        }
      } catch {}
    }
    if (!appDataDir) return null;
    try {
      const record = readHostTokenImpl({ appDataDir, port });
      return record && typeof record.token === 'string' ? record.token : null;
    } catch {
      return null;
    }
  }

  function sendCommand(payload) {
    if (!child || child.killed || !child.stdin || child.stdin.destroyed) {
      return false;
    }
    try {
      const serialized = JSON.stringify(payload);
      if (payload.type === 'update' && serialized === lastSentPayload) {
        return true;
      }
      if (payload.type === 'update') {
        lastSentPayload = serialized;
      }
      child.stdin.write(`${serialized}\n`);
      return true;
    } catch {
      return false;
    }
  }

  function pushMenuUpdate() {
    const model = buildTrayMenuModel({
      info: lastInfo,
      autostartEnabled,
      restarting,
      port: getActivePort(),
      feedbackMessage,
      capabilities: helperCapabilities,
    });
    const cmd = {
      type: 'update',
      tooltip: model.tooltip,
      items: model.items,
    };
    if (model.remoteInputActive) {
      cmd.remoteInputActive = true;
    }
    sendCommand(cmd);
  }

  async function readInProcessSnapshot() {
    if (!hasInProcessSnapshot) return null;
    try {
      const snapshot = await getStateSnapshot();
      if (snapshot && typeof snapshot === 'object') {
        lastInfo = snapshot;
        if (normalizePort(snapshot.port)) {
          currentPort = normalizePort(snapshot.port);
        }
        restarting = false;
        return snapshot;
      }
    } catch {
      // Keep last known state if snapshot read fails transiently.
    }
    return null;
  }

  async function executeRefreshPass() {
    if (stopped) return;

    if (hasInProcessSnapshot) {
      await readInProcessSnapshot();

      if (!autostartLoaded && typeof getAutostartStatus === 'function') {
        autostartLoaded = true;
        try {
          const status = await getAutostartStatus();
          if (typeof status === 'boolean') {
            autostartEnabled = status;
          } else if (status && typeof status === 'object') {
            autostartEnabled = Boolean(status.enabled);
          }
        } catch {}
      }
    } else {
      const port = getActivePort();
      const token = readTokenForPort(port);

      try {
        const infoRes = await requestLocalApi({
          port,
          method: 'GET',
          pathname: '/api/info',
          token,
        });
        if (infoRes && infoRes.ok && infoRes.data) {
          lastInfo = infoRes.data;
          if (normalizePort(infoRes.data.port)) {
            currentPort = normalizePort(infoRes.data.port);
          }
          restarting = false;
        }
      } catch {
        // Server may be temporarily rebinding; keep last known state.
      }

      if (token) {
        try {
          const autoRes = await requestLocalApi({
            port: getActivePort(),
            method: 'GET',
            pathname: '/api/network-settings/autostart',
            token,
          });
          if (autoRes && autoRes.ok && autoRes.data) {
            autostartEnabled = Boolean(autoRes.data.enabled);
          }
        } catch {}
      }
    }

    if (!stopped) {
      pushMenuUpdate();
    }
  }

  function refresh() {
    if (stopped) return Promise.resolve();
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (refreshInFlight) {
      pendingRefresh = true;
      return refreshPromise;
    }
    refreshInFlight = true;
    refreshPromise = (async () => {
      try {
        do {
          pendingRefresh = false;
          await executeRefreshPass();
        } while (pendingRefresh && !stopped);
      } finally {
        refreshInFlight = false;
        refreshPromise = null;
      }
    })();
    return refreshPromise;
  }

  function scheduleRefresh() {
    if (stopped || !child) return;
    if (refreshInFlight) {
      pendingRefresh = true;
      return;
    }
    if (debounceTimer) {
      return;
    }
    if (refreshDebounceMs <= 0) {
      void refresh();
      return;
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (!stopped && child) {
        void refresh();
      }
    }, refreshDebounceMs);
    debounceTimer.unref?.();
  }

  function setAutostartEnabled(enabled) {
    autostartEnabled = Boolean(enabled);
    autostartLoaded = true;
    if (!stopped && child) {
      scheduleRefresh();
    }
  }

  async function handleAction(actionId) {
    if (stopped || typeof actionId !== 'string') return;
    const port = getActivePort();
    let token = null;

    try {
      if (actionId === ACTION_REVOKE_REMOTE_INPUT) {
        if (typeof revokeRemoteInput === 'function') {
          await revokeRemoteInput();
          setFeedback('Remote control revoked');
          await refresh();
          return;
        }
        token = readTokenForPort(port);
        if (!token) {
          warnActionFailure(actionId, 'missing_host_token');
          setFeedback('Host auth token unavailable');
          return;
        }
        const revokeRes = await requestLocalApi({
          port,
          method: 'POST',
          pathname: '/api/office/room-settings',
          token,
          body: { allowRemoteInput: false },
        });
        if (!revokeRes || !revokeRes.ok) {
          warnActionFailure(
            actionId,
            'api_error',
            `status=${revokeRes?.status || 0}`,
          );
          setFeedback(ACTION_FAILURE_MESSAGES.revoke_remote_input);
          return;
        }
        if (lastInfo && typeof lastInfo === 'object') {
          lastInfo = {
            ...lastInfo,
            roomSettings: {
              ...lastInfo.roomSettings,
              allowRemoteInput: false,
            },
          };
        }
        setFeedback('Remote control revoked');
        pushMenuUpdate();
        return;
      }

      if (actionId === 'open_dashboard') {
        openUrlImpl(`http://localhost:${port}`, {
          platform,
          execFile: execFileImpl,
        });
        return;
      }

      if (actionId === 'copy_lan_url') {
        if (hasInProcessSnapshot) {
          const snapshot = await readInProcessSnapshot();
          const verifiedUrl =
            snapshot && typeof snapshot.url === 'string' && snapshot.url.trim()
              ? snapshot.url.trim()
              : `http://localhost:${getActivePort()}`;
          if (!stopped) {
            pushMenuUpdate();
          }
          const copied = await writeClipboardImpl(verifiedUrl, {
            platform,
            env,
            spawn: spawnImpl,
          });
          if (!copied) {
            warnActionFailure(actionId, 'clipboard_write_failed');
            setFeedback(ACTION_FAILURE_MESSAGES.copy_lan_url);
            return;
          }
          clearFeedback({ push: true });
          return;
        }
        token = readTokenForPort(port);
        const infoRes = await requestLocalApi({
          port,
          method: 'GET',
          pathname: '/api/info',
          token,
        });
        const verifiedUrl =
          infoRes &&
          infoRes.ok &&
          infoRes.data &&
          typeof infoRes.data.url === 'string' &&
          infoRes.data.url.trim()
            ? infoRes.data.url.trim()
            : `http://localhost:${port}`;
        if (infoRes && infoRes.ok && infoRes.data) {
          lastInfo = infoRes.data;
          if (!stopped) {
            pushMenuUpdate();
          }
        }
        const copied = await writeClipboardImpl(verifiedUrl, {
          platform,
          env,
          spawn: spawnImpl,
        });
        if (!copied) {
          warnActionFailure(actionId, 'clipboard_write_failed');
          setFeedback(ACTION_FAILURE_MESSAGES.copy_lan_url);
          return;
        }
        clearFeedback({ push: true });
        return;
      }

      if (actionId === 'copy_room_pin') {
        if (hasInProcessSnapshot) {
          const snapshot = await readInProcessSnapshot();
          if (
            !snapshot ||
            !snapshot.officeSecurity ||
            !snapshot.officeSecurity.enabled ||
            typeof snapshot.officeSecurity.pin !== 'string' ||
            snapshot.officeSecurity.pin.length === 0
          ) {
            warnActionFailure(actionId, 'room_pin_unavailable');
            setFeedback('Room PIN unavailable');
            return;
          }
          const copied = await writeClipboardImpl(snapshot.officeSecurity.pin, {
            platform,
            env,
            spawn: spawnImpl,
          });
          if (!copied) {
            warnActionFailure(actionId, 'clipboard_write_failed');
            setFeedback(ACTION_FAILURE_MESSAGES.copy_room_pin);
            return;
          }
          clearFeedback({ push: true });
          return;
        }
        token = readTokenForPort(port);
        if (!token) {
          warnActionFailure(actionId, 'missing_host_token');
          setFeedback('Host auth token unavailable');
          return;
        }
        const infoRes = await requestLocalApi({
          port,
          method: 'GET',
          pathname: '/api/info',
          token,
        });
        if (!infoRes || !infoRes.ok || !infoRes.data) {
          warnActionFailure(
            actionId,
            'api_error',
            `status=${infoRes?.status || 0}`,
          );
          setFeedback(ACTION_FAILURE_MESSAGES.copy_room_pin);
          return;
        }
        if (
          !infoRes.data.officeSecurity ||
          !infoRes.data.officeSecurity.enabled ||
          typeof infoRes.data.officeSecurity.pin !== 'string' ||
          infoRes.data.officeSecurity.pin.length === 0
        ) {
          warnActionFailure(actionId, 'room_pin_unavailable');
          setFeedback('Room PIN unavailable');
          return;
        }
        lastInfo = infoRes.data;
        const copied = await writeClipboardImpl(
          infoRes.data.officeSecurity.pin,
          {
            platform,
            env,
            spawn: spawnImpl,
          },
        );
        if (!copied) {
          warnActionFailure(actionId, 'clipboard_write_failed');
          setFeedback(ACTION_FAILURE_MESSAGES.copy_room_pin);
          return;
        }
        clearFeedback({ push: true });
        return;
      }

      if (isPeerRingAction(actionId)) {
        if (typeof ringPeer === 'function') {
          const res = await ringPeer(actionId);
          if (res && typeof res.feedback === 'string' && res.feedback.trim()) {
            setFeedback(res.feedback);
          } else if (!res || !res.ok) {
            setFeedback('Peer is offline');
          }
          if (!res || !res.ok) {
            scheduleRefresh();
          }
          return;
        }
        if (hasInProcessSnapshot) {
          await readInProcessSnapshot();
        }
        if (typeof sendToDevice !== 'function') {
          setFeedback('Peer is offline');
          void refresh();
          return;
        }
        const peers = Array.isArray(lastInfo?.peers)
          ? lastInfo.peers.filter((peer) => peer && typeof peer === 'object')
          : [];
        const target = peers.find(
          (peer) => peerRingActionId(peer.id) === actionId,
        );
        if (!target) {
          setFeedback('Peer is offline');
          void refresh();
          return;
        }
        const displayName =
          sanitizeMenuLabel(target.name, 48) ||
          sanitizeMenuLabel(target.id, 32) ||
          'LAN Device';
        const osLower =
          typeof target.os === 'string' ? target.os.trim().toLowerCase() : '';
        const ringTarget =
          osLower === 'ios'
            ? 'ios'
            : osLower === 'android'
              ? 'android'
              : 'mobile';
        const hostName =
          typeof getHostName === 'function'
            ? String(getHostName() || '').trim() || 'Host'
            : 'Host';
        const sent = Boolean(
          sendToDevice(target.id, {
            type: 'ring_device',
            target: ringTarget,
            targetDeviceId: target.id,
            deviceId: target.id,
            from: hostName,
            fromId: 'host',
            fromName: hostName,
            timestamp: Date.now(),
          }),
        );
        if (!sent) {
          setFeedback(`${displayName} is offline`);
          void refresh();
          return;
        }
        setFeedback(`Ringing ${displayName}...`);
        return;
      }

      if (actionId === ACTION_SEND_CLIPBOARD_TO_PEERS) {
        if (typeof sendClipboardToPeers === 'function') {
          const res = await sendClipboardToPeers();
          if (res && typeof res.feedback === 'string' && res.feedback.trim()) {
            setFeedback(res.feedback);
          } else if (res && res.ok) {
            setFeedback('Sent clipboard to peers');
          } else {
            setFeedback(
              ACTION_FAILURE_MESSAGES[ACTION_SEND_CLIPBOARD_TO_PEERS],
            );
          }
          return;
        }
        if (hasInProcessSnapshot) {
          await readInProcessSnapshot();
        }
        const allowClipboard = lastInfo?.roomSettings?.allowClipboard !== false;
        if (!allowClipboard) {
          setFeedback('Room clipboard sync is disabled');
          return;
        }
        const rawPeers = Array.isArray(lastInfo?.peers) ? lastInfo.peers : [];
        const totalPeers = Math.max(
          0,
          Number.isInteger(lastInfo?.connectedCount)
            ? lastInfo.connectedCount
            : 0,
          rawPeers.length,
        );
        if (totalPeers <= 0) {
          setFeedback('No connected peers');
          return;
        }
        const excludePasswords =
          lastInfo?.hostClipboardSync?.excludePasswords !== false;
        const clipResult = await readClipboardWithStatusImpl({
          platform,
          env,
          execFile: execFileImpl,
          excludePasswords,
        });
        if (!clipResult || clipResult.status === 'unavailable') {
          setFeedback('Host clipboard unavailable');
          return;
        }
        if (clipResult.status === 'excluded') {
          setFeedback('Clipboard excluded (password protection)');
          return;
        }
        if (clipResult.status === 'too_large') {
          setFeedback('Host clipboard text is too large');
          return;
        }
        if (clipResult.status === 'error') {
          warnActionFailure(actionId, 'clipboard_read_failed');
          setFeedback('Failed to read host clipboard');
          return;
        }
        const text = typeof clipResult.text === 'string' ? clipResult.text : '';
        if (clipResult.status === 'empty' || !text.trim()) {
          setFeedback('Host clipboard is empty');
          return;
        }
        if (Buffer.byteLength(text, 'utf8') > MAX_CLIPBOARD_TEXT_BYTES) {
          setFeedback('Host clipboard text is too large');
          return;
        }
        if (typeof shareClipboardText === 'function') {
          await shareClipboardText(text);
          setFeedback('Sent clipboard to peers');
          return;
        }
        token = readTokenForPort(port);
        if (!token) {
          warnActionFailure(actionId, 'missing_host_token');
          setFeedback('Host auth token unavailable');
          return;
        }
        const clipRes = await requestLocalApi({
          port,
          method: 'POST',
          pathname: '/api/clipboard',
          token,
          body: { text },
        });
        if (!clipRes || !clipRes.ok) {
          warnActionFailure(
            actionId,
            'api_error',
            `status=${clipRes?.status || 0}`,
          );
          setFeedback(ACTION_FAILURE_MESSAGES.send_clipboard_to_peers);
          return;
        }
        setFeedback('Sent clipboard to peers');
        return;
      }

      if (actionId === 'toggle_host_clipboard_sync') {
        if (hasInProcessSnapshot) {
          await readInProcessSnapshot();
        }
        const currentPaused = Boolean(
          lastInfo?.hostClipboardSync?.paused === true,
        );
        const nextPaused = !currentPaused;
        if (typeof updateHostClipboardSync === 'function') {
          await updateHostClipboardSync({ paused: nextPaused });
          clearFeedback();
          await refresh();
          return;
        }
        token = readTokenForPort(port);
        if (!token) {
          warnActionFailure(actionId, 'missing_host_token');
          setFeedback('Host auth token unavailable');
          return;
        }
        const syncRes = await requestLocalApi({
          port,
          method: 'PATCH',
          pathname: '/api/clipboard/host-sync',
          token,
          body: { paused: nextPaused },
        });
        if (!syncRes || !syncRes.ok) {
          warnActionFailure(
            actionId,
            'api_error',
            `status=${syncRes?.status || 0}`,
          );
          setFeedback(ACTION_FAILURE_MESSAGES.toggle_host_clipboard_sync);
          return;
        }
        if (lastInfo && typeof lastInfo === 'object') {
          lastInfo = {
            ...lastInfo,
            hostClipboardSync: {
              paused: Boolean(syncRes.data?.paused === true),
              excludePasswords: syncRes.data?.excludePasswords !== false,
            },
          };
        }
        clearFeedback();
        pushMenuUpdate();
        return;
      }

      if (actionId === 'toggle_exclude_passwords') {
        if (hasInProcessSnapshot) {
          await readInProcessSnapshot();
        }
        const currentExclude =
          lastInfo?.hostClipboardSync?.excludePasswords !== false;
        const nextExclude = !currentExclude;
        if (typeof updateHostClipboardSync === 'function') {
          await updateHostClipboardSync({ excludePasswords: nextExclude });
          clearFeedback();
          await refresh();
          return;
        }
        token = readTokenForPort(port);
        if (!token) {
          warnActionFailure(actionId, 'missing_host_token');
          setFeedback('Host auth token unavailable');
          return;
        }
        const syncRes = await requestLocalApi({
          port,
          method: 'PATCH',
          pathname: '/api/clipboard/host-sync',
          token,
          body: { excludePasswords: nextExclude },
        });
        if (!syncRes || !syncRes.ok) {
          warnActionFailure(
            actionId,
            'api_error',
            `status=${syncRes?.status || 0}`,
          );
          setFeedback(ACTION_FAILURE_MESSAGES.toggle_exclude_passwords);
          return;
        }
        if (lastInfo && typeof lastInfo === 'object') {
          lastInfo = {
            ...lastInfo,
            hostClipboardSync: {
              paused: Boolean(syncRes.data?.paused === true),
              excludePasswords: syncRes.data?.excludePasswords !== false,
            },
          };
        }
        clearFeedback();
        pushMenuUpdate();
        return;
      }

      if (actionId === 'toggle_room_clipboard') {
        if (hasInProcessSnapshot) {
          await readInProcessSnapshot();
        }
        const currentAllow = lastInfo?.roomSettings?.allowClipboard !== false;
        const nextAllow = !currentAllow;
        if (typeof updateRoomClipboard === 'function') {
          await updateRoomClipboard(nextAllow);
          clearFeedback();
          await refresh();
          return;
        }
        token = readTokenForPort(port);
        if (!token) {
          warnActionFailure(actionId, 'missing_host_token');
          setFeedback('Host auth token unavailable');
          return;
        }
        const roomRes = await requestLocalApi({
          port,
          method: 'POST',
          pathname: '/api/office/room-settings',
          token,
          body: { allowClipboard: nextAllow },
        });
        if (!roomRes || !roomRes.ok) {
          warnActionFailure(
            actionId,
            'api_error',
            `status=${roomRes?.status || 0}`,
          );
          setFeedback(ACTION_FAILURE_MESSAGES.toggle_room_clipboard);
          return;
        }
        if (lastInfo && typeof lastInfo === 'object') {
          lastInfo = {
            ...lastInfo,
            roomSettings: {
              ...lastInfo.roomSettings,
              allowClipboard:
                roomRes.data?.roomSettings?.allowClipboard !== false,
            },
          };
        }
        clearFeedback();
        pushMenuUpdate();
        return;
      }

      token = readTokenForPort(port);

      if (actionId === 'toggle_autostart') {
        if (!token) {
          warnActionFailure(actionId, 'missing_host_token');
          setFeedback('Host auth token unavailable');
          return;
        }
        let currentEnabled = autostartEnabled;
        try {
          const statusRes = await requestLocalApi({
            port,
            method: 'GET',
            pathname: '/api/network-settings/autostart',
            token,
          });
          if (statusRes && statusRes.ok && statusRes.data) {
            currentEnabled = Boolean(statusRes.data.enabled);
          }
        } catch {}

        const toggleRes = await requestLocalApi({
          port,
          method: 'POST',
          pathname: '/api/network-settings/autostart',
          token,
          body: { enabled: !currentEnabled },
        });
        if (!toggleRes || !toggleRes.ok || !toggleRes.data) {
          warnActionFailure(
            actionId,
            'api_error',
            `status=${toggleRes?.status || 0}`,
          );
          setFeedback(ACTION_FAILURE_MESSAGES.toggle_autostart);
          return;
        }
        autostartEnabled = Boolean(toggleRes.data.enabled);
        autostartLoaded = true;
        clearFeedback();
        pushMenuUpdate();
        return;
      }

      if (actionId === 'restart_server') {
        if (!token) {
          warnActionFailure(actionId, 'missing_host_token');
          setFeedback('Host auth token unavailable');
          return;
        }
        restarting = true;
        clearFeedback();
        pushMenuUpdate();
        const restartRes = await requestLocalApi({
          port,
          method: 'POST',
          pathname: '/api/network-settings/restart',
          token,
          body: {},
        });
        if (!restartRes || !restartRes.ok) {
          restarting = false;
          warnActionFailure(
            actionId,
            'api_error',
            `status=${restartRes?.status || 0}`,
          );
          setFeedback(ACTION_FAILURE_MESSAGES.restart_server);
          return;
        }
        const nextPort = normalizePort(
          restartRes?.data?.targetRuntime?.httpPort,
        );
        if (nextPort) {
          currentPort = nextPort;
        }
        if (retryTimer) {
          clearTimeout(retryTimer);
          retryTimer = null;
        }
        retryTimer = setTimeout(() => {
          retryTimer = null;
          void refresh();
        }, 400);
        retryTimer.unref?.();
        return;
      }

      if (actionId === 'quit_airbridge') {
        if (!token) {
          warnActionFailure(actionId, 'missing_host_token');
          setFeedback('Host auth token unavailable');
          return;
        }
        const stopRes = await requestLocalApi({
          port,
          method: 'POST',
          pathname: '/api/network-settings/stop',
          token,
          body: {},
        });
        if (!stopRes || !stopRes.ok) {
          warnActionFailure(
            actionId,
            'api_error',
            `status=${stopRes?.status || 0}`,
          );
          setFeedback(ACTION_FAILURE_MESSAGES.quit_airbridge);
        }
      }
    } catch (err) {
      // Never propagate tray action errors into the server process.
      if (actionId === 'restart_server') {
        restarting = false;
      }
      warnActionFailure(
        actionId,
        'unexpected_error',
        sanitizeLogDetail(err, [token, lastInfo?.officeSecurity?.pin]),
      );
      setFeedback(ACTION_FAILURE_MESSAGES[actionId] || 'Tray action failed');
    }
  }

  async function handleDrop(msg) {
    if (stopped || !msg || typeof msg !== 'object') return;
    const port = getActivePort();
    let token = null;

    try {
      if (msg.oversized === true) {
        setFeedback('Dropped payload is too large');
        return;
      }

      const rawPaths = Array.isArray(msg.paths) ? msg.paths : [];
      const paths = rawPaths.filter(
        (entry) => typeof entry === 'string' && entry.trim().length > 0,
      );
      if (paths.length > 0) {
        if (paths.length > MAX_DROP_INPUT_PATHS) {
          setFeedback(`Too many items dropped (max ${MAX_DROP_INPUT_PATHS})`);
          return;
        }
        let stageRes;
        if (typeof stageHostPaths === 'function') {
          stageRes = await stageHostPaths(paths);
        } else {
          token = readTokenForPort(port);
          if (!token) {
            warnActionFailure('drop', 'missing_host_token');
            setFeedback('Host auth token unavailable');
            return;
          }
          stageRes = await requestLocalApi({
            port,
            method: 'POST',
            pathname: '/api/host/stage',
            token,
            body: { paths },
            timeoutMs: HOST_STAGE_TIMEOUT_MS,
          });
        }
        if (!stageRes || !stageRes.ok) {
          const rawErr =
            typeof stageRes?.data?.error === 'string'
              ? stageRes.data.error
              : '';
          warnActionFailure(
            'drop',
            'stage_failed',
            rawErr || `status=${stageRes?.status || 0}`,
          );
          if (/symbolic links/i.test(rawErr)) {
            setFeedback('Symlinks cannot be shared');
          } else if (/hidden/i.test(rawErr)) {
            setFeedback('Hidden files cannot be shared');
          } else if (/overlaps.*vault/i.test(rawErr)) {
            setFeedback('Item is already in AirBridge vault');
          } else if (/traversal|absolute/i.test(rawErr)) {
            setFeedback('Invalid file path dropped');
          } else if (/too many paths/i.test(rawErr)) {
            setFeedback(`Too many items dropped (max ${MAX_DROP_INPUT_PATHS})`);
          } else if (/staging limit exceeded/i.test(rawErr)) {
            setFeedback('Too many files in drop');
          } else if (/no transferable files/i.test(rawErr)) {
            setFeedback('No transferable files found');
          } else if (/not found/i.test(rawErr)) {
            setFeedback('Dropped file not found');
          } else {
            setFeedback('Failed to share dropped items');
          }
          return;
        }

        const stagedFiles = Array.isArray(stageRes.data?.files)
          ? stageRes.data.files
          : [];
        const skippedFiles = Array.isArray(stageRes.data?.skippedFiles)
          ? stageRes.data.skippedFiles
          : [];
        if (stagedFiles.length === 1) {
          setFeedback(`Shared ${stagedFiles[0].name || 'file'}`);
        } else if (stagedFiles.length > 1) {
          setFeedback(`Shared ${stagedFiles.length} files`);
        } else if (skippedFiles.length === 1) {
          setFeedback(`Skipped existing ${skippedFiles[0].name || 'file'}`);
        } else if (skippedFiles.length > 1) {
          setFeedback(`Skipped ${skippedFiles.length} existing files`);
        } else {
          setFeedback('No transferable files found');
        }
        return;
      }

      const rawUrls = Array.isArray(msg.urls) ? msg.urls : [];
      const urls = rawUrls
        .filter((entry) => typeof entry === 'string')
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0);
      const fromUrls = urls.length > 0;
      const rawText = typeof msg.text === 'string' ? msg.text : '';
      const payloadText = fromUrls ? urls.join('\n') : rawText;

      if (payloadText.trim().length > 0) {
        if (hasInProcessSnapshot) {
          await readInProcessSnapshot();
        }
        if (lastInfo?.roomSettings?.allowClipboard === false) {
          setFeedback('Room clipboard sync is disabled');
          return;
        }
        if (Buffer.byteLength(payloadText, 'utf8') > MAX_CLIPBOARD_TEXT_BYTES) {
          setFeedback('Dropped text is too large');
          return;
        }
        if (typeof shareClipboardText === 'function') {
          await shareClipboardText(payloadText);
          setFeedback(
            fromUrls ? 'Shared link to clipboard' : 'Shared text to clipboard',
          );
          return;
        }
        token = readTokenForPort(port);
        if (!token) {
          warnActionFailure('drop', 'missing_host_token');
          setFeedback('Host auth token unavailable');
          return;
        }
        const clipRes = await requestLocalApi({
          port,
          method: 'POST',
          pathname: '/api/clipboard',
          token,
          body: { text: payloadText },
        });
        if (!clipRes || !clipRes.ok) {
          warnActionFailure(
            'drop',
            'clipboard_api_error',
            `status=${clipRes?.status || 0}`,
          );
          setFeedback('Failed to share dropped text');
          return;
        }
        setFeedback(
          fromUrls ? 'Shared link to clipboard' : 'Shared text to clipboard',
        );
        return;
      }

      setFeedback('Nothing to share');
    } catch (err) {
      warnActionFailure(
        'drop',
        'unexpected_error',
        sanitizeLogDetail(err, [token, lastInfo?.officeSecurity?.pin]),
      );
      setFeedback('Failed to share dropped items');
    }
  }

  function handleStdoutData(chunk) {
    stdoutBuffer += String(chunk || '');
    let newlineIdx = stdoutBuffer.indexOf('\n');
    while (newlineIdx !== -1) {
      const line = stdoutBuffer.slice(0, newlineIdx).trim();
      stdoutBuffer = stdoutBuffer.slice(newlineIdx + 1);
      newlineIdx = stdoutBuffer.indexOf('\n');
      if (!line) continue;

      let msg = null;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (!msg || typeof msg !== 'object') continue;

      if (msg.type === 'ready') {
        helperCapabilities = parseHelperCapabilities(msg);
        ready = true;
        lastSentPayload = '';
        void refresh();
      } else if (msg.type === 'capabilities') {
        helperCapabilities = parseHelperCapabilities(msg);
        lastSentPayload = '';
        void refresh();
      } else if (msg.type === 'unavailable') {
        warnOnce(
          `Native tray unavailable (${msg.reason || 'desktop tray protocol not present'}); continuing without tray icon.`,
        );
        stop();
      } else if (msg.type === 'action' && typeof msg.id === 'string') {
        void handleAction(msg.id);
      } else if (msg.type === 'drop') {
        if (helperCapabilities.dragDrop) {
          void handleDrop(msg);
        }
      }
    }
  }

  function start() {
    if (child || stopped) {
      return {
        started: false,
        reason: stopped ? 'stopped' : 'already_started',
      };
    }

    const eligibility = shouldEnableTray({ platform, env, argv });
    if (!eligibility.enabled) {
      return { started: false, reason: eligibility.reason };
    }

    const resolvedHelper =
      explicitHelperPath ||
      resolveTrayHelperPath({ platform, arch, env, projectRoot });
    if (!resolvedHelper) {
      warnOnce(
        'Native tray helper binary not found; continuing without tray icon.',
      );
      return { started: false, reason: 'helper_not_found' };
    }

    try {
      child = spawnImpl(resolvedHelper, [], {
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      warnOnce(
        `Failed to launch native tray helper (${err && err.message ? err.message : 'spawn error'}); continuing without tray icon.`,
      );
      child = null;
      return { started: false, reason: 'spawn_failed' };
    }

    child.stdin?.on?.('error', () => {});
    child.stdout?.on?.('data', handleStdoutData);
    child.stderr?.on?.('data', () => {});

    child.on?.('error', (err) => {
      if (!stopped) {
        warnOnce(
          `Native tray helper error (${err && err.message ? err.message : 'unknown'}); continuing without tray icon.`,
        );
      }
      cleanupTimersAndRef();
    });

    child.on?.('exit', (code, signal) => {
      if (!stopped && (code !== 0 || signal)) {
        warnOnce(
          `Native tray helper exited unexpectedly (code=${code}, signal=${signal}); continuing without tray icon.`,
        );
      }
      cleanupTimersAndRef();
    });

    if (effectivePollIntervalMs > 0) {
      pollTimer = setInterval(() => {
        void refresh();
      }, effectivePollIntervalMs);
      pollTimer.unref?.();
    }

    void refresh();
    return { started: true, helperPath: resolvedHelper };
  }

  function clearAllTimers() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (feedbackTimer) {
      clearTimeout(feedbackTimer);
      feedbackTimer = null;
    }
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    pendingRefresh = false;
  }

  function cleanupTimersAndRef() {
    clearAllTimers();
    child = null;
    ready = false;
    helperCapabilities = {
      submenu: false,
      globalRevokeHotkey: false,
      statusBadge: false,
    };
  }

  function updatePort(nextPort) {
    const safePort = normalizePort(nextPort);
    if (safePort) {
      currentPort = safePort;
    }
    restarting = false;
    lastSentPayload = '';
    if (!stopped && child) {
      void refresh();
    }
  }

  function stop() {
    stopped = true;
    clearAllTimers();
    const activeChild = child;
    child = null;
    ready = false;
    helperCapabilities = {
      submenu: false,
      globalRevokeHotkey: false,
      statusBadge: false,
    };
    if (!activeChild) {
      return;
    }
    try {
      if (activeChild.stdin && !activeChild.stdin.destroyed) {
        activeChild.stdin.write('{"type":"quit"}\n');
        activeChild.stdin.end();
      }
    } catch {}
    try {
      if (!activeChild.killed && typeof activeChild.kill === 'function') {
        activeChild.kill('SIGTERM');
      }
    } catch {}
  }

  return {
    start,
    stop,
    refresh,
    scheduleRefresh,
    setAutostartEnabled,
    updatePort,
    handleAction,
    isRunning: () => Boolean(child && !stopped),
    isReady: () => ready,
    getCapabilities: () => ({ ...helperCapabilities }),
  };
}

module.exports = {
  SUPPORTED_TRAY_PLATFORMS,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_FALLBACK_POLL_INTERVAL_MS,
  DEFAULT_REFRESH_DEBOUNCE_MS,
  TRAY_PROTOCOL_VERSION,
  MAX_VISIBLE_PEERS,
  MAX_VISIBLE_PEERS_FLAT,
  MAX_VISIBLE_PEERS_SUBMENU,
  MAX_ACTION_ID_BYTES,
  MAX_PEER_LABEL_RUNES,
  PEER_RING_ACTION_PREFIX,
  PEER_MENU_ACTION_PREFIX,
  ACTION_REVOKE_REMOTE_INPUT,
  ACTION_SEND_CLIPBOARD_TO_PEERS,
  ACTION_CLIPBOARD_SETTINGS_SUBMENU,
  isMobileOs,
  peerRingActionId,
  peerMenuActionId,
  isPeerRingAction,
  sanitizeMenuLabel,
  redactPin,
  parseHelperCapabilities,
  parseServerCliFlags,
  shouldEnableTray,
  getTrayHelperTargetName,
  resolveTrayHelperPath,
  buildTrayMenuModel,
  defaultOpenUrl,
  defaultWriteClipboard,
  defaultRequestLocalApi,
  createTrayController,
};
