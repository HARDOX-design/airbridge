const fs = require('fs');
const path = require('path');
const { getAppDataDir } = require('../lib/stateStore');
const { recordSecurityEvent } = require('./auditLog');
const {
  normalizeIpAddress,
  getNormalizedRemoteAddress,
  isHostRequest,
} = require('./networkOrigin');
const {
  extractVerifiedSession,
  isCurrentSession,
  verifyDownloadToken,
} = require('./session');

const shouldPersistLockouts =
  !process.env.NODE_TEST_CONTEXT &&
  process.env.NODE_ENV !== 'test' &&
  !process.env.AIRBRIDGE_DATA_DIR;

const LOCKOUTS_FILE = shouldPersistLockouts
  ? path.join(getAppDataDir(), '.airbridge_lockouts.json')
  : null;

// Progressive lockout map for PIN attempts: ip -> { failedAttempts: number, lockedUntil: number }
const pinLockouts = new Map();

function loadPersistedLockouts() {
  if (!LOCKOUTS_FILE) return;
  try {
    if (!fs.existsSync(LOCKOUTS_FILE)) return;
    const raw = fs.readFileSync(LOCKOUTS_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    const now = Date.now();
    for (const [ip, rec] of Object.entries(parsed)) {
      if (rec && typeof rec.lockedUntil === 'number' && rec.lockedUntil > now) {
        pinLockouts.set(ip, {
          failedAttempts: Number(rec.failedAttempts) || 5,
          lockedUntil: rec.lockedUntil,
        });
      }
    }
  } catch {}
}

function persistLockouts() {
  if (!LOCKOUTS_FILE) return;
  try {
    const dir = path.dirname(LOCKOUTS_FILE);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') {
      try { fs.chmodSync(dir, 0o700); } catch {}
    }
    const now = Date.now();
    const out = Object.create(null);
    for (const [ip, rec] of pinLockouts.entries()) {
      if (rec && rec.lockedUntil > now) {
        out[ip] = { failedAttempts: rec.failedAttempts, lockedUntil: rec.lockedUntil };
      }
    }
    const tmp = `${LOCKOUTS_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(out), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, LOCKOUTS_FILE);
  } catch {}
}

loadPersistedLockouts();

// Active WebSocket and boot-scoped device-id -> Set of IPs registries to prevent header spoofing
const activeDeviceIps = new Map();
const knownDeviceIps = new Map();

setInterval(() => {
  const now = Date.now();
  for (const [ip, record] of pinLockouts.entries()) {
    if (record.lockedUntil && record.lockedUntil <= now) {
      pinLockouts.delete(ip);
    }
  }
}, 5 * 60 * 1000).unref?.();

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

function recordFailedPinAttempt(ip) {
  const now = Date.now();
  const current = pinLockouts.get(ip) || { failedAttempts: 0, lockedUntil: 0 };
  current.failedAttempts += 1;

  if (current.failedAttempts >= 12) {
    current.lockedUntil = now + 60 * 60 * 1000;
  } else if (current.failedAttempts >= 8) {
    current.lockedUntil = now + 30 * 60 * 1000;
  } else if (current.failedAttempts >= 5) {
    current.lockedUntil = now + 15 * 60 * 1000;
  }
  pinLockouts.set(ip, current);
  recordSecurityEvent('pin_failed', {
    ip,
    detail: `Failed PIN attempt #${current.failedAttempts}`,
  });
  if (current.lockedUntil > now) {
    const minutes = Math.round((current.lockedUntil - now) / 60000);
    recordSecurityEvent('ip_locked', {
      ip,
      detail: `IP locked for ${minutes}m after ${current.failedAttempts} failed attempts`,
    });
    persistLockouts();
  }
  return current;
}

function resetPinAttempts(ip) {
  const existed = pinLockouts.delete(ip);
  if (existed) persistLockouts();
}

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
    persistLockouts();
    return { locked: false, remainingAttempts: 5 };
  }
  return { locked: false, remainingAttempts: Math.max(0, 5 - record.failedAttempts) };
}

/**
 * Extracts requesting client device ID from verified session, download grant token, or non-spoofed device headers.
 */
function getClientDeviceId(req) {
  const session = extractVerifiedSession(req);
  if (isCurrentSession(session) && session.deviceId) {
    return String(session.deviceId).trim();
  }

  if (req && req.query && typeof req.query.dlToken === 'string') {
    const dlPayload = verifyDownloadToken(req.query.dlToken, getNormalizedRemoteAddress(req));
    if (dlPayload && dlPayload.deviceId) {
      return String(dlPayload.deviceId).trim();
    }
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

module.exports = {
  isDeviceIdBoundToOtherIp,
  registerActiveDeviceIp,
  unregisterActiveDeviceIp,
  recordFailedPinAttempt,
  resetPinAttempts,
  getPinLockoutInfo,
  getClientDeviceId,
};
