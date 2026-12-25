'use strict';

const http = require('http');
const https = require('https');
const net = require('net');
const { normalizeNetworkSettings } = require('./networkSettings');

const WS_CLOSE_SERVER_RESTARTING = 4005;
const WS_CLOSE_SERVER_STOPPING = 4006;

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
    getHttpServer,
    setHttpServer,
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
    ensureSelfSignedCertAsync,
    getTlsStatus,
    handleUpgradeRequest,
    onRebind,
    onStop,
    httpModule = http,
    httpsModule = https,
    wsDrainDelayMs = 40,
  } = deps;

  let rebinding = false;
  let stopping = false;
  let internalHttpServer = server;

  function getActiveHttpServer() {
    if (typeof getHttpServer === 'function') {
      return getHttpServer();
    }
    return internalHttpServer;
  }

  function setActiveHttpServer(next) {
    internalHttpServer = next;
    if (typeof setHttpServer === 'function') {
      setHttpServer(next);
    }
  }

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

  async function closeAllWebSockets(
    code = WS_CLOSE_SERVER_RESTARTING,
    reason = 'Server restarting',
    targetClients = null,
  ) {
    const clients = targetClients || (wss && wss.clients ? wss.clients : null);
    if (!clients) return;
    const clientList = Array.from(clients);
    if (clientList.length === 0) return;

    for (const client of clientList) {
      try {
        if (typeof client.close === 'function') {
          client.close(code, reason);
        }
      } catch {}
    }

    if (wsDrainDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, wsDrainDelayMs));
    }

    for (const client of clientList) {
      try {
        if (typeof client.terminate === 'function' && client.readyState !== 3) {
          client.terminate();
        }
      } catch {}
    }
  }

  function createConfiguredHttpServer() {
    const nextHttp = httpModule.createServer(
      {
        highWaterMark: 2 * 1024 * 1024,
        noDelay: true,
        keepAlive: true,
        keepAliveInitialDelay: 60000,
      },
      app,
    );
    nextHttp.requestTimeout = 0;
    nextHttp.headersTimeout = 0;
    nextHttp.keepAliveTimeout = 300000;
    nextHttp.maxRequestsPerSocket = 0;
    nextHttp.timeout = 0;
    if (typeof handleUpgradeRequest === 'function') {
      nextHttp.on('upgrade', handleUpgradeRequest);
    }
    return nextHttp;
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
      typeof ensureSelfSignedCertAsync === 'function'
        ? await ensureSelfSignedCertAsync(allIpAddrs)
        : typeof ensureSelfSignedCert === 'function'
          ? await Promise.resolve(ensureSelfSignedCert(allIpAddrs))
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

  function canStageRebind(rawSettings) {
    const target = normalizeNetworkSettings(rawSettings);
    const activeHttpServer = getActiveHttpServer();
    const activeHttpsServer =
      typeof getHttpsServer === 'function' ? getHttpsServer() : null;
    const wasHttpListening = Boolean(
      activeHttpServer && activeHttpServer.listening,
    );
    const wasHttpsListening = Boolean(
      activeHttpsServer && activeHttpsServer.listening,
    );

    if (!wasHttpListening && !wasHttpsListening) {
      return false;
    }

    const current = getActiveRuntime();
    const currentlyOwnedPorts = new Set();
    if (wasHttpListening && current.httpPort) {
      currentlyOwnedPorts.add(current.httpPort);
    }
    if (wasHttpsListening && current.httpsPort) {
      currentlyOwnedPorts.add(current.httpsPort);
    }

    if (currentlyOwnedPorts.has(target.httpPort)) {
      return false;
    }
    if (
      target.httpsEnabled &&
      target.httpsPort &&
      currentlyOwnedPorts.has(target.httpsPort)
    ) {
      return false;
    }
    return true;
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

  async function rebind(rawSettings, options = {}) {
    if (rebinding || stopping) {
      return {
        ok: false,
        statusCode: 409,
        code: 'BUSY',
        error: 'Server is already restarting or stopping.',
        activeRuntime: getActiveRuntime(),
      };
    }

    const deferTeardown = Boolean(options && options.deferTeardown);
    const target = normalizeNetworkSettings(rawSettings);
    const currentHttpServer = getActiveHttpServer();
    const currentHttpsServer =
      typeof getHttpsServer === 'function' ? getHttpsServer() : null;
    const previous = {
      httpPort: Number(getActiveHttpPort()) || 5050,
      httpsPort: getActiveHttpsPort() ? Number(getActiveHttpsPort()) : null,
      httpsEnabled: Boolean(getActiveHttpsPort()),
      wasHttpListening: Boolean(
        currentHttpServer && currentHttpServer.listening,
      ),
      tokenPort:
        typeof getWrittenRuntimeTokenPort === 'function'
          ? getWrittenRuntimeTokenPort()
          : Number(getActiveHttpPort()) || 5050,
    };

    const useStagedBind = canStageRebind(target);
    rebinding = true;

    if (useStagedBind) {
      let nextHttpServer = null;
      let boundHttpPort = null;
      let boundHttpsServer = null;
      let boundHttpsPort = null;

      try {
        nextHttpServer = createConfiguredHttpServer();
        boundHttpPort = await listenServer(
          nextHttpServer,
          target.httpPort,
          '0.0.0.0',
        );
        nextHttpServer.on('error', () => {
          if (rebinding || stopping) return;
        });

        if (
          target.httpsEnabled &&
          target.httpsPort > 0 &&
          target.httpsPort <= 65535
        ) {
          const httpsResult = await bindHttpsListener(target.httpsPort);
          boundHttpsServer = httpsResult.httpsServer;
          boundHttpsPort = httpsResult.httpsPort;
        }
      } catch (bindErr) {
        const failedLabel = boundHttpPort === null ? 'HTTP' : 'HTTPS';
        const failedPort =
          boundHttpPort === null ? target.httpPort : target.httpsPort;
        const message = formatBindError(bindErr, failedPort, failedLabel);

        // Clean up any temporary listeners so no leaked ports remain open
        if (boundHttpsServer) {
          await closeHttpServer(boundHttpsServer);
        }
        if (nextHttpServer) {
          await closeHttpServer(nextHttpServer);
        }

        rebinding = false;
        return {
          ok: false,
          staged: true,
          statusCode: bindErr?.code === 'EADDRINUSE' ? 409 : 500,
          code: bindErr?.code || 'BIND_FAILED',
          error: message,
          rolledBack: true,
          activeRuntime: getActiveRuntime(),
        };
      }

      // Snapshot clients connected to the old listeners before committing new ones
      const oldClients = new Set(wss && wss.clients ? wss.clients : []);

      // Commit active runtime metadata so the new listener is authoritative
      setActiveHttpServer(nextHttpServer);
      setActiveHttpPort(boundHttpPort);
      setHttpsServer(boundHttpsServer);
      setActiveHttpsPort(boundHttpsPort);
      setAllowedOriginPorts({
        httpPort: boundHttpPort,
        httpsPort: boundHttpsPort,
      });
      rotateRuntimeToken(previous.tokenPort, boundHttpPort);

      if (mdnsResponder && typeof mdnsResponder.refresh === 'function') {
        mdnsResponder.refresh();
      }

      const confirmedRuntime = getActiveRuntime();
      if (typeof onRebind === 'function') {
        try {
          await Promise.resolve(onRebind(confirmedRuntime));
        } catch {}
      }
      let teardownPromise = null;
      let safetyTimer = null;

      const teardown = () => {
        if (teardownPromise) return teardownPromise;
        if (safetyTimer) {
          clearTimeout(safetyTimer);
          safetyTimer = null;
        }
        teardownPromise = (async () => {
          try {
            if (typeof broadcast === 'function') {
              try {
                broadcast({
                  type: 'server_restarting',
                  httpPort: confirmedRuntime.httpPort,
                  httpsPort: confirmedRuntime.httpsPort,
                  httpsEnabled: confirmedRuntime.httpsEnabled,
                });
              } catch {}
            }

            if (wsDrainDelayMs > 0) {
              await new Promise((resolve) =>
                setTimeout(resolve, wsDrainDelayMs),
              );
            }

            await closeAllWebSockets(
              WS_CLOSE_SERVER_RESTARTING,
              'Server restarting',
              oldClients,
            );

            if (currentHttpsServer) {
              await closeHttpServer(currentHttpsServer);
            }
            if (currentHttpServer) {
              await closeHttpServer(currentHttpServer);
            }
          } finally {
            rebinding = false;
          }
        })();
        return teardownPromise;
      };

      if (deferTeardown) {
        safetyTimer = setTimeout(() => {
          void teardown();
        }, 5000);
        safetyTimer.unref?.();

        return {
          ok: true,
          staged: true,
          bound: true,
          activeRuntime: confirmedRuntime,
          teardown,
        };
      }

      await teardown();
      return {
        ok: true,
        staged: true,
        bound: true,
        activeRuntime: confirmedRuntime,
      };
    }

    // Close-then-bind fallback for transitions that reuse an unchanged port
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

      await closeAllWebSockets(WS_CLOSE_SERVER_RESTARTING, 'Server restarting');

      // Close existing HTTPS and HTTP listeners and drain keep-alive sockets
      if (currentHttpsServer) {
        await closeHttpServer(currentHttpsServer);
        setHttpsServer(null);
      }
      setActiveHttpsPort(null);

      await closeHttpServer(currentHttpServer);

      let boundHttpPort = null;
      let boundHttpsServer = null;
      let boundHttpsPort = null;

      try {
        boundHttpPort = await listenServer(
          currentHttpServer,
          target.httpPort,
          '0.0.0.0',
        );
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
        await closeHttpServer(currentHttpServer);

        // Roll back to previous ports
        let rolledBack = false;
        try {
          if (previous.wasHttpListening) {
            const restoredHttpPort = await listenServer(
              currentHttpServer,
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
          staged: false,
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
        staged: false,
        bound: true,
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
    if (rebinding) {
      return {
        ok: false,
        statusCode: 409,
        code: 'BUSY',
        error: 'Server is currently restarting.',
        activeRuntime: getActiveRuntime(),
      };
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

      await closeAllWebSockets(WS_CLOSE_SERVER_STOPPING, 'Server stopping');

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

      await closeHttpServer(getActiveHttpServer());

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
    getHttpServer: getActiveHttpServer,
    getActiveRuntime,
    canStageRebind,
    checkPortsAvailable,
    rebind,
    stop,
  };
}

module.exports = {
  WS_CLOSE_SERVER_RESTARTING,
  WS_CLOSE_SERVER_STOPPING,
  createServerLifecycleManager,
};
