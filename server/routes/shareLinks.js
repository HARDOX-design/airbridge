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
  updateShareLink,
  resolveShareToken,
  verifyShareLinkPin,
  issueSharePinAccessToken,
  verifySharePinAccessToken,
  consumeShareDownload,
  revokeShareLink,
  listShareLinks,
  serializeShareLinkForOwner,
  emitShareLinksChanged,
  subscribeShareLinkSse,
  notifyShareLinkSubscribers,
  writeSseStatusEvent,
} = require('../security/shareLinks');

function isRestrictedTargetedMeta(targetInfo) {
  if (!targetInfo || typeof targetInfo !== 'object') return false;
  const hasRecipients = Array.isArray(targetInfo.recipientIds) && targetInfo.recipientIds.length > 0;
  const hasMaxDownloads = typeof targetInfo.maxDownloads === 'number' && Number.isFinite(targetInfo.maxDownloads) && targetInfo.maxDownloads > 0;
  const hasExpiresAt = typeof targetInfo.expiresAt === 'number' && Number.isFinite(targetInfo.expiresAt) && targetInfo.expiresAt > 0;
  return hasRecipients || hasMaxDownloads || hasExpiresAt;
}

function escapeHtml(str) {
  return String(str || '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function wantsHtmlResponse(req) {
  if (!req || req.method !== 'GET') return false;
  const accept = String(req.headers?.accept || '').toLowerCase();
  return accept.includes('text/html');
}

function getShareErrorHeading(status) {
  switch (status) {
    case 'revoked':
      return 'Share link revoked';
    case 'expired':
      return 'Share link expired';
    case 'exhausted':
      return 'Download limit reached';
    case 'unavailable':
      return 'Item no longer available';
    case 'pin_required':
      return 'PIN verification required';
    case 'not_found':
      return 'Share link not found';
    default:
      return 'Unable to download item';
  }
}

function renderShareErrorHtml({ status, message, token }) {
  const heading = getShareErrorHeading(status);
  const rawMessage = String(message || 'This share link is no longer active').replace(/\.+$/, '');
  const guidance = status === 'pin_required'
    ? 'Open the share page to enter the 4-digit PIN and start your download.'
    : 'Ask the sender to generate a new share link if you still need this item.';
  const actionMarkup = status === 'pin_required' && token
    ? `<a class="btn" href="/s/${encodeURIComponent(token)}">Enter PIN to download</a>`
    : '';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(heading)} - AirBridge</title>
<style>
  :root {
    color-scheme: light dark;
    --bg: #f9f9fb;
    --card: #ffffff;
    --border: #e5e7eb;
    --text: #111827;
    --muted: #4b5563;
    --danger-bg: rgba(225, 29, 72, 0.08);
    --danger-border: rgba(225, 29, 72, 0.22);
    --danger-text: #be123c;
    --btn-bg: #111827;
    --btn-text: #ffffff;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #111113;
      --card: #18181b;
      --border: rgba(255, 255, 255, 0.1);
      --text: #fafafa;
      --muted: #a1a1aa;
      --danger-bg: rgba(244, 63, 94, 0.12);
      --danger-border: rgba(244, 63, 94, 0.28);
      --danger-text: #fb7185;
      --btn-bg: #fafafa;
      --btn-text: #111113;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100vh;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    padding: 24px 16px;
    background: var(--bg);
    color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .brand {
    display: inline-flex;
    align-items: center;
    gap: 10px;
    margin-bottom: 20px;
    font-size: 14px;
    font-weight: 600;
    letter-spacing: -0.01em;
  }
  .brand-mark {
    width: 30px;
    height: 30px;
    border-radius: 9999px;
    background: var(--btn-bg);
    color: var(--btn-text);
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }
  .card {
    width: 100%;
    max-width: 420px;
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 16px;
    padding: 36px 24px;
    text-align: center;
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.08);
  }
  .icon {
    width: 48px;
    height: 48px;
    margin: 0 auto 16px;
    border-radius: 14px;
    background: var(--danger-bg);
    border: 1px solid var(--danger-border);
    color: var(--danger-text);
    display: flex;
    align-items: center;
    justify-content: center;
  }
  h1 {
    margin: 0 0 10px;
    font-size: 18px;
    font-weight: 600;
    letter-spacing: -0.02em;
  }
  p {
    margin: 0 auto;
    max-width: 320px;
    font-size: 13px;
    line-height: 1.55;
    color: var(--muted);
  }
  .btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    margin-top: 20px;
    padding: 10px 18px;
    border-radius: 10px;
    background: var(--btn-bg);
    color: var(--btn-text);
    font-size: 13px;
    font-weight: 600;
    text-decoration: none;
  }
  .footer {
    margin-top: 18px;
    font-size: 11px;
    color: var(--muted);
  }
</style>
</head>
<body>
  <div class="brand">
    <span class="brand-mark" aria-hidden="true">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M4.9 19.1C1 15.2 1 8.8 4.9 4.9"/><path d="M7.8 16.2c-2.3-2.3-2.3-6.1 0-8.5"/><circle cx="12" cy="12" r="2"/><path d="M16.2 7.8c2.3 2.3 2.3 6.1 0 8.5"/><path d="M19.1 4.9C23 8.8 23 15.1 19.1 19"/></svg>
    </span>
    <span>AirBridge</span>
  </div>
  <main class="card" role="main">
    <div class="icon" aria-hidden="true">
      <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10"/><path d="M12 8v4"/><path d="M12 16h.01"/></svg>
    </div>
    <h1>${escapeHtml(heading)}</h1>
    <p>${escapeHtml(rawMessage)}. ${escapeHtml(guidance)}</p>
    ${actionMarkup}
  </main>
  <p class="footer">Direct local network transfer</p>
</body>
</html>`;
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

    emitShareLinksChanged({
      type: 'share_links_updated',
      action: 'created',
      id: link.id,
      path: link.relPath,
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

  // Update a share link in place without rotating its token
  router.patch('/:id', (req, res) => {
    const isSimulatedPeer = Boolean(req.headers && req.headers['x-airbridge-simulated-peer']);
    const isHost = isHostRequest(req) && !isSimulatedPeer;
    const deviceId = getClientDeviceId(req);
    const body = req.body || {};

    const result = updateShareLink(
      req.params.id,
      {
        expiresIn: body.expiresIn,
        requirePin: body.requirePin,
        pin: body.pin,
        regeneratePin: Boolean(body.regeneratePin),
        singleUse: body.singleUse,
      },
      { isHost, deviceId }
    );

    if (!result.ok) {
      return res.status(result.status).json({ error: result.error });
    }

    const { link, pinChanged, expiryChanged, singleUseChanged } = result;

    recordSecurityEvent('share_link_updated', {
      ip: getNormalizedRemoteAddress(req),
      detail: `Updated scoped share link ${link.id}`,
    });

    emitShareLinksChanged({
      type: 'share_links_updated',
      action: 'updated',
      id: link.id,
      path: link.relPath,
    });

    if (pinChanged) {
      notifyShareLinkSubscribers(
        link.id,
        {
          status: 'pin_updated',
          requirePin: Boolean(link.requirePin),
          expiresAt: link.expiresAt,
          singleUse: Boolean(link.singleUse),
        },
        { nextExpiresAt: expiryChanged ? link.expiresAt : null }
      );
    } else if (expiryChanged || singleUseChanged) {
      notifyShareLinkSubscribers(
        link.id,
        {
          status: 'updated',
          requirePin: Boolean(link.requirePin),
          expiresAt: link.expiresAt,
          singleUse: Boolean(link.singleUse),
        },
        { nextExpiresAt: expiryChanged ? link.expiresAt : null }
      );
    }

    return res.json(serializeShareLinkForOwner(link));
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

    emitShareLinksChanged({
      type: 'share_links_updated',
      action: 'revoked',
      id: result.link.id,
      path: result.link.relPath,
    });

    return res.json({ success: true, id: result.link.id });
  });

  return router;
}

function createShareLinksPublicRouter({ UPLOADS_DIR, stateStore = null, serveScopedFile, streamScopedFolderZip, getDirectoryStatsAsync, getHttpsPort }) {
  const router = express.Router();
  const verifyPinStore = new rateLimit.MemoryStore();
  createShareLinkRateLimitStores.add(verifyPinStore);

  const verifyPinLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 20,
    store: verifyPinStore,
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
    const verified = !link.requirePin || verifySharePinAccessToken(pinAccess, link.id, clientIp, link.pinVersion);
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

  // Public SSE endpoint pushing minimal lifecycle status updates to open guest pages
  router.get('/:token/events', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    const acceptsSse = String(req.headers?.accept || '').toLowerCase().includes('text/event-stream');

    const resolvedToken = resolveShareToken(req.params.token);
    if (!resolvedToken.ok) {
      if (resolvedToken.httpStatus === 410 && acceptsSse) {
        res.status(200);
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders?.();
        writeSseStatusEvent(res, { status: resolvedToken.status });
        return res.end();
      }
      return res.status(resolvedToken.httpStatus).json({
        error: resolvedToken.error,
        status: resolvedToken.status,
      });
    }

    const { link } = resolvedToken;
    const live = await validateLiveTarget(link, req);
    if (!live.ok) {
      if (acceptsSse) {
        res.status(200);
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders?.();
        writeSseStatusEvent(res, { status: live.status });
        return res.end();
      }
      return res.status(live.httpStatus).json({
        error: live.error,
        status: live.status,
      });
    }

    const clientIp = getNormalizedRemoteAddress(req);
    const sub = subscribeShareLinkSse(link, clientIp, res);
    if (!sub.ok) {
      return res.status(sub.status).json({ error: sub.error });
    }

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    res.write(': connected\n\n');
    if (typeof res.flush === 'function') {
      res.flush();
    }

    const cleanup = () => sub.unsubscribe();
    req.on('close', cleanup);
    res.on('close', cleanup);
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

  const sendDownloadError = (req, res, { httpStatus, status, error, requirePin = false }) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    if (wantsHtmlResponse(req)) {
      return res
        .status(httpStatus)
        .type('html')
        .send(
          renderShareErrorHtml({
            status: requirePin ? 'pin_required' : status,
            message: error,
            token: req.params.token,
          })
        );
    }
    if (requirePin) {
      return res.status(httpStatus).json({
        error,
        requirePin: true,
      });
    }
    return res.status(httpStatus).json({
      error,
      status,
    });
  };

  // Public scoped download endpoint (reuses ranged file streamer & folder ZIP streamer)
  const handleScopedDownload = async (req, res) => {
    const resolvedToken = resolveShareToken(req.params.token, {
      allowExhaustedWithLease: true,
      req,
    });
    if (!resolvedToken.ok) {
      return sendDownloadError(req, res, {
        httpStatus: resolvedToken.httpStatus,
        status: resolvedToken.status,
        error: resolvedToken.error,
      });
    }

    const { link } = resolvedToken;
    const live = await validateLiveTarget(link, req);
    if (!live.ok) {
      return sendDownloadError(req, res, {
        httpStatus: live.httpStatus,
        status: live.status,
        error: live.error,
      });
    }

    if (link.requirePin) {
      const clientIp = getNormalizedRemoteAddress(req);
      const pinAccess = extractSharePinAccess(req, link.id);
      if (!verifySharePinAccessToken(pinAccess, link.id, clientIp, link.pinVersion)) {
        return sendDownloadError(req, res, {
          httpStatus: 401,
          status: 'pin_required',
          error: 'PIN verification required',
          requirePin: true,
        });
      }
    }

    const onConsumeDownload = (request, rangeInfo) => {
      const allowed = consumeShareDownload(request, link, rangeInfo);
      if (!allowed) {
        if (wantsHtmlResponse(request)) {
          sendDownloadError(request, res, {
            httpStatus: 410,
            status: 'exhausted',
            error: 'This single-use share link has already been downloaded',
          });
        }
        return false;
      }
      if (request && request.method !== 'HEAD') {
        emitShareLinksChanged({
          type: 'share_links_updated',
          action: 'consumed',
          id: link.id,
          path: link.relPath,
          downloadCount: link.downloadCount,
        });
        if (link.singleUse && link.downloadCount >= 1) {
          notifyShareLinkSubscribers(link.id, { status: 'exhausted' }, { close: true });
        }
      }
      return true;
    };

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
