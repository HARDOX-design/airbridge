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
const defaultAutostart = require('../../bin/lib/autostart');

function createNetworkSettingsRouter(options) {
  const router = express.Router();
  const {
    stateStore,
    getNetworkIps,
    getHttpPort,
    getHttpsPort,
    broadcast,
    serverLifecycle,
    bandwidthLimiter = null,
    autostart = defaultAutostart,
    onAutostartUpdated = null,
  } = options;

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

    if (bandwidthLimiter && typeof bandwidthLimiter.setRate === 'function') {
      bandwidthLimiter.setRate(
        validation.settings.transferRateLimitBytesPerSec,
      );
    }

    const net = getNetworkIps();
    const activeRuntime = getActiveRuntime(req);
    const rateDetail =
      validation.settings.transferRateLimitBytesPerSec > 0
        ? `${validation.settings.transferRateLimitBytesPerSec} B/s`
        : 'unlimited';

    recordSecurityEvent('network_settings_updated', {
      ip: getNormalizedRemoteAddress(req),
      detail: `HTTP ${validation.settings.httpPort}, HTTPS ${validation.settings.httpsEnabled ? validation.settings.httpsPort : 'disabled'}, filter ${validation.settings.interfaceFilterMode}, speed ${rateDetail}`,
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

  router.post('/network-settings/restart', async (req, res) => {
    if (!isHostRequest(req, true)) {
      return res
        .status(403)
        .json({ error: 'Only the host machine can restart the server' });
    }

    if (!serverLifecycle || typeof serverLifecycle.rebind !== 'function') {
      return res
        .status(503)
        .json({ error: 'Server lifecycle manager is unavailable' });
    }

    if (serverLifecycle.isRebinding() || serverLifecycle.isStopping()) {
      return res.status(409).json({
        error: 'Server is already restarting or stopping',
        activeRuntime: getActiveRuntime(req),
      });
    }

    const state = stateStore.getState();
    const settings = normalizeNetworkSettings(state.networkSettings);
    const activeRuntime = getActiveRuntime(req);
    const net = getNetworkIps();
    const remoteIp = getNormalizedRemoteAddress(req);

    const canStage =
      typeof serverLifecycle.canStageRebind === 'function' &&
      serverLifecycle.canStageRebind(settings);

    if (canStage) {
      const result = await serverLifecycle.rebind(settings, {
        deferTeardown: true,
      });

      if (!result || !result.ok) {
        const statusCode =
          result?.statusCode || (result?.code === 'EADDRINUSE' ? 409 : 500);
        recordSecurityEvent('server_restart_failed', {
          ip: remoteIp,
          detail: `${result?.code || 'BIND_FAILED'}: ${result?.error || 'Failed to bind updated ports'}`,
        });
        return res.status(statusCode).json({
          error: result?.error || 'Failed to restart server on updated ports',
          code: result?.code || 'BIND_FAILED',
          rolledBack: Boolean(result?.rolledBack),
          activeRuntime: result?.activeRuntime || activeRuntime,
        });
      }

      const confirmedRuntime = result.activeRuntime || {
        httpPort: settings.httpPort,
        httpsPort: settings.httpsEnabled ? settings.httpsPort : null,
        httpsEnabled: settings.httpsEnabled,
      };
      const redirectUrl = `http://localhost:${confirmedRuntime.httpPort}`;
      const primaryUrl = `http://${net.primaryIp}:${confirmedRuntime.httpPort}`;
      const httpsRedirectUrl = confirmedRuntime.httpsEnabled
        ? `https://localhost:${confirmedRuntime.httpsPort}`
        : null;

      recordSecurityEvent('server_restarted', {
        ip: remoteIp,
        detail: `Rebound from HTTP ${activeRuntime.httpPort} to HTTP ${confirmedRuntime.httpPort}${confirmedRuntime.httpsEnabled ? ` / HTTPS ${confirmedRuntime.httpsPort}` : ' (HTTPS off)'}`,
      });

      if (typeof result.teardown === 'function') {
        let teardownScheduled = false;
        const scheduleTeardown = () => {
          if (teardownScheduled) return;
          teardownScheduled = true;
          const timer = setTimeout(() => {
            Promise.resolve(result.teardown()).catch(() => {});
          }, 25);
          timer.unref?.();
        };
        res.once('finish', scheduleTeardown);
        res.once('close', scheduleTeardown);
      }

      return res.json({
        success: true,
        restarting: true,
        staged: true,
        bound: true,
        activeRuntime: confirmedRuntime,
        targetRuntime: confirmedRuntime,
        redirectUrl,
        primaryUrl,
        httpsRedirectUrl,
      });
    }

    if (typeof serverLifecycle.checkPortsAvailable === 'function') {
      const check = await serverLifecycle.checkPortsAvailable(settings);
      if (!check.ok) {
        recordSecurityEvent('server_restart_failed', {
          ip: remoteIp,
          detail: `${check.code || 'BIND_FAILED'} on ${check.protocol || 'HTTP'} port ${check.port}: ${check.error}`,
        });
        return res.status(check.code === 'EADDRINUSE' ? 409 : 500).json({
          error: check.error,
          code: check.code || 'BIND_FAILED',
          rolledBack: true,
          activeRuntime,
        });
      }
    }

    const targetRuntime = {
      httpPort: settings.httpPort,
      httpsPort: settings.httpsEnabled ? settings.httpsPort : null,
      httpsEnabled: settings.httpsEnabled,
    };
    const redirectUrl = `http://localhost:${settings.httpPort}`;
    const primaryUrl = `http://${net.primaryIp}:${settings.httpPort}`;
    const httpsRedirectUrl = settings.httpsEnabled
      ? `https://localhost:${settings.httpsPort}`
      : null;

    recordSecurityEvent('server_restarted', {
      ip: remoteIp,
      detail: `Rebinding from HTTP ${activeRuntime.httpPort} to HTTP ${settings.httpPort}${settings.httpsEnabled ? ` / HTTPS ${settings.httpsPort}` : ' (HTTPS off)'}`,
    });

    res.once('finish', () => {
      const timer = setTimeout(() => {
        Promise.resolve(serverLifecycle.rebind(settings)).catch(() => {});
      }, 25);
      timer.unref?.();
    });

    return res.json({
      success: true,
      restarting: true,
      staged: false,
      bound: false,
      activeRuntime,
      targetRuntime,
      redirectUrl,
      primaryUrl,
      httpsRedirectUrl,
    });
  });

  router.post('/network-settings/stop', (req, res) => {
    if (!isHostRequest(req, true)) {
      return res
        .status(403)
        .json({ error: 'Only the host machine can stop the server' });
    }

    if (!serverLifecycle || typeof serverLifecycle.stop !== 'function') {
      return res
        .status(503)
        .json({ error: 'Server lifecycle manager is unavailable' });
    }

    if (
      (typeof serverLifecycle.isRebinding === 'function' &&
        serverLifecycle.isRebinding()) ||
      (typeof serverLifecycle.isStopping === 'function' &&
        serverLifecycle.isStopping())
    ) {
      return res.status(409).json({
        error: 'Server is already restarting or stopping',
        activeRuntime: getActiveRuntime(req),
      });
    }

    const activeRuntime = getActiveRuntime(req);
    recordSecurityEvent('server_stopped', {
      ip: getNormalizedRemoteAddress(req),
      detail: `Host requested server stop on HTTP ${activeRuntime.httpPort}`,
    });

    res.once('finish', () => {
      const timer = setTimeout(() => {
        Promise.resolve(serverLifecycle.stop()).catch(() => {});
      }, 25);
      timer.unref?.();
    });

    return res.json({
      success: true,
      stopping: true,
      activeRuntime,
    });
  });

  router.get('/network-settings/autostart', async (req, res) => {
    if (!isHostRequest(req, true)) {
      return res
        .status(403)
        .json({ error: 'Only the host machine can view auto-start settings' });
    }

    try {
      const status = await autostart.getAutostartStatus();
      return res.json(status);
    } catch (err) {
      return res.status(500).json({
        error:
          err && err.message
            ? err.message
            : 'Failed to check auto-start status',
      });
    }
  });

  router.post('/network-settings/autostart', async (req, res) => {
    if (!isHostRequest(req, true)) {
      return res.status(403).json({
        error: 'Only the host machine can modify auto-start settings',
      });
    }

    if (typeof req.body?.enabled !== 'boolean') {
      return res
        .status(400)
        .json({ error: 'Request body must include a boolean "enabled" field' });
    }

    const enable = req.body.enabled;
    try {
      const result = enable
        ? await autostart.enableAutostart()
        : await autostart.disableAutostart();

      recordSecurityEvent('autostart_updated', {
        ip: getNormalizedRemoteAddress(req),
        detail: `${enable ? 'Enabled' : 'Disabled'} launch at startup (${result.platform}/${result.method})`,
      });

      try {
        onAutostartUpdated?.(Boolean(result.enabled));
      } catch {}

      return res.json({
        success: true,
        ...result,
      });
    } catch (err) {
      return res.status(500).json({
        error:
          err && err.message
            ? err.message
            : 'Failed to update auto-start setting',
      });
    }
  });

  return router;
}

module.exports = {
  createNetworkSettingsRouter,
};
