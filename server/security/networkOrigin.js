const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const { BOOT_HOST_SECRET, getCookie } = require('./session');
const { sanitizeMdnsLabel } = require('../lib/mdnsResponder');

const HOST_TOKEN_COOKIE = 'airbridge_host';

function normalizeIpAddress(ip) {
  if (!ip) return '';
  return String(ip)
    .trim()
    .toLowerCase()
    .replace(/^::ffff:/, '');
}

/**
 * Normalizes remote address to clean IP string.
 */
function getNormalizedRemoteAddress(req) {
  let remote = '';
  if (req.socket && req.socket.remoteAddress) {
    remote = req.socket.remoteAddress;
  }
  return normalizeIpAddress(remote);
}

/**
 * Checks if socket connection is strictly from loopback (127.0.0.1, ::1).
 */
function isLoopbackAddress(ip) {
  const clean = (ip || '').toLowerCase().replace(/^::ffff:/, '');
  return clean === '127.0.0.1' || clean === '::1';
}

// Short-TTL cache for local network interface IPs to avoid synchronous kernel syscalls on every chunk request
let cachedHostIps = null;
let cachedHostIpsAt = 0;
const HOST_IPS_CACHE_TTL_MS = 3000;

/**
 * Returns bound server host IPs and loopback names for host/CORS origin verification.
 */
function getHostAddresses() {
  const now = Date.now();
  if (cachedHostIps && now - cachedHostIpsAt < HOST_IPS_CACHE_TTL_MS) {
    return cachedHostIps;
  }
  const ips = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
  try {
    const interfaces = os.networkInterfaces();
    for (const name of Object.keys(interfaces)) {
      for (const iface of interfaces[name]) {
        if (iface.address) {
          ips.add(iface.address.toLowerCase());
        }
      }
    }
  } catch {}
  cachedHostIps = ips;
  cachedHostIpsAt = now;
  return ips;
}

/**
 * Checks if an IP belongs to one of the host's own local interfaces.
 */
function isHostAddress(ip) {
  if (!ip) return false;
  if (isLoopbackAddress(ip)) return true;
  const clean = ip.toLowerCase().replace(/^::ffff:/, '');
  const hostIps = getHostAddresses();
  if (hostIps.has(clean)) return true;
  return isDockerGatewayAddress(clean);
}

function isRunningInDocker() {
  try {
    fs.accessSync('/.dockerenv');
    return true;
  } catch {
    return false;
  }
}

function isDockerGatewayAddress(ip) {
  if (!isRunningInDocker() || !ip) return false;
  try {
    const interfaces = os.networkInterfaces();
    for (const name of Object.keys(interfaces)) {
      for (const iface of interfaces[name] || []) {
        if (!iface || iface.internal || !iface.address || !iface.netmask) {
          continue;
        }
        if (iface.family !== 'IPv4' && iface.family !== 4) continue;
        const addr = iface.address.split('.').map(Number);
        const mask = iface.netmask.split('.').map(Number);
        const peer = ip.split('.').map(Number);
        if (addr.length !== 4 || mask.length !== 4 || peer.length !== 4) {
          continue;
        }
        const sameSubnet = addr.every(
          (octet, idx) => (octet & mask[idx]) === (peer[idx] & mask[idx]),
        );
        if (!sameSubnet) continue;
        const gateway = addr.map((octet, idx) =>
          idx === 3 ? (octet & mask[idx]) + 1 : octet & mask[idx],
        );
        if (gateway.join('.') === ip) return true;
      }
    }
  } catch {}
  return false;
}

function tokensMatch(candidate, expected) {
  if (typeof candidate !== 'string' || typeof expected !== 'string') {
    return false;
  }
  const tokenBuf = Buffer.from(candidate, 'utf8');
  const secretBuf = Buffer.from(expected, 'utf8');
  return (
    tokenBuf.length === secretBuf.length &&
    crypto.timingSafeEqual(tokenBuf, secretBuf)
  );
}

function requestPathname(req) {
  const raw = (req && (req.originalUrl || req.url)) || '';
  const pathOnly = String(raw).split('?')[0];
  return pathOnly;
}

function allowsQueryHostToken(req) {
  const pathname = requestPathname(req);
  if (
    pathname !== '/api/office/pairing-events' &&
    !pathname.endsWith('/pairing-events')
  ) {
    return false;
  }
  return isLoopbackAddress(getNormalizedRemoteAddress(req));
}

function extractHostToken(req) {
  if (!req) return '';
  const headerToken =
    req.headers && typeof req.headers['x-airbridge-host-token'] === 'string'
      ? req.headers['x-airbridge-host-token']
      : '';
  if (headerToken) return headerToken;
  const cookieToken = getCookie(
    req.headers && req.headers.cookie,
    HOST_TOKEN_COOKIE,
  );
  if (cookieToken) return cookieToken;
  if (
    allowsQueryHostToken(req) &&
    req.query &&
    typeof req.query.hostToken === 'string'
  ) {
    return req.query.hostToken;
  }
  return '';
}

function hasForwardedClientHeaders(req) {
  const headers = (req && req.headers) || {};
  return Boolean(
    headers['x-forwarded-for'] ||
    headers['x-forwarded-host'] ||
    headers['x-real-ip'] ||
    headers.forwarded,
  );
}

function requestHostHeaderIsLocal(req) {
  const rawHost = req && req.headers ? req.headers.host : '';
  if (!rawHost) return true;
  const parsed = parseRequestHostHeader(rawHost);
  if (!parsed) return false;
  return isAllowedLocalHostname(parsed.host, parsed.isIpv6);
}

function setHostTokenCookie(res, token) {
  if (!res || typeof res.cookie !== 'function' || !token) return;
  const secure = Boolean(
    res.req &&
    ((res.req.socket && res.req.socket.encrypted) || res.req.secure === true),
  );
  res.cookie(HOST_TOKEN_COOKIE, token, {
    httpOnly: true,
    sameSite: 'strict',
    secure,
    path: '/',
  });
}

/**
 * Validates whether the request originated from the local host machine.
 */
function isHostRequest(req, requireToken = false) {
  if (req.headers && req.headers['x-airbridge-simulated-peer']) {
    return false;
  }
  if (req.query && req.query.simulatePeer === '1') {
    return false;
  }

  const token = extractHostToken(req);
  if (tokensMatch(token, BOOT_HOST_SECRET)) {
    return true;
  }

  if (requireToken) {
    return false;
  }

  if (hasForwardedClientHeaders(req)) {
    return false;
  }
  if (!requestHostHeaderIsLocal(req)) {
    return false;
  }

  const remoteIp = getNormalizedRemoteAddress(req);
  return isHostAddress(remoteIp);
}

function normalizePort(port) {
  if (port === null || port === undefined || port === '') return null;
  const num = Number(port);
  if (!Number.isInteger(num) || num < 1 || num > 65535) return null;
  return String(num);
}

const DEFAULT_HTTP_PORT = normalizePort(process.env.PORT || 5050) || '5050';
const DEFAULT_HTTPS_PORT =
  process.env.DISABLE_HTTPS === '1'
    ? null
    : normalizePort(process.env.HTTPS_PORT || Number(DEFAULT_HTTP_PORT) + 393);

const allowedOriginPorts = {
  httpPort: DEFAULT_HTTP_PORT,
  httpsPort: DEFAULT_HTTPS_PORT,
};

function parseConfiguredOrigin(raw) {
  if (typeof raw !== 'string') {
    return { ok: false, reason: 'expected a string origin' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, empty: true, reason: 'empty origin' };
  }
  if (trimmed === '*' || trimmed.includes('*')) {
    return {
      ok: false,
      wildcard: true,
      reason: 'wildcard origins are not allowed',
    };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: 'invalid URL syntax' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: 'protocol must be http: or https:' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'credentials are not allowed in origins' };
  }
  if (parsed.pathname !== '/' || parsed.search || parsed.hash) {
    return {
      ok: false,
      reason: 'origin must not contain a path, query string, or hash',
    };
  }
  if (!parsed.hostname || parsed.origin === 'null') {
    return { ok: false, reason: 'missing hostname' };
  }
  const effectivePort =
    parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
  return {
    ok: true,
    value: {
      origin: parsed.origin,
      protocol: parsed.protocol,
      hostname: parsed.hostname.toLowerCase(),
      port: effectivePort,
    },
  };
}

const configuredOrigins = {
  publicUrl: null,
  entries: [],
};

function configureOriginSettings({
  publicUrl = process.env.AIRBRIDGE_PUBLIC_URL,
  allowedOrigins = process.env.AIRBRIDGE_ALLOWED_ORIGINS,
  warn = console.warn,
} = {}) {
  const warnFn = typeof warn === 'function' ? warn : () => {};
  const entries = [];
  const seen = new Set();
  let parsedPublicUrl = null;

  if (typeof publicUrl === 'string' && publicUrl.trim()) {
    const res = parseConfiguredOrigin(publicUrl);
    if (res.ok) {
      parsedPublicUrl = res.value;
      seen.add(res.value.origin);
      entries.push(res.value);
    } else if (!res.empty) {
      warnFn(
        `[Security] Ignoring invalid AIRBRIDGE_PUBLIC_URL "${publicUrl.trim()}": ${res.reason}`,
      );
    }
  }

  if (typeof allowedOrigins === 'string' && allowedOrigins.trim()) {
    for (const part of allowedOrigins.split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const res = parseConfiguredOrigin(trimmed);
      if (res.ok) {
        if (!seen.has(res.value.origin)) {
          seen.add(res.value.origin);
          entries.push(res.value);
        }
      } else if (!res.empty) {
        warnFn(
          `[Security] Ignoring invalid entry in AIRBRIDGE_ALLOWED_ORIGINS "${trimmed}": ${res.reason}`,
        );
      }
    }
  }

  configuredOrigins.publicUrl = parsedPublicUrl;
  configuredOrigins.entries = entries;
  return {
    publicUrl: parsedPublicUrl ? parsedPublicUrl.origin : null,
    allowedOrigins: entries.map((e) => e.origin),
  };
}

configureOriginSettings();

function getPublicUrlInfo() {
  return configuredOrigins.publicUrl
    ? { ...configuredOrigins.publicUrl }
    : null;
}

function getPublicUrl() {
  return configuredOrigins.publicUrl
    ? configuredOrigins.publicUrl.origin
    : null;
}

function getConfiguredAllowedOrigins() {
  return configuredOrigins.entries.map((entry) => entry.origin);
}

function getConfiguredOriginHosts() {
  const hosts = [];
  const seen = new Set();
  for (const entry of configuredOrigins.entries) {
    if (entry.hostname && !seen.has(entry.hostname)) {
      seen.add(entry.hostname);
      hosts.push(entry.hostname);
    }
  }
  return hosts;
}

function setAllowedOriginPorts({ httpPort, httpsPort } = {}) {
  if (httpPort !== undefined) {
    allowedOriginPorts.httpPort = normalizePort(httpPort);
  }
  if (httpsPort !== undefined) {
    allowedOriginPorts.httpsPort = normalizePort(httpsPort);
  }
}

function getAllowedOriginPorts() {
  return { ...allowedOriginPorts };
}

function hasDisallowedHostChars(rawHost) {
  for (let i = 0; i < rawHost.length; i += 1) {
    const code = rawHost.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) {
      return true;
    }
    const ch = rawHost[i];
    if (
      ch === '/' ||
      ch === '\\' ||
      ch === '?' ||
      ch === '#' ||
      ch === '@' ||
      ch === ','
    ) {
      return true;
    }
  }
  return false;
}

function hasDuplicateHostHeader(req) {
  if (!req) return false;
  if (req.headers && Array.isArray(req.headers.host)) {
    return true;
  }
  if (Array.isArray(req.rawHeaders)) {
    let hostCount = 0;
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      if (String(req.rawHeaders[i] || '').toLowerCase() === 'host') {
        hostCount += 1;
        if (hostCount > 1) return true;
      }
    }
  }
  return false;
}

function parseRequestHostHeader(rawHost) {
  if (typeof rawHost !== 'string' || rawHost.length === 0) {
    return null;
  }
  if (hasDisallowedHostChars(rawHost)) {
    return null;
  }

  if (rawHost.startsWith('[')) {
    const closeIdx = rawHost.indexOf(']');
    if (closeIdx <= 1) return null;
    const rawIpv6 = rawHost.slice(1, closeIdx);
    const rest = rawHost.slice(closeIdx + 1);
    let port = null;
    if (rest.length > 0) {
      if (!rest.startsWith(':')) return null;
      const portStr = rest.slice(1);
      if (!/^\d{1,5}$/.test(portStr)) return null;
      const normalizedPort = normalizePort(portStr);
      if (!normalizedPort || normalizedPort !== portStr) return null;
      port = normalizedPort;
    }
    if (!net.isIPv6(rawIpv6)) return null;
    let canonicalBracketed;
    try {
      canonicalBracketed = new URL(
        `http://[${rawIpv6}]/`,
      ).hostname.toLowerCase();
    } catch {
      return null;
    }
    const canonicalIpv6 = canonicalBracketed.slice(1, -1);
    return {
      host: canonicalIpv6,
      bracketedHost: canonicalBracketed,
      port,
      isIpv6: true,
    };
  }

  if (rawHost.includes('[') || rawHost.includes(']')) {
    return null;
  }

  const colonIdx = rawHost.indexOf(':');
  let hostPart = rawHost;
  let port = null;
  if (colonIdx !== -1) {
    if (rawHost.indexOf(':', colonIdx + 1) !== -1) {
      return null;
    }
    hostPart = rawHost.slice(0, colonIdx);
    const portStr = rawHost.slice(colonIdx + 1);
    if (!hostPart || !/^\d{1,5}$/.test(portStr)) {
      return null;
    }
    const normalizedPort = normalizePort(portStr);
    if (!normalizedPort || normalizedPort !== portStr) {
      return null;
    }
    port = normalizedPort;
  }

  let normalizedHost = hostPart.toLowerCase();
  let hadTrailingDot = false;
  if (normalizedHost.endsWith('.')) {
    hadTrailingDot = true;
    normalizedHost = normalizedHost.slice(0, -1);
  }
  if (
    !normalizedHost ||
    normalizedHost.length > 253 ||
    normalizedHost.startsWith('.') ||
    normalizedHost.endsWith('.') ||
    normalizedHost.includes('..')
  ) {
    return null;
  }

  if (net.isIPv4(normalizedHost)) {
    if (hadTrailingDot) return null;
    return {
      host: normalizedHost,
      bracketedHost: normalizedHost,
      port,
      isIpv6: false,
    };
  }

  const labels = normalizedHost.split('.');
  const validDns = labels.every(
    (label) =>
      label.length > 0 &&
      label.length <= 63 &&
      /^[a-z0-9](?:[a-z0-9_-]{0,61}[a-z0-9])?$/.test(label),
  );
  if (!validDns) {
    return null;
  }

  return {
    host: normalizedHost,
    bracketedHost: normalizedHost,
    port,
    isIpv6: false,
  };
}

function isAllowedLocalHostname(host, isIpv6 = false) {
  const hostAddresses = getHostAddresses();
  if (isIpv6) {
    return hostAddresses.has(host) || hostAddresses.has(`[${host}]`);
  }
  if (hostAddresses.has(host)) {
    return true;
  }
  const osHostname = os.hostname().toLowerCase().replace(/\.$/, '');
  const cleanOsHost = osHostname.replace(/\.local$/, '');
  const sanitizedLocalHost = `${sanitizeMdnsLabel(osHostname)}.local`;
  return (
    host === osHostname ||
    host === `${cleanOsHost}.local` ||
    host === sanitizedLocalHost
  );
}

function isAllowedRequestHost(req, ports = null) {
  if (!req || !req.headers || hasDuplicateHostHeader(req)) {
    return false;
  }

  const parsed = parseRequestHostHeader(req.headers.host);
  if (!parsed) {
    return false;
  }

  const isEncrypted = Boolean(req.socket && req.socket.encrypted === true);
  const hasPlainHttpSocket = Boolean(
    req.socket && req.socket.localPort && !isEncrypted,
  );

  for (const allowed of configuredOrigins.entries) {
    const allowedHost = allowed.hostname.toLowerCase().replace(/\.$/, '');
    const hostMatches = parsed.isIpv6
      ? allowedHost === parsed.bracketedHost || allowedHost === parsed.host
      : allowedHost === parsed.host;
    if (!hostMatches) continue;

    if (parsed.port !== null) {
      if (parsed.port === allowed.port) {
        return true;
      }
      continue;
    }

    const allowedDefaultPort = allowed.protocol === 'https:' ? '443' : '80';
    if (isEncrypted) {
      if (allowed.protocol === 'https:' && allowed.port === '443') {
        return true;
      }
    } else if (allowed.port === allowedDefaultPort) {
      return true;
    }
  }

  const httpPort = normalizePort(
    ports && ports.httpPort !== undefined
      ? ports.httpPort
      : allowedOriginPorts.httpPort,
  );
  const httpsPort = normalizePort(
    ports && ports.httpsPort !== undefined
      ? ports.httpsPort
      : allowedOriginPorts.httpsPort,
  );

  let portMatches = false;
  if (isEncrypted) {
    const effectivePort = parsed.port || '443';
    portMatches = Boolean(httpsPort && effectivePort === httpsPort);
  } else if (hasPlainHttpSocket) {
    const effectivePort = parsed.port || '80';
    portMatches = Boolean(httpPort && effectivePort === httpPort);
  } else {
    const matchesHttp = Boolean(httpPort && (parsed.port || '80') === httpPort);
    const matchesHttps = Boolean(
      httpsPort && (parsed.port || '443') === httpsPort,
    );
    portMatches = matchesHttp || matchesHttps;
  }

  if (!portMatches) {
    return false;
  }

  return isAllowedLocalHostname(parsed.host, parsed.isIpv6);
}

function isAllowedBrowserOrigin(req, ports = null) {
  if (req && req.headers && req.headers.host !== undefined) {
    if (!isAllowedRequestHost(req, ports)) {
      return false;
    }
  }

  const origin = req && req.headers ? req.headers.origin : null;
  if (!origin) return true;

  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
      return false;

    const effectivePort =
      parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
    const host = parsed.hostname.toLowerCase();

    for (const allowed of configuredOrigins.entries) {
      if (
        parsed.protocol === allowed.protocol &&
        host === allowed.hostname &&
        effectivePort === allowed.port
      ) {
        return true;
      }
    }

    const httpPort = normalizePort(
      ports && ports.httpPort !== undefined
        ? ports.httpPort
        : allowedOriginPorts.httpPort,
    );
    const httpsPort = normalizePort(
      ports && ports.httpsPort !== undefined
        ? ports.httpsPort
        : allowedOriginPorts.httpsPort,
    );
    const expectedPort = parsed.protocol === 'https:' ? httpsPort : httpPort;
    if (!expectedPort || effectivePort !== expectedPort) {
      return false;
    }

    const normalizedHost = host.replace(/\.$/, '');
    const isIpv6 =
      normalizedHost.startsWith('[') && normalizedHost.endsWith(']');
    return isAllowedLocalHostname(
      isIpv6 ? normalizedHost.slice(1, -1) : normalizedHost,
      isIpv6,
    );
  } catch {
    return false;
  }
}

module.exports = {
  normalizeIpAddress,
  getNormalizedRemoteAddress,
  isLoopbackAddress,
  isHostAddress,
  isHostRequest,
  HOST_TOKEN_COOKIE,
  setHostTokenCookie,
  getHostAddresses,
  parseConfiguredOrigin,
  configureOriginSettings,
  getPublicUrl,
  getPublicUrlInfo,
  getConfiguredAllowedOrigins,
  getConfiguredOriginHosts,
  setAllowedOriginPorts,
  getAllowedOriginPorts,
  isAllowedRequestHost,
  isAllowedBrowserOrigin,
};
