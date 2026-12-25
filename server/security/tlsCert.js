const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile, execFileSync } = require('child_process');
const { sanitizeMdnsLabel, isValidDnsName } = require('../lib/mdnsResponder');

const CERT_VALIDITY_DAYS = 825;
const CERT_COMMON_NAME = 'AirBridge Local';
const OID_SHA256_WITH_RSA = '1.2.840.113549.1.1.11';
const OID_COMMON_NAME = '2.5.4.3';
const OID_BASIC_CONSTRAINTS = '2.5.29.19';
const OID_KEY_USAGE = '2.5.29.15';
const OID_EXT_KEY_USAGE = '2.5.29.37';
const OID_EKU_SERVER_AUTH = '1.3.6.1.5.5.7.3.1';
const OID_SUBJECT_ALT_NAME = '2.5.29.17';

function createDefaultTlsStatus() {
  return {
    status: 'uninitialized',
    generator: null,
    fallbackReason: null,
    errorCode: null,
    errorMessage: null,
  };
}

let cachedCertInfo = null;
let cachedCertDir = null;
let lastTlsStatus = createDefaultTlsStatus();
let unavailableOpensslKey = null;
const inFlightCertPromises = new Map();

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

async function isSymlinkSafeAsync(targetPath) {
  try {
    const st = await fs.promises.lstat(targetPath);
    return !st.isSymbolicLink();
  } catch (err) {
    return Boolean(err && err.code === 'ENOENT');
  }
}

function derLength(length) {
  if (length < 0x80) return Buffer.from([length]);
  const bytes = [];
  let remaining = length;
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff);
    remaining >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag, content) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content);
  return Buffer.concat([Buffer.from([tag]), derLength(buf.length), buf]);
}

function derSequence(items) {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(items) {
  return derTag(0x31, Buffer.concat(items));
}

function derBoolean(value) {
  return derTag(0x01, Buffer.from([value ? 0xff : 0x00]));
}

function derNull() {
  return Buffer.from([0x05, 0x00]);
}

function derInteger(value) {
  let buf;
  if (typeof value === 'number') {
    if (value === 0) {
      buf = Buffer.from([0x00]);
    } else {
      const bytes = [];
      let remaining = value;
      while (remaining > 0) {
        bytes.unshift(remaining & 0xff);
        remaining = Math.floor(remaining / 256);
      }
      buf = Buffer.from(bytes);
    }
  } else {
    buf = Buffer.from(value);
  }
  let start = 0;
  while (start < buf.length - 1 && buf[start] === 0x00) {
    start += 1;
  }
  buf = buf.subarray(start);
  if (buf[0] & 0x80) {
    buf = Buffer.concat([Buffer.from([0x00]), buf]);
  }
  return derTag(0x02, buf);
}

function derBitString(bytes, unusedBits = 0) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  return derTag(0x03, Buffer.concat([Buffer.from([unusedBits]), buf]));
}

function derOctetString(bytes) {
  return derTag(0x04, bytes);
}

function derUtf8String(str) {
  return derTag(0x0c, Buffer.from(str, 'utf8'));
}

function derOid(oid) {
  const parts = oid.split('.').map((p) => Number(p));
  const bytes = [40 * parts[0] + parts[1]];
  for (let i = 2; i < parts.length; i += 1) {
    let val = parts[i];
    const encoded = [val & 0x7f];
    val = Math.floor(val / 128);
    while (val > 0) {
      encoded.unshift((val & 0x7f) | 0x80);
      val = Math.floor(val / 128);
    }
    bytes.push(...encoded);
  }
  return derTag(0x06, Buffer.from(bytes));
}

function derTime(date) {
  const year = date.getUTCFullYear();
  const pad2 = (n) => String(n).padStart(2, '0');
  const month = pad2(date.getUTCMonth() + 1);
  const day = pad2(date.getUTCDate());
  const hours = pad2(date.getUTCHours());
  const minutes = pad2(date.getUTCMinutes());
  const seconds = pad2(date.getUTCSeconds());
  if (year >= 1950 && year < 2050) {
    const yy = pad2(year % 100);
    return derTag(
      0x17,
      Buffer.from(`${yy}${month}${day}${hours}${minutes}${seconds}Z`, 'ascii'),
    );
  }
  return derTag(
    0x18,
    Buffer.from(`${year}${month}${day}${hours}${minutes}${seconds}Z`, 'ascii'),
  );
}

function derContextExplicit(tagNumber, content) {
  return derTag(0xa0 | tagNumber, content);
}

function derExtension(oid, valueDer, critical = false) {
  const parts = [derOid(oid)];
  if (critical) parts.push(derBoolean(true));
  parts.push(derOctetString(valueDer));
  return derSequence(parts);
}

function encodeSanExtensionValue(sanList) {
  const entries = [];
  for (const item of sanList) {
    if (typeof item !== 'string') continue;
    if (item.startsWith('DNS:')) {
      const dnsName = item.slice(4);
      if (dnsName) {
        entries.push(derTag(0x82, Buffer.from(dnsName, 'ascii')));
      }
    } else if (item.startsWith('IP:')) {
      const ipStr = item.slice(3);
      const octets = ipStr.split('.').map((part) => Number(part));
      if (
        octets.length === 4 &&
        octets.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)
      ) {
        entries.push(derTag(0x87, Buffer.from(octets)));
      }
    }
  }
  return derSequence(entries);
}

function formatPem(label, derBuffer) {
  const base64 = derBuffer.toString('base64');
  const lines = base64.match(/.{1,64}/g) || [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

function signSelfSignedCertFromKeyPair(
  spkiDer,
  privateKeyPem,
  sanList,
  options = {},
) {
  const validityDays =
    Number.isInteger(options.validityDays) && options.validityDays > 0
      ? options.validityDays
      : CERT_VALIDITY_DAYS;

  const serialBytes = crypto.randomBytes(16);
  serialBytes[0] &= 0x7f;
  if (serialBytes[0] === 0) serialBytes[0] = 0x01;

  const sigAlgDer = derSequence([derOid(OID_SHA256_WITH_RSA), derNull()]);
  const nameDer = derSequence([
    derSet([
      derSequence([derOid(OID_COMMON_NAME), derUtf8String(CERT_COMMON_NAME)]),
    ]),
  ]);

  const notBefore = new Date();
  const notAfter = new Date(
    notBefore.getTime() + validityDays * 24 * 60 * 60 * 1000,
  );
  const validityDer = derSequence([derTime(notBefore), derTime(notAfter)]);

  // Basic Constraints: critical, CA:FALSE
  const basicConstraintsExt = derExtension(
    OID_BASIC_CONSTRAINTS,
    derSequence([]),
    true,
  );
  // Key Usage: critical, digitalSignature (bit 0) + keyEncipherment (bit 2) => 0xa0 with 5 unused bits
  const keyUsageExt = derExtension(
    OID_KEY_USAGE,
    derBitString(Buffer.from([0xa0]), 5),
    true,
  );
  // Extended Key Usage: serverAuth (1.3.6.1.5.5.7.3.1)
  const extKeyUsageExt = derExtension(
    OID_EXT_KEY_USAGE,
    derSequence([derOid(OID_EKU_SERVER_AUTH)]),
    false,
  );
  const sanExt = derExtension(
    OID_SUBJECT_ALT_NAME,
    encodeSanExtensionValue(sanList),
    false,
  );

  const extensionsDer = derContextExplicit(
    3,
    derSequence([basicConstraintsExt, keyUsageExt, extKeyUsageExt, sanExt]),
  );

  const tbsDer = derSequence([
    derContextExplicit(0, derInteger(2)), // X.509 v3
    derInteger(serialBytes),
    sigAlgDer,
    nameDer,
    validityDer,
    nameDer,
    spkiDer,
    extensionsDer,
  ]);

  const signer = crypto.createSign('sha256');
  signer.update(tbsDer);
  signer.end();
  const signature = signer.sign(privateKeyPem);

  const certDer = derSequence([tbsDer, sigAlgDer, derBitString(signature, 0)]);
  return {
    keyPem: privateKeyPem,
    certPem: formatPem('CERTIFICATE', certDer),
  };
}

function generateKeyPairAsync(type, options) {
  return new Promise((resolve, reject) => {
    crypto.generateKeyPair(type, options, (err, publicKey, privateKey) => {
      if (err) {
        reject(err);
        return;
      }
      resolve({ publicKey, privateKey });
    });
  });
}

/**
 * Generates an RSA-2048 SHA-256 self-signed X.509 v3 certificate in-process using Node.js crypto.
 * Compatible with Node.js >=20 with zero external or native dependencies.
 */
function generateSelfSignedCertInProcess(sanList, options = {}) {
  const { publicKey: spkiDer, privateKey: privateKeyPem } =
    crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'der' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
  return signSelfSignedCertFromKeyPair(
    spkiDer,
    privateKeyPem,
    sanList,
    options,
  );
}

/**
 * Asynchronously generates an RSA-2048 SHA-256 self-signed X.509 v3 certificate in-process
 * using crypto.generateKeyPair on the libuv thread pool before X.509 DER signing.
 */
async function generateSelfSignedCertInProcessAsync(sanList, options = {}) {
  const { publicKey: spkiDer, privateKey: privateKeyPem } =
    await generateKeyPairAsync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'der' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
  return signSelfSignedCertFromKeyPair(
    spkiDer,
    privateKeyPem,
    sanList,
    options,
  );
}

function formatOpensslFailureReason(err) {
  if (!err) return 'openssl failed';
  if (err.code === 'ENOENT') {
    return 'ENOENT: openssl executable not found on PATH';
  }
  if (err.code === 'ETIMEDOUT' || err.killed) {
    return 'ETIMEDOUT: openssl timed out while generating certificate';
  }
  if (Number.isInteger(err.status)) {
    return `EXIT_${err.status}: openssl exited with status ${err.status}`;
  }
  if (Number.isInteger(err.code)) {
    return `EXIT_${err.code}: openssl exited with status ${err.code}`;
  }
  if (typeof err.code === 'string' && err.code) {
    return `${err.code}: openssl certificate generation failed`;
  }
  return 'openssl certificate generation failed';
}

function formatTlsError(err, fallbackReason) {
  const code =
    (err && typeof err.code === 'string' && err.code) ||
    'TLS_CERT_GENERATION_FAILED';
  let baseMessage;
  switch (code) {
    case 'TLS_SYMLINK_REJECTED':
      baseMessage = 'Refused to use symlink in TLS certificate directory';
      break;
    case 'EACCES':
    case 'EPERM':
      baseMessage = 'Permission denied accessing TLS certificate directory';
      break;
    case 'EROFS':
      baseMessage = 'TLS certificate directory is on a read-only filesystem';
      break;
    case 'ENOSPC':
      baseMessage = 'Insufficient disk space to write TLS certificate';
      break;
    case 'ENOENT':
      baseMessage = 'TLS certificate directory or file could not be accessed';
      break;
    default:
      baseMessage =
        err && typeof err.tlsSafeMessage === 'string' && err.tlsSafeMessage
          ? err.tlsSafeMessage
          : `Failed to initialize TLS certificate (${code})`;
      break;
  }
  return {
    errorCode: code,
    errorMessage: fallbackReason
      ? `${baseMessage} (OpenSSL failed: ${fallbackReason})`
      : baseMessage,
  };
}

function writeFileAtomic(filePath, content, mode) {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const tmpPath = path.join(
    dir,
    `.${base}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`,
  );
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode });
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(tmpPath, mode);
      } catch {}
    }
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

async function writeFileAtomicAsync(filePath, content, mode) {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const tmpPath = path.join(
    dir,
    `.${base}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`,
  );
  try {
    await fs.promises.writeFile(tmpPath, content, { encoding: 'utf8', mode });
    if (process.platform !== 'win32') {
      try {
        await fs.promises.chmod(tmpPath, mode);
      } catch {}
    }
    await fs.promises.rename(tmpPath, filePath);
  } catch (err) {
    try {
      await fs.promises.unlink(tmpPath);
    } catch {}
    throw err;
  }
}

function buildOpensslArgs(keyPath, certPath, sanStr) {
  return [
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
    String(CERT_VALIDITY_DAYS),
    '-sha256',
    '-subj',
    `/CN=${CERT_COMMON_NAME}`,
    '-addext',
    `subjectAltName=${sanStr}`,
  ];
}

function runExecFileAsync(execFileImpl, bin, args, opts) {
  if (execFileImpl === execFile || execFileImpl.length >= 4) {
    return new Promise((resolve, reject) => {
      execFileImpl(bin, args, opts, (err) => {
        if (err) {
          reject(err);
          return;
        }
        resolve();
      });
    });
  }
  return Promise.resolve().then(() => execFileImpl(bin, args, opts));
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

function readCachedGenerator(certMetaPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(certMetaPath, 'utf8'));
    if (
      parsed &&
      (parsed.generator === 'openssl' ||
        parsed.generator === 'in_process_fallback')
    ) {
      return parsed.generator;
    }
  } catch {}
  return 'cached';
}

async function readCachedGeneratorAsync(certMetaPath) {
  try {
    const parsed = JSON.parse(await fs.promises.readFile(certMetaPath, 'utf8'));
    if (
      parsed &&
      (parsed.generator === 'openssl' ||
        parsed.generator === 'in_process_fallback')
    ) {
      return parsed.generator;
    }
  } catch {}
  return 'cached';
}

/**
 * Creates or loads a local self-signed X.509 certificate for HTTPS pairing & PWA/Share Target support.
 * Uses OpenSSL as the primary generator and automatically falls back to an in-process Node.js
 * X.509 v3 generator when OpenSSL is missing (ENOENT) or exits with an error.
 */
function ensureSelfSignedCert(ips, options = {}) {
  let fallbackReason = null;
  try {
    const sslDir = resolveSslDir(options);
    if (!isSymlinkSafe(sslDir)) {
      const symlinkErr = new Error('Symlink rejected');
      symlinkErr.code = 'TLS_SYMLINK_REJECTED';
      throw symlinkErr;
    }

    fs.mkdirSync(sslDir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(sslDir, 0o700);
      } catch {}
    }
    const keyPath = path.join(sslDir, 'key.pem');
    const certPath = path.join(sslDir, 'cert.pem');
    const metaPath = path.join(sslDir, 'ips.txt');
    const certMetaPath = path.join(sslDir, 'cert-meta.json');
    if (
      !isSymlinkSafe(keyPath) ||
      !isSymlinkSafe(certPath) ||
      !isSymlinkSafe(metaPath) ||
      !isSymlinkSafe(certMetaPath)
    ) {
      const symlinkErr = new Error('Symlink rejected');
      symlinkErr.code = 'TLS_SYMLINK_REJECTED';
      throw symlinkErr;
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
    let generator = null;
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
        } else {
          generator = readCachedGenerator(certMetaPath);
        }
      } catch {
        keyBuf = null;
        certBuf = null;
        certMeta = null;
      }
    }
    if (!keyBuf || !certBuf) {
      const execFileSyncImpl =
        typeof options.execFileSync === 'function'
          ? options.execFileSync
          : execFileSync;
      const opensslBin =
        typeof options.opensslBin === 'string' && options.opensslBin
          ? options.opensslBin
          : 'openssl';
      const useDefaultOpenssl =
        execFileSyncImpl === execFileSync && opensslBin === 'openssl';
      const opensslEnvKey = useDefaultOpenssl
        ? `${opensslBin}\0${process.env.PATH || ''}`
        : null;

      let generatedWithOpenssl = false;
      if (opensslEnvKey && unavailableOpensslKey === opensslEnvKey) {
        fallbackReason =
          'ENOENT: openssl executable not found on PATH (cached)';
      } else {
        try {
          execFileSyncImpl(
            opensslBin,
            buildOpensslArgs(keyPath, certPath, sanStr),
            { stdio: 'ignore', timeout: 10000 },
          );
          if (process.platform !== 'win32') {
            try {
              fs.chmodSync(keyPath, 0o600);
            } catch {}
          }
          generatedWithOpenssl = true;
          generator = 'openssl';
        } catch (opensslErr) {
          if (opensslEnvKey && opensslErr && opensslErr.code === 'ENOENT') {
            unavailableOpensslKey = opensslEnvKey;
          }
          fallbackReason = formatOpensslFailureReason(opensslErr);
        }
      }

      if (!generatedWithOpenssl) {
        const generated = generateSelfSignedCertInProcess(sanList);
        writeFileAtomic(keyPath, generated.keyPem, 0o600);
        writeFileAtomic(certPath, generated.certPem, 0o644);
        generator = 'in_process_fallback';
      }

      writeFileAtomic(metaPath, sanStr, 0o600);
      try {
        writeFileAtomic(certMetaPath, JSON.stringify({ generator }), 0o600);
      } catch {}

      keyBuf = fs.readFileSync(keyPath);
      certBuf = fs.readFileSync(certPath);
      certMeta = extractCertMetadata(certBuf);
      if (!certMeta) {
        const parseErr = new Error('Generated TLS certificate is invalid');
        parseErr.code = 'TLS_CERT_INVALID';
        parseErr.tlsSafeMessage = 'Generated TLS certificate failed validation';
        throw parseErr;
      }
    }

    cachedCertDir = sslDir;
    cachedCertInfo = certMeta
      ? {
          fingerprint256: certMeta.fingerprint256,
          validTo: certMeta.validTo,
          certPem: certMeta.certPem,
        }
      : null;

    lastTlsStatus = {
      status: 'ready',
      generator,
      fallbackReason,
      errorCode: null,
      errorMessage: null,
    };

    return {
      key: keyBuf,
      cert: certBuf,
      fingerprint256: cachedCertInfo?.fingerprint256 || null,
    };
  } catch (err) {
    const { errorCode, errorMessage } = formatTlsError(err, fallbackReason);
    lastTlsStatus = {
      status: 'error',
      generator: null,
      fallbackReason,
      errorCode,
      errorMessage,
    };
    return null;
  }
}

async function ensureSelfSignedCertAsyncImpl(sslDir, sanList, sanStr, options) {
  let fallbackReason = null;
  try {
    if (!(await isSymlinkSafeAsync(sslDir))) {
      const symlinkErr = new Error('Symlink rejected');
      symlinkErr.code = 'TLS_SYMLINK_REJECTED';
      throw symlinkErr;
    }

    await fs.promises.mkdir(sslDir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') {
      try {
        await fs.promises.chmod(sslDir, 0o700);
      } catch {}
    }

    const keyPath = path.join(sslDir, 'key.pem');
    const certPath = path.join(sslDir, 'cert.pem');
    const metaPath = path.join(sslDir, 'ips.txt');
    const certMetaPath = path.join(sslDir, 'cert-meta.json');
    const [keySafe, certSafe, metaSafe, certMetaSafe] = await Promise.all([
      isSymlinkSafeAsync(keyPath),
      isSymlinkSafeAsync(certPath),
      isSymlinkSafeAsync(metaPath),
      isSymlinkSafeAsync(certMetaPath),
    ]);
    if (!keySafe || !certSafe || !metaSafe || !certMetaSafe) {
      const symlinkErr = new Error('Symlink rejected');
      symlinkErr.code = 'TLS_SYMLINK_REJECTED';
      throw symlinkErr;
    }

    let prevSan = '';
    try {
      prevSan = (await fs.promises.readFile(metaPath, 'utf8')).trim();
    } catch {}

    let keyBuf = null;
    let certBuf = null;
    let certMeta = null;
    let generator = null;
    if (prevSan === sanStr) {
      try {
        if (process.platform !== 'win32') {
          try {
            await fs.promises.chmod(keyPath, 0o600);
          } catch {}
        }
        [keyBuf, certBuf] = await Promise.all([
          fs.promises.readFile(keyPath),
          fs.promises.readFile(certPath),
        ]);
        certMeta = extractCertMetadata(certBuf);
        if (!certMeta || certMeta.isExpiringSoon) {
          keyBuf = null;
          certBuf = null;
          certMeta = null;
        } else {
          generator = await readCachedGeneratorAsync(certMetaPath);
        }
      } catch {
        keyBuf = null;
        certBuf = null;
        certMeta = null;
      }
    }

    if (!keyBuf || !certBuf) {
      const execFileImpl =
        typeof options.execFile === 'function' ? options.execFile : execFile;
      const opensslBin =
        typeof options.opensslBin === 'string' && options.opensslBin
          ? options.opensslBin
          : 'openssl';
      const useDefaultOpenssl =
        execFileImpl === execFile && opensslBin === 'openssl';
      const opensslEnvKey = useDefaultOpenssl
        ? `${opensslBin}\0${process.env.PATH || ''}`
        : null;

      let generatedWithOpenssl = false;
      if (opensslEnvKey && unavailableOpensslKey === opensslEnvKey) {
        fallbackReason =
          'ENOENT: openssl executable not found on PATH (cached)';
      } else {
        try {
          await runExecFileAsync(
            execFileImpl,
            opensslBin,
            buildOpensslArgs(keyPath, certPath, sanStr),
            { timeout: 10000, windowsHide: true },
          );
          if (process.platform !== 'win32') {
            try {
              await fs.promises.chmod(keyPath, 0o600);
            } catch {}
          }
          generatedWithOpenssl = true;
          generator = 'openssl';
        } catch (opensslErr) {
          if (opensslEnvKey && opensslErr && opensslErr.code === 'ENOENT') {
            unavailableOpensslKey = opensslEnvKey;
          }
          fallbackReason = formatOpensslFailureReason(opensslErr);
        }
      }

      if (!generatedWithOpenssl) {
        const generated = await generateSelfSignedCertInProcessAsync(sanList);
        await writeFileAtomicAsync(keyPath, generated.keyPem, 0o600);
        await writeFileAtomicAsync(certPath, generated.certPem, 0o644);
        generator = 'in_process_fallback';
      }

      await writeFileAtomicAsync(metaPath, sanStr, 0o600);
      try {
        await writeFileAtomicAsync(
          certMetaPath,
          JSON.stringify({ generator }),
          0o600,
        );
      } catch {}

      [keyBuf, certBuf] = await Promise.all([
        fs.promises.readFile(keyPath),
        fs.promises.readFile(certPath),
      ]);
      certMeta = extractCertMetadata(certBuf);
      if (!certMeta) {
        const parseErr = new Error('Generated TLS certificate is invalid');
        parseErr.code = 'TLS_CERT_INVALID';
        parseErr.tlsSafeMessage = 'Generated TLS certificate failed validation';
        throw parseErr;
      }
    }

    cachedCertDir = sslDir;
    cachedCertInfo = certMeta
      ? {
          fingerprint256: certMeta.fingerprint256,
          validTo: certMeta.validTo,
          certPem: certMeta.certPem,
        }
      : null;

    lastTlsStatus = {
      status: 'ready',
      generator,
      fallbackReason,
      errorCode: null,
      errorMessage: null,
    };

    return {
      key: keyBuf,
      cert: certBuf,
      fingerprint256: cachedCertInfo?.fingerprint256 || null,
    };
  } catch (err) {
    const { errorCode, errorMessage } = formatTlsError(err, fallbackReason);
    lastTlsStatus = {
      status: 'error',
      generator: null,
      fallbackReason,
      errorCode,
      errorMessage,
    };
    return null;
  }
}

/**
 * Asynchronously creates or loads a local self-signed X.509 certificate without blocking
 * the Node.js event loop. Concurrent calls for the same certificate directory and SAN list
 * are coalesced onto a single in-flight operation.
 */
function ensureSelfSignedCertAsync(ips, options = {}) {
  const sslDir = resolveSslDir(options);
  const sanList = buildCertSanList(
    ips,
    options.hostname !== undefined ? options.hostname : os.hostname(),
  );
  const sanStr = sanList.join(',');
  const inflightKey = `${sslDir}\0${sanStr}`;

  const existing = inFlightCertPromises.get(inflightKey);
  if (existing) {
    return existing;
  }

  const promise = ensureSelfSignedCertAsyncImpl(
    sslDir,
    sanList,
    sanStr,
    options,
  ).finally(() => {
    if (inFlightCertPromises.get(inflightKey) === promise) {
      inFlightCertPromises.delete(inflightKey);
    }
  });
  inFlightCertPromises.set(inflightKey, promise);
  return promise;
}

/**
 * Returns structured TLS certificate bootstrap status without exposing private keys or host paths.
 */
function getTlsStatus() {
  return { ...lastTlsStatus };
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
  ensureSelfSignedCertAsync,
  generateSelfSignedCertInProcess,
  generateSelfSignedCertInProcessAsync,
  getLocalCertInfo,
  getTlsStatus,
};
