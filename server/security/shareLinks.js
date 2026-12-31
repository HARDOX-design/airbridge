const crypto = require('crypto');
const { verifyPinTimingSafe } = require('./session');
const { getNormalizedRemoteAddress } = require('./networkOrigin');
const { normalizeManifestRelativePath } = require('./vaultPaths');
const {
  createRangeGrant,
  insertCommittedRange,
  reserveInFlightRange,
  commitInFlightRange,
  releaseInFlightRange,
} = require('../lib/rangeIntervals');

// Dedicated per-boot secret strictly isolated from SESSION_SECRET so share
// tokens and PIN access grants can never be verified as office_user sessions.
const SHARE_LINK_SECRET = crypto.randomBytes(32).toString('hex');

const EXPIRY_PRESETS_MS = Object.freeze({
  '15m': 15 * 60 * 1000,
  '1h': 60 * 60 * 1000,
  '24h': 24 * 60 * 60 * 1000,
  '3d': 3 * 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
});

const DEFAULT_EXPIRY_KEY = '1h';
const MIN_EXPIRY_MS = 60 * 1000;
const MAX_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_DOWNLOAD_LIMIT = 1000;
const SHARE_DOWNLOAD_LEASE_TTL_MS = 5 * 60 * 1000;
const MAX_ACTIVE_DOWNLOAD_LEASES = 10000;
const SHARE_PIN_GRANT_TTL_MS = 15 * 60 * 1000;
const SHARE_APPROVAL_GRANT_TTL_MS = 5 * 60 * 1000;
const PENDING_REQUEST_TTL_MS = 2 * 60 * 1000;
const MAX_PENDING_REQUESTS_PER_LINK = 50;
const MAX_SHARE_UPLOAD_FILES = 200;
const MAX_ACTIVE_LINKS = 2000;
const MAX_ACTIVE_LINKS_PER_CLIENT = 50;
const MAX_SSE_PER_TOKEN = 20;
const MAX_SSE_PER_IP = 15;
const MAX_SSE_TOTAL = 200;
const SSE_HEARTBEAT_INTERVAL_MS = 25 * 1000;

/** @type {Map<string, object>} */
const shareLinksById = new Map();

/** @type {Map<string, Map<string, { expiresAt: number, committedRanges: Array<[number, number]>, inFlight: Map<number, [number, number]> }>>} */
const activeShareDownloadGrantsByLink = new Map();

/** @type {Map<object, { linkId: string, ip: string }>} */
const leaseFifoOrder = new Map();

let activeShareDownloadLeaseCount = 0;

/** @type {Map<string, Set<object>>} */
const sseSubscribersByLinkId = new Map();

/** @type {Map<string, ReturnType<typeof setTimeout>>} */
const ephemeralExpiryTimers = new Map();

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
    } catch {
      // Never allow broadcast listener errors to break share link mutations
    }
  }
}

function computeUploadManifestDigest(files, fileCount, totalSize) {
  const canonical = JSON.stringify({
    files: [...files].sort(),
    fileCount,
    totalSize,
  });
  return crypto.createHash('sha256').update(canonical).digest('base64url');
}

function normalizeShareUploadManifest({
  fileNames,
  fileCount,
  totalSize,
} = {}) {
  if (!Array.isArray(fileNames) || fileNames.length === 0) {
    return {
      ok: false,
      error: 'Upload approval request must include at least one file',
    };
  }
  if (fileNames.length > MAX_SHARE_UPLOAD_FILES) {
    return {
      ok: false,
      error: `Upload approval request cannot exceed ${MAX_SHARE_UPLOAD_FILES} files`,
    };
  }

  const normalizedFiles = [];
  for (const rawName of fileNames) {
    const cleanRel = normalizeManifestRelativePath(rawName);
    if (!cleanRel) {
      return {
        ok: false,
        error:
          'Upload approval request contains an invalid or hidden file path',
      };
    }
    normalizedFiles.push(cleanRel);
  }

  if (fileCount !== undefined && fileCount !== null && fileCount !== '') {
    const parsedCount = Number(fileCount);
    if (
      !Number.isInteger(parsedCount) ||
      parsedCount !== normalizedFiles.length
    ) {
      return {
        ok: false,
        error: 'Upload approval request fileCount does not match fileNames',
      };
    }
  }

  if (
    typeof totalSize !== 'number' ||
    !Number.isSafeInteger(totalSize) ||
    totalSize < 0
  ) {
    return {
      ok: false,
      error:
        'Upload approval request must include a valid non-negative totalSize',
    };
  }

  const normalizedCount = normalizedFiles.length;
  const digest = computeUploadManifestDigest(
    normalizedFiles,
    normalizedCount,
    totalSize,
  );
  return {
    ok: true,
    manifest: {
      files: normalizedFiles,
      fileCount: normalizedCount,
      totalSize,
      digest,
    },
  };
}

function isApprovedGrantStillActive(reqRec, now) {
  if (!reqRec || reqRec.status !== 'approved' || reqRec.consumedAt)
    return false;
  if (reqRec.inUse) return true;
  const grantExpiresAt =
    typeof reqRec.grantExpiresAt === 'number'
      ? reqRec.grantExpiresAt
      : (reqRec.decidedAt || reqRec.createdAt) + SHARE_APPROVAL_GRANT_TTL_MS;
  return grantExpiresAt > now;
}

function prunePendingRequestsForLink(link, now = Date.now()) {
  if (!link || !(link.pendingRequests instanceof Map)) return;
  for (const [reqId, reqRec] of link.pendingRequests.entries()) {
    if (reqRec.status === 'pending' && reqRec.expiresAt <= now) {
      reqRec.status = 'expired';
      reqRec.decidedAt = now;
    }
    if (isApprovedGrantStillActive(reqRec, now)) {
      continue;
    }
    const baseTime =
      reqRec.consumedAt ||
      reqRec.decidedAt ||
      reqRec.expiresAt ||
      reqRec.createdAt;
    const staleAfter = baseTime + PENDING_REQUEST_TTL_MS;
    if (reqRec.status !== 'pending' && staleAfter <= now) {
      link.pendingRequests.delete(reqId);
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
  } catch {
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
    } catch {}
  }
}

function subscribeShareLinkSse(link, clientIp, res) {
  const ipKey = normalizeIpForGrant(clientIp) || 'anon';
  const existingForLink = sseSubscribersByLinkId.get(link.id);
  const tokenCount = existingForLink ? existingForLink.size : 0;
  const ipCount = sseConnectionCountByIp.get(ipKey) || 0;

  if (
    totalSseConnections >= MAX_SSE_TOTAL ||
    tokenCount >= MAX_SSE_PER_TOKEN ||
    ipCount >= MAX_SSE_PER_IP
  ) {
    return {
      ok: false,
      status: 429,
      error: 'Too many active status connections',
    };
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
    } catch {
      removeSseSubscriber(sub);
    }
  }, SSE_HEARTBEAT_INTERVAL_MS);
  sub.heartbeatTimer.unref?.();

  return {
    ok: true,
    unsubscribe: () => removeSseSubscriber(sub),
  };
}

function notifyShareLinkSubscribers(
  linkId,
  payload,
  { close = false, nextExpiresAt = null } = {},
) {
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

function isGrantFullFileCovered(grant) {
  if (
    !grant ||
    typeof grant.fileSize !== 'number' ||
    grant.fileSize <= 0 ||
    !grant.inFlight ||
    grant.inFlight.size > 0
  ) {
    return false;
  }
  return (
    Array.isArray(grant.committedRanges) &&
    grant.committedRanges.length === 1 &&
    grant.committedRanges[0][0] === 0 &&
    grant.committedRanges[0][1] === grant.fileSize - 1
  );
}

function refundUncompletedGrant(linkId, grant) {
  if (!grant || !grant.refundable || grant.completed) return;
  const link = shareLinksById.get(linkId);
  if (!link) return;
  const completed = link.completedDownloads || 0;
  const current = link.downloadCount || 0;
  if (current > completed) {
    link.downloadCount = current - 1;
  }
}

function deleteDownloadLease(
  linkId,
  ip,
  linkGrants,
  grant,
  { refund = false } = {},
) {
  if (linkGrants && linkGrants.delete(ip)) {
    activeShareDownloadLeaseCount -= 1;
    if (linkGrants.size === 0) {
      activeShareDownloadGrantsByLink.delete(linkId);
    }
  }
  if (grant) {
    leaseFifoOrder.delete(grant);
    if (refund) {
      refundUncompletedGrant(linkId, grant);
    }
  }
}

function compactLeaseFifoOrder() {
  if (leaseFifoOrder.size <= activeShareDownloadLeaseCount) return;
  for (const [grant, meta] of leaseFifoOrder.entries()) {
    const linkGrants = activeShareDownloadGrantsByLink.get(meta.linkId);
    if (!linkGrants || linkGrants.get(meta.ip) !== grant) {
      leaseFifoOrder.delete(grant);
    }
  }
}

function evictDownloadLeasesForCapacity(now) {
  // Evict expired leases first (and discard tombstones from O(1) link clears).
  for (const [grant, meta] of leaseFifoOrder.entries()) {
    const linkGrants = activeShareDownloadGrantsByLink.get(meta.linkId);
    if (!linkGrants || linkGrants.get(meta.ip) !== grant) {
      leaseFifoOrder.delete(grant);
      continue;
    }
    if (grant.expiresAt <= now) {
      deleteDownloadLease(meta.linkId, meta.ip, linkGrants, grant, {
        refund: true,
      });
      continue;
    }
    break;
  }

  // If still at capacity, evict the oldest active lease(s).
  while (
    activeShareDownloadLeaseCount >= MAX_ACTIVE_DOWNLOAD_LEASES &&
    leaseFifoOrder.size > 0
  ) {
    const oldest = leaseFifoOrder.entries().next();
    if (oldest.done) break;
    const [grant, meta] = oldest.value;
    const linkGrants = activeShareDownloadGrantsByLink.get(meta.linkId);
    if (!linkGrants || linkGrants.get(meta.ip) !== grant) {
      leaseFifoOrder.delete(grant);
      continue;
    }
    deleteDownloadLease(meta.linkId, meta.ip, linkGrants, grant);
  }
}

function setDownloadLease(linkId, ip, nextGrant, now) {
  let linkGrants = activeShareDownloadGrantsByLink.get(linkId);
  const existingGrant = linkGrants ? linkGrants.get(ip) : undefined;
  if (existingGrant) {
    leaseFifoOrder.delete(existingGrant);
    linkGrants.set(ip, nextGrant);
    leaseFifoOrder.set(nextGrant, { linkId, ip });
    return;
  }

  if (activeShareDownloadLeaseCount >= MAX_ACTIVE_DOWNLOAD_LEASES) {
    evictDownloadLeasesForCapacity(now);
    linkGrants = activeShareDownloadGrantsByLink.get(linkId);
  }

  if (!linkGrants) {
    linkGrants = new Map();
    activeShareDownloadGrantsByLink.set(linkId, linkGrants);
  }
  linkGrants.set(ip, nextGrant);
  activeShareDownloadLeaseCount += 1;
  leaseFifoOrder.set(nextGrant, { linkId, ip });

  if (leaseFifoOrder.size > MAX_ACTIVE_DOWNLOAD_LEASES * 2) {
    compactLeaseFifoOrder();
  }
}

function pruneExpiredDownloadLeases(now = Date.now()) {
  for (const [
    linkId,
    linkGrants,
  ] of activeShareDownloadGrantsByLink.entries()) {
    for (const [ip, grant] of linkGrants.entries()) {
      if (grant.expiresAt <= now) {
        linkGrants.delete(ip);
        leaseFifoOrder.delete(grant);
        activeShareDownloadLeaseCount -= 1;
        refundUncompletedGrant(linkId, grant);
      }
    }
    if (linkGrants.size === 0) {
      activeShareDownloadGrantsByLink.delete(linkId);
    }
  }
  compactLeaseFifoOrder();
}

function clearEphemeralExpiryTimer(linkId) {
  const timer = ephemeralExpiryTimers.get(linkId);
  if (timer) {
    clearTimeout(timer);
    ephemeralExpiryTimers.delete(linkId);
  }
}

function tryExecuteEphemeralPurge(link, now = Date.now()) {
  if (!link || !link.ephemeral || link.mode !== 'send' || link.purged) {
    return false;
  }
  if ((link.activeDownloads || 0) > 0) {
    return false;
  }
  if (hasAnyActiveDownloadLeaseForLink(link.id, now)) {
    return false;
  }
  link.purged = true;
  link.purgeRequested = false;
  clearEphemeralExpiryTimer(link.id);
  if (typeof link.onEphemeralPurge === 'function') {
    Promise.resolve()
      .then(() => link.onEphemeralPurge(link))
      .catch(() => {
        // Never allow background ephemeral purge errors to crash the server
      });
  }
  return true;
}

function requestEphemeralPurge(link) {
  if (!link || !link.ephemeral || link.mode !== 'send' || link.purged) {
    return false;
  }
  link.purgeRequested = true;
  return tryExecuteEphemeralPurge(link);
}

function checkPendingEphemeralPurges(now = Date.now()) {
  for (const link of shareLinksById.values()) {
    if (!link.ephemeral || link.mode !== 'send' || link.purged) continue;
    const isExpired = link.expiresAt <= now;
    const isDone =
      link.purgeRequested ||
      link.revoked ||
      isExpired ||
      isLinkCompletedExhausted(link);
    if (!isDone) continue;
    link.purgeRequested = true;
    tryExecuteEphemeralPurge(link, now);
  }
}

function scheduleEphemeralExpiryTimer(link) {
  if (!link || !link.ephemeral || link.mode !== 'send' || link.purged) return;
  clearEphemeralExpiryTimer(link.id);
  const remainingMs = Math.max(0, link.expiresAt - Date.now());
  const delayMs = Math.min(remainingMs, 2147483647);
  const timer = setTimeout(() => {
    ephemeralExpiryTimers.delete(link.id);
    const current = shareLinksById.get(link.id);
    if (!current || !current.ephemeral || current.purged) return;
    if (Date.now() < current.expiresAt && !current.revoked) {
      scheduleEphemeralExpiryTimer(current);
      return;
    }
    requestEphemeralPurge(current);
  }, delayMs);
  timer.unref?.();
  ephemeralExpiryTimers.set(link.id, timer);
}

function beginShareDownload(link) {
  if (!link) return 0;
  link.activeDownloads = (link.activeDownloads || 0) + 1;
  return link.activeDownloads;
}

function finishShareDownload(
  link,
  { completed = false, leaseMeta = null } = {},
) {
  if (!link) {
    return {
      activeDownloads: 0,
      completedDownloads: 0,
      downloadCount: 0,
      downloadCompleted: false,
      hasActiveLeases: false,
      exhausted: false,
    };
  }
  const now = Date.now();
  link.activeDownloads = Math.max(0, (link.activeDownloads || 0) - 1);

  let downloadCompleted = false;
  if (leaseMeta && leaseMeta.isRange && leaseMeta.grant) {
    const grant = leaseMeta.grant;
    const linkGrants = activeShareDownloadGrantsByLink.get(link.id);
    if (completed) {
      commitInFlightRange(grant, leaseMeta.reservationId);
      grant.expiresAt = now + SHARE_DOWNLOAD_LEASE_TTL_MS;
      if (linkGrants && linkGrants.get(leaseMeta.ip) === grant) {
        leaseFifoOrder.delete(grant);
        leaseFifoOrder.set(grant, { linkId: link.id, ip: leaseMeta.ip });
      }
      if (isGrantFullFileCovered(grant)) {
        grant.completed = true;
        deleteDownloadLease(link.id, leaseMeta.ip, linkGrants, grant, {
          refund: false,
        });
        const currentCompleted = link.completedDownloads || 0;
        const currentStarted = link.downloadCount || 0;
        if (currentStarted > currentCompleted || currentStarted === 0) {
          link.completedDownloads = currentCompleted + 1;
        }
        downloadCompleted = true;
      }
    } else {
      releaseInFlightRange(grant, leaseMeta.reservationId);
      if (grant.committedRanges.length === 0 && grant.inFlight.size === 0) {
        deleteDownloadLease(link.id, leaseMeta.ip, linkGrants, grant, {
          refund: true,
        });
      }
    }
  } else if (completed) {
    const currentCompleted = link.completedDownloads || 0;
    const currentStarted = link.downloadCount || 0;
    if (currentStarted > currentCompleted || currentStarted === 0) {
      link.completedDownloads = currentCompleted + 1;
    }
    downloadCompleted = true;
  } else if (leaseMeta && leaseMeta.refundable) {
    const currentCompleted = link.completedDownloads || 0;
    const currentStarted = link.downloadCount || 0;
    if (currentStarted > currentCompleted) {
      link.downloadCount = currentStarted - 1;
    }
  }

  const hasActiveLeases = hasAnyActiveDownloadLeaseForLink(link.id, now);
  return {
    activeDownloads: link.activeDownloads,
    completedDownloads: link.completedDownloads || 0,
    downloadCount: link.downloadCount || 0,
    downloadCompleted,
    hasActiveLeases,
    exhausted: isLinkCompletedExhausted(link),
  };
}

function pathsOverlap(pathA, pathB) {
  if (!pathA || !pathB) return false;
  return (
    pathA === pathB ||
    pathA.startsWith(`${pathB}/`) ||
    pathB.startsWith(`${pathA}/`)
  );
}

function isPathReferencedByOtherActiveShareLink(
  excludeLinkId,
  relPath,
  { caseInsensitive = false } = {},
) {
  const target = normalizeMatchPath(relPath, caseInsensitive);
  if (!target) return false;
  const now = Date.now();
  for (const other of shareLinksById.values()) {
    if (!other || other.id === excludeLinkId) continue;
    if (other.mode === 'receive') continue;
    if (other.revoked) continue;
    if (other.expiresAt <= now) continue;
    if (
      isLinkCompletedExhausted(other) &&
      (other.activeDownloads || 0) === 0 &&
      !hasAnyActiveDownloadLeaseForLink(other.id, now)
    )
      continue;
    const otherItems =
      Array.isArray(other.items) && other.items.length > 0
        ? other.items
        : other.relPath
          ? [{ relPath: other.relPath }]
          : [];
    for (const item of otherItems) {
      const otherPath = normalizeMatchPath(item.relPath, caseInsensitive);
      if (pathsOverlap(target, otherPath)) {
        return true;
      }
    }
  }
  return false;
}

// Periodic cleanup of expired download leases and pending approval requests
setInterval(() => {
  const now = Date.now();
  pruneExpiredDownloadLeases(now);
  for (const link of shareLinksById.values()) {
    prunePendingRequestsForLink(link, now);
  }
  checkPendingEphemeralPurges(now);
}, 30 * 1000).unref?.();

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
    if (Object.hasOwn(EXPIRY_PRESETS_MS, key)) {
      return { key, ms: EXPIRY_PRESETS_MS[key] };
    }
  }
  if (typeof expiresIn === 'number' && Number.isFinite(expiresIn)) {
    const clamped = Math.max(
      MIN_EXPIRY_MS,
      Math.min(MAX_EXPIRY_MS, Math.floor(expiresIn)),
    );
    const matchedKey =
      Object.entries(EXPIRY_PRESETS_MS).find(([, ms]) => ms === clamped)?.[0] ||
      'custom';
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
  if (typeof id !== 'string' || typeof sig !== 'string' || !id || !sig)
    return false;
  const expected = signLinkId(id);
  const sigBuf = Buffer.from(sig, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  return (
    sigBuf.length === expectedBuf.length &&
    crypto.timingSafeEqual(sigBuf, expectedBuf)
  );
}

function hasAnyActiveDownloadLeaseForLink(linkId, now = Date.now()) {
  const linkGrants = activeShareDownloadGrantsByLink.get(linkId);
  if (!linkGrants) return false;
  let hasActive = false;
  for (const [ip, grant] of linkGrants.entries()) {
    if (grant.expiresAt > now) {
      hasActive = true;
      continue;
    }
    linkGrants.delete(ip);
    leaseFifoOrder.delete(grant);
    activeShareDownloadLeaseCount -= 1;
    refundUncompletedGrant(linkId, grant);
  }
  if (linkGrants.size === 0) {
    activeShareDownloadGrantsByLink.delete(linkId);
  }
  return hasActive;
}

function normalizeMaxDownloads(maxDownloads, singleUse) {
  if (maxDownloads !== undefined) {
    if (maxDownloads === null || maxDownloads === '') {
      return { ok: true, value: null };
    }
    const parsed =
      typeof maxDownloads === 'number'
        ? maxDownloads
        : typeof maxDownloads === 'string' && maxDownloads.trim() !== ''
          ? Number(maxDownloads.trim())
          : NaN;
    if (
      !Number.isInteger(parsed) ||
      parsed < 1 ||
      parsed > MAX_DOWNLOAD_LIMIT
    ) {
      return {
        ok: false,
        error: `Download limit must be a whole number between 1 and ${MAX_DOWNLOAD_LIMIT}`,
      };
    }
    return { ok: true, value: parsed };
  }
  if (singleUse !== undefined) {
    return { ok: true, value: singleUse ? 1 : null };
  }
  return { ok: true, value: null };
}

function isLinkExhausted(rec) {
  if (!rec) return true;
  const limit =
    typeof rec.maxDownloads === 'number'
      ? rec.maxDownloads
      : rec.singleUse
        ? 1
        : null;
  if (limit === null) return false;
  const used =
    rec.mode === 'receive' ? rec.uploadCount || 0 : rec.downloadCount || 0;
  return used >= limit;
}

function isLinkCompletedExhausted(rec) {
  if (!rec) return true;
  const limit =
    typeof rec.maxDownloads === 'number'
      ? rec.maxDownloads
      : rec.singleUse
        ? 1
        : null;
  if (limit === null) return false;
  const completed =
    rec.mode === 'receive' ? rec.uploadCount || 0 : rec.completedDownloads || 0;
  return completed >= limit;
}

function isLinkActiveForQuota(rec, now = Date.now()) {
  if (!rec) return false;
  if (rec.revoked) return false;
  if (rec.expiresAt <= now) return false;
  if (isLinkExhausted(rec)) return false;
  return true;
}

function isLinkStaleForPruning(rec, now = Date.now()) {
  if (!rec) return true;
  if (rec.revoked) return true;
  if (rec.expiresAt <= now) return true;
  if (isLinkExhausted(rec) && !hasAnyActiveDownloadLeaseForLink(rec.id, now)) {
    return true;
  }
  return false;
}

function getNonHostOwnerKey(createdBy) {
  if (createdBy && createdBy.isHost) return null;
  const deviceId =
    createdBy && typeof createdBy.deviceId === 'string'
      ? createdBy.deviceId.trim()
      : '';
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
  mode = 'send',
  relPath,
  items = null,
  isDirectory = false,
  name,
  size = 0,
  fileCount = null,
  expiresIn = DEFAULT_EXPIRY_KEY,
  requirePin = false,
  pin = null,
  singleUse = false,
  maxDownloads = undefined,
  ephemeral = false,
  onEphemeralPurge = null,
  autoAccept = true,
  createdBy = null,
}) {
  const normalizedMode = mode === 'receive' ? 'receive' : 'send';
  let normalizedItems = [];

  if (normalizedMode === 'send') {
    if (Array.isArray(items) && items.length > 0) {
      const seen = new Set();
      for (const rawItem of items) {
        const canonical = normalizeCanonicalRelPath(rawItem && rawItem.relPath);
        if (!canonical || seen.has(canonical)) continue;
        seen.add(canonical);
        const itemIsDir = Boolean(rawItem.isDirectory);
        normalizedItems.push({
          relPath: canonical,
          name:
            (rawItem.name && String(rawItem.name)) ||
            canonical.split('/').pop() ||
            canonical,
          isDirectory: itemIsDir,
          size: Number(rawItem.size) || 0,
          fileCount: itemIsDir
            ? Number.isFinite(rawItem.fileCount)
              ? Number(rawItem.fileCount)
              : 0
            : null,
        });
      }
      if (normalizedItems.length === 0) {
        throw new Error('Invalid share target path');
      }
    } else {
      const canonicalRelPath = normalizeCanonicalRelPath(relPath);
      if (!canonicalRelPath) {
        throw new Error('Invalid share target path');
      }
      normalizedItems = [
        {
          relPath: canonicalRelPath,
          name: name || canonicalRelPath.split('/').pop() || canonicalRelPath,
          isDirectory: Boolean(isDirectory),
          size: Number(size) || 0,
          fileCount: isDirectory
            ? Number.isFinite(fileCount)
              ? Number(fileCount)
              : 0
            : null,
        },
      ];
    }
  }

  const now = Date.now();
  pruneStaleLinks(now);

  const normalizedCreatedBy = {
    isHost: Boolean(createdBy && createdBy.isHost),
    deviceId:
      createdBy &&
      typeof createdBy.deviceId === 'string' &&
      createdBy.deviceId.trim()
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
            MAX_ACTIVE_LINKS_PER_CLIENT,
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
        MAX_ACTIVE_LINKS,
      );
    }
  }

  const { key: expiresInKey, ms: ttlMs } = resolveExpiryDuration(expiresIn);

  const normalizedLimit = normalizeMaxDownloads(maxDownloads, singleUse);
  if (!normalizedLimit.ok) {
    throw createShareLinkError(
      'INVALID_MAX_DOWNLOADS',
      400,
      normalizedLimit.error,
      MAX_DOWNLOAD_LIMIT,
    );
  }
  const resolvedMaxDownloads = normalizedLimit.value;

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

  const isBundle = normalizedMode === 'send' && normalizedItems.length > 1;
  const primaryItem = normalizedItems[0] || null;
  const totalSize =
    normalizedMode === 'send'
      ? normalizedItems.reduce((sum, item) => sum + (Number(item.size) || 0), 0)
      : 0;
  const resolvedFileCount =
    normalizedMode === 'receive'
      ? null
      : isBundle
        ? normalizedItems.reduce(
            (sum, item) =>
              sum + (item.isDirectory ? Number(item.fileCount) || 0 : 1),
            0,
          )
        : primaryItem && primaryItem.isDirectory
          ? Number.isFinite(primaryItem.fileCount)
            ? Number(primaryItem.fileCount)
            : 0
          : null;

  const resolvedName =
    normalizedMode === 'receive'
      ? name || 'Guest Dropbox'
      : name ||
        (isBundle
          ? `${normalizedItems.length} selected files`
          : primaryItem.name);

  const record = {
    id,
    token,
    mode: normalizedMode,
    relPath: primaryItem ? primaryItem.relPath : '',
    items: normalizedItems,
    isBundle,
    dropFolder: normalizedMode === 'receive' ? `Guest_Drop_${id}` : null,
    name: resolvedName,
    isDirectory:
      normalizedMode === 'send' &&
      !isBundle &&
      Boolean(primaryItem && primaryItem.isDirectory),
    size: totalSize,
    fileCount: resolvedFileCount,
    createdAt: now,
    expiresAt: now + ttlMs,
    expiresIn: expiresInKey,
    requirePin: Boolean(resolvedPin),
    pin: resolvedPin,
    pinVersion: 0,
    maxDownloads: resolvedMaxDownloads,
    singleUse: resolvedMaxDownloads === 1,
    ephemeral: normalizedMode === 'send' && Boolean(ephemeral),
    autoAccept: autoAccept === undefined ? true : Boolean(autoAccept),
    downloadCount: 0,
    completedDownloads: 0,
    activeDownloads: 0,
    purgeRequested: false,
    purged: false,
    onEphemeralPurge:
      normalizedMode === 'send' && typeof onEphemeralPurge === 'function'
        ? onEphemeralPurge
        : null,
    uploadCount: 0,
    uploadedNames: new Set(),
    pendingRequests: new Map(),
    revoked: false,
    revokedReason: null,
    createdBy: normalizedCreatedBy,
  };

  shareLinksById.set(id, record);
  if (record.ephemeral) {
    scheduleEphemeralExpiryTimer(record);
  }
  return record;
}

function updateShareLink(
  id,
  {
    expiresIn,
    requirePin,
    pin,
    regeneratePin = false,
    singleUse,
    maxDownloads,
    autoAccept,
  } = {},
  { isHost = false, deviceId = null } = {},
) {
  const link = getShareLinkById(id);
  if (!link) {
    return { ok: false, status: 404, error: 'Share link not found' };
  }
  if (!isHost) {
    if (!deviceId || link.createdBy.deviceId !== deviceId) {
      return {
        ok: false,
        status: 403,
        error: 'Only the host or link creator can update this share link',
      };
    }
  }
  const now = Date.now();
  const isExhausted = isLinkExhausted(link);
  if (link.revoked || now > link.expiresAt || isExhausted) {
    return {
      ok: false,
      status: 410,
      error: 'This share link is no longer active',
    };
  }

  let expiryChanged = false;
  let pinChanged = false;
  let singleUseChanged = false;
  let maxDownloadsChanged = false;
  let autoAcceptChanged = false;

  let resolvedMaxDownloadsUpdate;
  if (maxDownloads !== undefined || singleUse !== undefined) {
    const normalizedLimit = normalizeMaxDownloads(maxDownloads, singleUse);
    if (!normalizedLimit.ok) {
      return {
        ok: false,
        status: 400,
        error: normalizedLimit.error,
      };
    }
    resolvedMaxDownloadsUpdate = normalizedLimit.value;
  }

  if (requirePin !== undefined) {
    const nextRequirePin = Boolean(requirePin);
    if (nextRequirePin) {
      const customPin =
        typeof pin === 'string' && pin.trim() ? pin.trim() : null;
      if (customPin && !/^\d{4}$/.test(customPin)) {
        return {
          ok: false,
          status: 400,
          error: 'PIN must be exactly 4 digits',
        };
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
    link.expiresAt = now + ttlMs;
    expiryChanged = true;
    if (link.ephemeral) {
      scheduleEphemeralExpiryTimer(link);
    }
  }

  if (resolvedMaxDownloadsUpdate !== undefined) {
    const prevMaxDownloads =
      typeof link.maxDownloads === 'number'
        ? link.maxDownloads
        : link.singleUse
          ? 1
          : null;
    const nextSingleUse = resolvedMaxDownloadsUpdate === 1;
    if (prevMaxDownloads !== resolvedMaxDownloadsUpdate) {
      link.maxDownloads = resolvedMaxDownloadsUpdate;
      maxDownloadsChanged = true;
    }
    if (Boolean(link.singleUse) !== nextSingleUse) {
      link.singleUse = nextSingleUse;
      singleUseChanged = true;
    }
  }

  if (autoAccept !== undefined) {
    const nextAutoAccept = Boolean(autoAccept);
    if (Boolean(link.autoAccept) !== nextAutoAccept) {
      autoAcceptChanged = true;
    }
    link.autoAccept = nextAutoAccept;
    if (nextAutoAccept) {
      prunePendingRequestsForLink(link, now);
      for (const reqRec of link.pendingRequests.values()) {
        if (reqRec.status === 'pending' && reqRec.expiresAt > now) {
          approvePendingAccessRequest(link, reqRec, now, isHost);
        }
      }
    }
  }

  return {
    ok: true,
    link,
    expiryChanged,
    pinChanged,
    singleUseChanged,
    maxDownloadsChanged,
    autoAcceptChanged,
  };
}

function getShareLinkById(id) {
  if (typeof id !== 'string' || !id) return null;
  return shareLinksById.get(id) || null;
}

/**
 * Cryptographically verifies a share link token and evaluates its status.
 * Returns { ok: true, link } or { ok: false, status: 'not_found'|'revoked'|'expired'|'exhausted', httpStatus, error }.
 */
function resolveShareToken(
  token,
  { allowExhaustedWithLease = false, req = null } = {},
) {
  if (typeof token !== 'string' || !token) {
    return {
      ok: false,
      status: 'not_found',
      httpStatus: 404,
      error: 'Share link not found',
    };
  }
  const parts = token.split('.');
  if (parts.length !== 2) {
    return {
      ok: false,
      status: 'not_found',
      httpStatus: 404,
      error: 'Share link not found',
    };
  }
  const [id, sig] = parts;
  if (!verifyLinkSignature(id, sig)) {
    return {
      ok: false,
      status: 'not_found',
      httpStatus: 404,
      error: 'Share link not found',
    };
  }

  const link = shareLinksById.get(id);
  if (!link) {
    return {
      ok: false,
      status: 'not_found',
      httpStatus: 404,
      error: 'Share link not found',
    };
  }

  if (link.revoked) {
    const isUnavailable = link.revokedReason === 'target_removed';
    return {
      ok: false,
      status: isUnavailable ? 'unavailable' : 'revoked',
      httpStatus: 410,
      error: isUnavailable
        ? 'The shared item is no longer available'
        : 'This share link has been revoked',
    };
  }

  if (Date.now() > link.expiresAt) {
    return {
      ok: false,
      status: 'expired',
      httpStatus: 410,
      error: 'This share link has expired',
    };
  }

  if (link.mode === 'receive') {
    if (isLinkExhausted(link)) {
      return {
        ok: false,
        status: 'exhausted',
        mode: 'receive',
        httpStatus: 410,
        error:
          link.maxDownloads === 1
            ? 'This single-use receive link has already been used'
            : 'This receive link has reached its upload limit',
      };
    }
  } else {
    hasAnyActiveDownloadLeaseForLink(link.id);
    if (isLinkExhausted(link)) {
      if (
        allowExhaustedWithLease &&
        req &&
        hasActiveShareDownloadLease(req, link.id)
      ) {
        return { ok: true, link };
      }
      return {
        ok: false,
        status: 'exhausted',
        mode: 'send',
        httpStatus: 410,
        downloadCount: link.downloadCount || 0,
        completedDownloads: link.completedDownloads || 0,
        activeDownloads: link.activeDownloads || 0,
        maxDownloads:
          typeof link.maxDownloads === 'number'
            ? link.maxDownloads
            : link.singleUse
              ? 1
              : null,
        singleUse: Boolean(link.singleUse),
        ephemeral: Boolean(link.ephemeral),
        error:
          link.maxDownloads === 1
            ? 'This single-use share link has already been downloaded'
            : 'This share link has reached its download limit',
      };
    }
  }

  return { ok: true, link };
}

function verifyShareLinkPin(link, candidatePin) {
  if (!link || !link.requirePin || !link.pin) return true;
  return verifyPinTimingSafe(candidatePin, link.pin);
}

function normalizeIpForGrant(ip) {
  if (!ip) return '';
  return String(ip)
    .trim()
    .toLowerCase()
    .replace(/^::ffff:/, '');
}

function signShareGrantToken(subject, payload) {
  const raw = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto
    .createHmac('sha256', SHARE_LINK_SECRET)
    .update(`${subject}:${raw}`)
    .digest('base64url');
  return `${raw}.${sig}`;
}

function parseAndVerifyShareGrantToken(
  token,
  subject,
  expectedLinkId,
  clientIp,
) {
  if (typeof token !== 'string' || !token || !expectedLinkId) return null;
  try {
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [raw, sig] = parts;
    if (!raw || !sig) return null;

    const expectedSig = crypto
      .createHmac('sha256', SHARE_LINK_SECRET)
      .update(`${subject}:${raw}`)
      .digest('base64url');
    const sigBuf = Buffer.from(sig, 'utf8');
    const expectedBuf = Buffer.from(expectedSig, 'utf8');
    if (
      sigBuf.length !== expectedBuf.length ||
      !crypto.timingSafeEqual(sigBuf, expectedBuf)
    ) {
      return null;
    }

    const payload = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (!payload || payload.sub !== subject) return null;
    if (payload.linkId !== expectedLinkId) return null;
    if (typeof payload.exp !== 'number' || Date.now() > payload.exp)
      return null;
    if (
      payload.ip &&
      clientIp &&
      normalizeIpForGrant(payload.ip) !== normalizeIpForGrant(clientIp)
    ) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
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
  return signShareGrantToken('share_pin_grant', payload);
}

function verifySharePinAccessToken(
  accessToken,
  expectedLinkId,
  clientIp,
  expectedPinVersion = null,
) {
  const payload = parseAndVerifyShareGrantToken(
    accessToken,
    'share_pin_grant',
    expectedLinkId,
    clientIp,
  );
  if (!payload) return false;
  if (
    typeof expectedPinVersion === 'number' &&
    payload.pv !== expectedPinVersion
  ) {
    return false;
  }
  return true;
}

function getShareDownloadLeaseIp(req) {
  return getNormalizedRemoteAddress(req) || 'anon';
}

function hasActiveShareDownloadLease(req, linkId, now = Date.now()) {
  const linkGrants = activeShareDownloadGrantsByLink.get(linkId);
  if (!linkGrants) return false;
  const ip = getShareDownloadLeaseIp(req);
  const grant = linkGrants.get(ip);
  if (!grant) return false;
  if (grant.expiresAt <= now) {
    deleteDownloadLease(linkId, ip, linkGrants, grant, { refund: true });
    return false;
  }
  return true;
}

/**
 * Download quota consumer matching consumeTargetedDownload in server/routes/files.js.
 * Groups parallel non-overlapping HTTP Range requests from the same client into 1 logical download lease.
 */
function consumeShareDownload(req, link, range = null, leaseMeta = null) {
  if (!link) return false;
  if (req && req.method === 'HEAD') return true;
  const deferCommit = Boolean(leaseMeta && leaseMeta.deferCommit);
  const limit =
    typeof link.maxDownloads === 'number'
      ? link.maxDownloads
      : link.singleUse
        ? 1
        : null;

  const now = Date.now();
  hasAnyActiveDownloadLeaseForLink(link.id, now);

  if (limit === null && (!range || !deferCommit)) {
    link.downloadCount = (link.downloadCount || 0) + 1;
    if (leaseMeta && typeof leaseMeta === 'object') {
      leaseMeta.isRange = false;
      leaseMeta.refundable = deferCommit;
    }
    return true;
  }

  const ip = getShareDownloadLeaseIp(req);
  const linkGrants = activeShareDownloadGrantsByLink.get(link.id);
  const grant = linkGrants ? linkGrants.get(ip) : undefined;

  if (grant && grant.expiresAt <= now) {
    deleteDownloadLease(link.id, ip, linkGrants, grant, { refund: true });
  } else if (range && grant) {
    const result = deferCommit
      ? reserveInFlightRange(grant, range.start, range.end)
      : insertCommittedRange(grant, range.start, range.end);
    if (result.ok) {
      if (
        (typeof grant.fileSize !== 'number' || grant.fileSize <= 0) &&
        typeof range.fileSize === 'number' &&
        range.fileSize > 0
      ) {
        grant.fileSize = range.fileSize;
      }
      grant.expiresAt = now + SHARE_DOWNLOAD_LEASE_TTL_MS;
      leaseFifoOrder.delete(grant);
      leaseFifoOrder.set(grant, { linkId: link.id, ip });
      if (leaseMeta && typeof leaseMeta === 'object') {
        leaseMeta.isRange = true;
        leaseMeta.ip = ip;
        leaseMeta.grant = grant;
        if (deferCommit) {
          leaseMeta.reservationId = result.id;
        }
      }
      return true;
    }
    if (result.reason !== 'overlap') {
      return false;
    }
  }

  if (limit !== null && (link.downloadCount || 0) >= limit) {
    return false;
  }

  link.downloadCount = (link.downloadCount || 0) + 1;
  if (range) {
    const nextGrant = createRangeGrant({
      expiresAt: now + SHARE_DOWNLOAD_LEASE_TTL_MS,
      fileSize:
        typeof range.fileSize === 'number' && range.fileSize > 0
          ? range.fileSize
          : null,
      refundable: deferCommit,
      completed: false,
    });
    let reservationId = null;
    if (deferCommit) {
      const reserved = reserveInFlightRange(nextGrant, range.start, range.end);
      if (!reserved.ok) {
        link.downloadCount = Math.max(0, (link.downloadCount || 0) - 1);
        return false;
      }
      reservationId = reserved.id;
    } else {
      insertCommittedRange(nextGrant, range.start, range.end);
    }
    setDownloadLease(link.id, ip, nextGrant, now);
    if (leaseMeta && typeof leaseMeta === 'object') {
      leaseMeta.isRange = true;
      leaseMeta.ip = ip;
      leaseMeta.grant = nextGrant;
      if (reservationId !== null) {
        leaseMeta.reservationId = reservationId;
      }
    }
  } else if (leaseMeta && typeof leaseMeta === 'object') {
    leaseMeta.isRange = false;
    leaseMeta.refundable = deferCommit;
  }
  return true;
}

function consumeShareUpload(link) {
  if (!link) return false;
  if (isLinkExhausted(link)) {
    return false;
  }
  link.uploadCount = (link.uploadCount || 0) + 1;
  return true;
}

function normalizeApprovalSubPath(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Issues a short-lived signed host-approval token scoped strictly to one share link,
 * request, client IP, action, optional bundle item index, and optional folder subPath.
 * Never mints an office_user session.
 */
function issueShareApprovalToken(link, request) {
  const now = Date.now();
  const exp =
    typeof request.grantExpiresAt === 'number'
      ? request.grantExpiresAt
      : Math.min(link.expiresAt, now + SHARE_APPROVAL_GRANT_TTL_MS);
  const subPath = normalizeApprovalSubPath(request && request.subPath);
  const payload = {
    sub: 'share_approval_grant',
    linkId: link.id,
    requestId: request.id,
    ip: normalizeIpForGrant(request.clientIp) || null,
    action: request.action === 'upload' ? 'upload' : 'download',
    itemIndex: Number.isInteger(request.itemIndex) ? request.itemIndex : null,
    ...(subPath ? { subPath } : {}),
    hostApproved: Boolean(request && request.approvedByHost),
    manifestDigest:
      request && request.uploadManifest ? request.uploadManifest.digest : null,
    iat: now,
    exp,
  };
  return signShareGrantToken('share_approval_grant', payload);
}

function approvePendingAccessRequest(link, reqRec, now, isHost) {
  reqRec.status = 'approved';
  reqRec.decidedAt = now;
  reqRec.approvedByHost = Boolean(isHost);
  reqRec.grantExpiresAt = Math.min(
    link.expiresAt,
    now + SHARE_APPROVAL_GRANT_TTL_MS,
  );
  reqRec.approvalToken = issueShareApprovalToken(link, reqRec);
}

function parseAndVerifyShareApprovalToken(
  approvalToken,
  expectedLinkId,
  clientIp,
  expectedAction,
  expectedItemIndex = null,
  { requireHostApproval = false, expectedSubPath = null } = {},
) {
  const payload = parseAndVerifyShareGrantToken(
    approvalToken,
    'share_approval_grant',
    expectedLinkId,
    clientIp,
  );
  if (!payload) return null;
  if (expectedAction && payload.action !== expectedAction) return null;
  if (requireHostApproval && !payload.hostApproved) return null;
  const normExpectedIdx = Number.isInteger(expectedItemIndex)
    ? expectedItemIndex
    : null;
  const normPayloadIdx = Number.isInteger(payload.itemIndex)
    ? payload.itemIndex
    : null;
  if (normPayloadIdx !== normExpectedIdx) return null;
  const normExpectedSubPath = normalizeApprovalSubPath(expectedSubPath);
  const normPayloadSubPath = normalizeApprovalSubPath(payload.subPath);
  if (normPayloadSubPath !== normExpectedSubPath) return null;
  return payload;
}

function verifyShareApprovalToken(
  approvalToken,
  expectedLinkId,
  clientIp,
  expectedAction,
  expectedItemIndex = null,
  { requireHostApproval = false, expectedSubPath = null } = {},
) {
  return Boolean(
    parseAndVerifyShareApprovalToken(
      approvalToken,
      expectedLinkId,
      clientIp,
      expectedAction,
      expectedItemIndex,
      { requireHostApproval, expectedSubPath },
    ),
  );
}

/**
 * Verifies an upload approval token against the live access request record,
 * enforces manifest binding and single-use consumption, and synchronously marks
 * the request in-use before any filesystem writes occur.
 */
function claimShareUploadApproval(
  link,
  approvalToken,
  clientIp,
  { requireHostApproval = false } = {},
) {
  if (!link || !(link.pendingRequests instanceof Map)) {
    return { ok: false, error: 'Host approval required before uploading' };
  }

  const payload = parseAndVerifyShareApprovalToken(
    approvalToken,
    link.id,
    clientIp,
    'upload',
    null,
    { requireHostApproval },
  );
  if (!payload || typeof payload.requestId !== 'string' || !payload.requestId) {
    return { ok: false, error: 'Host approval required before uploading' };
  }
  if (typeof payload.manifestDigest !== 'string' || !payload.manifestDigest) {
    return { ok: false, error: 'Host approval required before uploading' };
  }

  const now = Date.now();
  prunePendingRequestsForLink(link, now);

  const reqRec = link.pendingRequests.get(payload.requestId);
  if (!reqRec) {
    return { ok: false, error: 'Host approval required before uploading' };
  }
  if (reqRec.status !== 'approved' || reqRec.action !== 'upload') {
    return { ok: false, error: 'Host approval required before uploading' };
  }
  if (requireHostApproval && !reqRec.approvedByHost) {
    return { ok: false, error: 'Host approval required before uploading' };
  }
  if (
    !reqRec.uploadManifest ||
    reqRec.uploadManifest.digest !== payload.manifestDigest
  ) {
    return { ok: false, error: 'Host approval required before uploading' };
  }
  if (
    typeof reqRec.grantExpiresAt === 'number' &&
    now > reqRec.grantExpiresAt
  ) {
    return { ok: false, error: 'Host approval required before uploading' };
  }
  if (reqRec.consumedAt || reqRec.inUse) {
    return { ok: false, error: 'Upload approval token has already been used' };
  }

  // Synchronously claim the request before any async disk or multer operations
  reqRec.inUse = true;

  const manifest = reqRec.uploadManifest;
  const remainingCounts = new Map();
  for (const relPath of manifest.files) {
    remainingCounts.set(relPath, (remainingCounts.get(relPath) || 0) + 1);
  }
  let matchedCount = 0;

  return {
    ok: true,
    requestId: reqRec.id,
    manifest,
    matchFilePath(rawRelPath) {
      const normalized = normalizeManifestRelativePath(rawRelPath);
      if (!normalized) {
        return {
          ok: false,
          error: 'Uploaded file path does not match the approved manifest',
        };
      }
      const remaining = remainingCounts.get(normalized) || 0;
      if (remaining <= 0) {
        return {
          ok: false,
          error: 'Uploaded file is not in the approved manifest',
        };
      }
      remainingCounts.set(normalized, remaining - 1);
      matchedCount += 1;
      return { ok: true, normalizedPath: normalized };
    },
    verifyUploadedBatch(files) {
      if (
        !Array.isArray(files) ||
        files.length !== manifest.fileCount ||
        matchedCount !== manifest.fileCount
      ) {
        return {
          ok: false,
          error: 'Uploaded file count does not match the approved manifest',
        };
      }
      for (const count of remainingCounts.values()) {
        if (count !== 0) {
          return {
            ok: false,
            error: 'Uploaded files do not match the approved manifest',
          };
        }
      }
      let actualTotalSize = 0;
      for (const f of files) {
        const size = Number(f && f.size);
        if (!Number.isFinite(size) || size < 0) {
          return { ok: false, error: 'Uploaded file size is invalid' };
        }
        actualTotalSize += size;
      }
      if (actualTotalSize !== manifest.totalSize) {
        return {
          ok: false,
          error: 'Uploaded total size does not match the approved manifest',
        };
      }
      return { ok: true };
    },
    consume() {
      if (!reqRec.consumedAt) {
        reqRec.consumedAt = Date.now();
      }
      reqRec.inUse = false;
    },
    release() {
      if (!reqRec.consumedAt) {
        reqRec.inUse = false;
      }
    },
  };
}

function serializeAccessRequestForOwner(reqRec) {
  return {
    id: reqRec.id,
    deviceLabel: reqRec.deviceLabel,
    action: reqRec.action,
    itemIndex: reqRec.itemIndex,
    ...(reqRec.subPath ? { subPath: reqRec.subPath } : {}),
    summary: reqRec.summary,
    status: reqRec.status,
    createdAt: reqRec.createdAt,
    expiresAt: reqRec.expiresAt,
  };
}

function evictOldestInactiveRequest(link, now) {
  let fallbackKey = null;
  for (const [key, existing] of link.pendingRequests.entries()) {
    if (!fallbackKey) fallbackKey = key;
    if (
      existing.status !== 'pending' &&
      !isApprovedGrantStillActive(existing, now)
    ) {
      link.pendingRequests.delete(key);
      return true;
    }
  }
  if (fallbackKey) {
    link.pendingRequests.delete(fallbackKey);
    return true;
  }
  return false;
}

function createShareAccessRequest(
  link,
  {
    clientIp = '',
    deviceLabel = 'Guest Device',
    action = 'download',
    itemIndex = null,
    subPath = null,
    summary = '',
    uploadManifest = null,
    forceRequireApproval = false,
  } = {},
) {
  const now = Date.now();
  prunePendingRequestsForLink(link, now);

  const normalizedAction = action === 'upload' ? 'upload' : 'download';
  const normalizedItemIndex = Number.isInteger(itemIndex) ? itemIndex : null;
  const normalizedSubPath = normalizeApprovalSubPath(subPath);

  let validatedManifest = null;
  if (normalizedAction === 'upload') {
    const manifestCheck =
      uploadManifest && typeof uploadManifest === 'object'
        ? normalizeShareUploadManifest({
            fileNames: uploadManifest.files || uploadManifest.fileNames,
            fileCount: uploadManifest.fileCount,
            totalSize: uploadManifest.totalSize,
          })
        : {
            ok: false,
            error: 'Upload approval request must include a valid file manifest',
          };
    if (!manifestCheck.ok) {
      return { ok: false, status: 400, error: manifestCheck.error };
    }
    validatedManifest = manifestCheck.manifest;
  }

  const effectiveAutoAccept = Boolean(link.autoAccept) && !forceRequireApproval;
  const reqId = crypto.randomBytes(8).toString('base64url');
  const reqRecord = {
    id: reqId,
    linkId: link.id,
    clientIp: normalizeIpForGrant(clientIp),
    deviceLabel:
      String(deviceLabel || 'Guest Device')
        .trim()
        .slice(0, 80) || 'Guest Device',
    action: normalizedAction,
    itemIndex: normalizedItemIndex,
    subPath: normalizedSubPath,
    summary: String(summary || '')
      .trim()
      .slice(0, 140),
    uploadManifest: validatedManifest,
    status: effectiveAutoAccept ? 'approved' : 'pending',
    createdAt: now,
    expiresAt: now + PENDING_REQUEST_TTL_MS,
    decidedAt: effectiveAutoAccept ? now : null,
    grantExpiresAt: effectiveAutoAccept
      ? Math.min(link.expiresAt, now + SHARE_APPROVAL_GRANT_TTL_MS)
      : null,
    consumedAt: null,
    inUse: false,
    approvedByHost: false,
    approvalToken: null,
  };

  if (effectiveAutoAccept) {
    reqRecord.approvalToken = issueShareApprovalToken(link, reqRecord);
    if (normalizedAction === 'upload') {
      while (link.pendingRequests.size >= MAX_PENDING_REQUESTS_PER_LINK) {
        if (!evictOldestInactiveRequest(link, now)) break;
      }
      link.pendingRequests.set(reqId, reqRecord);
    }
    return {
      ok: true,
      request: {
        requestId: reqRecord.id,
        status: 'approved',
        approvalToken: reqRecord.approvalToken,
        expiresAt: reqRecord.expiresAt,
      },
    };
  }

  let activePendingCount = 0;
  for (const existing of link.pendingRequests.values()) {
    if (existing.status === 'pending' && existing.expiresAt > now) {
      activePendingCount++;
    }
  }
  if (activePendingCount >= MAX_PENDING_REQUESTS_PER_LINK) {
    return {
      ok: false,
      status: 429,
      error: 'Too many pending approval requests for this share link',
    };
  }

  while (link.pendingRequests.size >= MAX_PENDING_REQUESTS_PER_LINK) {
    if (!evictOldestInactiveRequest(link, now)) break;
  }

  link.pendingRequests.set(reqId, reqRecord);
  return {
    ok: true,
    request: {
      requestId: reqRecord.id,
      status: 'pending',
      expiresAt: reqRecord.expiresAt,
    },
  };
}

function getShareAccessRequestStatus(link, requestId, clientIp = '') {
  if (!link || typeof requestId !== 'string' || !requestId) {
    return { ok: false, status: 404, error: 'Access request not found' };
  }
  const now = Date.now();
  prunePendingRequestsForLink(link, now);

  const reqRec = link.pendingRequests.get(requestId);
  if (!reqRec) {
    return { ok: false, status: 404, error: 'Access request not found' };
  }

  const normalizedIp = normalizeIpForGrant(clientIp);
  if (reqRec.clientIp && normalizedIp && reqRec.clientIp !== normalizedIp) {
    return { ok: false, status: 404, error: 'Access request not found' };
  }

  if (reqRec.status === 'pending' && reqRec.expiresAt <= now) {
    reqRec.status = 'expired';
    reqRec.decidedAt = now;
  }

  const response = {
    requestId: reqRec.id,
    status: reqRec.status,
    expiresAt: reqRec.expiresAt,
  };
  if (reqRec.status === 'approved' && reqRec.approvalToken) {
    response.approvalToken = reqRec.approvalToken;
  }
  return { ok: true, request: response };
}

function decideShareAccessRequest(
  linkId,
  requestId,
  decision,
  { isHost = false, deviceId = null } = {},
) {
  const link = getShareLinkById(linkId);
  if (!link) {
    return { ok: false, status: 404, error: 'Share link not found' };
  }
  if (!isHost && (!deviceId || link.createdBy.deviceId !== deviceId)) {
    return {
      ok: false,
      status: 403,
      error:
        'Only the host or link creator can manage requests for this share link',
    };
  }
  if (link.revoked || Date.now() > link.expiresAt) {
    return {
      ok: false,
      status: 410,
      error: 'This share link is no longer active',
    };
  }

  const now = Date.now();
  prunePendingRequestsForLink(link, now);

  const reqRec = link.pendingRequests.get(requestId);
  if (!reqRec) {
    return { ok: false, status: 404, error: 'Access request not found' };
  }
  if (
    reqRec.status === 'expired' ||
    (reqRec.status === 'pending' && reqRec.expiresAt <= now)
  ) {
    reqRec.status = 'expired';
    reqRec.decidedAt = now;
    return { ok: false, status: 410, error: 'Access request has expired' };
  }

  const normalizedDecision = String(decision || '')
    .trim()
    .toLowerCase();
  if (normalizedDecision === 'accept' || normalizedDecision === 'approve') {
    approvePendingAccessRequest(link, reqRec, now, isHost);
  } else if (
    normalizedDecision === 'decline' ||
    normalizedDecision === 'reject'
  ) {
    reqRec.status = 'declined';
    reqRec.decidedAt = now;
    reqRec.approvedByHost = false;
    reqRec.grantExpiresAt = null;
    reqRec.approvalToken = null;
  } else {
    return {
      ok: false,
      status: 400,
      error: 'Decision must be accept or decline',
    };
  }

  return {
    ok: true,
    request: serializeAccessRequestForOwner(reqRec),
    link,
  };
}

function clearLeasesForLink(linkId) {
  const linkGrants = activeShareDownloadGrantsByLink.get(linkId);
  if (!linkGrants) return;
  activeShareDownloadLeaseCount -= linkGrants.size;
  activeShareDownloadGrantsByLink.delete(linkId);
}

function revokeShareLink(
  id,
  { isHost = false, deviceId = null, reason = 'revoked' } = {},
) {
  const link = getShareLinkById(id);
  if (!link) {
    return { ok: false, status: 404, error: 'Share link not found' };
  }
  if (!isHost) {
    if (!deviceId || link.createdBy.deviceId !== deviceId) {
      return {
        ok: false,
        status: 403,
        error: 'Only the host or link creator can revoke this share link',
      };
    }
  }
  link.revoked = true;
  link.revokedReason = reason;
  clearLeasesForLink(link.id);
  clearEphemeralExpiryTimer(link.id);
  const status = reason === 'target_removed' ? 'unavailable' : 'revoked';
  notifyShareLinkSubscribers(link.id, { status }, { close: true });
  if (link.ephemeral && reason !== 'target_removed') {
    requestEphemeralPurge(link);
  }
  return { ok: true, link };
}

function normalizeMatchPath(relPath, caseInsensitive = false) {
  const canonical = normalizeCanonicalRelPath(relPath);
  if (!canonical) return '';
  return caseInsensitive ? canonical.normalize('NFC').toLowerCase() : canonical;
}

function matchesAnyTarget(itemPath, targetSet) {
  if (!itemPath) return false;
  if (targetSet.has(itemPath)) return true;
  let slashIdx = itemPath.lastIndexOf('/');
  while (slashIdx > 0) {
    if (targetSet.has(itemPath.slice(0, slashIdx))) return true;
    slashIdx = itemPath.lastIndexOf('/', slashIdx - 1);
  }
  return false;
}

function invalidateShareLinksForPaths(relPaths, options = {}) {
  if (!relPaths || typeof relPaths[Symbol.iterator] !== 'function') return 0;
  const caseInsensitive =
    typeof options === 'boolean'
      ? options
      : Boolean(options && options.caseInsensitive);
  const targetSet = new Set();
  let firstTarget = '';
  for (const relPath of relPaths) {
    const target = normalizeMatchPath(relPath, caseInsensitive);
    if (!target) continue;
    if (!firstTarget) firstTarget = target;
    targetSet.add(target);
  }
  if (targetSet.size === 0) return 0;

  let invalidated = 0;
  for (const link of shareLinksById.values()) {
    if (link.revoked || link.mode === 'receive') continue;
    const matchesItem =
      Array.isArray(link.items) && link.items.length > 0
        ? link.items.some((item) =>
            matchesAnyTarget(
              normalizeMatchPath(item.relPath, caseInsensitive),
              targetSet,
            ),
          )
        : matchesAnyTarget(
            normalizeMatchPath(link.relPath, caseInsensitive),
            targetSet,
          );
    if (matchesItem) {
      link.revoked = true;
      link.revokedReason = 'target_removed';
      clearLeasesForLink(link.id);
      notifyShareLinkSubscribers(
        link.id,
        { status: 'unavailable' },
        { close: true },
      );
      invalidated++;
    }
  }
  if (invalidated > 0) {
    emitShareLinksChanged({
      type: 'share_links_updated',
      action: 'invalidated',
      path: firstTarget,
    });
  }
  return invalidated;
}

function invalidateShareLinksForPath(relPath, options = {}) {
  return invalidateShareLinksForPaths([relPath], options);
}

function migrateShareLinksForPath(oldRelPath, newRelPath, options = {}) {
  const caseInsensitive =
    typeof options === 'boolean'
      ? options
      : Boolean(options && options.caseInsensitive);
  const isDirectory = Boolean(
    typeof options === 'object' && options && options.isDirectory,
  );
  const oldCanonical = normalizeCanonicalRelPath(oldRelPath);
  const newCanonical = normalizeCanonicalRelPath(newRelPath);
  if (!oldCanonical || !newCanonical || oldCanonical === newCanonical) {
    return 0;
  }

  const oldMatch = normalizeMatchPath(oldCanonical, caseInsensitive);
  const oldPrefix = `${oldMatch}/`;

  const rewritePath = (candidate) => {
    const canon = normalizeCanonicalRelPath(candidate);
    if (!canon) return null;
    const match = normalizeMatchPath(canon, caseInsensitive);
    if (match === oldMatch) {
      return newCanonical;
    }
    if (isDirectory && match.startsWith(oldPrefix)) {
      const suffix = canon.slice(oldCanonical.length);
      return `${newCanonical}${suffix}`;
    }
    return null;
  };

  let migrated = 0;
  for (const link of shareLinksById.values()) {
    if (link.revoked || link.mode === 'receive') continue;
    let changed = false;

    if (Array.isArray(link.items) && link.items.length > 0) {
      for (const item of link.items) {
        const updatedRel = rewritePath(item.relPath);
        if (updatedRel) {
          item.relPath = updatedRel;
          const nextLeaf = updatedRel.split('/').pop();
          if (nextLeaf) {
            item.name = nextLeaf;
          }
          changed = true;
        }
      }
      if (changed && link.items.length === 1) {
        link.relPath = link.items[0].relPath;
        if (link.items[0].name) {
          link.name = link.items[0].name;
        }
      }
    } else if (link.relPath) {
      const updatedRel = rewritePath(link.relPath);
      if (updatedRel) {
        link.relPath = updatedRel;
        const nextLeaf = updatedRel.split('/').pop();
        if (nextLeaf) {
          link.name = nextLeaf;
        }
        changed = true;
      }
    }

    if (changed) {
      migrated++;
    }
  }

  if (migrated > 0) {
    emitShareLinksChanged({
      type: 'share_links_updated',
      action: 'migrated',
      oldPath: oldCanonical,
      newPath: newCanonical,
    });
  }
  return migrated;
}

function listShareLinks({
  relPath = null,
  mode = null,
  isHost = false,
  deviceId = null,
} = {}) {
  const now = Date.now();
  const filterPath = relPath ? normalizeCanonicalRelPath(relPath) : null;
  const filterMode = mode === 'send' || mode === 'receive' ? mode : null;
  const results = [];

  for (const link of shareLinksById.values()) {
    if (link.revoked) continue;
    if (link.expiresAt <= now) continue;
    if (isLinkExhausted(link)) continue;
    if (filterMode && link.mode !== filterMode) continue;
    if (
      filterPath &&
      (link.isBundle || link.mode === 'receive' || link.relPath !== filterPath)
    )
      continue;
    if (!isHost && (!deviceId || link.createdBy.deviceId !== deviceId))
      continue;
    results.push(serializeShareLinkForOwner(link));
  }

  results.sort((a, b) => b.createdAt - a.createdAt);
  return results;
}

function serializeShareLinkForOwner(link) {
  const now = Date.now();
  prunePendingRequestsForLink(link, now);
  const activePending = [];
  if (link.pendingRequests instanceof Map) {
    for (const reqRec of link.pendingRequests.values()) {
      if (reqRec.status === 'pending' && reqRec.expiresAt > now) {
        activePending.push(serializeAccessRequestForOwner(reqRec));
      }
    }
  }
  activePending.sort((a, b) => a.createdAt - b.createdAt);

  return {
    id: link.id,
    token: link.token,
    sharePath: `/s/${link.token}`,
    mode: link.mode || 'send',
    path: link.relPath,
    items: Array.isArray(link.items)
      ? link.items.map((item, index) => ({
          index,
          relPath: item.relPath,
          name: item.name,
          isDirectory: item.isDirectory,
          size: item.size,
          fileCount: item.fileCount,
        }))
      : [],
    isBundle: Boolean(link.isBundle),
    dropFolder: link.dropFolder || null,
    name: link.name,
    isDirectory: link.isDirectory,
    size: link.size,
    fileCount: link.fileCount,
    createdAt: link.createdAt,
    expiresAt: link.expiresAt,
    expiresIn: link.expiresIn,
    requirePin: link.requirePin,
    pin: link.pin,
    maxDownloads:
      typeof link.maxDownloads === 'number'
        ? link.maxDownloads
        : link.singleUse
          ? 1
          : null,
    singleUse: link.singleUse,
    ephemeral: Boolean(link.ephemeral),
    autoAccept: Boolean(link.autoAccept),
    downloadCount: link.downloadCount,
    completedDownloads: link.completedDownloads || 0,
    activeDownloads: link.activeDownloads || 0,
    purged: Boolean(link.purged),
    uploadCount: link.uploadCount || 0,
    pendingRequests: activePending,
    revoked: link.revoked,
  };
}

function clearShareLinks() {
  closeAllSseSubscribers();
  for (const timer of ephemeralExpiryTimers.values()) {
    clearTimeout(timer);
  }
  ephemeralExpiryTimers.clear();
  shareLinksById.clear();
  activeShareDownloadGrantsByLink.clear();
  leaseFifoOrder.clear();
  activeShareDownloadLeaseCount = 0;
}

module.exports = {
  MAX_ACTIVE_LINKS,
  MAX_ACTIVE_LINKS_PER_CLIENT,
  MAX_SSE_PER_IP,
  normalizeCanonicalRelPath,
  createShareLink,
  updateShareLink,
  getShareLinkById,
  resolveShareToken,
  verifyShareLinkPin,
  issueSharePinAccessToken,
  verifySharePinAccessToken,
  verifyShareApprovalToken,
  normalizeShareUploadManifest,
  claimShareUploadApproval,
  createShareAccessRequest,
  getShareAccessRequestStatus,
  decideShareAccessRequest,
  consumeShareDownload,
  consumeShareUpload,
  beginShareDownload,
  finishShareDownload,
  requestEphemeralPurge,
  isPathReferencedByOtherActiveShareLink,
  revokeShareLink,
  invalidateShareLinksForPath,
  invalidateShareLinksForPaths,
  migrateShareLinksForPath,
  listShareLinks,
  serializeShareLinkForOwner,
  clearShareLinks,
  setShareLinksChangeListener,
  emitShareLinksChanged,
  subscribeShareLinkSse,
  notifyShareLinkSubscribers,
  writeSseStatusEvent,
};
