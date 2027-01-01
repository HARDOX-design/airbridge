const fs = require('fs');
const path = require('path');
const { getAppDataDir } = require('../lib/stateStore');
const { recordSecurityEvent } = require('./auditLog');
const {
  normalizeIpAddress,
  getNormalizedRemoteAddress,
} = require('./networkOrigin');
const {
  getSessionStateVersion,
  extractVerifiedSession,
  extractVerifiedDeviceToken,
  isCurrentSession,
  verifyDownloadToken,
  isDownloadTokenAllowedRoute,
  verifyShortcutToken,
  isShortcutTokenAllowedRoute,
} = require('./session');

const shouldPersistLockouts =
  !process.env.NODE_TEST_CONTEXT &&
  process.env.NODE_ENV !== 'test' &&
  !process.env.AIRBRIDGE_DATA_DIR;

const LOCKOUTS_FILE = shouldPersistLockouts
  ? path.join(getAppDataDir(), '.airbridge_lockouts.json')
  : null;

const DEFAULT_PIN_LOCKOUT_SCOPE = 'office';
const MAX_PIN_LOCKOUT_ENTRIES = 5000;
const GLOBAL_OFFICE_PIN_FAILURE_LIMIT = 20;
const GLOBAL_OFFICE_PIN_LOCK_MS = 15 * 60 * 1000;
let globalOfficePinFailures = 0;
let globalOfficePinLockedUntil = 0;
const STALE_UNLOCKED_PIN_ATTEMPT_TTL_MS = 60 * 60 * 1000;

// Progressive lockout map for PIN attempts: `${scope}:${ip}` -> { failedAttempts: number, lockedUntil: number, lastAttemptAt: number }
const pinLockouts = new Map();

function normalizePinScope(scope) {
  if (typeof scope !== 'string') return DEFAULT_PIN_LOCKOUT_SCOPE;
  const trimmed = scope.trim();
  return trimmed || DEFAULT_PIN_LOCKOUT_SCOPE;
}

function getPinLockoutKey(ip, scope = DEFAULT_PIN_LOCKOUT_SCOPE) {
  return `${normalizePinScope(scope)}:${String(ip || '')}`;
}

function normalizePersistedLockoutKey(rawKey) {
  if (typeof rawKey !== 'string') return '';
  const trimmed = rawKey.trim();
  if (
    !trimmed ||
    trimmed === '__proto__' ||
    trimmed === 'constructor' ||
    trimmed === 'prototype'
  ) {
    return '';
  }
  if (trimmed.startsWith('office:') || trimmed.startsWith('share:')) {
    return trimmed;
  }
  return `${DEFAULT_PIN_LOCKOUT_SCOPE}:${trimmed}`;
}

function prunePinLockouts(now = Date.now()) {
  let removed = false;
  for (const [key, record] of pinLockouts.entries()) {
    if (!record) {
      pinLockouts.delete(key);
      removed = true;
      continue;
    }
    if (record.lockedUntil && record.lockedUntil <= now) {
      pinLockouts.delete(key);
      removed = true;
      continue;
    }
    if (
      !record.lockedUntil &&
      key.startsWith('share:') &&
      (!record.lastAttemptAt ||
        now - record.lastAttemptAt >= STALE_UNLOCKED_PIN_ATTEMPT_TTL_MS)
    ) {
      pinLockouts.delete(key);
      removed = true;
    }
  }
  return removed;
}

function evictOverflowPinLockouts() {
  if (pinLockouts.size < MAX_PIN_LOCKOUT_ENTRIES) return;
  for (const [key, record] of pinLockouts.entries()) {
    if (pinLockouts.size < MAX_PIN_LOCKOUT_ENTRIES) return;
    if (key.startsWith('share:') && (!record || !record.lockedUntil)) {
      pinLockouts.delete(key);
    }
  }
  for (const key of pinLockouts.keys()) {
    if (pinLockouts.size < MAX_PIN_LOCKOUT_ENTRIES) return;
    if (key.startsWith('share:')) {
      pinLockouts.delete(key);
    }
  }
  for (const key of pinLockouts.keys()) {
    if (pinLockouts.size < MAX_PIN_LOCKOUT_ENTRIES) return;
    pinLockouts.delete(key);
  }
}

function loadPersistedLockouts() {
  if (!LOCKOUTS_FILE) return;
  try {
    if (!fs.existsSync(LOCKOUTS_FILE)) return;
    const raw = fs.readFileSync(LOCKOUTS_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    const now = Date.now();
    for (const [rawKey, rec] of Object.entries(parsed)) {
      if (pinLockouts.size >= MAX_PIN_LOCKOUT_ENTRIES) break;
      const key = normalizePersistedLockoutKey(rawKey);
      if (!key) continue;
      if (rec && typeof rec.lockedUntil === 'number' && rec.lockedUntil > now) {
        pinLockouts.set(key, {
          failedAttempts: Number(rec.failedAttempts) || 5,
          lockedUntil: rec.lockedUntil,
          lastAttemptAt:
            typeof rec.lastAttemptAt === 'number' ? rec.lastAttemptAt : now,
        });
      }
    }
  } catch {}
}

let lockoutPersistPromise = null;
let lockoutPersistDirty = false;

function snapshotPersistedLockouts() {
  const now = Date.now();
  const out = Object.create(null);
  for (const [key, rec] of pinLockouts.entries()) {
    if (rec && rec.lockedUntil > now) {
      out[key] = {
        failedAttempts: rec.failedAttempts,
        lockedUntil: rec.lockedUntil,
        lastAttemptAt: rec.lastAttemptAt || now,
      };
    }
  }
  return JSON.stringify(out);
}

async function writeLockoutsSnapshotOnce() {
  const dir = path.dirname(LOCKOUTS_FILE);
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    try {
      await fs.promises.chmod(dir, 0o700);
    } catch {}
  }
  const payload = snapshotPersistedLockouts();
  const tmp = `${LOCKOUTS_FILE}.${process.pid}.tmp`;
  await fs.promises.writeFile(tmp, payload, {
    encoding: 'utf8',
    mode: 0o600,
  });
  await fs.promises.rename(tmp, LOCKOUTS_FILE);
}

function persistLockouts() {
  if (!LOCKOUTS_FILE) return;
  lockoutPersistDirty = true;
  if (lockoutPersistPromise) return;

  lockoutPersistPromise = (async () => {
    try {
      while (lockoutPersistDirty) {
        lockoutPersistDirty = false;
        try {
          await writeLockoutsSnapshotOnce();
        } catch {}
      }
    } finally {
      lockoutPersistPromise = null;
    }
  })();
}

function flushLockouts() {
  return lockoutPersistPromise || Promise.resolve();
}

loadPersistedLockouts();

// Active WebSocket and persisted device-id -> Set of IPs registries to prevent spoofing.
// Residual limitation: IP-based binding does not protect against a peer reusing the
// same IP after DHCP lease reassignment or behind a shared NAT.
const MAX_KNOWN_DEVICE_IPS = 1000;
const MAX_KNOWN_DEVICE_IPS_HARD_CAP = 2000;
const MAX_IPS_PER_DEVICE = 16;
const DEFAULT_WS_DEVICE_REG_WINDOW_MS = 60 * 1000;
const DEFAULT_MAX_WS_NEW_DEVICES_PER_IP = 60;
const FORBIDDEN_DEVICE_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const activeDeviceIps = new Map();
const knownDeviceIps = new Map();
const deviceRegTimestampsByIp = new Map();
let boundStateStore = null;

function resolvePositiveIntEnv(envName, fallback) {
  const parsed = Number(process.env[envName]);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function getPinnedRecipientIds() {
  if (
    boundStateStore &&
    typeof boundStateStore.getActiveTargetedRecipientIds === 'function'
  ) {
    return boundStateStore.getActiveTargetedRecipientIds();
  }
  return new Set();
}

function bindDeviceRegistryStateStore(store) {
  boundStateStore = store || null;
  if (!boundStateStore) return;

  if (typeof boundStateStore.getKnownDeviceIps === 'function') {
    const persisted = boundStateStore.getKnownDeviceIps();
    if (persisted instanceof Map) {
      for (const [deviceId, ips] of persisted.entries()) {
        if (
          !deviceId ||
          FORBIDDEN_DEVICE_KEYS.has(deviceId) ||
          !(ips instanceof Set) ||
          ips.size === 0
        ) {
          continue;
        }
        let targetSet = knownDeviceIps.get(deviceId);
        if (!targetSet) {
          targetSet = new Set();
          knownDeviceIps.set(deviceId, targetSet);
        }
        for (const ip of ips) {
          const cleanIp = normalizeIpAddress(ip);
          if (cleanIp) targetSet.add(cleanIp);
        }
      }
    }
  }

  boundStateStore._onTargetedRecipientsPruned = (unreferencedIds) => {
    if (!Array.isArray(unreferencedIds)) return;
    for (const id of unreferencedIds) {
      if (!activeDeviceIps.has(id)) {
        knownDeviceIps.delete(id);
      }
    }
  };
}

function checkAndRecordDeviceRegistrationRate(
  ip,
  existingDeviceId = null,
  now = Date.now(),
) {
  const cleanIp = normalizeIpAddress(ip);
  if (!cleanIp) return { allowed: true };

  if (existingDeviceId) {
    const cleanId = String(existingDeviceId).trim();
    if (cleanId && !FORBIDDEN_DEVICE_KEYS.has(cleanId)) {
      const activeIps = activeDeviceIps.get(cleanId);
      const knownIps = knownDeviceIps.get(cleanId);
      if (
        (activeIps && activeIps.has(cleanIp)) ||
        (knownIps && knownIps.has(cleanIp))
      ) {
        return { allowed: true };
      }
    }
  }

  const windowMs = resolvePositiveIntEnv(
    'AIRBRIDGE_WS_DEVICE_REG_WINDOW_MS',
    DEFAULT_WS_DEVICE_REG_WINDOW_MS,
  );
  const maxPerIp = resolvePositiveIntEnv(
    'AIRBRIDGE_MAX_WS_NEW_DEVICES_PER_IP',
    DEFAULT_MAX_WS_NEW_DEVICES_PER_IP,
  );
  const cutoff = now - windowMs;

  const existing = deviceRegTimestampsByIp.get(cleanIp);
  const recent = existing ? existing.filter((ts) => ts > cutoff) : [];
  if (recent.length >= maxPerIp) {
    deviceRegTimestampsByIp.set(cleanIp, recent);
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((recent[0] + windowMs - now) / 1000),
    );
    return { allowed: false, retryAfterSeconds };
  }

  recent.push(now);
  deviceRegTimestampsByIp.set(cleanIp, recent);
  return { allowed: true };
}

function resetDeviceRegistrationRateLimit(ip = null) {
  if (ip === null || ip === undefined) {
    deviceRegTimestampsByIp.clear();
    return;
  }
  const cleanIp = normalizeIpAddress(ip);
  if (cleanIp) {
    deviceRegTimestampsByIp.delete(cleanIp);
  }
}

setInterval(
  () => {
    const now = Date.now();
    prunePinLockouts(now);
    const windowMs = resolvePositiveIntEnv(
      'AIRBRIDGE_WS_DEVICE_REG_WINDOW_MS',
      DEFAULT_WS_DEVICE_REG_WINDOW_MS,
    );
    const cutoff = now - windowMs;
    for (const [ip, timestamps] of deviceRegTimestampsByIp.entries()) {
      const recent = timestamps.filter((ts) => ts > cutoff);
      if (recent.length === 0) {
        deviceRegTimestampsByIp.delete(ip);
      } else if (recent.length !== timestamps.length) {
        deviceRegTimestampsByIp.set(ip, recent);
      }
    }
  },
  5 * 60 * 1000,
).unref?.();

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
  if (!cleanId || !cleanIp || FORBIDDEN_DEVICE_KEYS.has(cleanId)) return false;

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

  const pinnedIds = getPinnedRecipientIds();
  let known = knownDeviceIps.get(cleanId);
  let knownMutated = false;
  if (!known) {
    if (knownDeviceIps.size >= MAX_KNOWN_DEVICE_IPS) {
      let evictKey = null;
      // Prefer evicting the oldest offline, unpinned deviceId first
      for (const candidateKey of knownDeviceIps.keys()) {
        if (
          !pinnedIds.has(candidateKey) &&
          !activeDeviceIps.has(candidateKey)
        ) {
          evictKey = candidateKey;
          break;
        }
      }
      // Fallback: evict the oldest unpinned deviceId even if active
      if (evictKey === null) {
        for (const candidateKey of knownDeviceIps.keys()) {
          if (!pinnedIds.has(candidateKey)) {
            evictKey = candidateKey;
            break;
          }
        }
      }
      if (evictKey !== null) {
        knownDeviceIps.delete(evictKey);
        if (
          boundStateStore &&
          typeof boundStateStore.removeKnownDeviceIp === 'function'
        ) {
          boundStateStore.removeKnownDeviceIp(evictKey);
        }
      } else if (
        knownDeviceIps.size >= MAX_KNOWN_DEVICE_IPS_HARD_CAP &&
        !pinnedIds.has(cleanId)
      ) {
        return true;
      }
    }
    known = new Set();
    knownDeviceIps.set(cleanId, known);
    knownMutated = true;
  }
  if (!known.has(cleanIp)) {
    if (known.size >= MAX_IPS_PER_DEVICE) {
      const oldestIp = known.values().next().value;
      if (oldestIp !== undefined) known.delete(oldestIp);
    }
    known.add(cleanIp);
    knownMutated = true;
  }

  if (
    knownMutated &&
    boundStateStore &&
    typeof boundStateStore.setKnownDeviceIp === 'function'
  ) {
    boundStateStore.setKnownDeviceIp(cleanId, cleanIp);
    if (pinnedIds.has(cleanId) && typeof boundStateStore.save === 'function') {
      boundStateStore.save();
    }
  }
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

function recordFailedPinAttempt(ip, scope = DEFAULT_PIN_LOCKOUT_SCOPE) {
  const now = Date.now();
  const normalizedScope = normalizePinScope(scope);
  if (normalizedScope === DEFAULT_PIN_LOCKOUT_SCOPE) {
    globalOfficePinFailures += 1;
    if (globalOfficePinFailures >= GLOBAL_OFFICE_PIN_FAILURE_LIMIT) {
      globalOfficePinLockedUntil = now + GLOBAL_OFFICE_PIN_LOCK_MS;
      recordSecurityEvent('ip_locked', {
        ip,
        detail: `Room PIN locked for 15m after ${globalOfficePinFailures} failed attempts across clients`,
      });
    }
  }
  const key = getPinLockoutKey(ip, normalizedScope);
  if (!pinLockouts.has(key) && pinLockouts.size >= MAX_PIN_LOCKOUT_ENTRIES) {
    prunePinLockouts(now);
    evictOverflowPinLockouts();
  }
  const current = pinLockouts.get(key) || {
    failedAttempts: 0,
    lockedUntil: 0,
    lastAttemptAt: now,
  };
  current.failedAttempts += 1;
  current.lastAttemptAt = now;

  if (current.failedAttempts >= 12) {
    current.lockedUntil = now + 60 * 60 * 1000;
  } else if (current.failedAttempts >= 8) {
    current.lockedUntil = now + 30 * 60 * 1000;
  } else if (current.failedAttempts >= 5) {
    current.lockedUntil = now + 15 * 60 * 1000;
  }
  pinLockouts.set(key, current);
  recordSecurityEvent('pin_failed', {
    ip,
    detail: `Failed PIN attempt #${current.failedAttempts} (scope: ${normalizedScope})`,
  });
  if (current.lockedUntil > now) {
    const minutes = Math.round((current.lockedUntil - now) / 60000);
    recordSecurityEvent('ip_locked', {
      ip,
      detail: `IP locked for ${minutes}m after ${current.failedAttempts} failed attempts (scope: ${normalizedScope})`,
    });
    persistLockouts();
  }
  return current;
}

function resetPinAttempts(ip, scope = DEFAULT_PIN_LOCKOUT_SCOPE) {
  if (normalizePinScope(scope) === DEFAULT_PIN_LOCKOUT_SCOPE) {
    globalOfficePinFailures = 0;
    globalOfficePinLockedUntil = 0;
  }
  const key = getPinLockoutKey(ip, scope);
  const existing = pinLockouts.get(key);
  if (!existing) return;
  pinLockouts.delete(key);
  if (existing.lockedUntil > 0) persistLockouts();
}

function getPinLockoutInfo(ip, scope = DEFAULT_PIN_LOCKOUT_SCOPE) {
  const now = Date.now();
  if (
    normalizePinScope(scope) === DEFAULT_PIN_LOCKOUT_SCOPE &&
    globalOfficePinLockedUntil > now
  ) {
    return {
      locked: true,
      waitSeconds: Math.ceil((globalOfficePinLockedUntil - now) / 1000),
      remainingAttempts: 0,
    };
  }
  const key = getPinLockoutKey(ip, scope);
  const record = pinLockouts.get(key);
  if (!record) return { locked: false, remainingAttempts: 5 };
  if (record.lockedUntil > now) {
    const waitSeconds = Math.ceil((record.lockedUntil - now) / 1000);
    return { locked: true, waitSeconds, remainingAttempts: 0 };
  }
  if (record.lockedUntil && record.lockedUntil <= now) {
    pinLockouts.delete(key);
    persistLockouts();
    return { locked: false, remainingAttempts: 5 };
  }
  if (
    !record.lockedUntil &&
    key.startsWith('share:') &&
    record.lastAttemptAt &&
    now - record.lastAttemptAt >= STALE_UNLOCKED_PIN_ATTEMPT_TTL_MS
  ) {
    pinLockouts.delete(key);
    return { locked: false, remainingAttempts: 5 };
  }
  return {
    locked: false,
    remainingAttempts: Math.max(0, 5 - record.failedAttempts),
  };
}

// Per-request memoization cache so repeated targeted permission checks resolve deviceId once per request.
const clientDeviceIdCache = new WeakMap();

/**
 * Extracts requesting client device ID solely from a verified signed session,
 * verified signed device identity token, or verified IP-bound download grant token.
 * Never trusts unsigned X-AirBridge-Device-Id headers, query, or body values.
 * Memoized per request via WeakMap so repeated permission checks avoid redundant HMAC work.
 */
function getClientDeviceId(req, options = {}) {
  if (!req || typeof req !== 'object') return null;

  const allowDlTokenOption = options && options.allowDownloadToken;
  const allowDlToken =
    allowDlTokenOption === true
      ? true
      : allowDlTokenOption === false
        ? false
        : isDownloadTokenAllowedRoute(req);
  const allowShortcutTokenOption = options && options.allowShortcutToken;
  const allowShortcutToken =
    allowShortcutTokenOption === true
      ? true
      : allowShortcutTokenOption === false
        ? false
        : isShortcutTokenAllowedRoute(req);

  const stateVersion = getSessionStateVersion();
  const cookieHeader = req.headers ? req.headers.cookie : undefined;
  const authHeader = req.headers ? req.headers.authorization : undefined;
  const deviceTokenHeader = req.headers
    ? req.headers['x-airbridge-device-token']
    : undefined;
  const shortcutTokenHeader = req.headers
    ? req.headers['x-airbridge-shortcut-token']
    : undefined;
  const dlToken =
    allowDlToken && req.query && typeof req.query.dlToken === 'string'
      ? req.query.dlToken
      : '';
  const rawShortcutToken = allowShortcutToken
    ? typeof shortcutTokenHeader === 'string' && shortcutTokenHeader.trim()
      ? shortcutTokenHeader.trim()
      : typeof authHeader === 'string'
        ? authHeader.replace(/^Bearer\s+/i, '').trim()
        : ''
    : '';
  const remoteIp = getNormalizedRemoteAddress(req);

  let result = null;
  const cached = clientDeviceIdCache.get(req);
  if (
    cached &&
    cached.stateVersion === stateVersion &&
    cached.cookieHeader === cookieHeader &&
    cached.authHeader === authHeader &&
    cached.deviceTokenHeader === deviceTokenHeader &&
    cached.allowDlToken === allowDlToken &&
    cached.dlToken === dlToken &&
    cached.allowShortcutToken === allowShortcutToken &&
    cached.rawShortcutToken === rawShortcutToken &&
    cached.remoteIp === remoteIp
  ) {
    result = cached.result;
  } else {
    const session = extractVerifiedSession(req);
    if (isCurrentSession(session) && session.deviceId) {
      result = String(session.deviceId).trim();
    } else {
      const deviceIdentity = extractVerifiedDeviceToken(req);
      if (deviceIdentity && deviceIdentity.deviceId) {
        result = String(deviceIdentity.deviceId).trim();
      } else {
        // Always verify tokens outside user-controlled presence checks
        const dlPayload = verifyDownloadToken(dlToken, remoteIp);
        if (dlPayload && dlPayload.deviceId) {
          result = String(dlPayload.deviceId).trim();
        } else {
          const shortcutPayload = verifyShortcutToken(
            rawShortcutToken,
            remoteIp,
          );
          if (shortcutPayload && shortcutPayload.deviceId) {
            result = String(shortcutPayload.deviceId).trim();
          }
        }
      }
    }

    clientDeviceIdCache.set(req, {
      stateVersion,
      cookieHeader,
      authHeader,
      deviceTokenHeader,
      allowDlToken,
      dlToken,
      allowShortcutToken,
      rawShortcutToken,
      remoteIp,
      result,
    });
  }

  if (!result) {
    return null;
  }

  if (remoteIp && isDeviceIdBoundToOtherIp(result, remoteIp)) {
    return null;
  }

  return result;
}

module.exports = {
  bindDeviceRegistryStateStore,
  checkAndRecordDeviceRegistrationRate,
  resetDeviceRegistrationRateLimit,
  isDeviceIdBoundToOtherIp,
  registerActiveDeviceIp,
  unregisterActiveDeviceIp,
  recordFailedPinAttempt,
  resetPinAttempts,
  getPinLockoutInfo,
  flushLockouts,
  getClientDeviceId,
};
