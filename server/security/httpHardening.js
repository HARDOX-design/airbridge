const path = require('path');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const {
  getNormalizedRemoteAddress,
  isAllowedBrowserOrigin,
  isAllowedRequestHost,
  isHostRequest,
} = require('./networkOrigin');
const { recordSecurityEvent } = require('./auditLog');

const APP_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self' ws: wss:; " +
  "worker-src 'self'; manifest-src 'self'; object-src 'none'; base-uri 'self'; " +
  "form-action 'self'; frame-ancestors 'self'";

const DEFAULT_CORS_ALLOWED_HEADERS = [
  'Authorization',
  'Content-Type',
  'Range',
  'X-Request-Content-SHA256',
  'X-AirBridge-Compress',
  'X-AirBridge-Device-Id',
  'X-AirBridge-Device-Token',
  'X-AirBridge-Host-Token',
  'X-AirBridge-Pin',
  'X-AirBridge-Resume-Token',
  'X-AirBridge-Share-Access',
  'X-AirBridge-Share-Approval',
  'X-AirBridge-Shortcut-Token',
  'X-AirBridge-Simulated-Peer',
];

function buildCorsAllowedHeaders(req) {
  const rawRequested = req?.headers?.['access-control-request-headers'];
  if (typeof rawRequested !== 'string' || !rawRequested.trim()) {
    return DEFAULT_CORS_ALLOWED_HEADERS;
  }
  const merged = [...DEFAULT_CORS_ALLOWED_HEADERS];
  const seen = new Set(merged.map((h) => h.toLowerCase()));
  for (const part of rawRequested.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      merged.push(trimmed);
    }
  }
  return merged;
}

function enforceAllowedHost(getActiveOriginPorts) {
  const resolvePorts =
    typeof getActiveOriginPorts === 'function'
      ? getActiveOriginPorts
      : () => null;
  return function allowedHostMiddleware(req, res, next) {
    if (!isAllowedRequestHost(req, resolvePorts(req))) {
      const rawHost = Array.isArray(req?.headers?.host)
        ? req.headers.host.join(', ')
        : String(req?.headers?.host || 'missing');
      recordSecurityEvent('host_rejected', {
        ip: getNormalizedRemoteAddress(req),
        detail: `Blocked Host header: ${rawHost.slice(0, 120)}`,
      });
      return res.status(403).json({ error: 'Host header is not allowed' });
    }
    return next();
  };
}

function createCorsMiddleware(getActiveOriginPorts) {
  return cors((req, callback) => {
    if (!isAllowedBrowserOrigin(req, getActiveOriginPorts(req))) {
      recordSecurityEvent('origin_rejected', {
        ip: getNormalizedRemoteAddress(req),
        detail: `Blocked origin: ${String(req.headers?.origin || 'unknown').slice(0, 120)}`,
      });
      return callback(
        Object.assign(new Error('Origin not allowed'), { status: 403 }),
      );
    }
    callback(null, {
      origin: true,
      credentials: true,
      allowedHeaders: buildCorsAllowedHeaders(req),
      exposedHeaders: [
        'Content-Range',
        'X-Content-SHA256',
        'X-AirBridge-Resume-Token',
      ],
    });
  });
}

/**
 * Blocks browser cross-site API requests signaled via Sec-Fetch-Site.
 */
function enforceSameSiteFetch(req, res, next) {
  const secFetchSite =
    typeof req.headers?.['sec-fetch-site'] === 'string'
      ? req.headers['sec-fetch-site'].trim().toLowerCase()
      : '';
  if (secFetchSite === 'cross-site') {
    recordSecurityEvent('sec_fetch_blocked', {
      ip: getNormalizedRemoteAddress(req),
      detail: `Blocked cross-site ${req.method || 'GET'} ${String(req.originalUrl || req.url || '').slice(0, 100)}`,
    });
    return res
      .status(403)
      .json({ error: 'Cross-site API requests are forbidden' });
  }
  return next();
}

function applySecurityHeaders(_req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Permissions-Policy',
    'camera=(self), microphone=(), geolocation=(), payment=(), usb=()',
  );
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  res.setHeader('Content-Security-Policy', APP_CSP);
  next();
}

function applyNoStoreHeaders(_req, res, next) {
  res.setHeader(
    'Cache-Control',
    'no-store, no-cache, must-revalidate, private',
  );
  res.setHeader('Pragma', 'no-cache');
  next();
}

const SCOPED_SHARE_TRANSFER_RE = /^\/share\/[^/]+\/(?:download|upload)$/;
const DIRECT_PIPE_TRANSFER_RE = /^\/direct-pipe\/[^/]+\/(?:download|upload)$/;

function normalizeApiRateLimitPath(req) {
  let rawPath =
    typeof req?.path === 'string' && req.path.length > 0 ? req.path : '';
  if (!rawPath && typeof req?.url === 'string') {
    const queryIndex = req.url.indexOf('?');
    rawPath = queryIndex === -1 ? req.url : req.url.slice(0, queryIndex);
  }
  if (!rawPath) return '/';
  const prefixed = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
  let normalized = path.posix.normalize(prefixed);
  if (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  return normalized.toLowerCase();
}

function isTransferRateLimitExempt(req) {
  const normalizedPath = normalizeApiRateLimitPath(req);
  const method = String(req?.method || 'GET').toUpperCase();

  // Upload routes
  if (
    normalizedPath === '/upload' ||
    normalizedPath === '/upload-snap' ||
    normalizedPath === '/upload-parallel' ||
    normalizedPath.startsWith('/upload-parallel/') ||
    normalizedPath === '/upload-preflight' ||
    normalizedPath.startsWith('/upload-preflight/')
  ) {
    return true;
  }

  // Read-only file-serving routes (keep POST/DELETE mutations rate-limited)
  if (method === 'GET' || method === 'HEAD') {
    if (
      normalizedPath === '/files' ||
      normalizedPath.startsWith('/files/') ||
      normalizedPath.startsWith('/files-ranged/') ||
      normalizedPath.startsWith('/files-raw/')
    ) {
      return true;
    }
  }

  // Archive download routes
  if (
    normalizedPath === '/download-batch-zip' ||
    normalizedPath === '/download-zip' ||
    normalizedPath.startsWith('/download-folder/')
  ) {
    return true;
  }

  // Scoped share-link and direct-pipe live relay transfer routes
  if (
    SCOPED_SHARE_TRANSFER_RE.test(normalizedPath) ||
    DIRECT_PIPE_TRANSFER_RE.test(normalizedPath)
  ) {
    return true;
  }

  return false;
}

function createApiRateLimiter() {
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 50000,
    standardHeaders: true,
    legacyHeaders: false,
    validate: { trustProxy: false },
    skip: (req) => {
      if (isHostRequest(req)) return true;
      return isTransferRateLimitExempt(req);
    },
  });
}

/**
 * Token-bucket per-socket message limiter preventing WebSocket flooding/DoS.
 */
function createSocketRateLimiter({ maxMessages = 60, windowMs = 10000 } = {}) {
  const states = new WeakMap();
  return function allowSocketMessage(ws) {
    const now = Date.now();
    let entry = states.get(ws);
    if (!entry || now >= entry.resetAt) {
      entry = { count: 1, resetAt: now + windowMs };
      states.set(ws, entry);
      return true;
    }
    entry.count += 1;
    if (entry.count === maxMessages + 1) {
      recordSecurityEvent('ws_rate_limited', {
        detail: `WebSocket rate limit exceeded (${maxMessages}/${Math.round(windowMs / 1000)}s)`,
      });
    }
    return entry.count <= maxMessages;
  };
}

module.exports = {
  APP_CSP,
  enforceAllowedHost,
  createCorsMiddleware,
  enforceSameSiteFetch,
  applySecurityHeaders,
  applyNoStoreHeaders,
  createApiRateLimiter,
  createSocketRateLimiter,
};
