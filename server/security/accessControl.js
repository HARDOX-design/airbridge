const { normalizeTargetedFileKey } = require('../lib/stateStore');
const {
  getNormalizedRemoteAddress,
  isHostRequest,
} = require('./networkOrigin');
const {
  verifyPinTimingSafe,
  extractVerifiedSession,
  verifyDownloadToken,
  isSessionApproved,
  isCurrentSession,
} = require('./session');
const {
  recordFailedPinAttempt,
  resetPinAttempts,
  getPinLockoutInfo,
  getClientDeviceId,
  isDeviceIdBoundToOtherIp,
} = require('./deviceRegistry');

/**
 * Office security request authorization validator:
 * 1. Host machine is ALWAYS authorized (unless simulating a peer).
 * 2. If office security is disabled, authorized.
 * 3. If office security is enabled:
 *    - Must pass PIN or valid session cookie/token.
 *    - AND if requireApproval is enabled: non-host deviceId must hold an approved current session.
 */
function isAuthorizedRequest(req, state) {
  const isSimulatedPeer = Boolean(req.headers && req.headers['x-airbridge-simulated-peer']);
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

  const reqMethod = (req && req.method ? String(req.method) : 'GET').toUpperCase();
  const isReadRequest = reqMethod === 'GET' || reqMethod === 'HEAD';
  const rawDlToken = (isReadRequest && req && req.query && typeof req.query.dlToken === 'string')
    ? req.query.dlToken
    : '';
  const dlPayload = (!isPinAuthed && rawDlToken)
    ? verifyDownloadToken(rawDlToken, getNormalizedRemoteAddress(req))
    : null;
  if (dlPayload) {
    isPinAuthed = true;
  }

  if (!isPinAuthed) {
    const rawPin = (req.headers['x-airbridge-pin'] || (req.query && req.query.pin) || (req.body && req.body.pin) || '');
    const clientPin = typeof rawPin === 'string' ? rawPin.trim() : String(rawPin).trim();
    const ip = getNormalizedRemoteAddress(req);
    if (getPinLockoutInfo(ip).locked) return false;

    // Always compare supplied value outside presence checks
    const pinMatches = verifyPinTimingSafe(clientPin, state.officeSecurity.pin);
    if (pinMatches) {
      resetPinAttempts(ip);
      isPinAuthed = true;
    } else if (clientPin.length > 0) {
      recordFailedPinAttempt(ip);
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
      const approvedList = Array.isArray(state.approvedDevices) ? state.approvedDevices : [];
      return Boolean(dlPayload.approved && dlPayload.deviceId && approvedList.includes(dlPayload.deviceId));
    }
    return false;
  }

  return true;
}

/**
 * Middleware enforcing Office Security on API routes.
 */
function createRequireOfficeAuth(getState) {
  return function requireOfficeAuth(req, res, next) {
    const state = typeof getState === 'function' ? getState() : getState;
    if (isAuthorizedRequest(req, state)) {
      return next();
    }

    const devId = getClientDeviceId(req);
    const isPendingApproval = state.officeSecurity?.requireApproval &&
      state.officeSecurity?.enabled &&
      !isHostRequest(req) &&
      (!devId || !(state.approvedDevices || []).includes(devId));

    return res.status(401).json({
      error: isPendingApproval ? 'Waiting for host approval' : 'Office Space is protected by Room PIN',
      officeSecurity: true,
      requiresPin: !isPendingApproval,
      requiresApproval: isPendingApproval,
    });
  };
}

/**
 * Checks whether the requesting client is allowed to access or modify a file.
 * Host is ALWAYS allowed (unless simulating a peer).
 * If file is targeted, enforces expiration, recipient whitelist, and download limits.
 */
function isClientPermittedForFile(req, stateStore, fileKey, hasActiveDownloadGrant = null) {
  const isSimulatedPeer = Boolean(req.headers && req.headers['x-airbridge-simulated-peer']);
  if (isHostRequest(req) && !isSimulatedPeer) {
    return { permitted: true };
  }

  const resolvedKey = (stateStore && typeof stateStore.normalizeTargetedKey === 'function')
    ? stateStore.normalizeTargetedKey(fileKey)
    : normalizeTargetedFileKey(fileKey, { caseInsensitive: Boolean(stateStore && stateStore.caseInsensitive) });
  const targetInfo = (resolvedKey && stateStore && stateStore.getTargetedFile)
    ? stateStore.getTargetedFile(resolvedKey)
    : null;

  if (!targetInfo) {
    return { permitted: true };
  }

  const clientDevId = getClientDeviceId(req);

  if (targetInfo.expiresAt && Date.now() > targetInfo.expiresAt) {
    return { permitted: false, reason: 'File link has expired' };
  }

  if (Array.isArray(targetInfo.recipientIds) && targetInfo.recipientIds.length > 0) {
    if (!clientDevId || !targetInfo.recipientIds.includes(clientDevId)) {
      return { permitted: false, reason: 'This file is targeted to specific recipients only' };
    }
    const remoteIp = getNormalizedRemoteAddress(req);
    if (remoteIp && isDeviceIdBoundToOtherIp(clientDevId, remoteIp)) {
      return { permitted: false, reason: 'Device ID is bound to another IP address' };
    }
  }

  if (targetInfo.maxDownloads && targetInfo.downloadCount >= targetInfo.maxDownloads) {
    if (!(typeof hasActiveDownloadGrant === 'function' && hasActiveDownloadGrant(req, resolvedKey))) {
      return { permitted: false, reason: 'File download limit reached' };
    }
  }

  return { permitted: true, targetInfo, targetKey: resolvedKey };
}

module.exports = {
  isAuthorizedRequest,
  createRequireOfficeAuth,
  isClientPermittedForFile,
};
