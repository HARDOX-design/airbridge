const crypto = require('crypto');
const os = require('os');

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

// Periodically prune expired PIN lockouts to prevent unbounded memory growth
setInterval(() => {
  const now = Date.now();
  for (const [ip, record] of pinLockouts.entries()) {
    if (record.lockedUntil && record.lockedUntil <= now) {
      pinLockouts.delete(ip);
    }
  }
}, 5 * 60 * 1000).unref?.();

function registerActiveDeviceIp(deviceId, ip) {
  if (!deviceId || !ip) return;
  const cleanId = String(deviceId).trim();
  const cleanIp = String(ip).trim().toLowerCase().replace(/^::ffff:/, '');
  if (!cleanId || !cleanIp) return;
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
}

function unregisterActiveDeviceIp(deviceId, ip) {
  if (!deviceId || !ip) return;
  const cleanId = String(deviceId).trim();
  const cleanIp = String(ip).trim().toLowerCase().replace(/^::ffff:/, '');
  const ips = activeDeviceIps.get(cleanId);
  if (ips) {
    ips.delete(cleanIp);
    if (ips.size === 0) {
      activeDeviceIps.delete(cleanId);
    }
  }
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
  return crypto.timingSafeEqual(Buffer.from(cleanCandidate, 'utf8'), Buffer.from(cleanExpected, 'utf8'));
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
  remote = String(remote || '').trim().toLowerCase();
  return remote.replace(/^::ffff:/, '');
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

  if (typeof token === 'string' &&
      token.length === BOOT_HOST_SECRET.length &&
      crypto.timingSafeEqual(Buffer.from(token, 'utf8'), Buffer.from(BOOT_HOST_SECRET, 'utf8'))) {
    return true;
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

/**
 * Strict CORS origin validator
 */
function createCorsOriginValidator(serverPort) {
  return function validateOrigin(origin, callback) {
    if (!origin) {
      return callback(null, true);
    }

    try {
      const parsed = new URL(origin);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return callback(new Error('Origin protocol not allowed'), false);
      }

      const host = parsed.hostname.toLowerCase();
      const hostAddresses = getHostAddresses();
      const osHostname = os.hostname().toLowerCase();
      const cleanOsHost = osHostname.replace(/\.local$/, '');
      const isOwnMdnsHost = host === osHostname || host === `${cleanOsHost}.local`;

      if (hostAddresses.has(host) || host === 'localhost' || isOwnMdnsHost) {
        return callback(null, true);
      }

      return callback(new Error('CORS rejected: untrusted external origin'), false);
    } catch (e) {
      return callback(new Error('Invalid Origin header'), false);
    }
  };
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
    iat: Date.now(),
    exp: Date.now() + 24 * 60 * 60 * 1000,
  };
  return signSessionToken(payload);
}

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
  if (session && session.deviceId) {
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
  let sessionDeviceId = null;

  // Verify cryptographic session token
  const verifiedSession = extractVerifiedSession(req);
  if (verifiedSession && typeof verifiedSession === 'object') {
    isPinAuthed = true;
    sessionDeviceId = verifiedSession.deviceId || null;
  }

  // Check direct PIN fallback
  if (!isPinAuthed) {
    const rawPin = (req.headers['x-airbridge-pin'] || req.query.pin || (req.body && req.body.pin) || '');
    const clientPin = typeof rawPin === 'string' ? rawPin.trim() : String(rawPin).trim();
    if (verifyPinTimingSafe(clientPin, state.officeSecurity.pin)) {
      isPinAuthed = true;
    }
  }

  if (!isPinAuthed) {
    return false;
  }

  // If host requires explicit approval for non-host peers:
  if (state.officeSecurity.requireApproval) {
    const devId = getClientDeviceId(req) || sessionDeviceId;
    if (!devId) return false;
    const approvedList = Array.isArray(state.approvedDevices) ? state.approvedDevices : [];
    if (!approvedList.includes(devId)) {
      return false;
    }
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

module.exports = {
  BOOT_HOST_SECRET,
  SESSION_SECRET,
  getNormalizedRemoteAddress,
  isLoopbackAddress,
  isHostAddress,
  isHostRequest,
  getHostAddresses,
  createCorsOriginValidator,
  parseCookies,
  getCookie,
  signSessionToken,
  verifySessionToken,
  issueSession,
  recordFailedPinAttempt,
  resetPinAttempts,
  getPinLockoutInfo,
  verifyPinTimingSafe,
  registerActiveDeviceIp,
  unregisterActiveDeviceIp,
  getClientDeviceId,
  isAuthorizedRequest,
  createRequireOfficeAuth,
};
