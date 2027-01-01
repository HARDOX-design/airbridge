const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const rateLimit = require('express-rate-limit');
const {
  isSafeVaultPathAsync,
  resolveVaultRealRootAsync,
  canonicalizeVaultPathAsync,
  resolveUploadTarget,
  getCachedUploadPaths,
  hasHiddenPathSegment,
} = require('../lib/uploadPaths');
const {
  parseUploadedMtimesList,
  applyFileMtimeBestEffort,
} = require('../lib/uploadMtime');
const { collectArchiveEntriesAsync } = require('../lib/fastZip');
const { mapWithConcurrency } = require('../lib/concurrency');
const {
  isHostRequest,
  getNormalizedRemoteAddress,
  getClientDeviceId,
  isRestrictedTargetedMeta,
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
  updateShareLink,
  consumeShareDownload,
  consumeShareUpload,
  beginShareDownload,
  finishShareDownload,
  requestEphemeralPurge,
  isPathReferencedByOtherActiveShareLink,
  revokeShareLink,
  listShareLinks,
  serializeShareLinkForOwner,
  emitShareLinksChanged,
  subscribeShareLinkSse,
  notifyShareLinkSubscribers,
  writeSseStatusEvent,
} = require('../security/shareLinks');

const MAX_BUNDLE_ITEMS = 500;
const SHARE_BUNDLE_FS_CONCURRENCY = 16;
const ABENC2_MAGIC = Buffer.from('ABENC2', 'ascii');
const ABENC2_HEADER_BYTES = 38; // 6 magic + 16 salt + 12 baseNonce + 4 chunkSize
const ABENC2_MAX_METADATA_BYTES = 64 * 1024; // 64 KiB
const ABENC2_GCM_TAG_BYTES = 16;
const ABENC2_FIXED_PREFIX_BYTES = ABENC2_HEADER_BYTES + 4; // 42 bytes
const ABENC2_MAX_PREFIX_BYTES =
  ABENC2_FIXED_PREFIX_BYTES + ABENC2_MAX_METADATA_BYTES + ABENC2_GCM_TAG_BYTES; // 65594 bytes
const shareUploadContextMap = new WeakMap();
const shareUploadFileTargetMap = new WeakMap();

function formatBytesCompact(bytes) {
  const num = Number(bytes) || 0;
  if (num < 1024) return `${num} B`;
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
  if (num < 1024 * 1024 * 1024) return `${(num / (1024 * 1024)).toFixed(1)} MB`;
  return `${(num / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function parseDeviceLabelFromUserAgent(uaHeader) {
  const ua = typeof uaHeader === 'string' ? uaHeader : '';
  if (!ua) return 'Guest Device';

  let osLabel = 'Device';
  if (ua.includes('iPhone')) osLabel = 'iPhone';
  else if (ua.includes('iPad')) osLabel = 'iPad';
  else if (ua.includes('Android')) osLabel = 'Android';
  else if (ua.includes('Macintosh') || ua.includes('Mac OS X')) osLabel = 'Mac';
  else if (ua.includes('Windows')) osLabel = 'Windows';
  else if (ua.includes('Linux')) osLabel = 'Linux';

  let browserLabel = 'Browser';
  if (ua.includes('Edg/')) browserLabel = 'Edge';
  else if (ua.includes('Firefox/')) browserLabel = 'Firefox';
  else if (ua.includes('Chrome/') || ua.includes('CriOS/'))
    browserLabel = 'Chrome';
  else if (ua.includes('Safari/')) browserLabel = 'Safari';

  return `${osLabel} · ${browserLabel}`;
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
  const rawMessage = String(
    message || 'This share link is no longer active',
  ).replace(/\.+$/, '');
  const guidance =
    status === 'pin_required'
      ? 'Open the share page to enter the 4-digit PIN and start your download.'
      : 'Ask the sender to generate a new share link if you still need this item.';
  const actionMarkup =
    status === 'pin_required' && token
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
  { rootDir = null, stateStore = null, excludeTargeted = false } = {},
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
    const entryRel =
      entry.relFromUploads ||
      (resolvedRoot
        ? path.relative(resolvedRoot, entry.fullPath).replace(/\\/g, '/')
        : '');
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
    excludedCount: baseStats.entries.length - filteredEntries.length,
    entries: filteredEntries,
  };
}

function validateShareSubPath(raw, { allowEmpty = false } = {}) {
  if (raw === undefined || raw === null || raw === '') {
    return allowEmpty
      ? { ok: true, subPath: '' }
      : {
          ok: false,
          httpStatus: 400,
          status: 'bad_request',
          error: 'Invalid path',
        };
  }
  if (typeof raw !== 'string') {
    return {
      ok: false,
      httpStatus: 400,
      status: 'bad_request',
      error: 'Invalid path',
    };
  }
  if (raw.includes('\0') || raw.includes('\\')) {
    return {
      ok: false,
      httpStatus: 400,
      status: 'bad_request',
      error: 'Invalid path',
    };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return allowEmpty
      ? { ok: true, subPath: '' }
      : {
          ok: false,
          httpStatus: 400,
          status: 'bad_request',
          error: 'Invalid path',
        };
  }
  if (trimmed.startsWith('/') || /^[a-zA-Z]:/.test(trimmed)) {
    return {
      ok: false,
      httpStatus: 400,
      status: 'bad_request',
      error: 'Invalid path',
    };
  }
  const segments = trimmed.split('/');
  const cleanSegments = [];
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      return {
        ok: false,
        httpStatus: 400,
        status: 'bad_request',
        error: 'Invalid path',
      };
    }
    if (seg.startsWith('.')) {
      return {
        ok: false,
        httpStatus: 403,
        status: 'forbidden',
        error: 'Forbidden path',
      };
    }
    cleanSegments.push(seg);
  }
  return { ok: true, subPath: cleanSegments.join('/') };
}

async function resolveVaultTarget(uploadsDir, rawRelPath, options = {}) {
  const ROOT = path.resolve(uploadsDir);
  if (typeof rawRelPath !== 'string' || !rawRelPath.trim()) {
    return { ok: false, status: 400, error: 'Target path is required' };
  }
  const normalizedInput = rawRelPath.replace(/\\/g, '/').trim();
  if (
    normalizedInput.includes('\0') ||
    normalizedInput.startsWith('/') ||
    /(^|\/)\.\.(\/|$)/.test(normalizedInput)
  ) {
    return { ok: false, status: 403, error: 'Invalid path' };
  }
  if (hasHiddenPathSegment(normalizedInput)) {
    return { ok: false, status: 403, error: 'Forbidden' };
  }
  const cleanRel = normalizeCanonicalRelPath(
    path.posix.normalize(normalizedInput),
  );
  if (!cleanRel || cleanRel === '.' || cleanRel.startsWith('..')) {
    return { ok: false, status: 403, error: 'Invalid path' };
  }
  if (hasHiddenPathSegment(cleanRel)) {
    return { ok: false, status: 403, error: 'Forbidden' };
  }
  const fullPath = path.resolve(ROOT, cleanRel);
  const rel = path.relative(ROOT, fullPath);
  if (
    !rel ||
    rel.startsWith('..') ||
    path.isAbsolute(rel) ||
    fullPath === ROOT ||
    !fullPath.startsWith(ROOT + path.sep)
  ) {
    return { ok: false, status: 403, error: 'Access denied: Invalid path' };
  }
  const canonicalOptions = {};
  if (options && typeof options.realRoot === 'string' && options.realRoot) {
    canonicalOptions.realRoot = options.realRoot;
  }
  if (options && options.verifiedDirs instanceof Set) {
    canonicalOptions.verifiedDirs = options.verifiedDirs;
  }
  if (options && options.includeStat) {
    canonicalOptions.includeStat = true;
  }
  const canonical = await canonicalizeVaultPathAsync(
    ROOT,
    fullPath,
    canonicalOptions,
  );
  if (!canonical.ok) {
    return {
      ok: false,
      status: 403,
      error: canonical.symlinkBlocked
        ? 'Forbidden: symbolic links are not allowed'
        : 'Access denied: Invalid path',
      symlinkBlocked: Boolean(canonical.symlinkBlocked),
    };
  }
  const canonicalRel = canonical.relFromUploads || rel.replace(/\\/g, '/');
  if (hasHiddenPathSegment(canonicalRel)) {
    return { ok: false, status: 403, error: 'Forbidden' };
  }
  const result = {
    ok: true,
    ROOT,
    fullPath: canonical.canonicalFullPath || fullPath,
    relPath: canonicalRel,
  };
  if (canonicalOptions.includeStat) {
    result.stat = canonical.stat || null;
    result.exists = Boolean(canonical.exists);
  }
  return result;
}

function extractSharePinAccess(req, linkId) {
  if (
    req.query &&
    typeof req.query.access === 'string' &&
    req.query.access.trim()
  ) {
    return req.query.access.trim();
  }
  if (
    req.headers &&
    typeof req.headers['x-airbridge-share-access'] === 'string' &&
    req.headers['x-airbridge-share-access'].trim()
  ) {
    return req.headers['x-airbridge-share-access'].trim();
  }
  const cookieName = `airbridge_share_${linkId}`;
  const cookieVal = getCookie(req.headers?.cookie, cookieName);
  return cookieVal || '';
}

const shareLinkRateLimitStores = new Set();

function resetShareLinkRateLimiters() {
  for (const store of shareLinkRateLimitStores) {
    if (typeof store.resetAll === 'function') {
      store.resetAll();
    }
  }
}

function createShareLinkRateLimiter({ limit, handler }) {
  const store = new rateLimit.MemoryStore();
  shareLinkRateLimitStores.add(store);

  const options = {
    windowMs: 60 * 1000,
    limit,
    store,
    standardHeaders: true,
    legacyHeaders: false,
    validate: { trustProxy: false },
    skip: (req) =>
      isHostRequest(req) &&
      !(req.headers && req.headers['x-airbridge-simulated-peer']),
  };

  if (typeof handler === 'function') {
    options.handler = handler;
  }

  return rateLimit(options);
}

function extractShareApproval(req) {
  if (
    req.query &&
    typeof req.query.approval === 'string' &&
    req.query.approval.trim()
  ) {
    return req.query.approval.trim();
  }
  if (
    req.headers &&
    typeof req.headers['x-airbridge-share-approval'] === 'string' &&
    req.headers['x-airbridge-share-approval'].trim()
  ) {
    return req.headers['x-airbridge-share-approval'].trim();
  }
  return '';
}

function getRoomUploadControls(stateStore) {
  const settings =
    stateStore && typeof stateStore.getState === 'function'
      ? stateStore.getState()?.roomSettings
      : null;
  return {
    allowUploads: settings ? settings.allowUploads !== false : true,
    requireReceiveReview: Boolean(settings && settings.requireReceiveReview),
  };
}

async function purgeEphemeralShareLinkVaultFiles({
  link,
  resolveUploadsDir,
  stateStore = null,
  invalidateCache = null,
  broadcast = null,
}) {
  if (!link || !link.ephemeral || link.mode !== 'send') return [];
  const declaredItems =
    Array.isArray(link.items) && link.items.length > 0
      ? link.items
      : link.relPath
        ? [{ relPath: link.relPath, isDirectory: Boolean(link.isDirectory) }]
        : [];
  if (declaredItems.length === 0) return [];

  const uploadsRoot = path.resolve(resolveUploadsDir());
  const realRoot = await resolveVaultRealRootAsync(uploadsRoot);
  const verifiedDirs = new Set();
  const caseInsensitive = Boolean(stateStore && stateStore.caseInsensitive);

  const deletedRelPaths = [];
  const affectedFolders = new Set();

  for (const item of declaredItems) {
    if (!item || !item.relPath) continue;
    if (
      isPathReferencedByOtherActiveShareLink(link.id, item.relPath, {
        caseInsensitive,
      })
    ) {
      continue;
    }

    const resolved = await resolveVaultTarget(uploadsRoot, item.relPath, {
      realRoot,
      verifiedDirs,
      includeStat: true,
    });
    if (!resolved.ok || !resolved.stat || resolved.stat.isSymbolicLink()) {
      continue;
    }

    try {
      if (resolved.stat.isDirectory()) {
        await fs.promises.rm(resolved.fullPath, {
          recursive: true,
          force: true,
        });
      } else {
        await fs.promises.unlink(resolved.fullPath);
      }
      deletedRelPaths.push(resolved.relPath);
      const topFolder = resolved.relPath.includes('/')
        ? resolved.relPath.split('/')[0]
        : resolved.stat.isDirectory()
          ? resolved.relPath
          : null;
      if (topFolder) {
        affectedFolders.add(topFolder);
      }
    } catch (err) {
      if (!err || err.code !== 'ENOENT') {
        // Best-effort cleanup; skip locked or already-removed entries
      }
    }
  }

  if (deletedRelPaths.length > 0) {
    if (stateStore) {
      if (typeof stateStore.removeTargetedFiles === 'function') {
        stateStore.removeTargetedFiles(deletedRelPaths);
      } else if (typeof stateStore.removeTargetedFile === 'function') {
        for (const relPath of deletedRelPaths) {
          stateStore.removeTargetedFile(relPath);
        }
      }
      if (typeof stateStore.save === 'function') {
        stateStore.save();
      }
    }
    if (typeof invalidateCache === 'function') {
      invalidateCache(Array.from(affectedFolders));
    }
    if (typeof broadcast === 'function') {
      broadcast({ type: 'files_deleted', filenames: deletedRelPaths });
    }
  }

  return deletedRelPaths;
}

function createShareLinksManagementRouter({
  UPLOADS_DIR,
  getUploadsDir,
  stateStore,
  getDirectoryStatsAsync,
  invalidateCache = null,
  broadcast = null,
}) {
  const router = express.Router();
  const resolveUploadsDir =
    typeof getUploadsDir === 'function' ? getUploadsDir : () => UPLOADS_DIR;
  const createShareLinkLimiter = createShareLinkRateLimiter({
    limit: 30,
    handler: (req, res) => {
      recordSecurityEvent('share_link_rate_limited', {
        ip: getNormalizedRemoteAddress(req),
        detail: 'Share link creation rate limit exceeded',
      });
      return res.status(429).json({
        error:
          'Too many share link creation requests. Please wait a minute and try again.',
        code: 'SHARE_LINK_RATE_LIMITED',
        errorCode: 'SHARE_LINK_RATE_LIMITED',
      });
    },
  });

  // Create a new scoped share link (send single, send bundle, or receive dropbox; requires office auth)
  router.post('/', createShareLinkLimiter, async (req, res) => {
    const body = req.body || {};
    const mode = body.mode === 'receive' ? 'receive' : 'send';

    const requirePin = Boolean(body.requirePin);
    const customPin = typeof body.pin === 'string' ? body.pin.trim() : null;
    if (requirePin && customPin && !/^\d{4}$/.test(customPin)) {
      return res.status(400).json({
        error: 'PIN must be exactly 4 digits',
        errorCode: 'SHARE_INVALID_PIN_FORMAT',
      });
    }

    const isSimulatedPeer = Boolean(
      req.headers && req.headers['x-airbridge-simulated-peer'],
    );
    const isHost = isHostRequest(req) && !isSimulatedPeer;
    const autoAccept =
      body.autoAccept === undefined ? true : Boolean(body.autoAccept);

    const handleShareCreateError = (err, label) => {
      if (err && err.code === 'INVALID_MAX_DOWNLOADS') {
        return res
          .status(400)
          .json({ error: err.message, code: err.code, errorCode: err.code });
      }
      if (err && err.code === 'SHARE_LINK_QUOTA_EXCEEDED') {
        recordSecurityEvent('share_link_quota_exceeded', {
          ip: getNormalizedRemoteAddress(req),
          detail: `Share link per-client quota exceeded for ${label}`,
        });
        return res
          .status(429)
          .json({ error: err.message, code: err.code, errorCode: err.code });
      }
      if (err && err.code === 'SHARE_LINK_CAPACITY_REACHED') {
        recordSecurityEvent('share_link_capacity_reached', {
          ip: getNormalizedRemoteAddress(req),
          detail: `Share link global capacity reached for ${label}`,
        });
        return res
          .status(503)
          .json({ error: err.message, code: err.code, errorCode: err.code });
      }
      throw err;
    };

    if (mode === 'receive') {
      const { allowUploads, requireReceiveReview } =
        getRoomUploadControls(stateStore);
      if (!isHost && !allowUploads) {
        return res.status(403).json({
          error: 'File uploads are disabled by the room host',
          errorCode: 'SHARE_UPLOADS_DISABLED',
        });
      }
      if (!isHost && requireReceiveReview && body.autoAccept === true) {
        return res.status(403).json({
          error:
            'Host review is required for incoming uploads; auto-accept cannot be enabled',
          errorCode: 'SHARE_HOST_REVIEW_REQUIRED',
        });
      }
      const effectiveAutoAccept =
        !isHost && requireReceiveReview ? false : autoAccept;

      let link;
      try {
        link = createShareLink({
          mode: 'receive',
          name:
            typeof body.name === 'string' && body.name.trim()
              ? body.name.trim().slice(0, 80)
              : 'Guest Dropbox',
          expiresIn: body.expiresIn,
          requirePin,
          pin: customPin,
          singleUse: Boolean(body.singleUse),
          maxDownloads: body.maxDownloads,
          autoAccept: effectiveAutoAccept,
          createdBy: {
            isHost,
            deviceId: getClientDeviceId(req),
            ip: getNormalizedRemoteAddress(req),
          },
        });
      } catch (err) {
        return handleShareCreateError(err, 'receive-dropbox');
      }

      recordSecurityEvent('share_link_created', {
        ip: getNormalizedRemoteAddress(req),
        detail: `Created Receive-via-Link dropbox (${link.dropFolder})`,
      });

      emitShareLinksChanged({
        type: 'share_links_updated',
        action: 'created',
        id: link.id,
        path: link.relPath,
      });

      return res.status(201).json(serializeShareLinkForOwner(link));
    }

    // Send mode: support either `paths` array (multi-file bundle) or legacy single `path`
    let rawPaths = [];
    if (Array.isArray(body.paths) && body.paths.length > 0) {
      rawPaths = body.paths;
    } else if (typeof body.path === 'string' && body.path.trim()) {
      rawPaths = [body.path];
    } else {
      return res.status(400).json({
        error: 'Target path is required',
        errorCode: 'SHARE_TARGET_PATH_REQUIRED',
      });
    }

    if (rawPaths.length > MAX_BUNDLE_ITEMS) {
      return res.status(400).json({
        error: `Cannot share more than ${MAX_BUNDLE_ITEMS} items in one bundle`,
        errorCode: 'SHARE_BUNDLE_TOO_MANY_ITEMS',
        maxItems: MAX_BUNDLE_ITEMS,
      });
    }

    const uploadsRoot = path.resolve(resolveUploadsDir());
    const realRoot = await resolveVaultRealRootAsync(uploadsRoot);
    const verifiedDirs = new Set();

    const inspectedItems = await mapWithConcurrency(
      rawPaths,
      SHARE_BUNDLE_FS_CONCURRENCY,
      async (candidatePath) => {
        const rawPath = typeof candidatePath === 'string' ? candidatePath : '';
        const resolved = await resolveVaultTarget(uploadsRoot, rawPath, {
          realRoot,
          verifiedDirs,
          includeStat: true,
        });
        if (!resolved.ok) {
          return {
            ok: false,
            status: resolved.status,
            error: resolved.error,
            symlinkBlocked: Boolean(resolved.symlinkBlocked),
            rawPath,
          };
        }

        const stat = resolved.stat;
        if (!stat) {
          return { ok: false, status: 404, error: 'File or folder not found' };
        }

        if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory())) {
          return {
            ok: false,
            status: 403,
            error: 'Only regular files and folders can be shared',
          };
        }

        let size = stat.size;
        let fileCount = null;
        let dirStats = null;
        if (stat.isDirectory()) {
          dirStats = await resolveDirectoryStatsAsync(
            resolved.fullPath,
            stat.mtimeMs,
            getDirectoryStatsAsync,
            {
              rootDir: resolved.ROOT,
              stateStore,
              excludeTargeted: isHost,
            },
          );
          size = dirStats.totalSize;
          fileCount = dirStats.fileCount;
        }

        if (!isHost) {
          if (stat.isDirectory()) {
            for (const entry of dirStats.entries) {
              const entryRel =
                entry.relFromUploads ||
                path
                  .relative(resolved.ROOT, entry.fullPath)
                  .replace(/\\/g, '/');
              const entryAccess = isClientPermittedForFile(
                req,
                stateStore,
                entryRel,
              );
              if (!entryAccess.permitted) {
                return {
                  ok: false,
                  status: 403,
                  error:
                    entryAccess.reason ||
                    'Folder contains restricted targeted files',
                };
              }
              if (
                entryAccess.targetInfo &&
                (entryAccess.targetInfo.maxDownloads ||
                  entryAccess.targetInfo.expiresAt)
              ) {
                return {
                  ok: false,
                  status: 403,
                  error:
                    'Folder contains limited or expiring targeted files that cannot be shared via public link',
                };
              }
            }
          } else {
            const access = isClientPermittedForFile(
              req,
              stateStore,
              resolved.relPath,
            );
            if (!access.permitted) {
              return {
                ok: false,
                status: 403,
                error: access.reason || 'Forbidden',
              };
            }
            if (
              access.targetInfo &&
              (access.targetInfo.maxDownloads || access.targetInfo.expiresAt)
            ) {
              return {
                ok: false,
                status: 403,
                error:
                  'Limited or expiring targeted files cannot be re-shared via public link',
              };
            }
          }
        }

        return {
          ok: true,
          item: {
            relPath: resolved.relPath,
            name: path.basename(resolved.fullPath),
            isDirectory: stat.isDirectory(),
            size,
            fileCount,
          },
        };
      },
    );

    const resolvedItems = [];
    const seenRelPaths = new Set();

    for (const outcome of inspectedItems) {
      if (!outcome.ok) {
        if (outcome.symlinkBlocked) {
          recordSecurityEvent('symlink_blocked', {
            ip: getNormalizedRemoteAddress(req),
            detail: `Share link creation blocked: ${outcome.rawPath.slice(0, 80)}`,
          });
        }
        return res.status(outcome.status).json({ error: outcome.error });
      }

      if (seenRelPaths.has(outcome.item.relPath)) continue;
      seenRelPaths.add(outcome.item.relPath);
      resolvedItems.push(outcome.item);
    }

    if (resolvedItems.length === 0) {
      return res.status(400).json({ error: 'Target path is required' });
    }

    const ephemeral = Boolean(body.ephemeral);
    let link;
    try {
      link = createShareLink({
        mode: 'send',
        items: resolvedItems,
        expiresIn: body.expiresIn,
        requirePin,
        pin: customPin,
        singleUse: Boolean(body.singleUse),
        maxDownloads: body.maxDownloads,
        ephemeral,
        onEphemeralPurge: ephemeral
          ? (expiredOrDoneLink) =>
              purgeEphemeralShareLinkVaultFiles({
                link: expiredOrDoneLink,
                resolveUploadsDir,
                stateStore,
                invalidateCache,
                broadcast,
              })
          : null,
        autoAccept,
        createdBy: {
          isHost,
          deviceId: getClientDeviceId(req),
          ip: getNormalizedRemoteAddress(req),
        },
      });
    } catch (err) {
      return handleShareCreateError(err, resolvedItems[0].relPath.slice(0, 80));
    }

    recordSecurityEvent('share_link_created', {
      ip: getNormalizedRemoteAddress(req),
      detail:
        resolvedItems.length > 1
          ? `Created scoped share bundle (${resolvedItems.length} items)`
          : `Created scoped share link for ${resolvedItems[0].relPath.slice(0, 80)}`,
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
    const isSimulatedPeer = Boolean(
      req.headers && req.headers['x-airbridge-simulated-peer'],
    );
    const isHost = isHostRequest(req) && !isSimulatedPeer;
    const deviceId = getClientDeviceId(req);
    const filterPath =
      typeof req.query?.path === 'string' ? req.query.path : null;
    const filterMode =
      typeof req.query?.mode === 'string' ? req.query.mode : null;

    const links = listShareLinks({
      relPath: filterPath,
      mode: filterMode,
      isHost,
      deviceId,
    });
    return res.json({ links });
  });

  // Get a single share link with live incoming requests queue
  router.get('/:id', (req, res) => {
    const isSimulatedPeer = Boolean(
      req.headers && req.headers['x-airbridge-simulated-peer'],
    );
    const isHost = isHostRequest(req) && !isSimulatedPeer;
    const deviceId = getClientDeviceId(req);
    const link = getShareLinkById(req.params.id);

    if (!link) {
      return res.status(404).json({ error: 'Share link not found' });
    }
    if (!isHost && (!deviceId || link.createdBy.deviceId !== deviceId)) {
      return res.status(403).json({
        error: 'Only the host or link creator can inspect this share link',
      });
    }
    const limit =
      typeof link.maxDownloads === 'number'
        ? link.maxDownloads
        : link.singleUse
          ? 1
          : null;
    const isExhausted =
      limit !== null &&
      (link.mode === 'receive'
        ? (link.uploadCount || 0) >= limit
        : (link.downloadCount || 0) >= limit);
    const isExpired = Date.now() > link.expiresAt;
    if (link.revoked || isExpired || isExhausted) {
      const inactiveStatus = link.revoked
        ? link.revokedReason === 'target_removed'
          ? 'unavailable'
          : 'revoked'
        : isExpired
          ? 'expired'
          : 'exhausted';
      return res.status(410).json({
        error: 'This share link is no longer active',
        status: inactiveStatus,
        id: link.id,
        mode: link.mode || 'send',
        downloadCount: link.downloadCount || 0,
        completedDownloads: link.completedDownloads || 0,
        activeDownloads: link.activeDownloads || 0,
        maxDownloads: limit,
        singleUse: Boolean(link.singleUse),
        ephemeral: Boolean(link.ephemeral),
        revoked: Boolean(link.revoked),
        purged: Boolean(link.purged),
      });
    }

    return res.json(serializeShareLinkForOwner(link));
  });

  function guardReceiveLinkUploadControls(
    res,
    linkId,
    requireReceiveReviewError,
  ) {
    const existingLink = getShareLinkById(linkId);
    if (!existingLink || existingLink.mode !== 'receive') {
      return true;
    }
    const { allowUploads, requireReceiveReview } =
      getRoomUploadControls(stateStore);
    if (!allowUploads) {
      res
        .status(403)
        .json({ error: 'File uploads are disabled by the room host' });
      return false;
    }
    if (requireReceiveReview) {
      res.status(403).json({ error: requireReceiveReviewError });
      return false;
    }
    return true;
  }

  // Update a share link in place without rotating its token or changing QR code
  router.patch('/:id', (req, res) => {
    const isSimulatedPeer = Boolean(
      req.headers && req.headers['x-airbridge-simulated-peer'],
    );
    const isHost = isHostRequest(req) && !isSimulatedPeer;
    const deviceId = getClientDeviceId(req);
    const body = req.body || {};

    if (
      !isHost &&
      body.autoAccept !== undefined &&
      Boolean(body.autoAccept) &&
      !guardReceiveLinkUploadControls(
        res,
        req.params.id,
        'Host review is required for incoming uploads; auto-accept cannot be enabled',
      )
    ) {
      return;
    }

    const result = updateShareLink(
      req.params.id,
      {
        expiresIn: body.expiresIn,
        requirePin: body.requirePin,
        pin: body.pin,
        regeneratePin: Boolean(body.regeneratePin),
        singleUse: body.singleUse,
        maxDownloads: body.maxDownloads,
        autoAccept: body.autoAccept,
      },
      { isHost, deviceId },
    );

    if (!result.ok) {
      return res.status(result.status).json({ error: result.error });
    }

    const {
      link,
      pinChanged,
      expiryChanged,
      singleUseChanged,
      maxDownloadsChanged,
      autoAcceptChanged,
    } = result;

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

    if (
      pinChanged ||
      expiryChanged ||
      singleUseChanged ||
      maxDownloadsChanged ||
      autoAcceptChanged
    ) {
      notifyShareLinkSubscribers(
        link.id,
        {
          status: pinChanged ? 'pin_updated' : 'updated',
          requirePin: Boolean(link.requirePin),
          expiresAt: link.expiresAt,
          maxDownloads:
            typeof link.maxDownloads === 'number' ? link.maxDownloads : null,
          singleUse: Boolean(link.singleUse),
          autoAccept: Boolean(link.autoAccept),
        },
        { nextExpiresAt: expiryChanged ? link.expiresAt : null },
      );
    }

    return res.json(serializeShareLinkForOwner(link));
  });

  // Accept or decline an incoming guest request for a share link
  router.post('/:id/requests/:requestId/decision', (req, res) => {
    const isSimulatedPeer = Boolean(
      req.headers && req.headers['x-airbridge-simulated-peer'],
    );
    const isHost = isHostRequest(req) && !isSimulatedPeer;
    const deviceId = getClientDeviceId(req);
    const decision = req.body && req.body.decision;
    const normalizedDecision = String(decision || '')
      .trim()
      .toLowerCase();

    if (
      !isHost &&
      (normalizedDecision === 'accept' || normalizedDecision === 'approve') &&
      !guardReceiveLinkUploadControls(
        res,
        req.params.id,
        'Only the room host can approve incoming upload requests when receive review is required',
      )
    ) {
      return;
    }

    const result = decideShareAccessRequest(
      req.params.id,
      req.params.requestId,
      decision,
      {
        isHost,
        deviceId,
      },
    );

    if (!result.ok) {
      return res.status(result.status).json({ error: result.error });
    }

    emitShareLinksChanged({
      type: 'share_links_updated',
      action: 'updated',
      id: result.link.id,
      path: result.link.relPath,
    });

    return res.json({
      success: true,
      request: result.request,
      link: serializeShareLinkForOwner(result.link),
    });
  });

  // Revoke a share link by ID
  router.delete('/:id', (req, res) => {
    const isSimulatedPeer = Boolean(
      req.headers && req.headers['x-airbridge-simulated-peer'],
    );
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

function createShareLinksPublicRouter({
  UPLOADS_DIR,
  getUploadsDir,
  stateStore = null,
  serveScopedFile,
  streamScopedFolderZip,
  getDirectoryStatsAsync,
  getHttpsPort,
  streamScopedBundleZip,
  hasSufficientDiskSpace,
  invalidateCache,
  broadcastFilesUploaded,
}) {
  const router = express.Router();
  const resolveUploadsDir =
    typeof getUploadsDir === 'function' ? getUploadsDir : () => UPLOADS_DIR;
  const NO_STORE_CACHE_CONTROL = 'no-store, no-cache, must-revalidate, private';

  function setNoStoreHeaders(res) {
    res.setHeader('Cache-Control', NO_STORE_CACHE_CONTROL);
  }

  function initSseResponse(res) {
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
  }

  function resolveShareErrorCode({ status, error, requirePin = false, mode }) {
    if (requirePin || status === 'pin_required') return 'SHARE_PIN_REQUIRED';
    if (status === 'not_found') return 'SHARE_NOT_FOUND';
    if (status === 'revoked') return 'SHARE_REVOKED';
    if (status === 'expired') return 'SHARE_EXPIRED';
    if (status === 'unavailable') return 'SHARE_UNAVAILABLE';
    if (status === 'approval_required') return 'SHARE_APPROVAL_REQUIRED';
    if (status === 'bad_request') return 'SHARE_INVALID_ITEM_INDEX';
    if (status === 'exhausted') {
      const isSingleUse =
        typeof error === 'string' && error.toLowerCase().includes('single-use');
      if (mode === 'receive') {
        return isSingleUse
          ? 'SHARE_UPLOAD_EXHAUSTED_SINGLE_USE'
          : 'SHARE_UPLOAD_EXHAUSTED_LIMIT';
      }
      return isSingleUse
        ? 'SHARE_DOWNLOAD_EXHAUSTED_SINGLE_USE'
        : 'SHARE_DOWNLOAD_EXHAUSTED_LIMIT';
    }
    return undefined;
  }

  function sendJsonShareError(
    res,
    { httpStatus, status, error, errorCode, requirePin = false, mode },
  ) {
    const resolvedErrorCode =
      errorCode || resolveShareErrorCode({ status, error, requirePin, mode });
    if (requirePin) {
      return res.status(httpStatus).json({
        error,
        ...(resolvedErrorCode ? { errorCode: resolvedErrorCode } : {}),
        requirePin: true,
      });
    }
    return res.status(httpStatus).json({
      error,
      ...(resolvedErrorCode ? { errorCode: resolvedErrorCode } : {}),
      status,
      ...(mode ? { mode } : {}),
    });
  }

  router.use((req, res, next) => {
    setNoStoreHeaders(res);
    next();
  });

  const verifyPinLimiter = createShareLinkRateLimiter({ limit: 20 });
  const requestAccessLimiter = createShareLinkRateLimiter({ limit: 60 });
  const encryptedHeaderLimiter = createShareLinkRateLimiter({ limit: 30 });

  const shareDropStorage = multer.diskStorage({
    destination: async function (req, file, cb) {
      try {
        const ctx = shareUploadContextMap.get(req);
        if (!ctx || !ctx.dropDir || !ctx.ROOT) {
          const err = new Error('Upload context missing');
          err.status = 400;
          return cb(err);
        }
        if (ctx.aborted || req.aborted || (req.destroyed && !req.complete)) {
          ctx.aborted = true;
          const err = new Error('Upload canceled');
          err.status = 499;
          err.aborted = true;
          return cb(err);
        }

        let rawRel = file.originalname || '';
        const pathsArray = getCachedUploadPaths(req);
        if (pathsArray && pathsArray[ctx.fileCounter]) {
          rawRel = pathsArray[ctx.fileCounter];
        }
        ctx.fileCounter += 1;

        const rawStr = String(rawRel || '')
          .replace(/\\/g, '/')
          .trim();
        const rawSegments = rawStr.split('/');
        if (
          !rawStr ||
          rawStr.includes('\0') ||
          rawStr.startsWith('/') ||
          /^[a-zA-Z]:/.test(rawStr) ||
          rawSegments.some((seg) => seg === '..')
        ) {
          const err = new Error('Access denied: Invalid upload path');
          err.status = 403;
          return cb(err);
        }

        if (hasHiddenPathSegment(rawStr)) {
          const err = new Error(
            'Access denied: hidden dot-prefixed paths are not allowed',
          );
          err.status = 403;
          return cb(err);
        }

        if (ctx.approvalClaim) {
          const matched = ctx.approvalClaim.matchFilePath(rawStr);
          if (!matched.ok) {
            const err = new Error(
              matched.error || 'Uploaded file is not in the approved manifest',
            );
            err.status = 403;
            err.manifestMismatch = true;
            return cb(err);
          }
        }

        const target = resolveUploadTarget(ctx.dropDir, rawStr);
        if (hasHiddenPathSegment(target.cleanRel)) {
          const err = new Error(
            'Access denied: hidden dot-prefixed paths are not allowed',
          );
          err.status = 403;
          return cb(err);
        }

        const resolvedTargetDir = path.resolve(target.targetDir);
        const resolvedTargetFile = path.resolve(
          resolvedTargetDir,
          target.fileName,
        );
        if (
          (resolvedTargetDir !== ctx.dropDir &&
            !resolvedTargetDir.startsWith(ctx.dropDir + path.sep)) ||
          !resolvedTargetFile.startsWith(ctx.dropDir + path.sep) ||
          !resolvedTargetFile.startsWith(ctx.ROOT + path.sep)
        ) {
          const err = new Error('Access denied: Invalid upload path');
          err.status = 403;
          return cb(err);
        }

        if (
          !(await isSafeVaultPathAsync(ctx.ROOT, resolvedTargetFile, {
            verifiedDirs: ctx.verifiedDirs,
          }))
        ) {
          recordSecurityEvent('symlink_blocked', {
            ip: getNormalizedRemoteAddress(req),
            detail: `Receive-via-Link upload blocked symlink: ${rawStr.slice(0, 80)}`,
          });
          const err = new Error(
            'Access denied: symbolic links are not allowed',
          );
          err.status = 403;
          return cb(err);
        }

        await fs.promises.mkdir(resolvedTargetDir, { recursive: true });
        shareUploadFileTargetMap.set(file, {
          targetDir: resolvedTargetDir,
          fileName: target.fileName,
          cleanRel: target.cleanRel,
        });
        return cb(null, resolvedTargetDir);
      } catch (err) {
        return cb(err);
      }
    },
    filename: function (req, file, cb) {
      const ctx = shareUploadContextMap.get(req);
      const meta = shareUploadFileTargetMap.get(file);
      if (!ctx || !meta) {
        const err = new Error('Upload target missing');
        err.status = 400;
        return cb(err);
      }
      if (ctx.aborted || req.aborted || (req.destroyed && !req.complete)) {
        ctx.aborted = true;
        const err = new Error('Upload canceled');
        err.status = 499;
        err.aborted = true;
        return cb(err);
      }

      let finalName = meta.fileName;
      const relKey = meta.cleanRel.toLowerCase();
      if (ctx.link.uploadedNames.has(relKey)) {
        const ext = path.extname(finalName);
        const base = path.basename(finalName, ext);
        finalName = `${base}_${Date.now()}_${crypto.randomBytes(2).toString('hex')}${ext}`;
      }
      const addedKey =
        `${path.relative(ctx.dropDir, meta.targetDir).replace(/\\/g, '/')}/${finalName}`.toLowerCase();
      ctx.link.uploadedNames.add(addedKey);
      if (Array.isArray(ctx.addedUploadedNames)) {
        ctx.addedUploadedNames.push(addedKey);
      }
      if (ctx.writtenPaths instanceof Set) {
        ctx.writtenPaths.add(path.resolve(meta.targetDir, finalName));
      }
      return cb(null, finalName);
    },
  });

  const shareDropUpload = multer({
    storage: shareDropStorage,
    limits: {
      fieldSize: 10 * 1024 * 1024,
      files: 200,
    },
  });

  function getDeclaredShareItems(link) {
    if (Array.isArray(link.items) && link.items.length > 0) {
      return link.items;
    }
    return [
      {
        relPath: link.relPath,
        name: link.name,
        isDirectory: link.isDirectory,
        size: link.size,
        fileCount: link.fileCount,
      },
    ];
  }

  async function validateLiveTarget(link, req, { itemIndex = null } = {}) {
    if (link.mode === 'receive') {
      return {
        ok: true,
        items: [],
        selectedItem: null,
        verifiedDirs: new Set(),
      };
    }

    const declaredItems = getDeclaredShareItems(link);
    const hasScopedItemIndex = itemIndex !== null && itemIndex !== undefined;
    const itemsToCheck = hasScopedItemIndex
      ? [declaredItems[itemIndex]]
      : declaredItems;

    const uploadsRoot = path.resolve(resolveUploadsDir());
    const realRoot = await resolveVaultRealRootAsync(uploadsRoot);
    const verifiedDirs = new Set();

    const checkedItems = await mapWithConcurrency(
      itemsToCheck,
      SHARE_BUNDLE_FS_CONCURRENCY,
      async (item) => {
        if (!item) {
          return { ok: false, symlinkBlocked: false, relPath: '' };
        }
        const resolved = await resolveVaultTarget(uploadsRoot, item.relPath, {
          realRoot,
          verifiedDirs,
          includeStat: true,
        });
        if (!resolved.ok) {
          return {
            ok: false,
            symlinkBlocked: Boolean(resolved.symlinkBlocked),
            relPath: item.relPath,
          };
        }

        const stat = resolved.stat;
        if (!stat) {
          return { ok: false, symlinkBlocked: false, relPath: item.relPath };
        }

        if (
          stat.isSymbolicLink() ||
          (item.isDirectory ? !stat.isDirectory() : !stat.isFile())
        ) {
          return { ok: false, symlinkBlocked: false, relPath: item.relPath };
        }

        if (
          !item.isDirectory &&
          stateStore &&
          typeof stateStore.getTargetedFile === 'function'
        ) {
          const targetInfo = stateStore.getTargetedFile(resolved.relPath);
          if (isRestrictedTargetedMeta(targetInfo)) {
            return { ok: false, symlinkBlocked: false, relPath: item.relPath };
          }
        }

        return { ok: true, entry: { item, resolved, stat } };
      },
    );

    const validatedItems = [];

    for (const outcome of checkedItems) {
      if (!outcome.ok) {
        if (outcome.symlinkBlocked) {
          recordSecurityEvent('symlink_blocked', {
            ip: getNormalizedRemoteAddress(req),
            detail: `Scoped share blocked symlink: ${String(outcome.relPath || '').slice(0, 80)}`,
          });
        }
        revokeShareLink(link.id, { isHost: true, reason: 'target_removed' });
        return {
          ok: false,
          httpStatus: 410,
          status: 'unavailable',
          error: 'The shared item is no longer available',
        };
      }
      validatedItems.push(outcome.entry);
    }

    return {
      ok: true,
      items: validatedItems,
      selectedItem: hasScopedItemIndex ? validatedItems[0] : null,
      verifiedDirs,
    };
  }

  function resolveShareLinkOrRespond(
    req,
    res,
    { resolveOptions, onError } = {},
  ) {
    const resolvedToken = resolveOptions
      ? resolveShareToken(req.params.token, resolveOptions)
      : resolveShareToken(req.params.token);
    if (!resolvedToken.ok) {
      const errorPayload = {
        httpStatus: resolvedToken.httpStatus,
        status: resolvedToken.status,
        error: resolvedToken.error,
        ...(resolvedToken.mode ? { mode: resolvedToken.mode } : {}),
        ...(typeof resolvedToken.downloadCount === 'number'
          ? { downloadCount: resolvedToken.downloadCount }
          : {}),
        ...(typeof resolvedToken.completedDownloads === 'number'
          ? { completedDownloads: resolvedToken.completedDownloads }
          : {}),
        ...(typeof resolvedToken.activeDownloads === 'number'
          ? { activeDownloads: resolvedToken.activeDownloads }
          : {}),
        ...(resolvedToken.maxDownloads !== undefined
          ? { maxDownloads: resolvedToken.maxDownloads }
          : {}),
        ...(typeof resolvedToken.singleUse === 'boolean'
          ? { singleUse: resolvedToken.singleUse }
          : {}),
        ...(typeof resolvedToken.ephemeral === 'boolean'
          ? { ephemeral: resolvedToken.ephemeral }
          : {}),
      };
      if (typeof onError === 'function') {
        onError(errorPayload);
      } else {
        sendJsonShareError(res, errorPayload);
      }
      return null;
    }
    return resolvedToken.link;
  }

  async function validateLiveTargetOrRespond(
    req,
    res,
    link,
    { onError, itemIndex = null } = {},
  ) {
    const live = await validateLiveTarget(link, req, { itemIndex });
    if (!live.ok) {
      const errorPayload = {
        httpStatus: live.httpStatus,
        status: live.status,
        error: live.error,
      };
      if (typeof onError === 'function') {
        onError(errorPayload);
      } else {
        sendJsonShareError(res, errorPayload);
      }
      return null;
    }
    return live;
  }

  function verifySharePinOrRespond(req, res, link, clientIp, { onError } = {}) {
    if (!link.requirePin) {
      return true;
    }
    const pinAccess = extractSharePinAccess(req, link.id);
    if (
      !verifySharePinAccessToken(pinAccess, link.id, clientIp, link.pinVersion)
    ) {
      const errorPayload = {
        httpStatus: 401,
        status: 'pin_required',
        error: 'PIN verification required',
        requirePin: true,
      };
      if (typeof onError === 'function') {
        onError(errorPayload);
      } else {
        sendJsonShareError(res, errorPayload);
      }
      return false;
    }
    return true;
  }

  async function guardPublicShareRequest(
    req,
    res,
    {
      resolveOptions,
      checkLiveTarget = true,
      requirePin = false,
      onTokenError,
      onLiveTargetError,
      onPinError,
    } = {},
  ) {
    const link = resolveShareLinkOrRespond(req, res, {
      resolveOptions,
      onError: onTokenError,
    });
    if (!link) return null;

    const live = checkLiveTarget
      ? await validateLiveTargetOrRespond(req, res, link, {
          onError: onLiveTargetError,
        })
      : null;
    if (checkLiveTarget && !live) return null;

    const clientIp = getNormalizedRemoteAddress(req);
    if (
      requirePin &&
      !verifySharePinOrRespond(req, res, link, clientIp, {
        onError: onPinError,
      })
    ) {
      return null;
    }

    return { link, live, clientIp };
  }

  async function guardScopedSendShareRequest(
    req,
    res,
    {
      resolveOptions,
      onError,
      beforeItemValidation = null,
      requireItemForBundle = false,
      missingItemError = 'Specify an item index to preview a file in a bundle',
    } = {},
  ) {
    const link = resolveShareLinkOrRespond(req, res, {
      resolveOptions,
      onError,
    });
    if (!link) return null;

    if (link.mode === 'receive') {
      setNoStoreHeaders(res);
      res
        .status(400)
        .json({ error: 'This link is configured for receiving uploads only' });
      return null;
    }

    const clientIp = getNormalizedRemoteAddress(req);
    if (
      !verifySharePinOrRespond(req, res, link, clientIp, {
        onError,
      })
    ) {
      return null;
    }

    if (
      typeof beforeItemValidation === 'function' &&
      beforeItemValidation(link, clientIp) === false
    ) {
      return null;
    }

    const declaredItems = getDeclaredShareItems(link);
    const itemIndexResult = resolveRequestedItemIndex(
      req,
      res,
      declaredItems.length,
      { onError },
    );
    if (!itemIndexResult.ok) return null;
    const requestedItemIndex = itemIndexResult.index;

    if (
      requireItemForBundle &&
      requestedItemIndex === null &&
      link.isBundle &&
      declaredItems.length > 1
    ) {
      setNoStoreHeaders(res);
      res.status(400).json({
        status: 'bad_request',
        error: missingItemError,
      });
      return null;
    }

    const validationItemIndex =
      requestedItemIndex !== null
        ? requestedItemIndex
        : declaredItems.length === 1
          ? 0
          : null;

    const live = await validateLiveTargetOrRespond(req, res, link, {
      onError,
      itemIndex: validationItemIndex,
    });
    if (!live) return null;

    return { link, live, clientIp, requestedItemIndex };
  }

  function resolveRequestedItemIndex(req, res, itemCount, { onError } = {}) {
    if (req.query && req.query.item !== undefined && req.query.item !== '') {
      const parsed = Number(req.query.item);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed >= itemCount) {
        const errorPayload = {
          httpStatus: 400,
          status: 'bad_request',
          error: 'Invalid item index',
        };
        if (typeof onError === 'function') {
          onError(errorPayload);
        } else {
          sendJsonShareError(res, errorPayload);
        }
        return { ok: false, index: null };
      }
      return { ok: true, index: parsed };
    }
    return { ok: true, index: null };
  }

  function isTargetedFileRestricted(relFromUploads) {
    if (
      !relFromUploads ||
      !stateStore ||
      typeof stateStore.getTargetedFile !== 'function'
    ) {
      return false;
    }
    return isRestrictedTargetedMeta(stateStore.getTargetedFile(relFromUploads));
  }

  async function resolveScopedFolderSubPath(
    req,
    selected,
    subPath,
    { verifiedDirs = new Set(), expectDirectory = false } = {},
  ) {
    if (!selected || !selected.item || !selected.item.isDirectory) {
      return {
        ok: false,
        httpStatus: 400,
        status: 'bad_request',
        error: 'Subpaths are only supported for shared folders',
      };
    }
    const folderRootFull = path.resolve(selected.resolved.fullPath);
    if (!subPath) {
      if (expectDirectory) {
        return {
          ok: true,
          subPath: '',
          fullPath: folderRootFull,
          relFromUploads: selected.resolved.relPath,
          stat: selected.stat,
          name: selected.item.name,
        };
      }
      return {
        ok: false,
        httpStatus: 400,
        status: 'bad_request',
        error: 'File path is required',
      };
    }

    const uploadsRoot = selected.resolved.ROOT;
    const realRoot = await resolveVaultRealRootAsync(uploadsRoot);
    const combinedRel = `${selected.resolved.relPath}/${subPath}`;
    const resolved = await resolveVaultTarget(uploadsRoot, combinedRel, {
      realRoot,
      verifiedDirs,
      includeStat: true,
    });
    if (!resolved.ok) {
      if (resolved.symlinkBlocked) {
        recordSecurityEvent('symlink_blocked', {
          ip: getNormalizedRemoteAddress(req),
          detail: `Scoped share subpath blocked symlink: ${combinedRel.slice(0, 80)}`,
        });
      }
      return {
        ok: false,
        httpStatus: resolved.status === 403 ? 403 : 400,
        status: resolved.status === 403 ? 'forbidden' : 'bad_request',
        error: resolved.error || 'Invalid path',
      };
    }

    const resolvedFull = path.resolve(resolved.fullPath);
    if (!resolvedFull.startsWith(folderRootFull + path.sep)) {
      return {
        ok: false,
        httpStatus: 403,
        status: 'forbidden',
        error: 'Access denied',
      };
    }

    const stat = resolved.stat;
    if (!stat) {
      return {
        ok: false,
        httpStatus: 404,
        status: 'not_found',
        error: 'The requested item was not found',
      };
    }
    if (stat.isSymbolicLink()) {
      return {
        ok: false,
        httpStatus: 403,
        status: 'forbidden',
        error: 'Access denied',
      };
    }

    if (expectDirectory) {
      if (!stat.isDirectory()) {
        return {
          ok: false,
          httpStatus: 400,
          status: 'bad_request',
          error: 'Path is not a directory',
        };
      }
    } else {
      if (stat.isDirectory()) {
        return {
          ok: false,
          httpStatus: 400,
          status: 'bad_request',
          error: 'Folders cannot be accessed as a single file',
        };
      }
      if (!stat.isFile()) {
        return {
          ok: false,
          httpStatus: 403,
          status: 'forbidden',
          error: 'Only regular files can be accessed',
        };
      }
      if (isTargetedFileRestricted(resolved.relPath)) {
        return {
          ok: false,
          httpStatus: 404,
          status: 'not_found',
          error: 'The requested item was not found',
        };
      }
    }

    return {
      ok: true,
      subPath,
      fullPath: resolvedFull,
      relFromUploads: resolved.relPath,
      stat,
      name: path.basename(resolvedFull),
    };
  }

  // Public metadata endpoint (strictly scoped to shared items or receive dropbox)
  router.get('/:token/meta', async (req, res) => {
    const guarded = await guardPublicShareRequest(req, res);
    if (!guarded) return;
    const { link, live, clientIp } = guarded;

    const pinAccess = extractSharePinAccess(req, link.id);
    const verified =
      !link.requirePin ||
      verifySharePinAccessToken(pinAccess, link.id, clientIp, link.pinVersion);
    const rawHttpsPort =
      typeof getHttpsPort === 'function' ? Number(getHttpsPort(req)) : null;
    const httpsPort =
      Number.isInteger(rawHttpsPort) &&
      rawHttpsPort > 0 &&
      rawHttpsPort <= 65535
        ? rawHttpsPort
        : null;

    if (link.mode === 'receive') {
      const { requireReceiveReview } = getRoomUploadControls(stateStore);
      return res.json({
        mode: 'receive',
        name: link.name,
        isDirectory: false,
        isBundle: false,
        size: 0,
        fileCount: null,
        items: [],
        expiresAt: link.expiresAt,
        requirePin: link.requirePin,
        maxDownloads:
          typeof link.maxDownloads === 'number'
            ? link.maxDownloads
            : link.singleUse
              ? 1
              : null,
        singleUse: link.singleUse,
        autoAccept: Boolean(link.autoAccept) && !requireReceiveReview,
        downloadCount: 0,
        uploadCount: link.uploadCount || 0,
        verified,
        ...(httpsPort ? { httpsPort } : {}),
      });
    }

    const resolvedItems = await mapWithConcurrency(
      live.items,
      SHARE_BUNDLE_FS_CONCURRENCY,
      async (entry, i) => {
        let itemSize = entry.stat.size;
        let itemFileCount = entry.item.fileCount;
        if (entry.item.isDirectory) {
          const stats = await resolveDirectoryStatsAsync(
            entry.resolved.fullPath,
            entry.stat.mtimeMs,
            getDirectoryStatsAsync,
            {
              rootDir: entry.resolved.ROOT,
              stateStore,
              excludeTargeted: true,
            },
          );
          itemSize = stats.totalSize;
          itemFileCount = stats.fileCount;
        }
        return {
          index: i,
          name: entry.item.name,
          isDirectory: entry.item.isDirectory,
          size: itemSize,
          fileCount: entry.item.isDirectory ? itemFileCount : null,
          countedFiles: entry.item.isDirectory ? itemFileCount : 1,
        };
      },
    );

    let totalSize = 0;
    let totalFileCount = 0;
    const publicItems = [];

    for (const item of resolvedItems) {
      totalSize += item.size;
      totalFileCount += item.countedFiles;
      publicItems.push({
        index: item.index,
        name: item.name,
        isDirectory: item.isDirectory,
        size: item.size,
        fileCount: item.fileCount,
      });
    }

    const singleFileCount = link.isBundle
      ? totalFileCount
      : link.isDirectory
        ? publicItems[0].fileCount
        : null;

    return res.json({
      mode: 'send',
      name: link.name,
      isDirectory: link.isDirectory,
      isBundle: Boolean(link.isBundle),
      size: totalSize,
      fileCount: singleFileCount,
      items: publicItems,
      expiresAt: link.expiresAt,
      requirePin: link.requirePin,
      maxDownloads:
        typeof link.maxDownloads === 'number'
          ? link.maxDownloads
          : link.singleUse
            ? 1
            : null,
      singleUse: link.singleUse,
      autoAccept: Boolean(link.autoAccept),
      downloadCount: link.downloadCount,
      uploadCount: 0,
      verified,
      ...(httpsPort ? { httpsPort } : {}),
    });
  });

  // Public scoped directory entries endpoint for lazy folder browsing (requires valid PIN)
  router.get('/:token/entries', async (req, res) => {
    const onEntriesGuardError = (err) => {
      setNoStoreHeaders(res);
      return sendJsonShareError(res, err);
    };
    const guarded = await guardScopedSendShareRequest(req, res, {
      onError: onEntriesGuardError,
      requireItemForBundle: true,
      missingItemError: 'Specify an item index to browse a folder in a bundle',
    });
    if (!guarded) return;
    const { live, requestedItemIndex } = guarded;

    const selected = live.selectedItem || live.items[0];
    if (!selected || !selected.item.isDirectory) {
      setNoStoreHeaders(res);
      return res.status(400).json({
        status: 'bad_request',
        error: 'Only shared folders can be browsed',
      });
    }

    const subPathCheck = validateShareSubPath(req.query?.path, {
      allowEmpty: true,
    });
    if (!subPathCheck.ok) {
      return onEntriesGuardError(subPathCheck);
    }

    const verifiedDirs =
      live.verifiedDirs instanceof Set ? live.verifiedDirs : new Set();
    const targetDir = await resolveScopedFolderSubPath(
      req,
      selected,
      subPathCheck.subPath,
      { verifiedDirs, expectDirectory: true },
    );
    if (!targetDir.ok) {
      return onEntriesGuardError(targetDir);
    }

    let dirents;
    try {
      dirents = await fs.promises.readdir(targetDir.fullPath, {
        withFileTypes: true,
      });
    } catch (err) {
      setNoStoreHeaders(res);
      if (err && err.code === 'ENOENT') {
        return res.status(404).json({
          status: 'not_found',
          error: 'The requested folder was not found',
        });
      }
      return res.status(500).json({
        status: 'error',
        error: 'Failed to read shared folder entries',
      });
    }

    const folderRootFull = path.resolve(selected.resolved.fullPath);
    const uploadsRoot = selected.resolved.ROOT;
    const entries = [];

    for (const dirent of dirents) {
      const entryName = dirent.name;
      if (!entryName || entryName.startsWith('.') || dirent.isSymbolicLink()) {
        continue;
      }
      const childFullPath = path.resolve(targetDir.fullPath, entryName);
      if (!childFullPath.startsWith(folderRootFull + path.sep)) {
        continue;
      }
      const childSubPath = targetDir.subPath
        ? `${targetDir.subPath}/${entryName}`
        : entryName;
      const childRelFromUploads = `${selected.resolved.relPath}/${childSubPath}`;

      let childStat;
      try {
        childStat = await fs.promises.lstat(childFullPath);
      } catch {
        continue;
      }
      if (childStat.isSymbolicLink()) {
        continue;
      }

      if (childStat.isDirectory()) {
        const isSafeDir = await isSafeVaultPathAsync(
          uploadsRoot,
          childFullPath,
          { verifiedDirs },
        );
        if (!isSafeDir) {
          continue;
        }
        const dirStats = await resolveDirectoryStatsAsync(
          childFullPath,
          childStat.mtimeMs,
          getDirectoryStatsAsync,
          {
            rootDir: uploadsRoot,
            stateStore,
            excludeTargeted: true,
          },
        );
        if (dirStats.excludedCount > 0 && dirStats.fileCount === 0) {
          continue;
        }
        entries.push({
          name: entryName,
          path: childSubPath,
          isDirectory: true,
          size: dirStats.totalSize,
          fileCount: dirStats.fileCount,
        });
      } else if (childStat.isFile()) {
        if (isTargetedFileRestricted(childRelFromUploads)) {
          continue;
        }
        entries.push({
          name: entryName,
          path: childSubPath,
          isDirectory: false,
          size: childStat.size,
          fileCount: null,
        });
      }
    }

    entries.sort((a, b) => {
      if (a.isDirectory !== b.isDirectory) {
        return a.isDirectory ? -1 : 1;
      }
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
    });

    setNoStoreHeaders(res);
    return res.json({
      itemIndex: requestedItemIndex,
      rootName: selected.item.name,
      path: targetDir.subPath,
      entries,
    });
  });

  // Public SSE endpoint pushing minimal lifecycle status updates to open guest pages
  router.get('/:token/events', async (req, res) => {
    const acceptsSse = String(req.headers?.accept || '')
      .toLowerCase()
      .includes('text/event-stream');
    const sendSseStatusError = (err, { onlyOn410 = false } = {}) => {
      if (acceptsSse && (!onlyOn410 || err.httpStatus === 410)) {
        initSseResponse(res);
        writeSseStatusEvent(res, {
          status: err.status,
          ...(err.mode ? { mode: err.mode } : {}),
          ...(typeof err.downloadCount === 'number'
            ? { downloadCount: err.downloadCount }
            : {}),
          ...(typeof err.completedDownloads === 'number'
            ? { completedDownloads: err.completedDownloads }
            : {}),
          ...(typeof err.activeDownloads === 'number'
            ? { activeDownloads: err.activeDownloads }
            : {}),
          ...(err.maxDownloads !== undefined
            ? { maxDownloads: err.maxDownloads }
            : {}),
          ...(typeof err.singleUse === 'boolean'
            ? { singleUse: err.singleUse }
            : {}),
          ...(typeof err.ephemeral === 'boolean'
            ? { ephemeral: err.ephemeral }
            : {}),
        });
        return res.end();
      }
      return sendJsonShareError(res, err);
    };

    const guarded = await guardPublicShareRequest(req, res, {
      onTokenError: (err) => sendSseStatusError(err, { onlyOn410: true }),
      onLiveTargetError: (err) => sendSseStatusError(err),
    });
    if (!guarded) return;
    const { link, clientIp } = guarded;

    const sub = subscribeShareLinkSse(link, clientIp, res);
    if (!sub.ok) {
      return res.status(sub.status).json({ error: sub.error });
    }

    initSseResponse(res);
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
    const ip = getNormalizedRemoteAddress(req);
    const link = resolveShareLinkOrRespond(req, res);
    if (!link) return;

    const lockoutScope = `share:${link.id}`;
    const lockout = getPinLockoutInfo(ip, lockoutScope);

    if (lockout.locked) {
      return res.status(429).json({
        error: `Too many PIN verification attempts. Please wait ${lockout.waitSeconds} seconds.`,
        errorCode: 'SHARE_PIN_LOCKED',
        locked: true,
        waitSeconds: lockout.waitSeconds,
        remainingAttempts: 0,
      });
    }

    const live = await validateLiveTargetOrRespond(req, res, link);
    if (!live) return;

    if (!link.requirePin) {
      return res.json({ verified: true });
    }

    const rawPin =
      req.body && req.body.pin !== undefined ? String(req.body.pin).trim() : '';
    if (verifyShareLinkPin(link, rawPin)) {
      resetPinAttempts(ip, lockoutScope);
      const accessToken = issueSharePinAccessToken(link, ip);
      const remainingMs = Math.max(
        1000,
        Math.min(15 * 60 * 1000, link.expiresAt - Date.now()),
      );
      res.cookie(`airbridge_share_${link.id}`, accessToken, {
        httpOnly: true,
        sameSite: 'strict',
        secure: Boolean(req.secure || (req.socket && req.socket.encrypted)),
        path: `/api/share/${encodeURIComponent(link.token)}`,
        maxAge: remainingMs,
      });
      return res.json({ verified: true, accessToken });
    }

    const updatedLockout = recordFailedPinAttempt(ip, lockoutScope);
    if (updatedLockout.failedAttempts >= 5) {
      return res.status(429).json({
        error: 'Too many PIN verification attempts. Please wait 15 minutes.',
        errorCode: 'SHARE_PIN_LOCKED_15M',
        locked: true,
        remainingAttempts: 0,
      });
    }

    return res.status(401).json({
      error: 'Incorrect PIN',
      errorCode: 'SHARE_PIN_INCORRECT',
      verified: false,
      remainingAttempts: Math.max(0, 5 - updatedLockout.failedAttempts),
    });
  });

  const sendDownloadError = (
    req,
    res,
    { httpStatus, status, error, requirePin = false },
  ) => {
    setNoStoreHeaders(res);
    if (wantsHtmlResponse(req)) {
      return res
        .status(httpStatus)
        .type('html')
        .send(
          renderShareErrorHtml({
            status: requirePin ? 'pin_required' : status,
            message: error,
            token: req.params.token,
          }),
        );
    }
    return sendJsonShareError(res, { httpStatus, status, error, requirePin });
  };

  // Public guest request-access endpoint for host approval queue
  router.post(
    '/:token/request-access',
    requestAccessLimiter,
    async (req, res) => {
      const guarded = await guardPublicShareRequest(req, res, {
        requirePin: true,
      });
      if (!guarded) return;
      const { link, live, clientIp } = guarded;

      const body = req.body || {};
      const action = link.mode === 'receive' ? 'upload' : 'download';
      const roomControls =
        link.mode === 'receive'
          ? getRoomUploadControls(stateStore)
          : { allowUploads: true, requireReceiveReview: false };
      if (link.mode === 'receive' && !roomControls.allowUploads) {
        return res.status(403).json({
          error: 'File uploads are disabled by the room host',
          errorCode: 'SHARE_UPLOADS_DISABLED',
        });
      }
      let itemIndex = null;
      let subPath = null;
      let summary = '';
      let uploadManifest = null;

      if (action === 'download') {
        if (
          body.itemIndex !== undefined &&
          body.itemIndex !== null &&
          body.itemIndex !== ''
        ) {
          const parsedIdx = Number(body.itemIndex);
          if (
            !Number.isInteger(parsedIdx) ||
            parsedIdx < 0 ||
            parsedIdx >= live.items.length
          ) {
            return res.status(400).json({
              error: 'Invalid item index',
              errorCode: 'SHARE_INVALID_ITEM_INDEX',
            });
          }
          itemIndex = parsedIdx;
        }

        const hasSubPath =
          body.path !== undefined && body.path !== null && body.path !== '';
        if (hasSubPath) {
          if (link.isBundle && live.items.length > 1 && itemIndex === null) {
            return res.status(400).json({
              error:
                'Specify an item index to request access to a file inside a bundle folder',
              errorCode: 'SHARE_INVALID_ITEM_INDEX',
            });
          }
          const subPathCheck = validateShareSubPath(body.path, {
            allowEmpty: false,
          });
          if (!subPathCheck.ok) {
            return res.status(subPathCheck.httpStatus).json({
              error: subPathCheck.error,
              status: subPathCheck.status,
            });
          }
          const targetFolderEntry =
            itemIndex !== null ? live.items[itemIndex] : live.items[0];
          const resolvedChild = await resolveScopedFolderSubPath(
            req,
            targetFolderEntry,
            subPathCheck.subPath,
            {
              verifiedDirs:
                live.verifiedDirs instanceof Set
                  ? live.verifiedDirs
                  : new Set(),
              expectDirectory: false,
            },
          );
          if (!resolvedChild.ok) {
            return res.status(resolvedChild.httpStatus).json({
              error: resolvedChild.error,
              status: resolvedChild.status,
            });
          }
          subPath = resolvedChild.subPath;
          summary = `${resolvedChild.name} (${formatBytesCompact(resolvedChild.stat.size)})`;
        } else if (itemIndex !== null) {
          const targetEntry = live.items[itemIndex];
          summary = `${targetEntry.item.name} (${formatBytesCompact(targetEntry.item.size)})`;
        } else if (link.isBundle) {
          summary = `Download All (${live.items.length} ${live.items.length === 1 ? 'file' : 'files'})`;
        } else {
          const single = live.items[0];
          summary = `${single.item.name} (${formatBytesCompact(single.item.size)})`;
        }
      } else {
        const manifestResult = normalizeShareUploadManifest({
          fileNames: body.fileNames,
          fileCount: body.fileCount,
          totalSize: body.totalSize,
        });
        if (!manifestResult.ok) {
          return res.status(400).json({
            error: manifestResult.error,
            errorCode: 'SHARE_INVALID_UPLOAD_MANIFEST',
          });
        }
        uploadManifest = manifestResult.manifest;
        const { files: fileNames, fileCount, totalSize } = uploadManifest;
        if (fileCount === 1 && fileNames.length === 1) {
          summary =
            totalSize > 0
              ? `Upload ${fileNames[0].slice(0, 60)} (${formatBytesCompact(totalSize)})`
              : `Upload ${fileNames[0].slice(0, 60)}`;
        } else {
          summary =
            totalSize > 0
              ? `Upload ${fileCount} files (${formatBytesCompact(totalSize)})`
              : `Upload ${fileCount} files`;
        }
      }

      const deviceLabel =
        typeof body.deviceLabel === 'string' && body.deviceLabel.trim()
          ? body.deviceLabel.trim().slice(0, 80)
          : parseDeviceLabelFromUserAgent(req.headers['user-agent']);

      const created = createShareAccessRequest(link, {
        clientIp,
        deviceLabel,
        action,
        itemIndex,
        subPath,
        summary,
        uploadManifest,
        forceRequireApproval:
          link.mode === 'receive' && roomControls.requireReceiveReview,
      });

      if (!created.ok) {
        return res.status(created.status).json({
          error: created.error,
          errorCode:
            created.status === 429
              ? 'SHARE_ACCESS_REQUEST_RATE_LIMITED'
              : 'SHARE_ACCESS_REQUEST_FAILED',
        });
      }

      emitShareLinksChanged({
        type: 'share_links_updated',
        action: 'updated',
        id: link.id,
        path: link.relPath,
        ...(created.request.status === 'pending'
          ? {
              pendingRequest: {
                requestId: created.request.requestId,
                deviceLabel,
                action,
                summary,
              },
            }
          : {}),
      });

      return res
        .status(created.request.status === 'approved' ? 200 : 202)
        .json(created.request);
    },
  );

  // Public guest request-status polling endpoint
  router.get('/:token/request-status/:requestId', async (req, res) => {
    const guarded = await guardPublicShareRequest(req, res, {
      checkLiveTarget: false,
      requirePin: true,
    });
    if (!guarded) return;
    const { link, clientIp } = guarded;

    const statusResult = getShareAccessRequestStatus(
      link,
      req.params.requestId,
      clientIp,
    );
    if (!statusResult.ok) {
      return res.status(statusResult.status).json({
        error: statusResult.error,
        errorCode:
          statusResult.status === 410
            ? 'SHARE_ACCESS_REQUEST_EXPIRED'
            : 'SHARE_ACCESS_REQUEST_NOT_FOUND',
      });
    }

    return res.json(statusResult.request);
  });

  // Public scoped download endpoint (supports single file, single folder ZIP, multi-file bundle ZIP, and ?item=<index>)
  const handleScopedDownload = async (req, res) => {
    const onDownloadGuardError = (err) => sendDownloadError(req, res, err);
    const guarded = await guardScopedSendShareRequest(req, res, {
      resolveOptions: { allowExhaustedWithLease: true, req },
      onError: onDownloadGuardError,
    });
    if (!guarded) return;
    const { link, live, clientIp, requestedItemIndex } = guarded;

    const rawRequestedSubPath = req.query?.path;
    const hasRequestedSubPath =
      rawRequestedSubPath !== undefined && rawRequestedSubPath !== '';
    let requestedSubPath = null;
    if (hasRequestedSubPath) {
      if (
        link.isBundle &&
        live.items.length > 1 &&
        requestedItemIndex === null
      ) {
        return onDownloadGuardError({
          httpStatus: 400,
          status: 'bad_request',
          error:
            'Specify an item index to download a file inside a bundle folder',
        });
      }
      const subPathCheck = validateShareSubPath(rawRequestedSubPath, {
        allowEmpty: false,
      });
      if (!subPathCheck.ok) {
        return onDownloadGuardError(subPathCheck);
      }
      requestedSubPath = subPathCheck.subPath;
    }

    if (!link.autoAccept) {
      const approvalToken = extractShareApproval(req);
      if (
        !verifyShareApprovalToken(
          approvalToken,
          link.id,
          clientIp,
          'download',
          requestedItemIndex,
          { expectedSubPath: requestedSubPath },
        )
      ) {
        return sendDownloadError(req, res, {
          httpStatus: 403,
          status: 'approval_required',
          error: 'Host approval required before downloading',
        });
      }
    }

    const onConsumeDownload = (request, rangeInfo) => {
      const leaseMeta = { deferCommit: true };
      const allowed = consumeShareDownload(request, link, rangeInfo, leaseMeta);
      if (!allowed) {
        if (wantsHtmlResponse(request)) {
          sendDownloadError(request, res, {
            httpStatus: 410,
            status: 'exhausted',
            error:
              link.maxDownloads === 1
                ? 'This single-use share link has already been downloaded'
                : 'This share link has reached its download limit',
          });
        }
        return false;
      }
      if (request && request.method !== 'HEAD') {
        const downloadLimit =
          typeof link.maxDownloads === 'number'
            ? link.maxDownloads
            : link.singleUse
              ? 1
              : null;
        const activeCount = beginShareDownload(link);

        emitShareLinksChanged({
          type: 'share_links_updated',
          action: 'consumed',
          id: link.id,
          path: link.relPath,
          downloadCount: link.downloadCount,
          completedDownloads: link.completedDownloads || 0,
          activeDownloads: activeCount,
          maxDownloads: downloadLimit,
          singleUse: Boolean(link.singleUse),
          ephemeral: Boolean(link.ephemeral),
        });
        emitShareLinksChanged({
          type: 'share_links_updated',
          action: 'download_started',
          id: link.id,
          path: link.relPath,
          downloadCount: link.downloadCount,
          completedDownloads: link.completedDownloads || 0,
          activeDownloads: activeCount,
          maxDownloads: downloadLimit,
          singleUse: Boolean(link.singleUse),
          ephemeral: Boolean(link.ephemeral),
        });
        notifyShareLinkSubscribers(link.id, {
          status: 'download_started',
          mode: 'send',
          downloadCount: link.downloadCount,
          completedDownloads: link.completedDownloads || 0,
          activeDownloads: activeCount,
          maxDownloads: downloadLimit,
          singleUse: Boolean(link.singleUse),
          ephemeral: Boolean(link.ephemeral),
        });

        let finished = false;
        let aborted = false;
        let settled = false;

        const onAborted = () => {
          aborted = true;
        };
        const settleDownload = () => {
          if (settled) return;
          settled = true;
          request.off?.('aborted', onAborted);
          res.off?.('finish', onFinish);
          res.off?.('close', settleDownload);

          const streamCompleted =
            finished &&
            !aborted &&
            !request.aborted &&
            (typeof res.statusCode !== 'number' || res.statusCode < 400);
          const {
            activeDownloads,
            completedDownloads,
            downloadCompleted,
            hasActiveLeases,
            exhausted,
          } = finishShareDownload(link, {
            completed: streamCompleted,
            leaseMeta,
          });

          if (downloadCompleted) {
            emitShareLinksChanged({
              type: 'share_links_updated',
              action: 'download_completed',
              id: link.id,
              path: link.relPath,
              downloadCount: link.downloadCount,
              completedDownloads,
              activeDownloads,
              maxDownloads: downloadLimit,
              singleUse: Boolean(link.singleUse),
              ephemeral: Boolean(link.ephemeral),
            });
            notifyShareLinkSubscribers(link.id, {
              status: 'download_completed',
              mode: 'send',
              downloadCount: link.downloadCount,
              completedDownloads,
              activeDownloads,
              maxDownloads: downloadLimit,
              singleUse: Boolean(link.singleUse),
              ephemeral: Boolean(link.ephemeral),
            });
          }

          if (exhausted && activeDownloads === 0 && !hasActiveLeases) {
            notifyShareLinkSubscribers(
              link.id,
              {
                status: 'exhausted',
                mode: 'send',
                downloadCount: link.downloadCount,
                completedDownloads,
                activeDownloads: 0,
                maxDownloads: downloadLimit,
                singleUse: Boolean(link.singleUse),
                ephemeral: Boolean(link.ephemeral),
              },
              { close: true },
            );
            if (link.ephemeral) {
              requestEphemeralPurge(link);
            }
          } else if (
            link.ephemeral &&
            (link.purgeRequested ||
              link.revoked ||
              Date.now() > link.expiresAt) &&
            activeDownloads === 0 &&
            !hasActiveLeases
          ) {
            requestEphemeralPurge(link);
          }
        };
        const onFinish = () => {
          finished = true;
          settleDownload();
        };

        request.on('aborted', onAborted);
        res.once('finish', onFinish);
        res.once('close', settleDownload);
      }
      return true;
    };

    if (requestedSubPath !== null) {
      const selectedFolder =
        requestedItemIndex !== null
          ? live.selectedItem || live.items[requestedItemIndex]
          : live.selectedItem || live.items[0];
      const resolvedChild = await resolveScopedFolderSubPath(
        req,
        selectedFolder,
        requestedSubPath,
        {
          verifiedDirs:
            live.verifiedDirs instanceof Set ? live.verifiedDirs : new Set(),
          expectDirectory: false,
        },
      );
      if (!resolvedChild.ok) {
        return onDownloadGuardError(resolvedChild);
      }
      return serveScopedFile(req, res, resolvedChild.relFromUploads, {
        onConsumeDownload,
        resolvedEntry: {
          fullPath: resolvedChild.fullPath,
          relFromUploads: resolvedChild.relFromUploads,
          stat: resolvedChild.stat,
        },
      });
    }

    if (requestedItemIndex !== null) {
      const selected = live.selectedItem || live.items[requestedItemIndex];
      if (selected.item.isDirectory) {
        return streamScopedFolderZip(
          req,
          res,
          selected.resolved.fullPath,
          selected.item.name,
          { onConsumeDownload },
        );
      }
      return serveScopedFile(req, res, selected.item.relPath, {
        onConsumeDownload,
        resolvedEntry: {
          fullPath: selected.resolved.fullPath,
          relFromUploads: selected.resolved.relPath,
          stat: selected.stat,
        },
      });
    }

    if (link.isBundle && live.items.length > 1) {
      const verifiedDirs =
        live.verifiedDirs instanceof Set ? live.verifiedDirs : new Set();
      const itemDescriptors = await mapWithConcurrency(
        live.items,
        SHARE_BUNDLE_FS_CONCURRENCY,
        async (entry) => {
          if (!entry.item.isDirectory) {
            return { isDirectory: false, entry };
          }
          const stats = await resolveDirectoryStatsAsync(
            entry.resolved.fullPath,
            entry.stat.mtimeMs,
            getDirectoryStatsAsync,
            {
              rootDir: entry.resolved.ROOT,
              stateStore,
              excludeTargeted: true,
            },
          );
          return { isDirectory: true, entry, entries: stats.entries };
        },
      );

      const nestedChecks = [];
      for (const desc of itemDescriptors) {
        if (!desc.isDirectory) continue;
        for (const nested of desc.entries) {
          nestedChecks.push({
            rootDir: desc.entry.resolved.ROOT,
            fullPath: nested.fullPath,
          });
        }
      }

      const safetyFlags = await mapWithConcurrency(
        nestedChecks,
        SHARE_BUNDLE_FS_CONCURRENCY,
        (check) =>
          isSafeVaultPathAsync(check.rootDir, check.fullPath, { verifiedDirs }),
      );

      const explicitEntries = [];
      let safetyIndex = 0;
      for (const desc of itemDescriptors) {
        const { entry } = desc;
        if (desc.isDirectory) {
          for (const nested of desc.entries) {
            const isSafe = safetyFlags[safetyIndex++];
            if (!isSafe) continue;
            const nestedRel =
              nested.relFromUploads ||
              `${entry.item.relPath}/${nested.archiveName}`;
            explicitEntries.push({
              fullPath: nested.fullPath,
              archiveName: `${entry.item.relPath}/${nested.archiveName}`,
              relFromUploads: nestedRel,
              filename: path.basename(nested.fullPath),
              size: nested.size,
              mtimeMs: nested.mtimeMs,
            });
          }
        } else {
          explicitEntries.push({
            fullPath: entry.resolved.fullPath,
            archiveName: entry.item.relPath,
            relFromUploads: entry.item.relPath,
            filename: entry.item.name,
            size: entry.stat.size,
            mtimeMs: entry.stat.mtimeMs,
          });
        }
      }

      if (explicitEntries.length === 0) {
        return sendDownloadError(req, res, {
          httpStatus: 404,
          status: 'unavailable',
          error: 'No files available in shared bundle',
        });
      }

      const bundleZipName = `AirBridge_Share_${link.id}`;
      return streamScopedBundleZip(req, res, explicitEntries, bundleZipName, {
        onConsumeDownload,
      });
    }

    const single = live.selectedItem || live.items[0];
    if (single.item.isDirectory) {
      return streamScopedFolderZip(
        req,
        res,
        single.resolved.fullPath,
        single.item.name,
        { onConsumeDownload },
      );
    }

    return serveScopedFile(req, res, single.item.relPath, {
      onConsumeDownload,
      resolvedEntry: {
        fullPath: single.resolved.fullPath,
        relFromUploads: single.resolved.relPath,
        stat: single.stat,
      },
    });
  };

  router.get('/:token/download', handleScopedDownload);
  router.head('/:token/download', handleScopedDownload);

  // Public read-only ABENC2 header prefix endpoint for pre-download passphrase verification (never consumes quota)
  const handleScopedEncryptedHeader = async (req, res) => {
    const onHeaderGuardError = (err) => {
      setNoStoreHeaders(res);
      return sendJsonShareError(res, err);
    };
    const guarded = await guardScopedSendShareRequest(req, res, {
      onError: onHeaderGuardError,
      requireItemForBundle: true,
      missingItemError:
        'Specify an item index to read an encrypted header in a bundle',
    });
    if (!guarded) return;
    const { link, live, clientIp, requestedItemIndex } = guarded;

    const rawRequestedSubPath = req.query?.path;
    const hasRequestedSubPath =
      rawRequestedSubPath !== undefined && rawRequestedSubPath !== '';
    let requestedSubPath = null;
    if (hasRequestedSubPath) {
      const subPathCheck = validateShareSubPath(rawRequestedSubPath, {
        allowEmpty: false,
      });
      if (!subPathCheck.ok) {
        return onHeaderGuardError(subPathCheck);
      }
      requestedSubPath = subPathCheck.subPath;
    }

    if (!link.autoAccept) {
      const approvalToken = extractShareApproval(req);
      if (
        !verifyShareApprovalToken(
          approvalToken,
          link.id,
          clientIp,
          'download',
          requestedItemIndex,
          { expectedSubPath: requestedSubPath },
        )
      ) {
        return onHeaderGuardError({
          httpStatus: 403,
          status: 'approval_required',
          error: 'Host approval required before downloading',
        });
      }
    }

    const selected = live.selectedItem || live.items[0];
    let targetFullPath = null;
    let targetName = '';
    if (requestedSubPath !== null) {
      const resolvedChild = await resolveScopedFolderSubPath(
        req,
        selected,
        requestedSubPath,
        {
          verifiedDirs:
            live.verifiedDirs instanceof Set ? live.verifiedDirs : new Set(),
          expectDirectory: false,
        },
      );
      if (!resolvedChild.ok) {
        return onHeaderGuardError(resolvedChild);
      }
      targetFullPath = resolvedChild.fullPath;
      targetName = resolvedChild.name;
    } else {
      if (!selected || selected.item.isDirectory) {
        setNoStoreHeaders(res);
        return res.status(400).json({
          status: 'bad_request',
          error: 'Folders do not have an encrypted header',
        });
      }
      targetFullPath = selected.resolved.fullPath;
      targetName = selected.item.name;
    }

    if (
      !String(targetName || '')
        .trim()
        .toLowerCase()
        .endsWith('.abenc')
    ) {
      setNoStoreHeaders(res);
      return res.status(415).json({
        status: 'unsupported_media_type',
        error: 'Only encrypted .abenc files have an encrypted header',
      });
    }

    let fh = null;
    try {
      fh = await fs.promises.open(targetFullPath, 'r');
      const fixedBuf = Buffer.alloc(ABENC2_FIXED_PREFIX_BYTES);
      let fixedRead = 0;
      while (fixedRead < ABENC2_FIXED_PREFIX_BYTES) {
        const { bytesRead } = await fh.read(
          fixedBuf,
          fixedRead,
          ABENC2_FIXED_PREFIX_BYTES - fixedRead,
          fixedRead,
        );
        if (bytesRead === 0) break;
        fixedRead += bytesRead;
      }

      if (
        fixedRead < ABENC2_MAGIC.length ||
        !fixedBuf.subarray(0, ABENC2_MAGIC.length).equals(ABENC2_MAGIC)
      ) {
        setNoStoreHeaders(res);
        return res.status(415).json({
          status: 'unsupported_media_type',
          error: 'File is not an ABENC2 encrypted payload',
        });
      }

      if (fixedRead < ABENC2_FIXED_PREFIX_BYTES) {
        setNoStoreHeaders(res);
        return res.status(400).json({
          status: 'bad_request',
          error: 'Truncated ABENC2 header',
        });
      }

      const metaCipherLen = fixedBuf.readUInt32BE(ABENC2_HEADER_BYTES);
      if (
        metaCipherLen < ABENC2_GCM_TAG_BYTES ||
        metaCipherLen > ABENC2_MAX_METADATA_BYTES + ABENC2_GCM_TAG_BYTES
      ) {
        setNoStoreHeaders(res);
        return res.status(400).json({
          status: 'bad_request',
          error: 'Invalid ABENC2 metadata length',
        });
      }

      const prefixBytesLength = ABENC2_FIXED_PREFIX_BYTES + metaCipherLen;
      if (prefixBytesLength > ABENC2_MAX_PREFIX_BYTES) {
        setNoStoreHeaders(res);
        return res.status(400).json({
          status: 'bad_request',
          error: 'Invalid ABENC2 metadata length',
        });
      }

      const prefixBuf = Buffer.allocUnsafe(prefixBytesLength);
      fixedBuf.copy(prefixBuf, 0, 0, ABENC2_FIXED_PREFIX_BYTES);
      let metaRead = 0;
      while (metaRead < metaCipherLen) {
        const { bytesRead } = await fh.read(
          prefixBuf,
          ABENC2_FIXED_PREFIX_BYTES + metaRead,
          metaCipherLen - metaRead,
          ABENC2_FIXED_PREFIX_BYTES + metaRead,
        );
        if (bytesRead === 0) break;
        metaRead += bytesRead;
      }

      if (metaRead < metaCipherLen) {
        setNoStoreHeaders(res);
        return res.status(400).json({
          status: 'bad_request',
          error: 'Truncated ABENC2 metadata frame',
        });
      }

      setNoStoreHeaders(res);
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Length', String(prefixBytesLength));
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (req.method === 'HEAD') {
        return res.status(200).end();
      }
      return res.status(200).send(prefixBuf);
    } catch (err) {
      setNoStoreHeaders(res);
      if (err && err.code === 'ENOENT') {
        return res.status(404).json({
          status: 'unavailable',
          error: 'The shared item is no longer available',
        });
      }
      return res.status(500).json({
        status: 'error',
        error: 'Failed to read encrypted header',
      });
    } finally {
      if (fh) {
        await fh.close().catch(() => {});
      }
    }
  };

  router.get(
    '/:token/encrypted-header',
    encryptedHeaderLimiter,
    handleScopedEncryptedHeader,
  );
  router.head(
    '/:token/encrypted-header',
    encryptedHeaderLimiter,
    handleScopedEncryptedHeader,
  );

  // Public sandboxed inline preview endpoint (verified, auto-accepted, unlimited-download, non-encrypted files only)
  const handleScopedPreview = async (req, res) => {
    const onPreviewGuardError = (err) => {
      setNoStoreHeaders(res);
      return sendJsonShareError(res, err);
    };
    const guarded = await guardScopedSendShareRequest(req, res, {
      onError: onPreviewGuardError,
      requireItemForBundle: true,
      beforeItemValidation: (link) => {
        const effectiveMaxDownloads =
          typeof link.maxDownloads === 'number'
            ? link.maxDownloads
            : link.singleUse
              ? 1
              : null;

        if (effectiveMaxDownloads !== null) {
          setNoStoreHeaders(res);
          res.status(403).json({
            status: 'preview_disabled',
            error:
              effectiveMaxDownloads === 1
                ? 'Inline preview is disabled for single-use share links'
                : 'Inline preview is disabled for download-limited share links',
          });
          return false;
        }

        if (!link.autoAccept) {
          setNoStoreHeaders(res);
          res.status(403).json({
            status: 'approval_required',
            error: 'Host approval is required before previewing',
          });
          return false;
        }

        return true;
      },
    });
    if (!guarded) return;
    const { live } = guarded;

    const selected = live.selectedItem || live.items[0];
    const rawRequestedSubPath = req.query?.path;
    const hasRequestedSubPath =
      rawRequestedSubPath !== undefined && rawRequestedSubPath !== '';

    let targetRelPath = '';
    let targetFullPath = '';
    let targetStat = null;
    let targetName = '';

    if (hasRequestedSubPath) {
      const subPathCheck = validateShareSubPath(rawRequestedSubPath, {
        allowEmpty: false,
      });
      if (!subPathCheck.ok) {
        return onPreviewGuardError(subPathCheck);
      }
      const resolvedChild = await resolveScopedFolderSubPath(
        req,
        selected,
        subPathCheck.subPath,
        {
          verifiedDirs:
            live.verifiedDirs instanceof Set ? live.verifiedDirs : new Set(),
          expectDirectory: false,
        },
      );
      if (!resolvedChild.ok) {
        return onPreviewGuardError(resolvedChild);
      }
      targetRelPath = resolvedChild.relFromUploads;
      targetFullPath = resolvedChild.fullPath;
      targetStat = resolvedChild.stat;
      targetName = resolvedChild.name;
    } else {
      if (!selected || selected.item.isDirectory) {
        setNoStoreHeaders(res);
        return res.status(400).json({
          status: 'bad_request',
          error: 'Folders cannot be previewed inline',
        });
      }
      targetRelPath = selected.item.relPath;
      targetFullPath = selected.resolved.fullPath;
      targetStat = selected.stat;
      targetName = selected.item.name;
    }

    if (
      String(targetName || '')
        .trim()
        .toLowerCase()
        .endsWith('.abenc')
    ) {
      setNoStoreHeaders(res);
      return res.status(403).json({
        status: 'preview_disabled',
        error: 'Encrypted files cannot be previewed inline',
      });
    }

    return serveScopedFile(req, res, targetRelPath, {
      inlineSafe: true,
      resolvedEntry: {
        fullPath: targetFullPath,
        relFromUploads: targetRelPath,
        stat: targetStat,
      },
    });
  };

  router.get('/:token/preview', handleScopedPreview);
  router.head('/:token/preview', handleScopedPreview);

  async function cleanupShareUploadFiles(files, ROOT, ctx) {
    const pathsToUnlink = new Set();
    if (Array.isArray(files)) {
      for (const f of files) {
        if (f && f.path) {
          pathsToUnlink.add(path.resolve(f.path));
        }
      }
    }
    if (ctx && ctx.writtenPaths instanceof Set) {
      for (const writtenPath of ctx.writtenPaths) {
        if (writtenPath) {
          pathsToUnlink.add(path.resolve(writtenPath));
        }
      }
    }
    if (pathsToUnlink.size > 0) {
      await Promise.all(
        [...pathsToUnlink].map(async (candidatePath) => {
          const resolvedPath = path.resolve(candidatePath);
          const rel = path.relative(ROOT, resolvedPath);
          if (
            rel &&
            !rel.startsWith('..') &&
            !path.isAbsolute(rel) &&
            resolvedPath.startsWith(ROOT + path.sep)
          ) {
            await fs.promises.unlink(resolvedPath).catch(() => {});
          }
        }),
      );
    }
    if (
      ctx &&
      ctx.link &&
      ctx.link.uploadedNames instanceof Set &&
      Array.isArray(ctx.addedUploadedNames)
    ) {
      for (const addedKey of ctx.addedUploadedNames) {
        ctx.link.uploadedNames.delete(addedKey);
      }
      ctx.addedUploadedNames.length = 0;
    }
  }

  // Public scoped Receive-via-Link upload endpoint (strictly isolated drop folder, never mints office_user session)
  router.post(
    '/:token/upload',
    async (req, res, next) => {
      const link = resolveShareLinkOrRespond(req, res);
      if (!link) return;

      if (link.mode !== 'receive' || !link.dropFolder) {
        return res
          .status(400)
          .json({ error: 'This share link does not accept uploads' });
      }

      const { allowUploads, requireReceiveReview } =
        getRoomUploadControls(stateStore);
      if (!allowUploads) {
        return res
          .status(403)
          .json({ error: 'File uploads are disabled by the room host' });
      }

      const clientIp = getNormalizedRemoteAddress(req);
      if (!verifySharePinOrRespond(req, res, link, clientIp)) {
        return;
      }

      const requireApproval = !link.autoAccept || requireReceiveReview;
      let approvalClaim = null;
      if (requireApproval) {
        const approvalToken = extractShareApproval(req);
        const claimResult = claimShareUploadApproval(
          link,
          approvalToken,
          clientIp,
          {
            requireHostApproval: requireReceiveReview,
          },
        );
        if (!claimResult.ok) {
          return res.status(403).json({
            error:
              claimResult.error || 'Host approval required before uploading',
            requireApproval: true,
          });
        }
        approvalClaim = claimResult;
        res.once('close', () => {
          if (!res.writableEnded) {
            approvalClaim.release();
          }
        });
      }

      const contentLength =
        parseInt(req.headers['content-length'] || '0', 10) || 0;
      if (approvalClaim) {
        const maxMultipartOverhead =
          64 * 1024 + approvalClaim.manifest.fileCount * 4096;
        if (
          contentLength >
          approvalClaim.manifest.totalSize + maxMultipartOverhead
        ) {
          approvalClaim.consume();
          return res.status(403).json({
            error: 'Uploaded payload exceeds the approved manifest size',
          });
        }
      }

      if (
        typeof hasSufficientDiskSpace === 'function' &&
        !(await hasSufficientDiskSpace(contentLength))
      ) {
        if (approvalClaim) approvalClaim.release();
        return res
          .status(507)
          .json({ error: 'Insufficient disk space on host storage' });
      }

      const ROOT = path.resolve(resolveUploadsDir());
      const dropDir = path.resolve(ROOT, link.dropFolder);
      const verifiedDirs = new Set();
      if (
        !dropDir.startsWith(ROOT + path.sep) ||
        !(await isSafeVaultPathAsync(ROOT, dropDir, { verifiedDirs }))
      ) {
        if (approvalClaim) approvalClaim.release();
        return res
          .status(403)
          .json({ error: 'Forbidden: invalid drop folder' });
      }

      const uploadCtx = {
        link,
        ROOT,
        dropDir,
        fileCounter: 0,
        verifiedDirs,
        approvalClaim,
        addedUploadedNames: [],
        writtenPaths: new Set(),
        aborted: false,
        completed: false,
      };
      shareUploadContextMap.set(req, uploadCtx);

      const handleClientAbort = () => {
        if (uploadCtx.completed || uploadCtx.aborted) return;
        uploadCtx.aborted = true;
        if (approvalClaim) {
          approvalClaim.release();
        }
        void cleanupShareUploadFiles(req.files, ROOT, uploadCtx);
      };
      req.once('aborted', handleClientAbort);
      res.once('close', () => {
        if (!res.writableEnded && !uploadCtx.completed) {
          handleClientAbort();
        }
      });

      const activeUpload = approvalClaim
        ? multer({
            storage: shareDropStorage,
            limits: {
              fieldSize: 10 * 1024 * 1024,
              files: approvalClaim.manifest.fileCount,
              fileSize: approvalClaim.manifest.totalSize,
            },
          })
        : shareDropUpload;

      return activeUpload.array('files')(req, res, async (err) => {
        if (
          uploadCtx.aborted ||
          req.aborted ||
          (req.destroyed && !req.complete) ||
          (res.destroyed && !res.writableEnded) ||
          (err && err.aborted)
        ) {
          uploadCtx.aborted = true;
          await cleanupShareUploadFiles(req.files, ROOT, uploadCtx);
          if (approvalClaim) {
            approvalClaim.release();
          }
          if (!res.writableEnded && !res.destroyed) {
            return res.status(499).json({ error: 'Upload canceled' });
          }
          return;
        }
        if (err) {
          await cleanupShareUploadFiles(req.files, ROOT, uploadCtx);
          if (approvalClaim) {
            if (
              err.manifestMismatch ||
              err.status === 403 ||
              err.code === 'LIMIT_FILE_COUNT' ||
              err.code === 'LIMIT_FILE_SIZE'
            ) {
              approvalClaim.consume();
              const message =
                err.code === 'LIMIT_FILE_COUNT' ||
                err.code === 'LIMIT_FILE_SIZE'
                  ? 'Uploaded files exceed the approved manifest limits'
                  : err.message ||
                    'Uploaded files do not match the approved manifest';
              return res.status(403).json({ error: message });
            }
            approvalClaim.release();
          }
          const status =
            err.status || (err.code === 'LIMIT_FILE_COUNT' ? 400 : 400);
          return res
            .status(status)
            .json({ error: err.message || 'Upload failed' });
        }
        return next();
      });
    },
    async (req, res) => {
      const ctx = shareUploadContextMap.get(req);
      if (!ctx) {
        return res
          .status(500)
          .json({ error: 'Upload session context unavailable' });
      }

      const { link, ROOT, approvalClaim } = ctx;
      const cleanupUploadedFiles = () =>
        cleanupShareUploadFiles(req.files, ROOT, ctx);

      if (
        ctx.aborted ||
        req.aborted ||
        (req.destroyed && !req.complete) ||
        (res.destroyed && !res.writableEnded)
      ) {
        ctx.aborted = true;
        await cleanupUploadedFiles();
        if (approvalClaim) approvalClaim.release();
        return;
      }

      if (approvalClaim) {
        const batchCheck = approvalClaim.verifyUploadedBatch(req.files);
        if (!batchCheck.ok) {
          await cleanupUploadedFiles();
          approvalClaim.consume();
          return res.status(403).json({ error: batchCheck.error });
        }
      }

      if (!Array.isArray(req.files) || req.files.length === 0) {
        return res.status(400).json({ error: 'No files uploaded' });
      }

      if (
        typeof hasSufficientDiskSpace === 'function' &&
        !(await hasSufficientDiskSpace())
      ) {
        await cleanupUploadedFiles();
        if (approvalClaim) approvalClaim.release();
        return res
          .status(507)
          .json({ error: 'Insufficient disk space on host storage' });
      }

      const uploadedMtimes = parseUploadedMtimesList(req.body);
      const realRoot = await resolveVaultRealRootAsync(ROOT).catch(() => null);
      const verifiedDirs =
        ctx.verifiedDirs instanceof Set ? ctx.verifiedDirs : new Set();
      const outcomes = await mapWithConcurrency(
        req.files,
        SHARE_BUNDLE_FS_CONCURRENCY,
        async (file, fileIndex) => {
          const canonical = await canonicalizeVaultPathAsync(ROOT, file.path, {
            realRoot,
            verifiedDirs,
          });
          if (!canonical.ok) {
            return {
              ok: false,
              error: 'Forbidden: symbolic links are not allowed',
            };
          }
          const relFromUploads =
            canonical.relFromUploads ||
            path.relative(ROOT, file.path).replace(/\\/g, '/');
          if (hasHiddenPathSegment(relFromUploads)) {
            return {
              ok: false,
              error: 'Forbidden: hidden dot-prefixed paths are not allowed',
            };
          }
          const requestedMtimeMs =
            uploadedMtimes && fileIndex < uploadedMtimes.length
              ? uploadedMtimes[fileIndex]
              : null;
          if (requestedMtimeMs !== null) {
            await applyFileMtimeBestEffort(file.path, requestedMtimeMs);
          }
          return { ok: true, file, relFromUploads };
        },
      );

      const uploadedFiles = [];
      for (const outcome of outcomes) {
        if (!outcome.ok) {
          await cleanupUploadedFiles();
          if (approvalClaim) approvalClaim.consume();
          return res.status(403).json({ error: outcome.error });
        }
        const { file, relFromUploads } = outcome;
        uploadedFiles.push({
          name: file.filename,
          originalName: file.originalname,
          relativePath: relFromUploads,
          folder: link.dropFolder,
          size: file.size,
          mimetype: file.mimetype,
          path: `/api/files/${relFromUploads.split('/').map(encodeURIComponent).join('/')}`,
          uploadedAt: Date.now(),
          targeted: false,
        });
      }

      if (
        ctx.aborted ||
        req.aborted ||
        (req.destroyed && !req.complete) ||
        (res.destroyed && !res.writableEnded)
      ) {
        ctx.aborted = true;
        await cleanupUploadedFiles();
        if (approvalClaim) approvalClaim.release();
        return;
      }

      if (!consumeShareUpload(link)) {
        await cleanupUploadedFiles();
        if (approvalClaim) approvalClaim.consume();
        return res.status(410).json({
          error:
            link.maxDownloads === 1
              ? 'This single-use receive link has already been used'
              : 'This receive link has reached its upload limit',
          status: 'exhausted',
          mode: 'receive',
        });
      }

      ctx.completed = true;

      if (approvalClaim) {
        approvalClaim.consume();
      }

      if (typeof invalidateCache === 'function') {
        invalidateCache([link.dropFolder]);
      }

      const senderLabel =
        req.body &&
        typeof req.body.sender === 'string' &&
        req.body.sender.trim()
          ? req.body.sender.trim().slice(0, 60)
          : `Guest (${parseDeviceLabelFromUserAgent(req.headers['user-agent'])})`;

      if (typeof broadcastFilesUploaded === 'function') {
        broadcastFilesUploaded(uploadedFiles, senderLabel, null);
      }

      emitShareLinksChanged({
        type: 'share_links_updated',
        action: 'consumed',
        id: link.id,
        path: link.relPath,
        uploadCount: link.uploadCount,
      });
      const uploadLimit =
        typeof link.maxDownloads === 'number'
          ? link.maxDownloads
          : link.singleUse
            ? 1
            : null;
      if (uploadLimit !== null && link.uploadCount >= uploadLimit) {
        notifyShareLinkSubscribers(
          link.id,
          {
            status: 'exhausted',
            mode: 'receive',
            uploadCount: link.uploadCount,
            maxDownloads: uploadLimit,
          },
          { close: true },
        );
      } else if (uploadLimit !== null) {
        notifyShareLinkSubscribers(link.id, {
          status: 'updated',
          uploadCount: link.uploadCount,
          maxDownloads: uploadLimit,
        });
      }

      return res.status(201).json({
        success: true,
        uploadedCount: uploadedFiles.length,
        files: uploadedFiles.map((f) => ({
          name: f.name,
          originalName: f.originalName,
          size: f.size,
        })),
      });
    },
  );

  return router;
}

module.exports = {
  createShareLinksManagementRouter,
  createShareLinksPublicRouter,
  resetShareLinkRateLimiters,
};
