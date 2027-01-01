const os = require('os');
const express = require('express');
const rateLimit = require('express-rate-limit');
const {
  isValidCollisionPolicy,
  normalizeCollisionPolicy,
} = require('../lib/collisionPolicy');
const {
  DEFAULT_REMOTE_HOST_COMMAND_PRESETS,
  normalizeRemoteHostCommandPresets,
} = require('../lib/osHostCommands');
const {
  isHostRequest,
  recordFailedPinAttempt,
  resetPinAttempts,
  getPinLockoutInfo,
  generateRoomPin,
  verifyPinTimingSafe,
  issueSession,
  issueDownloadToken,
  issueShortcutToken,
  issueJoinTicket,
  consumeJoinTicket,
  issuePairingCode,
  getActivePairingCode,
  consumePairingCode,
  getNormalizedRemoteAddress,
  getClientDeviceId,
  extractVerifiedSession,
  extractVerifiedDeviceToken,
  generateDeviceId,
  issueDeviceToken,
  setDeviceIdentityCookie,
  isDeviceIdBoundToOtherIp,
  verifySessionToken,
  isCurrentSession,
  isSessionApproved,
  setSessionApproval,
  rotateSessions,
  revokeDeviceSessions,
  isAuthorizedRequest,
  recordSecurityEvent,
  getSecurityEvents,
} = require('../middleware/auth');
const { getLocalCertInfo, buildMobileConfigProfile } = require('../security');

const MAX_DEVICE_ID_LENGTH = 128;
const MAX_DEVICE_NAME_LENGTH = 64;
const MAX_PENDING_APPROVAL_REQUESTS = 50;
const MAX_PENDING_APPROVAL_REQUESTS_PER_IP = 3;
const PENDING_APPROVAL_TTL_MS = 15 * 60 * 1000;
const DENIED_APPROVAL_TTL_MS = 15 * 60 * 1000;
const MAX_DENIED_APPROVAL_ENTRIES = 200;
const APPROVAL_BROADCAST_COOLDOWN_MS = 10 * 1000;
const MAX_SSE_CLIENTS_TOTAL = 64;
const MAX_SSE_CLIENTS_PER_IP = 6;
const SSE_HEARTBEAT_INTERVAL_MS = 25 * 1000;
const SHORTCUT_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function createShortcutTokenHandler(stateStore) {
  return function handleShortcutToken(req, res) {
    const state = stateStore.getState();
    if (!isAuthorizedRequest(req, state)) {
      return res
        .status(401)
        .json({ error: 'Office Space authorization required' });
    }
    const isSimulatedPeer = Boolean(
      req.headers['x-airbridge-simulated-peer'] ||
      (req.query && req.query.simulatePeer === '1'),
    );
    const isHost = isHostRequest(req) && !isSimulatedPeer;
    const ip = getNormalizedRemoteAddress(req);
    const devId = getClientDeviceId(req);
    const approved =
      !state.officeSecurity?.requireApproval ||
      isHost ||
      Boolean(devId && (state.approvedDevices || []).includes(devId));
    const token = issueShortcutToken(
      ip,
      devId,
      approved,
      SHORTCUT_TOKEN_TTL_MS,
    );
    return res.json({
      success: true,
      token,
      expiresInMs: SHORTCUT_TOKEN_TTL_MS,
    });
  };
}

function createOfficeRouter(options) {
  const router = express.Router();
  const {
    stateStore,
    broadcast,
    isRoomFullForDevice,
    kickDeviceById,
    getCertInfo,
    getUniqueDevices,
    getLiveDeviceById,
    getRoomDirectoryWithStatus,
    broadcastDevicesList,
    onRoomSettingsUpdated,
    onOfficeSecurityUpdated,
    maxSseClientsTotal = MAX_SSE_CLIENTS_TOTAL,
    maxSseClientsPerIp = MAX_SSE_CLIENTS_PER_IP,
    sseHeartbeatIntervalMs = SSE_HEARTBEAT_INTERVAL_MS,
  } = options;
  const lastApprovalBroadcastByDeviceId = new Map();
  const deniedApprovalRequests = new Map();
  const hostSseClients = new Set();
  const peerSseClientsByDeviceId = new Map();
  const sseClientCountByIp = new Map();
  let totalSseClients = 0;

  const verifyPinLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    validate: { trustProxy: false },
    skip: (req) => isHostRequest(req),
    message: {
      error:
        'Too many PIN verification requests from this IP. Please try again later.',
    },
  });

  const redeemTicketLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 20,
    standardHeaders: true,
    legacyHeaders: false,
    validate: { trustProxy: false },
    skip: (req) => isHostRequest(req),
  });

  function pruneExpiredPendingApprovals(state, now = Date.now()) {
    if (!Array.isArray(state.pendingApprovalRequests)) {
      state.pendingApprovalRequests = [];
    } else {
      state.pendingApprovalRequests = state.pendingApprovalRequests.filter(
        (entry) =>
          entry &&
          typeof entry.requestedAt === 'number' &&
          now - entry.requestedAt < PENDING_APPROVAL_TTL_MS,
      );
    }

    const activeIds = new Set(
      state.pendingApprovalRequests.map((entry) => entry.id),
    );
    for (const id of lastApprovalBroadcastByDeviceId.keys()) {
      if (!activeIds.has(id)) {
        lastApprovalBroadcastByDeviceId.delete(id);
      }
    }
    return state.pendingApprovalRequests;
  }

  function pruneExpiredDeniedApprovals(now = Date.now()) {
    for (const [id, entry] of deniedApprovalRequests.entries()) {
      if (
        !entry ||
        typeof entry.deniedAt !== 'number' ||
        now - entry.deniedAt >= DENIED_APPROVAL_TTL_MS
      ) {
        deniedApprovalRequests.delete(id);
      }
    }
  }

  function recordDeniedApproval(deviceId, sessionId = null, now = Date.now()) {
    if (!deviceId) return;
    pruneExpiredDeniedApprovals(now);
    deniedApprovalRequests.delete(deviceId);
    deniedApprovalRequests.set(deviceId, { deniedAt: now, sessionId });
    while (deniedApprovalRequests.size > MAX_DENIED_APPROVAL_ENTRIES) {
      const oldestKey = deniedApprovalRequests.keys().next().value;
      if (oldestKey === undefined) break;
      deniedApprovalRequests.delete(oldestKey);
    }
  }

  function writeSseEvent(client, eventName, payload) {
    if (!client || client.closed || client.res.writableEnded) {
      return;
    }
    try {
      const serialized = JSON.stringify(payload);
      client.res.write(`event: ${eventName}\ndata: ${serialized}\n\n`);
    } catch {
      client.cleanup();
    }
  }

  function emitApprovalResolvedSse(deviceId, approved) {
    if (!deviceId) return;
    const listeners = peerSseClientsByDeviceId.get(deviceId);
    if (!listeners || listeners.size === 0) return;
    const payload = {
      deviceId,
      approved: Boolean(approved),
      status: approved ? 'approved' : 'denied',
      resolvedAt: Date.now(),
    };
    for (const client of Array.from(listeners)) {
      writeSseEvent(client, 'approval_resolved', payload);
    }
  }

  function emitCredentialConsumedSse(credentialType, metadata = {}) {
    if (hostSseClients.size === 0) return;
    const payload = {
      credentialType,
      consumedAt: Date.now(),
      ...(metadata.deviceId ? { deviceId: metadata.deviceId } : {}),
      ...(metadata.deviceName ? { deviceName: metadata.deviceName } : {}),
    };
    for (const client of Array.from(hostSseClients)) {
      writeSseEvent(client, 'credential_consumed', payload);
    }
  }

  function resolveDeviceJoinContext(req) {
    const ip = getNormalizedRemoteAddress(req);
    const rawRequestedDeviceId =
      (req.body && req.body.deviceId
        ? String(req.body.deviceId).trim()
        : null) ||
      (req.headers && req.headers['x-airbridge-device-id']
        ? String(req.headers['x-airbridge-device-id']).trim()
        : null) ||
      (req.query && req.query.deviceId
        ? String(req.query.deviceId).trim()
        : null);
    const rawDeviceName =
      req.body &&
      req.body.deviceName !== undefined &&
      req.body.deviceName !== null
        ? String(req.body.deviceName).trim().slice(0, MAX_DEVICE_NAME_LENGTH)
        : '';
    const deviceName = rawDeviceName || 'Colleague Device';
    const isSimulatedPeer = Boolean(
      req.headers['x-airbridge-simulated-peer'] ||
      (req.query && req.query.simulatePeer === '1'),
    );
    const isHost = isHostRequest(req) && !isSimulatedPeer;

    if (
      rawRequestedDeviceId &&
      rawRequestedDeviceId.length > MAX_DEVICE_ID_LENGTH
    ) {
      return {
        ip,
        rawRequestedDeviceId,
        verifiedDeviceId: null,
        deviceName,
        isHost,
        deviceIdTooLong: true,
      };
    }

    const verifiedDeviceId = getClientDeviceId(req);
    const deviceIdTooLong = Boolean(
      verifiedDeviceId && verifiedDeviceId.length > MAX_DEVICE_ID_LENGTH,
    );
    return {
      ip,
      rawRequestedDeviceId,
      verifiedDeviceId,
      deviceName,
      isHost,
      deviceIdTooLong,
    };
  }

  function ensureJoinDeviceIdentity(req, res, verifiedDeviceId) {
    const existingDevice = extractVerifiedDeviceToken(req);
    const resolvedDeviceId =
      verifiedDeviceId || existingDevice?.deviceId || generateDeviceId();
    const deviceToken = issueDeviceToken(resolvedDeviceId);
    if (!existingDevice || existingDevice.deviceId !== resolvedDeviceId) {
      setDeviceIdentityCookie(res, deviceToken);
    }
    return { deviceId: resolvedDeviceId, deviceToken };
  }

  function runPreJoinGuards(req, res, lockoutMessagePrefix) {
    const ip = getNormalizedRemoteAddress(req);
    const lockout = getPinLockoutInfo(ip, 'office');
    if (lockout.locked) {
      res.status(429).json({
        error: `${lockoutMessagePrefix}. Please wait ${lockout.waitSeconds} seconds.`,
        errorCode: 'OFFICE_PIN_LOCKED',
        locked: true,
        waitSeconds: lockout.waitSeconds,
      });
      return null;
    }

    const state = stateStore.getState();
    const {
      rawRequestedDeviceId,
      verifiedDeviceId,
      deviceName,
      isHost,
      deviceIdTooLong,
    } = resolveDeviceJoinContext(req);
    if (deviceIdTooLong) {
      res.status(400).json({
        error: `Device ID must be at most ${MAX_DEVICE_ID_LENGTH} characters`,
        errorCode: 'OFFICE_DEVICE_ID_TOO_LONG',
        maxLength: MAX_DEVICE_ID_LENGTH,
      });
      return null;
    }
    if (
      !isHost &&
      rawRequestedDeviceId &&
      !verifiedDeviceId &&
      isDeviceIdBoundToOtherIp(rawRequestedDeviceId, ip)
    ) {
      res.status(403).json({
        error: 'Device ID is bound to another IP address',
        errorCode: 'OFFICE_DEVICE_ID_BOUND_OTHER_IP',
      });
      return null;
    }
    const { deviceId, deviceToken } = ensureJoinDeviceIdentity(
      req,
      res,
      verifiedDeviceId,
    );

    if (typeof isRoomFullForDevice === 'function') {
      const capacity = isRoomFullForDevice(deviceId, isHost);
      if (capacity && capacity.full) {
        res.status(403).json({
          error: `Room is full (${capacity.currentCount}/${capacity.maxParticipants} people joined)`,
          errorCode: 'OFFICE_ROOM_FULL',
          roomFull: true,
          maxParticipants: capacity.maxParticipants,
          currentCount: capacity.currentCount,
        });
        return null;
      }
    }

    return { ip, state, deviceId, deviceToken, deviceName, isHost };
  }

  async function completeRoomJoin(
    req,
    res,
    state,
    {
      deviceId,
      deviceToken = null,
      deviceName,
      isHost,
      ip,
      viaTicket = false,
      viaPairingCode = false,
    },
  ) {
    if (!state.officeSecurity?.enabled) {
      const token = issueSession(ip, deviceId);
      const downloadToken = issueDownloadToken(ip, deviceId, true);
      res.cookie('airbridge_session', token, {
        httpOnly: true,
        sameSite: 'strict',
        secure: Boolean(req.secure || (req.socket && req.socket.encrypted)),
        maxAge: 24 * 60 * 60 * 1000,
      });
      return res.json({
        success: true,
        enabled: false,
        approved: true,
        token,
        downloadToken,
        deviceId,
        ...(deviceToken ? { deviceToken } : {}),
      });
    }

    resetPinAttempts(ip, 'office');

    if (state.officeSecurity.requireApproval && !isHost) {
      const approvedList = Array.isArray(state.approvedDevices)
        ? state.approvedDevices
        : [];
      const currentSession = extractVerifiedSession(req);
      const approvedSessionDeviceId = isCurrentSession(currentSession)
        ? currentSession.deviceId
        : null;
      if (
        approvedSessionDeviceId &&
        approvedList.includes(approvedSessionDeviceId) &&
        isSessionApproved(currentSession, state)
      ) {
        const downloadToken = issueDownloadToken(
          ip,
          approvedSessionDeviceId,
          true,
        );
        return res.json({
          success: true,
          enabled: true,
          approved: true,
          downloadToken,
          deviceId: approvedSessionDeviceId,
          ...(deviceToken ? { deviceToken } : {}),
        });
      }

      const now = Date.now();
      if (deviceId) {
        pruneExpiredPendingApprovals(state, now);
        deniedApprovalRequests.delete(deviceId);
        const existing = state.pendingApprovalRequests.find(
          (r) => r.id === deviceId,
        );
        if (!existing) {
          const perIpCount = state.pendingApprovalRequests.filter(
            (r) => r.ip === ip,
          ).length;
          if (perIpCount >= MAX_PENDING_APPROVAL_REQUESTS_PER_IP) {
            return res.status(429).json({
              error:
                'Too many pending approval requests from this IP address. Please wait for the host to respond.',
              errorCode: 'OFFICE_APPROVAL_IP_LIMIT',
            });
          }
          if (
            state.pendingApprovalRequests.length >=
            MAX_PENDING_APPROVAL_REQUESTS
          ) {
            return res.status(429).json({
              error: 'Approval request queue is full. Please try again later.',
              errorCode: 'OFFICE_APPROVAL_QUEUE_FULL',
            });
          }
        }

        const token = issueSession(ip, deviceId);
        const pendingSession = verifySessionToken(token);
        const sessionId = pendingSession.sessionId;
        deniedApprovalRequests.delete(deviceId);
        res.cookie('airbridge_session', token, {
          httpOnly: true,
          sameSite: 'strict',
          secure: Boolean(req.secure || (req.socket && req.socket.encrypted)),
          maxAge: 24 * 60 * 60 * 1000,
        });

        let shouldBroadcast = true;
        if (!existing) {
          state.pendingApprovalRequests.push({
            id: deviceId,
            name: deviceName,
            ip,
            requestedAt: now,
            sessionId,
          });
          lastApprovalBroadcastByDeviceId.set(deviceId, now);
        } else {
          const lastBroadcastAt = lastApprovalBroadcastByDeviceId.has(deviceId)
            ? lastApprovalBroadcastByDeviceId.get(deviceId)
            : typeof existing.requestedAt === 'number'
              ? existing.requestedAt
              : 0;
          shouldBroadcast =
            now - lastBroadcastAt >= APPROVAL_BROADCAST_COOLDOWN_MS;
          existing.name = deviceName;
          existing.ip = ip;
          existing.requestedAt = now;
          existing.sessionId = sessionId;
          if (shouldBroadcast) {
            lastApprovalBroadcastByDeviceId.set(deviceId, now);
          }
        }

        if (shouldBroadcast) {
          broadcast({
            type: 'device_approval_requested',
            device: {
              id: deviceId,
              name: deviceName,
              ip,
              requestedAt: now,
            },
          });
        }
      } else {
        const token = issueSession(ip, deviceId);
        res.cookie('airbridge_session', token, {
          httpOnly: true,
          sameSite: 'strict',
          secure: Boolean(req.secure || (req.socket && req.socket.encrypted)),
          maxAge: 24 * 60 * 60 * 1000,
        });
      }

      if (viaTicket || viaPairingCode) {
        recordSecurityEvent('ticket_redeemed_pending', {
          ip,
          detail: viaPairingCode
            ? `${deviceName} pending approval via 6-digit pairing code`
            : `${deviceName} pending approval via QR ticket`,
        });
      }
      return res.json({
        success: true,
        enabled: true,
        pendingApproval: true,
        deviceId,
        ...(deviceToken ? { deviceToken } : {}),
        statusCode: viaPairingCode
          ? 'OFFICE_PAIRING_CODE_PENDING_APPROVAL'
          : viaTicket
            ? 'OFFICE_QR_TICKET_PENDING_APPROVAL'
            : 'OFFICE_PIN_PENDING_APPROVAL',
        message: viaPairingCode
          ? 'Pairing code verified. Waiting for host approval.'
          : viaTicket
            ? 'QR join ticket verified. Waiting for host approval.'
            : 'PIN verified. Waiting for host approval.',
      });
    }

    const token = issueSession(ip, deviceId);
    const downloadToken = issueDownloadToken(ip, deviceId, true);
    res.cookie('airbridge_session', token, {
      httpOnly: true,
      sameSite: 'strict',
      secure: Boolean(req.secure || (req.socket && req.socket.encrypted)),
      maxAge: 24 * 60 * 60 * 1000,
    });
    if (viaTicket || viaPairingCode) {
      recordSecurityEvent('ticket_redeemed', {
        ip,
        detail: viaPairingCode
          ? `${deviceName} paired with single-use 6-digit pairing code`
          : `${deviceName} paired with single-use QR ticket`,
      });
    }
    return res.json({
      success: true,
      enabled: true,
      approved: true,
      token,
      downloadToken,
      deviceId,
      ...(deviceToken ? { deviceToken } : {}),
    });
  }

  async function redeemPairingCredential(
    req,
    res,
    {
      extractCredential,
      validateCredential,
      invalidInputError,
      invalidInputErrorCode,
      consumeCredential,
      rejectedAuditDetail,
      rejectedError,
      rejectedErrorCode,
      kind,
      joinFlags,
    },
  ) {
    const joinContext = runPreJoinGuards(
      req,
      res,
      'Too many verification attempts',
    );
    if (!joinContext) {
      return;
    }

    const { ip, state, deviceId, deviceToken, deviceName, isHost } =
      joinContext;
    const rawCredential = extractCredential(req);

    if (
      typeof validateCredential === 'function' &&
      !validateCredential(rawCredential)
    ) {
      return res.status(400).json({
        error: invalidInputError,
        ...(invalidInputErrorCode ? { errorCode: invalidInputErrorCode } : {}),
      });
    }

    const payload = consumeCredential(rawCredential);
    if (!payload) {
      recordSecurityEvent('ticket_rejected', {
        ip,
        detail: rejectedAuditDetail,
      });
      return res.status(401).json({
        error: rejectedError,
        ...(rejectedErrorCode ? { errorCode: rejectedErrorCode } : {}),
      });
    }

    emitCredentialConsumedSse(kind, { deviceId, deviceName });
    if (typeof broadcast === 'function') {
      broadcast({
        type: 'pairing_credential_consumed',
        kind,
        deviceName,
        consumedAt: Date.now(),
      });
    }

    return completeRoomJoin(req, res, state, {
      deviceId,
      deviceToken,
      deviceName,
      isHost,
      ip,
      ...joinFlags,
    });
  }

  // Check approval status (polled by waiting peer devices as SSE fallback)
  router.get('/approval-status', (req, res) => {
    const state = stateStore.getState();
    const isSimulatedPeer = Boolean(
      req.headers['x-airbridge-simulated-peer'] ||
      (req.query && req.query.simulatePeer === '1'),
    );
    const isHost = isHostRequest(req) && !isSimulatedPeer;

    if (
      !state.officeSecurity?.enabled ||
      !state.officeSecurity?.requireApproval ||
      isHost
    ) {
      return res.json({
        status: 'approved',
        approved: true,
        pending: false,
        denied: false,
        expired: false,
      });
    }

    const now = Date.now();
    pruneExpiredPendingApprovals(state, now);
    pruneExpiredDeniedApprovals(now);

    const deviceId = getClientDeviceId(req);
    const approvedList = Array.isArray(state.approvedDevices)
      ? state.approvedDevices
      : [];
    const session = extractVerifiedSession(req);
    const isApproved = Boolean(
      deviceId &&
      approvedList.includes(deviceId) &&
      isCurrentSession(session) &&
      isSessionApproved(session, state),
    );

    if (isApproved) {
      return res.json({
        status: 'approved',
        approved: true,
        pending: false,
        denied: false,
        expired: false,
        deviceId,
      });
    }

    const isPending = Boolean(
      deviceId &&
      Array.isArray(state.pendingApprovalRequests) &&
      state.pendingApprovalRequests.some(
        (entry) => entry && entry.id === deviceId,
      ),
    );
    if (isPending) {
      return res.json({
        status: 'pending',
        approved: false,
        pending: true,
        denied: false,
        expired: false,
        deviceId,
      });
    }

    const isDenied = Boolean(deviceId && deniedApprovalRequests.has(deviceId));
    if (isDenied) {
      return res.json({
        status: 'denied',
        approved: false,
        pending: false,
        denied: true,
        expired: false,
        deviceId,
      });
    }

    return res.json({
      status: 'expired',
      approved: false,
      pending: false,
      denied: false,
      expired: true,
      deviceId,
    });
  });

  // Scoped Server-Sent Events stream for live pairing & approval lifecycle updates
  router.get('/pairing-events', (req, res) => {
    const isHost = isHostRequest(req, true);
    const deviceId = !isHost ? getClientDeviceId(req) : null;

    if (!isHost && !deviceId) {
      return res.status(401).json({
        error: 'Verified device identity or host authentication required',
      });
    }

    const ip = getNormalizedRemoteAddress(req) || 'unknown';
    const currentIpCount = sseClientCountByIp.get(ip) || 0;
    if (
      totalSseClients >= maxSseClientsTotal ||
      currentIpCount >= maxSseClientsPerIp
    ) {
      return res.status(429).json({
        error: 'Too many active pairing event streams',
      });
    }

    totalSseClients += 1;
    sseClientCountByIp.set(ip, currentIpCount + 1);

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader(
      'Cache-Control',
      'no-store, no-cache, must-revalidate, private',
    );
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') {
      res.flushHeaders();
    }

    const client = {
      res,
      isHost,
      deviceId,
      ip,
      closed: false,
      heartbeatTimer: null,
      cleanup: () => {
        if (client.closed) return;
        client.closed = true;
        if (client.heartbeatTimer) {
          clearInterval(client.heartbeatTimer);
          client.heartbeatTimer = null;
        }
        if (client.isHost) {
          hostSseClients.delete(client);
        } else if (client.deviceId) {
          const set = peerSseClientsByDeviceId.get(client.deviceId);
          if (set) {
            set.delete(client);
            if (set.size === 0) {
              peerSseClientsByDeviceId.delete(client.deviceId);
            }
          }
        }
        totalSseClients = Math.max(0, totalSseClients - 1);
        const remainingForIp = (sseClientCountByIp.get(client.ip) || 1) - 1;
        if (remainingForIp <= 0) {
          sseClientCountByIp.delete(client.ip);
        } else {
          sseClientCountByIp.set(client.ip, remainingForIp);
        }
      },
    };

    if (isHost) {
      hostSseClients.add(client);
    } else {
      let listeners = peerSseClientsByDeviceId.get(deviceId);
      if (!listeners) {
        listeners = new Set();
        peerSseClientsByDeviceId.set(deviceId, listeners);
      }
      listeners.add(client);
    }

    req.on('close', client.cleanup);
    res.on('close', client.cleanup);
    res.on('error', client.cleanup);

    try {
      res.write(': connected\n\n');
    } catch {
      client.cleanup();
      return;
    }

    // Immediately resolve any race where approval/denial completed before SSE connected
    if (!isHost && deviceId) {
      const state = stateStore.getState();
      const now = Date.now();
      pruneExpiredPendingApprovals(state, now);
      pruneExpiredDeniedApprovals(now);
      const approvedList = Array.isArray(state.approvedDevices)
        ? state.approvedDevices
        : [];
      const session = extractVerifiedSession(req);
      const isApproved =
        !state.officeSecurity?.enabled ||
        !state.officeSecurity?.requireApproval ||
        Boolean(
          approvedList.includes(deviceId) &&
          isCurrentSession(session) &&
          isSessionApproved(session, state),
        );
      if (isApproved) {
        writeSseEvent(client, 'approval_resolved', {
          deviceId,
          approved: true,
          status: 'approved',
          resolvedAt: now,
        });
      } else if (deniedApprovalRequests.has(deviceId)) {
        writeSseEvent(client, 'approval_resolved', {
          deviceId,
          approved: false,
          status: 'denied',
          resolvedAt: now,
        });
      }
    }

    client.heartbeatTimer = setInterval(() => {
      if (client.closed || res.writableEnded) {
        client.cleanup();
        return;
      }
      try {
        res.write(': heartbeat\n\n');
      } catch {
        client.cleanup();
      }
    }, sseHeartbeatIntervalMs);
    if (typeof client.heartbeatTimer.unref === 'function') {
      client.heartbeatTimer.unref();
    }
  });

  // Strict PIN verification & Approval check
  router.post('/verify-pin', verifyPinLimiter, async (req, res) => {
    const joinContext = runPreJoinGuards(
      req,
      res,
      'Too many PIN verification attempts',
    );
    if (!joinContext) {
      return;
    }

    const { ip, state, deviceId, deviceToken, deviceName, isHost } =
      joinContext;
    const rawPin =
      req.body && req.body.pin !== undefined ? String(req.body.pin).trim() : '';

    if (
      !state.officeSecurity?.enabled ||
      verifyPinTimingSafe(rawPin, state.officeSecurity.pin)
    ) {
      return completeRoomJoin(req, res, state, {
        deviceId,
        deviceToken,
        deviceName,
        isHost,
        ip,
        viaTicket: false,
      });
    }

    const updatedLockout = recordFailedPinAttempt(ip, 'office');
    if (updatedLockout.failedAttempts >= 5) {
      return res.status(429).json({
        error: 'Too many PIN verification attempts. Please wait 15 minutes.',
        errorCode: 'OFFICE_PIN_LOCKED_15M',
        locked: true,
        remainingAttempts: 0,
      });
    }

    return res.status(401).json({
      error: 'Incorrect Room PIN',
      errorCode: 'OFFICE_PIN_INCORRECT',
      success: false,
      remainingAttempts: Math.max(0, 5 - updatedLockout.failedAttempts),
    });
  });

  // Mint a single-use QR join ticket (Host-only, valid 5 minutes)
  router.post('/join-ticket', (req, res) => {
    if (!isHostRequest(req, true)) {
      return res
        .status(403)
        .json({ error: 'Only the host machine can generate QR join tickets' });
    }
    const ttlMs = 5 * 60 * 1000;
    const ticket = issueJoinTicket(ttlMs);
    return res.json({ success: true, ticket, expiresInMs: ttlMs });
  });

  // Exchange a single-use QR join ticket for an authenticated session cookie/token
  router.post('/redeem-ticket', redeemTicketLimiter, (req, res) =>
    redeemPairingCredential(req, res, {
      extractCredential: (request) =>
        request.body && typeof request.body.ticket === 'string'
          ? request.body.ticket.trim()
          : '',
      consumeCredential: consumeJoinTicket,
      rejectedAuditDetail: 'Invalid, expired, or already-used QR join ticket',
      rejectedError: 'QR join ticket is invalid, expired, or already used',
      rejectedErrorCode: 'OFFICE_QR_TICKET_INVALID',
      kind: 'ticket',
      joinFlags: { viaTicket: true },
    }),
  );

  // Mint (or reuse active) single-use 6-digit pairing code (Host-only, valid 5 minutes)
  router.post('/pairing-code', (req, res) => {
    if (!isHostRequest(req, true)) {
      return res.status(403).json({
        error: 'Only the host machine can generate 6-digit pairing codes',
      });
    }
    const force = Boolean(req.body && req.body.force === true);
    const ttlMs = 5 * 60 * 1000;
    const active = !force ? getActivePairingCode(30 * 1000) : null;
    const issued = active || issuePairingCode(ttlMs);
    return res.json({
      success: true,
      code: issued.code,
      expiresInMs: issued.expiresInMs,
      expiresAt: issued.expiresAt,
    });
  });

  // Exchange a single-use 6-digit pairing code for an authenticated peer session
  router.post('/redeem-code', redeemTicketLimiter, (req, res) =>
    redeemPairingCredential(req, res, {
      extractCredential: (request) =>
        request.body &&
        request.body.code !== undefined &&
        request.body.code !== null
          ? String(request.body.code)
              .replace(/[\s-]+/g, '')
              .trim()
          : '',
      validateCredential: (code) => /^\d{6}$/.test(code),
      invalidInputError: 'Please enter a valid 6-digit pairing code',
      invalidInputErrorCode: 'OFFICE_PAIRING_CODE_INVALID_FORMAT',
      consumeCredential: consumePairingCode,
      rejectedAuditDetail:
        'Invalid, expired, or already-used 6-digit pairing code',
      rejectedError: 'Pairing code is invalid, expired, or already used',
      rejectedErrorCode: 'OFFICE_PAIRING_CODE_INVALID',
      kind: 'code',
      joinFlags: { viaPairingCode: true },
    }),
  );

  // Host Endpoint: Live ring-buffered security audit log (IPs, rate limits, failed PINs, symlink blocks)
  router.get('/security-audit', (req, res) => {
    if (!isHostRequest(req, true)) {
      return res
        .status(403)
        .json({ error: 'Only the host machine can view security audit logs' });
    }
    const limit = Number(req.query?.limit) || 50;
    return res.json({ events: getSecurityEvents(limit) });
  });

  // Public Root CA certificate & iOS .mobileconfig profile endpoint (pre-PIN, never returns ca-key.pem or key.pem)
  function servePublicTlsCert(req, res, forceMobileConfig = false) {
    const certInfo =
      typeof getCertInfo === 'function' ? getCertInfo() : getLocalCertInfo();
    const caCertPem = certInfo?.caCertPem || certInfo?.certPem || null;
    const caFingerprint =
      certInfo?.caFingerprint256 || certInfo?.fingerprint256 || null;
    if (!caCertPem) {
      return res
        .status(404)
        .json({ error: 'Local HTTPS certificate is not initialized' });
    }
    if (caFingerprint) {
      res.setHeader('X-Certificate-SHA256', caFingerprint);
    }
    res.setHeader('Cache-Control', 'no-store');

    const format = String(req.query?.format || '')
      .trim()
      .toLowerCase();
    if (forceMobileConfig || format === 'mobileconfig') {
      const profileXml = buildMobileConfigProfile(caCertPem, {
        fingerprint256: caFingerprint,
        hostname: os.hostname(),
      });
      if (!profileXml) {
        return res
          .status(500)
          .json({ error: 'Unable to build iOS configuration profile' });
      }
      res.setHeader('Content-Type', 'application/x-apple-aspen-config');
      res.setHeader(
        'Content-Disposition',
        'inline; filename="airbridge-local-ca.mobileconfig"',
      );
      return res.send(Buffer.from(profileXml, 'utf8'));
    }

    res.setHeader('Content-Type', 'application/x-x509-ca-cert');
    res.setHeader(
      'Content-Disposition',
      'inline; filename="airbridge-root-ca.crt"',
    );
    return res.send(Buffer.from(caCertPem, 'utf8'));
  }

  router.get('/tls-cert', (req, res) => servePublicTlsCert(req, res, false));
  router.get('/tls-cert.mobileconfig', (req, res) =>
    servePublicTlsCert(req, res, true),
  );

  // Mint a short-lived scoped download/media grant token so Room PINs are never embedded in file URLs
  router.post('/download-token', (req, res) => {
    const state = stateStore.getState();
    if (!isAuthorizedRequest(req, state)) {
      return res
        .status(401)
        .json({ error: 'Office Space authorization required' });
    }
    const isSimulatedPeer = Boolean(
      req.headers['x-airbridge-simulated-peer'] ||
      (req.query && req.query.simulatePeer === '1'),
    );
    const isHost = isHostRequest(req) && !isSimulatedPeer;
    const ip = getNormalizedRemoteAddress(req);
    const devId = getClientDeviceId(req);
    const approved =
      !state.officeSecurity?.requireApproval ||
      isHost ||
      Boolean(devId && (state.approvedDevices || []).includes(devId));
    const ttlMs = 30 * 60 * 1000;
    const token = issueDownloadToken(ip, devId, approved, ttlMs);
    return res.json({ success: true, token, expiresInMs: ttlMs });
  });

  // Mint a scoped iOS Shortcut upload token so Room PINs never need to be stored in Apple Shortcuts
  router.post('/shortcut-token', createShortcutTokenHandler(stateStore));

  // Host Endpoint: Approve or Deny a connecting colleague device
  router.post('/approve-device', async (req, res) => {
    if (!isHostRequest(req, true)) {
      return res
        .status(403)
        .json({ error: 'Only the host machine can approve devices' });
    }

    const { deviceId, approved } = req.body || {};
    if (!deviceId || typeof deviceId !== 'string') {
      return res.status(400).json({ error: 'Missing deviceId' });
    }

    const state = stateStore.getState();
    if (!Array.isArray(state.approvedDevices)) state.approvedDevices = [];
    if (!Array.isArray(state.pendingApprovalRequests))
      state.pendingApprovalRequests = [];

    const pending = state.pendingApprovalRequests.find(
      (r) => r.id === deviceId,
    );
    if (approved && !pending?.sessionId)
      return res
        .status(400)
        .json({ error: 'No pending session for this device' });
    state.pendingApprovalRequests = state.pendingApprovalRequests.filter(
      (r) => r.id !== deviceId,
    );
    lastApprovalBroadcastByDeviceId.delete(deviceId);
    setSessionApproval(deviceId, pending?.sessionId, Boolean(approved));

    if (approved) {
      deniedApprovalRequests.delete(deviceId);
      if (!state.approvedDevices.includes(deviceId)) {
        state.approvedDevices.push(deviceId);
      }
    } else {
      state.approvedDevices = state.approvedDevices.filter(
        (id) => id !== deviceId,
      );
      recordDeniedApproval(deviceId, pending?.sessionId || null);
    }

    await stateStore.save();
    recordSecurityEvent(approved ? 'device_approved' : 'device_denied', {
      ip: pending?.ip || getNormalizedRemoteAddress(req),
      detail: `${approved ? 'Approved' : 'Denied'} device ${deviceId.slice(0, 24)}`,
    });

    emitApprovalResolvedSse(deviceId, Boolean(approved));

    broadcast({
      type: 'device_approval_resolved',
      deviceId,
      approved: Boolean(approved),
    });

    res.json({ success: true, approved: Boolean(approved), deviceId });
  });

  // Configure Office Security (Strictly host-only)
  router.post('/configure', async (req, res) => {
    if (!isHostRequest(req, true)) {
      return res
        .status(403)
        .json({ error: 'Only the host machine can configure office security' });
    }

    const state = stateStore.getState();
    const { enabled, regenerate, pin, requireApproval } = req.body || {};
    const previousSecurity = JSON.stringify(state.officeSecurity);

    if (typeof enabled === 'boolean') {
      state.officeSecurity.enabled = enabled;
      if (!enabled) {
        state.officeSecurity.requireApproval = false;
        state.pendingApprovalRequests = [];
        lastApprovalBroadcastByDeviceId.clear();
        deniedApprovalRequests.clear();
      }
    }

    if (typeof requireApproval === 'boolean') {
      state.officeSecurity.requireApproval = requireApproval;
      if (!requireApproval) {
        deniedApprovalRequests.clear();
      }
    }

    if (regenerate || !state.officeSecurity.pin) {
      state.officeSecurity.pin = generateRoomPin();
    } else if (pin && typeof pin === 'string') {
      const raw = pin.trim().replace(/[^0-9]/g, '');
      if (/^\d{4,8}$/.test(raw)) {
        state.officeSecurity.pin = raw;
      }
    }

    const securityChanged =
      previousSecurity !== JSON.stringify(state.officeSecurity);
    if (securityChanged) rotateSessions();
    await stateStore.save();
    if (securityChanged) {
      recordSecurityEvent('office_security_updated', {
        ip: getNormalizedRemoteAddress(req),
        detail: `Office security ${state.officeSecurity.enabled ? 'enabled' : 'disabled'}${state.officeSecurity.requireApproval ? ' (approval required)' : ''}`,
      });
      try {
        onOfficeSecurityUpdated?.(state.officeSecurity);
      } catch {}
    }

    broadcast({
      type: 'office_security_updated',
      reauthenticate: securityChanged,
      officeSecurity: {
        enabled: state.officeSecurity.enabled,
        pin: state.officeSecurity.enabled
          ? state.officeSecurity.pin
          : undefined,
        requireApproval: state.officeSecurity.requireApproval,
      },
      approvedCount: (state.approvedDevices || []).length,
    });

    res.json({
      success: true,
      officeSecurity: state.officeSecurity,
      approvedDevices: state.approvedDevices,
    });
  });

  // Update customizable Room Settings (Room Name, Member Limit, Permissions) - strictly host-only
  router.post('/room-settings', async (req, res) => {
    if (!isHostRequest(req, true)) {
      return res
        .status(403)
        .json({ error: 'Only the host machine can customize room settings' });
    }

    const state = stateStore.getState();
    if (!state.roomSettings || typeof state.roomSettings !== 'object') {
      state.roomSettings = {
        roomName: 'AirBridge Room',
        maxParticipants: 0,
        allowUploads: true,
        allowChat: true,
        allowClipboard: true,
        collisionPolicy: 'auto_suffix',
        requireReceiveReview: false,
        allowRemoteMediaControl: false,
        allowRemoteHostCommands: false,
        remoteHostCommandPresets: { ...DEFAULT_REMOTE_HOST_COMMAND_PRESETS },
        allowRemoteInput: false,
      };
    }

    const {
      roomName,
      maxParticipants,
      allowUploads,
      allowChat,
      allowClipboard,
      collisionPolicy,
      requireReceiveReview,
      allowRemoteMediaControl,
      allowRemoteHostCommands,
      remoteHostCommandPresets,
      allowRemoteInput,
    } = req.body || {};

    if (typeof roomName === 'string') {
      const cleanName = roomName.trim().slice(0, 40);
      if (cleanName) state.roomSettings.roomName = cleanName;
    }

    if (maxParticipants !== undefined && maxParticipants !== null) {
      const parsed = parseInt(maxParticipants, 10);
      if (isNaN(parsed) || parsed < 0 || parsed > 100) {
        return res.status(400).json({
          error: 'maxParticipants must be between 0 (unlimited) and 100',
        });
      }
      state.roomSettings.maxParticipants = parsed;
    }

    if (typeof allowUploads === 'boolean')
      state.roomSettings.allowUploads = allowUploads;
    if (typeof allowChat === 'boolean')
      state.roomSettings.allowChat = allowChat;
    if (typeof allowClipboard === 'boolean')
      state.roomSettings.allowClipboard = allowClipboard;
    if (typeof requireReceiveReview === 'boolean')
      state.roomSettings.requireReceiveReview = requireReceiveReview;
    if (typeof allowRemoteMediaControl === 'boolean')
      state.roomSettings.allowRemoteMediaControl = allowRemoteMediaControl;
    if (typeof allowRemoteHostCommands === 'boolean')
      state.roomSettings.allowRemoteHostCommands = allowRemoteHostCommands;
    if (remoteHostCommandPresets !== undefined) {
      if (
        !remoteHostCommandPresets ||
        typeof remoteHostCommandPresets !== 'object' ||
        Array.isArray(remoteHostCommandPresets)
      ) {
        return res.status(400).json({
          error: 'remoteHostCommandPresets must be an object of boolean flags',
        });
      }
      state.roomSettings.remoteHostCommandPresets =
        normalizeRemoteHostCommandPresets(
          remoteHostCommandPresets,
          state.roomSettings.remoteHostCommandPresets,
        );
    } else if (!state.roomSettings.remoteHostCommandPresets) {
      state.roomSettings.remoteHostCommandPresets = {
        ...DEFAULT_REMOTE_HOST_COMMAND_PRESETS,
      };
    }
    if (typeof allowRemoteInput === 'boolean')
      state.roomSettings.allowRemoteInput = allowRemoteInput;

    if (collisionPolicy !== undefined) {
      if (!isValidCollisionPolicy(collisionPolicy)) {
        return res.status(400).json({
          error: 'collisionPolicy must be auto_suffix, overwrite, or skip',
        });
      }
      state.roomSettings.collisionPolicy =
        normalizeCollisionPolicy(collisionPolicy);
    }

    await stateStore.save();
    onRoomSettingsUpdated?.(state.roomSettings);

    broadcast({
      type: 'room_settings_updated',
      roomSettings: state.roomSettings,
    });

    res.json({
      success: true,
      roomSettings: state.roomSettings,
    });
  });

  // Kick/Disconnect a connected peer from the room (Host-only)
  router.post('/kick-device', async (req, res) => {
    if (!isHostRequest(req, true)) {
      return res
        .status(403)
        .json({ error: 'Only the host machine can remove participants' });
    }

    const { deviceId } = req.body || {};
    if (!deviceId || typeof deviceId !== 'string') {
      return res.status(400).json({ error: 'Missing deviceId' });
    }

    const state = stateStore.getState();
    state.approvedDevices = (state.approvedDevices || []).filter(
      (id) => id !== deviceId,
    );
    setSessionApproval(deviceId, null, false);
    revokeDeviceSessions(deviceId);
    state.pendingApprovalRequests = (
      state.pendingApprovalRequests || []
    ).filter((r) => r.id !== deviceId);
    lastApprovalBroadcastByDeviceId.delete(deviceId);
    await stateStore.save();
    recordSecurityEvent('device_kicked', {
      detail: `Host removed device ${deviceId.slice(0, 24)}`,
    });

    if (typeof kickDeviceById === 'function') {
      kickDeviceById(deviceId);
    }

    broadcast({
      type: 'device_revoked',
      deviceId,
    });

    res.json({ success: true, kicked: deviceId });
  });

  // Read the room directory with live online status merged in
  router.get('/room-directory', (req, res) => {
    const state = stateStore.getState();
    if (!isAuthorizedRequest(req, state)) {
      return res
        .status(401)
        .json({ error: 'Office Space authorization required' });
    }
    const roomDirectory =
      typeof getRoomDirectoryWithStatus === 'function'
        ? getRoomDirectoryWithStatus()
        : stateStore.getRoomDirectory();
    return res.json({ roomDirectory });
  });

  function requireRoomDirectoryDeviceId(req, res) {
    if (!isHostRequest(req, true)) {
      res
        .status(403)
        .json({ error: 'Only the host machine can manage the room directory' });
      return null;
    }

    const rawDeviceId =
      req.params && typeof req.params.deviceId === 'string'
        ? req.params.deviceId.trim()
        : '';
    if (
      !rawDeviceId ||
      rawDeviceId.length > MAX_DEVICE_ID_LENGTH ||
      ['__proto__', 'constructor', 'prototype'].includes(rawDeviceId)
    ) {
      res.status(400).json({ error: 'Invalid deviceId' });
      return null;
    }

    return rawDeviceId;
  }

  function broadcastAndResolveRoomDirectory() {
    const broadcastResult =
      typeof broadcastDevicesList === 'function'
        ? broadcastDevicesList()
        : null;

    return Array.isArray(broadcastResult?.roomDirectory)
      ? broadcastResult.roomDirectory
      : typeof getRoomDirectoryWithStatus === 'function'
        ? getRoomDirectoryWithStatus()
        : stateStore.getRoomDirectory();
  }

  // Update a device's shared roomAlias or isPinned status (Strictly host-only)
  router.patch('/room-directory/:deviceId', async (req, res) => {
    const rawDeviceId = requireRoomDirectoryDeviceId(req, res);
    if (!rawDeviceId) return;

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const hasAlias = Object.hasOwn(body, 'roomAlias');
    const hasPinned = Object.hasOwn(body, 'isPinned');
    if (!hasAlias && !hasPinned) {
      return res
        .status(400)
        .json({ error: 'Provide roomAlias and/or isPinned to update' });
    }
    if (
      hasAlias &&
      body.roomAlias !== null &&
      typeof body.roomAlias !== 'string'
    ) {
      return res
        .status(400)
        .json({ error: 'roomAlias must be a string or null' });
    }
    if (hasPinned && typeof body.isPinned !== 'boolean') {
      return res.status(400).json({ error: 'isPinned must be a boolean' });
    }

    const liveDevice =
      typeof getLiveDeviceById === 'function'
        ? getLiveDeviceById(rawDeviceId)
        : typeof getUniqueDevices === 'function'
          ? getUniqueDevices().find((d) => d && d.id === rawDeviceId) || null
          : null;

    const updates = {};
    if (hasAlias) updates.roomAlias = body.roomAlias;
    if (hasPinned) updates.isPinned = body.isPinned;
    if (liveDevice) {
      if (liveDevice.name) updates.lastKnownName = liveDevice.name;
      if (liveDevice.os) updates.os = liveDevice.os;
      if (liveDevice.ip) updates.ip = liveDevice.ip;
      updates.lastSeenAt =
        liveDevice.lastSeen || liveDevice.connectedAt || Date.now();
    }

    await stateStore.updateRoomDirectoryEntry(rawDeviceId, updates);

    const roomDirectory = broadcastAndResolveRoomDirectory();
    const entry = roomDirectory.find((d) => d.deviceId === rawDeviceId) || null;

    return res.json({
      success: true,
      entry,
      roomDirectory,
    });
  });

  // Remove a stale entry from the room directory (Strictly host-only)
  router.delete('/room-directory/:deviceId', async (req, res) => {
    const rawDeviceId = requireRoomDirectoryDeviceId(req, res);
    if (!rawDeviceId) return;

    await stateStore.removeRoomDirectoryEntry(rawDeviceId);

    const roomDirectory = broadcastAndResolveRoomDirectory();

    return res.json({
      success: true,
      removed: rawDeviceId,
      roomDirectory,
    });
  });

  return router;
}

module.exports = {
  createOfficeRouter,
  createShortcutTokenHandler,
  MAX_DEVICE_ID_LENGTH,
  MAX_DEVICE_NAME_LENGTH,
  MAX_PENDING_APPROVAL_REQUESTS,
  MAX_PENDING_APPROVAL_REQUESTS_PER_IP,
  PENDING_APPROVAL_TTL_MS,
  MAX_SSE_CLIENTS_TOTAL,
  MAX_SSE_CLIENTS_PER_IP,
  SSE_HEARTBEAT_INTERVAL_MS,
  DENIED_APPROVAL_TTL_MS,
  MAX_DENIED_APPROVAL_ENTRIES,
};
