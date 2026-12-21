const os = require('os');
const multicastDns = require('multicast-dns');

const DNS_SD_ENUM_NAME = '_services._dns-sd._udp.local';
const SERVICE_TYPE = '_airbridge._tcp.local';
const DEFAULT_TTL_SECONDS = 120;
const DEFAULT_POLL_INTERVAL_MS = 10000;
const IPV4_REGEX =
  /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

function trimEndChar(str, ch) {
  const code = ch.charCodeAt(0);
  let end = str.length;
  while (end > 0 && str.charCodeAt(end - 1) === code) {
    end -= 1;
  }
  return end === str.length ? str : str.slice(0, end);
}

function trimChar(str, ch) {
  const code = ch.charCodeAt(0);
  let start = 0;
  let end = str.length;
  while (start < end && str.charCodeAt(start) === code) {
    start += 1;
  }
  while (end > start && str.charCodeAt(end - 1) === code) {
    end -= 1;
  }
  return start === 0 && end === str.length ? str : str.slice(start, end);
}

/**
 * Sanitizes a raw OS hostname into a valid RFC 1035 DNS label ([a-z0-9-], max 63 chars).
 */
function sanitizeMdnsLabel(rawHostname) {
  const raw = String(rawHostname || '')
    .trim()
    .toLowerCase();
  let withoutLocal = raw;
  if (withoutLocal.endsWith('.local.')) {
    withoutLocal = withoutLocal.slice(0, -7);
  } else if (withoutLocal.endsWith('.local')) {
    withoutLocal = withoutLocal.slice(0, -6);
  }
  withoutLocal = trimEndChar(withoutLocal, '.');

  const collapsed = withoutLocal.replace(/[^a-z0-9]+/g, '-');
  const cleaned = trimEndChar(trimChar(collapsed, '-').slice(0, 63), '-');
  return cleaned || 'airbridge';
}

/**
 * Returns the canonical <sanitized-label>.local hostname for mDNS and TLS SANs.
 */
function getLocalHostname(rawHostname = os.hostname()) {
  return `${sanitizeMdnsLabel(rawHostname)}.local`;
}

/**
 * Checks whether a string is a valid RFC 1035 DNS name (1..253 chars, valid labels).
 */
function isValidDnsName(name) {
  if (typeof name !== 'string') return false;
  const trimmed = name.trim().toLowerCase().replace(/\.$/, '');
  if (!trimmed || trimmed.length > 253) return false;
  const labels = trimmed.split('.');
  return labels.every((label) =>
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label),
  );
}

function isValidIpv4(ip) {
  return (
    typeof ip === 'string' && IPV4_REGEX.test(ip) && !ip.startsWith('127.')
  );
}

function sanitizeServiceInstanceName(rawName, fallbackLabel) {
  const raw = String(rawName || '');
  let sanitized = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    sanitized += code <= 0x1f || code === 0x7f || code === 0x2e ? ' ' : raw[i];
  }
  const cleaned = sanitized.replace(/\s+/g, ' ').trim();
  const base = cleaned || fallbackLabel || 'AirBridge';
  // Keep UTF-8 byte length <= 63 for DNS-SD instance label
  let result = base;
  while (Buffer.byteLength(result, 'utf8') > 63) {
    result = result.slice(0, -1);
  }
  return result.trim() || 'AirBridge';
}

/**
 * Creates a pure-JS mDNS/DNS-SD responder advertising `_airbridge._tcp` and `<hostname>.local`.
 * Degrades gracefully when UDP port 5353 cannot bind or fails at runtime.
 */
function createMdnsResponder(options = {}) {
  const {
    getNetworkIps = () => ({ primaryIp: '', allIps: [] }),
    getHttpPort = () => 5050,
    getHttpsPort = () => null,
    getDisplayName = () => os.hostname(),
    hostname = os.hostname(),
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    createMdns = multicastDns,
    disabled = process.env.DISABLE_MDNS === '1',
    onError = null,
  } = options;

  const label = sanitizeMdnsLabel(hostname);
  const localHostname = `${label}.local`;
  const instanceLabel = sanitizeServiceInstanceName(
    typeof getDisplayName === 'function' ? getDisplayName() : label,
    label,
  );
  const serviceInstance = `${instanceLabel}.${SERVICE_TYPE}`;
  const targetHostLower = localHostname.toLowerCase();
  const serviceTypeLower = SERVICE_TYPE.toLowerCase();
  const serviceInstanceLower = serviceInstance.toLowerCase();

  let mdns = null;
  let active = false;
  let started = false;
  let currentIp = null;
  let currentHttpPort = null;
  let currentHttpsPort = null;
  let cachedRecords = null;
  let pollTimer = null;

  function resolveCurrentTarget() {
    let primaryIp = null;
    try {
      const net = getNetworkIps();
      if (net && isValidIpv4(net.primaryIp)) {
        primaryIp = net.primaryIp;
      }
    } catch {}
    const httpPort =
      Number(typeof getHttpPort === 'function' ? getHttpPort() : 5050) || 5050;
    const rawHttps = typeof getHttpsPort === 'function' ? getHttpsPort() : null;
    const httpsPort =
      Number.isInteger(Number(rawHttps)) && Number(rawHttps) > 0
        ? Number(rawHttps)
        : null;
    return { primaryIp, httpPort, httpsPort };
  }

  function buildTxtData(httpPort, httpsPort) {
    const entries = ['path=/', `http=${httpPort}`];
    if (httpsPort) {
      entries.push(`https=${httpsPort}`);
    }
    return entries.map((entry) => Buffer.from(entry, 'utf8'));
  }

  function buildServiceRecords({
    ip,
    httpPort,
    httpsPort,
    ttl = DEFAULT_TTL_SECONDS,
  }) {
    const records = [
      {
        name: DNS_SD_ENUM_NAME,
        type: 'PTR',
        ttl,
        data: SERVICE_TYPE,
      },
      {
        name: SERVICE_TYPE,
        type: 'PTR',
        ttl,
        data: serviceInstance,
      },
      {
        name: serviceInstance,
        type: 'SRV',
        ttl,
        flush: true,
        data: {
          priority: 0,
          weight: 0,
          port: httpPort,
          target: localHostname,
        },
      },
      {
        name: serviceInstance,
        type: 'TXT',
        ttl,
        flush: true,
        data: buildTxtData(httpPort, httpsPort),
      },
    ];

    if (isValidIpv4(ip)) {
      records.push({
        name: localHostname,
        type: 'A',
        ttl,
        flush: true,
        data: ip,
      });
    }

    return records;
  }

  function safeRespond(packet, cb) {
    if (!mdns || !active) {
      if (typeof cb === 'function') cb();
      return;
    }
    try {
      mdns.respond(packet, null, () => {
        if (typeof cb === 'function') cb();
      });
    } catch {
      if (typeof cb === 'function') cb();
    }
  }

  function announce() {
    if (!active || !mdns) return;
    const { primaryIp, httpPort, httpsPort } = resolveCurrentTarget();
    currentIp = primaryIp;
    currentHttpPort = httpPort;
    currentHttpsPort = httpsPort;

    if (!currentIp) return;
    const answers = buildServiceRecords({
      ip: currentIp,
      httpPort: currentHttpPort,
      httpsPort: currentHttpsPort,
      ttl: DEFAULT_TTL_SECONDS,
    });
    safeRespond({ answers });
  }

  function getCachedRecords(ip, httpPort, httpsPort) {
    if (
      cachedRecords &&
      cachedRecords.ip === ip &&
      cachedRecords.httpPort === httpPort &&
      cachedRecords.httpsPort === httpsPort
    ) {
      return cachedRecords;
    }

    cachedRecords = {
      ip,
      httpPort,
      httpsPort,
      aRecord: {
        name: localHostname,
        type: 'A',
        ttl: DEFAULT_TTL_SECONDS,
        flush: true,
        data: ip,
      },
      srvRecord: {
        name: serviceInstance,
        type: 'SRV',
        ttl: DEFAULT_TTL_SECONDS,
        flush: true,
        data: {
          priority: 0,
          weight: 0,
          port: httpPort,
          target: localHostname,
        },
      },
      txtRecord: {
        name: serviceInstance,
        type: 'TXT',
        ttl: DEFAULT_TTL_SECONDS,
        flush: true,
        data: buildTxtData(httpPort, httpsPort),
      },
      ptrRecord: {
        name: SERVICE_TYPE,
        type: 'PTR',
        ttl: DEFAULT_TTL_SECONDS,
        data: serviceInstance,
      },
      enumPtrRecord: {
        name: DNS_SD_ENUM_NAME,
        type: 'PTR',
        ttl: DEFAULT_TTL_SECONDS,
        data: SERVICE_TYPE,
      },
    };
    return cachedRecords;
  }

  function handleQuery(query) {
    if (
      !active ||
      !mdns ||
      !query ||
      !Array.isArray(query.questions) ||
      query.questions.length === 0
    ) {
      return;
    }

    const MATCH_HOST_A = 1;
    const MATCH_ENUM_PTR = 2;
    const MATCH_SERVICE_PTR = 3;
    const MATCH_INSTANCE_SRV = 4;
    const MATCH_INSTANCE_TXT = 5;

    let matchedActions = null;
    for (const q of query.questions) {
      if (!q || typeof q.name !== 'string') continue;
      let qType;
      if (q.type == null || q.type === '') {
        qType = 'ANY';
      } else if (typeof q.type === 'string') {
        qType = q.type.toUpperCase();
      } else {
        continue;
      }

      const rawName = q.name.toLowerCase();
      const qName = rawName.endsWith('.') ? rawName.slice(0, -1) : rawName;

      if (qName === targetHostLower && (qType === 'A' || qType === 'ANY')) {
        if (!matchedActions) matchedActions = [];
        matchedActions.push(MATCH_HOST_A);
      } else if (
        qName === DNS_SD_ENUM_NAME &&
        (qType === 'PTR' || qType === 'ANY')
      ) {
        if (!matchedActions) matchedActions = [];
        matchedActions.push(MATCH_ENUM_PTR);
      } else if (
        qName === serviceTypeLower &&
        (qType === 'PTR' || qType === 'ANY')
      ) {
        if (!matchedActions) matchedActions = [];
        matchedActions.push(MATCH_SERVICE_PTR);
      } else if (qName === serviceInstanceLower) {
        if (qType === 'SRV' || qType === 'ANY') {
          if (!matchedActions) matchedActions = [];
          matchedActions.push(MATCH_INSTANCE_SRV);
        }
        if (qType === 'TXT' || qType === 'ANY') {
          if (!matchedActions) matchedActions = [];
          matchedActions.push(MATCH_INSTANCE_TXT);
        }
      }
    }

    if (!matchedActions) return;

    const { primaryIp, httpPort, httpsPort } = resolveCurrentTarget();
    if (!primaryIp) return;
    currentIp = primaryIp;
    currentHttpPort = httpPort;
    currentHttpsPort = httpsPort;

    const { aRecord, srvRecord, txtRecord, ptrRecord, enumPtrRecord } =
      getCachedRecords(currentIp, currentHttpPort, currentHttpsPort);

    const BIT_A = 1;
    const BIT_SRV = 2;
    const BIT_TXT = 4;
    const BIT_PTR = 8;
    const BIT_ENUM_PTR = 16;

    const answers = [];
    const additionals = [];
    let seenAnswers = 0;
    let seenAdditionals = 0;

    const pushAnswer = (bit, record) => {
      if (seenAnswers & bit) return;
      seenAnswers |= bit;
      answers.push(record);
    };

    const pushAdditional = (bit, record) => {
      if (seenAdditionals & bit) return;
      seenAdditionals |= bit;
      additionals.push(record);
    };

    for (const action of matchedActions) {
      if (action === MATCH_HOST_A) {
        pushAnswer(BIT_A, aRecord);
      } else if (action === MATCH_ENUM_PTR) {
        pushAnswer(BIT_ENUM_PTR, enumPtrRecord);
      } else if (action === MATCH_SERVICE_PTR) {
        pushAnswer(BIT_PTR, ptrRecord);
        pushAdditional(BIT_SRV, srvRecord);
        pushAdditional(BIT_TXT, txtRecord);
        pushAdditional(BIT_A, aRecord);
      } else if (action === MATCH_INSTANCE_SRV) {
        pushAnswer(BIT_SRV, srvRecord);
        pushAdditional(BIT_A, aRecord);
        pushAdditional(BIT_TXT, txtRecord);
      } else if (action === MATCH_INSTANCE_TXT) {
        pushAnswer(BIT_TXT, txtRecord);
      }
    }

    if (answers.length > 0) {
      safeRespond({ answers, additionals });
    }
  }

  function refresh() {
    if (!active || !mdns) return false;
    const { primaryIp, httpPort, httpsPort } = resolveCurrentTarget();
    const ipChanged = primaryIp !== currentIp;
    const portsChanged =
      httpPort !== currentHttpPort || httpsPort !== currentHttpsPort;

    if (!ipChanged && !portsChanged) {
      return false;
    }

    if (ipChanged && isValidIpv4(currentIp)) {
      safeRespond({
        answers: [
          {
            name: localHostname,
            type: 'A',
            ttl: 0,
            flush: true,
            data: currentIp,
          },
        ],
      });
    }

    currentIp = primaryIp;
    currentHttpPort = httpPort;
    currentHttpsPort = httpsPort;

    if (isValidIpv4(currentIp)) {
      const answers = buildServiceRecords({
        ip: currentIp,
        httpPort: currentHttpPort,
        httpsPort: currentHttpsPort,
        ttl: DEFAULT_TTL_SECONDS,
      });
      safeRespond({ answers });
    }
    return true;
  }

  function deactivate(err) {
    active = false;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    const instance = mdns;
    mdns = null;
    if (instance) {
      try {
        instance.destroy();
      } catch {}
    }
    if (err && typeof onError === 'function') {
      try {
        onError(err);
      } catch {}
    }
  }

  function start() {
    if (disabled || started) {
      return false;
    }
    started = true;

    const initial = resolveCurrentTarget();
    currentIp = initial.primaryIp;
    currentHttpPort = initial.httpPort;
    currentHttpsPort = initial.httpsPort;

    try {
      mdns = createMdns({ reuseAddr: true });
    } catch (err) {
      deactivate(err);
      return false;
    }

    mdns.on('error', (err) => {
      deactivate(err);
    });

    mdns.on('warning', () => {
      // Non-fatal multicast membership warnings on disconnected interfaces are ignored
    });

    mdns.on('query', handleQuery);

    mdns.on('networkInterface', () => {
      refresh();
    });

    mdns.on('ready', () => {
      if (!mdns) return;
      active = true;
      announce();
      if (pollIntervalMs > 0 && !pollTimer) {
        pollTimer = setInterval(() => {
          refresh();
        }, pollIntervalMs);
        pollTimer.unref?.();
      }
    });

    return true;
  }

  function stop() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    const instance = mdns;
    const wasActive = active;
    active = false;
    started = false;
    mdns = null;

    if (!instance) {
      return Promise.resolve();
    }

    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(safetyTimer);
        resolve();
      };
      const safetyTimer = setTimeout(done, 400);
      safetyTimer.unref?.();

      const destroySocket = () => {
        try {
          instance.destroy(done);
        } catch {
          done();
        }
      };

      if (wasActive && isValidIpv4(currentIp)) {
        try {
          const goodbyeAnswers = buildServiceRecords({
            ip: currentIp,
            httpPort: currentHttpPort || 5050,
            httpsPort: currentHttpsPort,
            ttl: 0,
          });
          instance.respond({ answers: goodbyeAnswers }, null, destroySocket);
          return;
        } catch {}
      }
      destroySocket();
    });
  }

  function getStatus() {
    return {
      active,
      localHostname,
      serviceType: SERVICE_TYPE,
      serviceInstance,
      ip: currentIp,
    };
  }

  return {
    start,
    stop,
    refresh,
    announce,
    getStatus,
    isActive: () => active,
    localHostname,
    serviceType: SERVICE_TYPE,
    serviceInstance,
  };
}

module.exports = {
  DNS_SD_ENUM_NAME,
  SERVICE_TYPE,
  sanitizeMdnsLabel,
  getLocalHostname,
  isValidDnsName,
  createMdnsResponder,
};
