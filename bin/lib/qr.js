'use strict';

const path = require('node:path');
const { buildAuthHeaders, parseJsonResponse } = require('./httpHelpers');
const { isLoopbackHost } = require('./serverControl');

const DEFAULT_SERVER_QR_PATH = path.resolve(
  __dirname,
  '../../server/node_modules/qrcode-terminal',
);

function resolveQrCodeTerminal(options = {}) {
  if (Object.hasOwn(options, 'qrModule')) {
    return options.qrModule || null;
  }

  const requireFn = options.requireFn || require;
  const qrModulePath = options.qrModulePath || DEFAULT_SERVER_QR_PATH;

  try {
    const mod = requireFn(qrModulePath);
    if (mod && typeof mod.generate === 'function') {
      return mod;
    }
  } catch {
    // Optional dependency unavailable; caller falls back to plain LAN URL
  }

  return null;
}

function renderQrString(text, options = {}) {
  const qrMod = resolveQrCodeTerminal(options);
  if (!qrMod) {
    return null;
  }

  let output = null;
  try {
    qrMod.generate(String(text), { small: true }, (rendered) => {
      if (typeof rendered === 'string') {
        output = rendered;
      }
    });
  } catch {
    return null;
  }
  return output;
}

async function resolveLanOrigin(options = {}) {
  const { baseUrl, pin = null, fetchImpl = fetch } = options;

  let parsedBase;
  try {
    parsedBase = new URL(baseUrl);
  } catch {
    throw new Error(`Invalid server base URL: ${baseUrl}`);
  }

  let fallbackOrigin = parsedBase.origin;

  try {
    const response = await fetchImpl(`${parsedBase.origin}/api/info`, {
      method: 'GET',
      headers: buildAuthHeaders(pin, { Accept: 'application/json' }),
    });
    if (response && response.ok) {
      const info = await response.json();
      const preferHttps = parsedBase.protocol === 'https:';
      const candidates = preferHttps
        ? [info && info.httpsUrl, info && info.url, info && info.mdnsHttpsUrl]
        : [info && info.url, info && info.mdnsUrl, info && info.httpsUrl];

      for (const candidate of candidates) {
        if (typeof candidate !== 'string' || !candidate.trim()) continue;
        try {
          const parsedCandidate = new URL(candidate);
          if (
            parsedCandidate.protocol === 'http:' ||
            parsedCandidate.protocol === 'https:'
          ) {
            if (
              isLoopbackHost(parsedBase.hostname) ||
              !isLoopbackHost(parsedCandidate.hostname)
            ) {
              return parsedCandidate.origin;
            }
          }
        } catch {
          // Ignore malformed candidate URL
        }
      }
    }
  } catch {
    // Fall back to baseUrl origin if /api/info is unreachable
  }

  return fallbackOrigin;
}

function deriveShareTargets(uploadedFiles) {
  if (!Array.isArray(uploadedFiles) || uploadedFiles.length === 0) {
    return [];
  }
  const seen = new Set();
  const targets = [];

  for (const file of uploadedFiles) {
    if (!file || typeof file !== 'object') continue;
    const candidate =
      (typeof file.folder === 'string' && file.folder.trim()) ||
      (typeof file.relativePath === 'string' && file.relativePath.trim()) ||
      (typeof file.name === 'string' && file.name.trim()) ||
      '';
    if (candidate && !seen.has(candidate)) {
      seen.add(candidate);
      targets.push(candidate);
    }
  }

  return targets;
}

async function createShareLinkForUpload(options = {}) {
  const {
    baseUrl,
    uploadedFiles = [],
    pin = null,
    qrPin = null,
    qrExpire = '1h',
    qrMaxDownloads = null,
    qrSingleUse = false,
    ephemeral = false,
    fetchImpl = fetch,
    qrModule,
    requireFn,
    qrModulePath,
  } = options;

  const paths = deriveShareTargets(uploadedFiles);
  if (paths.length === 0) {
    throw new Error('Cannot create QR share link: no uploaded files found.');
  }

  const body = {
    mode: 'send',
    paths,
    expiresIn: qrExpire || '1h',
    requirePin: Boolean(qrPin),
  };
  if (qrPin) {
    body.pin = qrPin;
  }
  if (qrMaxDownloads !== null && qrMaxDownloads !== undefined) {
    body.maxDownloads = qrMaxDownloads;
  }
  if (qrSingleUse) {
    body.singleUse = true;
  }
  if (ephemeral) {
    body.ephemeral = true;
  }

  const response = await fetchImpl(`${baseUrl}/api/share-links`, {
    method: 'POST',
    headers: buildAuthHeaders(pin, {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    }),
    body: JSON.stringify(body),
  });

  const payload = await parseJsonResponse(
    response,
    'Failed to create share link',
  );

  const sharePath =
    payload && typeof payload.sharePath === 'string'
      ? payload.sharePath
      : payload && typeof payload.token === 'string'
        ? `/s/${payload.token}`
        : null;
  if (!sharePath) {
    throw new Error('Server response did not include a sharePath.');
  }

  const lanOrigin = await resolveLanOrigin({ baseUrl, pin, fetchImpl });
  const shareUrl = `${lanOrigin}${sharePath.startsWith('/') ? sharePath : `/${sharePath}`}`;

  const qrRenderOpts = {};
  if (Object.hasOwn(options, 'qrModule')) {
    qrRenderOpts.qrModule = qrModule;
  }
  if (requireFn) qrRenderOpts.requireFn = requireFn;
  if (qrModulePath) qrRenderOpts.qrModulePath = qrModulePath;

  const qrText = renderQrString(shareUrl, qrRenderOpts);

  const resolvedMaxDownloads =
    typeof payload.maxDownloads === 'number'
      ? payload.maxDownloads
      : payload.maxDownloads === null
        ? null
        : typeof qrMaxDownloads === 'number'
          ? qrMaxDownloads
          : qrSingleUse
            ? 1
            : null;
  const resolvedSingleUse =
    typeof payload.singleUse === 'boolean'
      ? payload.singleUse
      : Boolean(qrSingleUse || resolvedMaxDownloads === 1);

  return {
    id: payload.id || null,
    token: payload.token || null,
    sharePath,
    shareUrl,
    expiresIn: payload.expiresIn || qrExpire || '1h',
    expiresAt: payload.expiresAt || null,
    requirePin: Boolean(payload.requirePin),
    pin: payload.pin || null,
    maxDownloads: resolvedMaxDownloads,
    singleUse: resolvedSingleUse,
    ephemeral:
      typeof payload.ephemeral === 'boolean'
        ? payload.ephemeral
        : Boolean(ephemeral),
    qrText,
  };
}

module.exports = {
  DEFAULT_SERVER_QR_PATH,
  resolveQrCodeTerminal,
  renderQrString,
  resolveLanOrigin,
  deriveShareTargets,
  createShareLinkForUpload,
};
