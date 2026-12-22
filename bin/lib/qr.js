'use strict';

const path = require('node:path');
const { isLoopbackHost } = require('./serverControl');

const DEFAULT_SERVER_QR_PATH = path.resolve(
  __dirname,
  '../../server/node_modules/qrcode-terminal',
);

const VALID_QR_EXPIRE_PRESETS = new Set(['15m', '1h', '24h']);

function resolveQrCodeTerminal(options = {}) {
  if (Object.prototype.hasOwnProperty.call(options, 'qrModule')) {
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

function buildAuthHeaders(pin, extraHeaders = {}) {
  const headers = { ...extraHeaders };
  if (pin) {
    headers['X-AirBridge-Pin'] = pin;
  }
  return headers;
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

  const response = await fetchImpl(`${baseUrl}/api/share-links`, {
    method: 'POST',
    headers: buildAuthHeaders(pin, {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    }),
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
      `Failed to create share link (HTTP ${response.status})`;
    const err = new Error(reason);
    err.statusCode = response.status;
    throw err;
  }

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
  if (Object.prototype.hasOwnProperty.call(options, 'qrModule')) {
    qrRenderOpts.qrModule = qrModule;
  }
  if (requireFn) qrRenderOpts.requireFn = requireFn;
  if (qrModulePath) qrRenderOpts.qrModulePath = qrModulePath;

  const qrText = renderQrString(shareUrl, qrRenderOpts);

  return {
    id: payload.id || null,
    token: payload.token || null,
    sharePath,
    shareUrl,
    expiresIn: payload.expiresIn || qrExpire || '1h',
    expiresAt: payload.expiresAt || null,
    requirePin: Boolean(payload.requirePin),
    pin: payload.pin || null,
    qrText,
  };
}

module.exports = {
  DEFAULT_SERVER_QR_PATH,
  VALID_QR_EXPIRE_PRESETS,
  resolveQrCodeTerminal,
  renderQrString,
  resolveLanOrigin,
  deriveShareTargets,
  createShareLinkForUpload,
};
