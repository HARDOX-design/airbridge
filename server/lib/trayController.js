'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const {
  execFile: defaultExecFile,
  spawn: defaultSpawn,
} = require('node:child_process');
const { readHostRuntimeToken } = require('../security/hostRuntimeToken');
const { writeOsClipboard } = require('./osClipboard');

const SUPPORTED_TRAY_PLATFORMS = new Set(['darwin', 'win32', 'linux']);
const DEFAULT_POLL_INTERVAL_MS = 5000;
const DEFAULT_FALLBACK_POLL_INTERVAL_MS = 60000;
const DEFAULT_REFRESH_DEBOUNCE_MS = 50;
const REQUEST_TIMEOUT_MS = 3000;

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
    return { target: 'linux-x64', binName: 'airbridge-tray' };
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
} = {}) {
  const safePort = normalizePort(info?.port) || normalizePort(port) || 5050;
  const lanUrl =
    typeof info?.url === 'string' && info.url.trim()
      ? info.url.trim()
      : `http://localhost:${safePort}`;
  const httpsUrl =
    typeof info?.httpsUrl === 'string' && info.httpsUrl.trim()
      ? info.httpsUrl.trim()
      : null;
  const connectedCount = Number.isInteger(info?.connectedCount)
    ? Math.max(0, info.connectedCount)
    : 0;
  const officeSecurityEnabled = Boolean(info?.officeSecurity?.enabled);

  const peerLabel = connectedCount === 1 ? '1 peer' : `${connectedCount} peers`;
  const statusLabel = restarting
    ? 'AirBridge Restarting...'
    : 'AirBridge Running';

  // Never include the room PIN in the top-level tooltip or menu item labels.
  const tooltip = restarting
    ? 'AirBridge — Restarting...'
    : `AirBridge — Running (${lanUrl}, ${peerLabel})`;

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

  items.push(
    {
      type: 'item',
      id: 'peers_info',
      label: `Connected Peers: ${connectedCount}`,
      enabled: false,
    },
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

  return { tooltip, items };
}

function defaultOpenUrl(
  url,
  { platform = process.platform, execFile = defaultExecFile } = {},
) {
  if (typeof url !== 'string' || !/^https?:\/\/localhost:\d+/i.test(url)) {
    return;
  }
  try {
    if (platform === 'darwin') {
      execFile('open', ['--', url], { windowsHide: true }, () => {});
    } else if (platform === 'win32') {
      execFile(
        'rundll32.exe',
        ['url.dll,FileProtocolHandler', url],
        { windowsHide: true },
        () => {},
      );
    } else if (platform === 'linux') {
      execFile('xdg-open', [url], { windowsHide: true }, () => {});
    }
  } catch {}
}

function defaultWriteClipboard(
  text,
  { platform = process.platform, env = process.env, spawn = defaultSpawn } = {},
) {
  if (typeof text !== 'string' || text.length === 0) return false;
  if (platform === 'darwin' || platform === 'win32') {
    writeOsClipboard(text, { platform, env, spawn });
    return true;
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

    const tryCandidate = (index) => {
      if (index >= candidates.length) return;
      const { cmd, args } = candidates[index];
      try {
        const child = spawn(cmd, args, {
          env,
          stdio: ['pipe', 'ignore', 'ignore'],
        });
        child.unref?.();
        child.on?.('error', () => {
          tryCandidate(index + 1);
        });
        child.stdin?.on?.('error', () => {});
        child.stdin?.end(text, 'utf8');
      } catch {
        tryCandidate(index + 1);
      }
    };

    tryCandidate(0);
    return true;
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
    fallbackPollIntervalMs,
    refreshDebounceMs = DEFAULT_REFRESH_DEBOUNCE_MS,
    getStateSnapshot = null,
    getAutostartStatus = null,
    getHostToken = null,
    helperPath: explicitHelperPath = null,
    spawnImpl = defaultSpawn,
    execFileImpl = defaultExecFile,
    requestLocalApi = defaultRequestLocalApi,
    readHostTokenImpl = readHostRuntimeToken,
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
  let stdoutBuffer = '';
  let lastSentPayload = '';

  function warnOnce(message) {
    if (warnedOnce) return;
    warnedOnce = true;
    try {
      if (logger && typeof logger.warn === 'function') {
        logger.warn(`[AirBridge Tray] ${message}`);
      }
    } catch {}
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
    });
    sendCommand({
      type: 'update',
      tooltip: model.tooltip,
      items: model.items,
    });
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

    try {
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
          writeClipboardImpl(verifiedUrl, { platform, env, spawn: spawnImpl });
          return;
        }
        const token = readTokenForPort(port);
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
        writeClipboardImpl(verifiedUrl, { platform, env, spawn: spawnImpl });
        return;
      }

      if (actionId === 'copy_room_pin') {
        if (hasInProcessSnapshot) {
          const snapshot = await readInProcessSnapshot();
          if (
            snapshot &&
            snapshot.officeSecurity &&
            snapshot.officeSecurity.enabled &&
            typeof snapshot.officeSecurity.pin === 'string' &&
            snapshot.officeSecurity.pin.length > 0
          ) {
            writeClipboardImpl(snapshot.officeSecurity.pin, {
              platform,
              env,
              spawn: spawnImpl,
            });
          }
          return;
        }
        const token = readTokenForPort(port);
        const infoRes = await requestLocalApi({
          port,
          method: 'GET',
          pathname: '/api/info',
          token,
        });
        if (
          infoRes &&
          infoRes.ok &&
          infoRes.data &&
          infoRes.data.officeSecurity &&
          infoRes.data.officeSecurity.enabled &&
          typeof infoRes.data.officeSecurity.pin === 'string' &&
          infoRes.data.officeSecurity.pin.length > 0
        ) {
          lastInfo = infoRes.data;
          writeClipboardImpl(infoRes.data.officeSecurity.pin, {
            platform,
            env,
            spawn: spawnImpl,
          });
        }
        return;
      }

      const token = readTokenForPort(port);

      if (actionId === 'toggle_autostart') {
        if (!token) return;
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
        if (toggleRes && toggleRes.ok && toggleRes.data) {
          autostartEnabled = Boolean(toggleRes.data.enabled);
          autostartLoaded = true;
          pushMenuUpdate();
        }
        return;
      }

      if (actionId === 'restart_server') {
        if (!token) return;
        restarting = true;
        pushMenuUpdate();
        const restartRes = await requestLocalApi({
          port,
          method: 'POST',
          pathname: '/api/network-settings/restart',
          token,
          body: {},
        });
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
        if (!token) return;
        await requestLocalApi({
          port,
          method: 'POST',
          pathname: '/api/network-settings/stop',
          token,
          body: {},
        });
      }
    } catch {
      // Never propagate tray action errors into the server process.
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
        ready = true;
        lastSentPayload = '';
        void refresh();
      } else if (msg.type === 'unavailable') {
        warnOnce(
          `Native tray unavailable (${msg.reason || 'desktop tray protocol not present'}); continuing without tray icon.`,
        );
        stop();
      } else if (msg.type === 'action' && typeof msg.id === 'string') {
        void handleAction(msg.id);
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
  };
}

module.exports = {
  SUPPORTED_TRAY_PLATFORMS,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_FALLBACK_POLL_INTERVAL_MS,
  DEFAULT_REFRESH_DEBOUNCE_MS,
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
