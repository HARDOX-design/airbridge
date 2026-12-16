const crypto = require('crypto');
const os = require('os');
const { normalizeTargetedFileKey } = require('../lib/stateStore');

// Per-boot cryptographically secure random secret for host-only endpoints
const BOOT_HOST_SECRET = crypto.randomBytes(32).toString('hex');

// Per-boot secret for signing session cookies / bearer tokens
const SESSION_SECRET = crypto.randomBytes(32).toString('hex');

// Progressive lockout map for PIN attempts: ip -> { failedAttempts: number, lockedUntil: number }
const pinLockouts = new Map();

// Active WebSocket device-id -> Set of IPs registry to detect header spoofing
const activeDeviceIps = new Map();
// Persistent-per-boot device-id -> Set of IPs registry so offline device IDs cannot be spoofed
const knownDeviceIps = new Map();
// Approval belongs to the signed browser session that requested it, not a public device ID.
const approvedSessions = new Map();
let authVersion = 0;
function rotateSessions() { authVersion++; approvedSessions.clear(); }

// Periodically prune expired PIN lockouts to prevent unbounded memory growth
setInterval(() => {
  const now = Date.now();
  for (const [ip, record] of pinLockouts.entries()) {
    if (record.lockedUntil && record.lockedUntil <= now) {
      pinLockouts.delete(ip);
    }
  }
}, 5 * 60 * 1000).unref?.();

function normalizeIpAddress(ip) {
  if (!ip) return '';
  return String(ip).trim().toLowerCase().replace(/^::ffff:/, '');
}

function isDeviceIdBoundToOtherIp(deviceId, ip) {
  if (!deviceId || !ip) return false;
  const cleanId = String(deviceId).trim();
  const cleanIp = normalizeIpAddress(ip);
  if (!cleanId || !cleanIp) return false;

  const activeIps = activeDeviceIps.get(cleanId);
  if (activeIps && activeIps.size > 0 && !activeIps.has(cleanIp)) {
    return true;
  }
  const knownIps = knownDeviceIps.get(cleanId);
  if (knownIps && knownIps.size > 0 && !knownIps.has(cleanIp)) {
    return true;
  }
  return false;
}

function registerActiveDeviceIp(deviceId, ip, options = {}) {
  if (!deviceId || !ip) return false;
  const cleanId = String(deviceId).trim();
  const cleanIp = normalizeIpAddress(ip);
  if (!cleanId || !cleanIp) return false;

  const allowOverride = Boolean(options && options.allowHostOverride);
  if (!allowOverride && isDeviceIdBoundToOtherIp(cleanId, cleanIp)) {
    return false;
  }

  let ips = activeDeviceIps.get(cleanId);
  if (!ips) {
    ips = new Set();
    activeDeviceIps.set(cleanId, ips);
  }
  ips.add(cleanIp);

  let known = knownDeviceIps.get(cleanId);
  if (!known) {
    if (knownDeviceIps.size >= 1000) {
      const oldestKey = knownDeviceIps.keys().next().value;
      knownDeviceIps.delete(oldestKey);
    }
    known = new Set();
    knownDeviceIps.set(cleanId, known);
  }
  known.add(cleanIp);
  return true;
}

function unregisterActiveDeviceIp(deviceId, ip) {
  if (!deviceId || !ip) return;
  const cleanId = String(deviceId).trim();
  const cleanIp = normalizeIpAddress(ip);
  const ips = activeDeviceIps.get(cleanId);
  if (ips) {
    ips.delete(cleanIp);
    if (ips.size === 0) {
      activeDeviceIps.delete(cleanId);
    }
  }
}

/**
 * Generates a cryptographically secure 4-digit Room PIN (1000-9999)
 */
function generateRoomPin() {
  return String(crypto.randomInt(1000, 10000));
}

/**
 * Constant-time PIN comparator preventing timing side-channels
 */
function verifyPinTimingSafe(candidatePin, expectedPin) {
  if (typeof expectedPin !== 'string' || expectedPin.length === 0) return false;
  if (typeof candidatePin !== 'string') return false;
  const cleanCandidate = candidatePin.trim();
  const cleanExpected = expectedPin.trim();
  if (!cleanCandidate || !cleanExpected || cleanCandidate.length !== cleanExpected.length) {
    return false;
  }
  const candidate = Buffer.from(cleanCandidate, 'utf8');
  const expected = Buffer.from(cleanExpected, 'utf8');
  return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
}

/**
 * Normalizes remote address to clean IP string
 */
function getNormalizedRemoteAddress(req) {
  let remote = '';
  if (req.socket && req.socket.remoteAddress) {
    remote = req.socket.remoteAddress;
  } else if (req.connection && req.connection.remoteAddress) {
    remote = req.connection.remoteAddress;
  }
  return normalizeIpAddress(remote);
}

/**
 * Checks if socket connection is strictly from loopback.
 * Loopback IPs: 127.0.0.1, ::1
 */
function isLoopbackAddress(ip) {
  const clean = (ip || '').toLowerCase().replace(/^::ffff:/, '');
  return clean === '127.0.0.1' || clean === '::1';
}

/**
 * Checks if an IP is one of the host's own local interfaces (loopback or local LAN interface)
 */
function isHostAddress(ip) {
  if (!ip) return false;
  if (isLoopbackAddress(ip)) return true;
  const clean = ip.toLowerCase().replace(/^::ffff:/, '');
  const hostIps = getHostAddresses();
  return hostIps.has(clean);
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

  const token = (req.headers && req.headers['x-airbridge-host-token']) ||
    (req.query && req.query.hostToken);

  if (typeof token === 'string') {
    const tokenBuf = Buffer.from(token, 'utf8');
    const secretBuf = Buffer.from(BOOT_HOST_SECRET, 'utf8');
    if (tokenBuf.length === secretBuf.length && crypto.timingSafeEqual(tokenBuf, secretBuf)) {
      return true;
    }
  }

  if (requireToken) {
    return false;
  }

  const remoteIp = getNormalizedRemoteAddress(req);
  return isHostAddress(remoteIp);
}

// Short-TTL cache for local network interface IPs to avoid synchronous kernel syscalls on every chunk request
let cachedHostIps = null;
let cachedHostIpsAt = 0;
const HOST_IPS_CACHE_TTL_MS = 3000;

/**
 * Helper to get all bound server host IPs and ports for CORS origin verification
 */
function getHostAddresses() {
  const now = Date.now();
  if (cachedHostIps && (now - cachedHostIpsAt) < HOST_IPS_CACHE_TTL_MS) {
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
  } catch (_) {}
  cachedHostIps = ips;
  cachedHostIpsAt = now;
  return ips;
}

// The Web Store assigns an ID to the keyless upload. The installer sets it
// in the local server's launch agent environment.
const configuredExtensionId = process.env.AIRBRIDGE_EXTENSION_ID;
const AIRBRIDGE_EXTENSION_ORIGIN = `chrome-extension://${
  /^[a-p]{32}$/.test(configuredExtensionId || '')
    ? configuredExtensionId : 'mmcdohjcjbkehiabglfbjoppdlclnndc'
}`;

function normalizePort(port) {
  if (port === null || port === undefined || port === '') return null;
  const num = Number(port);
  if (!Number.isInteger(num) || num < 1 || num > 65535) return null;
  return String(num);
}

const DEFAULT_HTTP_PORT = normalizePort(process.env.PORT || 5050) || '5050';
const DEFAULT_HTTPS_PORT = process.env.DISABLE_HTTPS === '1'
  ? null
  : normalizePort(process.env.HTTPS_PORT || (Number(DEFAULT_HTTP_PORT) + 393));

const allowedOriginPorts = {
  httpPort: DEFAULT_HTTP_PORT,
  httpsPort: DEFAULT_HTTPS_PORT,
};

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

function isAllowedBrowserOrigin(req, ports = null) {
  const origin = req && req.headers ? req.headers.origin : null;
  if (!origin) return true;
  if (origin === AIRBRIDGE_EXTENSION_ORIGIN) {
    return isLoopbackAddress(getNormalizedRemoteAddress(req));
  }

  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;

    const effectivePort = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
    const httpPort = normalizePort(
      ports && ports.httpPort !== undefined ? ports.httpPort : allowedOriginPorts.httpPort
    );
    const httpsPort = normalizePort(
      ports && ports.httpsPort !== undefined ? ports.httpsPort : allowedOriginPorts.httpsPort
    );
    const expectedPort = parsed.protocol === 'https:' ? httpsPort : httpPort;
    if (!expectedPort || effectivePort !== expectedPort) {
      return false;
    }

    const host = parsed.hostname.toLowerCase();
    const osHostname = os.hostname().toLowerCase();
    const cleanOsHost = osHostname.replace(/\.local$/, '');
    return getHostAddresses().has(host) || host === osHostname || host === `${cleanOsHost}.local`;
  } catch {
    return false;
  }
}

/**
 * Parses cookies from header string into a safe Map (immune to property injection)
 */
function parseCookies(header) {
  const map = new Map();
  if (!header || typeof header !== 'string') return map;
  header.split(';').forEach((cookie) => {
    const parts = cookie.split('=');
    const name = parts[0]?.trim();
    if (name) {
      const val = parts.slice(1).join('=').trim();
      try {
        map.set(name, decodeURIComponent(val));
      } catch (_) {
        map.set(name, val);
      }
    }
  });
  return map;
}

/**
 * Extracts a single cookie by name without object allocation or property access
 */
function getCookie(header, targetName) {
  if (typeof header !== 'string' || !targetName) return null;
  const pairs = header.split(';');
  for (let i = 0; i < pairs.length; i++) {
    const pair = pairs[i].trim();
    const eqIdx = pair.indexOf('=');
    if (eqIdx !== -1) {
      const name = pair.slice(0, eqIdx).trim();
      if (name === targetName) {
        const val = pair.slice(eqIdx + 1).trim();
        try {
          return decodeURIComponent(val);
        } catch (_) {
          return val;
        }
      }
    }
  }
  return null;
}

/**
 * Generates HMAC signature for session token
 */
function signSessionToken(payload) {
  const raw = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(raw).digest('base64url');
  return `${raw}.${sig}`;
}

/**
 * Verifies signed session token
 */
function verifySessionToken(token) {
  if (!token || typeof token !== 'string') return null;
  try {
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [raw, sig] = parts;
    if (!raw || !sig) return null;

    const expected = crypto.createHmac('sha256', SESSION_SECRET).update(raw).digest('base64url');
    const sigBuf = Buffer.from(sig, 'utf8');
    const expectedBuf = Buffer.from(expected, 'utf8');

    if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
      return null;
    }

    const payload = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (!payload || typeof payload !== 'object') return null;
    if (typeof payload.exp === 'number' && Date.now() > payload.exp) {
      return null;
    }
    return payload;
  } catch (_) {
    return null;
  }
}

/**
 * Issues a session token (valid for 24 hours)
 */
function issueSession(ip, deviceId = null) {
  const payload = {
    sub: 'office_user',
    ip,
    deviceId: deviceId || null,
    sessionId: crypto.randomBytes(32).toString('hex'),
    authVersion,
    iat: Date.now(),
    exp: Date.now() + 24 * 60 * 60 * 1000,
  };
  return signSessionToken(payload);
}

function setSessionApproval(deviceId, sessionId, approved) {
  if (!approved || !sessionId) approvedSessions.delete(deviceId);
  else approvedSessions.set(deviceId, sessionId);
}

function isSessionApproved(session, state) {
  return Boolean(session?.deviceId && session.sessionId &&
    approvedSessions.get(session.deviceId) === session.sessionId &&
    Array.isArray(state.approvedDevices) && state.approvedDevices.includes(session.deviceId));
}

function isCurrentSession(session) { return Boolean(session && session.authVersion === authVersion); }

/**
 * Records a failed PIN attempt with progressive lockout
 */
function recordFailedPinAttempt(ip) {
  const now = Date.now();
  const current = pinLockouts.get(ip) || { failedAttempts: 0, lockedUntil: 0 };
  current.failedAttempts += 1;

  if (current.failedAttempts >= 5) {
    current.lockedUntil = now + 15 * 60 * 1000;
  }
  pinLockouts.set(ip, current);
  return current;
}

/**
 * Resets failed attempts upon successful authentication
 */
function resetPinAttempts(ip) {
  pinLockouts.delete(ip);
}

/**
 * Checks if an IP is currently locked out
 */
function getPinLockoutInfo(ip) {
  const record = pinLockouts.get(ip);
  if (!record) return { locked: false, remainingAttempts: 5 };
  const now = Date.now();
  if (record.lockedUntil > now) {
    const waitSeconds = Math.ceil((record.lockedUntil - now) / 1000);
    return { locked: true, waitSeconds, remainingAttempts: 0 };
  }
  if (record.lockedUntil && record.lockedUntil <= now) {
    pinLockouts.delete(ip);
    return { locked: false, remainingAttempts: 5 };
  }
  return { locked: false, remainingAttempts: Math.max(0, 5 - record.failedAttempts) };
}

/**
 * Extracts and cryptographically verifies session token from cookie or authorization header
 */
function extractVerifiedSession(req) {
  if (!req || !req.headers) return null;

  // 1. From signed session cookie
  const cookieSession = verifySessionToken(getCookie(req.headers.cookie, 'airbridge_session'));
  if (cookieSession) return cookieSession;

  // 2. From Bearer authorization header
  const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
  const token = authHeader.replace(/^Bearer\s+/i, '').trim();
  const bearerSession = verifySessionToken(token);
  if (bearerSession) return bearerSession;

  return null;
}

/**
 * Extracts requesting client device ID from verified session or non-spoofed device headers
 */
function getClientDeviceId(req) {
  const session = extractVerifiedSession(req);
  if (isCurrentSession(session) && session.deviceId) {
    return String(session.deviceId).trim();
  }

  let devId = null;
  if (req.headers && req.headers['x-airbridge-device-id']) {
    devId = req.headers['x-airbridge-device-id'];
  } else if (req.query && req.query.deviceId) {
    devId = req.query.deviceId;
  } else if (req.body && req.body.deviceId) {
    devId = req.body.deviceId;
  }
  if (!devId) return null;

  const cleanId = String(devId).trim();
  if (!cleanId) return null;

  // Guard against device ID spoofing from another LAN IP when deviceId is actively held or previously bound elsewhere
  if (!isHostRequest(req)) {
    const remoteIp = getNormalizedRemoteAddress(req);
    const boundIps = activeDeviceIps.get(cleanId);
    if (boundIps && boundIps.size > 0 && remoteIp && !boundIps.has(remoteIp)) {
      return null;
    }
    const knownIps = knownDeviceIps.get(cleanId);
    if (knownIps && knownIps.size > 0 && remoteIp && !knownIps.has(remoteIp)) {
      return null;
    }
  }

  return cleanId;
}

/**
 * Office security request authorization validator:
 * 1. Host machine (loopback) is ALWAYS authorized.
 * 2. If office security is disabled, authorized.
 * 3. If office security is enabled:
 *    - Must pass PIN or valid session cookie/token.
 *    - AND if `requireApproval` is enabled: non-host deviceId must be in `state.approvedDevices`.
 */
function isAuthorizedRequest(req, state) {
  // If simulated peer flag is set (for testing), do not bypass as host
  const isSimulatedPeer = Boolean(req.headers && req.headers['x-airbridge-simulated-peer']);
  const isHost = isHostRequest(req) && !isSimulatedPeer;

  // Loopback host machine is always authorized
  if (isHost) {
    return true;
  }

  if (!state.officeSecurity || !state.officeSecurity.enabled) {
    return true;
  }

  let isPinAuthed = false;
  // Verify cryptographic session token
  const verifiedSession = extractVerifiedSession(req);
  if (isCurrentSession(verifiedSession)) {
    isPinAuthed = true;
  }

  // Check direct PIN fallback
  if (!isPinAuthed) {
    const rawPin = (req.headers['x-airbridge-pin'] || req.query.pin || (req.body && req.body.pin) || '');
    const clientPin = typeof rawPin === 'string' ? rawPin.trim() : String(rawPin).trim();
    const ip = getNormalizedRemoteAddress(req);
    if (getPinLockoutInfo(ip).locked) return false;

    // Always compare the supplied value, including an empty PIN. Keeping the
    // comparison outside a user-controlled presence check avoids treating the
    // presence of input as an authorization guard.
    const pinMatches = verifyPinTimingSafe(clientPin, state.officeSecurity.pin);
    if (pinMatches) {
      resetPinAttempts(ip);
      isPinAuthed = true;
    } else if (clientPin.length > 0) {
      recordFailedPinAttempt(ip);
    }
  }

  if (!isPinAuthed) {
    return false;
  }

  // If host requires explicit approval for non-host peers:
  if (state.officeSecurity.requireApproval) {
    if (!isCurrentSession(verifiedSession) || !isSessionApproved(verifiedSession, state)) return false;
  }

  return true;
}

/**
 * Middleware enforcing Office Security
 */
function createRequireOfficeAuth(getState) {
  return function requireOfficeAuth(req, res, next) {
    const state = typeof getState === 'function' ? getState() : getState;
    if (isAuthorizedRequest(req, state)) {
      return next();
    }

    const devId = getClientDeviceId(req);
    const isPendingApproval = state.officeSecurity?.requireApproval &&
      state.officeSecurity?.enabled &&
      !isHostRequest(req) &&
      (!devId || !(state.approvedDevices || []).includes(devId));

    return res.status(401).json({
      error: isPendingApproval ? 'Waiting for host approval' : 'Office Space is protected by Room PIN',
      officeSecurity: true,
      requiresPin: !isPendingApproval,
      requiresApproval: isPendingApproval,
    });
  };
}

/**
 * Checks whether the requesting client is allowed to access or modify a file.
 * Host is ALWAYS allowed (unless simulating a peer).
 * If file is targeted, enforces expiration, recipient whitelist, and download limits.
 */
function isClientPermittedForFile(req, stateStore, fileKey, hasActiveDownloadGrant = null) {
  const isSimulatedPeer = Boolean(req.headers && req.headers['x-airbridge-simulated-peer']);
  if (isHostRequest(req) && !isSimulatedPeer) {
    return { permitted: true };
  }

  const resolvedKey = normalizeTargetedFileKey(fileKey);
  const targetInfo = (resolvedKey && stateStore && stateStore.getTargetedFile)
    ? stateStore.getTargetedFile(resolvedKey)
    : null;

  if (!targetInfo) {
    // Normal untargeted file: accessible to anyone authorized in room
    return { permitted: true };
  }

  const clientDevId = getClientDeviceId(req);

  // Check expiration
  if (targetInfo.expiresAt && Date.now() > targetInfo.expiresAt) {
    return { permitted: false, reason: 'File link has expired' };
  }

  // Check recipient whitelist BEFORE exposing download limit
  if (Array.isArray(targetInfo.recipientIds) && targetInfo.recipientIds.length > 0) {
    if (!clientDevId || !targetInfo.recipientIds.includes(clientDevId)) {
      return { permitted: false, reason: 'This file is targeted to specific recipients only' };
    }
  }

  // Check max download limit (allow active multi-range transfer grant)
  if (targetInfo.maxDownloads && targetInfo.downloadCount >= targetInfo.maxDownloads) {
    if (!(typeof hasActiveDownloadGrant === 'function' && hasActiveDownloadGrant(req, resolvedKey))) {
      return { permitted: false, reason: 'File download limit reached' };
    }
  }

  return { permitted: true, targetInfo, targetKey: resolvedKey };
}

module.exports = {
  BOOT_HOST_SECRET,
  SESSION_SECRET,
  getNormalizedRemoteAddress,
  isLoopbackAddress,
  isHostAddress,
  isHostRequest,
  getHostAddresses,
  AIRBRIDGE_EXTENSION_ORIGIN,
  setAllowedOriginPorts,
  getAllowedOriginPorts,
  isAllowedBrowserOrigin,
  parseCookies,
  getCookie,
  signSessionToken,
  verifySessionToken,
  issueSession,
  extractVerifiedSession,
  setSessionApproval,
  isSessionApproved,
  isCurrentSession,
  rotateSessions,
  recordFailedPinAttempt,
  resetPinAttempts,
  getPinLockoutInfo,
  generateRoomPin,
  verifyPinTimingSafe,
  isDeviceIdBoundToOtherIp,
  registerActiveDeviceIp,
  unregisterActiveDeviceIp,
  getClientDeviceId,
  isAuthorizedRequest,
  isClientPermittedForFile,
  createRequireOfficeAuth,
};
