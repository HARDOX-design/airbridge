const path = require('path');
const crypto = require('crypto');
const {
  validateWritableDirectory,
  expandHomeDir,
  sanitizeDisplayPath,
} = require('./storageManager');
const {
  resolveUploadTarget,
  hasHiddenPathSegment,
  resolveVaultRealRootAsync,
  canonicalizeVaultPathAsync,
  validateFilenameSegment,
} = require('./uploadPaths');
const { normalizeCollisionPolicy } = require('./collisionPolicy');
const { mapWithConcurrency } = require('./concurrency');
const {
  getNormalizedRemoteAddress,
  getClientDeviceId,
  isHostRequest,
} = require('../middleware/auth');

const DEFAULT_PENDING_TIMEOUT_MS = 60 * 1000; // 60 seconds
const DEFAULT_APPROVED_TTL_MS = 15 * 60 * 1000; // 15 minutes
const DEFAULT_MAX_SESSIONS = 100;
const MAX_MANIFEST_FILES = 5000;
const PREFLIGHT_FS_CONCURRENCY = 16;
const VALID_CONFLICT_ACTIONS = new Set(['keep_both', 'replace', 'skip']);

const PREFLIGHT_ERROR_CODES = Object.freeze({
  RENAME_NOT_STRING: 'PREFLIGHT_RENAME_NOT_STRING',
  RENAME_EMPTY: 'PREFLIGHT_RENAME_EMPTY',
  RENAME_INVALID: 'PREFLIGHT_RENAME_INVALID',
  RENAME_CONTROL_CHARS: 'PREFLIGHT_RENAME_CONTROL_CHARS',
  RENAME_BACKSLASH: 'PREFLIGHT_RENAME_BACKSLASH',
  RENAME_INVALID_PATH: 'PREFLIGHT_RENAME_INVALID_PATH',
  RENAME_HIDDEN_NAME: 'PREFLIGHT_RENAME_HIDDEN_NAME',
  RENAME_TRAILING_DOT_OR_SPACE: 'PREFLIGHT_RENAME_TRAILING_DOT_OR_SPACE',
  RENAME_HIDDEN_SEGMENT: 'PREFLIGHT_RENAME_HIDDEN_SEGMENT',
  RENAME_INVALID_SEGMENT: 'PREFLIGHT_RENAME_INVALID_SEGMENT',
  RENAME_RESERVED_NAME: 'PREFLIGHT_RENAME_RESERVED_NAME',
  DESTINATION_REQUIRED: 'PREFLIGHT_DESTINATION_REQUIRED',
  DESTINATION_INVALID: 'PREFLIGHT_DESTINATION_INVALID',
  DESTINATION_HIDDEN: 'PREFLIGHT_DESTINATION_HIDDEN',
  DESTINATION_UNWRITABLE: 'PREFLIGHT_DESTINATION_UNWRITABLE',
  MANIFEST_EMPTY: 'PREFLIGHT_MANIFEST_EMPTY',
  MANIFEST_TOO_MANY_FILES: 'PREFLIGHT_MANIFEST_TOO_MANY_FILES',
  SAVE_DIR_UNAVAILABLE: 'PREFLIGHT_SAVE_DIR_UNAVAILABLE',
  INVALID_MANIFEST_ENTRY: 'PREFLIGHT_INVALID_MANIFEST_ENTRY',
  INVALID_OR_HIDDEN_PATH: 'PREFLIGHT_INVALID_OR_HIDDEN_PATH',
  PATH_TRAVERSAL: 'PREFLIGHT_PATH_TRAVERSAL',
  SYMLINK_NOT_ALLOWED: 'PREFLIGHT_SYMLINK_NOT_ALLOWED',
  DESTINATION_INSPECT_FAILED: 'PREFLIGHT_DESTINATION_INSPECT_FAILED',
  SESSION_NOT_FOUND: 'PREFLIGHT_SESSION_NOT_FOUND',
  SESSION_EXPIRED: 'PREFLIGHT_SESSION_EXPIRED',
  SESSION_ALREADY_RESOLVED: 'PREFLIGHT_SESSION_ALREADY_RESOLVED',
  INVALID_CONFLICT_ACTION: 'PREFLIGHT_INVALID_CONFLICT_ACTION',
  SESSION_FORBIDDEN: 'PREFLIGHT_SESSION_FORBIDDEN',
  TRANSFER_DECLINED: 'PREFLIGHT_TRANSFER_DECLINED',
  TRANSFER_TIMED_OUT: 'PREFLIGHT_TRANSFER_TIMED_OUT',
  TOKEN_INVALID_OR_EXPIRED: 'PREFLIGHT_TOKEN_INVALID_OR_EXPIRED',
  APPROVAL_REQUIRED: 'PREFLIGHT_APPROVAL_REQUIRED',
  TOKEN_EXPIRED: 'PREFLIGHT_TOKEN_EXPIRED',
  TOKEN_FORBIDDEN: 'PREFLIGHT_TOKEN_FORBIDDEN',
});

function resolvePositiveTimeout(optionVal, envName, fallback) {
  if (Number.isFinite(optionVal) && optionVal > 0) return Math.floor(optionVal);
  const envVal =
    process.env[envName] !== undefined ? Number(process.env[envName]) : NaN;
  if (Number.isFinite(envVal) && envVal > 0) return Math.floor(envVal);
  return fallback;
}

function stripLeadingAndTrailingSlashes(str) {
  let start = 0;
  let end = str.length;
  while (start < end && str.charCodeAt(start) === 47) start++;
  while (end > start && str.charCodeAt(end - 1) === 47) end--;
  return str.slice(start, end);
}

function resolveBoundedPollDelayMs(waitMs) {
  const numeric = Number(waitMs);
  if (!Number.isFinite(numeric) || numeric <= 0) return 0;
  if (numeric <= 250) return 250;
  if (numeric <= 1000) return 1000;
  if (numeric <= 5000) return 5000;
  return 15000;
}

function normalizeManifestRelativePath(rawPath) {
  if (typeof rawPath !== 'string') return '';
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\0')) return '';
  const posixRaw = trimmed.replace(/\\/g, '/');
  if (posixRaw.startsWith('/') || /^[a-zA-Z]:/.test(posixRaw)) return '';
  const normalized = path.posix.normalize(posixRaw);
  if (
    !normalized ||
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized.includes('/../')
  ) {
    return '';
  }
  const stripped = stripLeadingAndTrailingSlashes(normalized);
  if (!stripped || hasHiddenPathSegment(stripped)) return '';
  return stripped;
}

function mapSegmentErrorToCode(errorMessage) {
  if (!errorMessage) return PREFLIGHT_ERROR_CODES.RENAME_INVALID_SEGMENT;
  if (errorMessage.includes('control characters'))
    return PREFLIGHT_ERROR_CODES.RENAME_CONTROL_CHARS;
  if (errorMessage.includes('Hidden dot-prefixed'))
    return PREFLIGHT_ERROR_CODES.RENAME_HIDDEN_SEGMENT;
  if (errorMessage.includes('dot or space'))
    return PREFLIGHT_ERROR_CODES.RENAME_TRAILING_DOT_OR_SPACE;
  if (errorMessage.includes('reserved by the operating system'))
    return PREFLIGHT_ERROR_CODES.RENAME_RESERVED_NAME;
  return PREFLIGHT_ERROR_CODES.RENAME_INVALID_SEGMENT;
}

function validatePreflightRename(originalRelPath, rawNewName) {
  if (typeof rawNewName !== 'string') {
    return {
      ok: false,
      errorCode: PREFLIGHT_ERROR_CODES.RENAME_NOT_STRING,
      error: 'Renamed filename must be a string',
    };
  }
  const trimmed = rawNewName.trim();
  if (!trimmed) {
    return {
      ok: false,
      errorCode: PREFLIGHT_ERROR_CODES.RENAME_EMPTY,
      error: 'Filename cannot be empty',
    };
  }
  if (trimmed.length > 512 || trimmed.includes('\0')) {
    return {
      ok: false,
      errorCode: PREFLIGHT_ERROR_CODES.RENAME_INVALID,
      error: 'Invalid filename',
    };
  }
  if (trimmed.includes('\\')) {
    return {
      ok: false,
      errorCode: PREFLIGHT_ERROR_CODES.RENAME_BACKSLASH,
      error: 'Filename cannot contain backslashes',
    };
  }

  let candidateRel;
  if (trimmed.includes('/')) {
    candidateRel = normalizeManifestRelativePath(trimmed);
    if (!candidateRel) {
      return {
        ok: false,
        errorCode: PREFLIGHT_ERROR_CODES.RENAME_INVALID_PATH,
        error: 'Invalid relative path in rename',
      };
    }
  } else {
    const parentDir = path.posix.dirname(originalRelPath);
    candidateRel =
      parentDir && parentDir !== '.' ? `${parentDir}/${trimmed}` : trimmed;
  }

  const segments = candidateRel.split('/');
  for (const seg of segments) {
    const segCheck = validateFilenameSegment(seg);
    if (!segCheck.ok) {
      return {
        ok: false,
        errorCode: mapSegmentErrorToCode(segCheck.error),
        error: segCheck.error,
      };
    }
  }

  return { ok: true, relativePath: candidateRel };
}

async function validateSessionDestinationOverride(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    return {
      ok: false,
      status: 400,
      errorCode: PREFLIGHT_ERROR_CODES.DESTINATION_REQUIRED,
      error: 'Destination folder path is required',
    };
  }
  const expanded = expandHomeDir(rawPath);
  if (!expanded || expanded.includes('\0')) {
    return {
      ok: false,
      status: 400,
      errorCode: PREFLIGHT_ERROR_CODES.DESTINATION_INVALID,
      error: 'Invalid destination folder path',
    };
  }
  const rawSegments = expanded.split(/[\\/]+/).filter(Boolean);
  for (const seg of rawSegments) {
    if (seg === '..' || (seg.startsWith('.') && seg !== '.')) {
      return {
        ok: false,
        status: 400,
        errorCode: PREFLIGHT_ERROR_CODES.DESTINATION_HIDDEN,
        error: 'Hidden dot-prefixed folders cannot be used as the save folder',
      };
    }
  }
  const writableCheck = await validateWritableDirectory(rawPath);
  if (!writableCheck.ok && !writableCheck.errorCode) {
    return {
      ...writableCheck,
      errorCode: PREFLIGHT_ERROR_CODES.DESTINATION_UNWRITABLE,
    };
  }
  return writableCheck;
}

function conflictActionToCollisionPolicy(action) {
  if (action === 'keep_both') return 'auto_suffix';
  if (action === 'replace') return 'overwrite';
  if (action === 'skip') return 'skip';
  return null;
}

function createUploadPreflightManager(options = {}) {
  const pendingTimeoutMs = resolvePositiveTimeout(
    options.pendingTimeoutMs,
    'AIRBRIDGE_PREFLIGHT_TIMEOUT_MS',
    DEFAULT_PENDING_TIMEOUT_MS,
  );
  const approvedTtlMs = resolvePositiveTimeout(
    options.approvedTtlMs,
    'AIRBRIDGE_PREFLIGHT_TOKEN_TTL_MS',
    DEFAULT_APPROVED_TTL_MS,
  );
  const maxSessions =
    Number.isInteger(options.maxSessions) && options.maxSessions > 0
      ? options.maxSessions
      : DEFAULT_MAX_SESSIONS;

  const sessionsById = new Map();
  const sessionsByToken = new Map();
  const waitersBySessionId = new Map();

  function notifyWaiters(session) {
    const waiters = waitersBySessionId.get(session.sessionId);
    if (!waiters || waiters.size === 0) return;
    waitersBySessionId.delete(session.sessionId);
    for (const resolve of waiters) {
      try {
        resolve(session);
      } catch {}
    }
  }

  function refreshExpiry(session, now = Date.now()) {
    if (!session) return null;
    if (session.status === 'pending' && now >= session.expiresAt) {
      session.status = 'expired';
      session.resolvedAt = now;
      notifyWaiters(session);
    } else if (session.status === 'approved' && now >= session.expiresAt) {
      session.status = 'expired';
      if (session.transferToken) {
        sessionsByToken.delete(session.transferToken);
      }
    }
    return session;
  }

  function pruneSessions(now = Date.now()) {
    const retentionGraceMs = 5 * 60 * 1000;
    for (const [id, session] of sessionsById.entries()) {
      refreshExpiry(session, now);
      const finishedAt = session.resolvedAt || session.expiresAt;
      if (
        session.status !== 'pending' &&
        session.status !== 'approved' &&
        now - finishedAt > retentionGraceMs
      ) {
        if (session.transferToken)
          sessionsByToken.delete(session.transferToken);
        sessionsById.delete(id);
      }
    }
    while (sessionsById.size > maxSessions) {
      const oldestKey = sessionsById.keys().next().value;
      if (!oldestKey) break;
      const oldest = sessionsById.get(oldestKey);
      if (oldest?.transferToken) sessionsByToken.delete(oldest.transferToken);
      sessionsById.delete(oldestKey);
      if (oldest) notifyWaiters(oldest);
    }
  }

  const cleanupInterval = setInterval(() => {
    pruneSessions();
  }, 15 * 1000);
  if (cleanupInterval.unref) cleanupInterval.unref();

  function isSessionRequester(session, requester) {
    if (!session || !requester) return false;
    if (requester.isHost) return true;
    if (session.deviceId && requester.deviceId) {
      return session.deviceId === requester.deviceId;
    }
    if (session.clientIp && requester.clientIp) {
      return session.clientIp === requester.clientIp;
    }
    return false;
  }

  function serializeReviewPayload(session) {
    return {
      sessionId: session.sessionId,
      sender: session.sender,
      senderDeviceId: session.deviceId || null,
      createdAt: session.createdAt,
      expiresAt: session.expiresAt,
      defaultDestinationDisplay: session.defaultDestinationDisplay,
      totalBytes: session.totalBytes,
      collisionCount: session.collisionCount,
      requireReceiveReview: session.requireReceiveReview,
      files: session.files.map((f) => ({
        relativePath: f.relativePath,
        name: f.name,
        size: f.size,
        hasCollision: f.hasCollision,
      })),
    };
  }

  async function evaluateManifestCollisions(destinationDir, entries) {
    const uploadsRoot = path.resolve(destinationDir);
    const preparedFiles = [];

    for (const entry of entries) {
      const effectiveRel = entry.effectiveRelativePath || entry.relativePath;
      const target = resolveUploadTarget(uploadsRoot, effectiveRel);
      const destPath = path.resolve(target.targetDir, target.fileName);
      if (!destPath.startsWith(uploadsRoot + path.sep)) {
        return {
          ok: false,
          status: 403,
          errorCode: PREFLIGHT_ERROR_CODES.PATH_TRAVERSAL,
          error: 'Access denied: Path traversal detected',
        };
      }

      preparedFiles.push({
        relativePath: entry.relativePath,
        effectiveRel,
        name: entry.name,
        size: entry.size,
        destPath,
      });
    }

    const realRoot = await resolveVaultRealRootAsync(uploadsRoot);
    const verifiedDirs = new Set();
    const canonicalResults = await mapWithConcurrency(
      preparedFiles,
      PREFLIGHT_FS_CONCURRENCY,
      (entry) =>
        canonicalizeVaultPathAsync(uploadsRoot, entry.destPath, {
          realRoot,
          verifiedDirs,
        }),
    );

    const evaluatedFiles = [];
    const seenPaths = new Set();
    let collisionCount = 0;

    for (let i = 0; i < preparedFiles.length; i++) {
      const entry = preparedFiles[i];
      const canonical = canonicalResults[i];
      if (!canonical || !canonical.ok) {
        return {
          ok: false,
          status: 403,
          errorCode: PREFLIGHT_ERROR_CODES.SYMLINK_NOT_ALLOWED,
          error: 'Access denied: symbolic links are not allowed',
        };
      }

      let hasCollision = Boolean(canonical.exists);

      const dedupeKey = entry.effectiveRel.toLowerCase();
      if (seenPaths.has(dedupeKey)) {
        hasCollision = true;
      }
      seenPaths.add(dedupeKey);

      if (hasCollision) collisionCount++;

      evaluatedFiles.push({
        relativePath: entry.relativePath,
        name: entry.name,
        size: entry.size,
        hasCollision,
      });
    }

    return {
      ok: true,
      uploadsRoot,
      files: evaluatedFiles,
      collisionCount,
    };
  }

  async function parseSessionOverrideAndRenames(
    session,
    { destinationOverride = null, renames = null } = {},
  ) {
    let targetDir = session.defaultDestinationDir;
    if (typeof destinationOverride === 'string' && destinationOverride.trim()) {
      const check =
        await validateSessionDestinationOverride(destinationOverride);
      if (!check.ok) {
        return {
          ok: false,
          status: check.status || 400,
          errorCode:
            check.errorCode || PREFLIGHT_ERROR_CODES.DESTINATION_INVALID,
          error: check.error,
        };
      }
      targetDir = check.dirPath;
    }

    const validRelPaths = new Set(session.files.map((f) => f.relativePath));
    const parsedRenames = new Map();
    if (renames && typeof renames === 'object' && !Array.isArray(renames)) {
      for (const [origRel, nextName] of Object.entries(renames)) {
        const cleanOrig = normalizeManifestRelativePath(origRel);
        if (!cleanOrig || !validRelPaths.has(cleanOrig)) continue;
        if (typeof nextName !== 'string' || !nextName.trim()) continue;
        const validated = validatePreflightRename(cleanOrig, nextName);
        if (!validated.ok) {
          return {
            ok: false,
            status: 400,
            errorCode:
              validated.errorCode || PREFLIGHT_ERROR_CODES.RENAME_INVALID,
            error: `Invalid rename for ${cleanOrig}: ${validated.error}`,
          };
        }
        if (validated.relativePath !== cleanOrig) {
          parsedRenames.set(cleanOrig, validated.relativePath);
        }
      }
    }

    return {
      ok: true,
      destinationDir: targetDir,
      destinationDisplay: sanitizeDisplayPath(targetDir),
      parsedRenames,
    };
  }

  async function createPreflightSession({
    files,
    sender = 'Unknown Device',
    deviceId = null,
    clientIp = '',
    isHost = false,
    destinationDir,
    requireReceiveReview = false,
    timeoutMs = null,
  }) {
    pruneSessions();

    if (!Array.isArray(files) || files.length === 0) {
      return {
        ok: false,
        status: 400,
        errorCode: PREFLIGHT_ERROR_CODES.MANIFEST_EMPTY,
        error: 'Manifest must include at least one file',
      };
    }
    if (files.length > MAX_MANIFEST_FILES) {
      return {
        ok: false,
        status: 400,
        errorCode: PREFLIGHT_ERROR_CODES.MANIFEST_TOO_MANY_FILES,
        error: `Too many files in manifest (max ${MAX_MANIFEST_FILES})`,
      };
    }
    if (!destinationDir || typeof destinationDir !== 'string') {
      return {
        ok: false,
        status: 500,
        errorCode: PREFLIGHT_ERROR_CODES.SAVE_DIR_UNAVAILABLE,
        error: 'Active save directory is unavailable',
      };
    }

    const parsedEntries = [];
    let totalBytes = 0;

    for (const rawItem of files) {
      if (!rawItem || typeof rawItem !== 'object') {
        return {
          ok: false,
          status: 400,
          errorCode: PREFLIGHT_ERROR_CODES.INVALID_MANIFEST_ENTRY,
          error: 'Invalid manifest file entry',
        };
      }
      const rawRel =
        typeof rawItem.relativePath === 'string' && rawItem.relativePath.trim()
          ? rawItem.relativePath
          : typeof rawItem.name === 'string'
            ? rawItem.name
            : '';
      const cleanRel = normalizeManifestRelativePath(rawRel);
      if (!cleanRel) {
        return {
          ok: false,
          status: 400,
          errorCode: PREFLIGHT_ERROR_CODES.INVALID_OR_HIDDEN_PATH,
          error: `Invalid or hidden file path: ${String(rawRel).slice(0, 80)}`,
        };
      }

      const rawSize = Number(rawItem.size);
      const size =
        Number.isFinite(rawSize) && rawSize >= 0 ? Math.floor(rawSize) : 0;
      totalBytes += size;

      parsedEntries.push({
        relativePath: cleanRel,
        effectiveRelativePath: cleanRel,
        name: path.posix.basename(cleanRel),
        size,
      });
    }

    const evaluated = await evaluateManifestCollisions(
      destinationDir,
      parsedEntries,
    );
    if (!evaluated.ok) {
      return evaluated;
    }

    const { uploadsRoot, files: normalizedFiles, collisionCount } = evaluated;

    const now = Date.now();
    const sessionId = crypto.randomUUID();
    const defaultDestinationDisplay = sanitizeDisplayPath(uploadsRoot);
    const needsReview = Boolean(requireReceiveReview) || collisionCount > 0;
    const effectivePendingTimeoutMs = resolvePositiveTimeout(
      timeoutMs,
      'AIRBRIDGE_PREFLIGHT_TIMEOUT_MS',
      pendingTimeoutMs,
    );

    if (!needsReview) {
      const transferToken = crypto.randomBytes(24).toString('hex');
      const session = {
        sessionId,
        status: 'approved',
        transferToken,
        sender:
          String(sender || 'Unknown Device')
            .trim()
            .slice(0, 64) || 'Unknown Device',
        deviceId: deviceId ? String(deviceId) : null,
        clientIp: String(clientIp || ''),
        isHost: Boolean(isHost),
        defaultDestinationDir: uploadsRoot,
        defaultDestinationDisplay,
        destinationDir: uploadsRoot,
        destinationDisplay: defaultDestinationDisplay,
        requireReceiveReview: false,
        files: normalizedFiles,
        totalBytes,
        collisionCount: 0,
        renames: new Map(),
        conflictActions: new Map(),
        createdAt: now,
        resolvedAt: now,
        expiresAt: now + approvedTtlMs,
      };
      sessionsById.set(sessionId, session);
      sessionsByToken.set(transferToken, session);
      return {
        ok: true,
        status: 'approved',
        sessionId,
        transferToken,
        destinationDisplay: defaultDestinationDisplay,
        expiresAt: session.expiresAt,
        collisionCount: 0,
        files: normalizedFiles,
      };
    }

    const session = {
      sessionId,
      status: 'pending',
      transferToken: null,
      sender:
        String(sender || 'Unknown Device')
          .trim()
          .slice(0, 64) || 'Unknown Device',
      deviceId: deviceId ? String(deviceId) : null,
      clientIp: String(clientIp || ''),
      isHost: Boolean(isHost),
      defaultDestinationDir: uploadsRoot,
      defaultDestinationDisplay,
      destinationDir: uploadsRoot,
      destinationDisplay: defaultDestinationDisplay,
      requireReceiveReview: Boolean(requireReceiveReview),
      files: normalizedFiles,
      totalBytes,
      collisionCount,
      renames: new Map(),
      conflictActions: new Map(),
      createdAt: now,
      resolvedAt: null,
      expiresAt: now + effectivePendingTimeoutMs,
    };
    sessionsById.set(sessionId, session);

    const expiryTimer = setTimeout(() => {
      refreshExpiry(session);
    }, effectivePendingTimeoutMs + 25);
    if (expiryTimer.unref) expiryTimer.unref();

    return {
      ok: true,
      status: 'pending',
      sessionId,
      expiresAt: session.expiresAt,
      timeoutMs: effectivePendingTimeoutMs,
      collisionCount,
      files: normalizedFiles,
      reviewPayload: serializeReviewPayload(session),
    };
  }

  async function previewPreflightSession({
    sessionId,
    destinationOverride = null,
    renames = null,
  }) {
    const session = sessionsById.get(sessionId);
    if (!session) {
      return {
        ok: false,
        status: 404,
        errorCode: PREFLIGHT_ERROR_CODES.SESSION_NOT_FOUND,
        error: 'Preflight session not found',
      };
    }
    refreshExpiry(session);
    if (session.status === 'expired') {
      return {
        ok: false,
        status: 410,
        errorCode: PREFLIGHT_ERROR_CODES.SESSION_EXPIRED,
        error: 'Preflight session has expired',
      };
    }
    if (session.status !== 'pending') {
      return {
        ok: false,
        status: 409,
        errorCode: PREFLIGHT_ERROR_CODES.SESSION_ALREADY_RESOLVED,
        error: `Preflight session is already ${session.status}`,
      };
    }

    const parsed = await parseSessionOverrideAndRenames(session, {
      destinationOverride,
      renames,
    });
    if (!parsed.ok) {
      return parsed;
    }

    const entries = session.files.map((file) => ({
      relativePath: file.relativePath,
      effectiveRelativePath:
        parsed.parsedRenames.get(file.relativePath) || file.relativePath,
      name: file.name,
      size: file.size,
    }));

    const evaluated = await evaluateManifestCollisions(
      parsed.destinationDir,
      entries,
    );
    if (!evaluated.ok) {
      return evaluated;
    }

    return {
      ok: true,
      sessionId: session.sessionId,
      destinationDisplay: parsed.destinationDisplay,
      collisionCount: evaluated.collisionCount,
      files: evaluated.files,
      renames: Object.fromEntries(parsed.parsedRenames.entries()),
    };
  }

  async function resolvePreflightSession({
    sessionId,
    approved,
    destinationOverride = null,
    renames = null,
    conflictActions = null,
  }) {
    const session = sessionsById.get(sessionId);
    if (!session) {
      return {
        ok: false,
        status: 404,
        errorCode: PREFLIGHT_ERROR_CODES.SESSION_NOT_FOUND,
        error: 'Preflight session not found',
      };
    }
    refreshExpiry(session);
    if (session.status === 'expired') {
      return {
        ok: false,
        status: 410,
        errorCode: PREFLIGHT_ERROR_CODES.SESSION_EXPIRED,
        error: 'Preflight session has expired',
      };
    }
    if (session.status !== 'pending') {
      return {
        ok: false,
        status: 409,
        errorCode: PREFLIGHT_ERROR_CODES.SESSION_ALREADY_RESOLVED,
        error: `Preflight session is already ${session.status}`,
      };
    }

    const now = Date.now();
    if (!approved) {
      session.status = 'declined';
      session.resolvedAt = now;
      notifyWaiters(session);
      return {
        ok: true,
        status: 'declined',
        sessionId,
      };
    }

    const parsed = await parseSessionOverrideAndRenames(session, {
      destinationOverride,
      renames,
    });
    if (!parsed.ok) {
      return parsed;
    }

    const approvedDir = parsed.destinationDir;
    const parsedRenames = parsed.parsedRenames;
    const validRelPaths = new Set(session.files.map((f) => f.relativePath));

    const parsedConflictActions = new Map();
    if (
      conflictActions &&
      typeof conflictActions === 'object' &&
      !Array.isArray(conflictActions)
    ) {
      for (const [origRel, action] of Object.entries(conflictActions)) {
        const cleanOrig = normalizeManifestRelativePath(origRel);
        if (!cleanOrig || !validRelPaths.has(cleanOrig)) continue;
        if (typeof action !== 'string') continue;
        const cleanAction = action.trim().toLowerCase();
        if (!VALID_CONFLICT_ACTIONS.has(cleanAction)) {
          return {
            ok: false,
            status: 400,
            errorCode: PREFLIGHT_ERROR_CODES.INVALID_CONFLICT_ACTION,
            error: `Invalid conflict action "${action}" for ${cleanOrig}`,
          };
        }
        parsedConflictActions.set(cleanOrig, cleanAction);
      }
    }

    const transferToken = crypto.randomBytes(24).toString('hex');
    session.status = 'approved';
    session.transferToken = transferToken;
    session.destinationDir = approvedDir;
    session.destinationDisplay = sanitizeDisplayPath(approvedDir);
    session.renames = parsedRenames;
    session.conflictActions = parsedConflictActions;
    session.resolvedAt = now;
    session.expiresAt = now + approvedTtlMs;
    sessionsByToken.set(transferToken, session);
    notifyWaiters(session);

    return {
      ok: true,
      status: 'approved',
      sessionId,
      transferToken,
      destinationDisplay: session.destinationDisplay,
      renames: Object.fromEntries(parsedRenames.entries()),
      conflictActions: Object.fromEntries(parsedConflictActions.entries()),
      expiresAt: session.expiresAt,
    };
  }

  async function getSessionStatus(sessionId, requester, waitMs = 0) {
    const session = sessionsById.get(sessionId);
    if (!session) {
      return {
        ok: false,
        status: 404,
        errorCode: PREFLIGHT_ERROR_CODES.SESSION_NOT_FOUND,
        error: 'Preflight session not found',
      };
    }
    if (!isSessionRequester(session, requester)) {
      return {
        ok: false,
        status: 403,
        errorCode: PREFLIGHT_ERROR_CODES.SESSION_FORBIDDEN,
        error: 'Forbidden: preflight session belongs to another client',
      };
    }
    refreshExpiry(session);

    const boundedWait = resolveBoundedPollDelayMs(waitMs);
    if (session.status === 'pending' && boundedWait > 0) {
      const remainingMs = Math.max(0, session.expiresAt - Date.now());
      const effectiveWait = Math.min(boundedWait, remainingMs + 50);
      if (effectiveWait > 0) {
        await new Promise((resolve) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            const set = waitersBySessionId.get(sessionId);
            if (set) {
              set.delete(finish);
              if (set.size === 0) waitersBySessionId.delete(sessionId);
            }
            resolve();
          };
          let set = waitersBySessionId.get(sessionId);
          if (!set) {
            set = new Set();
            waitersBySessionId.set(sessionId, set);
          }
          set.add(finish);
          const timer = setTimeout(finish, effectiveWait);
        });
        refreshExpiry(session);
      }
    }

    if (session.status === 'approved') {
      return {
        ok: true,
        status: 'approved',
        sessionId: session.sessionId,
        transferToken: session.transferToken,
        destinationDisplay: session.destinationDisplay,
        renames: Object.fromEntries(session.renames.entries()),
        conflictActions: Object.fromEntries(session.conflictActions.entries()),
        expiresAt: session.expiresAt,
      };
    }

    if (session.status === 'declined') {
      return {
        ok: true,
        status: 'declined',
        sessionId: session.sessionId,
        errorCode: PREFLIGHT_ERROR_CODES.TRANSFER_DECLINED,
        error: 'Transfer declined by host',
      };
    }

    if (session.status === 'expired') {
      return {
        ok: true,
        status: 'expired',
        sessionId: session.sessionId,
        errorCode: PREFLIGHT_ERROR_CODES.TRANSFER_TIMED_OUT,
        error: 'Host did not respond before the transfer review timed out',
      };
    }

    return {
      ok: true,
      status: 'pending',
      sessionId: session.sessionId,
      expiresAt: session.expiresAt,
    };
  }

  function verifyTransferToken(token, requester, options = {}) {
    const required = Boolean(options && options.required);
    const cleanToken = typeof token === 'string' ? token.trim() : '';
    const session = cleanToken ? sessionsByToken.get(cleanToken) : null;
    if (!session) {
      if (required || cleanToken) {
        return {
          ok: false,
          status: 403,
          errorCode: cleanToken
            ? PREFLIGHT_ERROR_CODES.TOKEN_INVALID_OR_EXPIRED
            : PREFLIGHT_ERROR_CODES.APPROVAL_REQUIRED,
          error: cleanToken
            ? 'Preflight transfer token is invalid or expired'
            : 'Host receive review approval is required before uploading',
        };
      }
      return { ok: true, session: null };
    }
    refreshExpiry(session);
    if (session.status !== 'approved') {
      return {
        ok: false,
        status: 410,
        errorCode: PREFLIGHT_ERROR_CODES.TOKEN_EXPIRED,
        error: 'Preflight transfer token has expired',
      };
    }
    if (requester && !isSessionRequester(session, requester)) {
      return {
        ok: false,
        status: 403,
        errorCode: PREFLIGHT_ERROR_CODES.TOKEN_FORBIDDEN,
        error: 'Forbidden: preflight token belongs to another client',
      };
    }
    return { ok: true, session };
  }

  function resolveApprovedUploadFile(
    session,
    rawRelPath,
    fallbackPolicy = 'auto_suffix',
  ) {
    const cleanOrig = normalizeManifestRelativePath(rawRelPath);
    const renamedRel =
      (cleanOrig && session.renames.get(cleanOrig)) || cleanOrig || rawRelPath;
    const conflictAction = cleanOrig
      ? session.conflictActions.get(cleanOrig)
      : null;
    const mappedPolicy =
      conflictActionToCollisionPolicy(conflictAction) || fallbackPolicy;
    return {
      uploadsRoot: session.destinationDir,
      originalRelPath: cleanOrig || rawRelPath,
      relativePath: renamedRel,
      conflictAction: conflictAction || null,
      policy: mappedPolicy,
    };
  }

  function getPendingReviews() {
    pruneSessions();
    const list = [];
    for (const session of sessionsById.values()) {
      if (session.status === 'pending') {
        list.push(serializeReviewPayload(session));
      }
    }
    return list;
  }

  function dispose() {
    clearInterval(cleanupInterval);
    for (const session of sessionsById.values()) {
      notifyWaiters(session);
    }
    sessionsById.clear();
    sessionsByToken.clear();
    waitersBySessionId.clear();
  }

  return {
    createPreflightSession,
    previewPreflightSession,
    resolvePreflightSession,
    getSessionStatus,
    verifyTransferToken,
    resolveApprovedUploadFile,
    getPendingReviews,
    dispose,
  };
}

function extractPreflightToken(req) {
  if (req && req.headers && req.headers['x-airbridge-preflight-token']) {
    return String(req.headers['x-airbridge-preflight-token']).trim();
  }
  if (req && req.body && typeof req.body.preflightToken === 'string') {
    return req.body.preflightToken.trim();
  }
  return '';
}

function getPreflightRequester(req) {
  const isSimulatedPeer = Boolean(
    req && req.headers && req.headers['x-airbridge-simulated-peer'],
  );
  return {
    clientIp: getNormalizedRemoteAddress(req),
    deviceId: getClientDeviceId(req),
    isHost: isHostRequest(req) && !isSimulatedPeer,
  };
}

function verifyUploadPreflightRequest({
  req,
  uploadPreflightManager,
  stateStore,
  rawRelPath,
}) {
  const roomSettings =
    stateStore && typeof stateStore.getState === 'function'
      ? stateStore.getState()?.roomSettings
      : null;
  const fallbackPolicy = normalizeCollisionPolicy(
    roomSettings?.collisionPolicy,
  );
  const requireReceiveReview = Boolean(roomSettings?.requireReceiveReview);
  const verified = uploadPreflightManager.verifyTransferToken(
    extractPreflightToken(req),
    getPreflightRequester(req),
    { required: requireReceiveReview },
  );
  if (!verified.ok) {
    return {
      ok: false,
      status: verified.status || 403,
      errorCode: verified.errorCode,
      error: verified.error || 'Invalid preflight transfer token',
    };
  }
  const approvedFile = verified.session
    ? uploadPreflightManager.resolveApprovedUploadFile(
        verified.session,
        rawRelPath,
        fallbackPolicy,
      )
    : null;
  return {
    ok: true,
    session: verified.session || null,
    approvedFile,
    fallbackPolicy,
    uploadsRoot: approvedFile ? path.resolve(approvedFile.uploadsRoot) : null,
    relativePath: approvedFile ? approvedFile.relativePath : rawRelPath,
    policy: approvedFile ? approvedFile.policy : fallbackPolicy,
  };
}

module.exports = {
  createUploadPreflightManager,
  extractPreflightToken,
  getPreflightRequester,
  verifyUploadPreflightRequest,
  validatePreflightRename,
  validateSessionDestinationOverride,
  PREFLIGHT_ERROR_CODES,
};
