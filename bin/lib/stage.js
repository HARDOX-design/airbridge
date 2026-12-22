'use strict';

const fs = require('node:fs');
const os = require('node:os');

const { getAppDataDir } = require('../../server/lib/stateStore');
const {
  getHostTokenFilePath,
} = require('../../server/security/hostRuntimeToken');
const { isLoopbackHost } = require('./serverControl');

const HEX_TOKEN_RE = /^[0-9a-f]{32,128}$/i;

function resolveLoopbackStageUrl(baseUrl) {
  let parsed;
  try {
    parsed = new URL(String(baseUrl || ''));
  } catch {
    throw new Error(
      'Local staging is restricted to loopback server addresses.',
    );
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    !isLoopbackHost(parsed.hostname)
  ) {
    throw new Error(
      'Local staging is restricted to loopback server addresses.',
    );
  }
  return `${parsed.origin}/api/host/stage`;
}

function readHostRuntimeToken(port, env = process.env, options = {}) {
  const appDataDir =
    options.appDataDir || getAppDataDir(env, options.platform, options.homeDir);
  const tokenPath = getHostTokenFilePath(appDataDir, port);
  if (!tokenPath) {
    return null;
  }

  let fd = null;
  try {
    fd = fs.openSync(tokenPath, 'r');
    const raw = fs.readFileSync(fd, 'utf8');
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed.token === 'string' &&
      HEX_TOKEN_RE.test(parsed.token)
    ) {
      return parsed.token;
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

async function stageLocalPaths(options) {
  const {
    baseUrl,
    paths,
    hostToken,
    recipients = [],
    excludePatterns = [],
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
  const hasExcludes =
    Array.isArray(excludePatterns) && excludePatterns.length > 0;

  const body = {
    paths,
    sender: sender || os.hostname(),
  };
  if (Array.isArray(recipients) && recipients.length > 0) {
    body.recipients = recipients;
  }
  if (hasExcludes) {
    body.excludePatterns = excludePatterns;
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
    const reason =
      (payload && payload.error) ||
      `Local staging failed with HTTP ${response.status}`;
    const err = new Error(reason);
    err.statusCode = response.status;
    if (
      hasExcludes &&
      (response.status === 400 ||
        response.status === 404 ||
        response.status === 405 ||
        response.status === 422 ||
        response.status === 501) &&
      !/no transferable files/i.test(reason) &&
      !/path not found/i.test(reason) &&
      !/too many paths/i.test(reason)
    ) {
      err.excludeUnsupported = true;
    }
    throw err;
  }

  if (hasExcludes && !(payload && payload.excludePatternsApplied === true)) {
    const err = new Error(
      'Server did not acknowledge excludePatterns during local staging.',
    );
    err.statusCode = response.status;
    err.excludeUnsupported = true;
    throw err;
  }

  return payload;
}

module.exports = {
  getAppDataDir,
  readHostRuntimeToken,
  stageLocalPaths,
};
