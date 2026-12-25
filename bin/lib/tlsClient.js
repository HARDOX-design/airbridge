'use strict';

const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const crypto = require('node:crypto');
const tls = require('node:tls');
const { Readable } = require('node:stream');

const TLS_CERT_ERROR_CODES = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'ERR_TLS_FINGERPRINT_MISMATCH',
]);

const DEFAULT_TLS_GUIDANCE =
  'Pass --ca-cert <pem-path> (or AIRBRIDGE_CA_CERT), --fingerprint <sha256> (or AIRBRIDGE_TLS_FINGERPRINT), or --insecure to connect to a self-signed HTTPS host.';

const FINGERPRINT_MISMATCH_GUIDANCE =
  'Verify the expected SHA-256 fingerprint from "airbridge status" or GET /api/tls-cert on the host before retrying.';

const INSECURE_WARNING_MESSAGE =
  'Warning: TLS certificate verification is disabled (--insecure). Traffic is encrypted, but the server identity is not verified.\n';

const PEM_CERT_BLOCK_RE =
  /-----BEGIN CERTIFICATE-----[\r\n]+[\s\S]+?[\r\n]+-----END CERTIFICATE-----/g;

function normalizeSha256Fingerprint(rawValue, label = '--fingerprint') {
  if (typeof rawValue !== 'string' && typeof rawValue !== 'number') {
    throw new Error(
      `Invalid SHA-256 fingerprint for ${label}: expected 64 hex characters (optionally colon-separated, e.g. AA:BB:...).`,
    );
  }
  const trimmed = String(rawValue).trim();
  const withoutPrefix = trimmed.replace(/^sha-?256:/i, '').trim();

  let hexOnly = null;
  if (/^[0-9a-fA-F]{64}$/.test(withoutPrefix)) {
    hexOnly = withoutPrefix.toUpperCase();
  } else if (/^(?:[0-9a-fA-F]{2}:){31}[0-9a-fA-F]{2}$/.test(withoutPrefix)) {
    hexOnly = withoutPrefix.replace(/:/g, '').toUpperCase();
  }

  if (!hexOnly) {
    throw new Error(
      `Invalid SHA-256 fingerprint for ${label}: "${trimmed}". Expected 64 hex characters (optionally colon-separated, e.g. AA:BB:...).`,
    );
  }

  return hexOnly.match(/.{2}/g).join(':');
}

function loadCaCertPem(caCertPath, cwd = process.cwd(), label = '--ca-cert') {
  if (typeof caCertPath !== 'string' || !caCertPath.trim()) {
    throw new Error(`Missing file path for ${label}.`);
  }

  const resolvedPath = path.resolve(cwd, caCertPath.trim());
  let fd;
  try {
    fd = fs.openSync(resolvedPath, 'r');
  } catch (err) {
    if (err && err.code === 'EISDIR') {
      throw new Error(
        `Invalid ${label} path "${caCertPath}" (${resolvedPath}): expected a readable PEM certificate file.`,
      );
    }
    const reason =
      err && err.code === 'ENOENT'
        ? 'file not found'
        : err && err.message
          ? err.message
          : String(err);
    throw new Error(
      `Cannot read ${label} file "${caCertPath}" (${resolvedPath}): ${reason}`,
    );
  }

  let pemText;
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error(
        `Invalid ${label} path "${caCertPath}" (${resolvedPath}): expected a readable PEM certificate file.`,
      );
    }
    pemText = fs.readFileSync(fd, 'utf8');
  } catch (err) {
    if (
      err &&
      typeof err.message === 'string' &&
      err.message.startsWith(`Invalid ${label} path `)
    ) {
      throw err;
    }
    throw new Error(
      `Cannot read ${label} file "${caCertPath}" (${resolvedPath}): ${err && err.message ? err.message : String(err)}`,
    );
  } finally {
    fs.closeSync(fd);
  }

  const blocks = pemText.match(PEM_CERT_BLOCK_RE);
  if (!blocks || blocks.length === 0) {
    throw new Error(
      `Invalid PEM certificate in ${label} file "${caCertPath}": no valid X.509 CERTIFICATE PEM block found.`,
    );
  }

  for (const block of blocks) {
    try {
      // Validate each PEM block parses as a real X.509 certificate
      new crypto.X509Certificate(block);
    } catch (err) {
      throw new Error(
        `Invalid PEM certificate in ${label} file "${caCertPath}": ${err && err.message ? err.message : String(err)}`,
      );
    }
  }

  return {
    path: resolvedPath,
    pem: pemText,
  };
}

function isTlsCertificateError(err) {
  if (!err || typeof err !== 'object') return false;
  const code = typeof err.code === 'string' ? err.code : '';
  if (TLS_CERT_ERROR_CODES.has(code)) {
    return true;
  }
  if (
    err.cause &&
    typeof err.cause === 'object' &&
    typeof err.cause.code === 'string' &&
    TLS_CERT_ERROR_CODES.has(err.cause.code)
  ) {
    return true;
  }
  return false;
}

function getTlsErrorCode(err) {
  if (!err || typeof err !== 'object') return null;
  if (typeof err.code === 'string' && TLS_CERT_ERROR_CODES.has(err.code)) {
    return err.code;
  }
  if (
    err.cause &&
    typeof err.cause === 'object' &&
    typeof err.cause.code === 'string' &&
    TLS_CERT_ERROR_CODES.has(err.cause.code)
  ) {
    return err.cause.code;
  }
  return typeof err.code === 'string' ? err.code : null;
}

function formatTlsErrorHint(err) {
  const code = getTlsErrorCode(err);
  if (code === 'ERR_TLS_FINGERPRINT_MISMATCH') {
    return FINGERPRINT_MISMATCH_GUIDANCE;
  }
  return DEFAULT_TLS_GUIDANCE;
}

function fingerprintsMatchConstantTime(expectedColonHex, actualColonHex) {
  if (
    typeof expectedColonHex !== 'string' ||
    typeof actualColonHex !== 'string'
  ) {
    return false;
  }
  const a = Buffer.from(expectedColonHex.toUpperCase(), 'utf8');
  const b = Buffer.from(actualColonHex.toUpperCase(), 'utf8');
  if (a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

function createFingerprintMismatchError(
  expectedFingerprint,
  actualFingerprint,
) {
  const actualLabel = actualFingerprint || 'none';
  const err = new Error(
    `TLS certificate SHA-256 fingerprint mismatch (expected ${expectedFingerprint}, received ${actualLabel}).`,
  );
  err.code = 'ERR_TLS_FINGERPRINT_MISMATCH';
  err.expectedFingerprint = expectedFingerprint;
  err.actualFingerprint = actualFingerprint || null;
  return err;
}

function verifyPeerCertificateFingerprint(peerCert, expectedFingerprint) {
  const rawFp =
    peerCert && typeof peerCert.fingerprint256 === 'string'
      ? peerCert.fingerprint256.trim().toUpperCase()
      : null;

  if (!rawFp || !fingerprintsMatchConstantTime(expectedFingerprint, rawFp)) {
    return createFingerprintMismatchError(expectedFingerprint, rawFp);
  }
  return null;
}

class AirBridgeTlsAgent extends https.Agent {
  constructor(options = {}) {
    const { expectedFingerprint = null, ...agentOptions } = options;
    super({
      keepAlive: false,
      ...(expectedFingerprint ? { maxCachedSessions: 0 } : {}),
      ...agentOptions,
    });
    this.expectedFingerprint = expectedFingerprint;
  }

  createConnection(options, callback) {
    const socket = super.createConnection(options, callback);
    if (this.expectedFingerprint) {
      const expectedFingerprint = this.expectedFingerprint;
      socket.once('secureConnect', () => {
        const peerCert =
          typeof socket.getPeerCertificate === 'function'
            ? socket.getPeerCertificate(false)
            : null;
        const mismatchErr = verifyPeerCertificateFingerprint(
          peerCert,
          expectedFingerprint,
        );
        if (mismatchErr) {
          socket.destroy(mismatchErr);
        }
      });
    }
    return socket;
  }
}

function createAbortError(message = 'The operation was aborted.') {
  const err = new Error(message);
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

function normalizeRequestHeaders(rawHeaders) {
  const out = {};
  if (!rawHeaders) return out;

  if (typeof rawHeaders.forEach === 'function') {
    rawHeaders.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }

  if (Array.isArray(rawHeaders)) {
    for (const entry of rawHeaders) {
      if (Array.isArray(entry) && entry.length >= 2) {
        out[String(entry[0])] = String(entry[1]);
      }
    }
    return out;
  }

  if (typeof rawHeaders === 'object') {
    for (const [key, value] of Object.entries(rawHeaders)) {
      if (value !== undefined && value !== null) {
        out[key] = String(value);
      }
    }
  }
  return out;
}

function hasHeaderCaseInsensitive(headers, targetName) {
  const lower = targetName.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === lower);
}

function buildFetchHeaders(nodeHeaders) {
  const headers = new Headers();
  if (!nodeHeaders || typeof nodeHeaders !== 'object') {
    return headers;
  }
  for (const [key, value] of Object.entries(nodeHeaders)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        headers.append(key, String(item));
      }
    } else {
      headers.set(key, String(value));
    }
  }
  return headers;
}

function isFormDataBody(body) {
  return typeof FormData !== 'undefined' && body instanceof FormData;
}

function isBlobBody(body) {
  return typeof Blob !== 'undefined' && body instanceof Blob;
}

const CRLF_BUFFER = Buffer.from('\r\n', 'utf8');

function escapeMultipartFieldName(name) {
  return String(name)
    .replace(/\r(?!\n)|(?<!\r)\n/g, '\r\n')
    .replace(/\r/g, '%0D')
    .replace(/\n/g, '%0A')
    .replace(/"/g, '%22');
}

function escapeMultipartFilename(filename) {
  return String(filename)
    .replace(/\r/g, '%0D')
    .replace(/\n/g, '%0A')
    .replace(/"/g, '%22');
}

function createContentLengthMismatchError(
  label,
  expectedSize,
  actualSize,
  exceeded,
) {
  const detail = exceeded
    ? `received more than ${expectedSize} bytes`
    : `received ${actualSize} bytes`;
  const err = new Error(
    `Payload size mismatch for ${label}: expected ${expectedSize} bytes, ${detail} (source may have changed during upload).`,
  );
  err.code = 'ERR_CONTENT_LENGTH_MISMATCH';
  err.expectedSize = expectedSize;
  err.actualSize = actualSize;
  return err;
}

function attachActiveStreamCleanup(
  outerStream,
  getActive,
  clearActive,
  onCancel,
) {
  const cleanup = () => {
    onCancel();
    const active = getActive();
    if (active) {
      clearActive();
      if (!active.destroyed) {
        active.destroy();
      }
    }
  };

  const origDestroy = outerStream.destroy.bind(outerStream);
  outerStream.destroy = (err) => {
    cleanup();
    return origDestroy(err);
  };
  outerStream.on('close', cleanup);
  return outerStream;
}

function createMultipartFormDataStream(formData) {
  const boundary = `----AirBridgeFormBoundary${crypto.randomBytes(16).toString('hex')}`;
  const parts = [];
  let contentLength = 0;

  for (const [name, value] of formData.entries()) {
    const escapedName = escapeMultipartFieldName(name);
    if (isBlobBody(value)) {
      const hasFilename =
        typeof value.name === 'string'
          ? value.name.length > 0
          : value.name === undefined;
      const filenameSegment = hasFilename
        ? `; filename="${escapeMultipartFilename(
            typeof value.name === 'string' ? value.name : 'blob',
          )}"`
        : '';
      const rawType =
        typeof value.type === 'string' && value.type.length > 0
          ? value.type.replace(/[\r\n]/g, '')
          : 'application/octet-stream';
      const headerBuf = Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${escapedName}"${filenameSegment}\r\nContent-Type: ${rawType}\r\n\r\n`,
        'utf8',
      );
      const expectedSize = Number(value.size);
      if (!Number.isFinite(expectedSize) || expectedSize < 0) {
        throw new Error(
          `Invalid Blob size for multipart field "${name}": ${value.size}`,
        );
      }
      parts.push({
        kind: 'blob',
        label: `multipart field "${name}"`,
        headerBuf,
        blob: value,
        expectedSize,
      });
      contentLength += headerBuf.length + expectedSize + CRLF_BUFFER.length;
    } else {
      const headerBuf = Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${escapedName}"\r\n\r\n`,
        'utf8',
      );
      const valueBuf = Buffer.from(String(value), 'utf8');
      parts.push({
        kind: 'string',
        headerBuf,
        valueBuf,
      });
      contentLength += headerBuf.length + valueBuf.length + CRLF_BUFFER.length;
    }
  }

  const closingBuf = Buffer.from(`--${boundary}--\r\n`, 'utf8');
  contentLength += closingBuf.length;

  let activeEntryStream = null;
  let cancelled = false;

  async function* generateMultipart() {
    try {
      for (const part of parts) {
        if (cancelled) return;
        yield part.headerBuf;

        if (part.kind === 'string') {
          if (part.valueBuf.length > 0) {
            yield part.valueBuf;
          }
          yield CRLF_BUFFER;
          continue;
        }

        const entryStream = Readable.fromWeb(part.blob.stream());
        activeEntryStream = entryStream;
        if (cancelled) {
          activeEntryStream = null;
          if (!entryStream.destroyed) {
            entryStream.destroy();
          }
          return;
        }

        let bytesRead = 0;
        try {
          for await (const chunk of entryStream) {
            if (cancelled) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            if (buf.length === 0) continue;
            bytesRead += buf.length;
            if (bytesRead > part.expectedSize) {
              if (!entryStream.destroyed) {
                entryStream.destroy();
              }
              throw createContentLengthMismatchError(
                part.label,
                part.expectedSize,
                bytesRead,
                true,
              );
            }
            yield buf;
          }
        } finally {
          if (activeEntryStream === entryStream) {
            activeEntryStream = null;
          }
          if (!entryStream.destroyed) {
            entryStream.destroy();
          }
        }

        if (cancelled) return;
        if (bytesRead !== part.expectedSize) {
          throw createContentLengthMismatchError(
            part.label,
            part.expectedSize,
            bytesRead,
            false,
          );
        }

        yield CRLF_BUFFER;
      }

      if (cancelled) return;
      yield closingBuf;
    } finally {
      if (activeEntryStream) {
        const current = activeEntryStream;
        activeEntryStream = null;
        if (!current.destroyed) {
          current.destroy();
        }
      }
    }
  }

  const stream = attachActiveStreamCleanup(
    Readable.from(generateMultipart()),
    () => activeEntryStream,
    () => {
      activeEntryStream = null;
    },
    () => {
      cancelled = true;
    },
  );

  return {
    stream,
    contentType: `multipart/form-data; boundary=${boundary}`,
    contentLength,
    boundary,
  };
}

function createBlobStream(blob) {
  const expectedSize = Number(blob.size);
  if (!Number.isFinite(expectedSize) || expectedSize < 0) {
    throw new Error(`Invalid Blob size: ${blob.size}`);
  }
  const contentType =
    typeof blob.type === 'string' && blob.type.length > 0
      ? blob.type.replace(/[\r\n]/g, '')
      : '';

  let activeEntryStream = null;
  let cancelled = false;

  async function* generateBlob() {
    if (cancelled) return;
    const entryStream = Readable.fromWeb(blob.stream());
    activeEntryStream = entryStream;
    if (cancelled) {
      activeEntryStream = null;
      if (!entryStream.destroyed) {
        entryStream.destroy();
      }
      return;
    }

    let bytesRead = 0;
    try {
      for await (const chunk of entryStream) {
        if (cancelled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (buf.length === 0) continue;
        bytesRead += buf.length;
        if (bytesRead > expectedSize) {
          if (!entryStream.destroyed) {
            entryStream.destroy();
          }
          throw createContentLengthMismatchError(
            'Blob body',
            expectedSize,
            bytesRead,
            true,
          );
        }
        yield buf;
      }
    } finally {
      if (activeEntryStream === entryStream) {
        activeEntryStream = null;
      }
      if (!entryStream.destroyed) {
        entryStream.destroy();
      }
    }

    if (cancelled) return;
    if (bytesRead !== expectedSize) {
      throw createContentLengthMismatchError(
        'Blob body',
        expectedSize,
        bytesRead,
        false,
      );
    }
  }

  const stream = attachActiveStreamCleanup(
    Readable.from(generateBlob()),
    () => activeEntryStream,
    () => {
      activeEntryStream = null;
    },
    () => {
      cancelled = true;
    },
  );

  return {
    stream,
    contentType,
    contentLength: expectedSize,
  };
}

function createTlsFetch(httpsAgent, fallbackFetch = fetch) {
  return async function tlsFetch(input, init = {}) {
    const rawUrl =
      typeof input === 'string'
        ? input
        : input && typeof input.url === 'string'
          ? input.url
          : String(input);

    const urlObj = new URL(rawUrl);
    if (urlObj.protocol !== 'https:') {
      return fallbackFetch(input, init);
    }

    const method = String(init.method || 'GET').toUpperCase();
    const headers = normalizeRequestHeaders(init.headers);
    const signal = init.signal || null;

    if (signal && signal.aborted) {
      throw createAbortError();
    }

    let bodyMode = 'none';
    let bufferBody = null;
    let streamBody = null;
    let knownContentLength = null;

    if (init.body !== undefined && init.body !== null) {
      const body = init.body;
      if (typeof body === 'string') {
        bodyMode = 'buffer';
        bufferBody = Buffer.from(body, 'utf8');
        knownContentLength = bufferBody.length;
      } else if (Buffer.isBuffer(body)) {
        bodyMode = 'buffer';
        bufferBody = body;
        knownContentLength = bufferBody.length;
      } else if (body instanceof ArrayBuffer) {
        bodyMode = 'buffer';
        bufferBody = Buffer.from(body);
        knownContentLength = bufferBody.length;
      } else if (ArrayBuffer.isView(body)) {
        bodyMode = 'buffer';
        bufferBody = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
        knownContentLength = bufferBody.length;
      } else if (isFormDataBody(body)) {
        const multipart = createMultipartFormDataStream(body);
        if (!hasHeaderCaseInsensitive(headers, 'content-type')) {
          headers['Content-Type'] = multipart.contentType;
        }
        bodyMode = 'stream';
        streamBody = multipart.stream;
        knownContentLength = multipart.contentLength;
      } else if (isBlobBody(body)) {
        const blobStream = createBlobStream(body);
        if (
          blobStream.contentType &&
          !hasHeaderCaseInsensitive(headers, 'content-type')
        ) {
          headers['Content-Type'] = blobStream.contentType;
        }
        bodyMode = 'stream';
        streamBody = blobStream.stream;
        knownContentLength = blobStream.contentLength;
      } else if (typeof body.getReader === 'function') {
        bodyMode = 'stream';
        streamBody = Readable.fromWeb(body);
      } else if (typeof body.pipe === 'function') {
        bodyMode = 'stream';
        streamBody = body;
      } else if (typeof body[Symbol.asyncIterator] === 'function') {
        bodyMode = 'stream';
        streamBody = Readable.from(body);
      } else {
        bodyMode = 'buffer';
        bufferBody = Buffer.from(String(body), 'utf8');
        knownContentLength = bufferBody.length;
      }
    }

    if (
      knownContentLength !== null &&
      !hasHeaderCaseInsensitive(headers, 'content-length')
    ) {
      headers['Content-Length'] = String(knownContentLength);
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      const settleResolve = (val) => {
        if (settled) return;
        settled = true;
        cleanupAbort();
        resolve(val);
      };
      const settleReject = (err) => {
        if (settled) return;
        settled = true;
        cleanupAbort();
        if (streamBody && !streamBody.destroyed) {
          streamBody.destroy();
        }
        reject(err);
      };

      const req = https.request(
        {
          protocol: urlObj.protocol,
          hostname: urlObj.hostname,
          port: urlObj.port || 443,
          path: `${urlObj.pathname}${urlObj.search}`,
          method,
          headers,
          agent: httpsAgent,
        },
        (res) => {
          const status = res.statusCode || 200;
          const statusText = res.statusMessage || '';
          const resHeaders = buildFetchHeaders(res.headers);
          const isNullBody =
            status === 204 ||
            status === 205 ||
            status === 304 ||
            method === 'HEAD';

          if (isNullBody) {
            res.resume();
            settleResolve(
              new Response(null, {
                status,
                statusText,
                headers: resHeaders,
              }),
            );
            return;
          }

          const webBody = Readable.toWeb(res);
          settleResolve(
            new Response(webBody, {
              status,
              statusText,
              headers: resHeaders,
            }),
          );
        },
      );

      const onAbort = () => {
        const abortErr = createAbortError();
        if (streamBody && !streamBody.destroyed) {
          streamBody.destroy(abortErr);
        }
        req.destroy(abortErr);
        settleReject(abortErr);
      };

      const cleanupAbort = () => {
        if (signal) {
          signal.removeEventListener('abort', onAbort);
        }
      };

      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      req.on('error', (err) => {
        settleReject(err);
      });

      req.on('close', () => {
        if (!req.writableFinished && streamBody && !streamBody.destroyed) {
          streamBody.destroy();
        }
      });

      if (bodyMode === 'buffer' && bufferBody !== null) {
        req.end(bufferBody);
      } else if (bodyMode === 'stream' && streamBody) {
        streamBody.on('error', (err) => {
          req.destroy(err);
          settleReject(err);
        });
        streamBody.pipe(req);
      } else {
        req.end();
      }
    });
  };
}

function createTlsClient(options = {}) {
  const {
    caCert = null,
    fingerprint = null,
    insecure = false,
    cwd = process.cwd(),
    fallbackFetch = fetch,
  } = options;

  const hasCaCert = typeof caCert === 'string' && caCert.trim().length > 0;
  const hasFingerprint =
    typeof fingerprint === 'string' && fingerprint.trim().length > 0;
  const isInsecure = Boolean(insecure);

  if (!hasCaCert && !hasFingerprint && !isInsecure) {
    return {
      hasCustomTls: false,
      caCertPath: null,
      fingerprint: null,
      insecure: false,
      httpsAgent: null,
      fetchImpl: null,
      wsTlsOptions: null,
      insecureWarning: null,
    };
  }

  const loadedCa = hasCaCert ? loadCaCertPem(caCert, cwd) : null;
  const normalizedFingerprint = hasFingerprint
    ? normalizeSha256Fingerprint(fingerprint)
    : null;

  // When fingerprint pinning is used without a custom CA file, OpenSSL would reject
  // self-signed certificates before we can inspect the peer certificate. In that case
  // we disable OpenSSL's CA chain rejection and enforce exact SHA-256 fingerprint
  // verification in secureConnect (failing closed before any payload is sent).
  const rejectUnauthorized = isInsecure
    ? false
    : loadedCa
      ? true
      : normalizedFingerprint
        ? false
        : true;

  const agentOptions = {
    rejectUnauthorized,
    expectedFingerprint: normalizedFingerprint,
  };
  if (loadedCa) {
    agentOptions.ca = loadedCa.pem;
  }

  let checkServerIdentity;
  if (loadedCa && normalizedFingerprint && !isInsecure) {
    checkServerIdentity = (hostname, cert) => {
      const hostErr = tls.checkServerIdentity(hostname, cert);
      if (hostErr) return hostErr;
      return (
        verifyPeerCertificateFingerprint(cert, normalizedFingerprint) ||
        undefined
      );
    };
    agentOptions.checkServerIdentity = checkServerIdentity;
  }

  const httpsAgent = new AirBridgeTlsAgent(agentOptions);
  const fetchImpl = createTlsFetch(httpsAgent, fallbackFetch);

  const wsTlsOptions = {
    agent: httpsAgent,
    rejectUnauthorized,
  };
  if (loadedCa) {
    wsTlsOptions.ca = loadedCa.pem;
  }
  if (checkServerIdentity) {
    wsTlsOptions.checkServerIdentity = checkServerIdentity;
  }

  return {
    hasCustomTls: true,
    caCertPath: loadedCa ? loadedCa.path : null,
    fingerprint: normalizedFingerprint,
    insecure: isInsecure,
    httpsAgent,
    fetchImpl,
    wsTlsOptions,
    insecureWarning: isInsecure ? INSECURE_WARNING_MESSAGE : null,
  };
}

module.exports = {
  TLS_CERT_ERROR_CODES,
  DEFAULT_TLS_GUIDANCE,
  FINGERPRINT_MISMATCH_GUIDANCE,
  INSECURE_WARNING_MESSAGE,
  normalizeSha256Fingerprint,
  loadCaCertPem,
  isTlsCertificateError,
  getTlsErrorCode,
  formatTlsErrorHint,
  verifyPeerCertificateFingerprint,
  AirBridgeTlsAgent,
  createMultipartFormDataStream,
  createBlobStream,
  createTlsFetch,
  createTlsClient,
};
