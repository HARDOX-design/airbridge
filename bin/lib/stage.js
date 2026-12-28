'use strict';

const os = require('node:os');

const { getAppDataDir } = require('../../server/lib/stateStore');
const {
  getHostTokenFilePath,
  isValidHostRuntimeToken,
  readHostRuntimeTokenRecord,
} = require('../../server/security/hostRuntimeToken');
const { parseJsonResponse } = require('./httpHelpers');
const { isLoopbackHost } = require('./serverControl');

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

  const record = readHostRuntimeTokenRecord(tokenPath);
  return record ? record.token : null;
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
  if (!isValidHostRuntimeToken(hostToken)) {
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

  let payload;
  try {
    payload = await parseJsonResponse(response, 'Local staging failed');
  } catch (err) {
    if (
      err.statusCode === 405 ||
      err.statusCode === 501 ||
      (err.statusCode === 404 &&
        /not available on this server|cannot post/i.test(err.message))
    ) {
      err.stageUnsupported = true;
    }
    if (
      hasExcludes &&
      (err.statusCode === 400 ||
        err.statusCode === 404 ||
        err.statusCode === 405 ||
        err.statusCode === 422 ||
        err.statusCode === 501) &&
      !/no transferable files/i.test(err.message) &&
      !/path not found/i.test(err.message) &&
      !/too many paths/i.test(err.message)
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
