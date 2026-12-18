const crypto = require('crypto');
const { verifyPinTimingSafe } = require('./session');
const { getNormalizedRemoteAddress } = require('./networkOrigin');

// Dedicated per-boot secret strictly isolated from SESSION_SECRET so share
// tokens and PIN access grants can never be verified as office_user sessions.
const SHARE_LINK_SECRET = crypto.randomBytes(32).toString('hex');

const EXPIRY_PRESETS_MS = Object.freeze({
  '15m': 15 * 60 * 1000,
  '1h': 60 * 60 * 1000,
  '24h': 24 * 60 * 60 * 1000,
});

const DEFAULT_EXPIRY_KEY = '1h';
const MIN_EXPIRY_MS = 60 * 1000;
const MAX_EXPIRY_MS = 24 * 60 * 60 * 1000;
const SHARE_DOWNLOAD_LEASE_TTL_MS = 5 * 60 * 1000;
const SHARE_PIN_GRANT_TTL_MS = 15 * 60 * 1000;
const MAX_ACTIVE_LINKS = 2000;
const MAX_ACTIVE_LINKS_PER_CLIENT = 50;
const MAX_SSE_PER_TOKEN = 20;
const MAX_SSE_PER_IP = 15;
const MAX_SSE_TOTAL = 200;
const SSE_HEARTBEAT_INTERVAL_MS = 25 * 1000;

/** @type {Map<string, object>} */
const shareLinksById = new Map();

/** @type {Map<string, { expiresAt: number, ranges: Array<[number, number]> }>} */
const activeShareDownloadGrants = new Map();

/** @type {Map<string, Set<object>>} */
const sseSubscribersByLinkId = new Map();

/** @type {Map<string, number>} */
const sseConnectionCountByIp = new Map();

let totalSseConnections = 0;

/** @type {((event: object) => void) | null} */
let shareLinksChangeListener = null;

function setShareLinksChangeListener(listener) {
  shareLinksChangeListener = typeof listener === 'function' ? listener : null;
}

function emitShareLinksChanged(event) {
  if (typeof shareLinksChangeListener === 'function') {
    try {
      shareLinksChangeListener(event);
    } catch (_) {
      // Never allow broadcast listener errors to break share link mutations
    }
  }
}

function writeSseStatusEvent(res, payload) {
  if (!res || res.writableEnded || res.destroyed) return false;
  try {
    res.write(`event: status\ndata: ${JSON.stringify(payload)}\n\n`);
    if (typeof res.flush === 'function') {
      res.flush();
    }
    return true;
  } catch (_) {
    return false;
  }
}

function removeSseSubscriber(sub) {
  if (!sub || sub.closed) return;
  sub.closed = true;
  if (sub.expiryTimer) {
    clearTimeout(sub.expiryTimer);
    sub.expiryTimer = null;
  }
  if (sub.heartbeatTimer) {
    clearInterval(sub.heartbeatTimer);
    sub.heartbeatTimer = null;
  }
  const set = sseSubscribersByLinkId.get(sub.linkId);
  if (set) {
    set.delete(sub);
    if (set.size === 0) {
      sseSubscribersByLinkId.delete(sub.linkId);
    }
  }
  if (sub.ipKey) {
    const prev = sseConnectionCountByIp.get(sub.ipKey) || 0;
    if (prev <= 1) {
      sseConnectionCountByIp.delete(sub.ipKey);
    } else {
      sseConnectionCountByIp.set(sub.ipKey, prev - 1);
    }
  }
  totalSseConnections = Math.max(0, totalSseConnections - 1);
}

function scheduleSseExpiryTimer(sub, expiresAt) {
  if (sub.expiryTimer) {
    clearTimeout(sub.expiryTimer);
    sub.expiryTimer = null;
  }
  if (sub.closed) return;
  const remainingMs = Math.max(0, expiresAt - Date.now());
  const delayMs = Math.min(remainingMs, 2147483647);
  sub.expiryTimer = setTimeout(() => {
    sub.expiryTimer = null;
    if (sub.closed) return;
    const link = shareLinksById.get(sub.linkId);
    if (link && !link.revoked && Date.now() < link.expiresAt) {
      scheduleSseExpiryTimer(sub, link.expiresAt);
      return;
    }
    writeSseStatusEvent(sub.res, { status: 'expired' });
    closeSseSubscriber(sub);
  }, delayMs);
  sub.expiryTimer.unref?.();
}

function closeSseSubscriber(sub) {
  if (!sub) return;
  const res = sub.res;
  removeSseSubscriber(sub);
  if (res && !res.writableEnded && !res.destroyed) {
    try {
      res.end();
    } catch (_) {}
  }
}

function subscribeShareLinkSse(link, clientIp, res) {
  const ipKey = normalizeIpForGrant(clientIp) || 'anon';
  const existingForLink = sseSubscribersByLinkId.get(link.id);
  const tokenCount = existingForLink ? existingForLink.size : 0;
  const ipCount = sseConnectionCountByIp.get(ipKey) || 0;

  if (totalSseConnections >= MAX_SSE_TOTAL || tokenCount >= MAX_SSE_PER_TOKEN || ipCount >= MAX_SSE_PER_IP) {
    return { ok: false, status: 429, error: 'Too many active status connections' };
  }

  const sub = {
    linkId: link.id,
    ipKey,
    res,
    closed: false,
    expiryTimer: null,
    heartbeatTimer: null,
  };

  let set = existingForLink;
  if (!set) {
    set = new Set();
    sseSubscribersByLinkId.set(link.id, set);
  }
  set.add(sub);
  sseConnectionCountByIp.set(ipKey, ipCount + 1);
  totalSseConnections += 1;

  scheduleSseExpiryTimer(sub, link.expiresAt);

  sub.heartbeatTimer = setInterval(() => {
    if (sub.closed || res.writableEnded || res.destroyed) {
      removeSseSubscriber(sub);
      return;
    }
    try {
      res.write(': ping\n\n');
      if (typeof res.flush === 'function') {
        res.flush();
      }
    } catch (_) {
      removeSseSubscriber(sub);
    }
  }, SSE_HEARTBEAT_INTERVAL_MS);
  sub.heartbeatTimer.unref?.();

  return {
    ok: true,
    unsubscribe: () => removeSseSubscriber(sub),
  };
}

function notifyShareLinkSubscribers(linkId, payload, { close = false, nextExpiresAt = null } = {}) {
  const set = sseSubscribersByLinkId.get(linkId);
  if (!set || set.size === 0) return;
  for (const sub of Array.from(set)) {
    if (sub.closed) continue;
    if (typeof nextExpiresAt === 'number' && !close) {
      scheduleSseExpiryTimer(sub, nextExpiresAt);
    }
    writeSseStatusEvent(sub.res, payload);
    if (close) {
      closeSseSubscriber(sub);
    }
  }
}

function closeAllSseSubscribers() {
  for (const set of Array.from(sseSubscribersByLinkId.values())) {
    for (const sub of Array.from(set)) {
      closeSseSubscriber(sub);
    }
  }
  sseSubscribersByLinkId.clear();
  sseConnectionCountByIp.clear();
  totalSseConnections = 0;
}

// Periodic cleanup of expired download leases
setInterval(() => {
  const now = Date.now();
  for (const [key, grant] of activeShareDownloadGrants.entries()) {
    if (grant.expiresAt <= now) {
      activeShareDownloadGrants.delete(key);
    }
  }
}, 60 * 1000).unref?.();

function normalizeCanonicalRelPath(relPath) {
  if (typeof relPath !== 'string') return '';
  const normalized = relPath.replaceAll('\\', '/');
  let start = 0;
  let end = normalized.length;
  while (start < end && normalized[start] === '/') start++;
  while (end > start && normalized[end - 1] === '/') end--;
  return normalized.slice(start, end);
}

function resolveExpiryDuration(expiresIn) {
  if (typeof expiresIn === 'string') {
    const key = expiresIn.trim().toLowerCase();
    if (Object.prototype.hasOwnProperty.call(EXPIRY_PRESETS_MS, key)) {
      return { key, ms: EXPIRY_PRESETS_MS[key] };
    }
  }
  if (typeof expiresIn === 'number' && Number.isFinite(expiresIn)) {
    const clamped = Math.max(MIN_EXPIRY_MS, Math.min(MAX_EXPIRY_MS, Math.floor(expiresIn)));
    const matchedKey = Object.entries(EXPIRY_PRESETS_MS).find(([, ms]) => ms === clamped)?.[0] || 'custom';
    return { key: matchedKey, ms: clamped };
  }
  return { key: DEFAULT_EXPIRY_KEY, ms: EXPIRY_PRESETS_MS[DEFAULT_EXPIRY_KEY] };
}

function generateSharePin() {
  return String(crypto.randomInt(1000, 10000));
}

function signLinkId(id) {
  return crypto
    .createHmac('sha256', SHARE_LINK_SECRET)
    .update(`share_link:${id}`)
    .digest('base64url')
    .slice(0, 16);
}

function verifyLinkSignature(id, sig) {
  if (typeof id !== 'string' || typeof sig !== 'string' || !id || !sig) return false;
  const expected = signLinkId(id);
  const sigBuf = Buffer.from(sig, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  return sigBuf.length === expectedBuf.length && crypto.timingSafeEqual(sigBuf, expectedBuf);
}

function hasAnyActiveDownloadLeaseForLink(linkId, now = Date.now()) {
  const suffix = `|${linkId}`;
  for (const [key, grant] of activeShareDownloadGrants.entries()) {
    if (key.endsWith(suffix) && grant.expiresAt > now) {
      return true;
    }
  }
  return false;
}

function isLinkActiveForQuota(rec, now = Date.now()) {
  if (!rec) return false;
  if (rec.revoked) return false;
  if (rec.expiresAt <= now) return false;
  if (rec.singleUse && rec.downloadCount >= 1) return false;
  return true;
}

function isLinkStaleForPruning(rec, now = Date.now()) {
  if (!rec) return true;
  if (rec.revoked) return true;
  if (rec.expiresAt <= now) return true;
  if (rec.singleUse && rec.downloadCount >= 1 && !hasAnyActiveDownloadLeaseForLink(rec.id, now)) {
    return true;
  }
  return false;
}

function getNonHostOwnerKey(createdBy) {
  if (createdBy && createdBy.isHost) return null;
  const deviceId = createdBy && typeof createdBy.deviceId === 'string' ? createdBy.deviceId.trim() : '';
  if (deviceId) return `device:${deviceId}`;
  const normalizedIp = normalizeIpForGrant(createdBy && createdBy.ip);
  if (normalizedIp) return `ip:${normalizedIp}`;
  return 'ip:unknown';
}

function createShareLinkError(code, status, message, limit) {
  const err = new Error(message);
  err.code = code;
  err.status = status;
  err.limit = limit;
  return err;
}

function pruneStaleLinks(now = Date.now()) {
  if (shareLinksById.size < MAX_ACTIVE_LINKS) return;
  for (const [id, rec] of shareLinksById.entries()) {
    if (isLinkStaleForPruning(rec, now)) {
      shareLinksById.delete(id);
      clearLeasesForLink(id);
    }
  }
}

function createShareLink({
  relPath,
  isDirectory = false,
  name,
  size = 0,
  fileCount = null,
  expiresIn = DEFAULT_EXPIRY_KEY,
  requirePin = false,
  pin = null,
  singleUse = false,
  createdBy = null,
}) {
  const canonicalRelPath = normalizeCanonicalRelPath(relPath);
  if (!canonicalRelPath) {
    throw new Error('Invalid share target path');
  }

  const now = Date.now();
  pruneStaleLinks(now);

  const normalizedCreatedBy = {
    isHost: Boolean(createdBy && createdBy.isHost),
    deviceId: createdBy && typeof createdBy.deviceId === 'string' && createdBy.deviceId.trim()
      ? createdBy.deviceId.trim()
      : null,
    ip: createdBy && createdBy.ip ? String(createdBy.ip) : null,
  };

  if (!normalizedCreatedBy.isHost) {
    const ownerKey = getNonHostOwnerKey(normalizedCreatedBy);
    let activeForOwner = 0;
    for (const rec of shareLinksById.values()) {
      if (!isLinkActiveForQuota(rec, now)) continue;
      if (getNonHostOwnerKey(rec.createdBy) === ownerKey) {
        activeForOwner += 1;
        if (activeForOwner >= MAX_ACTIVE_LINKS_PER_CLIENT) {
          throw createShareLinkError(
            'SHARE_LINK_QUOTA_EXCEEDED',
            429,
            `Active share link limit reached (${MAX_ACTIVE_LINKS_PER_CLIENT} per client). Revoke an existing link to create a new one.`,
            MAX_ACTIVE_LINKS_PER_CLIENT
          );
        }
      }
    }
  }

  if (shareLinksById.size >= MAX_ACTIVE_LINKS) {
    if (normalizedCreatedBy.isHost) {
      for (const [existingId, existingRec] of shareLinksById.entries()) {
        if (shareLinksById.size < MAX_ACTIVE_LINKS) break;
        if (!existingRec.createdBy || !existingRec.createdBy.isHost) {
          shareLinksById.delete(existingId);
          clearLeasesForLink(existingId);
        }
      }
    }
    if (shareLinksById.size >= MAX_ACTIVE_LINKS) {
      throw createShareLinkError(
        'SHARE_LINK_CAPACITY_REACHED',
        503,
        'Share link store capacity reached. Please revoke unused links or try again later.',
        MAX_ACTIVE_LINKS
      );
    }
  }

  const { key: expiresInKey, ms: ttlMs } = resolveExpiryDuration(expiresIn);

  let resolvedPin = null;
  if (requirePin) {
    if (typeof pin === 'string' && /^\d{4}$/.test(pin.trim())) {
      resolvedPin = pin.trim();
    } else {
      resolvedPin = generateSharePin();
    }
  }

  const id = crypto.randomBytes(6).toString('base64url');
  const sig = signLinkId(id);
  const token = `${id}.${sig}`;

  const record = {
    id,
    token,
    relPath: canonicalRelPath,
    name: name || canonicalRelPath.split('/').pop() || canonicalRelPath,
    isDirectory: Boolean(isDirectory),
    size: Number(size) || 0,
    fileCount: isDirectory ? (Number.isFinite(fileCount) ? Number(fileCount) : 0) : null,
    createdAt: now,
    expiresAt: now + ttlMs,
    expiresIn: expiresInKey,
    requirePin: Boolean(resolvedPin),
    pin: resolvedPin,
    pinVersion: 0,
    singleUse: Boolean(singleUse),
    downloadCount: 0,
    revoked: false,
    revokedReason: null,
    createdBy: normalizedCreatedBy,
  };

  shareLinksById.set(id, record);
  return record;
}

function updateShareLink(
  id,
  { expiresIn, requirePin, pin, regeneratePin = false, singleUse } = {},
  { isHost = false, deviceId = null } = {}
) {
  const link = getShareLinkById(id);
  if (!link) {
    return { ok: false, status: 404, error: 'Share link not found' };
  }
  if (!isHost) {
    if (!deviceId || link.createdBy.deviceId !== deviceId) {
      return { ok: false, status: 403, error: 'Only the host or link creator can update this share link' };
    }
  }
  if (link.revoked || Date.now() > link.expiresAt || (link.singleUse && link.downloadCount >= 1)) {
    return { ok: false, status: 410, error: 'This share link is no longer active' };
  }

  let expiryChanged = false;
  let pinChanged = false;
  let singleUseChanged = false;

  if (requirePin !== undefined) {
    const nextRequirePin = Boolean(requirePin);
    if (nextRequirePin) {
      const customPin = typeof pin === 'string' && pin.trim() ? pin.trim() : null;
      if (customPin && !/^\d{4}$/.test(customPin)) {
        return { ok: false, status: 400, error: 'PIN must be exactly 4 digits' };
      }
      if (customPin) {
        if (link.pin !== customPin || !link.requirePin) {
          link.pin = customPin;
          pinChanged = true;
        }
      } else if (regeneratePin || !link.pin) {
        let nextPin = generateSharePin();
        if (link.pin && nextPin === link.pin) {
          nextPin = generateSharePin();
        }
        link.pin = nextPin;
        pinChanged = true;
      }
      if (!link.requirePin) {
        pinChanged = true;
      }
      link.requirePin = true;
    } else {
      if (link.requirePin || link.pin !== null) {
        pinChanged = true;
      }
      link.requirePin = false;
      link.pin = null;
    }
  } else if (regeneratePin && link.requirePin) {
    let nextPin = generateSharePin();
    if (link.pin && nextPin === link.pin) {
      nextPin = generateSharePin();
    }
    link.pin = nextPin;
    pinChanged = true;
  }

  if (pinChanged) {
    link.pinVersion = (link.pinVersion || 0) + 1;
  }

  if (expiresIn !== undefined) {
    const { key: expiresInKey, ms: ttlMs } = resolveExpiryDuration(expiresIn);
    link.expiresIn = expiresInKey;
    link.expiresAt = Date.now() + ttlMs;
    expiryChanged = true;
  }

  if (singleUse !== undefined) {
    const nextSingleUse = Boolean(singleUse);
    if (link.singleUse !== nextSingleUse) {
      link.singleUse = nextSingleUse;
      singleUseChanged = true;
    }
  }

  return { ok: true, link, expiryChanged, pinChanged, singleUseChanged };
}

function getShareLinkById(id) {
  if (typeof id !== 'string' || !id) return null;
  return shareLinksById.get(id) || null;
}

/**
 * Cryptographically verifies a share link token and evaluates its status.
 * Returns { ok: true, link } or { ok: false, status: 'not_found'|'revoked'|'expired'|'exhausted', httpStatus, error }.
 */
function resolveShareToken(token, { allowExhaustedWithLease = false, req = null } = {}) {
  if (typeof token !== 'string' || !token) {
    return { ok: false, status: 'not_found', httpStatus: 404, error: 'Share link not found' };
  }
  const parts = token.split('.');
  if (parts.length !== 2) {
    return { ok: false, status: 'not_found', httpStatus: 404, error: 'Share link not found' };
  }
  const [id, sig] = parts;
  if (!verifyLinkSignature(id, sig)) {
    return { ok: false, status: 'not_found', httpStatus: 404, error: 'Share link not found' };
  }

  const link = shareLinksById.get(id);
  if (!link) {
    return { ok: false, status: 'not_found', httpStatus: 404, error: 'Share link not found' };
  }

  if (link.revoked) {
    const isUnavailable = link.revokedReason === 'target_removed';
    return {
      ok: false,
      status: isUnavailable ? 'unavailable' : 'revoked',
      httpStatus: 410,
      error: isUnavailable ? 'The shared item is no longer available' : 'This share link has been revoked',
    };
  }

  if (Date.now() > link.expiresAt) {
    return { ok: false, status: 'expired', httpStatus: 410, error: 'This share link has expired' };
  }

  if (link.singleUse && link.downloadCount >= 1) {
    if (allowExhaustedWithLease && req && hasActiveShareDownloadLease(req, link.id)) {
      return { ok: true, link };
    }
    return {
      ok: false,
      status: 'exhausted',
      httpStatus: 410,
      error: 'This single-use share link has already been downloaded',
    };
  }

  return { ok: true, link };
}

function verifyShareLinkPin(link, candidatePin) {
  if (!link || !link.requirePin || !link.pin) return true;
  return verifyPinTimingSafe(candidatePin, link.pin);
}

function normalizeIpForGrant(ip) {
  if (!ip) return '';
  return String(ip).trim().toLowerCase().replace(/^::ffff:/, '');
}

/**
 * Issues a short-lived signed PIN verification token scoped strictly to one share link and client IP.
 * Never mints an office_user session.
 */
function issueSharePinAccessToken(link, clientIp) {
  const now = Date.now();
  const payload = {
    sub: 'share_pin_grant',
    linkId: link.id,
    pv: typeof link.pinVersion === 'number' ? link.pinVersion : 0,
    ip: normalizeIpForGrant(clientIp) || null,
    iat: now,
    exp: Math.min(link.expiresAt, now + SHARE_PIN_GRANT_TTL_MS),
  };
  const raw = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto
    .createHmac('sha256', SHARE_LINK_SECRET)
    .update(`share_pin_grant:${raw}`)
    .digest('base64url');
  return `${raw}.${sig}`;
}

function verifySharePinAccessToken(accessToken, expectedLinkId, clientIp, expectedPinVersion = null) {
  if (typeof accessToken !== 'string' || !accessToken || !expectedLinkId) return false;
  try {
    const parts = accessToken.split('.');
    if (parts.length !== 2) return false;
    const [raw, sig] = parts;
    if (!raw || !sig) return false;

    const expectedSig = crypto
      .createHmac('sha256', SHARE_LINK_SECRET)
      .update(`share_pin_grant:${raw}`)
      .digest('base64url');
    const sigBuf = Buffer.from(sig, 'utf8');
    const expectedBuf = Buffer.from(expectedSig, 'utf8');
    if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
      return false;
    }

    const payload = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (!payload || payload.sub !== 'share_pin_grant') return false;
    if (payload.linkId !== expectedLinkId) return false;
    if (typeof expectedPinVersion === 'number' && payload.pv !== expectedPinVersion) return false;
    if (typeof payload.exp !== 'number' || Date.now() > payload.exp) return false;
    if (payload.ip && clientIp && normalizeIpForGrant(payload.ip) !== normalizeIpForGrant(clientIp)) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function getShareDownloadLeaseKey(req, linkId) {
  const ip = getNormalizedRemoteAddress(req) || 'anon';
  return `${ip}|${linkId}`;
}

function hasActiveShareDownloadLease(req, linkId) {
  const key = getShareDownloadLeaseKey(req, linkId);
  const grant = activeShareDownloadGrants.get(key);
  return Boolean(grant && grant.expiresAt > Date.now());
}

/**
 * Single-use download quota consumer matching consumeTargetedDownload in server/routes/files.js.
 * Groups parallel non-overlapping HTTP Range requests from the same client into 1 logical download lease.
 */
function consumeShareDownload(req, link, range = null) {
  if (!link) return false;
  if (req && req.method === 'HEAD') return true;
  if (!link.singleUse) {
    link.downloadCount = (link.downloadCount || 0) + 1;
    return true;
  }

  const leaseKey = getShareDownloadLeaseKey(req, link.id);
  const grant = activeShareDownloadGrants.get(leaseKey);

  if (
    range &&
    grant &&
    grant.expiresAt > Date.now() &&
    !grant.ranges.some(([start, end]) => range.start <= end && range.end >= start)
  ) {
    grant.ranges.push([range.start, range.end]);
    grant.expiresAt = Date.now() + SHARE_DOWNLOAD_LEASE_TTL_MS;
    return true;
  }

  if (link.downloadCount >= 1) {
    return false;
  }

  link.downloadCount = (link.downloadCount || 0) + 1;
  if (range) {
    activeShareDownloadGrants.set(leaseKey, {
      expiresAt: Date.now() + SHARE_DOWNLOAD_LEASE_TTL_MS,
      ranges: [[range.start, range.end]],
    });
  }
  return true;
}

function clearLeasesForLink(linkId) {
  const suffix = `|${linkId}`;
  for (const key of activeShareDownloadGrants.keys()) {
    if (key.endsWith(suffix)) {
      activeShareDownloadGrants.delete(key);
    }
  }
}

function revokeShareLink(id, { isHost = false, deviceId = null, reason = 'revoked' } = {}) {
  const link = getShareLinkById(id);
  if (!link) {
    return { ok: false, status: 404, error: 'Share link not found' };
  }
  if (!isHost) {
    if (!deviceId || link.createdBy.deviceId !== deviceId) {
      return { ok: false, status: 403, error: 'Only the host or link creator can revoke this share link' };
    }
  }
  link.revoked = true;
  link.revokedReason = reason;
  clearLeasesForLink(link.id);
  const status = reason === 'target_removed' ? 'unavailable' : 'revoked';
  notifyShareLinkSubscribers(link.id, { status }, { close: true });
  return { ok: true, link };
}

function normalizeMatchPath(relPath, caseInsensitive = false) {
  const canonical = normalizeCanonicalRelPath(relPath);
  if (!canonical) return '';
  return caseInsensitive ? canonical.normalize('NFC').toLowerCase() : canonical;
}

function invalidateShareLinksForPath(relPath, options = {}) {
  const caseInsensitive = typeof options === 'boolean'
    ? options
    : Boolean(options && options.caseInsensitive);
  const target = normalizeMatchPath(relPath, caseInsensitive);
  if (!target) return 0;
  const targetPrefix = `${target}/`;
  let invalidated = 0;
  for (const link of shareLinksById.values()) {
    if (link.revoked) continue;
    const linkPath = normalizeMatchPath(link.relPath, caseInsensitive);
    if (linkPath === target || linkPath.startsWith(targetPrefix)) {
      link.revoked = true;
      link.revokedReason = 'target_removed';
      clearLeasesForLink(link.id);
      notifyShareLinkSubscribers(link.id, { status: 'unavailable' }, { close: true });
      invalidated++;
    }
  }
  if (invalidated > 0) {
    emitShareLinksChanged({
      type: 'share_links_updated',
      action: 'invalidated',
      path: target,
    });
  }
  return invalidated;
}

function listShareLinks({ relPath = null, isHost = false, deviceId = null } = {}) {
  const now = Date.now();
  const filterPath = relPath ? normalizeCanonicalRelPath(relPath) : null;
  const results = [];

  for (const link of shareLinksById.values()) {
    if (link.revoked) continue;
    if (link.expiresAt <= now) continue;
    if (link.singleUse && link.downloadCount >= 1) continue;
    if (filterPath && link.relPath !== filterPath) continue;
    if (!isHost && (!deviceId || link.createdBy.deviceId !== deviceId)) continue;
    results.push(serializeShareLinkForOwner(link));
  }

  results.sort((a, b) => b.createdAt - a.createdAt);
  return results;
}

function serializeShareLinkForOwner(link) {
  return {
    id: link.id,
    token: link.token,
    sharePath: `/s/${link.token}`,
    path: link.relPath,
    name: link.name,
    isDirectory: link.isDirectory,
    size: link.size,
    fileCount: link.fileCount,
    createdAt: link.createdAt,
    expiresAt: link.expiresAt,
    expiresIn: link.expiresIn,
    requirePin: link.requirePin,
    pin: link.pin,
    singleUse: link.singleUse,
    downloadCount: link.downloadCount,
    revoked: link.revoked,
  };
}

function clearShareLinks() {
  closeAllSseSubscribers();
  shareLinksById.clear();
  activeShareDownloadGrants.clear();
}

module.exports = {
  EXPIRY_PRESETS_MS,
  MAX_ACTIVE_LINKS,
  MAX_ACTIVE_LINKS_PER_CLIENT,
  MAX_SSE_PER_TOKEN,
  MAX_SSE_PER_IP,
  MAX_SSE_TOTAL,
  normalizeCanonicalRelPath,
  createShareLink,
  updateShareLink,
  getShareLinkById,
  resolveShareToken,
  verifyShareLinkPin,
  issueSharePinAccessToken,
  verifySharePinAccessToken,
  hasActiveShareDownloadLease,
  consumeShareDownload,
  revokeShareLink,
  invalidateShareLinksForPath,
  listShareLinks,
  serializeShareLinkForOwner,
  clearShareLinks,
  setShareLinksChangeListener,
  emitShareLinksChanged,
  subscribeShareLinkSse,
  notifyShareLinkSubscribers,
  writeSseStatusEvent,
};
