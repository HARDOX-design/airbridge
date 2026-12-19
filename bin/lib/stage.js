'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { isLoopbackHost } = require('./serverControl');

const HEX_TOKEN_RE = /^[0-9a-f]{32,128}$/i;

function resolveLoopbackStageUrl(baseUrl) {
  let parsed;
  try {
    parsed = new URL(String(baseUrl || ''));
  } catch {
    throw new Error('Local staging is restricted to loopback server addresses.');
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !isLoopbackHost(parsed.hostname)) {
    throw new Error('Local staging is restricted to loopback server addresses.');
  }
  return `${parsed.origin}/api/host/stage`;
}

function getAppDataDir(env = process.env, platform = process.platform, homeDir = os.homedir()) {
  if (env && env.AIRBRIDGE_DATA_DIR) {
    return path.resolve(env.AIRBRIDGE_DATA_DIR);
  }
  if (platform === 'darwin') {
    return path.join(homeDir, 'Library', 'Application Support', 'AirBridge');
  }
  if (platform === 'win32') {
    const appData = (env && env.APPDATA) || path.join(homeDir, 'AppData', 'Roaming');
    return path.join(appData, 'AirBridge');
  }
  const xdgConfig = (env && env.XDG_CONFIG_HOME) || path.join(homeDir, '.config');
  return path.join(xdgConfig, 'airbridge');
}

function readHostRuntimeToken(port, env = process.env, options = {}) {
  const portNum = Number(port);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    return null;
  }

  const appDataDir = options.appDataDir || getAppDataDir(env, options.platform, options.homeDir);
  const resolvedDir = path.resolve(appDataDir);
  const tokenPath = path.resolve(resolvedDir, `host-token-${portNum}.json`);
  if (!tokenPath.startsWith(resolvedDir + path.sep)) {
    return null;
  }

  let fd = null;
  try {
    fd = fs.openSync(tokenPath, 'r');
    const raw = fs.readFileSync(fd, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.token === 'string' && HEX_TOKEN_RE.test(parsed.token)) {
      return parsed.token;
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

async function stageLocalPaths(options) {
  const {
    baseUrl,
    paths,
    hostToken,
    recipients = [],
    sender = os.hostname(),
    fetchImpl = fetch,
  } = options;

  if (!Array.isArray(paths) || paths.length === 0) {
    throw new Error('At least one file or folder path is required.');
  }
  if (typeof hostToken !== 'string' || !HEX_TOKEN_RE.test(hostToken)) {
    throw new Error('Host runtime token is required for local staging.');
  }
  const stageUrl = resolveLoopbackStageUrl(baseUrl);

  const body = {
    paths,
    sender: sender || os.hostname(),
  };
  if (Array.isArray(recipients) && recipients.length > 0) {
    body.recipients = recipients;
  }

  const response = await fetchImpl(stageUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-AirBridge-Host-Token': hostToken,
    },
    body: JSON.stringify(body),
  });

  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }

  if (!response.ok) {
    const reason = (payload && payload.error) || `Local staging failed with HTTP ${response.status}`;
    const err = new Error(reason);
    err.statusCode = response.status;
    throw err;
  }

  return payload;
}

module.exports = {
  getAppDataDir,
  readHostRuntimeToken,
  stageLocalPaths,
};
