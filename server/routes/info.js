const express = require('express');
const {
  isHostRequest,
  isHostAddress,
  isAllowedBrowserOrigin,
  isAuthorizedRequest,
  getClientDeviceId,
  extractVerifiedSession,
  extractVerifiedDeviceToken,
  generateDeviceId,
  issueDeviceToken,
  setDeviceIdentityCookie,
  isCurrentSession,
  BOOT_HOST_SECRET,
  getHostAddresses,
} = require('../middleware/auth');
const { getLocalCertInfo } = require('../security');

function createInfoRouter(options) {
  const router = express.Router();
  const {
    getNetworkIps,
    PORT,
    getHttpsPort,
    getCertInfo,
    getSanitizedHostname,
    isWindows,
    isMac,
    isLinux,
    getSanitizedDownloadsDir,
    getUniqueDevices,
    stateStore,
    getHostBattery,
  } = options;

  router.get('/info', (req, res) => {
    const net = getNetworkIps();
    const isHost = isHostRequest(req);
    const state = stateStore.getState();
    const isSecEnabled = Boolean(state.officeSecurity?.enabled);
    const isAuthed = !isSecEnabled || isHost || isAuthorizedRequest(req, state);
    const devId = getClientDeviceId(req);
    const session = extractVerifiedSession(req);
    const verifiedDevice = extractVerifiedDeviceToken(req);

    // Ensure every connecting peer receives a server-assigned, signed device identity cookie
    let assignedDeviceId = verifiedDevice?.deviceId || devId || null;
    let deviceTokenToReturn = null;
    if (!verifiedDevice) {
      assignedDeviceId = assignedDeviceId || generateDeviceId();
      const mintedToken = issueDeviceToken(assignedDeviceId);
      setDeviceIdentityCookie(res, mintedToken);
      deviceTokenToReturn = mintedToken;
    } else {
      deviceTokenToReturn = issueDeviceToken(verifiedDevice.deviceId);
    }

    const isPendingApproval = Boolean(
      isSecEnabled &&
      state.officeSecurity?.requireApproval &&
      !isHost &&
      !isAuthed && isCurrentSession(session) &&
      (state.pendingApprovalRequests || []).some(r => r.id === devId && r.sessionId === session.sessionId)
    );

    let osDisplay = 'macOS ' + require('os').release();
    if (isWindows) {
      osDisplay = 'Windows ' + (require('os').release().startsWith('10.0.2') ? '11' : '10');
    } else if (isLinux) {
      osDisplay = 'Linux ' + require('os').release();
    }

    let pendingRequests = state.pendingApprovalRequests || [];
    if (Array.isArray(pendingRequests)) {
      const hostIps = getHostAddresses();
      pendingRequests = pendingRequests.filter(r => !hostIps.has(r.ip?.toLowerCase()) && !isHostAddress(r.ip));
      state.pendingApprovalRequests = pendingRequests;
    }

    const httpsPort = typeof getHttpsPort === 'function' ? getHttpsPort() : null;
    const certInfo = httpsPort ? (typeof getCertInfo === 'function' ? getCertInfo() : getLocalCertInfo()) : null;
    const isEncrypted = Boolean(req.socket && req.socket.encrypted);
    const localPort = req.socket && req.socket.localPort ? req.socket.localPort : null;
    const activeHttpPort = (!isEncrypted && localPort) ? localPort : PORT;
    const activeHttpsPort = (isEncrypted && localPort) ? localPort : httpsPort;
    const isAllowedOrigin = isAllowedBrowserOrigin(req, {
      httpPort: activeHttpPort,
      httpsPort: activeHttpsPort,
    });
    res.json({
      primaryIp: net.primaryIp,
      allIps: net.allIps,
      port: PORT,
      httpsPort,
      tlsFingerprint: certInfo?.fingerprint256 || undefined,
      url: `http://${net.primaryIp}:${PORT}`,
      httpsUrl: httpsPort ? `https://${net.primaryIp}:${httpsPort}` : undefined,
      hostname: getSanitizedHostname(),
      platform: process.platform,
      os: osDisplay,
      isWindows,
      isMac,
      isLinux,
      isHost,
      deviceId: assignedDeviceId,
      deviceToken: isAllowedOrigin ? deviceTokenToReturn : undefined,
      hostToken: (isHost && isAllowedOrigin) ? BOOT_HOST_SECRET : undefined,
      downloadsDir: getSanitizedDownloadsDir(),
      connectedCount: getUniqueDevices().length,
      roomSettings: state.roomSettings || {
        roomName: 'AirBridge Room',
        maxParticipants: 0,
        allowUploads: true,
        allowChat: true,
        allowClipboard: true,
      },
      officeSecurity: {
        enabled: isSecEnabled,
        requiresAuth: isSecEnabled && !isAuthed,
        requireApproval: isSecEnabled && Boolean(state.officeSecurity?.requireApproval),
        isPendingApproval,
        pin: (isAuthed && isSecEnabled) ? state.officeSecurity?.pin : undefined,
      },
      approvedDevices: (isHost && isSecEnabled) ? (state.approvedDevices || []) : undefined,
      pendingApprovalRequests: (isHost && isSecEnabled) ? pendingRequests : undefined,
    });
  });

  router.get('/battery', async (req, res) => {
    const battery = await getHostBattery();
    res.json({ battery });
  });

  return router;
}

module.exports = { createInfoRouter };
