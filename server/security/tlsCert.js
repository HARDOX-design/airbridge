const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile, execFileSync } = require('child_process');
const { sanitizeMdnsLabel, isValidDnsName } = require('../lib/mdnsResponder');
const { getConfiguredOriginHosts } = require('./networkOrigin');

const IPV4_RE =
  /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const DOTTED_NUMERIC_RE = /^\d+(?:\.\d+){3}$/;

const CA_VALIDITY_DAYS = 3650;
const LEAF_VALIDITY_DAYS = 398;
const CERT_VALIDITY_DAYS = LEAF_VALIDITY_DAYS;
const CA_COMMON_NAME = 'AirBridge Local Root CA';
const CERT_COMMON_NAME = 'AirBridge Local';
const OID_SHA256_WITH_RSA = '1.2.840.113549.1.1.11';
const OID_COMMON_NAME = '2.5.4.3';
const OID_SUBJECT_KEY_IDENTIFIER = '2.5.29.14';
const OID_KEY_USAGE = '2.5.29.15';
const OID_SUBJECT_ALT_NAME = '2.5.29.17';
const OID_BASIC_CONSTRAINTS = '2.5.29.19';
const OID_AUTHORITY_KEY_IDENTIFIER = '2.5.29.35';
const OID_EXT_KEY_USAGE = '2.5.29.37';
const OID_EKU_SERVER_AUTH = '1.3.6.1.5.5.7.3.1';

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

function resolveCertPaths(sslDir) {
  return {
    caKeyPath: path.join(sslDir, 'ca-key.pem'),
    caCertPath: path.join(sslDir, 'ca-cert.pem'),
    keyPath: path.join(sslDir, 'key.pem'),
    certPath: path.join(sslDir, 'cert.pem'),
    metaPath: path.join(sslDir, 'ips.txt'),
    certMetaPath: path.join(sslDir, 'cert-meta.json'),
  };
}

function createSymlinkRejectedError() {
  const err = new Error('Symlink rejected');
  err.code = 'TLS_SYMLINK_REJECTED';
  return err;
}

function createCertInvalidError() {
  const err = new Error('Generated TLS certificate is invalid');
  err.code = 'TLS_CERT_INVALID';
  err.tlsSafeMessage = 'Generated TLS certificate failed validation';
  return err;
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

function readDerElement(buf, offset) {
  if (!Buffer.isBuffer(buf) || offset >= buf.length) {
    throw new Error('Unexpected end of DER buffer');
  }
  const tag = buf[offset];
  const lenByte = buf[offset + 1];
  let contentLength = 0;
  let headerLength = 2;
  if ((lenByte & 0x80) === 0) {
    contentLength = lenByte;
  } else {
    const numOctets = lenByte & 0x7f;
    if (numOctets === 0 || numOctets > 4) {
      throw new Error('Unsupported DER length encoding');
    }
    headerLength = 2 + numOctets;
    for (let i = 0; i < numOctets; i += 1) {
      contentLength = (contentLength << 8) | buf[offset + 2 + i];
    }
  }
  const contentOffset = offset + headerLength;
  const nextOffset = contentOffset + contentLength;
  if (nextOffset > buf.length) {
    throw new Error('DER element exceeds buffer bounds');
  }
  return { tag, headerLength, contentOffset, contentLength, nextOffset };
}

function extractSpkiPublicKeyBytes(spkiDer) {
  const outer = readDerElement(spkiDer, 0);
  if (outer.tag !== 0x30) {
    throw new Error('Expected SPKI SEQUENCE');
  }
  const algId = readDerElement(spkiDer, outer.contentOffset);
  const bitString = readDerElement(spkiDer, algId.nextOffset);
  if (bitString.tag !== 0x03 || bitString.contentLength < 1) {
    throw new Error('Expected SPKI subjectPublicKey BIT STRING');
  }
  // Skip the 1-byte unused-bits prefix of the BIT STRING
  return spkiDer.subarray(bitString.contentOffset + 1, bitString.nextOffset);
}

function computeSubjectKeyIdentifier(spkiDer) {
  const pubKeyBits = extractSpkiPublicKeyBytes(spkiDer);
  return crypto.createHash('sha1').update(pubKeyBits).digest();
}

function extractCertSubjectDer(certDer) {
  const certSeq = readDerElement(certDer, 0);
  const tbsSeq = readDerElement(certDer, certSeq.contentOffset);
  let pos = tbsSeq.contentOffset;
  let el = readDerElement(certDer, pos);
  // Skip optional [0] version
  if (el.tag === 0xa0) {
    pos = el.nextOffset;
    el = readDerElement(certDer, pos);
  }
  // serialNumber -> signature -> issuer -> validity -> subject
  for (let i = 0; i < 4; i += 1) {
    pos = el.nextOffset;
    el = readDerElement(certDer, pos);
  }
  return certDer.subarray(pos, el.nextOffset);
}

function encodeCommonNameDer(commonName) {
  return derSequence([
    derSet([derSequence([derOid(OID_COMMON_NAME), derUtf8String(commonName)])]),
  ]);
}

function encodeBasicConstraints(isCa, pathLen) {
  if (!isCa) {
    return derSequence([]);
  }
  const items = [derBoolean(true)];
  if (Number.isInteger(pathLen) && pathLen >= 0) {
    items.push(derInteger(pathLen));
  }
  return derSequence(items);
}

function encodeAuthorityKeyIdentifier(keyIdBytes) {
  return derSequence([derTag(0x80, keyIdBytes)]);
}

function generatePositiveSerialBytes() {
  const serialBytes = crypto.randomBytes(16);
  serialBytes[0] &= 0x7f;
  if (serialBytes[0] === 0) serialBytes[0] = 0x01;
  return serialBytes;
}

function signRootCaFromKeyPair(spkiDer, privateKeyPem, options = {}) {
  const validityDays =
    Number.isInteger(options.validityDays) && options.validityDays > 0
      ? options.validityDays
      : CA_VALIDITY_DAYS;

  const serialBytes = generatePositiveSerialBytes();
  const sigAlgDer = derSequence([derOid(OID_SHA256_WITH_RSA), derNull()]);
  const nameDer = encodeCommonNameDer(CA_COMMON_NAME);

  const notBefore = new Date();
  const notAfter = new Date(
    notBefore.getTime() + validityDays * 24 * 60 * 60 * 1000,
  );
  const validityDer = derSequence([derTime(notBefore), derTime(notAfter)]);

  const skiBytes = computeSubjectKeyIdentifier(spkiDer);

  // Basic Constraints: critical, CA:TRUE, pathlen:0
  const basicConstraintsExt = derExtension(
    OID_BASIC_CONSTRAINTS,
    encodeBasicConstraints(true, 0),
    true,
  );
  // Key Usage: critical, keyCertSign (bit 5) + cRLSign (bit 6) => 0x06 with 1 unused bit
  const keyUsageExt = derExtension(
    OID_KEY_USAGE,
    derBitString(Buffer.from([0x06]), 1),
    true,
  );
  const skiExt = derExtension(
    OID_SUBJECT_KEY_IDENTIFIER,
    derOctetString(skiBytes),
    false,
  );
  const akiExt = derExtension(
    OID_AUTHORITY_KEY_IDENTIFIER,
    encodeAuthorityKeyIdentifier(skiBytes),
    false,
  );

  const extensionsDer = derContextExplicit(
    3,
    derSequence([basicConstraintsExt, keyUsageExt, skiExt, akiExt]),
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

function signLeafCertFromKeyPair(
  leafSpkiDer,
  leafPrivateKeyPem,
  caCertPem,
  caPrivateKeyPem,
  sanList,
  options = {},
) {
  const requestedDays =
    Number.isInteger(options.validityDays) && options.validityDays > 0
      ? options.validityDays
      : LEAF_VALIDITY_DAYS;
  const validityDays = Math.min(requestedDays, LEAF_VALIDITY_DAYS);

  const caX509 = new crypto.X509Certificate(caCertPem);
  const caSpkiDer = caX509.publicKey.export({ type: 'spki', format: 'der' });
  const caSkiBytes = computeSubjectKeyIdentifier(caSpkiDer);
  const leafSkiBytes = computeSubjectKeyIdentifier(leafSpkiDer);
  const issuerNameDer = extractCertSubjectDer(caX509.raw);
  const subjectNameDer = encodeCommonNameDer(CERT_COMMON_NAME);

  const serialBytes = generatePositiveSerialBytes();
  const sigAlgDer = derSequence([derOid(OID_SHA256_WITH_RSA), derNull()]);

  const notBefore = new Date();
  const notAfter = new Date(
    notBefore.getTime() + validityDays * 24 * 60 * 60 * 1000,
  );
  const validityDer = derSequence([derTime(notBefore), derTime(notAfter)]);

  // Basic Constraints: critical, CA:FALSE
  const basicConstraintsExt = derExtension(
    OID_BASIC_CONSTRAINTS,
    encodeBasicConstraints(false),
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
  const skiExt = derExtension(
    OID_SUBJECT_KEY_IDENTIFIER,
    derOctetString(leafSkiBytes),
    false,
  );
  const akiExt = derExtension(
    OID_AUTHORITY_KEY_IDENTIFIER,
    encodeAuthorityKeyIdentifier(caSkiBytes),
    false,
  );
  const sanExt = derExtension(
    OID_SUBJECT_ALT_NAME,
    encodeSanExtensionValue(sanList),
    false,
  );

  const extensionsDer = derContextExplicit(
    3,
    derSequence([
      basicConstraintsExt,
      keyUsageExt,
      extKeyUsageExt,
      skiExt,
      akiExt,
      sanExt,
    ]),
  );

  const tbsDer = derSequence([
    derContextExplicit(0, derInteger(2)), // X.509 v3
    derInteger(serialBytes),
    sigAlgDer,
    issuerNameDer,
    validityDer,
    subjectNameDer,
    leafSpkiDer,
    extensionsDer,
  ]);

  const signer = crypto.createSign('sha256');
  signer.update(tbsDer);
  signer.end();
  const signature = signer.sign(caPrivateKeyPem);

  const certDer = derSequence([tbsDer, sigAlgDer, derBitString(signature, 0)]);
  return {
    keyPem: leafPrivateKeyPem,
    certPem: formatPem('CERTIFICATE', certDer),
  };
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

function createRsa2048KeyPairOptions() {
  return {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  };
}

function generateRootCaInProcess(options = {}) {
  const { publicKey: spkiDer, privateKey: privateKeyPem } =
    crypto.generateKeyPairSync('rsa', createRsa2048KeyPairOptions());
  return signRootCaFromKeyPair(spkiDer, privateKeyPem, options);
}

async function generateRootCaInProcessAsync(options = {}) {
  const { publicKey: spkiDer, privateKey: privateKeyPem } =
    await generateKeyPairAsync('rsa', createRsa2048KeyPairOptions());
  return signRootCaFromKeyPair(spkiDer, privateKeyPem, options);
}

function generateLeafCertInProcess(
  caCertPem,
  caPrivateKeyPem,
  sanList,
  options = {},
) {
  const { publicKey: spkiDer, privateKey: privateKeyPem } =
    crypto.generateKeyPairSync('rsa', createRsa2048KeyPairOptions());
  return signLeafCertFromKeyPair(
    spkiDer,
    privateKeyPem,
    caCertPem,
    caPrivateKeyPem,
    sanList,
    options,
  );
}

async function generateLeafCertInProcessAsync(
  caCertPem,
  caPrivateKeyPem,
  sanList,
  options = {},
) {
  const { publicKey: spkiDer, privateKey: privateKeyPem } =
    await generateKeyPairAsync('rsa', createRsa2048KeyPairOptions());
  return signLeafCertFromKeyPair(
    spkiDer,
    privateKeyPem,
    caCertPem,
    caPrivateKeyPem,
    sanList,
    options,
  );
}

function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function deriveDeterministicUuid(seed) {
  const hash = crypto.createHash('sha256').update(seed).digest();
  // Set RFC 4122 version 5 and variant bits for valid Apple profile UUIDs
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex').toUpperCase();
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function pemToBase64Der(certPem) {
  const raw = Buffer.isBuffer(certPem)
    ? certPem.toString('utf8')
    : String(certPem || '');
  const match = raw.match(
    /-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/,
  );
  if (!match) return null;
  const cleanB64 = match[1].replace(/\s+/g, '');
  if (!cleanB64) return null;
  return cleanB64;
}

/**
 * Builds an Apple Configuration Profile (.mobileconfig) XML plist embedding
 * the DER-encoded AirBridge Local Root CA with deterministic host-scoped UUIDs.
 */
function buildMobileConfigProfile(caCertPem, options = {}) {
  const base64Der = pemToBase64Der(caCertPem);
  if (!base64Der) {
    return null;
  }
  const derBuf = Buffer.from(base64Der, 'base64');
  const fingerprint =
    (typeof options.fingerprint256 === 'string' &&
      options.fingerprint256.trim()) ||
    crypto.createHash('sha256').update(derBuf).digest('hex').toUpperCase();
  const shortId = crypto
    .createHash('sha256')
    .update(fingerprint)
    .digest('hex')
    .slice(0, 12);
  const profileUuid = deriveDeterministicUuid(
    `airbridge-mobileconfig-profile:${fingerprint}`,
  );
  const certPayloadUuid = deriveDeterministicUuid(
    `airbridge-mobileconfig-cert:${fingerprint}`,
  );

  const rawHost =
    typeof options.hostname === 'string' ? options.hostname.trim() : '';
  const displayName = rawHost
    ? `AirBridge Local CA (${rawHost})`
    : 'AirBridge Local CA';
  const wrappedB64 = (base64Der.match(/.{1,64}/g) || []).join('\n        ');

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>PayloadContent</key>',
    '  <array>',
    '    <dict>',
    '      <key>PayloadCertificateFileName</key>',
    '      <string>airbridge-root-ca.cer</string>',
    '      <key>PayloadContent</key>',
    '      <data>',
    `        ${wrappedB64}`,
    '      </data>',
    '      <key>PayloadDescription</key>',
    '      <string>Adds the AirBridge Local Root CA certificate so this device trusts local AirBridge HTTPS connections.</string>',
    '      <key>PayloadDisplayName</key>',
    `      <string>${escapeXml(CA_COMMON_NAME)}</string>`,
    '      <key>PayloadIdentifier</key>',
    `      <string>local.airbridge.ca.${shortId}.root</string>`,
    '      <key>PayloadOrganization</key>',
    '      <string>AirBridge</string>',
    '      <key>PayloadType</key>',
    '      <string>com.apple.security.root</string>',
    '      <key>PayloadUUID</key>',
    `      <string>${certPayloadUuid}</string>`,
    '      <key>PayloadVersion</key>',
    '      <integer>1</integer>',
    '    </dict>',
    '  </array>',
    '  <key>PayloadDescription</key>',
    '  <string>Installs the AirBridge Local Root CA so Safari and installed AirBridge web apps trust local HTTPS connections across LAN IP changes.</string>',
    '  <key>PayloadDisplayName</key>',
    `  <string>${escapeXml(displayName)}</string>`,
    '  <key>PayloadIdentifier</key>',
    `  <string>local.airbridge.ca.${shortId}</string>`,
    '  <key>PayloadOrganization</key>',
    '  <string>AirBridge</string>',
    '  <key>PayloadRemovalDisallowed</key>',
    '  <false/>',
    '  <key>PayloadType</key>',
    '  <string>Configuration</string>',
    '  <key>PayloadUUID</key>',
    `  <string>${profileUuid}</string>`,
    '  <key>PayloadVersion</key>',
    '  <integer>1</integer>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

/**
 * Generates an RSA-2048 SHA-256 self-signed X.509 v3 certificate in-process using Node.js crypto.
 * Compatible with Node.js >=20 with zero external or native dependencies.
 */
function generateSelfSignedCertInProcess(sanList, options = {}) {
  const { publicKey: spkiDer, privateKey: privateKeyPem } =
    crypto.generateKeyPairSync('rsa', createRsa2048KeyPairOptions());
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
    await generateKeyPairAsync('rsa', createRsa2048KeyPairOptions());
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

function buildAtomicTempPath(filePath) {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  return path.join(
    dir,
    `.${base}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`,
  );
}

function writeFileAtomic(filePath, content, mode) {
  const tmpPath = buildAtomicTempPath(filePath);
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
  const tmpPath = buildAtomicTempPath(filePath);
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

function buildOpensslCaArgs(caKeyPath, caCertPath) {
  return [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    caKeyPath,
    '-out',
    caCertPath,
    '-days',
    String(CA_VALIDITY_DAYS),
    '-sha256',
    '-subj',
    `/CN=${CA_COMMON_NAME}`,
    '-addext',
    'basicConstraints=critical,CA:TRUE,pathlen:0',
    '-addext',
    'keyUsage=critical,keyCertSign,cRLSign',
    '-addext',
    'subjectKeyIdentifier=hash',
    '-addext',
    'authorityKeyIdentifier=keyid:always',
  ];
}

function buildOpensslLeafCsrArgs(keyPath, csrPath) {
  return [
    'req',
    '-new',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    keyPath,
    '-out',
    csrPath,
    '-sha256',
    '-subj',
    `/CN=${CERT_COMMON_NAME}`,
  ];
}

function buildOpensslLeafExtContent(sanStr) {
  return [
    'basicConstraints=critical,CA:FALSE',
    'keyUsage=critical,digitalSignature,keyEncipherment',
    'extendedKeyUsage=serverAuth',
    'subjectKeyIdentifier=hash',
    'authorityKeyIdentifier=keyid,issuer',
    `subjectAltName=${sanStr}`,
    '',
  ].join('\n');
}

function buildOpensslLeafSignArgs(
  csrPath,
  caCertPath,
  caKeyPath,
  leafCertPath,
  extPath,
  serialHex,
) {
  return [
    'x509',
    '-req',
    '-in',
    csrPath,
    '-CA',
    caCertPath,
    '-CAkey',
    caKeyPath,
    '-set_serial',
    `0x${serialHex}`,
    '-out',
    leafCertPath,
    '-days',
    String(LEAF_VALIDITY_DAYS),
    '-sha256',
    '-extfile',
    extPath,
  ];
}

function buildCertChainPem(leafCertPem, caCertPem) {
  const leafStr = (
    Buffer.isBuffer(leafCertPem) ? leafCertPem.toString('utf8') : leafCertPem
  ).trim();
  const caStr = (
    Buffer.isBuffer(caCertPem) ? caCertPem.toString('utf8') : caCertPem
  ).trim();
  return `${leafStr}\n${caStr}\n`;
}

function extractFirstPemCert(pemInput) {
  const str = Buffer.isBuffer(pemInput)
    ? pemInput.toString('utf8')
    : String(pemInput || '');
  const match = str.match(
    /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/,
  );
  return match ? `${match[0]}\n` : str;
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
    const firstPem = extractFirstPemCert(certBuf);
    const cert = new crypto.X509Certificate(firstPem);
    const validToMs = Date.parse(cert.validTo);
    const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
    const isExpiringSoon =
      Number.isFinite(validToMs) && validToMs - Date.now() < thirtyDaysMs;
    return {
      fingerprint256: cert.fingerprint256 || null,
      validTo: cert.validTo || null,
      isExpiringSoon,
      ca: Boolean(cert.ca),
      x509: cert,
      certPem: firstPem,
    };
  } catch {
    return null;
  }
}

/**
 * Builds the deduplicated OpenSSL subjectAltName list including IPv4 addresses,
 * localhost, sanitized `<hostname>.local`, valid raw OS hostname entries, and
 * configured public/allowed origin hosts.
 */
function buildCertSanList(
  ips,
  rawHostname = os.hostname(),
  extraHosts = getConfiguredOriginHosts(),
) {
  const safeIps = Array.isArray(ips)
    ? ips.filter((addr) => typeof addr === 'string' && IPV4_RE.test(addr))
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
  if (Array.isArray(extraHosts)) {
    for (const rawExtra of extraHosts) {
      if (typeof rawExtra !== 'string') continue;
      const cleanHost = rawExtra.trim().toLowerCase().replace(/\.$/, '');
      if (!cleanHost || cleanHost.includes('*')) continue;
      if (IPV4_RE.test(cleanHost)) {
        sanList.push(`IP:${cleanHost}`);
      } else if (
        !DOTTED_NUMERIC_RE.test(cleanHost) &&
        isValidDnsName(cleanHost)
      ) {
        sanList.push(`DNS:${cleanHost}`);
      }
    }
  }
  return Array.from(new Set(sanList));
}

function parseCachedGenerator(rawJson) {
  try {
    const parsed = JSON.parse(rawJson);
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

function readCachedGenerator(certMetaPath) {
  try {
    return parseCachedGenerator(fs.readFileSync(certMetaPath, 'utf8'));
  } catch {
    return 'cached';
  }
}

async function readCachedGeneratorAsync(certMetaPath) {
  try {
    return parseCachedGenerator(
      await fs.promises.readFile(certMetaPath, 'utf8'),
    );
  } catch {
    return 'cached';
  }
}

function resolveCertSanContext(ips, options = {}) {
  const opts = options || {};
  const sanList = buildCertSanList(
    ips,
    opts.hostname !== undefined ? opts.hostname : os.hostname(),
    opts.extraHosts !== undefined
      ? opts.extraHosts
      : getConfiguredOriginHosts(),
  );
  return { sanList, sanStr: sanList.join(',') };
}

function resolveOpensslContext(options, useDefaultExec) {
  const opts = options || {};
  const opensslBin =
    typeof opts.opensslBin === 'string' && opts.opensslBin
      ? opts.opensslBin
      : 'openssl';
  const opensslEnvKey =
    useDefaultExec && opensslBin === 'openssl'
      ? `${opensslBin}\0${process.env.PATH || ''}`
      : null;
  const cachedUnavailableReason =
    opensslEnvKey && unavailableOpensslKey === opensslEnvKey
      ? 'ENOENT: openssl executable not found on PATH (cached)'
      : null;
  return { opensslBin, opensslEnvKey, cachedUnavailableReason };
}

function recordOpensslFailure(opensslEnvKey, opensslErr) {
  if (opensslEnvKey && opensslErr && opensslErr.code === 'ENOENT') {
    unavailableOpensslKey = opensslEnvKey;
  }
  return formatOpensslFailureReason(opensslErr);
}

function validateCaCertAndKey(caCertBuf, caKeyBuf) {
  const caMeta = extractCertMetadata(caCertBuf);
  if (!caMeta || !caMeta.ca || caMeta.isExpiringSoon) {
    return null;
  }
  try {
    const privKey = crypto.createPrivateKey(caKeyBuf);
    if (!caMeta.x509.checkPrivateKey(privKey)) {
      return null;
    }
  } catch {
    return null;
  }
  return caMeta;
}

function validateLeafCertAgainstCa(certBuf, keyBuf, caMeta) {
  if (!caMeta || !caMeta.x509) return null;
  const leafMeta = extractCertMetadata(certBuf);
  if (!leafMeta || leafMeta.ca || leafMeta.isExpiringSoon) {
    return null;
  }
  try {
    if (!leafMeta.x509.verify(caMeta.x509.publicKey)) {
      return null;
    }
    const privKey = crypto.createPrivateKey(keyBuf);
    if (!leafMeta.x509.checkPrivateKey(privKey)) {
      return null;
    }
  } catch {
    return null;
  }
  return leafMeta;
}

function cleanupTempFilesSync(paths) {
  for (const p of paths) {
    try {
      fs.unlinkSync(p);
    } catch {}
  }
}

async function cleanupTempFilesAsync(paths) {
  await Promise.all(
    paths.map(async (p) => {
      try {
        await fs.promises.unlink(p);
      } catch {}
    }),
  );
}

function commitTlsReadyState(
  sslDir,
  keyBuf,
  certBuf,
  caCertBuf,
  leafMeta,
  caMeta,
  generator,
  fallbackReason,
) {
  cachedCertDir = sslDir;
  cachedCertInfo = caMeta
    ? {
        fingerprint256: caMeta.fingerprint256,
        caFingerprint256: caMeta.fingerprint256,
        leafFingerprint256: leafMeta?.fingerprint256 || null,
        validTo: leafMeta?.validTo || caMeta.validTo,
        caValidTo: caMeta.validTo,
        certPem: caMeta.certPem,
        caCertPem: caMeta.certPem,
        leafCertPem: leafMeta?.certPem || null,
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
    ca: caCertBuf,
    fingerprint256: leafMeta?.fingerprint256 || null,
    caFingerprint256: caMeta?.fingerprint256 || null,
    leafFingerprint256: leafMeta?.fingerprint256 || null,
  };
}

function commitTlsErrorState(err, fallbackReason) {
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

/**
 * Creates or loads a persistent local Root CA and a CA-signed leaf X.509 certificate
 * for HTTPS pairing & PWA/Share Target support.
 * Uses OpenSSL as the primary generator and automatically falls back to an in-process Node.js
 * X.509 v3 generator when OpenSSL is missing (ENOENT) or exits with an error.
 */
function ensureSelfSignedCert(ips, options = {}) {
  let fallbackReason = null;
  try {
    const sslDir = resolveSslDir(options);
    if (!isSymlinkSafe(sslDir)) {
      throw createSymlinkRejectedError();
    }

    fs.mkdirSync(sslDir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(sslDir, 0o700);
      } catch {}
    }

    const { caKeyPath, caCertPath, keyPath, certPath, metaPath, certMetaPath } =
      resolveCertPaths(sslDir);
    if (
      !isSymlinkSafe(caKeyPath) ||
      !isSymlinkSafe(caCertPath) ||
      !isSymlinkSafe(keyPath) ||
      !isSymlinkSafe(certPath) ||
      !isSymlinkSafe(metaPath) ||
      !isSymlinkSafe(certMetaPath)
    ) {
      throw createSymlinkRejectedError();
    }

    const { sanList, sanStr } = resolveCertSanContext(ips, options);

    const execFileSyncImpl =
      typeof options.execFileSync === 'function'
        ? options.execFileSync
        : execFileSync;
    const { opensslBin, opensslEnvKey, cachedUnavailableReason } =
      resolveOpensslContext(options, execFileSyncImpl === execFileSync);
    let opensslFailedThisCall = Boolean(cachedUnavailableReason);
    if (cachedUnavailableReason) {
      fallbackReason = cachedUnavailableReason;
    }

    // 1. Load or create persistent local Root CA
    let caKeyBuf = null;
    let caCertBuf = null;
    let caMeta = null;
    let generator = null;
    try {
      if (process.platform !== 'win32') {
        try {
          fs.chmodSync(caKeyPath, 0o600);
        } catch {}
      }
      caKeyBuf = fs.readFileSync(caKeyPath);
      caCertBuf = fs.readFileSync(caCertPath);
      caMeta = validateCaCertAndKey(caCertBuf, caKeyBuf);
      if (!caMeta) {
        caKeyBuf = null;
        caCertBuf = null;
      }
    } catch {
      caKeyBuf = null;
      caCertBuf = null;
      caMeta = null;
    }

    if (!caKeyBuf || !caCertBuf || !caMeta) {
      let caGeneratedWithOpenssl = false;
      if (!opensslFailedThisCall) {
        const tmpCaKey = buildAtomicTempPath(caKeyPath);
        const tmpCaCert = buildAtomicTempPath(caCertPath);
        try {
          execFileSyncImpl(
            opensslBin,
            buildOpensslCaArgs(tmpCaKey, tmpCaCert),
            { stdio: 'ignore', timeout: 10000 },
          );
          if (process.platform !== 'win32') {
            try {
              fs.chmodSync(tmpCaKey, 0o600);
              fs.chmodSync(tmpCaCert, 0o644);
            } catch {}
          }
          fs.renameSync(tmpCaKey, caKeyPath);
          fs.renameSync(tmpCaCert, caCertPath);
          caGeneratedWithOpenssl = true;
          generator = 'openssl';
        } catch (opensslErr) {
          cleanupTempFilesSync([tmpCaKey, tmpCaCert]);
          opensslFailedThisCall = true;
          fallbackReason = recordOpensslFailure(opensslEnvKey, opensslErr);
        }
      }

      if (!caGeneratedWithOpenssl) {
        const generatedCa = generateRootCaInProcess();
        writeFileAtomic(caKeyPath, generatedCa.keyPem, 0o600);
        writeFileAtomic(caCertPath, generatedCa.certPem, 0o644);
        generator = 'in_process_fallback';
      }

      caKeyBuf = fs.readFileSync(caKeyPath);
      caCertBuf = fs.readFileSync(caCertPath);
      caMeta = validateCaCertAndKey(caCertBuf, caKeyBuf);
      if (!caMeta) {
        throw createCertInvalidError();
      }
    }

    // 2. Load or sign leaf server certificate using the persisted Root CA
    let prevSan = '';
    try {
      prevSan = fs.readFileSync(metaPath, 'utf8').trim();
    } catch {}

    let keyBuf = null;
    let certBuf = null;
    let leafMeta = null;
    if (prevSan === sanStr) {
      try {
        if (process.platform !== 'win32') {
          try {
            fs.chmodSync(keyPath, 0o600);
          } catch {}
        }
        keyBuf = fs.readFileSync(keyPath);
        certBuf = fs.readFileSync(certPath);
        leafMeta = validateLeafCertAgainstCa(certBuf, keyBuf, caMeta);
        if (!leafMeta) {
          keyBuf = null;
          certBuf = null;
        } else {
          // Ensure cert.pem serves the full leaf + Root CA chain
          const expectedChain = buildCertChainPem(
            leafMeta.certPem,
            caMeta.certPem,
          );
          if (certBuf.toString('utf8').trim() !== expectedChain.trim()) {
            writeFileAtomic(certPath, expectedChain, 0o644);
            certBuf = Buffer.from(expectedChain, 'utf8');
          }
          if (!generator) {
            generator = readCachedGenerator(certMetaPath);
          }
        }
      } catch {
        keyBuf = null;
        certBuf = null;
        leafMeta = null;
      }
    }

    if (!keyBuf || !certBuf || !leafMeta) {
      let leafGeneratedWithOpenssl = false;
      if (!opensslFailedThisCall) {
        const tmpKey = buildAtomicTempPath(keyPath);
        const tmpCsr = buildAtomicTempPath(path.join(sslDir, 'leaf.csr'));
        const tmpExt = buildAtomicTempPath(path.join(sslDir, 'leaf.ext'));
        const tmpLeafCert = buildAtomicTempPath(certPath);
        try {
          execFileSyncImpl(
            opensslBin,
            buildOpensslLeafCsrArgs(tmpKey, tmpCsr),
            { stdio: 'ignore', timeout: 10000 },
          );
          fs.writeFileSync(tmpExt, buildOpensslLeafExtContent(sanStr), {
            encoding: 'utf8',
            mode: 0o600,
          });
          const serialHex = generatePositiveSerialBytes().toString('hex');
          execFileSyncImpl(
            opensslBin,
            buildOpensslLeafSignArgs(
              tmpCsr,
              caCertPath,
              caKeyPath,
              tmpLeafCert,
              tmpExt,
              serialHex,
            ),
            { stdio: 'ignore', timeout: 10000 },
          );
          const leafPem = fs.readFileSync(tmpLeafCert, 'utf8');
          const chainPem = buildCertChainPem(leafPem, caMeta.certPem);
          if (process.platform !== 'win32') {
            try {
              fs.chmodSync(tmpKey, 0o600);
            } catch {}
          }
          fs.renameSync(tmpKey, keyPath);
          writeFileAtomic(certPath, chainPem, 0o644);
          cleanupTempFilesSync([tmpCsr, tmpExt, tmpLeafCert]);
          leafGeneratedWithOpenssl = true;
          generator = 'openssl';
        } catch (opensslErr) {
          cleanupTempFilesSync([tmpKey, tmpCsr, tmpExt, tmpLeafCert]);
          opensslFailedThisCall = true;
          fallbackReason = recordOpensslFailure(opensslEnvKey, opensslErr);
        }
      }

      if (!leafGeneratedWithOpenssl) {
        const generatedLeaf = generateLeafCertInProcess(
          caMeta.certPem,
          caKeyBuf.toString('utf8'),
          sanList,
        );
        const chainPem = buildCertChainPem(
          generatedLeaf.certPem,
          caMeta.certPem,
        );
        writeFileAtomic(keyPath, generatedLeaf.keyPem, 0o600);
        writeFileAtomic(certPath, chainPem, 0o644);
        generator = 'in_process_fallback';
      }

      writeFileAtomic(metaPath, sanStr, 0o600);
      try {
        writeFileAtomic(certMetaPath, JSON.stringify({ generator }), 0o600);
      } catch {}

      keyBuf = fs.readFileSync(keyPath);
      certBuf = fs.readFileSync(certPath);
      leafMeta = validateLeafCertAgainstCa(certBuf, keyBuf, caMeta);
      if (!leafMeta) {
        throw createCertInvalidError();
      }
    }

    return commitTlsReadyState(
      sslDir,
      keyBuf,
      certBuf,
      caCertBuf,
      leafMeta,
      caMeta,
      generator,
      fallbackReason,
    );
  } catch (err) {
    return commitTlsErrorState(err, fallbackReason);
  }
}

async function ensureSelfSignedCertAsyncImpl(sslDir, sanList, sanStr, options) {
  let fallbackReason = null;
  try {
    if (!(await isSymlinkSafeAsync(sslDir))) {
      throw createSymlinkRejectedError();
    }

    await fs.promises.mkdir(sslDir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') {
      try {
        await fs.promises.chmod(sslDir, 0o700);
      } catch {}
    }

    const { caKeyPath, caCertPath, keyPath, certPath, metaPath, certMetaPath } =
      resolveCertPaths(sslDir);
    const [caKeySafe, caCertSafe, keySafe, certSafe, metaSafe, certMetaSafe] =
      await Promise.all([
        isSymlinkSafeAsync(caKeyPath),
        isSymlinkSafeAsync(caCertPath),
        isSymlinkSafeAsync(keyPath),
        isSymlinkSafeAsync(certPath),
        isSymlinkSafeAsync(metaPath),
        isSymlinkSafeAsync(certMetaPath),
      ]);
    if (
      !caKeySafe ||
      !caCertSafe ||
      !keySafe ||
      !certSafe ||
      !metaSafe ||
      !certMetaSafe
    ) {
      throw createSymlinkRejectedError();
    }

    const execFileImpl =
      typeof options.execFile === 'function' ? options.execFile : execFile;
    const { opensslBin, opensslEnvKey, cachedUnavailableReason } =
      resolveOpensslContext(options, execFileImpl === execFile);
    let opensslFailedThisCall = Boolean(cachedUnavailableReason);
    if (cachedUnavailableReason) {
      fallbackReason = cachedUnavailableReason;
    }

    // 1. Load or create persistent local Root CA
    let caKeyBuf = null;
    let caCertBuf = null;
    let caMeta = null;
    let generator = null;
    try {
      if (process.platform !== 'win32') {
        try {
          await fs.promises.chmod(caKeyPath, 0o600);
        } catch {}
      }
      [caKeyBuf, caCertBuf] = await Promise.all([
        fs.promises.readFile(caKeyPath),
        fs.promises.readFile(caCertPath),
      ]);
      caMeta = validateCaCertAndKey(caCertBuf, caKeyBuf);
      if (!caMeta) {
        caKeyBuf = null;
        caCertBuf = null;
      }
    } catch {
      caKeyBuf = null;
      caCertBuf = null;
      caMeta = null;
    }

    if (!caKeyBuf || !caCertBuf || !caMeta) {
      let caGeneratedWithOpenssl = false;
      if (!opensslFailedThisCall) {
        const tmpCaKey = buildAtomicTempPath(caKeyPath);
        const tmpCaCert = buildAtomicTempPath(caCertPath);
        try {
          await runExecFileAsync(
            execFileImpl,
            opensslBin,
            buildOpensslCaArgs(tmpCaKey, tmpCaCert),
            { timeout: 10000, windowsHide: true },
          );
          if (process.platform !== 'win32') {
            try {
              await fs.promises.chmod(tmpCaKey, 0o600);
              await fs.promises.chmod(tmpCaCert, 0o644);
            } catch {}
          }
          await fs.promises.rename(tmpCaKey, caKeyPath);
          await fs.promises.rename(tmpCaCert, caCertPath);
          caGeneratedWithOpenssl = true;
          generator = 'openssl';
        } catch (opensslErr) {
          await cleanupTempFilesAsync([tmpCaKey, tmpCaCert]);
          opensslFailedThisCall = true;
          fallbackReason = recordOpensslFailure(opensslEnvKey, opensslErr);
        }
      }

      if (!caGeneratedWithOpenssl) {
        const generatedCa = await generateRootCaInProcessAsync();
        await writeFileAtomicAsync(caKeyPath, generatedCa.keyPem, 0o600);
        await writeFileAtomicAsync(caCertPath, generatedCa.certPem, 0o644);
        generator = 'in_process_fallback';
      }

      [caKeyBuf, caCertBuf] = await Promise.all([
        fs.promises.readFile(caKeyPath),
        fs.promises.readFile(caCertPath),
      ]);
      caMeta = validateCaCertAndKey(caCertBuf, caKeyBuf);
      if (!caMeta) {
        throw createCertInvalidError();
      }
    }

    // 2. Load or sign leaf server certificate using the persisted Root CA
    let prevSan = '';
    try {
      prevSan = (await fs.promises.readFile(metaPath, 'utf8')).trim();
    } catch {}

    let keyBuf = null;
    let certBuf = null;
    let leafMeta = null;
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
        leafMeta = validateLeafCertAgainstCa(certBuf, keyBuf, caMeta);
        if (!leafMeta) {
          keyBuf = null;
          certBuf = null;
        } else {
          const expectedChain = buildCertChainPem(
            leafMeta.certPem,
            caMeta.certPem,
          );
          if (certBuf.toString('utf8').trim() !== expectedChain.trim()) {
            await writeFileAtomicAsync(certPath, expectedChain, 0o644);
            certBuf = Buffer.from(expectedChain, 'utf8');
          }
          if (!generator) {
            generator = await readCachedGeneratorAsync(certMetaPath);
          }
        }
      } catch {
        keyBuf = null;
        certBuf = null;
        leafMeta = null;
      }
    }

    if (!keyBuf || !certBuf || !leafMeta) {
      let leafGeneratedWithOpenssl = false;
      if (!opensslFailedThisCall) {
        const tmpKey = buildAtomicTempPath(keyPath);
        const tmpCsr = buildAtomicTempPath(path.join(sslDir, 'leaf.csr'));
        const tmpExt = buildAtomicTempPath(path.join(sslDir, 'leaf.ext'));
        const tmpLeafCert = buildAtomicTempPath(certPath);
        try {
          await runExecFileAsync(
            execFileImpl,
            opensslBin,
            buildOpensslLeafCsrArgs(tmpKey, tmpCsr),
            { timeout: 10000, windowsHide: true },
          );
          await fs.promises.writeFile(
            tmpExt,
            buildOpensslLeafExtContent(sanStr),
            { encoding: 'utf8', mode: 0o600 },
          );
          const serialHex = generatePositiveSerialBytes().toString('hex');
          await runExecFileAsync(
            execFileImpl,
            opensslBin,
            buildOpensslLeafSignArgs(
              tmpCsr,
              caCertPath,
              caKeyPath,
              tmpLeafCert,
              tmpExt,
              serialHex,
            ),
            { timeout: 10000, windowsHide: true },
          );
          const leafPem = await fs.promises.readFile(tmpLeafCert, 'utf8');
          const chainPem = buildCertChainPem(leafPem, caMeta.certPem);
          if (process.platform !== 'win32') {
            try {
              await fs.promises.chmod(tmpKey, 0o600);
            } catch {}
          }
          await fs.promises.rename(tmpKey, keyPath);
          await writeFileAtomicAsync(certPath, chainPem, 0o644);
          await cleanupTempFilesAsync([tmpCsr, tmpExt, tmpLeafCert]);
          leafGeneratedWithOpenssl = true;
          generator = 'openssl';
        } catch (opensslErr) {
          await cleanupTempFilesAsync([tmpKey, tmpCsr, tmpExt, tmpLeafCert]);
          opensslFailedThisCall = true;
          fallbackReason = recordOpensslFailure(opensslEnvKey, opensslErr);
        }
      }

      if (!leafGeneratedWithOpenssl) {
        const generatedLeaf = await generateLeafCertInProcessAsync(
          caMeta.certPem,
          caKeyBuf.toString('utf8'),
          sanList,
        );
        const chainPem = buildCertChainPem(
          generatedLeaf.certPem,
          caMeta.certPem,
        );
        await writeFileAtomicAsync(keyPath, generatedLeaf.keyPem, 0o600);
        await writeFileAtomicAsync(certPath, chainPem, 0o644);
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
      leafMeta = validateLeafCertAgainstCa(certBuf, keyBuf, caMeta);
      if (!leafMeta) {
        throw createCertInvalidError();
      }
    }

    return commitTlsReadyState(
      sslDir,
      keyBuf,
      certBuf,
      caCertBuf,
      leafMeta,
      caMeta,
      generator,
      fallbackReason,
    );
  } catch (err) {
    return commitTlsErrorState(err, fallbackReason);
  }
}

/**
 * Asynchronously creates or loads a persistent local Root CA and CA-signed leaf X.509 certificate
 * without blocking the Node.js event loop. Concurrent calls for the same certificate directory
 * and SAN list are coalesced onto a single in-flight operation.
 */
function ensureSelfSignedCertAsync(ips, options = {}) {
  const sslDir = resolveSslDir(options);
  const { sanList, sanStr } = resolveCertSanContext(ips, options);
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
 * Returns public Root CA certificate metadata (SHA-256 fingerprint + PEM public cert, never ca-key.pem or key.pem).
 */
function getLocalCertInfo(options = {}) {
  const sslDir = resolveSslDir(options);
  if (cachedCertInfo && cachedCertDir === sslDir) return { ...cachedCertInfo };
  try {
    const { caCertPath, certPath } = resolveCertPaths(sslDir);
    if (!isSymlinkSafe(sslDir)) return null;

    let caMeta = null;
    if (isSymlinkSafe(caCertPath)) {
      try {
        caMeta = extractCertMetadata(fs.readFileSync(caCertPath));
      } catch {}
    }

    let leafMeta = null;
    if (isSymlinkSafe(certPath)) {
      try {
        leafMeta = extractCertMetadata(fs.readFileSync(certPath));
      } catch {}
    }

    const publicMeta = caMeta || leafMeta;
    if (!publicMeta) return null;
    return {
      fingerprint256: publicMeta.fingerprint256,
      caFingerprint256: caMeta?.fingerprint256 || publicMeta.fingerprint256,
      leafFingerprint256: leafMeta?.fingerprint256 || null,
      validTo: leafMeta?.validTo || publicMeta.validTo,
      caValidTo: caMeta?.validTo || null,
      certPem: publicMeta.certPem,
      caCertPem: caMeta?.certPem || publicMeta.certPem,
      leafCertPem: leafMeta?.certPem || null,
    };
  } catch {
    return null;
  }
}

module.exports = {
  buildCertSanList,
  buildMobileConfigProfile,
  ensureSelfSignedCert,
  ensureSelfSignedCertAsync,
  generateLeafCertInProcess,
  generateLeafCertInProcessAsync,
  generateRootCaInProcess,
  generateRootCaInProcessAsync,
  generateSelfSignedCertInProcess,
  generateSelfSignedCertInProcessAsync,
  getLocalCertInfo,
  getTlsStatus,
};
