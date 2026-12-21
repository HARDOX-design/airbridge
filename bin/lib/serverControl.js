'use strict';

const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

const MAX_INFO_BYTES = 1024 * 1024;
const DEFAULT_STARTUP_TIMEOUT_MS = 15000;
const PROBE_INTERVAL_MS = 200;

function isLoopbackHost(host) {
  if (!host || typeof host !== 'string') return false;
  const normalized = host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  return (
    normalized === '127.0.0.1' ||
    normalized === 'localhost' ||
    normalized === '::1'
  );
}

function isAirBridgeInfo(info) {
  return Boolean(
    info &&
    typeof info === 'object' &&
    typeof info.hostname === 'string' &&
    info.hostname.length > 0 &&
    typeof info.primaryIp === 'string' &&
    Array.isArray(info.allIps) &&
    ['darwin', 'linux', 'win32'].includes(info.platform) &&
    info.officeSecurity &&
    typeof info.officeSecurity.enabled === 'boolean' &&
    info.roomSettings &&
    typeof info.roomSettings.roomName === 'string',
  );
}

function probeAirBridge(baseUrl, timeoutMs = 1000) {
  return new Promise((resolve) => {
    let urlObj;
    try {
      urlObj = new URL('/api/info', baseUrl);
    } catch {
      resolve({ status: 'error', error: `Invalid server URL: ${baseUrl}` });
      return;
    }

    const client = urlObj.protocol === 'https:' ? https : http;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const request = client.get(
      {
        protocol: urlObj.protocol,
        hostname: urlObj.hostname,
        port: urlObj.port || (urlObj.protocol === 'https:' ? 443 : 80),
        path: urlObj.pathname,
        agent: false,
        headers: { Accept: 'application/json' },
      },
      (response) => {
        const chunks = [];
        let total = 0;

        response.on('data', (chunk) => {
          total += chunk.length;
          if (total > MAX_INFO_BYTES) {
            finish({ status: 'occupied' });
            response.destroy();
            return;
          }
          chunks.push(chunk);
        });

        response.on('end', () => {
          try {
            const info = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (response.statusCode === 200 && isAirBridgeInfo(info)) {
              finish({ status: 'ready', info });
            } else {
              finish({ status: 'occupied' });
            }
          } catch {
            finish({ status: 'occupied' });
          }
        });

        response.on('error', () => finish({ status: 'occupied' }));
        response.on('close', () => {
          if (!response.complete) finish({ status: 'occupied' });
        });
      },
    );

    const timer = setTimeout(
      () => {
        finish({ status: 'occupied' });
        request.destroy();
      },
      Math.max(100, timeoutMs),
    );

    request.on('error', (err) => {
      if (err && (err.code === 'ECONNREFUSED' || err.code === 'EHOSTUNREACH')) {
        finish({ status: 'absent', error: err });
      } else {
        finish({ status: 'occupied', error: err });
      }
    });
  });
}

async function ensureServerRunning(options) {
  const {
    baseUrl,
    host,
    port,
    autoStart = true,
    projectRoot = path.resolve(__dirname, '../..'),
    nodePath = process.execPath,
    timeoutMs = DEFAULT_STARTUP_TIMEOUT_MS,
    env = process.env,
  } = options;

  const initial = await probeAirBridge(baseUrl, 1000);
  if (initial.status === 'ready') {
    return { started: false, info: initial.info };
  }

  if (initial.status === 'occupied') {
    throw new Error(
      `Port ${port} at ${baseUrl} is already in use by another app or an unresponsive service.`,
    );
  }

  if (!autoStart || !isLoopbackHost(host)) {
    throw new Error(
      `AirBridge server is not reachable at ${baseUrl}. Start AirBridge or omit --no-autostart for local loopback hosts.`,
    );
  }

  const serverEntry = path.join(projectRoot, 'server', 'index.js');
  if (!fs.existsSync(serverEntry)) {
    throw new Error(
      `Unable to locate AirBridge server entrypoint at ${serverEntry}`,
    );
  }

  let spawnError = null;
  let exitedEarly = null;

  const child = spawn(nodePath, [serverEntry], {
    cwd: projectRoot,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: {
      ...env,
      PORT: String(port),
      AUTO_OPEN: 'false',
    },
  });

  child.on('error', (err) => {
    spawnError = err;
  });
  child.on('exit', (code, signal) => {
    exitedEarly = { code, signal };
  });
  child.unref();

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (spawnError) {
      throw new Error(
        `Failed to start AirBridge server: ${spawnError.message}`,
      );
    }
    if (exitedEarly) {
      throw new Error(
        `AirBridge server exited before becoming ready (code=${exitedEarly.code}, signal=${exitedEarly.signal}).`,
      );
    }

    const probe = await probeAirBridge(
      baseUrl,
      Math.min(1000, Math.max(100, deadline - Date.now())),
    );
    if (probe.status === 'ready') {
      return { started: true, pid: child.pid || null, info: probe.info };
    }
    if (probe.status === 'occupied') {
      throw new Error(
        `Port ${port} at ${baseUrl} became occupied by another app or an unresponsive service.`,
      );
    }

    await delay(
      Math.min(PROBE_INTERVAL_MS, Math.max(1, deadline - Date.now())),
    );
  }

  throw new Error(
    `AirBridge server did not become ready at ${baseUrl} within ${Math.round(timeoutMs / 1000)}s.`,
  );
}

module.exports = {
  isLoopbackHost,
  isAirBridgeInfo,
  probeAirBridge,
  ensureServerRunning,
};
