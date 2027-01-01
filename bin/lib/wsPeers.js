'use strict';

const path = require('node:path');
const {
  isTlsCertificateError,
  getTlsErrorCode,
  formatTlsErrorHint,
} = require('./tlsClient');

const DEFAULT_WS_TIMEOUT_MS = 5000;
const DEFAULT_SERVER_WS_PATH = path.resolve(
  __dirname,
  '../../server/node_modules/ws',
);

function resolveWebSocketCtor(options = {}) {
  const preferWsPackage = Boolean(options.preferWsPackage);
  if (!preferWsPackage) {
    const hasGlobalOverride = Object.hasOwn(options, 'globalWebSocket');
    const globalCtor = hasGlobalOverride
      ? options.globalWebSocket
      : globalThis.WebSocket;
    if (typeof globalCtor === 'function') {
      return globalCtor;
    }
  }

  const requireFn = options.requireFn || require;
  const wsModulePath = options.wsModulePath || DEFAULT_SERVER_WS_PATH;

  try {
    const wsModule = requireFn(wsModulePath);
    const ctor =
      typeof wsModule === 'function'
        ? wsModule
        : wsModule && typeof wsModule.WebSocket === 'function'
          ? wsModule.WebSocket
          : null;
    if (ctor) {
      return ctor;
    }
  } catch {
    // Fall through to actionable runtime error
  }

  const commandLabel = options.commandName || 'airbridge peers';
  if (preferWsPackage) {
    throw new Error(
      `Custom TLS options (--ca-cert, --fingerprint, --insecure) for "${commandLabel}" require the "ws" package. Install "ws" in the CLI environment (e.g. npm install ws) and retry.`,
    );
  }

  throw new Error(
    `WebSocket support is unavailable for "${commandLabel}". Upgrade to Node.js 22+ or install the "ws" package in the CLI environment (e.g. npm install ws).`,
  );
}

function buildPeersWsUrl(baseUrl, options = {}) {
  const { name = 'AirBridge CLI' } = options;
  let urlObj;
  try {
    urlObj = new URL(baseUrl);
  } catch {
    throw new Error(`Invalid server URL: ${baseUrl}`);
  }

  if (urlObj.protocol === 'http:') {
    urlObj.protocol = 'ws:';
  } else if (urlObj.protocol === 'https:') {
    urlObj.protocol = 'wss:';
  } else if (urlObj.protocol !== 'ws:' && urlObj.protocol !== 'wss:') {
    throw new Error(
      `Unsupported protocol for WebSocket peer discovery: ${urlObj.protocol}`,
    );
  }

  urlObj.pathname = '/ws';
  urlObj.search = '';
  if (name) {
    urlObj.searchParams.set('name', name);
  }
  return urlObj.toString();
}

function attachWsListener(ws, eventName, handler) {
  if (typeof ws.addEventListener === 'function') {
    ws.addEventListener(eventName, handler);
    return () => {
      if (typeof ws.removeEventListener === 'function') {
        ws.removeEventListener(eventName, handler);
      }
    };
  }
  if (typeof ws.on === 'function') {
    ws.on(eventName, handler);
    return () => {
      if (typeof ws.off === 'function') {
        ws.off(eventName, handler);
      } else if (typeof ws.removeListener === 'function') {
        ws.removeListener(eventName, handler);
      }
    };
  }
  throw new Error('WebSocket implementation does not support event listeners.');
}

async function decodeMessageData(eventOrRaw) {
  const data =
    eventOrRaw && typeof eventOrRaw === 'object' && 'data' in eventOrRaw
      ? eventOrRaw.data
      : eventOrRaw;

  if (typeof data === 'string') {
    return data;
  }
  if (Buffer.isBuffer(data)) {
    return data.toString('utf8');
  }
  if (data instanceof ArrayBuffer) {
    return Buffer.from(data).toString('utf8');
  }
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString(
      'utf8',
    );
  }
  if (data && typeof data.text === 'function') {
    return data.text();
  }
  return String(data || '');
}

function formatWsErrorMessage(errEvent) {
  const errObj =
    errEvent && errEvent.error && typeof errEvent.error === 'object'
      ? errEvent.error
      : errEvent;
  if (isTlsCertificateError(errObj)) {
    const code = getTlsErrorCode(errObj);
    const detail =
      code === 'ERR_TLS_FINGERPRINT_MISMATCH' && errObj && errObj.message
        ? errObj.message
        : `TLS certificate verification failed while connecting to WebSocket${code ? ` (${code})` : ''}.`;
    return `${detail} ${formatTlsErrorHint(errObj)}`;
  }

  const rawMessage =
    (errEvent && errEvent.error && errEvent.error.message) ||
    (errEvent && errEvent.message) ||
    '';

  if (/\b401\b/.test(rawMessage)) {
    return 'Authentication required (HTTP 401). Provide a valid Office Security Room PIN with --pin <pin>.';
  }
  if (/\b429\b/.test(rawMessage)) {
    return 'Too many requests (HTTP 429). Wait before retrying peer discovery.';
  }
  if (/\b503\b/.test(rawMessage)) {
    return 'Server WebSocket capacity reached (HTTP 503). Try again shortly.';
  }
  if (/\b403\b/.test(rawMessage)) {
    return 'WebSocket connection forbidden by server (HTTP 403).';
  }
  return rawMessage || 'WebSocket connection failed while querying peers.';
}

function closeSocketSafely(ws, force = false, reason = 'Peer query complete') {
  if (!ws) return;
  try {
    if (force && typeof ws.terminate === 'function') {
      ws.terminate();
      return;
    }
    if (typeof ws.close === 'function') {
      const readyState = typeof ws.readyState === 'number' ? ws.readyState : 1;
      // 0 = CONNECTING, 1 = OPEN
      if (readyState === 0 || readyState === 1) {
        ws.close(1000, reason);
      }
    }
  } catch {
    // Ignore close errors during cleanup
  }
}

function fetchPeers(options) {
  const {
    baseUrl,
    pin = null,
    timeoutMs = DEFAULT_WS_TIMEOUT_MS,
    name = 'AirBridge CLI',
    WebSocketImpl = null,
    tlsOptions = null,
  } = options;

  const wsUrl = buildPeersWsUrl(baseUrl, { pin, name });
  const hasCustomTls = Boolean(
    wsUrl.startsWith('wss:') &&
    tlsOptions &&
    typeof tlsOptions === 'object' &&
    Object.keys(tlsOptions).length > 0,
  );
  const WebSocketCtor =
    WebSocketImpl ||
    resolveWebSocketCtor({ preferWsPackage: hasCustomTls || Boolean(pin) });

  return new Promise((resolve, reject) => {
    let ws;
    try {
      const wsOptions = {
        ...(hasCustomTls ? tlsOptions : {}),
        ...(pin ? { headers: { 'x-airbridge-pin': String(pin) } } : {}),
      };
      ws =
        Object.keys(wsOptions).length > 0
          ? new WebSocketCtor(wsUrl, wsOptions)
          : new WebSocketCtor(wsUrl);
    } catch (err) {
      reject(
        new Error(
          `Failed to open WebSocket to ${wsUrl}: ${err && err.message ? err.message : String(err)}`,
        ),
      );
      return;
    }

    let settled = false;
    let lastErrorMessage = null;
    const unsubscribers = [];

    const cleanup = (forceClose = false) => {
      clearTimeout(timer);
      for (const unsub of unsubscribers.splice(0)) {
        try {
          unsub();
        } catch {
          // Ignore listener cleanup errors
        }
      }
      // Keep a no-op error listener on ws-style EventEmitters so late close/abort errors never crash Node
      if (typeof ws.on === 'function') {
        ws.on('error', () => {});
      }
      closeSocketSafely(ws, forceClose);
    };

    const settleResolve = (value) => {
      if (settled) return;
      settled = true;
      cleanup(false);
      resolve(value);
    };

    const settleReject = (error, forceClose = false) => {
      if (settled) return;
      settled = true;
      cleanup(forceClose);
      reject(error instanceof Error ? error : new Error(String(error)));
    };

    const timer = setTimeout(
      () => {
        settleReject(
          new Error(
            `Timed out after ${timeoutMs}ms waiting for AirBridge peer list handshake.`,
          ),
          true,
        );
      },
      Math.max(100, Number(timeoutMs) || DEFAULT_WS_TIMEOUT_MS),
    );

    const onMessage = (eventOrRaw) => {
      if (settled) return;
      decodeMessageData(eventOrRaw)
        .then((text) => {
          if (settled || !text) return;
          let msg;
          try {
            msg = JSON.parse(text);
          } catch {
            return;
          }

          if (!msg || typeof msg !== 'object') return;

          if (msg.type === 'init') {
            const selfId =
              msg.clientId || (msg.deviceInfo && msg.deviceInfo.id) || null;
            const devices = Array.isArray(msg.devices) ? msg.devices : [];
            const peers = devices.filter(
              (device) => device && (!selfId || device.id !== selfId),
            );
            settleResolve({
              clientId: selfId,
              peers,
              totalConnected: devices.length,
            });
            return;
          }

          if (msg.type === 'room_full') {
            const detail =
              msg.message ||
              `Room is full (${msg.currentCount || 0}/${msg.maxParticipants || 0} participants).`;
            settleReject(new Error(`Cannot list peers: ${detail}`));
            return;
          }

          if (msg.type === 'auth_required') {
            if (msg.requiresApproval) {
              settleReject(
                new Error(
                  'Host device approval is required by Office Security before peers can be listed.',
                ),
              );
            } else {
              settleReject(
                new Error(
                  'Office Security PIN is required. Re-run with --pin <pin>.',
                ),
              );
            }
            return;
          }

          if (msg.type === 'device_id_conflict') {
            settleReject(
              new Error(
                msg.error ||
                  'Device ID conflict while connecting to AirBridge.',
              ),
            );
          }
        })
        .catch(() => {
          // Ignore malformed frame decoding errors and keep waiting until init or timeout
        });
    };

    const onError = (errEvent) => {
      if (settled) return;
      lastErrorMessage = formatWsErrorMessage(errEvent);
      settleReject(new Error(lastErrorMessage), true);
    };

    const onClose = (closeEvent) => {
      if (settled) return;
      const code =
        closeEvent && typeof closeEvent === 'object'
          ? closeEvent.code
          : closeEvent;
      const reason =
        closeEvent && typeof closeEvent === 'object' ? closeEvent.reason : '';
      if (code === 4003) {
        settleReject(new Error('Cannot list peers: Room is full.'));
        return;
      }
      if (lastErrorMessage) {
        settleReject(new Error(lastErrorMessage));
        return;
      }
      const suffix = reason ? `: ${reason}` : code ? ` (code ${code})` : '';
      settleReject(
        new Error(`WebSocket closed before receiving peer list${suffix}.`),
      );
    };

    unsubscribers.push(attachWsListener(ws, 'message', onMessage));
    unsubscribers.push(attachWsListener(ws, 'error', onError));
    unsubscribers.push(attachWsListener(ws, 'close', onClose));
  });
}

module.exports = {
  resolveWebSocketCtor,
  buildPeersWsUrl,
  attachWsListener,
  decodeMessageData,
  formatWsErrorMessage,
  closeSocketSafely,
  fetchPeers,
};
