const express = require('express');
const {
  isHostRequest,
  recordSecurityEvent,
  getNormalizedRemoteAddress,
} = require('../middleware/auth');
const {
  normalizeNetworkSettings,
  validateNetworkSettingsPayload,
  isRestartRequired,
} = require('../lib/networkSettings');

function createNetworkSettingsRouter(options) {
  const router = express.Router();
  const { stateStore, getNetworkIps, getHttpPort, getHttpsPort, broadcast } =
    options;

  function getActiveRuntime(req) {
    const configuredHttpPort =
      typeof getHttpPort === 'function' ? getHttpPort() : 5050;
    const configuredHttpsPort =
      typeof getHttpsPort === 'function' ? getHttpsPort() : null;
    const isEncrypted = Boolean(req?.socket?.encrypted);
    const localPort = req?.socket?.localPort || null;
    const httpPort = !isEncrypted && localPort ? localPort : configuredHttpPort;
    const httpsPort =
      isEncrypted && localPort ? localPort : configuredHttpsPort;
    return {
      httpPort: Number(httpPort) || 5050,
      httpsPort: httpsPort ? Number(httpsPort) : null,
      httpsEnabled: Boolean(httpsPort),
    };
  }

  function buildPayload(req, settings, net) {
    const activeRuntime = getActiveRuntime(req);
    const restartRequired = isRestartRequired(settings, activeRuntime);
    return {
      networkSettings: settings,
      activeRuntime,
      restartRequired,
      preview: {
        primaryIp: net.primaryIp,
        allIps: net.allIps,
        allIgnored: Boolean(net.allIgnored),
      },
    };
  }

  router.get('/network-settings', (req, res) => {
    if (!isHostRequest(req, true)) {
      return res
        .status(403)
        .json({ error: 'Only the host machine can view network settings' });
    }

    const state = stateStore.getState();
    const settings = normalizeNetworkSettings(state.networkSettings);
    const net = getNetworkIps();
    res.json(buildPayload(req, settings, net));
  });

  router.post('/network-settings', async (req, res) => {
    if (!isHostRequest(req, true)) {
      return res
        .status(403)
        .json({ error: 'Only the host machine can modify network settings' });
    }

    const state = stateStore.getState();
    const current = normalizeNetworkSettings(state.networkSettings);
    const validation = validateNetworkSettingsPayload(req.body, current);
    if (!validation.ok) {
      return res.status(400).json({ error: validation.error });
    }

    state.networkSettings = validation.settings;
    await stateStore.save();

    const net = getNetworkIps();
    const activeRuntime = getActiveRuntime(req);

    recordSecurityEvent('network_settings_updated', {
      ip: getNormalizedRemoteAddress(req),
      detail: `HTTP ${validation.settings.httpPort}, HTTPS ${validation.settings.httpsEnabled ? validation.settings.httpsPort : 'disabled'}, filter ${validation.settings.interfaceFilterMode}`,
    });

    if (typeof broadcast === 'function') {
      broadcast({
        type: 'network_settings_updated',
        primaryIp: net.primaryIp,
        allIps: net.allIps,
        url: `http://${net.primaryIp}:${activeRuntime.httpPort}`,
        httpsUrl: activeRuntime.httpsPort
          ? `https://${net.primaryIp}:${activeRuntime.httpsPort}`
          : undefined,
      });
    }

    res.json({
      success: true,
      ...buildPayload(req, validation.settings, net),
    });
  });

  return router;
}

module.exports = {
  createNetworkSettingsRouter,
};
