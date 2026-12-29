'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { normalizeSha256Fingerprint } = require('./tlsClient');

const HOSTS_SCHEMA_VERSION = 1;
const ALIAS_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const RESERVED_ALIASES = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'none',
  'clear',
]);

function getHostsConfigPath(options = {}) {
  if (options.configPath) {
    return path.resolve(options.configPath);
  }

  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const homeDir = options.homeDir || os.homedir();

  if (platform === 'win32') {
    const appData =
      (options.appDataDir && String(options.appDataDir).trim()) ||
      (env && env.APPDATA && String(env.APPDATA).trim()) ||
      path.join(homeDir, 'AppData', 'Roaming');
    return path.join(appData, 'airbridge', 'hosts.json');
  }

  const xdgConfigHome =
    (options.xdgConfigHome && String(options.xdgConfigHome).trim()) ||
    (env && env.XDG_CONFIG_HOME && String(env.XDG_CONFIG_HOME).trim()) ||
    path.join(homeDir, '.config');
  return path.join(xdgConfigHome, 'airbridge', 'hosts.json');
}

function normalizeHostAlias(rawAlias) {
  const alias = String(rawAlias || '').trim();
  if (
    !alias ||
    !ALIAS_REGEX.test(alias) ||
    RESERVED_ALIASES.has(alias.toLowerCase())
  ) {
    throw new Error(
      `Invalid host alias "${rawAlias}". Use 1-64 alphanumeric, ".", "_", or "-" characters starting with a letter or digit.`,
    );
  }
  return alias;
}

function normalizeHostBaseUrl(rawUrl) {
  const value = String(rawUrl || '').trim();
  if (!value) {
    throw new Error(
      'A server URL is required (e.g. http://192.168.1.20:5050).',
    );
  }
  let urlObj;
  try {
    urlObj = new URL(value);
  } catch {
    throw new Error(`Invalid host URL: ${rawUrl}`);
  }
  if (urlObj.protocol !== 'http:' && urlObj.protocol !== 'https:') {
    throw new Error(`Unsupported protocol for host URL: ${urlObj.protocol}`);
  }
  return urlObj.origin;
}

function deriveHostAlias(baseUrl, hostname = null) {
  let candidate = '';
  if (hostname && typeof hostname === 'string') {
    candidate = hostname.trim().replace(/\.local\.?$/i, '');
  }
  if (!candidate && baseUrl) {
    try {
      const urlObj = new URL(baseUrl);
      candidate = urlObj.hostname.replace(/^\[|\]$/g, '');
    } catch {}
  }

  let sanitized = String(candidate || '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .slice(0, 64);

  if (!sanitized || RESERVED_ALIASES.has(sanitized)) {
    sanitized = 'host';
  }
  return sanitized;
}

function createEmptyStore() {
  return {
    version: HOSTS_SCHEMA_VERSION,
    defaultHost: null,
    hosts: Object.create(null),
  };
}

function sanitizeStoredProfile(aliasKey, raw) {
  if (!raw || typeof raw !== 'object') return null;
  let alias;
  let baseUrl;
  try {
    alias = normalizeHostAlias(raw.alias || aliasKey);
    baseUrl = normalizeHostBaseUrl(raw.baseUrl);
  } catch {
    return null;
  }

  const hostname =
    typeof raw.hostname === 'string' && raw.hostname.trim()
      ? raw.hostname.trim()
      : null;
  const pin =
    typeof raw.pin === 'string' && raw.pin.trim() ? raw.pin.trim() : null;
  let fingerprint = null;
  if (typeof raw.fingerprint === 'string' && raw.fingerprint.trim()) {
    try {
      fingerprint = normalizeSha256Fingerprint(
        raw.fingerprint,
        'hosts.json fingerprint',
      );
    } catch {
      fingerprint = null;
    }
  }
  const caCert =
    typeof raw.caCert === 'string' && raw.caCert.trim()
      ? raw.caCert.trim()
      : null;
  const updatedAt =
    typeof raw.updatedAt === 'string' && raw.updatedAt.trim()
      ? raw.updatedAt.trim()
      : new Date().toISOString();

  return {
    alias,
    baseUrl,
    hostname,
    pin,
    fingerprint,
    caCert,
    updatedAt,
  };
}

function loadHostProfiles(options = {}) {
  const filePath = getHostsConfigPath(options);
  let rawText;
  try {
    rawText = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return createEmptyStore();
    }
    throw new Error(
      `Failed to read host profiles at ${filePath}: ${err.message}`,
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new Error(
      `Host profiles file at ${filePath} contains invalid JSON: ${err.message}`,
    );
  }

  const store = createEmptyStore();
  if (
    parsed &&
    typeof parsed === 'object' &&
    parsed.hosts &&
    typeof parsed.hosts === 'object'
  ) {
    for (const [key, value] of Object.entries(parsed.hosts)) {
      const profile = sanitizeStoredProfile(key, value);
      if (profile) {
        store.hosts[profile.alias] = profile;
      }
    }
  }

  if (
    parsed &&
    typeof parsed.defaultHost === 'string' &&
    Object.hasOwn(store.hosts, parsed.defaultHost)
  ) {
    store.defaultHost = parsed.defaultHost;
  }

  return store;
}

function storeContainsPin(store) {
  if (!store || !store.hosts) return false;
  for (const key of Object.keys(store.hosts)) {
    const entry = store.hosts[key];
    if (entry && typeof entry.pin === 'string' && entry.pin.length > 0) {
      return true;
    }
  }
  return false;
}

function saveHostProfiles(store, options = {}) {
  const filePath = getHostsConfigPath(options);
  const dir = path.dirname(filePath);
  const platform = options.platform || process.platform;
  const hasPin = storeContainsPin(store);

  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const serializableHosts = {};
  for (const alias of Object.keys(store.hosts).sort()) {
    const profile = store.hosts[alias];
    const entry = {
      alias: profile.alias,
      baseUrl: profile.baseUrl,
      updatedAt: profile.updatedAt,
    };
    if (profile.hostname) {
      entry.hostname = profile.hostname;
    }
    if (profile.pin) {
      entry.pin = profile.pin;
    }
    if (profile.fingerprint) {
      entry.fingerprint = profile.fingerprint;
    }
    if (profile.caCert) {
      entry.caCert = profile.caCert;
    }
    serializableHosts[alias] = entry;
  }

  const payload = `${JSON.stringify(
    {
      version: HOSTS_SCHEMA_VERSION,
      defaultHost: store.defaultHost || null,
      hosts: serializableHosts,
    },
    null,
    2,
  )}\n`;

  const suffix = `${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const tmpPath = path.join(dir, `.hosts.json.tmp-${suffix}`);
  const fileMode = hasPin ? 0o600 : 0o644;

  try {
    fs.writeFileSync(tmpPath, payload, {
      encoding: 'utf8',
      mode: fileMode,
      flag: 'wx',
    });
    if (platform !== 'win32' && hasPin) {
      fs.chmodSync(tmpPath, 0o600);
    }
    fs.renameSync(tmpPath, filePath);
    if (platform !== 'win32' && hasPin) {
      fs.chmodSync(filePath, 0o600);
    }
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
    throw new Error(
      `Failed to save host profiles to ${filePath}: ${err.message}`,
    );
  }

  return filePath;
}

function redactHostProfile(profile, defaultHost = null) {
  if (!profile) return null;
  const hasPin = Boolean(profile.pin);
  return {
    alias: profile.alias,
    baseUrl: profile.baseUrl,
    hostname: profile.hostname || null,
    hasPin,
    pin: hasPin ? '****' : null,
    fingerprint: profile.fingerprint || null,
    caCert: profile.caCert || null,
    isDefault: defaultHost === profile.alias,
    updatedAt: profile.updatedAt,
  };
}

function getHostProfile(alias, options = {}) {
  const normalized = normalizeHostAlias(alias);
  const store = loadHostProfiles(options);
  if (!Object.hasOwn(store.hosts, normalized)) {
    return null;
  }
  return store.hosts[normalized];
}

function upsertHostProfile(input, options = {}) {
  const alias = normalizeHostAlias(input.alias);
  const baseUrl = normalizeHostBaseUrl(input.baseUrl);
  const store = loadHostProfiles(options);
  const existing = Object.hasOwn(store.hosts, alias)
    ? store.hosts[alias]
    : null;

  const hostname =
    input.hostname !== undefined
      ? typeof input.hostname === 'string' && input.hostname.trim()
        ? input.hostname.trim()
        : null
      : existing
        ? existing.hostname
        : null;

  let pin;
  if (input.pin !== undefined) {
    pin =
      typeof input.pin === 'string' && input.pin.trim()
        ? input.pin.trim()
        : null;
  } else {
    pin = existing ? existing.pin : null;
  }

  let fingerprint;
  if (input.fingerprint !== undefined) {
    fingerprint =
      typeof input.fingerprint === 'string' && input.fingerprint.trim()
        ? normalizeSha256Fingerprint(input.fingerprint, '--fingerprint')
        : null;
  } else {
    fingerprint = existing ? existing.fingerprint : null;
  }

  let caCert;
  if (input.caCert !== undefined) {
    caCert =
      typeof input.caCert === 'string' && input.caCert.trim()
        ? path.resolve(options.cwd || process.cwd(), input.caCert.trim())
        : null;
  } else {
    caCert = existing ? existing.caCert : null;
  }

  const profile = {
    alias,
    baseUrl,
    hostname,
    pin,
    fingerprint,
    caCert,
    updatedAt: new Date().toISOString(),
  };

  store.hosts[alias] = profile;
  if (input.setDefault) {
    store.defaultHost = alias;
  }

  const filePath = saveHostProfiles(store, options);
  return {
    path: filePath,
    profile,
    redacted: redactHostProfile(profile, store.defaultHost),
    defaultHost: store.defaultHost,
  };
}

function removeHostProfile(alias, options = {}) {
  const normalized = normalizeHostAlias(alias);
  const store = loadHostProfiles(options);
  if (!Object.hasOwn(store.hosts, normalized)) {
    return {
      removed: false,
      alias: normalized,
      clearedDefault: false,
      path: getHostsConfigPath(options),
    };
  }

  delete store.hosts[normalized];
  let clearedDefault = false;
  if (store.defaultHost === normalized) {
    store.defaultHost = null;
    clearedDefault = true;
  }

  const filePath = saveHostProfiles(store, options);
  return {
    removed: true,
    alias: normalized,
    clearedDefault,
    path: filePath,
  };
}

function setDefaultHostProfile(aliasOrNull, options = {}) {
  const store = loadHostProfiles(options);
  if (aliasOrNull === null || aliasOrNull === '') {
    store.defaultHost = null;
    const filePath = saveHostProfiles(store, options);
    return {
      defaultHost: null,
      profile: null,
      path: filePath,
    };
  }

  const normalized = normalizeHostAlias(aliasOrNull);
  if (!Object.hasOwn(store.hosts, normalized)) {
    throw new Error(
      `Host profile "${normalized}" not found. Save it first with "airbridge hosts add ${normalized} --url <url>".`,
    );
  }

  store.defaultHost = normalized;
  const filePath = saveHostProfiles(store, options);
  return {
    defaultHost: normalized,
    profile: redactHostProfile(store.hosts[normalized], store.defaultHost),
    path: filePath,
  };
}

function listHostProfiles(options = {}) {
  const filePath = getHostsConfigPath(options);
  const store = loadHostProfiles(options);
  const hosts = Object.keys(store.hosts)
    .sort()
    .map((alias) => redactHostProfile(store.hosts[alias], store.defaultHost));
  return {
    path: filePath,
    defaultHost: store.defaultHost,
    hosts,
  };
}

module.exports = {
  HOSTS_SCHEMA_VERSION,
  ALIAS_REGEX,
  getHostsConfigPath,
  normalizeHostAlias,
  normalizeHostBaseUrl,
  deriveHostAlias,
  loadHostProfiles,
  saveHostProfiles,
  redactHostProfile,
  getHostProfile,
  upsertHostProfile,
  removeHostProfile,
  setDefaultHostProfile,
  listHostProfiles,
};
