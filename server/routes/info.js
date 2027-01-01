const express = require('express');
const os = require('os');
const { execFile, spawn } = require('child_process');
const {
  isHostRequest,
  setHostTokenCookie,
  isHostAddress,
  isAllowedRequestHost,
  isAllowedBrowserOrigin,
  isAuthorizedRequest,
  createRequireOfficeAuth,
  getClientDeviceId,
  extractVerifiedSession,
  extractVerifiedDeviceToken,
  generateDeviceId,
  issueDeviceToken,
  setDeviceIdentityCookie,
  isCurrentSession,
  BOOT_HOST_SECRET,
  getHostAddresses,
  getPublicUrlInfo,
} = require('../middleware/auth');
const { getLocalCertInfo, getTlsStatus } = require('../security');
const { getLocalHostname } = require('../lib/mdnsResponder');
const {
  probeOsClipboardCapabilities,
  formatHostClipboardStatus,
} = require('../lib/osClipboard');
const {
  DEFAULT_REMOTE_HOST_COMMAND_PRESETS,
  probeRemoteHostCommandCapabilities,
} = require('../lib/osHostCommands');
const { probeOsInputCapabilities } = require('../lib/osInput');

function normalizeTlsStatus(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    status: typeof src.status === 'string' ? src.status : 'uninitialized',
    generator: typeof src.generator === 'string' ? src.generator : null,
    fallbackReason:
      typeof src.fallbackReason === 'string' ? src.fallbackReason : null,
    errorCode: typeof src.errorCode === 'string' ? src.errorCode : null,
    errorMessage:
      typeof src.errorMessage === 'string' ? src.errorMessage : null,
  };
}

function normalizePort(value, fallback = null) {
  const num = Number(value);
  return Number.isInteger(num) && num > 0 && num <= 65535 ? num : fallback;
}

function buildFirewallCommands(httpPort, httpsPort) {
  const safeHttp = normalizePort(httpPort, 5050);
  const safeHttps = normalizePort(httpsPort, null);

  const macos = [
    {
      label: 'Allow Node.js through macOS Application Firewall',
      command:
        'sudo /usr/libexec/ApplicationFirewall/socketfilterfw --add "$(which node)" && sudo /usr/libexec/ApplicationFirewall/socketfilterfw --unblockapp "$(which node)"',
    },
    {
      label: `Verify AirBridge is listening on port ${safeHttp}`,
      command: safeHttps
        ? `lsof -nP -iTCP:${safeHttp},${safeHttps} -sTCP:LISTEN`
        : `lsof -nP -iTCP:${safeHttp} -sTCP:LISTEN`,
    },
    {
      label: 'Verify mDNS (.local discovery) on UDP port 5353',
      command: 'lsof -nP -iUDP:5353',
    },
  ];

  const windows = [
    {
      label: `Allow inbound HTTP port ${safeHttp} (PowerShell Admin)`,
      command: `New-NetFirewallRule -DisplayName "AirBridge HTTP (${safeHttp})" -Direction Inbound -Protocol TCP -LocalPort ${safeHttp} -Action Allow`,
    },
  ];
  if (safeHttps) {
    windows.push({
      label: `Allow inbound HTTPS port ${safeHttps} (PowerShell Admin)`,
      command: `New-NetFirewallRule -DisplayName "AirBridge HTTPS (${safeHttps})" -Direction Inbound -Protocol TCP -LocalPort ${safeHttps} -Action Allow`,
    });
  }
  windows.push({
    label:
      'Allow inbound mDNS (.local discovery) UDP port 5353 (PowerShell Admin)',
    command:
      'New-NetFirewallRule -DisplayName "AirBridge mDNS (5353)" -Direction Inbound -Protocol UDP -LocalPort 5353 -Action Allow',
  });

  const linux = [
    {
      label: safeHttps
        ? `Allow ports ${safeHttp}, ${safeHttps}, and mDNS (5353/udp) with UFW`
        : `Allow port ${safeHttp} and mDNS (5353/udp) with UFW`,
      command: safeHttps
        ? `sudo ufw allow ${safeHttp}/tcp comment "AirBridge HTTP" && sudo ufw allow ${safeHttps}/tcp comment "AirBridge HTTPS" && sudo ufw allow 5353/udp comment "AirBridge mDNS"`
        : `sudo ufw allow ${safeHttp}/tcp comment "AirBridge HTTP" && sudo ufw allow 5353/udp comment "AirBridge mDNS"`,
    },
    {
      label: safeHttps
        ? `Allow ports ${safeHttp}, ${safeHttps}, and mDNS (5353/udp) with firewalld`
        : `Allow port ${safeHttp} and mDNS (5353/udp) with firewalld`,
      command: safeHttps
        ? `sudo firewall-cmd --add-port=${safeHttp}/tcp --add-port=${safeHttps}/tcp --add-port=5353/udp --permanent && sudo firewall-cmd --reload`
        : `sudo firewall-cmd --add-port=${safeHttp}/tcp --add-port=5353/udp --permanent && sudo firewall-cmd --reload`,
    },
  ];

  return { macos, windows, linux };
}

const WINDOWS_FIREWALL_APPLY_TIMEOUT_MS = 60000;
const WINDOWS_FIREWALL_VERIFY_TIMEOUT_MS = 10000;

function buildWindowsFirewallRules(httpPort, httpsPort) {
  const safeHttp = normalizePort(httpPort, 5050);
  const safeHttps = normalizePort(httpsPort, null);
  const rules = [
    {
      key: 'http',
      name: `AirBridge HTTP (${safeHttp})`,
      protocol: 'TCP',
      port: safeHttp,
    },
  ];
  if (safeHttps) {
    rules.push({
      key: 'https',
      name: `AirBridge HTTPS (${safeHttps})`,
      protocol: 'TCP',
      port: safeHttps,
    });
  }
  rules.push({
    key: 'mdns',
    name: 'AirBridge mDNS (5353)',
    protocol: 'UDP',
    port: 5353,
  });
  return rules;
}

function buildWindowsElevatedNetshArgs(rules) {
  const netshCmds = rules.map(
    (rule) =>
      `(netsh advfirewall firewall delete rule name="${rule.name}" >nul 2>&1 || ver >nul) && netsh advfirewall firewall add rule name="${rule.name}" dir=in action=allow protocol=${rule.protocol} localport=${rule.port}`,
  );
  const joined = netshCmds.join(' && ');
  const psCommand = `$p = Start-Process -FilePath 'cmd.exe' -ArgumentList '/c', '${joined}' -Verb RunAs -WindowStyle Hidden -Wait -PassThru; exit $p.ExitCode`;
  return ['-NoProfile', '-NonInteractive', '-Command', psCommand];
}

function isUacCancelError(err, stderr = '') {
  const combined = `${err?.message || ''} ${stderr || ''} ${err?.code || ''}`;
  return /cancel(?:l)?ed by the user|1223|ERROR_CANCELLED|elevation.*cancel/i.test(
    combined,
  );
}

function isTimeoutError(err) {
  return Boolean(
    err &&
    (err.killed ||
      err.code === 'ETIMEDOUT' ||
      /timed?\s*out/i.test(String(err.message || ''))),
  );
}

function execFileAsync(execFileImpl, file, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const callback = (err, stdout = '', stderr = '') => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        return reject(err);
      }
      return resolve({
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
      });
    };
    if (execFileImpl === execFile || execFileImpl.length >= 4) {
      execFileImpl(
        file,
        args,
        { timeout: timeoutMs, windowsHide: true },
        callback,
      );
    } else {
      execFileImpl(file, args, callback);
    }
  });
}

function isWindowsRuleVerified(stdout, ruleName) {
  const text = String(stdout || '');
  if (!text.trim() || /no rules match/i.test(text)) {
    return false;
  }
  return text.includes(ruleName);
}

const DEFAULT_ROOM_SETTINGS = {
  roomName: 'AirBridge Room',
  maxParticipants: 0,
  allowUploads: true,
  allowChat: true,
  allowClipboard: true,
  collisionPolicy: 'auto_suffix',
  requireReceiveReview: false,
  allowRemoteMediaControl: false,
  allowRemoteHostCommands: false,
  remoteHostCommandPresets: { ...DEFAULT_REMOTE_HOST_COMMAND_PRESETS },
  allowRemoteInput: false,
};

function getOsDisplayForPlatform({ isWindows, isLinux }) {
  if (isWindows) {
    return 'Windows ' + (os.release().startsWith('10.0.2') ? '11' : '10');
  }
  if (isLinux) {
    return 'Linux ' + os.release();
  }
  return 'macOS ' + os.release();
}

function createServerInfoBuilder(options) {
  const {
    getNetworkIps,
    PORT,
    getHttpPort,
    getHttpsPort,
    getCertInfo,
    getTlsStatus: getTlsStatusOpt,
    getMdnsInfo,
    getSanitizedHostname,
    isWindows,
    isMac,
    isLinux,
    getSanitizedDownloadsDir,
    getUniqueDevices,
    getPublicUrlInfo: getPublicUrlInfoOpt,
    getHostClipboardStatus: getHostClipboardStatusOpt,
    getHostClipboardSyncPolicy,
    getRemoteHostCommandCapabilities: getRemoteHostCommandCapabilitiesOpt,
    getRemoteInputCapabilities: getRemoteInputCapabilitiesOpt,
    getGlobalRevokeHotkeyActive: getGlobalRevokeHotkeyActiveOpt,
  } = options;

  const resolveHostClipboardStatus = () =>
    typeof getHostClipboardStatusOpt === 'function'
      ? formatHostClipboardStatus(getHostClipboardStatusOpt())
      : formatHostClipboardStatus(probeOsClipboardCapabilities());

  const resolveRemoteHostCommandPresets = () => {
    const caps =
      typeof getRemoteHostCommandCapabilitiesOpt === 'function'
        ? getRemoteHostCommandCapabilitiesOpt()
        : probeRemoteHostCommandCapabilities();
    return Array.isArray(caps?.supportedPresets)
      ? [...caps.supportedPresets]
      : [];
  };
  const resolveRemoteInputCapabilities = () =>
    typeof getRemoteInputCapabilitiesOpt === 'function'
      ? getRemoteInputCapabilitiesOpt()
      : probeOsInputCapabilities();

  return function buildServerInfo({
    req,
    state,
    isHost = false,
    isAuthed = false,
    assignedDeviceId = null,
    deviceTokenToReturn = null,
    isPendingApproval = false,
    diskSpace = null,
    connectedCount = null,
  }) {
    const net = getNetworkIps();
    const safeState = state && typeof state === 'object' ? state : {};
    const isSecEnabled = Boolean(safeState.officeSecurity?.enabled);

    let pendingRequests = safeState.pendingApprovalRequests || [];
    if (Array.isArray(pendingRequests)) {
      const hostIps = getHostAddresses();
      pendingRequests = pendingRequests.filter(
        (r) => !hostIps.has(r.ip?.toLowerCase()) && !isHostAddress(r.ip),
      );
      safeState.pendingApprovalRequests = pendingRequests;
    }

    const configuredHttpPort =
      typeof getHttpPort === 'function' ? getHttpPort() : PORT;
    const httpsPort =
      typeof getHttpsPort === 'function' ? getHttpsPort() : null;
    const isEncrypted = Boolean(req?.socket && req.socket.encrypted);
    const localPort =
      req?.socket && req.socket.localPort ? req.socket.localPort : null;
    const activeHttpPort =
      !isEncrypted && localPort ? localPort : configuredHttpPort;
    const activeHttpsPort = isEncrypted && localPort ? localPort : httpsPort;
    const certInfo = activeHttpsPort
      ? typeof getCertInfo === 'function'
        ? getCertInfo()
        : getLocalCertInfo()
      : null;
    const tlsStatus = normalizeTlsStatus(
      typeof getTlsStatusOpt === 'function'
        ? getTlsStatusOpt()
        : getTlsStatus(),
    );
    const activePorts = {
      httpPort: activeHttpPort,
      httpsPort: activeHttpsPort,
    };
    const isAllowedOrigin =
      isAllowedRequestHost(req, activePorts) &&
      isAllowedBrowserOrigin(req, activePorts);

    const hasDiskSpace = Boolean(
      diskSpace &&
      Number.isFinite(diskSpace.freeDiskBytes) &&
      Number.isFinite(diskSpace.availableUploadBytes),
    );

    const mdnsInfo = typeof getMdnsInfo === 'function' ? getMdnsInfo() : null;
    const localHostname =
      mdnsInfo &&
      typeof mdnsInfo.localHostname === 'string' &&
      mdnsInfo.localHostname
        ? mdnsInfo.localHostname
        : getLocalHostname();
    const mdnsActive = Boolean(mdnsInfo && mdnsInfo.active);
    const mdnsUrl = `http://${localHostname}:${activeHttpPort}`;
    const mdnsHttpsUrl = activeHttpsPort
      ? `https://${localHostname}:${activeHttpsPort}`
      : undefined;

    const publicUrlInfo =
      typeof getPublicUrlInfoOpt === 'function'
        ? getPublicUrlInfoOpt()
        : getPublicUrlInfo();
    let url = `http://${net.primaryIp}:${activeHttpPort}`;
    let httpsUrl = activeHttpsPort
      ? `https://${net.primaryIp}:${activeHttpsPort}`
      : undefined;
    if (publicUrlInfo) {
      url = publicUrlInfo.origin;
      if (publicUrlInfo.protocol === 'https:') {
        httpsUrl = publicUrlInfo.origin;
      } else if (activeHttpsPort) {
        httpsUrl =
          Number(activeHttpsPort) === 443
            ? `https://${publicUrlInfo.hostname}`
            : `https://${publicUrlInfo.hostname}:${activeHttpsPort}`;
      } else {
        httpsUrl = undefined;
      }
    }

    return {
      primaryIp: net.primaryIp,
      allIps: net.allIps,
      port: activeHttpPort,
      httpsPort: activeHttpsPort,
      tlsFingerprint:
        certInfo?.caFingerprint256 || certInfo?.fingerprint256 || undefined,
      tls: tlsStatus,
      url,
      httpsUrl,
      localHostname,
      mdnsUrl,
      mdnsHttpsUrl,
      mdnsActive,
      hostname: getSanitizedHostname(),
      platform: process.platform,
      os: getOsDisplayForPlatform({ isWindows, isLinux }),
      isWindows,
      isMac,
      isLinux,
      isHost,
      ...(isHost
        ? {
            globalRevokeHotkeyActive:
              typeof getGlobalRevokeHotkeyActiveOpt === 'function'
                ? Boolean(getGlobalRevokeHotkeyActiveOpt())
                : false,
          }
        : {}),
      deviceId: assignedDeviceId,
      deviceToken:
        isAllowedOrigin && deviceTokenToReturn
          ? deviceTokenToReturn
          : undefined,
      hostToken: isHost && isAllowedOrigin ? BOOT_HOST_SECRET : undefined,
      downloadsDir: getSanitizedDownloadsDir(),
      ...(hasDiskSpace
        ? {
            freeDiskBytes: diskSpace.freeDiskBytes,
            availableUploadBytes: diskSpace.availableUploadBytes,
          }
        : {}),
      connectedCount: Number.isInteger(connectedCount)
        ? connectedCount
        : getUniqueDevices().length,
      directDropSupported: true,
      capabilities: {
        qrJoinTickets: true,
        pairingEvents: true,
        roomSettings: true,
        receiveReview: true,
        vaultDestination: true,
        updateApplyRestart: true,
        networkSettings: true,
        autostart: true,
        hostDiagnostics: true,
        openFirewall: true,
        openInFinder: true,
        folderPicker: true,
        openUrl: true,
        remoteMediaControl: true,
        remoteHostCommands: true,
        remoteHostCommandPresets: resolveRemoteHostCommandPresets(),
        remoteInputControl: resolveRemoteInputCapabilities(),
        iosShortcutShare: true,
      },
      hostClipboard: resolveHostClipboardStatus(),
      roomSettings: safeState.roomSettings || {
        ...DEFAULT_ROOM_SETTINGS,
        remoteHostCommandPresets: { ...DEFAULT_REMOTE_HOST_COMMAND_PRESETS },
      },
      hostClipboardSync: (() => {
        const raw =
          typeof getHostClipboardSyncPolicy === 'function'
            ? getHostClipboardSyncPolicy()
            : null;
        return {
          paused: Boolean(raw && raw.paused === true),
          excludePasswords: !raw || raw.excludePasswords !== false,
        };
      })(),
      officeSecurity: {
        enabled: isSecEnabled,
        requiresAuth: isSecEnabled && !isAuthed,
        requireApproval:
          isSecEnabled && Boolean(safeState.officeSecurity?.requireApproval),
        isPendingApproval: Boolean(isPendingApproval),
        pin: isHost && isSecEnabled ? safeState.officeSecurity?.pin : undefined,
      },
      approvedDevices:
        isHost && isSecEnabled ? safeState.approvedDevices || [] : undefined,
      pendingApprovalRequests:
        isHost && isSecEnabled ? pendingRequests : undefined,
    };
  };
}

function createInfoRouter(options) {
  const router = express.Router();
  const {
    getNetworkIps,
    PORT,
    getHttpPort,
    getHttpsPort,
    getCertInfo,
    getTlsStatus: getTlsStatusOpt,
    getSanitizedHostname,
    isWindows,
    isMac,
    isLinux,
    getUniqueDevices,
    getWsClientCount,
    maxWsClients,
    stateStore,
    getHostBattery,
    getUpdateStatus,
    checkForUpdates,
    updateCheckCooldownMs = 60000,
    now = () => Date.now(),
    getDiskSpaceInfo,
    getHostClipboardStatus: getHostClipboardStatusOpt,
    execFileImpl = execFile,
    serverLifecycle,
    spawnImpl = spawn,
    execPath = process.execPath,
    relaunchArgs = process.argv.slice(2),
  } = options;

  let updateCheckInFlight = null;
  let lastUpdateCheckAt = 0;
  let updateRestartScheduled = false;

  const requireOfficeAuth = createRequireOfficeAuth(() =>
    stateStore.getState(),
  );
  const buildServerInfo = createServerInfoBuilder(options);

  function getOsDisplay() {
    return getOsDisplayForPlatform({ isWindows, isLinux });
  }

  router.get('/info', async (req, res) => {
    const isHost = isHostRequest(req);
    const state = stateStore.getState();
    const isSecEnabled = Boolean(state.officeSecurity?.enabled);
    const isAuthed = !isSecEnabled || isHost || isAuthorizedRequest(req, state);
    const devId = getClientDeviceId(req);
    const session = extractVerifiedSession(req);
    const verifiedDevice = extractVerifiedDeviceToken(req);

    // Ensure every connecting peer receives a server-assigned, signed device identity cookie
    let assignedDeviceId = verifiedDevice?.deviceId || devId || null;
    let deviceTokenToReturn = null;
    if (!verifiedDevice) {
      assignedDeviceId = assignedDeviceId || generateDeviceId();
      const mintedToken = issueDeviceToken(assignedDeviceId);
      setDeviceIdentityCookie(res, mintedToken);
      deviceTokenToReturn = mintedToken;
    } else {
      deviceTokenToReturn = issueDeviceToken(verifiedDevice.deviceId);
    }

    const isPendingApproval = Boolean(
      isSecEnabled &&
      state.officeSecurity?.requireApproval &&
      !isHost &&
      !isAuthed &&
      isCurrentSession(session) &&
      (state.pendingApprovalRequests || []).some(
        (r) => r.id === devId && r.sessionId === session.sessionId,
      ),
    );

    let diskSpace = null;
    if (isAuthed && typeof getDiskSpaceInfo === 'function') {
      try {
        diskSpace = await getDiskSpaceInfo();
      } catch {
        diskSpace = null;
      }
    }

    if (isHost) {
      setHostTokenCookie(res, BOOT_HOST_SECRET);
    }

    res.json(
      buildServerInfo({
        req,
        state,
        isHost,
        isAuthed,
        assignedDeviceId,
        deviceTokenToReturn,
        isPendingApproval,
        diskSpace,
      }),
    );
  });

  router.get('/diagnostics', requireOfficeAuth, (req, res) => {
    const net = getNetworkIps();
    const state = stateStore.getState();
    const isSimulatedPeer = Boolean(
      req.headers && req.headers['x-airbridge-simulated-peer'],
    );
    const isHost = isHostRequest(req) && !isSimulatedPeer;
    const isSecEnabled = Boolean(state.officeSecurity?.enabled);

    const configuredHttpPort =
      typeof getHttpPort === 'function' ? getHttpPort() : PORT;
    const httpsPort =
      typeof getHttpsPort === 'function' ? getHttpsPort() : null;
    const isEncrypted = Boolean(req.socket && req.socket.encrypted);
    const localPort =
      req.socket && req.socket.localPort ? req.socket.localPort : null;
    const activeHttpPort = normalizePort(
      !isEncrypted && localPort ? localPort : configuredHttpPort,
      5050,
    );
    const activeHttpsPort = normalizePort(
      isEncrypted && localPort ? localPort : httpsPort,
      null,
    );
    const certInfo = activeHttpsPort
      ? typeof getCertInfo === 'function'
        ? getCertInfo()
        : getLocalCertInfo()
      : null;
    const tlsStatus = normalizeTlsStatus(
      typeof getTlsStatusOpt === 'function'
        ? getTlsStatusOpt()
        : getTlsStatus(),
    );

    const uniqueDevices = getUniqueDevices();
    const wsClientCount =
      typeof getWsClientCount === 'function'
        ? Number(getWsClientCount()) || 0
        : uniqueDevices.length;

    const hostOs = isWindows ? 'windows' : isMac ? 'macos' : 'linux';
    const interfaces = Array.isArray(net.allIps)
      ? net.allIps.map((entry) => ({
          interface: entry.interface,
          address: entry.address,
          isWifi: Boolean(entry.isWifi),
          isEthernet: Boolean(entry.isEthernet),
          isHotspot: Boolean(entry.isHotspot),
          isVirtual: Boolean(entry.isVirtual),
          isVpn: Boolean(entry.isVpn),
          ignored: Boolean(entry.ignored),
          isPrimary: entry.address === net.primaryIp,
        }))
      : [];

    res.json({
      ok: true,
      timestamp: Date.now(),
      hostname: getSanitizedHostname(),
      platform: process.platform,
      os: getOsDisplay(),
      isHost,
      ports: {
        http: activeHttpPort,
        https: activeHttpsPort,
      },
      tls: {
        enabled: Boolean(activeHttpsPort),
        ...tlsStatus,
        fingerprint256: certInfo?.fingerprint256 || null,
        validTo: certInfo?.validTo || null,
      },
      primaryIp: net.primaryIp,
      interfaces,
      websocket: {
        activeClients: wsClientCount,
        uniqueDevices: uniqueDevices.length,
        maxClients: Number(maxWsClients) || 100,
      },
      officeSecurity: {
        enabled: isSecEnabled,
        requireApproval: Boolean(
          isSecEnabled && state.officeSecurity?.requireApproval,
        ),
      },
      roomSettings: {
        maxParticipants: Number(state.roomSettings?.maxParticipants) || 0,
      },
      firewall: {
        hostOs,
        commands: buildFirewallCommands(activeHttpPort, activeHttpsPort),
      },
      hostClipboard:
        typeof getHostClipboardStatusOpt === 'function'
          ? formatHostClipboardStatus(getHostClipboardStatusOpt())
          : formatHostClipboardStatus(probeOsClipboardCapabilities()),
    });
  });

  router.post('/diagnostics/open-firewall', (req, res) => {
    if (!isHostRequest(req, true)) {
      return res
        .status(403)
        .json({ error: 'Only the host machine can open firewall settings' });
    }

    if (isMac) {
      return execFileImpl(
        'open',
        ['x-apple.systempreferences:com.apple.preference.security?Firewall'],
        (err) => {
          if (err) {
            return res.status(500).json({
              ok: false,
              supported: true,
              platform: 'macos',
              error: 'Failed to open macOS Firewall settings',
            });
          }
          return res.json({ ok: true, supported: true, platform: 'macos' });
        },
      );
    }

    if (isWindows) {
      return execFileImpl('mmc.exe', ['wf.msc'], (err) => {
        if (err) {
          return res.status(500).json({
            ok: false,
            supported: true,
            platform: 'windows',
            error: 'Failed to open Windows Defender Firewall',
          });
        }
        return res.json({ ok: true, supported: true, platform: 'windows' });
      });
    }

    return res.json({
      ok: true,
      supported: false,
      platform: isLinux ? 'linux' : process.platform,
    });
  });

  router.post('/diagnostics/apply-firewall-rule', async (req, res) => {
    if (!isHostRequest(req, true)) {
      return res
        .status(403)
        .json({ error: 'Only the host machine can apply firewall rules' });
    }

    if (!isWindows) {
      return res.json({
        ok: true,
        supported: false,
        platform: isMac ? 'macos' : isLinux ? 'linux' : process.platform,
        applied: false,
        verified: false,
        rules: [],
      });
    }

    const configuredHttpPort =
      typeof getHttpPort === 'function' ? getHttpPort() : PORT;
    const httpsPort =
      typeof getHttpsPort === 'function' ? getHttpsPort() : null;
    const isEncrypted = Boolean(req.socket && req.socket.encrypted);
    const localPort =
      req.socket && req.socket.localPort ? req.socket.localPort : null;
    const activeHttpPort = normalizePort(
      !isEncrypted && localPort ? localPort : configuredHttpPort,
      5050,
    );
    const activeHttpsPort = normalizePort(
      isEncrypted && localPort ? localPort : httpsPort,
      null,
    );

    const ruleSpecs = buildWindowsFirewallRules(
      activeHttpPort,
      activeHttpsPort,
    );
    const unverifiedRules = ruleSpecs.map((rule) => ({
      ...rule,
      verified: false,
    }));

    try {
      await execFileAsync(
        execFileImpl,
        'powershell.exe',
        buildWindowsElevatedNetshArgs(ruleSpecs),
        WINDOWS_FIREWALL_APPLY_TIMEOUT_MS,
      );
    } catch (err) {
      if (isUacCancelError(err, err?.stderr)) {
        return res.status(400).json({
          ok: false,
          supported: true,
          platform: 'windows',
          applied: false,
          verified: false,
          canceled: true,
          code: 'UAC_CANCELED',
          error:
            'Administrator permission was canceled. You can retry or run the commands below manually.',
          rules: unverifiedRules,
        });
      }
      if (isTimeoutError(err)) {
        return res.status(504).json({
          ok: false,
          supported: true,
          platform: 'windows',
          applied: false,
          verified: false,
          code: 'TIMEOUT',
          error:
            'Timed out waiting for Windows Firewall rule update. You can retry or run the commands below manually.',
          rules: unverifiedRules,
        });
      }
      return res.status(500).json({
        ok: false,
        supported: true,
        platform: 'windows',
        applied: false,
        verified: false,
        code: 'APPLY_FAILED',
        error: 'Failed to apply Windows Defender Firewall rules',
        rules: unverifiedRules,
      });
    }

    const verifiedRules = [];
    for (const rule of ruleSpecs) {
      let ruleVerified = false;
      try {
        const { stdout } = await execFileAsync(
          execFileImpl,
          'netsh',
          ['advfirewall', 'firewall', 'show', 'rule', `name=${rule.name}`],
          WINDOWS_FIREWALL_VERIFY_TIMEOUT_MS,
        );
        ruleVerified = isWindowsRuleVerified(stdout, rule.name);
      } catch {
        ruleVerified = false;
      }
      verifiedRules.push({
        ...rule,
        verified: ruleVerified,
      });
    }

    const allVerified =
      verifiedRules.length > 0 && verifiedRules.every((rule) => rule.verified);

    return res.json({
      ok: true,
      supported: true,
      platform: 'windows',
      applied: true,
      verified: allVerified,
      rules: verifiedRules,
    });
  });

  router.get('/battery', requireOfficeAuth, async (req, res) => {
    const battery = await getHostBattery();
    res.json({ battery });
  });

  router.get('/update/status', requireOfficeAuth, (_req, res) => {
    const status =
      typeof getUpdateStatus === 'function'
        ? getUpdateStatus()
        : { status: 'disabled', enabled: false };
    res.json(status);
  });

  router.post('/update/check', async (req, res) => {
    if (!isHostRequest(req, true)) {
      return res
        .status(403)
        .json({ error: 'Only the host machine can check for updates' });
    }

    if (typeof checkForUpdates !== 'function') {
      const fallback =
        typeof getUpdateStatus === 'function'
          ? getUpdateStatus()
          : { status: 'disabled', enabled: false };
      return res.json(fallback);
    }

    if (updateCheckInFlight) {
      try {
        const status = await updateCheckInFlight;
        return res.json(status);
      } catch {
        return res.status(500).json({ error: 'Failed to check for updates' });
      }
    }

    const currentTime = Number(now()) || Date.now();
    const cooldownMs = Math.max(0, Number(updateCheckCooldownMs) || 0);
    if (
      cooldownMs > 0 &&
      lastUpdateCheckAt > 0 &&
      currentTime - lastUpdateCheckAt < cooldownMs
    ) {
      const cached =
        typeof getUpdateStatus === 'function'
          ? getUpdateStatus()
          : { status: 'idle', enabled: false };
      const cooldownRemainingMs = Math.max(
        0,
        cooldownMs - (currentTime - lastUpdateCheckAt),
      );
      return res.json({ ...cached, cooldownRemainingMs });
    }

    const activeCheck = Promise.resolve()
      .then(() => checkForUpdates())
      .then((status) => {
        if (status && status.status !== 'error') {
          lastUpdateCheckAt = Number(now()) || Date.now();
        }
        return status;
      })
      .finally(() => {
        if (updateCheckInFlight === activeCheck) {
          updateCheckInFlight = null;
        }
      });
    updateCheckInFlight = activeCheck;

    try {
      const status = await activeCheck;
      return res.json(status);
    } catch {
      return res.status(500).json({ error: 'Failed to check for updates' });
    }
  });

  router.post('/update/apply-restart', (req, res) => {
    if (!isHostRequest(req, true)) {
      return res.status(403).json({
        error: 'Only the host machine can restart AirBridge to apply updates',
      });
    }

    if (!serverLifecycle || typeof serverLifecycle.stop !== 'function') {
      return res
        .status(503)
        .json({ error: 'Server lifecycle manager is unavailable' });
    }

    if (
      updateRestartScheduled ||
      (typeof serverLifecycle.isRebinding === 'function' &&
        serverLifecycle.isRebinding()) ||
      (typeof serverLifecycle.isStopping === 'function' &&
        serverLifecycle.isStopping())
    ) {
      return res.status(409).json({
        error: 'Server is already restarting or stopping',
      });
    }

    const currentStatus =
      typeof getUpdateStatus === 'function'
        ? getUpdateStatus()
        : { status: 'disabled', enabled: false, isStandalone: false };

    if (!currentStatus || currentStatus.isStandalone !== true) {
      return res.status(400).json({
        error:
          'In-app update restart is only available for standalone AirBridge builds',
      });
    }

    if (currentStatus.status !== 'ready') {
      return res.status(409).json({
        error: 'No downloaded update is ready to apply',
      });
    }

    updateRestartScheduled = true;
    const safeArgs = Array.isArray(relaunchArgs)
      ? relaunchArgs.filter(
          (arg) =>
            typeof arg === 'string' &&
            arg !== '--airbridge-internal-auto-update-worker',
        )
      : [];

    let triggered = false;
    const triggerRestart = () => {
      if (triggered) return;
      triggered = true;
      const timer = setTimeout(() => {
        Promise.resolve(serverLifecycle.stop())
          .then((stopResult) => {
            if (stopResult && stopResult.ok === false) {
              updateRestartScheduled = false;
              return;
            }
            const child = spawnImpl(execPath, safeArgs, {
              detached: true,
              stdio: 'ignore',
              windowsHide: true,
              env: {
                ...process.env,
                AUTO_OPEN: 'false',
                AIRBRIDGE_NO_AUTO_OPEN: '1',
              },
            });
            child?.unref?.();
          })
          .catch(() => {
            updateRestartScheduled = false;
          });
      }, 25);
      timer.unref?.();
    };

    res.once('finish', triggerRestart);
    res.once('close', triggerRestart);

    return res.json({
      success: true,
      restarting: true,
    });
  });

  return router;
}

module.exports = { createInfoRouter, createServerInfoBuilder };
