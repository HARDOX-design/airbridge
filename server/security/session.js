const crypto = require('crypto');
const path = require('path');

// Per-boot cryptographically secure random secrets for host-only routes and signed sessions
const BOOT_HOST_SECRET = crypto.randomBytes(32).toString('hex');
const SESSION_SECRET = crypto.randomBytes(32).toString('hex');
// Persistent HMAC key for signed device identity tokens (initialized from StateStore on boot)
let deviceIdentitySecret = crypto.randomBytes(32).toString('hex');

const DEVICE_TOKEN_COOKIE = 'airbridge_device';
const DEVICE_TOKEN_TTL_MS = 365 * 24 * 60 * 60 * 1000;

// Per-request memoization caches keyed by req object so HMAC verification runs at most once per HTTP request.
const verifiedSessionCache = new WeakMap();
const verifiedDeviceTokenCache = new WeakMap();
let sessionStateVersion = 0;

function getSessionStateVersion() {
  return sessionStateVersion;
}

function setDeviceIdentitySecret(secret) {
  if (typeof secret === 'string' && /^[0-9a-f]{64}$/i.test(secret)) {
    deviceIdentitySecret = secret;
    sessionStateVersion++;
  }
}

function generateDeviceId() {
  return `dev_${crypto.randomBytes(12).toString('hex')}`;
}

const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

// Approval belongs to the signed browser session that requested it, not a public device ID.
const approvedSessions = new Map();
// Tracks consumed single-use QR join tickets by jti -> expiration timestamp.
const consumedTickets = new Map();
// Tracks active single-use 6-digit pairing codes: id -> { code, authVersion, createdAt, expiresAt }.
const activePairingCodes = new Map();
const MAX_ACTIVE_PAIRING_CODES = 16;
const DEFAULT_PAIRING_CODE_TTL_MS = 5 * 60 * 1000;
// Tracks per-device session revocation timestamps: deviceId -> revokedAtMs.
const revokedDevices = new Map();
let authVersion = 0;

function normalizeDeviceId(deviceId) {
  if (typeof deviceId !== 'string') return '';
  return deviceId.trim();
}

function getIssuedAtForDevice(deviceId) {
  const now = Date.now();
  const cleanId = normalizeDeviceId(deviceId);
  if (!cleanId) return now;
  const revokedAt = revokedDevices.get(cleanId);
  return typeof revokedAt === 'number' ? Math.max(now, revokedAt + 1) : now;
}

function revokeDeviceSessions(deviceId) {
  const cleanId = normalizeDeviceId(deviceId);
  if (!cleanId) return;
  const now = Date.now();
  for (const [id, revokedAt] of revokedDevices.entries()) {
    if (now - revokedAt > SESSION_TTL_MS) {
      revokedDevices.delete(id);
    }
  }
  const prev = revokedDevices.get(cleanId);
  revokedDevices.set(
    cleanId,
    typeof prev === 'number' ? Math.max(now, prev + 1) : now,
  );
  sessionStateVersion++;
}

function rotateSessions() {
  authVersion++;
  sessionStateVersion++;
  approvedSessions.clear();
  consumedTickets.clear();
  activePairingCodes.clear();
  revokedDevices.clear();
}

/**
 * Generates a cryptographically secure 6-digit Room PIN (100000-999999).
 */
function generateRoomPin() {
  return String(crypto.randomInt(100000, 1000000));
}

/**
 * Constant-time PIN comparator preventing timing side-channels.
 */
function verifyPinTimingSafe(candidatePin, expectedPin) {
  if (typeof expectedPin !== 'string' || expectedPin.length === 0) return false;
  if (typeof candidatePin !== 'string') return false;
  const cleanCandidate = candidatePin.trim();
  const cleanExpected = expectedPin.trim();
  if (
    !cleanCandidate ||
    !cleanExpected ||
    cleanCandidate.length !== cleanExpected.length
  ) {
    return false;
  }
  const candidate = Buffer.from(cleanCandidate, 'utf8');
  const expected = Buffer.from(cleanExpected, 'utf8');
  return (
    candidate.length === expected.length &&
    crypto.timingSafeEqual(candidate, expected)
  );
}

/**
 * Parses cookies from header string into a safe Map (immune to property injection).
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
      } catch {
        map.set(name, val);
      }
    }
  });
  return map;
}

/**
 * Extracts a single cookie by name without object allocation or property access.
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
        } catch {
          return val;
        }
      }
    }
  }
  return null;
}

/**
 * Generates HMAC signature for session or device identity token.
 */
function signSessionToken(payload, secret = SESSION_SECRET) {
  const raw = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto
    .createHmac('sha256', secret)
    .update(raw)
    .digest('base64url');
  return `${raw}.${sig}`;
}

/**
 * Verifies signed session or device identity token.
 */
function verifySessionToken(token, secret = SESSION_SECRET) {
  if (!token || typeof token !== 'string') return null;
  try {
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [raw, sig] = parts;
    if (!raw || !sig) return null;

    const expected = crypto
      .createHmac('sha256', secret)
      .update(raw)
      .digest('base64url');
    const sigBuf = Buffer.from(sig, 'utf8');
    const expectedBuf = Buffer.from(expected, 'utf8');

    if (
      sigBuf.length !== expectedBuf.length ||
      !crypto.timingSafeEqual(sigBuf, expectedBuf)
    ) {
      return null;
    }

    const payload = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (!payload || typeof payload !== 'object') return null;
    if (typeof payload.exp === 'number' && Date.now() > payload.exp) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

/**
 * Issues a signed persistent device identity token bound to a server-assigned deviceId.
 */
function issueDeviceToken(deviceId = null) {
  const cleanId =
    typeof deviceId === 'string' && deviceId.trim()
      ? deviceId.trim().slice(0, 64)
      : generateDeviceId();
  const payload = {
    sub: 'device_identity',
    deviceId: cleanId,
    iat: Date.now(),
    exp: Date.now() + DEVICE_TOKEN_TTL_MS,
  };
  return signSessionToken(payload, deviceIdentitySecret);
}

/**
 * Verifies a signed persistent device identity token.
 */
function verifyDeviceToken(token) {
  const payload = verifySessionToken(token, deviceIdentitySecret);
  if (!payload || payload.sub !== 'device_identity') return null;
  if (typeof payload.deviceId !== 'string' || !payload.deviceId.trim())
    return null;
  return {
    ...payload,
    deviceId: payload.deviceId.trim(),
  };
}

/**
 * Extracts and cryptographically verifies a device identity token from cookie or headers.
 */
function extractVerifiedDeviceToken(req) {
  if (!req || typeof req !== 'object' || !req.headers) return null;

  const cookieHeader = req.headers.cookie;
  const deviceTokenHeader = req.headers['x-airbridge-device-token'];
  const authHeader = req.headers.authorization;
  const cached = verifiedDeviceTokenCache.get(req);
  if (
    cached &&
    cached.cookieHeader === cookieHeader &&
    cached.deviceTokenHeader === deviceTokenHeader &&
    cached.authHeader === authHeader &&
    cached.secret === deviceIdentitySecret
  ) {
    return cached.result;
  }

  const cookieToken = getCookie(cookieHeader, DEVICE_TOKEN_COOKIE);
  const headerToken =
    typeof deviceTokenHeader === 'string' ? deviceTokenHeader.trim() : '';
  const bearerToken =
    typeof authHeader === 'string'
      ? authHeader.replace(/^Bearer\s+/i, '').trim()
      : '';
  // Always verify extracted candidates outside user-controlled presence checks
  const cookieIdentity = verifyDeviceToken(cookieToken);
  const headerIdentity = verifyDeviceToken(headerToken);
  const bearerIdentity = verifyDeviceToken(bearerToken);
  const result = cookieIdentity || headerIdentity || bearerIdentity || null;

  verifiedDeviceTokenCache.set(req, {
    cookieHeader,
    deviceTokenHeader,
    authHeader,
    secret: deviceIdentitySecret,
    result,
  });
  return result;
}

/**
 * Sets the signed HttpOnly, SameSite=Strict device identity cookie on an Express response.
 */
function isSecureCookieRequest(resOrReq) {
  const req =
    resOrReq && resOrReq.req && typeof resOrReq.req === 'object'
      ? resOrReq.req
      : resOrReq;
  return Boolean(
    req && ((req.socket && req.socket.encrypted) || req.secure === true),
  );
}

function setDeviceIdentityCookie(res, token) {
  if (!res || typeof res.cookie !== 'function' || !token) return;
  res.cookie(DEVICE_TOKEN_COOKIE, token, {
    httpOnly: true,
    sameSite: 'strict',
    secure: isSecureCookieRequest(res),
    path: '/',
    maxAge: DEVICE_TOKEN_TTL_MS,
  });
}

/**
 * Issues a signed session token (valid for 24 hours).
 */
function issueSession(ip, deviceId = null) {
  const iat = getIssuedAtForDevice(deviceId);
  const payload = {
    sub: 'office_user',
    ip,
    deviceId: deviceId || null,
    sessionId: crypto.randomBytes(32).toString('hex'),
    authVersion,
    iat,
    exp: iat + SESSION_TTL_MS,
  };
  return signSessionToken(payload);
}

function normalizeTokenIp(ip) {
  if (!ip) return '';
  return String(ip)
    .trim()
    .toLowerCase()
    .replace(/^::ffff:/, '');
}

const SHORTCUT_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Issues a scoped iOS Shortcut share token (default 7 days) so users can share
 * files, text, or URLs from the native Share Sheet without exposing the Room PIN.
 */
function issueShortcutToken(
  ip,
  deviceId = null,
  approved = false,
  ttlMs = SHORTCUT_TOKEN_TTL_MS,
) {
  const iat = getIssuedAtForDevice(deviceId);
  const payload = {
    sub: 'shortcut_share',
    ip: normalizeTokenIp(ip) || null,
    deviceId: deviceId || null,
    approved: Boolean(approved),
    authVersion,
    iat,
    exp: iat + ttlMs,
  };
  return signSessionToken(payload);
}

/**
 * Returns true only when the request is a POST targeting the canonical
 * /api/shortcut-share endpoint where scoped shortcut tokens are permitted.
 */
function isShortcutTokenAllowedRoute(req) {
  if (!req || typeof req !== 'object') return false;
  const reqMethod = (req.method ? String(req.method) : '').toUpperCase();
  if (reqMethod !== 'POST') return false;

  const baseUrl = typeof req.baseUrl === 'string' ? req.baseUrl : '';
  const reqPath = typeof req.path === 'string' ? req.path : '';
  const rawPath = `${baseUrl}${reqPath}`;
  if (
    !rawPath ||
    !rawPath.startsWith('/') ||
    rawPath.includes('\0') ||
    rawPath.includes('\\')
  ) {
    return false;
  }

  const normalizedPath = path.posix.normalize(rawPath);
  return normalizedPath === '/api/shortcut-share';
}

/**
 * Verifies a scoped iOS Shortcut share token and ensures authVersion,
 * device revocation state, and IP (when bound) match.
 */
function verifyShortcutToken(token, clientIp = null) {
  const payload = verifySessionToken(token);
  if (!payload || payload.sub !== 'shortcut_share') return null;
  if (!isCurrentSession(payload)) return null;
  if (
    payload.ip &&
    clientIp &&
    normalizeTokenIp(payload.ip) !== normalizeTokenIp(clientIp)
  ) {
    return null;
  }
  return payload;
}

/**
 * Issues a short-lived IP-bound download/media grant token (default 30 minutes)
 * so Room PINs never appear in download or preview URLs.
 */
function issueDownloadToken(
  ip,
  deviceId = null,
  approved = false,
  ttlMs = 30 * 60 * 1000,
) {
  const iat = getIssuedAtForDevice(deviceId);
  const payload = {
    sub: 'download_grant',
    ip: normalizeTokenIp(ip) || null,
    deviceId: deviceId || null,
    approved: Boolean(approved),
    authVersion,
    iat,
    exp: iat + ttlMs,
  };
  return signSessionToken(payload);
}

const DOWNLOAD_TOKEN_ALLOWED_PREFIXES = [
  '/api/files/',
  '/api/files-ranged/',
  '/api/files-raw/',
  '/api/thumbnails/',
  '/api/download-folder/',
];

const DOWNLOAD_TOKEN_ALLOWED_EXACT_PATHS = new Set(['/api/download-zip']);

/**
 * Returns true only when the request is a GET or HEAD request targeting an
 * explicit file download or media preview route where short-lived dlToken
 * query authentication is permitted.
 */
function isDownloadTokenAllowedRoute(req) {
  if (!req || typeof req !== 'object') return false;
  const reqMethod = (req.method ? String(req.method) : '').toUpperCase();
  if (reqMethod !== 'GET' && reqMethod !== 'HEAD') return false;

  const baseUrl = typeof req.baseUrl === 'string' ? req.baseUrl : '';
  const reqPath = typeof req.path === 'string' ? req.path : '';
  const rawPath = `${baseUrl}${reqPath}`;
  if (
    !rawPath ||
    !rawPath.startsWith('/') ||
    rawPath.includes('\0') ||
    rawPath.includes('\\')
  ) {
    return false;
  }

  const normalizedPath = path.posix.normalize(rawPath);
  if (DOWNLOAD_TOKEN_ALLOWED_EXACT_PATHS.has(normalizedPath)) {
    return true;
  }

  for (const prefix of DOWNLOAD_TOKEN_ALLOWED_PREFIXES) {
    if (
      normalizedPath.startsWith(prefix) &&
      normalizedPath.length > prefix.length
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Verifies a short-lived download grant token and ensures IP and authVersion match.
 */
function verifyDownloadToken(token, clientIp = null) {
  const payload = verifySessionToken(token);
  if (!payload || payload.sub !== 'download_grant') return null;
  if (!isCurrentSession(payload)) return null;
  if (
    payload.ip &&
    clientIp &&
    normalizeTokenIp(payload.ip) !== normalizeTokenIp(clientIp)
  ) {
    return null;
  }
  return payload;
}

/**
 * Issues a short-lived signed token authorizing a specific Live Relay pipe download.
 */
function issueDirectPipeToken(pipeId, targetId, ttlMs = 5 * 60 * 1000) {
  const cleanPipeId = typeof pipeId === 'string' ? pipeId.trim() : '';
  const cleanTargetId = typeof targetId === 'string' ? targetId.trim() : '';
  if (!cleanPipeId || !cleanTargetId) return null;
  const safeTtl = Math.max(
    1000,
    Math.min(30 * 60 * 1000, Number(ttlMs) || 5 * 60 * 1000),
  );
  const iat = getIssuedAtForDevice(cleanTargetId);
  const payload = {
    sub: 'direct_pipe_download',
    pipeId: cleanPipeId,
    deviceId: cleanTargetId,
    targetId: cleanTargetId,
    authVersion,
    iat,
    exp: iat + safeTtl,
  };
  return signSessionToken(payload);
}

/**
 * Verifies a signed Live Relay pipe download token bound to pipeId and current session state.
 */
function verifyDirectPipeToken(token, expectedPipeId) {
  const cleanExpected =
    typeof expectedPipeId === 'string' ? expectedPipeId.trim() : '';
  if (!cleanExpected) return null;
  const payload = verifySessionToken(token);
  if (!payload || payload.sub !== 'direct_pipe_download') return null;
  if (payload.pipeId !== cleanExpected) return null;
  if (typeof payload.targetId !== 'string' || !payload.targetId.trim()) {
    return null;
  }
  if (!isCurrentSession(payload)) return null;
  return payload;
}

/**
 * Issues a single-use short-lived QR join ticket (default 5 minutes)
 * so scanning a QR code does not expose the reusable Room PIN in URL history.
 */
function issueJoinTicket(ttlMs = 5 * 60 * 1000) {
  const safeTtl = Math.max(
    1000,
    Math.min(30 * 60 * 1000, Number(ttlMs) || 5 * 60 * 1000),
  );
  const payload = {
    sub: 'qr_join_ticket',
    jti: crypto.randomBytes(12).toString('hex'),
    authVersion,
    iat: Date.now(),
    exp: Date.now() + safeTtl,
  };
  return signSessionToken(payload);
}

/**
 * Atomically verifies and consumes a single-use QR join ticket.
 */
function consumeJoinTicket(ticket) {
  const payload = verifySessionToken(ticket);
  if (
    !payload ||
    payload.sub !== 'qr_join_ticket' ||
    typeof payload.jti !== 'string'
  ) {
    return null;
  }
  if (!isCurrentSession(payload)) return null;

  const now = Date.now();
  for (const [jti, exp] of consumedTickets.entries()) {
    if (exp <= now) consumedTickets.delete(jti);
  }
  if (consumedTickets.has(payload.jti)) {
    return null;
  }
  if (consumedTickets.size >= 2000) {
    const oldest = consumedTickets.keys().next().value;
    if (oldest) consumedTickets.delete(oldest);
  }
  consumedTickets.set(payload.jti, payload.exp || now + 5 * 60 * 1000);
  return payload;
}

function pruneExpiredPairingCodes(now = Date.now()) {
  for (const [id, entry] of activePairingCodes.entries()) {
    if (!entry || entry.expiresAt <= now || entry.authVersion !== authVersion) {
      activePairingCodes.delete(id);
    }
  }
}

/**
 * Issues a single-use short-lived 6-digit numeric pairing code (default 5 minutes).
 */
function issuePairingCode(ttlMs = DEFAULT_PAIRING_CODE_TTL_MS) {
  const safeTtl = Math.max(
    1000,
    Math.min(30 * 60 * 1000, Number(ttlMs) || DEFAULT_PAIRING_CODE_TTL_MS),
  );
  const now = Date.now();
  pruneExpiredPairingCodes(now);

  let code = '';
  for (let attempt = 0; attempt < 8; attempt++) {
    const candidate = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    let collision = false;
    for (const entry of activePairingCodes.values()) {
      if (entry.code === candidate) {
        collision = true;
        break;
      }
    }
    if (!collision) {
      code = candidate;
      break;
    }
  }
  if (!code) {
    code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  }

  while (activePairingCodes.size >= MAX_ACTIVE_PAIRING_CODES) {
    const oldest = activePairingCodes.keys().next().value;
    if (!oldest) break;
    activePairingCodes.delete(oldest);
  }

  const id = crypto.randomBytes(8).toString('hex');
  const expiresAt = now + safeTtl;
  activePairingCodes.set(id, {
    code,
    authVersion,
    createdAt: now,
    expiresAt,
  });

  return {
    code,
    expiresInMs: safeTtl,
    expiresAt,
  };
}

/**
 * Returns the most recently issued unexpired pairing code with at least minRemainingMs left.
 */
function getActivePairingCode(minRemainingMs = 30 * 1000) {
  const now = Date.now();
  pruneExpiredPairingCodes(now);
  let latest = null;
  for (const entry of activePairingCodes.values()) {
    if (entry.expiresAt - now > minRemainingMs) {
      latest = entry;
    }
  }
  if (!latest) return null;
  return {
    code: latest.code,
    expiresInMs: Math.max(1000, latest.expiresAt - now),
    expiresAt: latest.expiresAt,
  };
}

/**
 * Atomically verifies (constant-time) and consumes a single-use 6-digit pairing code.
 */
function consumePairingCode(candidateCode) {
  if (typeof candidateCode !== 'string') return null;
  const cleanCandidate = candidateCode.replace(/[\s-]+/g, '').trim();
  if (!/^\d{6}$/.test(cleanCandidate)) {
    return null;
  }

  const now = Date.now();
  pruneExpiredPairingCodes(now);

  const candidateBuf = Buffer.from(cleanCandidate, 'utf8');
  let matchedId = null;
  let matchedEntry = null;

  for (const [id, entry] of activePairingCodes.entries()) {
    const entryBuf = Buffer.from(entry.code, 'utf8');
    if (
      entryBuf.length === candidateBuf.length &&
      crypto.timingSafeEqual(candidateBuf, entryBuf)
    ) {
      matchedId = id;
      matchedEntry = entry;
    }
  }

  if (!matchedId || !matchedEntry) {
    return null;
  }

  activePairingCodes.delete(matchedId);
  return {
    code: matchedEntry.code,
    authVersion: matchedEntry.authVersion,
    createdAt: matchedEntry.createdAt,
    expiresAt: matchedEntry.expiresAt,
  };
}

function setSessionApproval(deviceId, sessionId, approved) {
  if (!approved || !sessionId) approvedSessions.delete(deviceId);
  else approvedSessions.set(deviceId, sessionId);
}

function isSessionApproved(session, state) {
  return Boolean(
    session?.deviceId &&
    session.sessionId &&
    approvedSessions.get(session.deviceId) === session.sessionId &&
    Array.isArray(state.approvedDevices) &&
    state.approvedDevices.includes(session.deviceId),
  );
}

function isCurrentSession(session) {
  if (!session || session.authVersion !== authVersion) return false;
  const cleanDeviceId = normalizeDeviceId(session.deviceId);
  if (cleanDeviceId) {
    const revokedAt = revokedDevices.get(cleanDeviceId);
    if (
      typeof revokedAt === 'number' &&
      (typeof session.iat !== 'number' || session.iat <= revokedAt)
    ) {
      return false;
    }
  }
  return true;
}

function isSessionBoundToRequest(session, req) {
  if (!isCurrentSession(session)) return false;
  if (!session.ip) return true;
  const remoteIp =
    req && req.socket && req.socket.remoteAddress
      ? normalizeTokenIp(req.socket.remoteAddress)
      : '';
  if (remoteIp && normalizeTokenIp(session.ip) === remoteIp) {
    return true;
  }
  const device = extractVerifiedDeviceToken(req);
  return Boolean(
    session.deviceId && device && device.deviceId === session.deviceId,
  );
}

/**
 * Extracts and cryptographically verifies an office user session token from cookie or authorization header.
 */
function extractVerifiedSession(req) {
  if (!req || typeof req !== 'object' || !req.headers) return null;

  const cookieHeader = req.headers.cookie;
  const authHeader = req.headers.authorization;
  const cached = verifiedSessionCache.get(req);
  if (
    cached &&
    cached.cookieHeader === cookieHeader &&
    cached.authHeader === authHeader
  ) {
    return cached.result;
  }

  let result = null;
  const cookieSession = verifySessionToken(
    getCookie(cookieHeader, 'airbridge_session'),
  );
  if (cookieSession && cookieSession.sub === 'office_user') {
    result = cookieSession;
  } else {
    const authStr = typeof authHeader === 'string' ? authHeader : '';
    const token = authStr.replace(/^Bearer\s+/i, '').trim();
    const bearerSession = verifySessionToken(token);
    if (bearerSession && bearerSession.sub === 'office_user') {
      result = bearerSession;
    }
  }

  verifiedSessionCache.set(req, { cookieHeader, authHeader, result });
  return result;
}

module.exports = {
  BOOT_HOST_SECRET,
  SESSION_SECRET,
  DEVICE_TOKEN_COOKIE,
  getSessionStateVersion,
  setDeviceIdentitySecret,
  generateDeviceId,
  rotateSessions,
  revokeDeviceSessions,
  generateRoomPin,
  verifyPinTimingSafe,
  parseCookies,
  getCookie,
  signSessionToken,
  verifySessionToken,
  issueDeviceToken,
  verifyDeviceToken,
  extractVerifiedDeviceToken,
  setDeviceIdentityCookie,
  isSecureCookieRequest,
  issueSession,
  issueDownloadToken,
  verifyDownloadToken,
  issueShortcutToken,
  verifyShortcutToken,
  isShortcutTokenAllowedRoute,
  issueDirectPipeToken,
  verifyDirectPipeToken,
  isDownloadTokenAllowedRoute,
  issueJoinTicket,
  consumeJoinTicket,
  issuePairingCode,
  getActivePairingCode,
  consumePairingCode,
  setSessionApproval,
  isSessionApproved,
  isCurrentSession,
  isSessionBoundToRequest,
  extractVerifiedSession,
};
