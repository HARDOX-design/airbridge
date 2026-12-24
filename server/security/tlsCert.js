const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { sanitizeMdnsLabel, isValidDnsName } = require('../lib/mdnsResponder');

let cachedCertInfo = null;
let cachedCertDir = null;

function resolveSslDir(options = {}) {
  if (options && typeof options.sslDir === 'string' && options.sslDir.trim()) {
    return path.resolve(options.sslDir.trim());
  }
  if (
    typeof process.env.AIRBRIDGE_SSL_DIR === 'string' &&
    process.env.AIRBRIDGE_SSL_DIR.trim()
  ) {
    return path.resolve(process.env.AIRBRIDGE_SSL_DIR.trim());
  }
  return path.join(os.homedir(), '.airbridge_ssl');
}

function isSymlinkSafe(targetPath) {
  try {
    const st = fs.lstatSync(targetPath);
    return !st.isSymbolicLink();
  } catch (err) {
    return Boolean(err && err.code === 'ENOENT');
  }
}

function extractCertMetadata(certBuf) {
  if (!certBuf) return null;
  try {
    const cert = new crypto.X509Certificate(certBuf);
    const validToMs = Date.parse(cert.validTo);
    const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
    const isExpiringSoon =
      Number.isFinite(validToMs) && validToMs - Date.now() < thirtyDaysMs;
    return {
      fingerprint256: cert.fingerprint256 || null,
      validTo: cert.validTo || null,
      isExpiringSoon,
      certPem: certBuf.toString('utf8'),
    };
  } catch {
    return null;
  }
}

/**
 * Builds the deduplicated OpenSSL subjectAltName list including IPv4 addresses,
 * localhost, sanitized `<hostname>.local`, and valid raw OS hostname entries.
 */
function buildCertSanList(ips, rawHostname = os.hostname()) {
  const safeIps = Array.isArray(ips)
    ? ips.filter(
        (addr) =>
          typeof addr === 'string' && /^\d{1,3}(?:\.\d{1,3}){3}$/.test(addr),
      )
    : [];
  const rawOsHost = String(rawHostname || '')
    .trim()
    .toLowerCase();
  const sanitizedLabel = sanitizeMdnsLabel(rawOsHost);
  const localDnsName = `${sanitizedLabel}.local`;

  const sanList = [
    'IP:127.0.0.1',
    'DNS:localhost',
    `DNS:${localDnsName}`,
    `DNS:${sanitizedLabel}`,
  ];
  if (isValidDnsName(rawOsHost)) {
    sanList.push(`DNS:${rawOsHost.replace(/\.$/, '')}`);
  }
  for (const ip of safeIps) {
    sanList.push(`IP:${ip}`);
  }
  return Array.from(new Set(sanList));
}

/**
 * Creates or loads a local self-signed X.509 certificate for HTTPS pairing & PWA/Share Target support.
 */
function ensureSelfSignedCert(ips, options = {}) {
  try {
    const sslDir = resolveSslDir(options);
    if (!isSymlinkSafe(sslDir)) return null;

    fs.mkdirSync(sslDir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(sslDir, 0o700);
      } catch {}
    }
    const keyPath = path.join(sslDir, 'key.pem');
    const certPath = path.join(sslDir, 'cert.pem');
    const metaPath = path.join(sslDir, 'ips.txt');
    if (
      !isSymlinkSafe(keyPath) ||
      !isSymlinkSafe(certPath) ||
      !isSymlinkSafe(metaPath)
    ) {
      return null;
    }

    const sanList = buildCertSanList(
      ips,
      options.hostname !== undefined ? options.hostname : os.hostname(),
    );
    const sanStr = sanList.join(',');
    let prevSan = '';
    try {
      prevSan = fs.readFileSync(metaPath, 'utf8').trim();
    } catch {}
    let keyBuf = null;
    let certBuf = null;
    let certMeta = null;
    if (prevSan === sanStr) {
      try {
        if (process.platform !== 'win32') {
          try {
            fs.chmodSync(keyPath, 0o600);
          } catch {}
        }
        keyBuf = fs.readFileSync(keyPath);
        certBuf = fs.readFileSync(certPath);
        certMeta = extractCertMetadata(certBuf);
        if (!certMeta || certMeta.isExpiringSoon) {
          keyBuf = null;
          certBuf = null;
          certMeta = null;
        }
      } catch {
        keyBuf = null;
        certBuf = null;
        certMeta = null;
      }
    }
    if (!keyBuf || !certBuf) {
      execFileSync(
        'openssl',
        [
          'req',
          '-x509',
          '-newkey',
          'rsa:2048',
          '-nodes',
          '-keyout',
          keyPath,
          '-out',
          certPath,
          '-days',
          '825',
          '-sha256',
          '-subj',
          '/CN=AirBridge Local',
          '-addext',
          `subjectAltName=${sanStr}`,
        ],
        { stdio: 'ignore', timeout: 10000 },
      );
      if (process.platform !== 'win32') {
        try {
          fs.chmodSync(keyPath, 0o600);
        } catch {}
      }
      const tmpMeta = path.join(sslDir, `.ips.${process.pid}.tmp`);
      fs.writeFileSync(tmpMeta, sanStr, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmpMeta, metaPath);
      keyBuf = fs.readFileSync(keyPath);
      certBuf = fs.readFileSync(certPath);
      certMeta = extractCertMetadata(certBuf);
    }

    cachedCertDir = sslDir;
    cachedCertInfo = certMeta
      ? {
          fingerprint256: certMeta.fingerprint256,
          validTo: certMeta.validTo,
          certPem: certMeta.certPem,
        }
      : null;

    return {
      key: keyBuf,
      cert: certBuf,
      fingerprint256: cachedCertInfo?.fingerprint256 || null,
    };
  } catch {
    return null;
  }
}

/**
 * Returns public certificate metadata (SHA-256 fingerprint + PEM public cert, never key.pem).
 */
function getLocalCertInfo(options = {}) {
  const sslDir = resolveSslDir(options);
  if (cachedCertInfo && cachedCertDir === sslDir) return { ...cachedCertInfo };
  try {
    const certPath = path.join(sslDir, 'cert.pem');
    if (!isSymlinkSafe(sslDir) || !isSymlinkSafe(certPath)) return null;
    const certBuf = fs.readFileSync(certPath);
    const meta = extractCertMetadata(certBuf);
    if (!meta) return null;
    return {
      fingerprint256: meta.fingerprint256,
      validTo: meta.validTo,
      certPem: meta.certPem,
    };
  } catch {
    return null;
  }
}

module.exports = {
  buildCertSanList,
  ensureSelfSignedCert,
  getLocalCertInfo,
};
