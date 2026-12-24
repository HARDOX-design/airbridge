'use strict';

const https = require('https');
const net = require('net');
const { normalizeNetworkSettings } = require('./networkSettings');

function probeTcpPortAvailability(port, host = '0.0.0.0') {
  return new Promise((resolve) => {
    const probeServer = net.createServer();
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    probeServer.once('error', (err) => {
      finish({ ok: false, error: err });
    });

    probeServer.listen({ port, host, exclusive: true }, () => {
      probeServer.close(() => {
        finish({ ok: true });
      });
    });
  });
}

function closeHttpServer(srv) {
  return new Promise((resolve) => {
    if (!srv || !srv.listening) {
      resolve();
      return;
    }
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const timer = setTimeout(finish, 2000);
    timer.unref?.();
    try {
      srv.close(() => {
        clearTimeout(timer);
        finish();
      });
      if (typeof srv.closeAllConnections === 'function') {
        srv.closeAllConnections();
      }
    } catch {
      clearTimeout(timer);
      finish();
    }
  });
}

function listenServer(srv, port, host = '0.0.0.0') {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      srv.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      srv.removeListener('error', onError);
      const addr = srv.address();
      const boundPort =
        addr && typeof addr === 'object' && addr.port ? addr.port : port;
      resolve(boundPort);
    };
    srv.once('error', onError);
    srv.once('listening', onListening);
    try {
      srv.listen(port, host);
    } catch (err) {
      srv.removeListener('error', onError);
      srv.removeListener('listening', onListening);
      reject(err);
    }
  });
}

function formatBindError(err, port, label = 'HTTP') {
  const code = err && err.code ? err.code : 'BIND_FAILED';
  if (code === 'EADDRINUSE') {
    return `${label} port ${port} is already in use by another application.`;
  }
  if (code === 'EACCES') {
    return `Permission denied when binding ${label} port ${port}. Choose a port between 1024 and 65535.`;
  }
  return `Failed to bind ${label} port ${port}: ${err && err.message ? err.message : String(err)}`;
}

function createServerLifecycleManager(deps) {
  const {
    app,
    server,
    getHttpsServer,
    setHttpsServer,
    getActiveHttpPort,
    setActiveHttpPort,
    getActiveHttpsPort,
    setActiveHttpsPort,
    getWrittenRuntimeTokenPort,
    setWrittenRuntimeTokenPort,
    wss,
    broadcast,
    mdnsResponder,
    setAllowedOriginPorts,
    writeHostRuntimeToken,
    removeHostRuntimeToken,
    stateStore,
    BOOT_HOST_SECRET,
    getNetworkIps,
    ensureSelfSignedCert,
    getTlsStatus,
    handleUpgradeRequest,
    onRebind,
    onStop,
    httpsModule = https,
    wsDrainDelayMs = 40,
  } = deps;

  let rebinding = false;
  let stopping = false;

  function getActiveRuntime() {
    const httpPort = Number(getActiveHttpPort()) || 5050;
    const httpsPort = getActiveHttpsPort()
      ? Number(getActiveHttpsPort())
      : null;
    return {
      httpPort,
      httpsPort,
      httpsEnabled: Boolean(httpsPort),
    };
  }

  function closeAllWebSockets(reason = 'Server restarting') {
    if (!wss || !wss.clients) return;
    for (const client of wss.clients) {
      try {
        if (typeof client.close === 'function') {
          client.close(1012, reason);
        }
      } catch {}
      try {
        if (typeof client.terminate === 'function') {
          client.terminate();
        }
      } catch {}
    }
  }

  function createConfiguredHttpsServer(creds) {
    const nextHttps = httpsModule.createServer(
      {
        ...creds,
        highWaterMark: 2 * 1024 * 1024,
        noDelay: true,
        keepAlive: true,
        keepAliveInitialDelay: 60000,
      },
      app,
    );
    nextHttps.requestTimeout = 0;
    nextHttps.headersTimeout = 0;
    nextHttps.keepAliveTimeout = 300000;
    nextHttps.maxRequestsPerSocket = 0;
    nextHttps.timeout = 0;
    if (typeof handleUpgradeRequest === 'function') {
      nextHttps.on('upgrade', handleUpgradeRequest);
    }
    return nextHttps;
  }

  function rotateRuntimeToken(oldPort, newPort) {
    if (
      oldPort &&
      oldPort !== newPort &&
      typeof removeHostRuntimeToken === 'function'
    ) {
      try {
        removeHostRuntimeToken({
          appDataDir: stateStore.appDataDir,
          port: oldPort,
          pid: process.pid,
        });
      } catch {}
    }
    if (newPort && typeof writeHostRuntimeToken === 'function') {
      try {
        writeHostRuntimeToken({
          appDataDir: stateStore.appDataDir,
          port: newPort,
          token: BOOT_HOST_SECRET,
          pid: process.pid,
        });
        if (typeof setWrittenRuntimeTokenPort === 'function') {
          setWrittenRuntimeTokenPort(newPort);
        }
      } catch {}
    }
  }

  async function bindHttpsListener(httpsPort) {
    const netInfo =
      typeof getNetworkIps === 'function'
        ? getNetworkIps()
        : { primaryIp: '127.0.0.1', allIps: [] };
    const allIpAddrs = [
      netInfo.primaryIp,
      ...(netInfo.allIps || []).map((a) => a.address),
    ].filter(Boolean);
    const creds =
      typeof ensureSelfSignedCert === 'function'
        ? ensureSelfSignedCert(allIpAddrs)
        : null;
    const tlsStatus =
      typeof getTlsStatus === 'function' ? getTlsStatus() : null;
    if (!creds) {
      console.warn(
        `[TLS] HTTPS could not start on port ${httpsPort}: ${tlsStatus?.errorCode || 'TLS_CERT_GENERATION_FAILED'} - ${tlsStatus?.errorMessage || 'Failed to initialize self-signed TLS certificate'}. Continuing on HTTP only.`,
      );
      return { httpsServer: null, httpsPort: null };
    }
    if (tlsStatus?.generator === 'in_process_fallback') {
      console.log(
        `[TLS] Using in-process Node.js fallback certificate (${tlsStatus.fallbackReason || 'openssl unavailable'})`,
      );
    }

    const nextHttps = createConfiguredHttpsServer(creds);
    const boundPort = await listenServer(nextHttps, httpsPort, '0.0.0.0');
    nextHttps.on('error', () => {
      if (rebinding || stopping) return;
      setActiveHttpsPort(null);
      setAllowedOriginPorts({
        httpPort: getActiveHttpPort(),
        httpsPort: null,
      });
    });
    return { httpsServer: nextHttps, httpsPort: boundPort };
  }

  async function checkPortsAvailable(rawSettings) {
    const target = normalizeNetworkSettings(rawSettings);
    const current = getActiveRuntime();
    const currentlyOwnedPorts = new Set([current.httpPort]);
    if (current.httpsPort) {
      currentlyOwnedPorts.add(current.httpsPort);
    }

    if (!currentlyOwnedPorts.has(target.httpPort)) {
      const httpProbe = await probeTcpPortAvailability(target.httpPort);
      if (!httpProbe.ok) {
        return {
          ok: false,
          code: httpProbe.error?.code || 'BIND_FAILED',
          port: target.httpPort,
          protocol: 'HTTP',
          error: formatBindError(httpProbe.error, target.httpPort, 'HTTP'),
        };
      }
    }

    if (target.httpsEnabled && !currentlyOwnedPorts.has(target.httpsPort)) {
      const httpsProbe = await probeTcpPortAvailability(target.httpsPort);
      if (!httpsProbe.ok) {
        return {
          ok: false,
          code: httpsProbe.error?.code || 'BIND_FAILED',
          port: target.httpsPort,
          protocol: 'HTTPS',
          error: formatBindError(httpsProbe.error, target.httpsPort, 'HTTPS'),
        };
      }
    }

    return { ok: true, target };
  }

  async function rebind(rawSettings) {
    if (rebinding || stopping) {
      return {
        ok: false,
        statusCode: 409,
        code: 'BUSY',
        error: 'Server is already restarting or stopping.',
        activeRuntime: getActiveRuntime(),
      };
    }

    const target = normalizeNetworkSettings(rawSettings);
    const previous = {
      httpPort: Number(getActiveHttpPort()) || 5050,
      httpsPort: getActiveHttpsPort() ? Number(getActiveHttpsPort()) : null,
      httpsEnabled: Boolean(getActiveHttpsPort()),
      wasHttpListening: Boolean(server && server.listening),
      tokenPort:
        typeof getWrittenRuntimeTokenPort === 'function'
          ? getWrittenRuntimeTokenPort()
          : Number(getActiveHttpPort()) || 5050,
    };

    rebinding = true;
    try {
      // Notify connected WebSocket peers before closing sockets
      if (typeof broadcast === 'function') {
        try {
          broadcast({
            type: 'server_restarting',
            httpPort: target.httpPort,
            httpsPort: target.httpsEnabled ? target.httpsPort : null,
            httpsEnabled: target.httpsEnabled,
          });
        } catch {}
      }

      if (wsDrainDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, wsDrainDelayMs));
      }

      closeAllWebSockets('Server restarting');

      // Close existing HTTPS and HTTP listeners and drain keep-alive sockets
      const currentHttps =
        typeof getHttpsServer === 'function' ? getHttpsServer() : null;
      if (currentHttps) {
        await closeHttpServer(currentHttps);
        setHttpsServer(null);
      }
      setActiveHttpsPort(null);

      await closeHttpServer(server);

      let boundHttpPort = null;
      let boundHttpsServer = null;
      let boundHttpsPort = null;

      try {
        boundHttpPort = await listenServer(server, target.httpPort, '0.0.0.0');
        setActiveHttpPort(boundHttpPort);

        if (
          target.httpsEnabled &&
          target.httpsPort > 0 &&
          target.httpsPort <= 65535
        ) {
          const httpsResult = await bindHttpsListener(target.httpsPort);
          boundHttpsServer = httpsResult.httpsServer;
          boundHttpsPort = httpsResult.httpsPort;
          setHttpsServer(boundHttpsServer);
          setActiveHttpsPort(boundHttpsPort);
        }
      } catch (bindErr) {
        const failedLabel = boundHttpPort === null ? 'HTTP' : 'HTTPS';
        const failedPort =
          boundHttpPort === null ? target.httpPort : target.httpsPort;
        const message = formatBindError(bindErr, failedPort, failedLabel);

        // Tear down any partially opened listener before rolling back
        if (boundHttpsServer) {
          await closeHttpServer(boundHttpsServer);
          setHttpsServer(null);
        }
        await closeHttpServer(server);

        // Roll back to previous ports
        let rolledBack = false;
        try {
          if (previous.wasHttpListening) {
            const restoredHttpPort = await listenServer(
              server,
              previous.httpPort,
              '0.0.0.0',
            );
            setActiveHttpPort(restoredHttpPort);
          } else {
            setActiveHttpPort(previous.httpPort);
          }

          if (previous.httpsEnabled && previous.httpsPort) {
            try {
              const restoredHttps = await bindHttpsListener(previous.httpsPort);
              setHttpsServer(restoredHttps.httpsServer);
              setActiveHttpsPort(restoredHttps.httpsPort);
            } catch {
              setHttpsServer(null);
              setActiveHttpsPort(null);
            }
          } else {
            setHttpsServer(null);
            setActiveHttpsPort(null);
          }

          setAllowedOriginPorts({
            httpPort: getActiveHttpPort(),
            httpsPort: getActiveHttpsPort(),
          });
          rotateRuntimeToken(boundHttpPort, getActiveHttpPort());
          if (mdnsResponder && typeof mdnsResponder.refresh === 'function') {
            mdnsResponder.refresh();
          }
          rolledBack = true;
        } catch {}

        return {
          ok: false,
          statusCode: bindErr?.code === 'EADDRINUSE' ? 409 : 500,
          code: bindErr?.code || 'BIND_FAILED',
          error: rolledBack
            ? `${message} Rolled back to HTTP port ${previous.httpPort}.`
            : message,
          rolledBack,
          activeRuntime: getActiveRuntime(),
        };
      }

      setAllowedOriginPorts({
        httpPort: boundHttpPort,
        httpsPort: boundHttpsPort,
      });
      rotateRuntimeToken(previous.tokenPort, boundHttpPort);

      if (mdnsResponder && typeof mdnsResponder.refresh === 'function') {
        mdnsResponder.refresh();
      }

      const nextRuntime = getActiveRuntime();
      if (typeof onRebind === 'function') {
        try {
          await Promise.resolve(onRebind(nextRuntime));
        } catch {}
      }

      return {
        ok: true,
        activeRuntime: nextRuntime,
      };
    } finally {
      rebinding = false;
    }
  }

  async function stop() {
    if (stopping) {
      return { ok: true, alreadyStopping: true };
    }
    stopping = true;

    try {
      if (typeof broadcast === 'function') {
        try {
          broadcast({
            type: 'server_stopping',
            reason: 'host_request',
          });
        } catch {}
      }

      if (wsDrainDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, wsDrainDelayMs));
      }

      closeAllWebSockets('Server stopping');

      if (mdnsResponder && typeof mdnsResponder.stop === 'function') {
        await Promise.resolve(mdnsResponder.stop()).catch(() => {});
      }

      const currentHttps =
        typeof getHttpsServer === 'function' ? getHttpsServer() : null;
      if (currentHttps) {
        await closeHttpServer(currentHttps);
        setHttpsServer(null);
      }
      setActiveHttpsPort(null);

      const tokenPort =
        typeof getWrittenRuntimeTokenPort === 'function'
          ? getWrittenRuntimeTokenPort()
          : getActiveHttpPort();

      await closeHttpServer(server);

      if (tokenPort && typeof removeHostRuntimeToken === 'function') {
        try {
          removeHostRuntimeToken({
            appDataDir: stateStore.appDataDir,
            port: tokenPort,
            pid: process.pid,
          });
          if (typeof setWrittenRuntimeTokenPort === 'function') {
            setWrittenRuntimeTokenPort(null);
          }
        } catch {}
      }

      if (stateStore && typeof stateStore.flush === 'function') {
        await Promise.resolve(stateStore.flush()).catch(() => {});
      }

      if (typeof onStop === 'function') {
        await Promise.resolve(onStop());
      }

      return { ok: true, stopped: true };
    } finally {
      stopping = false;
    }
  }

  return {
    isRebinding: () => rebinding,
    isStopping: () => stopping,
    getActiveRuntime,
    checkPortsAvailable,
    rebind,
    stop,
  };
}

module.exports = {
  createServerLifecycleManager,
};
