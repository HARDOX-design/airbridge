const { normalizeTargetedFileKey } = require('../lib/stateStore');
const {
  getNormalizedRemoteAddress,
  isHostRequest,
} = require('./networkOrigin');
const {
  BOOT_HOST_SECRET,
  getCookie,
  verifySessionToken,
  extractVerifiedDeviceToken,
  verifyPinTimingSafe,
  extractVerifiedSession,
  verifyDownloadToken,
  isDownloadTokenAllowedRoute,
  verifyShortcutToken,
  isShortcutTokenAllowedRoute,
  isSessionApproved,
  isCurrentSession,
} = require('./session');
const {
  isDeviceIdBoundToOtherIp,
  recordFailedPinAttempt,
  resetPinAttempts,
  getPinLockoutInfo,
  getClientDeviceId,
} = require('./deviceRegistry');

function extractBearerToken(authHeader) {
  if (typeof authHeader !== 'string') return '';
  const trimmed = authHeader.trim();
  if (trimmed.length <= 7) return '';
  if (trimmed.slice(0, 6).toLowerCase() !== 'bearer') return '';
  const sep = trimmed.charCodeAt(6);
  if (sep !== 32 && sep !== 9) return '';
  return trimmed.slice(7).trim();
}

function extractRawShortcutToken(req) {
  if (!req || !req.headers || typeof req.headers !== 'object') return '';
  const explicit = req.headers['x-airbridge-shortcut-token'];
  if (typeof explicit === 'string' && explicit.trim()) {
    return explicit.trim();
  }
  return extractBearerToken(req.headers.authorization);
}

/**
 * Office security request authorization validator:
 * 1. Host machine is ALWAYS authorized (unless simulating a peer).
 * 2. If office security is disabled, authorized.
 * 3. If office security is enabled:
 *    - Must pass PIN or valid session cookie/token.
 *    - AND if requireApproval is enabled: non-host deviceId must hold an approved current session.
 */
function isAuthorizedRequest(req, state, options = {}) {
  const isSimulatedPeer = Boolean(
    req.headers && req.headers['x-airbridge-simulated-peer'],
  );
  const isHost = isHostRequest(req) && !isSimulatedPeer;

  if (isHost) {
    return true;
  }

  if (!state.officeSecurity || !state.officeSecurity.enabled) {
    return true;
  }

  let isPinAuthed = false;
  const verifiedSession = extractVerifiedSession(req);
  if (isCurrentSession(verifiedSession)) {
    isPinAuthed = true;
  }

  const allowDownloadTokenOption = options && options.allowDownloadToken;
  const allowDownloadToken =
    typeof allowDownloadTokenOption === 'function'
      ? Boolean(allowDownloadTokenOption(req))
      : Boolean(allowDownloadTokenOption);
  const reqMethod = (
    req && req.method ? String(req.method) : 'GET'
  ).toUpperCase();
  const isReadRequest = reqMethod === 'GET' || reqMethod === 'HEAD';
  const rawDlToken =
    allowDownloadToken &&
    isReadRequest &&
    req &&
    req.query &&
    typeof req.query.dlToken === 'string'
      ? req.query.dlToken
      : '';
  // Always verify outside user-controlled presence checks
  const dlPayload = !isPinAuthed
    ? verifyDownloadToken(rawDlToken, getNormalizedRemoteAddress(req))
    : null;
  if (dlPayload) {
    isPinAuthed = true;
  }

  const allowShortcutTokenOption = options && options.allowShortcutToken;
  const allowShortcutToken =
    typeof allowShortcutTokenOption === 'function'
      ? Boolean(allowShortcutTokenOption(req))
      : Boolean(allowShortcutTokenOption);
  const rawShortcutToken =
    allowShortcutToken && reqMethod === 'POST'
      ? extractRawShortcutToken(req)
      : '';
  // Always verify outside user-controlled presence checks
  const shortcutPayload = !isPinAuthed
    ? verifyShortcutToken(rawShortcutToken, getNormalizedRemoteAddress(req))
    : null;
  if (shortcutPayload) {
    isPinAuthed = true;
  }

  if (!isPinAuthed) {
    const rawPin =
      req.headers['x-airbridge-pin'] ||
      (req.query && req.query.pin) ||
      (req.body && req.body.pin) ||
      '';
    const clientPin =
      typeof rawPin === 'string' ? rawPin.trim() : String(rawPin).trim();
    const ip = getNormalizedRemoteAddress(req);
    if (getPinLockoutInfo(ip, 'office').locked) return false;

    // Always compare supplied value outside presence checks
    const pinMatches = verifyPinTimingSafe(clientPin, state.officeSecurity.pin);
    if (pinMatches) {
      resetPinAttempts(ip, 'office');
      isPinAuthed = true;
    } else if (clientPin.length > 0) {
      recordFailedPinAttempt(ip, 'office');
    }
  }

  if (!isPinAuthed) {
    return false;
  }

  if (state.officeSecurity.requireApproval) {
    if (isCurrentSession(verifiedSession)) {
      return isSessionApproved(verifiedSession, state);
    }
    if (dlPayload) {
      const approvedList = Array.isArray(state.approvedDevices)
        ? state.approvedDevices
        : [];
      return Boolean(
        dlPayload.approved &&
        dlPayload.deviceId &&
        approvedList.includes(dlPayload.deviceId),
      );
    }
    if (shortcutPayload) {
      const approvedList = Array.isArray(state.approvedDevices)
        ? state.approvedDevices
        : [];
      return Boolean(
        shortcutPayload.approved &&
        shortcutPayload.deviceId &&
        approvedList.includes(shortcutPayload.deviceId),
      );
    }
    return false;
  }

  return true;
}

/**
 * Middleware enforcing Office Security on API routes.
 */
function createRequireOfficeAuth(getState, options = {}) {
  const allowDownloadTokenOption = options && options.allowDownloadToken;
  const allowShortcutTokenOption = options && options.allowShortcutToken;
  return function requireOfficeAuth(req, res, next) {
    const state = typeof getState === 'function' ? getState() : getState;
    const allowDownloadToken =
      typeof allowDownloadTokenOption === 'function'
        ? Boolean(allowDownloadTokenOption(req))
        : Boolean(allowDownloadTokenOption);
    const allowShortcutToken =
      typeof allowShortcutTokenOption === 'function'
        ? Boolean(allowShortcutTokenOption(req))
        : Boolean(allowShortcutTokenOption);
    if (
      isAuthorizedRequest(req, state, {
        allowDownloadToken,
        allowShortcutToken,
      })
    ) {
      return next();
    }

    const devId = getClientDeviceId(req);
    const isPendingApproval =
      state.officeSecurity?.requireApproval &&
      state.officeSecurity?.enabled &&
      !isHostRequest(req) &&
      (!devId || !(state.approvedDevices || []).includes(devId));

    return res.status(401).json({
      error: isPendingApproval
        ? 'Waiting for host approval'
        : 'Office Space is protected by Room PIN',
      officeSecurity: true,
      requiresPin: !isPendingApproval,
      requiresApproval: isPendingApproval,
    });
  };
}

/**
 * Returns true if targeted-file metadata enforces any access restriction
 * (recipient whitelist, download cap, or expiration timestamp).
 */
function isRestrictedTargetedMeta(targetInfo) {
  if (!targetInfo || typeof targetInfo !== 'object') return false;
  const hasRecipients =
    Array.isArray(targetInfo.recipientIds) &&
    targetInfo.recipientIds.length > 0;
  const hasMaxDownloads =
    typeof targetInfo.maxDownloads === 'number' &&
    Number.isFinite(targetInfo.maxDownloads) &&
    targetInfo.maxDownloads > 0;
  const hasExpiresAt =
    typeof targetInfo.expiresAt === 'number' &&
    Number.isFinite(targetInfo.expiresAt) &&
    targetInfo.expiresAt > 0;
  return hasRecipients || hasMaxDownloads || hasExpiresAt;
}

/**
 * Checks whether the requesting client is allowed to access or modify a file.
 * Host is ALWAYS allowed (unless simulating a peer).
 * If file is targeted, enforces expiration, recipient whitelist, and download limits.
 */
function isClientPermittedForFile(
  req,
  stateStore,
  fileKey,
  hasActiveDownloadGrant = null,
) {
  const isSimulatedPeer = Boolean(
    req.headers && req.headers['x-airbridge-simulated-peer'],
  );
  if (isHostRequest(req) && !isSimulatedPeer) {
    return { permitted: true };
  }

  const resolvedKey =
    stateStore && typeof stateStore.normalizeTargetedKey === 'function'
      ? stateStore.normalizeTargetedKey(fileKey)
      : normalizeTargetedFileKey(fileKey, {
          caseInsensitive: Boolean(stateStore && stateStore.caseInsensitive),
        });
  const targetInfo =
    resolvedKey && stateStore && stateStore.getTargetedFile
      ? stateStore.getTargetedFile(resolvedKey)
      : null;

  if (!targetInfo) {
    return { permitted: true };
  }

  const clientDevId = getClientDeviceId(req);

  if (
    typeof targetInfo.expiresAt === 'number' &&
    Number.isFinite(targetInfo.expiresAt) &&
    targetInfo.expiresAt > 0 &&
    Date.now() >= targetInfo.expiresAt
  ) {
    return { permitted: false, reason: 'File link has expired' };
  }

  if (
    Array.isArray(targetInfo.recipientIds) &&
    targetInfo.recipientIds.length > 0
  ) {
    const isSender =
      typeof targetInfo.senderId === 'string' &&
      targetInfo.senderId.trim().length > 0 &&
      clientDevId === targetInfo.senderId.trim();
    if (
      !clientDevId ||
      (!targetInfo.recipientIds.includes(clientDevId) && !isSender)
    ) {
      return {
        permitted: false,
        reason: 'This file is targeted to specific recipients only',
      };
    }
    const remoteIp = getNormalizedRemoteAddress(req);
    if (remoteIp && isDeviceIdBoundToOtherIp(clientDevId, remoteIp)) {
      return {
        permitted: false,
        reason: 'Device ID is bound to another IP address',
      };
    }
  }

  if (
    targetInfo.maxDownloads &&
    targetInfo.downloadCount >= targetInfo.maxDownloads
  ) {
    if (!(
      typeof hasActiveDownloadGrant === 'function' &&
      hasActiveDownloadGrant(req, resolvedKey)
    )) {
      return { permitted: false, reason: 'File download limit reached' };
    }
  }

  return { permitted: true, targetInfo, targetKey: resolvedKey };
}

/**
 * Pure WebSocket request auth resolver shared by upgrade and connection stages.
 * Parses query params, resolves host/session/PIN/device-binding status, and never
 * mutates PIN lockout counters.
 */
function resolveWsRequestAuth(req, state, deps = {}) {
  const checkHostRequest = deps.isHostRequest || isHostRequest;
  const checkSessionToken = deps.verifySessionToken || verifySessionToken;
  const checkPinTimingSafe = deps.verifyPinTimingSafe || verifyPinTimingSafe;
  const checkDeviceBound =
    deps.isDeviceIdBoundToOtherIp || isDeviceIdBoundToOtherIp;

  const remoteIp = getNormalizedRemoteAddress(req) || 'local';

  let queryId = null;
  let queryName = null;
  let queryPin = null;
  let queryHostToken = null;
  let querySimulatePeer = null;
  try {
    const urlObj = new URL(req && req.url ? req.url : '/', 'http://localhost');
    queryId = urlObj.searchParams.get('id');
    queryName = urlObj.searchParams.get('name');
    queryPin = urlObj.searchParams.get('pin');
    queryHostToken = urlObj.searchParams.get('hostToken');
    querySimulatePeer = urlObj.searchParams.get('simulatePeer');
  } catch {}

  const cleanQueryId = queryId ? String(queryId).trim() || null : null;
  const isSimulatedPeer =
    Boolean(req && req.headers && req.headers['x-airbridge-simulated-peer']) ||
    querySimulatePeer === '1';
  const isHost =
    !isSimulatedPeer &&
    ((Boolean(queryHostToken) &&
      checkPinTimingSafe(queryHostToken, BOOT_HOST_SECRET)) ||
      checkHostRequest(req));

  const sessionCookie = getCookie(
    req && req.headers ? req.headers.cookie : null,
    'airbridge_session',
  );
  const rawSession = checkSessionToken(sessionCookie);
  const wsSession =
    rawSession &&
    rawSession.sub === 'office_user' &&
    isCurrentSession(rawSession)
      ? rawSession
      : null;
  const hasCookieAuth = Boolean(wsSession);

  const deviceIdentity =
    wsSession && wsSession.deviceId ? null : extractVerifiedDeviceToken(req);
  const verifiedDeviceId =
    wsSession && wsSession.deviceId
      ? String(wsSession.deviceId).trim()
      : deviceIdentity && deviceIdentity.deviceId
        ? String(deviceIdentity.deviceId).trim()
        : null;

  const officeEnabled = Boolean(
    state && state.officeSecurity && state.officeSecurity.enabled,
  );
  const hasValidQueryPin = Boolean(
    officeEnabled &&
    !isHost &&
    !hasCookieAuth &&
    queryPin !== null &&
    queryPin !== '' &&
    checkPinTimingSafe(queryPin, state.officeSecurity.pin),
  );

  const isDeviceBoundToOtherIp = Boolean(
    !isHost &&
    !verifiedDeviceId &&
    cleanQueryId &&
    checkDeviceBound(cleanQueryId, remoteIp),
  );

  return {
    remoteIp,
    cleanQueryId,
    queryName,
    queryPin,
    isSimulatedPeer,
    isHost,
    wsSession,
    hasCookieAuth,
    hasValidQueryPin,
    isDeviceBoundToOtherIp,
    verifiedDeviceId,
  };
}

module.exports = {
  isAuthorizedRequest,
  createRequireOfficeAuth,
  isDownloadTokenAllowedRoute,
  isShortcutTokenAllowedRoute,
  isRestrictedTargetedMeta,
  isClientPermittedForFile,
  resolveWsRequestAuth,
};
