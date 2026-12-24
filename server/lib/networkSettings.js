const MIN_PORT = 1024;
const MAX_PORT = 65535;
const MAX_INTERFACE_PATTERNS = 64;
const MAX_PATTERN_LENGTH = 64;
const MAX_TRANSFER_RATE_LIMIT_BYTES_PER_SEC = 10 * 1024 * 1024 * 1024; // 10 GiB/s

const VALID_INTERFACE_FILTER_MODES = new Set([
  'none',
  'allowlist',
  'blocklist',
]);
const ALLOWED_PATTERN_REGEX = /^[a-zA-Z0-9.*:_\-\s]+$/;

const DEFAULT_NETWORK_SETTINGS = Object.freeze({
  httpPort: 5050,
  httpsEnabled: true,
  httpsPort: 5443,
  interfaceFilterMode: 'none',
  interfacePatterns: [],
  transferRateLimitBytesPerSec: 0,
});

function isValidTransferRateLimit(value) {
  if (
    typeof value === 'boolean' ||
    value === null ||
    value === undefined ||
    value === ''
  ) {
    return false;
  }
  const num = Number(value);
  return (
    Number.isInteger(num) &&
    num >= 0 &&
    num <= MAX_TRANSFER_RATE_LIMIT_BYTES_PER_SEC
  );
}

function isValidPort(value) {
  if (
    typeof value === 'boolean' ||
    value === null ||
    value === undefined ||
    value === ''
  ) {
    return false;
  }
  const num = Number(value);
  return Number.isInteger(num) && num >= MIN_PORT && num <= MAX_PORT;
}

function isValidInterfacePattern(pattern) {
  if (typeof pattern !== 'string') return false;
  const trimmed = pattern.trim();
  if (!trimmed || trimmed.length > MAX_PATTERN_LENGTH) return false;
  if (!ALLOWED_PATTERN_REGEX.test(trimmed)) return false;
  // Reject patterns that contain only dots, asterisks, or whitespace
  if (!/[a-zA-Z0-9]/.test(trimmed)) return false;
  // Reject consecutive asterisks to avoid redundant wildcards
  if (trimmed.includes('**')) return false;
  return true;
}

/**
 * Linear-time wildcard matcher supporting '*' (zero or more chars), case-insensitive.
 * Avoids constructing RegExp from user input.
 */
function matchWildcard(text, pattern) {
  const s = String(text || '').toLowerCase();
  const p = String(pattern || '')
    .trim()
    .toLowerCase();
  if (!p) return false;

  let si = 0;
  let pi = 0;
  let starIdx = -1;
  let matchIdx = 0;

  while (si < s.length) {
    if (pi < p.length && p[pi] === s[si]) {
      si++;
      pi++;
    } else if (pi < p.length && p[pi] === '*') {
      starIdx = pi;
      matchIdx = si;
      pi++;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx++;
      si = matchIdx;
    } else {
      return false;
    }
  }

  while (pi < p.length && p[pi] === '*') {
    pi++;
  }

  return pi === p.length;
}

function matchesAnyInterfacePattern(entry, patterns) {
  if (!Array.isArray(patterns) || patterns.length === 0) return false;
  const ifaceName = String(entry?.interface || '');
  const address = String(entry?.address || '');
  for (const rawPattern of patterns) {
    if (typeof rawPattern !== 'string') continue;
    const pattern = rawPattern.trim();
    if (!pattern) continue;
    if (matchWildcard(address, pattern) || matchWildcard(ifaceName, pattern)) {
      return true;
    }
  }
  return false;
}

function normalizeNetworkSettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};

  const httpPort = isValidPort(src.httpPort)
    ? Number(src.httpPort)
    : DEFAULT_NETWORK_SETTINGS.httpPort;

  const httpsEnabled =
    typeof src.httpsEnabled === 'boolean'
      ? src.httpsEnabled
      : DEFAULT_NETWORK_SETTINGS.httpsEnabled;

  let httpsPort = isValidPort(src.httpsPort)
    ? Number(src.httpsPort)
    : DEFAULT_NETWORK_SETTINGS.httpsPort;

  if (httpsPort === httpPort) {
    httpsPort = httpPort === 5443 ? 5444 : 5443;
  }

  const rawMode =
    typeof src.interfaceFilterMode === 'string'
      ? src.interfaceFilterMode.trim().toLowerCase()
      : DEFAULT_NETWORK_SETTINGS.interfaceFilterMode;
  const interfaceFilterMode = VALID_INTERFACE_FILTER_MODES.has(rawMode)
    ? rawMode
    : DEFAULT_NETWORK_SETTINGS.interfaceFilterMode;

  const patterns = [];
  const seen = new Set();
  if (Array.isArray(src.interfacePatterns)) {
    for (const item of src.interfacePatterns) {
      if (patterns.length >= MAX_INTERFACE_PATTERNS) break;
      if (!isValidInterfacePattern(item)) continue;
      const clean = item.trim();
      const key = clean.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        patterns.push(clean);
      }
    }
  }

  const transferRateLimitBytesPerSec = isValidTransferRateLimit(
    src.transferRateLimitBytesPerSec,
  )
    ? Number(src.transferRateLimitBytesPerSec)
    : DEFAULT_NETWORK_SETTINGS.transferRateLimitBytesPerSec;

  return {
    httpPort,
    httpsEnabled,
    httpsPort,
    interfaceFilterMode,
    interfacePatterns: patterns,
    transferRateLimitBytesPerSec,
  };
}

function validateNetworkSettingsPayload(
  payload,
  currentSettings = DEFAULT_NETWORK_SETTINGS,
) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, error: 'Invalid network settings payload' };
  }

  const base = normalizeNetworkSettings(currentSettings);
  const next = {
    httpPort: base.httpPort,
    httpsEnabled: base.httpsEnabled,
    httpsPort: base.httpsPort,
    interfaceFilterMode: base.interfaceFilterMode,
    interfacePatterns: [...base.interfacePatterns],
    transferRateLimitBytesPerSec: base.transferRateLimitBytesPerSec,
  };

  if (payload.httpPort !== undefined) {
    if (!isValidPort(payload.httpPort)) {
      return {
        ok: false,
        error: `HTTP port must be an integer between ${MIN_PORT} and ${MAX_PORT}`,
      };
    }
    next.httpPort = Number(payload.httpPort);
  }

  if (payload.httpsEnabled !== undefined) {
    if (typeof payload.httpsEnabled !== 'boolean') {
      return { ok: false, error: 'httpsEnabled must be a boolean' };
    }
    next.httpsEnabled = payload.httpsEnabled;
  }

  if (payload.httpsPort !== undefined) {
    if (!isValidPort(payload.httpsPort)) {
      return {
        ok: false,
        error: `HTTPS port must be an integer between ${MIN_PORT} and ${MAX_PORT}`,
      };
    }
    next.httpsPort = Number(payload.httpsPort);
  }

  if (next.httpPort === next.httpsPort) {
    return { ok: false, error: 'HTTP port and HTTPS port must be different' };
  }

  if (payload.interfaceFilterMode !== undefined) {
    if (typeof payload.interfaceFilterMode !== 'string') {
      return {
        ok: false,
        error: 'interfaceFilterMode must be none, allowlist, or blocklist',
      };
    }
    const mode = payload.interfaceFilterMode.trim().toLowerCase();
    if (!VALID_INTERFACE_FILTER_MODES.has(mode)) {
      return {
        ok: false,
        error: 'interfaceFilterMode must be none, allowlist, or blocklist',
      };
    }
    next.interfaceFilterMode = mode;
  }

  if (payload.interfacePatterns !== undefined) {
    if (!Array.isArray(payload.interfacePatterns)) {
      return {
        ok: false,
        error: 'interfacePatterns must be an array of strings',
      };
    }
    if (payload.interfacePatterns.length > MAX_INTERFACE_PATTERNS) {
      return {
        ok: false,
        error: `At most ${MAX_INTERFACE_PATTERNS} interface patterns are allowed`,
      };
    }
    const deduped = [];
    const seen = new Set();
    for (const rawPattern of payload.interfacePatterns) {
      if (!isValidInterfacePattern(rawPattern)) {
        return {
          ok: false,
          error: `Invalid interface pattern "${String(rawPattern ?? '').slice(0, 32)}". Use IP wildcards (e.g. 172.17.*) or interface names (e.g. docker0).`,
        };
      }
      const clean = rawPattern.trim();
      const key = clean.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        deduped.push(clean);
      }
    }
    next.interfacePatterns = deduped;
  }

  if (payload.transferRateLimitBytesPerSec !== undefined) {
    if (!isValidTransferRateLimit(payload.transferRateLimitBytesPerSec)) {
      return {
        ok: false,
        error:
          'Transfer speed limit must be 0 (unlimited) or a positive integer in bytes per second',
      };
    }
    next.transferRateLimitBytesPerSec = Number(
      payload.transferRateLimitBytesPerSec,
    );
  }

  return { ok: true, settings: next };
}

function evaluateNetworkInterfaces(
  rawInterfaces,
  networkSettings = DEFAULT_NETWORK_SETTINGS,
  options = {},
) {
  const interfaces =
    rawInterfaces && typeof rawInterfaces === 'object' ? rawInterfaces : {};
  const settings = normalizeNetworkSettings(networkSettings);
  const mode = settings.interfaceFilterMode;
  const patterns = settings.interfacePatterns;
  const hasActiveFilter =
    (mode === 'allowlist' || mode === 'blocklist') && patterns.length > 0;
  const validIps = [];

  for (const name of Object.keys(interfaces)) {
    const entries = interfaces[name];
    if (!Array.isArray(entries)) continue;
    const lowerName = name.toLowerCase();
    const isVpn =
      /(^utun\d*$|^tun\d*$|^tap\d*$|^wg\d*$|tailscale|zerotier|wireguard|openvpn|nordlynx|mullvad|cloudflare|anyconnect|cisco|vpn|^ppp\d*$)/i.test(
        lowerName,
      );
    const isVirtual =
      isVpn ||
      /vethernet|virtual|vmnet|wsl|docker|loopback|awdl|llw|anpi|^gif|^stf/i.test(
        lowerName,
      ) ||
      (lowerName.startsWith('bridge') && lowerName !== 'bridge100');

    for (const iface of entries) {
      if (!iface || iface.family !== 'IPv4' || iface.internal) continue;
      if (
        typeof iface.address !== 'string' ||
        iface.address.startsWith('169.254.')
      )
        continue;

      const isWifi = /^(en0|wl|wi-fi|wireless)/i.test(lowerName);
      const isBridgeHotspot = lowerName === 'bridge100';
      const isHotspotSubnet =
        /^(172\.20\.10\.|192\.168\.43\.|192\.168\.42\.|192\.168\.137\.)/.test(
          iface.address,
        );
      const isHotspot = isBridgeHotspot || isHotspotSubnet;
      const isEthernet =
        !isWifi &&
        !isBridgeHotspot &&
        /^(en\d+|eth|ethernet|local area connection|usb|rndis)/i.test(
          lowerName,
        );
      const isPrivateLan =
        /^(192\.168\.|10\.|172\.(1[6-9]|2[0-9]|3[01])\.)/.test(iface.address);

      let score = 0;
      if (!isVirtual) {
        if (lowerName === 'en0' || isWifi) score = 100;
        else if (isHotspot) score = 90;
        else if (isEthernet) score = 80;
        else if (isPrivateLan) score = 60;
        else score = 40;
      }

      const candidate = {
        interface: name,
        address: iface.address,
        isWifi,
        isEthernet,
        isHotspot,
        isVirtual,
        isVpn,
        ignored: false,
        score,
      };

      if (hasActiveFilter) {
        const matched = matchesAnyInterfacePattern(candidate, patterns);
        candidate.ignored = mode === 'blocklist' ? matched : !matched;
      }

      validIps.push(candidate);
    }
  }

  validIps.sort((a, b) => b.score - a.score);

  const activeIps = validIps.filter((entry) => !entry.ignored);
  const allIgnored = validIps.length > 0 && activeIps.length === 0;

  let preferredIp;
  if (activeIps.length > 0) {
    preferredIp =
      activeIps.find((x) => !x.isVirtual)?.address ||
      activeIps[0]?.address ||
      'localhost';
  } else {
    // Guardrail: never leave primaryIp empty when filter excludes every detected adapter
    preferredIp =
      validIps.find((x) => !x.isVirtual)?.address ||
      validIps[0]?.address ||
      'localhost';
  }

  if (options && options.demoIp) {
    preferredIp = options.demoIp;
  }

  return {
    primaryIp: preferredIp,
    allIps: validIps.map(({ score: _score, ...rest }) => rest),
    allIgnored,
  };
}

function resolveStartupNetworkConfig(
  env = process.env,
  persistedSettings = DEFAULT_NETWORK_SETTINGS,
) {
  const persisted = normalizeNetworkSettings(persistedSettings);
  const envHttpPortRaw =
    env && env.PORT !== undefined ? String(env.PORT).trim() : '';
  const envHttpsPortRaw =
    env && env.HTTPS_PORT !== undefined ? String(env.HTTPS_PORT).trim() : '';
  const envDisableHttpsRaw =
    env && env.DISABLE_HTTPS !== undefined
      ? String(env.DISABLE_HTTPS).trim()
      : '';

  const envHttpPortSet = envHttpPortRaw !== '';
  const envHttpsPortSet = envHttpsPortRaw !== '';
  const envDisableHttpsSet = envDisableHttpsRaw !== '';

  const httpPort = envHttpPortSet ? Number(envHttpPortRaw) : persisted.httpPort;
  const httpsEnabled = envDisableHttpsSet
    ? envDisableHttpsRaw !== '1'
    : persisted.httpsEnabled;

  let httpsPort;
  if (envHttpsPortSet) {
    httpsPort = Number(envHttpsPortRaw);
  } else if (envHttpPortSet && persisted.httpsPort === httpPort) {
    httpsPort = Number(httpPort) + 393;
  } else {
    httpsPort = persisted.httpsPort;
  }

  return {
    httpPort: Number.isFinite(httpPort)
      ? httpPort
      : DEFAULT_NETWORK_SETTINGS.httpPort,
    httpsEnabled: Boolean(httpsEnabled),
    httpsPort: Number.isFinite(httpsPort)
      ? httpsPort
      : DEFAULT_NETWORK_SETTINGS.httpsPort,
  };
}

function isRestartRequired(savedSettings, activeRuntime) {
  const saved = normalizeNetworkSettings(savedSettings);
  const activeHttp = Number(activeRuntime?.httpPort);
  const activeHttpsPort = activeRuntime?.httpsPort
    ? Number(activeRuntime.httpsPort)
    : null;
  const activeHttpsEnabled = Boolean(activeHttpsPort);

  if (Number.isFinite(activeHttp) && saved.httpPort !== activeHttp) {
    return true;
  }
  if (saved.httpsEnabled !== activeHttpsEnabled) {
    return true;
  }
  if (saved.httpsEnabled && saved.httpsPort !== activeHttpsPort) {
    return true;
  }
  return false;
}

module.exports = {
  DEFAULT_NETWORK_SETTINGS,
  MAX_TRANSFER_RATE_LIMIT_BYTES_PER_SEC,
  isValidPort,
  isValidInterfacePattern,
  isValidTransferRateLimit,
  matchWildcard,
  normalizeNetworkSettings,
  validateNetworkSettingsPayload,
  evaluateNetworkInterfaces,
  resolveStartupNetworkConfig,
  isRestartRequired,
};
