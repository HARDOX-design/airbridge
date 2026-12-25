'use strict';

const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const { resolveConfiguredPort } = require('./portConfig');

const LAUNCHD_READY_WAIT_MS = 1500;
const LAUNCHD_POLL_INTERVAL_MS = 150;

async function waitBrieflyForLaunchdReady(baseUrl, probeImpl, httpsAgent) {
  const probeOptions = httpsAgent ? { agent: httpsAgent } : undefined;
  const deadline = Date.now() + LAUNCHD_READY_WAIT_MS;
  while (Date.now() < deadline) {
    const probe = await probeImpl(
      baseUrl,
      Math.min(500, Math.max(100, deadline - Date.now())),
      probeOptions,
    );
    if (probe && probe.status === 'ready') {
      return true;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await delay(Math.min(LAUNCHD_POLL_INTERVAL_MS, remaining));
  }
  return false;
}

async function installService(options = {}) {
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const projectRoot = options.projectRoot || path.resolve(__dirname, '../..');
  const shouldInstallContextMenu = options.installContextMenu !== false;
  const shouldStartServer = options.start !== false;

  const enableAutostartFn =
    options.enableAutostartImpl || require('./autostart').enableAutostart;
  const installContextMenuFn =
    options.installContextMenuImpl ||
    require('./contextMenu').installContextMenu;

  const autostart = await enableAutostartFn({
    platform,
    homeDir: options.homeDir,
    appDataDir: options.appDataDir,
    xdgConfigHome: options.xdgConfigHome,
    projectRoot,
    nodePath: options.nodePath,
    serverPath: options.serverPath,
    linuxMethod: options.linuxMethod,
    execFileImpl: options.execFileImpl,
  });

  let contextMenu;
  if (!shouldInstallContextMenu) {
    contextMenu = {
      installed: false,
      skipped: true,
      reason: '--no-context-menu',
      platform,
      error: null,
    };
  } else {
    try {
      const result = await installContextMenuFn({
        platform,
        homeDir: options.homeDir,
        appDataDir: options.appDataDir,
        xdgConfigHome: options.xdgConfigHome,
        xdgDataHome: options.xdgDataHome,
        nodePath: options.nodePath,
        cliPath: options.cliPath,
        execFileImpl: options.execFileImpl,
      });
      contextMenu = {
        ...result,
        skipped: false,
        error: null,
      };
    } catch (err) {
      contextMenu = {
        installed: false,
        skipped: false,
        platform,
        error: err && err.message ? err.message : String(err),
      };
    }
  }

  const configuredPort =
    options.port ||
    resolveConfiguredPort({
      env,
      appDataDir: options.appDataDir,
      homeDir: options.homeDir,
      platform,
    });

  let server = null;
  if (shouldStartServer) {
    const serverControl = options.startServerImpl
      ? null
      : require('./serverControl');
    const startServerFn = options.startServerImpl || serverControl.startServer;

    if (
      !options.startServerImpl &&
      platform === 'darwin' &&
      process.platform === 'darwin'
    ) {
      const probeImpl = options.probeImpl || serverControl.probeAirBridge;
      const baseUrl = `http://127.0.0.1:${configuredPort}`;
      await waitBrieflyForLaunchdReady(baseUrl, probeImpl, options.httpsAgent);
    }

    server = await startServerFn({
      host: options.host || '127.0.0.1',
      port: options.port || configuredPort,
      portExplicit: Boolean(options.portExplicit),
      projectRoot,
      env,
      appDataDir: options.appDataDir,
      homeDir: options.homeDir,
      nodePath: options.nodePath,
      probeImpl: options.probeImpl,
      httpsAgent: options.httpsAgent,
      serverArgs: ['--hidden'],
    });
  }

  const httpPort = (server && server.httpPort) || configuredPort;
  const localUrl =
    (server && server.localUrl) || `http://localhost:${httpPort}`;
  const url = (server && server.url) || localUrl;

  return {
    action: 'install',
    platform,
    httpPort,
    localUrl,
    url,
    primaryIp: (server && server.primaryIp) || null,
    downloadsDir: (server && server.downloadsDir) || null,
    autostart,
    contextMenu,
    server,
  };
}

async function uninstallService(options = {}) {
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const projectRoot = options.projectRoot || path.resolve(__dirname, '../..');
  const shouldUninstallContextMenu = options.uninstallContextMenu !== false;
  const shouldStopServer = options.stop !== false;

  const disableAutostartFn =
    options.disableAutostartImpl || require('./autostart').disableAutostart;
  const uninstallContextMenuFn =
    options.uninstallContextMenuImpl ||
    require('./contextMenu').uninstallContextMenu;

  const autostart = await disableAutostartFn({
    platform,
    homeDir: options.homeDir,
    appDataDir: options.appDataDir,
    xdgConfigHome: options.xdgConfigHome,
    projectRoot,
    execFileImpl: options.execFileImpl,
  });

  let contextMenu;
  if (!shouldUninstallContextMenu) {
    contextMenu = {
      removed: false,
      skipped: true,
      reason: '--no-context-menu',
      platform,
      error: null,
    };
  } else {
    try {
      const result = await uninstallContextMenuFn({
        platform,
        homeDir: options.homeDir,
        appDataDir: options.appDataDir,
        xdgConfigHome: options.xdgConfigHome,
        xdgDataHome: options.xdgDataHome,
        execFileImpl: options.execFileImpl,
      });
      contextMenu = {
        ...result,
        skipped: false,
        error: null,
      };
    } catch (err) {
      contextMenu = {
        removed: false,
        skipped: false,
        platform,
        error: err && err.message ? err.message : String(err),
      };
    }
  }

  const configuredPort =
    options.port ||
    resolveConfiguredPort({
      env,
      appDataDir: options.appDataDir,
      homeDir: options.homeDir,
      platform,
    });

  let server = null;
  if (shouldStopServer) {
    const stopServerFn =
      options.stopServerImpl || require('./serverControl').stopServer;
    try {
      const result = await stopServerFn({
        host: options.host || '127.0.0.1',
        port: options.port || configuredPort,
        portExplicit: Boolean(options.portExplicit),
        env,
        appDataDir: options.appDataDir,
        homeDir: options.homeDir,
        fetchImpl: options.fetchImpl,
        probeImpl: options.probeImpl,
        httpsAgent: options.httpsAgent,
      });
      server = {
        ...result,
        error: null,
      };
    } catch (err) {
      server = {
        stopped: false,
        wasRunning: true,
        pid: null,
        httpPort: configuredPort,
        error: err && err.message ? err.message : String(err),
      };
    }
  }

  const httpPort = (server && server.httpPort) || configuredPort;

  return {
    action: 'uninstall',
    platform,
    httpPort,
    autostart,
    contextMenu,
    server,
  };
}

module.exports = {
  resolveConfiguredPort,
  installService,
  uninstallService,
};
