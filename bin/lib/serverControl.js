'use strict';

const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const readline = require('node:readline');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

const { getAppDataDir } = require('../../server/lib/stateStore');
const { resolveConfiguredPort } = require('./portConfig');
const {
  getHostTokenFilePath,
  isValidHostRuntimeToken,
  readHostRuntimeTokenRecord,
} = require('../../server/security/hostRuntimeToken');
const {
  loadHostProfiles,
  getHostProfile,
  upsertHostProfile,
} = require('./hostProfiles');

const MAX_INFO_BYTES = 1024 * 1024;
const DEFAULT_STARTUP_TIMEOUT_MS = 15000;
const DEFAULT_STOP_TIMEOUT_MS = 6000;
const DEFAULT_MDNS_RECOVERY_TIMEOUT_MS = 1500;
const PROBE_INTERVAL_MS = 200;
const SAVED_PROFILE_SOURCES = new Set([
  'host-alias',
  'env-host-alias',
  'default-host',
]);
const RECOVERABLE_PROBE_STATUSES = new Set([
  'timeout',
  'dns_error',
  'unreachable',
]);
const DNS_ERROR_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'EAI_NONAME',
  'EAI_NODATA',
  'EAI_FAIL',
  'EBADNAME',
]);
const TIMEOUT_ERROR_CODES = new Set(['ETIMEDOUT', 'ESOCKETTIMEDOUT']);

function isInteractiveTty({ stdin, stderr, json = false } = {}) {
  return Boolean(!json && stdin && stdin.isTTY && stderr && stderr.isTTY);
}

function promptLine(promptText, { stdin, stderr } = {}) {
  return new Promise((resolve) => {
    if (stderr && typeof stderr.write === 'function') {
      stderr.write(promptText);
    }
    const rl = readline.createInterface({
      input: stdin,
      crlfDelay: Infinity,
      terminal: false,
    });
    let settled = false;
    const finish = (answer) => {
      if (settled) return;
      settled = true;
      rl.close();
      resolve(answer);
    };
    rl.once('line', (line) => finish(String(line).trim()));
    rl.once('close', () => finish(''));
  });
}

function classifyProbeError(err) {
  const code = err && typeof err.code === 'string' ? err.code : '';
  if (TIMEOUT_ERROR_CODES.has(code)) {
    return 'timeout';
  }
  if (DNS_ERROR_CODES.has(code) || code.startsWith('EAI_')) {
    return 'dns_error';
  }
  return 'unreachable';
}

function normalizeHostnameKey(hostname) {
  const trimmed = String(hostname || '')
    .trim()
    .toLowerCase()
    .replace(/\.+$/, '');
  if (!trimmed) return '';
  return trimmed.endsWith('.local')
    ? trimmed.slice(0, -'.local'.length)
    : trimmed;
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

function findRuntimeTokenMetadata(options = {}) {
  const env = options.env || process.env;
  const appDataDir =
    options.appDataDir || getAppDataDir(env, options.platform, options.homeDir);

  if (options.port) {
    const exactPath = getHostTokenFilePath(appDataDir, options.port);
    const exact = readHostRuntimeTokenRecord(exactPath);
    const validExact = exact && exact.port !== null ? exact : null;
    if (
      validExact &&
      (validExact.pid === null || isProcessAlive(validExact.pid))
    ) {
      return validExact;
    }
    if (options.portExplicit) {
      return validExact;
    }
  }

  let entries = [];
  try {
    entries = fs.readdirSync(appDataDir);
  } catch {
    return null;
  }

  const candidates = [];
  for (const name of entries) {
    if (!/^host-token-\d+\.json$/.test(name)) continue;
    const record = readHostRuntimeTokenRecord(path.join(appDataDir, name));
    if (
      record &&
      record.port !== null &&
      (record.pid === null || isProcessAlive(record.pid))
    ) {
      candidates.push(record);
    }
  }
  candidates.sort((a, b) => b.updatedAt - a.updatedAt);
  return candidates[0] || null;
}

function formatBaseUrl(host, port, protocol = 'http:') {
  const formattedHost =
    host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `${protocol}//${formattedHost}:${port}`;
}

function parseUrlParts(rawUrl, sourceLabel) {
  let urlObj;
  try {
    urlObj = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL for ${sourceLabel}: ${rawUrl}`);
  }
  if (urlObj.protocol !== 'http:' && urlObj.protocol !== 'https:') {
    throw new Error(
      `Unsupported protocol for ${sourceLabel}: ${urlObj.protocol}`,
    );
  }
  const port = urlObj.port
    ? Number(urlObj.port)
    : urlObj.protocol === 'https:'
      ? 443
      : 80;
  return {
    host: urlObj.hostname,
    port,
    baseUrl: urlObj.origin,
    protocol: urlObj.protocol,
  };
}

function selectConnectionOption(cliValue, ...fallbackValues) {
  if (cliValue !== null && cliValue !== undefined) {
    return cliValue;
  }
  for (const fallbackValue of fallbackValues) {
    if (fallbackValue) {
      return fallbackValue;
    }
  }
  return null;
}

function selectConnectionPin(cliPin, ...fallbackPins) {
  return selectConnectionOption(cliPin, ...fallbackPins);
}

function buildConnectionTarget({
  host,
  port,
  baseUrl,
  url = null,
  portExplicit = true,
  pin = null,
  fingerprint = null,
  caCert = null,
  hostAlias = null,
  hostname = null,
  targetSource,
  disableAutoStart = !isLoopbackHost(host),
}) {
  return {
    host,
    port,
    baseUrl,
    url,
    portExplicit,
    pin,
    fingerprint,
    caCert,
    hostAlias,
    hostname,
    targetSource,
    disableAutoStart,
  };
}

function buildProfileConnectionTarget({
  profile,
  sourceLabel,
  targetSource,
  pin,
  fingerprint = null,
  caCert = null,
  portOverride = null,
}) {
  const parts = parseUrlParts(profile.baseUrl, sourceLabel);
  const hasPortOverride = portOverride !== null && portOverride !== undefined;
  const port = hasPortOverride ? portOverride : parts.port;
  const baseUrl = hasPortOverride
    ? formatBaseUrl(parts.host, port, parts.protocol)
    : parts.baseUrl;
  return buildConnectionTarget({
    host: parts.host,
    port,
    baseUrl,
    url: baseUrl,
    pin,
    fingerprint,
    caCert,
    hostAlias: profile.alias,
    hostname: profile.hostname || null,
    targetSource,
    disableAutoStart: true,
  });
}

/**
 * Resolves the effective CLI connection target using deterministic precedence:
 * 1. Explicit CLI flags (--url, --host, -p/--port, --pin, --fingerprint, --ca-cert)
 * 2. --host-alias <name>
 * 3. Environment variables (AIRBRIDGE_URL, AIRBRIDGE_HOST, AIRBRIDGE_PORT, AIRBRIDGE_PIN, AIRBRIDGE_TLS_FINGERPRINT, AIRBRIDGE_CA_CERT, AIRBRIDGE_HOST_ALIAS, PORT)
 * 4. Configured default saved host in hosts.json
 * 5. Local loopback fallback (127.0.0.1:5050)
 */
function resolveCliConnectionTarget(parsed, options = {}) {
  const cliFlags = (parsed && parsed.cliFlags) || {};
  const envConfig = (parsed && parsed.envConfig) || {};
  const allowDefaultHost = options.allowDefaultHost !== false;
  const profileOptions = {
    configPath: options.configPath,
    env: options.env || process.env,
    homeDir: options.homeDir,
    appDataDir: options.appDataDir,
    xdgConfigHome: options.xdgConfigHome,
    platform: options.platform,
  };

  // 1. Explicit CLI --url or --host
  if (cliFlags.url) {
    const parts = parseUrlParts(cliFlags.url, '--url');
    return buildConnectionTarget({
      host: parts.host,
      port: parts.port,
      baseUrl: parts.baseUrl,
      url: parts.baseUrl,
      pin: selectConnectionPin(cliFlags.pin, envConfig.pin),
      fingerprint: selectConnectionOption(
        cliFlags.fingerprint,
        envConfig.fingerprint,
      ),
      caCert: selectConnectionOption(cliFlags.caCert, envConfig.caCert),
      targetSource: 'cli',
    });
  }

  if (cliFlags.host) {
    const port =
      cliFlags.port ?? envConfig.port ?? envConfig.legacyPort ?? 5050;
    return buildConnectionTarget({
      host: cliFlags.host,
      port,
      baseUrl: formatBaseUrl(cliFlags.host, port),
      pin: selectConnectionPin(cliFlags.pin, envConfig.pin),
      fingerprint: selectConnectionOption(
        cliFlags.fingerprint,
        envConfig.fingerprint,
      ),
      caCert: selectConnectionOption(cliFlags.caCert, envConfig.caCert),
      targetSource: 'cli',
    });
  }

  // 2. Explicit --host-alias (optional CLI --port/--pin/--fingerprint/--ca-cert override)
  if (cliFlags.hostAlias) {
    const profile = getHostProfile(cliFlags.hostAlias, profileOptions);
    if (!profile) {
      throw new Error(
        `Unknown host alias "${cliFlags.hostAlias}". Run "airbridge hosts list" to view saved hosts.`,
      );
    }
    return buildProfileConnectionTarget({
      profile,
      sourceLabel: `host alias "${profile.alias}"`,
      targetSource: 'host-alias',
      pin: selectConnectionPin(cliFlags.pin, profile.pin, envConfig.pin),
      fingerprint: selectConnectionOption(
        cliFlags.fingerprint,
        profile.fingerprint,
        envConfig.fingerprint,
      ),
      caCert: selectConnectionOption(
        cliFlags.caCert,
        profile.caCert,
        envConfig.caCert,
      ),
      portOverride: cliFlags.port,
    });
  }

  // Explicit CLI --port without --url/--host/--host-alias
  if (cliFlags.port !== null && cliFlags.port !== undefined) {
    const host = envConfig.host || '127.0.0.1';
    return buildConnectionTarget({
      host,
      port: cliFlags.port,
      baseUrl: formatBaseUrl(host, cliFlags.port),
      pin: selectConnectionPin(cliFlags.pin, envConfig.pin),
      fingerprint: selectConnectionOption(
        cliFlags.fingerprint,
        envConfig.fingerprint,
      ),
      caCert: selectConnectionOption(cliFlags.caCert, envConfig.caCert),
      targetSource: 'cli',
    });
  }

  // 3. Environment variables (AIRBRIDGE_URL > AIRBRIDGE_HOST/AIRBRIDGE_PORT > AIRBRIDGE_HOST_ALIAS)
  if (envConfig.url) {
    const parts = parseUrlParts(envConfig.url, 'AIRBRIDGE_URL');
    return buildConnectionTarget({
      host: parts.host,
      port: parts.port,
      baseUrl: parts.baseUrl,
      url: parts.baseUrl,
      pin: selectConnectionPin(cliFlags.pin, envConfig.pin),
      fingerprint: selectConnectionOption(
        cliFlags.fingerprint,
        envConfig.fingerprint,
      ),
      caCert: selectConnectionOption(cliFlags.caCert, envConfig.caCert),
      targetSource: 'env',
      disableAutoStart: true,
    });
  }

  if (
    envConfig.host ||
    (envConfig.port !== null && envConfig.port !== undefined)
  ) {
    const host = envConfig.host || '127.0.0.1';
    const port = envConfig.port ?? envConfig.legacyPort ?? 5050;
    return buildConnectionTarget({
      host,
      port,
      baseUrl: formatBaseUrl(host, port),
      pin: selectConnectionPin(cliFlags.pin, envConfig.pin),
      fingerprint: selectConnectionOption(
        cliFlags.fingerprint,
        envConfig.fingerprint,
      ),
      caCert: selectConnectionOption(cliFlags.caCert, envConfig.caCert),
      targetSource: 'env',
    });
  }

  if (envConfig.hostAlias) {
    const profile = getHostProfile(envConfig.hostAlias, profileOptions);
    if (!profile) {
      throw new Error(
        `Unknown host alias "${envConfig.hostAlias}" from AIRBRIDGE_HOST_ALIAS. Run "airbridge hosts list" to view saved hosts.`,
      );
    }
    return buildProfileConnectionTarget({
      profile,
      sourceLabel: `host alias "${profile.alias}"`,
      targetSource: 'env-host-alias',
      pin: selectConnectionPin(cliFlags.pin, envConfig.pin, profile.pin),
      fingerprint: selectConnectionOption(
        cliFlags.fingerprint,
        envConfig.fingerprint,
        profile.fingerprint,
      ),
      caCert: selectConnectionOption(
        cliFlags.caCert,
        envConfig.caCert,
        profile.caCert,
      ),
    });
  }

  // 4. Configured default saved host in hosts.json
  if (allowDefaultHost) {
    const store = loadHostProfiles(profileOptions);
    if (store.defaultHost && Object.hasOwn(store.hosts, store.defaultHost)) {
      const profile = store.hosts[store.defaultHost];
      return buildProfileConnectionTarget({
        profile,
        sourceLabel: `default host "${profile.alias}"`,
        targetSource: 'default-host',
        pin: selectConnectionPin(cliFlags.pin, envConfig.pin, profile.pin),
        fingerprint: selectConnectionOption(
          cliFlags.fingerprint,
          envConfig.fingerprint,
          profile.fingerprint,
        ),
        caCert: selectConnectionOption(
          cliFlags.caCert,
          envConfig.caCert,
          profile.caCert,
        ),
      });
    }
  }

  // 5. Local loopback fallback (127.0.0.1:5050 or legacy PORT)
  const host = (parsed && parsed.host) || '127.0.0.1';
  const port = (parsed && parsed.port) || 5050;
  return buildConnectionTarget({
    host,
    port,
    baseUrl: (parsed && parsed.baseUrl) || formatBaseUrl(host, port),
    url: (parsed && parsed.url) || null,
    portExplicit: Boolean(parsed && parsed.portExplicit),
    pin: selectConnectionPin(cliFlags.pin, envConfig.pin, parsed && parsed.pin),
    fingerprint: selectConnectionOption(
      cliFlags.fingerprint,
      envConfig.fingerprint,
      parsed && parsed.fingerprint,
    ),
    caCert: selectConnectionOption(
      cliFlags.caCert,
      envConfig.caCert,
      parsed && parsed.caCert,
    ),
    targetSource: 'default-local',
  });
}

function resolveTargetServerEndpoint(options = {}) {
  const host = options.host || '127.0.0.1';
  const portExplicit = Boolean(options.portExplicit);

  if (options.url || portExplicit || !isLoopbackHost(host)) {
    const port = Number(options.port) || 5050;
    return {
      host,
      port,
      baseUrl: options.baseUrl || formatBaseUrl(host, port),
      portExplicit: true,
      runtime: isLoopbackHost(host)
        ? findRuntimeTokenMetadata({ ...options, port, portExplicit: true })
        : null,
    };
  }

  const runtime = findRuntimeTokenMetadata({ ...options, portExplicit: false });
  const configuredPort = resolveConfiguredPort(options);
  const port = runtime ? runtime.port : configuredPort;
  return {
    host,
    port,
    baseUrl: formatBaseUrl(host, port),
    portExplicit: false,
    runtime,
  };
}

function isLoopbackHost(host) {
  if (!host || typeof host !== 'string') return false;
  const normalized = host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  return (
    normalized === '127.0.0.1' ||
    normalized === 'localhost' ||
    normalized === '::1'
  );
}

const {
  isTlsCertificateError,
  getTlsErrorCode,
  formatTlsErrorHint,
} = require('./tlsClient');

function isAirBridgeInfo(info) {
  return Boolean(
    info &&
    typeof info === 'object' &&
    typeof info.hostname === 'string' &&
    info.hostname.length > 0 &&
    typeof info.primaryIp === 'string' &&
    Array.isArray(info.allIps) &&
    ['darwin', 'linux', 'win32'].includes(info.platform) &&
    info.officeSecurity &&
    typeof info.officeSecurity.enabled === 'boolean' &&
    info.roomSettings &&
    typeof info.roomSettings.roomName === 'string',
  );
}

function probeJsonEndpoint(
  baseUrl,
  endpointPath,
  timeoutMs = 1000,
  options = {},
) {
  return new Promise((resolve) => {
    let urlObj;
    try {
      urlObj = new URL(endpointPath, baseUrl);
    } catch {
      resolve({
        ok: false,
        reason: 'invalid_url',
        error: `Invalid server URL: ${baseUrl}`,
      });
      return;
    }

    const client = urlObj.protocol === 'https:' ? https : http;
    const agent =
      urlObj.protocol === 'https:' && options && options.agent
        ? options.agent
        : false;
    const effectiveTimeoutMs = Math.max(100, timeoutMs);
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const request = client.get(
      {
        protocol: urlObj.protocol,
        hostname: urlObj.hostname,
        port: urlObj.port || (urlObj.protocol === 'https:' ? 443 : 80),
        path: urlObj.pathname,
        agent,
        headers: { Accept: 'application/json' },
      },
      (response) => {
        const chunks = [];
        let total = 0;

        response.on('data', (chunk) => {
          total += chunk.length;
          if (total > MAX_INFO_BYTES) {
            finish({
              ok: false,
              reason: 'too_large',
              statusCode: response.statusCode,
            });
            response.destroy();
            return;
          }
          chunks.push(chunk);
        });

        response.on('end', () => {
          if (response.statusCode !== 200) {
            finish({
              ok: false,
              reason: 'http_status',
              statusCode: response.statusCode,
            });
            return;
          }
          try {
            const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            finish({
              ok: true,
              statusCode: response.statusCode,
              payload,
            });
          } catch {
            finish({
              ok: false,
              reason: 'invalid_json',
              statusCode: response.statusCode,
            });
          }
        });

        response.on('error', (err) => {
          finish({ ok: false, reason: 'response_error', error: err });
        });
        response.on('close', () => {
          if (!response.complete) {
            finish({ ok: false, reason: 'response_error' });
          }
        });
      },
    );

    const timer = setTimeout(() => {
      const timeoutErr = new Error(
        `Request timed out after ${effectiveTimeoutMs}ms`,
      );
      timeoutErr.code = 'ETIMEDOUT';
      finish({
        ok: false,
        reason: 'timeout',
        error: timeoutErr,
      });
      request.destroy();
    }, effectiveTimeoutMs);

    request.on('error', (err) => {
      finish({ ok: false, reason: 'request_error', error: err });
    });
  });
}

async function probeAirBridge(baseUrl, timeoutMs = 1000, options = {}) {
  const result = await probeJsonEndpoint(
    baseUrl,
    '/api/info',
    timeoutMs,
    options,
  );

  if (result.ok) {
    if (isAirBridgeInfo(result.payload)) {
      return { status: 'ready', info: result.payload };
    }
    return { status: 'occupied', statusCode: result.statusCode };
  }

  if (result.reason === 'invalid_url') {
    return { status: 'error', error: result.error };
  }

  if (result.reason === 'timeout') {
    return { status: 'timeout', error: result.error };
  }

  if (result.reason === 'request_error') {
    if (isTlsCertificateError(result.error)) {
      return {
        status: 'tls_error',
        error: result.error,
        code: getTlsErrorCode(result.error),
        hint: formatTlsErrorHint(result.error),
      };
    }
    return { status: classifyProbeError(result.error), error: result.error };
  }

  if (result.reason === 'response_error') {
    return result.error
      ? { status: 'unreachable', error: result.error }
      : { status: 'unreachable' };
  }

  return { status: 'occupied', statusCode: result.statusCode };
}

function isServerOfflineProbeStatus(status) {
  return status === 'unreachable' || status === 'absent';
}

function formatTargetDescription({ baseUrl, hostAlias, targetSource }) {
  if (targetSource === 'default-host' && hostAlias) {
    return `default host "${hostAlias}" (${baseUrl}, source: default-host)`;
  }
  if (targetSource === 'host-alias' && hostAlias) {
    return `saved host "${hostAlias}" (${baseUrl}, via --host-alias)`;
  }
  if (targetSource === 'env-host-alias' && hostAlias) {
    return `saved host "${hostAlias}" (${baseUrl}, via AIRBRIDGE_HOST_ALIAS, source: env-host-alias)`;
  }
  if (hostAlias) {
    return `saved host "${hostAlias}" (${baseUrl})`;
  }
  if (targetSource === 'env') {
    return `${baseUrl} (from environment)`;
  }
  return baseUrl;
}

function buildRecoveryHint({ host, hostAlias, targetSource, autoStart }) {
  if (targetSource === 'default-host' && hostAlias) {
    return `Recovery: Run "airbridge discover" to find servers on your LAN, update this profile with "airbridge hosts add ${hostAlias} --url <url>", or clear the default with "airbridge hosts default --clear".`;
  }
  if (
    (targetSource === 'host-alias' || targetSource === 'env-host-alias') &&
    hostAlias
  ) {
    return `Recovery: Run "airbridge discover" to find servers on your LAN, update this profile with "airbridge hosts add ${hostAlias} --url <url>", or clear a stale default with "airbridge hosts default --clear".`;
  }
  if (!isLoopbackHost(host)) {
    return 'Check that AirBridge is running on that host, or run "airbridge discover" to find servers on your LAN.';
  }
  if (!autoStart) {
    return 'Start AirBridge with "airbridge start" or omit --no-autostart for local loopback hosts.';
  }
  return null;
}

function formatProbeFailureMessage(probe, context) {
  const {
    baseUrl,
    port,
    host,
    hostAlias,
    targetSource,
    autoStart,
    recoveryNote = '',
  } = context;
  const targetDesc = formatTargetDescription({
    baseUrl,
    hostAlias,
    targetSource,
  });
  const errCode =
    probe && probe.error && typeof probe.error.code === 'string'
      ? probe.error.code
      : null;

  let headline;
  if (probe.status === 'tls_error') {
    const tlsCode = probe.code || errCode;
    if (tlsCode === 'ERR_TLS_FINGERPRINT_MISMATCH') {
      const detail =
        probe.error && probe.error.message
          ? probe.error.message
          : 'Certificate SHA-256 fingerprint mismatch.';
      headline = `TLS certificate verification failed for AirBridge server at ${targetDesc}: ${detail}`;
    } else {
      headline = `TLS certificate verification failed for AirBridge server at ${targetDesc}${tlsCode ? ` (${tlsCode})` : ''}.`;
    }
  } else if (probe.status === 'occupied') {
    headline = `Port ${port} at ${targetDesc} is already in use by another app or a non-AirBridge HTTP service.`;
  } else if (probe.status === 'timeout') {
    headline = `Timed out connecting to AirBridge server at ${targetDesc} (status: timeout).`;
  } else if (probe.status === 'dns_error') {
    headline = `Could not resolve host for AirBridge server at ${targetDesc}${errCode ? ` (${errCode})` : ''} (status: dns_error).`;
  } else if (probe.status === 'error') {
    headline =
      (probe.error &&
        (typeof probe.error === 'string'
          ? probe.error
          : probe.error.message)) ||
      `Invalid AirBridge server URL: ${baseUrl}`;
  } else {
    headline = `AirBridge server is not reachable at ${targetDesc}${errCode ? ` (${errCode})` : ''} (status: ${probe.status || 'unreachable'}).`;
  }

  const hint =
    probe.status === 'tls_error'
      ? (probe.error &&
          formatTlsErrorHint(probe.error, { hostAlias, baseUrl })) ||
        probe.hint ||
        formatTlsErrorHint(probe.error)
      : probe.status === 'error'
        ? null
        : buildRecoveryHint({ host, hostAlias, targetSource, autoStart });

  return [headline, recoveryNote, hint].filter(Boolean).join('\n');
}

function assertLoopbackLifecycleTarget(action, resolved, options = {}) {
  if (isLoopbackHost(resolved.host)) return;
  const targetLabel = options.hostAlias
    ? `remote AirBridge host "${options.hostAlias}" (${resolved.baseUrl})`
    : `remote AirBridge server (${resolved.baseUrl})`;
  throw new Error(
    `${action} ${targetLabel} is only supported from the host machine.`,
  );
}

async function recoverStaleHostProfile({
  baseUrl,
  hostAlias,
  hostname,
  probeStatus,
  profileOptions,
  stdin,
  stderr,
  json = false,
  probeImpl = probeAirBridge,
  httpsAgent = null,
  discoverHostsImpl = null,
  promptLineImpl = null,
  recoveryTimeoutMs = DEFAULT_MDNS_RECOVERY_TIMEOUT_MS,
}) {
  const interactive = isInteractiveTty({ stdin, stderr, json });
  if (!interactive || !hostname) {
    return {
      recovered: false,
      note: !interactive
        ? 'Automatic mDNS prompt skipped in non-interactive mode.'
        : '',
    };
  }

  let discoverFn = discoverHostsImpl;
  if (!discoverFn) {
    ({ discoverAirBridgeHosts: discoverFn } = require('./mdnsDiscovery'));
  }

  const targetHostKey = normalizeHostnameKey(hostname);
  if (!targetHostKey) {
    return { recovered: false, note: '' };
  }

  const probeOptions = httpsAgent ? { agent: httpsAgent } : undefined;
  let discovery;
  try {
    discovery = await discoverFn({
      timeoutMs: recoveryTimeoutMs,
      probe: true,
      probeImpl,
      probeOptions,
    });
  } catch (err) {
    return {
      recovered: false,
      note: `mDNS recovery lookup failed (${(err && err.code) || (err && err.message) || 'error'}).`,
    };
  }

  const hosts = Array.isArray(discovery && discovery.hosts)
    ? discovery.hosts
    : [];
  const matches = hosts.filter(
    (item) =>
      item &&
      item.reachable === true &&
      typeof item.baseUrl === 'string' &&
      normalizeHostnameKey(item.hostname) === targetHostKey,
  );

  if (matches.length === 0) {
    const warnNote =
      discovery && discovery.warning
        ? `mDNS lookup warning: ${discovery.warning}`
        : `No reachable AirBridge server matching hostname "${hostname}" was found via mDNS.`;
    return { recovered: false, note: warnNote };
  }

  if (matches.length > 1) {
    return {
      recovered: false,
      note: `Multiple reachable AirBridge servers (${matches.length}) matched hostname "${hostname}" via mDNS; refusing to auto-select.`,
    };
  }

  const matched = matches[0];
  const promptFn = promptLineImpl || promptLine;
  const answer = await promptFn(
    `Host profile "${hostAlias}" (${baseUrl}) failed (${probeStatus}), but "${hostname}" was found at ${matched.baseUrl}. Update profile and retry? [y/N] `,
    { stdin, stderr },
  );

  if (!/^(y|yes)$/i.test(String(answer || '').trim())) {
    return {
      recovered: false,
      note: 'Profile update declined by user.',
    };
  }

  upsertHostProfile(
    {
      alias: hostAlias,
      baseUrl: matched.baseUrl,
      hostname: matched.hostname || hostname,
    },
    profileOptions || {},
  );
  if (stderr && typeof stderr.write === 'function') {
    stderr.write(
      `Updated host profile "${hostAlias}" to ${matched.baseUrl}.\n`,
    );
  }

  const retryProbe = await probeImpl(matched.baseUrl, 1200, probeOptions);
  if (!retryProbe || retryProbe.status !== 'ready') {
    return {
      recovered: false,
      note: `Updated host "${hostAlias}" to ${matched.baseUrl}, but retry probe returned "${(retryProbe && retryProbe.status) || 'unreachable'}".`,
    };
  }

  const parts = parseUrlParts(matched.baseUrl, `host alias "${hostAlias}"`);
  return {
    recovered: true,
    info: retryProbe.info,
    target: {
      host: parts.host,
      port: parts.port,
      baseUrl: parts.baseUrl,
      url: parts.baseUrl,
      hostname: matched.hostname || hostname,
    },
  };
}
function isStandaloneSea() {
  try {
    const sea = require('node:sea');
    return Boolean(sea && typeof sea.isSea === 'function' && sea.isSea());
  } catch {
    return false;
  }
}

async function ensureServerRunning(options) {
  const {
    baseUrl,
    host,
    port,
    hostAlias = null,
    targetSource = null,
    autoStart = true,
    projectRoot = path.resolve(__dirname, '../..'),
    nodePath = process.execPath,
    timeoutMs = DEFAULT_STARTUP_TIMEOUT_MS,
    env = process.env,
    hostname = null,
    profileOptions = null,
    stdin = null,
    stderr = null,
    json = false,
    probeImpl = probeAirBridge,
    httpsAgent = null,
    discoverHostsImpl = null,
    promptLineImpl = null,
    recoveryTimeoutMs = DEFAULT_MDNS_RECOVERY_TIMEOUT_MS,
    isStandalone = isStandaloneSea(),
    spawnImpl = spawn,
  } = options;

  const probeOptions = httpsAgent ? { agent: httpsAgent } : undefined;
  const initial = await probeImpl(baseUrl, 1000, probeOptions);
  if (initial.status === 'ready') {
    return { started: false, info: initial.info };
  }

  const errorContext = {
    baseUrl,
    port,
    host,
    hostAlias,
    targetSource,
    autoStart,
  };

  if (initial.status === 'occupied') {
    throw new Error(formatProbeFailureMessage(initial, errorContext));
  }

  const isSavedProfile = Boolean(
    hostAlias && SAVED_PROFILE_SOURCES.has(targetSource),
  );
  if (isSavedProfile && RECOVERABLE_PROBE_STATUSES.has(initial.status)) {
    const recovery = await recoverStaleHostProfile({
      baseUrl,
      hostAlias,
      targetSource,
      hostname,
      probeStatus: initial.status,
      profileOptions,
      stdin,
      stderr,
      json,
      probeImpl,
      httpsAgent,
      discoverHostsImpl,
      promptLineImpl,
      recoveryTimeoutMs,
    });
    if (recovery.recovered) {
      return {
        started: false,
        recovered: true,
        info: recovery.info,
        target: recovery.target,
      };
    }
    throw new Error(
      formatProbeFailureMessage(initial, {
        ...errorContext,
        recoveryNote: recovery.note,
      }),
    );
  }

  if (
    !autoStart ||
    !isLoopbackHost(host) ||
    !isServerOfflineProbeStatus(initial.status)
  ) {
    throw new Error(formatProbeFailureMessage(initial, errorContext));
  }

  const serverArgs = Array.isArray(options.serverArgs)
    ? options.serverArgs
    : [];
  let spawnArgs;
  if (isStandalone) {
    spawnArgs = serverArgs.includes('--hidden')
      ? [...serverArgs]
      : ['--hidden', ...serverArgs];
  } else {
    const serverEntry = path.join(projectRoot, 'server', 'index.js');
    if (!fs.existsSync(serverEntry)) {
      throw new Error(
        `Unable to locate AirBridge server entrypoint at ${serverEntry}`,
      );
    }
    spawnArgs = [serverEntry, ...serverArgs];
  }

  let spawnError = null;
  let exitedEarly = null;

  const childEnv = {
    ...env,
    AUTO_OPEN: 'false',
  };
  if (options.portExplicit !== false && port) {
    childEnv.PORT = String(port);
  } else {
    delete childEnv.PORT;
  }

  const spawnOptions = {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: childEnv,
  };
  if (!isStandalone) {
    spawnOptions.cwd = projectRoot;
  }
  const child = spawnImpl(nodePath, spawnArgs, spawnOptions);

  child.on('error', (err) => {
    spawnError = err;
  });
  child.on('exit', (code, signal) => {
    exitedEarly = { code, signal };
  });
  child.unref();

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (spawnError) {
      throw new Error(
        `Failed to start AirBridge server: ${spawnError.message}`,
      );
    }
    if (exitedEarly) {
      throw new Error(
        `AirBridge server exited before becoming ready (code=${exitedEarly.code}, signal=${exitedEarly.signal}).`,
      );
    }

    const probe = await probeImpl(
      baseUrl,
      Math.min(1000, Math.max(100, deadline - Date.now())),
      probeOptions,
    );
    if (probe.status === 'ready') {
      return { started: true, pid: child.pid || null, info: probe.info };
    }
    if (probe.status === 'tls_error') {
      throw new Error(formatProbeFailureMessage(probe, errorContext));
    }
    if (probe.status === 'occupied') {
      throw new Error(
        `Port ${port} at ${baseUrl} became occupied by another app or a non-AirBridge HTTP service.`,
      );
    }

    await delay(
      Math.min(PROBE_INTERVAL_MS, Math.max(1, deadline - Date.now())),
    );
  }

  throw new Error(
    `AirBridge server did not become ready at ${baseUrl} within ${Math.round(timeoutMs / 1000)}s.`,
  );
}

async function callHostLifecycleEndpoint(
  baseUrl,
  endpointPath,
  token,
  fetchImpl = fetch,
) {
  const targetUrl = new URL(endpointPath, baseUrl).toString();
  const response = await fetchImpl(targetUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-AirBridge-Host-Token': token,
    },
    body: '{}',
  });
  const payload = await response.json().catch(() => null);
  return { ok: response.ok, status: response.status, payload };
}

function resolveLifecycleHostToken(resolved, runtime, probe) {
  if (
    runtime &&
    isValidHostRuntimeToken(runtime.token) &&
    (runtime.pid === null || isProcessAlive(runtime.pid))
  ) {
    return runtime.token;
  }
  const probeToken =
    probe && probe.status === 'ready' && probe.info
      ? probe.info.hostToken
      : null;
  if (
    resolved &&
    isLoopbackHost(resolved.host) &&
    isValidHostRuntimeToken(probeToken)
  ) {
    return probeToken;
  }
  if (runtime && isValidHostRuntimeToken(runtime.token)) {
    return runtime.token;
  }
  return null;
}

async function probeUpdateStatus(baseUrl, timeoutMs = 1000, options = {}) {
  const result = await probeJsonEndpoint(
    baseUrl,
    '/api/update/status',
    timeoutMs,
    options,
  );
  if (result.ok && result.payload && typeof result.payload === 'object') {
    return result.payload;
  }
  return null;
}

async function getServerStatus(options = {}) {
  const resolved = resolveTargetServerEndpoint(options);
  const probeImpl = options.probeImpl || probeAirBridge;
  const probeOptions = options.httpsAgent
    ? { agent: options.httpsAgent }
    : undefined;
  const probe = await probeImpl(resolved.baseUrl, 1200, probeOptions);
  const running = probe.status === 'ready';
  const info = running ? probe.info : null;
  const isLoopback = isLoopbackHost(resolved.host);
  const updateStatus = running
    ? await probeUpdateStatus(resolved.baseUrl, 1200, probeOptions)
    : null;
  const version =
    updateStatus &&
    typeof updateStatus.currentVersion === 'string' &&
    updateStatus.currentVersion.trim()
      ? updateStatus.currentVersion.trim()
      : null;
  const httpPort =
    (info && Number(info.port)) ||
    (resolved.runtime && resolved.runtime.port) ||
    resolved.port;
  const httpsPort =
    info && typeof info.httpsPort === 'number' ? info.httpsPort : null;
  const httpsEnabled = Boolean(httpsPort);
  const primaryIp = (info && info.primaryIp) || null;
  const localUrl = isLoopback ? formatBaseUrl('localhost', httpPort) : null;
  const url =
    (info && info.url) ||
    (primaryIp
      ? `http://${primaryIp}:${httpPort}`
      : localUrl || resolved.baseUrl);
  const httpsUrl =
    (info && info.httpsUrl) ||
    (httpsPort && primaryIp ? `https://${primaryIp}:${httpsPort}` : null);
  const runtime =
    resolved.runtime ||
    (isLoopback
      ? findRuntimeTokenMetadata({
          ...options,
          port: httpPort,
          portExplicit: true,
        })
      : null);

  return {
    running,
    status: probe.status,
    ...(probe.status === 'tls_error'
      ? {
          errorCode: probe.code || getTlsErrorCode(probe.error),
          ...(probe.error && probe.error.message
            ? { errorMessage: probe.error.message }
            : {}),
          hint:
            (probe.error &&
              formatTlsErrorHint(probe.error, {
                hostAlias: options.hostAlias || null,
                baseUrl: resolved.baseUrl,
              })) ||
            probe.hint ||
            formatTlsErrorHint(probe.error),
        }
      : {}),
    isRemote: !isLoopback,
    hostAlias: options.hostAlias || null,
    targetSource: options.targetSource || null,
    targetUrl: resolved.baseUrl,
    pid: running && runtime ? runtime.pid : null,
    version,
    updateStatus,
    httpPort,
    httpsPort,
    httpsEnabled,
    localUrl,
    url,
    httpsUrl,
    hostname: (info && info.hostname) || null,
    primaryIp,
    downloadsDir: (info && info.downloadsDir) || null,
  };
}

async function startServer(options = {}) {
  const resolved = resolveTargetServerEndpoint(options);
  assertLoopbackLifecycleTarget('Starting', resolved, options);
  const result = await ensureServerRunning({
    ...options,
    host: resolved.host,
    port: resolved.port,
    baseUrl: resolved.baseUrl,
    portExplicit: resolved.portExplicit,
    autoStart: true,
  });
  const status = await getServerStatus({
    ...options,
    host: resolved.host,
    port: resolved.port,
    baseUrl: resolved.baseUrl,
    portExplicit: true,
  });
  return {
    started: result.started,
    alreadyRunning: !result.started,
    ...status,
    pid: result.pid || status.pid || null,
  };
}

async function stopServer(options = {}) {
  const resolved = resolveTargetServerEndpoint(options);
  assertLoopbackLifecycleTarget('Stopping', resolved, options);
  const fetchImpl = options.fetchImpl || fetch;
  const timeoutMs = options.timeoutMs || DEFAULT_STOP_TIMEOUT_MS;
  const probeImpl = options.probeImpl || probeAirBridge;
  const probeOptions = options.httpsAgent
    ? { agent: options.httpsAgent }
    : undefined;
  const probe = await probeImpl(resolved.baseUrl, 1200, probeOptions);
  const runtime =
    resolved.runtime ||
    findRuntimeTokenMetadata({
      ...options,
      port: resolved.port,
      portExplicit: true,
    });

  if (isServerOfflineProbeStatus(probe.status)) {
    if (runtime && runtime.pid && isProcessAlive(runtime.pid)) {
      try {
        process.kill(runtime.pid, 'SIGTERM');
      } catch {}
      return {
        stopped: true,
        wasRunning: true,
        pid: runtime.pid,
        httpPort: runtime.port,
      };
    }
    return {
      stopped: false,
      wasRunning: false,
      pid: null,
      httpPort: resolved.port,
    };
  }

  const hostToken = resolveLifecycleHostToken(resolved, runtime, probe);
  let stoppedViaApi = false;
  if (hostToken) {
    try {
      const apiRes = await callHostLifecycleEndpoint(
        resolved.baseUrl,
        '/api/network-settings/stop',
        hostToken,
        fetchImpl,
      );
      if (apiRes.ok) {
        stoppedViaApi = true;
      }
    } catch {}
  }

  const waitUntilStopped = async (waitMs) => {
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      const check = await probeImpl(resolved.baseUrl, 500, probeOptions);
      const pidGone = !runtime?.pid || !isProcessAlive(runtime.pid);
      if (isServerOfflineProbeStatus(check.status) && pidGone) {
        return true;
      }
      await delay(150);
    }
    return false;
  };

  if (stoppedViaApi && (await waitUntilStopped(Math.min(timeoutMs, 3000)))) {
    return {
      stopped: true,
      wasRunning: true,
      pid: runtime?.pid || null,
      httpPort: resolved.port,
    };
  }

  if (runtime && runtime.pid && isProcessAlive(runtime.pid)) {
    try {
      process.kill(runtime.pid, 'SIGTERM');
    } catch {}
    if (await waitUntilStopped(timeoutMs)) {
      return {
        stopped: true,
        wasRunning: true,
        pid: runtime.pid,
        httpPort: resolved.port,
      };
    }
  }

  const finalProbe = await probeImpl(resolved.baseUrl, 500, probeOptions);
  if (isServerOfflineProbeStatus(finalProbe.status)) {
    return {
      stopped: true,
      wasRunning: true,
      pid: runtime?.pid || null,
      httpPort: resolved.port,
    };
  }

  throw new Error(
    `Unable to stop AirBridge server at ${resolved.baseUrl}. No host runtime token or PID metadata was found on disk or via loopback probe; verify the target port (--port) or stop the AirBridge process manually.`,
  );
}

async function restartServer(options = {}) {
  const resolved = resolveTargetServerEndpoint(options);
  assertLoopbackLifecycleTarget('Restarting', resolved, options);
  const fetchImpl = options.fetchImpl || fetch;
  const timeoutMs = options.timeoutMs || DEFAULT_STARTUP_TIMEOUT_MS;
  const probeImpl = options.probeImpl || probeAirBridge;
  const probeOptions = options.httpsAgent
    ? { agent: options.httpsAgent }
    : undefined;
  const probe = await probeImpl(resolved.baseUrl, 1200, probeOptions);

  if (isServerOfflineProbeStatus(probe.status)) {
    const started = await startServer(options);
    return {
      restarted: true,
      inProcess: false,
      ...started,
    };
  }

  const runtime =
    resolved.runtime ||
    findRuntimeTokenMetadata({
      ...options,
      port: resolved.port,
      portExplicit: true,
    });

  const hostToken = resolveLifecycleHostToken(resolved, runtime, probe);

  if (hostToken) {
    const apiRes = await callHostLifecycleEndpoint(
      resolved.baseUrl,
      '/api/network-settings/restart',
      hostToken,
      fetchImpl,
    );
    if (!apiRes.ok) {
      const reason =
        (apiRes.payload && apiRes.payload.error) ||
        `Server restart failed with HTTP ${apiRes.status}`;
      throw new Error(reason);
    }

    const nextPort =
      Number(apiRes.payload?.targetRuntime?.httpPort) || resolved.port;
    const nextBaseUrl = formatBaseUrl(resolved.host, nextPort);
    const deadline = Date.now() + timeoutMs;
    await delay(100);
    while (Date.now() < deadline) {
      const nextProbe = await probeImpl(
        nextBaseUrl,
        Math.min(1000, Math.max(100, deadline - Date.now())),
        probeOptions,
      );
      if (nextProbe.status === 'ready') {
        const status = await getServerStatus({
          ...options,
          host: resolved.host,
          port: nextPort,
          baseUrl: nextBaseUrl,
          portExplicit: true,
        });
        return {
          restarted: true,
          inProcess: true,
          ...status,
        };
      }
      await delay(PROBE_INTERVAL_MS);
    }
    throw new Error(
      `AirBridge server did not come back online at ${nextBaseUrl} within ${Math.round(timeoutMs / 1000)}s.`,
    );
  }

  await stopServer(options);
  const started = await startServer(options);
  return {
    restarted: true,
    inProcess: false,
    ...started,
  };
}

module.exports = {
  DEFAULT_MDNS_RECOVERY_TIMEOUT_MS,
  isLoopbackHost,
  isInteractiveTty,
  promptLine,
  probeAirBridge,
  recoverStaleHostProfile,
  ensureServerRunning,
  resolveConfiguredPort,
  findRuntimeTokenMetadata,
  resolveTargetServerEndpoint,
  resolveCliConnectionTarget,
  getServerStatus,
  startServer,
  stopServer,
  restartServer,
};
