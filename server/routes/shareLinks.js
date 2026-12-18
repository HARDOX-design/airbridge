const express = require('express');
const fs = require('fs');
const path = require('path');
const rateLimit = require('express-rate-limit');
const { isSafeVaultPathAsync, canonicalizeVaultPathAsync } = require('../security/vaultPaths');
const { hasHiddenPathSegment } = require('../lib/uploadPaths');
const { collectArchiveEntriesAsync } = require('../lib/fastZip');
const {
  isHostRequest,
  getNormalizedRemoteAddress,
  getClientDeviceId,
  isClientPermittedForFile,
  getPinLockoutInfo,
  recordFailedPinAttempt,
  resetPinAttempts,
  getCookie,
  recordSecurityEvent,
} = require('../middleware/auth');
const {
  normalizeCanonicalRelPath,
  createShareLink,
  resolveShareToken,
  verifyShareLinkPin,
  issueSharePinAccessToken,
  verifySharePinAccessToken,
  consumeShareDownload,
  revokeShareLink,
  listShareLinks,
  serializeShareLinkForOwner,
} = require('../security/shareLinks');

function isRestrictedTargetedMeta(targetInfo) {
  if (!targetInfo || typeof targetInfo !== 'object') return false;
  const hasRecipients = Array.isArray(targetInfo.recipientIds) && targetInfo.recipientIds.length > 0;
  const hasMaxDownloads = typeof targetInfo.maxDownloads === 'number' && Number.isFinite(targetInfo.maxDownloads) && targetInfo.maxDownloads > 0;
  const hasExpiresAt = typeof targetInfo.expiresAt === 'number' && Number.isFinite(targetInfo.expiresAt) && targetInfo.expiresAt > 0;
  return hasRecipients || hasMaxDownloads || hasExpiresAt;
}

async function resolveDirectoryStatsAsync(
  dirPath,
  rootMtimeMs,
  getDirectoryStatsAsync,
  { rootDir = null, stateStore = null, excludeTargeted = false } = {}
) {
  let baseStats;
  if (typeof getDirectoryStatsAsync === 'function') {
    const stats = await getDirectoryStatsAsync(dirPath, rootMtimeMs);
    baseStats = {
      totalSize: stats.totalBytes,
      fileCount: stats.count,
      entries: Array.isArray(stats.entries) ? stats.entries : [],
    };
  } else {
    const entries = await collectArchiveEntriesAsync(dirPath, '');
    let totalSize = 0;
    for (const entry of entries) {
      totalSize += entry.size;
    }
    baseStats = {
      totalSize,
      fileCount: entries.length,
      entries,
    };
  }

  if (
    !excludeTargeted ||
    !stateStore ||
    typeof stateStore.getTargetedFile !== 'function' ||
    !stateStore.targetedFiles ||
    stateStore.targetedFiles.size === 0
  ) {
    return baseStats;
  }

  const resolvedRoot = rootDir ? path.resolve(rootDir) : null;
  const filteredEntries = [];
  let filteredSize = 0;
  for (const entry of baseStats.entries) {
    const entryRel = entry.relFromUploads || (resolvedRoot ? path.relative(resolvedRoot, entry.fullPath).replace(/\\/g, '/') : '');
    const targetInfo = entryRel ? stateStore.getTargetedFile(entryRel) : null;
    if (isRestrictedTargetedMeta(targetInfo)) {
      continue;
    }
    filteredEntries.push(entry);
    filteredSize += entry.size;
  }
  return {
    totalSize: filteredSize,
    fileCount: filteredEntries.length,
    entries: filteredEntries,
  };
}

async function resolveVaultTarget(uploadsDir, rawRelPath) {
  const ROOT = path.resolve(uploadsDir);
  if (typeof rawRelPath !== 'string' || !rawRelPath.trim()) {
    return { ok: false, status: 400, error: 'Target path is required' };
  }
  const normalizedInput = rawRelPath.replace(/\\/g, '/').trim();
  if (normalizedInput.includes('\0') || normalizedInput.startsWith('/') || /(^|\/)\.\.(\/|$)/.test(normalizedInput)) {
    return { ok: false, status: 403, error: 'Invalid path' };
  }
  if (hasHiddenPathSegment(normalizedInput)) {
    return { ok: false, status: 403, error: 'Forbidden' };
  }
  const cleanRel = normalizeCanonicalRelPath(path.posix.normalize(normalizedInput));
  if (!cleanRel || cleanRel === '.' || cleanRel.startsWith('..')) {
    return { ok: false, status: 403, error: 'Invalid path' };
  }
  if (hasHiddenPathSegment(cleanRel)) {
    return { ok: false, status: 403, error: 'Forbidden' };
  }
  const fullPath = path.resolve(ROOT, cleanRel);
  const rel = path.relative(ROOT, fullPath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || fullPath === ROOT || !fullPath.startsWith(ROOT + path.sep)) {
    return { ok: false, status: 403, error: 'Access denied: Invalid path' };
  }
  const canonical = await canonicalizeVaultPathAsync(ROOT, fullPath);
  if (!canonical.ok) {
    return {
      ok: false,
      status: 403,
      error: canonical.symlinkBlocked ? 'Forbidden: symbolic links are not allowed' : 'Access denied: Invalid path',
      symlinkBlocked: Boolean(canonical.symlinkBlocked),
    };
  }
  const canonicalRel = canonical.relFromUploads || rel.replace(/\\/g, '/');
  if (hasHiddenPathSegment(canonicalRel)) {
    return { ok: false, status: 403, error: 'Forbidden' };
  }
  return {
    ok: true,
    ROOT,
    fullPath: canonical.canonicalFullPath || fullPath,
    relPath: canonicalRel,
  };
}

function extractSharePinAccess(req, linkId) {
  if (req.query && typeof req.query.access === 'string' && req.query.access.trim()) {
    return req.query.access.trim();
  }
  if (req.headers && typeof req.headers['x-airbridge-share-access'] === 'string' && req.headers['x-airbridge-share-access'].trim()) {
    return req.headers['x-airbridge-share-access'].trim();
  }
  const cookieName = `airbridge_share_${linkId}`;
  const cookieVal = getCookie(req.headers?.cookie, cookieName);
  return cookieVal || '';
}

const createShareLinkRateLimitStores = new Set();

function resetShareLinkRateLimiters() {
  for (const store of createShareLinkRateLimitStores) {
    if (typeof store.resetAll === 'function') {
      store.resetAll();
    }
  }
}

function createShareLinksManagementRouter({ UPLOADS_DIR, stateStore, getDirectoryStatsAsync }) {
  const router = express.Router();
  const createShareLinkStore = new rateLimit.MemoryStore();
  createShareLinkRateLimitStores.add(createShareLinkStore);

  const createShareLinkLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 30,
    store: createShareLinkStore,
    standardHeaders: true,
    legacyHeaders: false,
    validate: { trustProxy: false },
    skip: (req) => isHostRequest(req) && !Boolean(req.headers && req.headers['x-airbridge-simulated-peer']),
    handler: (req, res) => {
      recordSecurityEvent('share_link_rate_limited', {
        ip: getNormalizedRemoteAddress(req),
        detail: 'Share link creation rate limit exceeded',
      });
      return res.status(429).json({
        error: 'Too many share link creation requests. Please wait a minute and try again.',
        code: 'SHARE_LINK_RATE_LIMITED',
      });
    },
  });

  // Create a new scoped share link (requires office auth)
  router.post('/', createShareLinkLimiter, async (req, res) => {
    const body = req.body || {};
    const rawPath = typeof body.path === 'string' ? body.path : '';
    const resolved = await resolveVaultTarget(UPLOADS_DIR, rawPath);
    if (!resolved.ok) {
      if (resolved.symlinkBlocked) {
        recordSecurityEvent('symlink_blocked', {
          ip: getNormalizedRemoteAddress(req),
          detail: `Share link creation blocked: ${rawPath.slice(0, 80)}`,
        });
      }
      return res.status(resolved.status).json({ error: resolved.error });
    }

    let stat;
    try {
      stat = await fs.promises.lstat(resolved.fullPath);
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
        return res.status(404).json({ error: 'File or folder not found' });
      }
      return res.status(500).json({ error: 'Failed to inspect target item' });
    }

    if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory())) {
      return res.status(403).json({ error: 'Only regular files and folders can be shared' });
    }

    const isSimulatedPeer = Boolean(req.headers && req.headers['x-airbridge-simulated-peer']);
    const isHost = isHostRequest(req) && !isSimulatedPeer;

    let size = stat.size;
    let fileCount = null;
    let dirStats = null;
    if (stat.isDirectory()) {
      dirStats = await resolveDirectoryStatsAsync(resolved.fullPath, stat.mtimeMs, getDirectoryStatsAsync);
      size = dirStats.totalSize;
      fileCount = dirStats.fileCount;
    }

    if (!isHost) {
      if (stat.isDirectory()) {
        for (const entry of dirStats.entries) {
          const entryRel = entry.relFromUploads || path.relative(resolved.ROOT, entry.fullPath).replace(/\\/g, '/');
          const entryAccess = isClientPermittedForFile(req, stateStore, entryRel);
          if (!entryAccess.permitted) {
            return res.status(403).json({ error: entryAccess.reason || 'Folder contains restricted targeted files' });
          }
          if (entryAccess.targetInfo && (entryAccess.targetInfo.maxDownloads || entryAccess.targetInfo.expiresAt)) {
            return res.status(403).json({ error: 'Folder contains limited or expiring targeted files that cannot be shared via public link' });
          }
        }
      } else {
        const access = isClientPermittedForFile(req, stateStore, resolved.relPath);
        if (!access.permitted) {
          return res.status(403).json({ error: access.reason || 'Forbidden' });
        }
        if (access.targetInfo && (access.targetInfo.maxDownloads || access.targetInfo.expiresAt)) {
          return res.status(403).json({ error: 'Limited or expiring targeted files cannot be re-shared via public link' });
        }
      }
    } else if (
      stat.isDirectory() &&
      dirStats &&
      stateStore &&
      stateStore.targetedFiles instanceof Map &&
      stateStore.targetedFiles.size > 0 &&
      typeof stateStore.getTargetedFile === 'function'
    ) {
      let publicSize = 0;
      let publicCount = 0;
      for (const entry of dirStats.entries) {
        const entryRel = entry.relFromUploads || path.relative(resolved.ROOT, entry.fullPath).replace(/\\/g, '/');
        if (isRestrictedTargetedMeta(stateStore.getTargetedFile(entryRel))) {
          continue;
        }
        publicSize += entry.size;
        publicCount += 1;
      }
      size = publicSize;
      fileCount = publicCount;
    }
    const requirePin = Boolean(body.requirePin);
    const customPin = typeof body.pin === 'string' ? body.pin.trim() : null;
    if (requirePin && customPin && !/^\d{4}$/.test(customPin)) {
      return res.status(400).json({ error: 'PIN must be exactly 4 digits' });
    }

    let link;
    try {
      link = createShareLink({
        relPath: resolved.relPath,
        isDirectory: stat.isDirectory(),
        name: path.basename(resolved.fullPath),
        size,
        fileCount,
        expiresIn: body.expiresIn,
        requirePin,
        pin: customPin,
        singleUse: Boolean(body.singleUse),
        createdBy: {
          isHost,
          deviceId: getClientDeviceId(req),
          ip: getNormalizedRemoteAddress(req),
        },
      });
    } catch (err) {
      if (err && err.code === 'SHARE_LINK_QUOTA_EXCEEDED') {
        recordSecurityEvent('share_link_quota_exceeded', {
          ip: getNormalizedRemoteAddress(req),
          detail: `Share link per-client quota exceeded for ${resolved.relPath.slice(0, 80)}`,
        });
        return res.status(429).json({ error: err.message, code: err.code });
      }
      if (err && err.code === 'SHARE_LINK_CAPACITY_REACHED') {
        recordSecurityEvent('share_link_capacity_reached', {
          ip: getNormalizedRemoteAddress(req),
          detail: `Share link global capacity reached for ${resolved.relPath.slice(0, 80)}`,
        });
        return res.status(503).json({ error: err.message, code: err.code });
      }
      throw err;
    }

    recordSecurityEvent('share_link_created', {
      ip: getNormalizedRemoteAddress(req),
      detail: `Created scoped share link for ${resolved.relPath.slice(0, 80)}`,
    });

    return res.status(201).json(serializeShareLinkForOwner(link));
  });

  // List active scoped share links
  router.get('/', (req, res) => {
    const isSimulatedPeer = Boolean(req.headers && req.headers['x-airbridge-simulated-peer']);
    const isHost = isHostRequest(req) && !isSimulatedPeer;
    const deviceId = getClientDeviceId(req);
    const filterPath = typeof req.query?.path === 'string' ? req.query.path : null;

    const links = listShareLinks({ relPath: filterPath, isHost, deviceId });
    return res.json({ links });
  });

  // Revoke a share link by ID
  router.delete('/:id', (req, res) => {
    const isSimulatedPeer = Boolean(req.headers && req.headers['x-airbridge-simulated-peer']);
    const isHost = isHostRequest(req) && !isSimulatedPeer;
    const deviceId = getClientDeviceId(req);
    const result = revokeShareLink(req.params.id, { isHost, deviceId });

    if (!result.ok) {
      return res.status(result.status).json({ error: result.error });
    }

    recordSecurityEvent('share_link_revoked', {
      ip: getNormalizedRemoteAddress(req),
      detail: `Revoked scoped share link ${result.link.id}`,
    });

    return res.json({ success: true, id: result.link.id });
  });

  return router;
}

function createShareLinksPublicRouter({ UPLOADS_DIR, stateStore = null, serveScopedFile, streamScopedFolderZip, getDirectoryStatsAsync, getHttpsPort }) {
  const router = express.Router();

  const verifyPinLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 20,
    standardHeaders: true,
    legacyHeaders: false,
    validate: { trustProxy: false },
    skip: (req) => isHostRequest(req) && !Boolean(req.headers && req.headers['x-airbridge-simulated-peer']),
  });

  async function validateLiveTarget(link, req) {
    const resolved = await resolveVaultTarget(UPLOADS_DIR, link.relPath);
    if (!resolved.ok) {
      if (resolved.symlinkBlocked) {
        recordSecurityEvent('symlink_blocked', {
          ip: getNormalizedRemoteAddress(req),
          detail: `Scoped share blocked symlink: ${link.relPath.slice(0, 80)}`,
        });
      }
      revokeShareLink(link.id, { isHost: true, reason: 'target_removed' });
      return { ok: false, httpStatus: 410, status: 'unavailable', error: 'The shared item is no longer available' };
    }

    let stat;
    try {
      stat = await fs.promises.lstat(resolved.fullPath);
    } catch {
      revokeShareLink(link.id, { isHost: true, reason: 'target_removed' });
      return { ok: false, httpStatus: 410, status: 'unavailable', error: 'The shared item is no longer available' };
    }

    if (stat.isSymbolicLink() || (link.isDirectory ? !stat.isDirectory() : !stat.isFile())) {
      revokeShareLink(link.id, { isHost: true, reason: 'target_removed' });
      return { ok: false, httpStatus: 410, status: 'unavailable', error: 'The shared item is no longer available' };
    }

    if (!link.isDirectory && stateStore && typeof stateStore.getTargetedFile === 'function') {
      const targetInfo = stateStore.getTargetedFile(resolved.relPath);
      if (isRestrictedTargetedMeta(targetInfo)) {
        revokeShareLink(link.id, { isHost: true, reason: 'target_removed' });
        return { ok: false, httpStatus: 410, status: 'unavailable', error: 'The shared item is no longer available' };
      }
    }

    return { ok: true, resolved, stat };
  }

  // Public metadata endpoint (strictly scoped to single shared item)
  router.get('/:token/meta', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    const resolvedToken = resolveShareToken(req.params.token);
    if (!resolvedToken.ok) {
      return res.status(resolvedToken.httpStatus).json({
        error: resolvedToken.error,
        status: resolvedToken.status,
      });
    }

    const { link } = resolvedToken;
    const live = await validateLiveTarget(link, req);
    if (!live.ok) {
      return res.status(live.httpStatus).json({
        error: live.error,
        status: live.status,
      });
    }

    let size = live.stat.size;
    let fileCount = link.fileCount;
    if (link.isDirectory) {
      const stats = await resolveDirectoryStatsAsync(live.resolved.fullPath, live.stat.mtimeMs, getDirectoryStatsAsync, {
        rootDir: live.resolved.ROOT,
        stateStore,
        excludeTargeted: true,
      });
      size = stats.totalSize;
      fileCount = stats.fileCount;
    }

    const clientIp = getNormalizedRemoteAddress(req);
    const pinAccess = extractSharePinAccess(req, link.id);
    const verified = !link.requirePin || verifySharePinAccessToken(pinAccess, link.id, clientIp);
    const rawHttpsPort = typeof getHttpsPort === 'function' ? Number(getHttpsPort(req)) : null;
    const httpsPort = Number.isInteger(rawHttpsPort) && rawHttpsPort > 0 && rawHttpsPort <= 65535
      ? rawHttpsPort
      : null;

    return res.json({
      name: link.name,
      isDirectory: link.isDirectory,
      size,
      fileCount,
      expiresAt: link.expiresAt,
      requirePin: link.requirePin,
      singleUse: link.singleUse,
      downloadCount: link.downloadCount,
      verified,
      ...(httpsPort ? { httpsPort } : {}),
    });
  });

  // Public PIN verification endpoint with per-IP, per-link rate limiting & lockout matching office.js
  router.post('/:token/verify', verifyPinLimiter, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    const ip = getNormalizedRemoteAddress(req);

    const resolvedToken = resolveShareToken(req.params.token);
    if (!resolvedToken.ok) {
      return res.status(resolvedToken.httpStatus).json({
        error: resolvedToken.error,
        status: resolvedToken.status,
      });
    }

    const { link } = resolvedToken;
    const lockoutScope = `share:${link.id}`;
    const lockout = getPinLockoutInfo(ip, lockoutScope);

    if (lockout.locked) {
      return res.status(429).json({
        error: `Too many PIN verification attempts. Please wait ${lockout.waitSeconds} seconds.`,
        locked: true,
        waitSeconds: lockout.waitSeconds,
        remainingAttempts: 0,
      });
    }

    const live = await validateLiveTarget(link, req);
    if (!live.ok) {
      return res.status(live.httpStatus).json({
        error: live.error,
        status: live.status,
      });
    }

    if (!link.requirePin) {
      return res.json({ verified: true });
    }

    const rawPin = req.body && req.body.pin !== undefined ? String(req.body.pin).trim() : '';
    if (verifyShareLinkPin(link, rawPin)) {
      resetPinAttempts(ip, lockoutScope);
      const accessToken = issueSharePinAccessToken(link, ip);
      const remainingMs = Math.max(1000, Math.min(15 * 60 * 1000, link.expiresAt - Date.now()));
      res.cookie(`airbridge_share_${link.id}`, accessToken, {
        httpOnly: true,
        sameSite: 'strict',
        path: `/api/share/${encodeURIComponent(link.token)}`,
        maxAge: remainingMs,
      });
      return res.json({ verified: true, accessToken });
    }

    const updatedLockout = recordFailedPinAttempt(ip, lockoutScope);
    if (updatedLockout.failedAttempts >= 5) {
      return res.status(429).json({
        error: 'Too many PIN verification attempts. Please wait 15 minutes.',
        locked: true,
        remainingAttempts: 0,
      });
    }

    return res.status(401).json({
      error: 'Incorrect PIN',
      verified: false,
      remainingAttempts: Math.max(0, 5 - updatedLockout.failedAttempts),
    });
  });

  // Public scoped download endpoint (reuses ranged file streamer & folder ZIP streamer)
  const handleScopedDownload = async (req, res) => {
    const resolvedToken = resolveShareToken(req.params.token, {
      allowExhaustedWithLease: true,
      req,
    });
    if (!resolvedToken.ok) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
      return res.status(resolvedToken.httpStatus).json({
        error: resolvedToken.error,
        status: resolvedToken.status,
      });
    }

    const { link } = resolvedToken;
    const live = await validateLiveTarget(link, req);
    if (!live.ok) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
      return res.status(live.httpStatus).json({
        error: live.error,
        status: live.status,
      });
    }

    if (link.requirePin) {
      const clientIp = getNormalizedRemoteAddress(req);
      const pinAccess = extractSharePinAccess(req, link.id);
      if (!verifySharePinAccessToken(pinAccess, link.id, clientIp)) {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
        return res.status(401).json({
          error: 'PIN verification required',
          requirePin: true,
        });
      }
    }

    const onConsumeDownload = (request, rangeInfo) => consumeShareDownload(request, link, rangeInfo);

    if (link.isDirectory) {
      return streamScopedFolderZip(req, res, live.resolved.fullPath, link.name, { onConsumeDownload });
    }

    return serveScopedFile(req, res, link.relPath, { onConsumeDownload });
  };

  router.get('/:token/download', handleScopedDownload);
  router.head('/:token/download', handleScopedDownload);

  return router;
}

module.exports = {
  createShareLinksManagementRouter,
  createShareLinksPublicRouter,
  resetShareLinkRateLimiters,
};
