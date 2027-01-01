'use strict';

const path = require('node:path');
const {
  resolveWebSocketCtor,
  buildPeersWsUrl,
  attachWsListener,
  decodeMessageData,
  formatWsErrorMessage,
  closeSocketSafely,
} = require('./wsPeers');
const { mapWithConcurrency } = require('../../server/lib/concurrency');
const {
  DEFAULT_CONCURRENCY,
  normalizeSafeRelativePath,
  resolveSafeOutputPath,
  encodeRemotePath,
  downloadAndMaybeDecryptFile,
} = require('./receive');
const { createCachedPassphraseResolver } = require('./e2ee');

const DEFAULT_INITIAL_RECONNECT_DELAY_MS = 500;
const DEFAULT_MAX_RECONNECT_DELAY_MS = 30000;

function computeReconnectDelayMs(attempt, options = {}) {
  const {
    initialDelayMs = DEFAULT_INITIAL_RECONNECT_DELAY_MS,
    maxDelayMs = DEFAULT_MAX_RECONNECT_DELAY_MS,
    factor = 2,
  } = options;
  const safeInitial =
    Number.isFinite(initialDelayMs) && initialDelayMs > 0
      ? initialDelayMs
      : DEFAULT_INITIAL_RECONNECT_DELAY_MS;
  const safeMax =
    Number.isFinite(maxDelayMs) && maxDelayMs >= safeInitial
      ? maxDelayMs
      : Math.max(safeInitial, DEFAULT_MAX_RECONNECT_DELAY_MS);
  const safeFactor = Number.isFinite(factor) && factor >= 1 ? factor : 2;
  const safeAttempt =
    Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 0;
  return Math.min(
    safeMax,
    Math.round(safeInitial * Math.pow(safeFactor, safeAttempt)),
  );
}

function extractUploadedFilePaths(files) {
  if (!Array.isArray(files) || files.length === 0) {
    return [];
  }
  const paths = [];
  for (const item of files) {
    if (typeof item === 'string' && item.trim()) {
      paths.push(item.trim());
      continue;
    }
    if (!item || typeof item !== 'object') {
      continue;
    }
    const candidate =
      typeof item.relativePath === 'string' && item.relativePath.trim()
        ? item.relativePath.trim()
        : typeof item.name === 'string' && item.name.trim()
          ? item.name.trim()
          : null;
    if (candidate) {
      paths.push(candidate);
    }
  }
  return paths;
}

function isFatalWsErrorEvent(errEvent) {
  const rawMessage =
    (errEvent && errEvent.error && errEvent.error.message) ||
    (errEvent && errEvent.message) ||
    '';
  return /\b401\b/.test(rawMessage) || /\b403\b/.test(rawMessage);
}

function isAbortError(err) {
  return Boolean(
    err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'),
  );
}

function watchFiles(options) {
  const {
    baseUrl,
    outDir = process.cwd(),
    overwrite = false,
    rename = false,
    verify = true,
    concurrency = DEFAULT_CONCURRENCY,
    pin = null,
    name = 'AirBridge CLI',
    decrypt = false,
    keepEncrypted = false,
    passphrase = null,
    passphraseEnv = null,
    passphraseFile = null,
    env = process.env,
    cwd = process.cwd(),
    stdin = process.stdin,
    stderr = process.stderr,
    promptPassphrase = null,
    fetchImpl = fetch,
    WebSocketImpl = null,
    tlsOptions = null,
    signal = null,
    initialReconnectDelayMs = DEFAULT_INITIAL_RECONNECT_DELAY_MS,
    maxReconnectDelayMs = DEFAULT_MAX_RECONNECT_DELAY_MS,
    setTimeoutImpl = setTimeout,
    clearTimeoutImpl = clearTimeout,
    onConnected = null,
    onFileReceived = null,
    onFileError = null,
    onReconnecting = null,
  } = options;

  if (rename && overwrite) {
    return Promise.reject(
      new Error('Cannot combine --rename with --overwrite.'),
    );
  }

  if (decrypt && keepEncrypted) {
    return Promise.reject(
      new Error('Cannot combine --decrypt with --keep-encrypted.'),
    );
  }

  let WebSocketCtor;
  let wsUrl;
  let hasCustomTls = false;
  try {
    wsUrl = buildPeersWsUrl(baseUrl, { pin, name });
    hasCustomTls = Boolean(
      wsUrl.startsWith('wss:') &&
      tlsOptions &&
      typeof tlsOptions === 'object' &&
      Object.keys(tlsOptions).length > 0,
    );
    WebSocketCtor =
      WebSocketImpl ||
      resolveWebSocketCtor({
        commandName: 'airbridge watch',
        preferWsPackage: hasCustomTls,
      });
  } catch (err) {
    return Promise.reject(err);
  }

  const resolvedOutDir = path.resolve(outDir);
  const createdDirs = new Set();
  const inFlightDirs = new Map();
  const inFlightBatches = new Set();

  const getPassphrase = createCachedPassphraseResolver({
    passphrase,
    passphraseEnv,
    passphraseFile,
    env,
    cwd,
    promptPassphrase,
    stdin,
    stderr,
    signal,
  });

  return new Promise((resolve, reject) => {
    let settled = false;
    let stopping = false;
    let activeWs = null;
    let activeUnsubscribers = [];
    let reconnectTimer = null;
    let reconnectAttempt = 0;
    let hasConnectedOnce = false;
    let downloadsCompleted = 0;

    const detachActiveSocket = (forceClose = false) => {
      for (const unsub of activeUnsubscribers.splice(0)) {
        try {
          unsub();
        } catch {
          // Ignore listener cleanup errors
        }
      }
      if (activeWs) {
        if (typeof activeWs.on === 'function') {
          activeWs.on('error', () => {});
        }
        closeSocketSafely(activeWs, forceClose, 'Watch stopped');
        activeWs = null;
      }
    };

    const clearReconnectTimer = () => {
      if (reconnectTimer !== null) {
        clearTimeoutImpl(reconnectTimer);
        reconnectTimer = null;
      }
    };

    const removeAbortListener = () => {
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    const finishResolve = () => {
      if (settled) return;
      settled = true;
      stopping = true;
      removeAbortListener();
      clearReconnectTimer();
      detachActiveSocket(false);
      Promise.allSettled(inFlightBatches).then(() => {
        resolve({
          stopped: true,
          outDir: resolvedOutDir,
          downloadsCompleted,
        });
      });
    };

    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      stopping = true;
      removeAbortListener();
      clearReconnectTimer();
      detachActiveSocket(true);
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const onAbort = () => {
      finishResolve();
    };

    if (signal) {
      if (signal.aborted) {
        finishResolve();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const handleFilesUploaded = (msg) => {
      if (stopping || settled) return;
      if (msg.isSelfUpload === true) return;

      const rawPaths = extractUploadedFilePaths(msg.files);
      if (rawPaths.length === 0) return;

      const sender =
        typeof msg.sender === 'string' && msg.sender.trim()
          ? msg.sender.trim()
          : null;
      const senderDeviceId =
        typeof msg.senderDeviceId === 'string' && msg.senderDeviceId.trim()
          ? msg.senderDeviceId.trim()
          : null;

      const batchPromise = mapWithConcurrency(
        rawPaths,
        concurrency,
        async (rawPath) => {
          if (stopping || settled || (signal && signal.aborted)) {
            return;
          }
          try {
            const safeRel = normalizeSafeRelativePath(rawPath);
            const { destPath } = resolveSafeOutputPath(resolvedOutDir, safeRel);
            const fileUrl = `${baseUrl}/api/files/${encodeRemotePath(safeRel)}`;
            const res = await downloadAndMaybeDecryptFile({
              url: fileUrl,
              destPath,
              remotePath: safeRel,
              outDir: resolvedOutDir,
              overwrite,
              rename,
              resume: false,
              verify,
              pin,
              decrypt,
              keepEncrypted,
              getPassphrase,
              createdDirs,
              inFlightDirs,
              fetchImpl,
              signal,
            });
            downloadsCompleted += 1;
            if (typeof onFileReceived === 'function') {
              onFileReceived({
                remotePath: safeRel,
                localPath: res.localPath,
                size: res.size,
                renamed: res.decrypted
                  ? Boolean(res.renamed)
                  : res.localPath !== destPath,
                ...(res.decrypted ? { decrypted: true } : {}),
                sender,
                senderDeviceId,
              });
            }
          } catch (err) {
            if ((stopping || (signal && signal.aborted)) && isAbortError(err)) {
              return;
            }
            if (typeof onFileError === 'function') {
              onFileError({
                remotePath: rawPath,
                error: err instanceof Error ? err : new Error(String(err)),
                sender,
                senderDeviceId,
              });
            }
          }
        },
      );

      inFlightBatches.add(batchPromise);
      batchPromise.finally(() => {
        inFlightBatches.delete(batchPromise);
      });
    };

    const handleDirectPipeOffer = (msg) => {
      if (stopping || settled || (signal && signal.aborted)) return;
      const offer =
        msg && msg.offer && typeof msg.offer === 'object' ? msg.offer : null;
      if (!offer) return;

      const pipeId =
        typeof offer.pipeId === 'string' ? offer.pipeId.trim() : '';
      if (!pipeId) return;

      const rawPath =
        typeof offer.relativePath === 'string' && offer.relativePath.trim()
          ? offer.relativePath.trim()
          : typeof offer.filename === 'string' && offer.filename.trim()
            ? offer.filename.trim()
            : '';
      if (!rawPath) return;

      const downloadToken =
        typeof msg.downloadToken === 'string' ? msg.downloadToken.trim() : '';
      const sender =
        typeof offer.senderName === 'string' && offer.senderName.trim()
          ? offer.senderName.trim()
          : null;
      const senderDeviceId =
        typeof offer.senderId === 'string' && offer.senderId.trim()
          ? offer.senderId.trim()
          : null;

      const transferPromise = (async () => {
        if (stopping || settled || (signal && signal.aborted)) {
          return;
        }
        try {
          const safeRel = normalizeSafeRelativePath(rawPath);
          const { destPath } = resolveSafeOutputPath(resolvedOutDir, safeRel);
          const tokenQuery = downloadToken
            ? `?tok=${encodeURIComponent(downloadToken)}`
            : '';
          const directUrl = `${baseUrl}/api/direct-pipe/${encodeURIComponent(pipeId)}/download${tokenQuery}`;
          const res = await downloadAndMaybeDecryptFile({
            url: directUrl,
            destPath,
            remotePath: safeRel,
            outDir: resolvedOutDir,
            overwrite,
            rename,
            resume: false,
            verify,
            pin,
            decrypt,
            keepEncrypted,
            getPassphrase,
            createdDirs,
            inFlightDirs,
            fetchImpl,
            signal,
            maxRetries: 0,
          });
          downloadsCompleted += 1;
          if (typeof onFileReceived === 'function') {
            onFileReceived({
              remotePath: safeRel,
              localPath: res.localPath,
              size: res.size,
              renamed: res.decrypted
                ? Boolean(res.renamed)
                : res.localPath !== destPath,
              ...(res.decrypted ? { decrypted: true } : {}),
              sender,
              senderDeviceId,
              transport: 'direct',
              pipeId,
            });
          }
        } catch (err) {
          if ((stopping || (signal && signal.aborted)) && isAbortError(err)) {
            return;
          }
          if (typeof onFileError === 'function') {
            onFileError({
              remotePath: rawPath,
              error: err instanceof Error ? err : new Error(String(err)),
              sender,
              senderDeviceId,
              transport: 'direct',
              pipeId,
            });
          }
        }
      })();

      inFlightBatches.add(transferPromise);
      transferPromise.finally(() => {
        inFlightBatches.delete(transferPromise);
      });
    };

    const scheduleReconnect = (reason) => {
      if (stopping || settled) return;
      clearReconnectTimer();
      const delayMs = computeReconnectDelayMs(reconnectAttempt, {
        initialDelayMs: initialReconnectDelayMs,
        maxDelayMs: maxReconnectDelayMs,
      });
      reconnectAttempt += 1;
      if (typeof onReconnecting === 'function') {
        onReconnecting({
          attempt: reconnectAttempt,
          delayMs,
          reason,
        });
      }
      reconnectTimer = setTimeoutImpl(() => {
        reconnectTimer = null;
        if (!stopping && !settled) {
          connect();
        }
      }, delayMs);
    };

    const connect = () => {
      if (stopping || settled) return;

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
        scheduleReconnect(
          `Failed to open WebSocket: ${err && err.message ? err.message : String(err)}`,
        );
        return;
      }

      activeWs = ws;
      activeUnsubscribers = [];
      let connectionHandled = false;
      let lastErrorMessage = null;

      const onMessage = (eventOrRaw) => {
        if (stopping || settled || activeWs !== ws) return;
        decodeMessageData(eventOrRaw)
          .then((text) => {
            if (stopping || settled || activeWs !== ws || !text) return;
            let msg;
            try {
              msg = JSON.parse(text);
            } catch {
              return;
            }
            if (!msg || typeof msg !== 'object') return;

            if (msg.type === 'init') {
              const clientId =
                msg.clientId || (msg.deviceInfo && msg.deviceInfo.id) || null;
              const reconnected = hasConnectedOnce;
              hasConnectedOnce = true;
              reconnectAttempt = 0;
              if (typeof onConnected === 'function') {
                onConnected({
                  clientId,
                  baseUrl,
                  outDir: resolvedOutDir,
                  reconnected,
                });
              }
              return;
            }

            if (msg.type === 'files_uploaded') {
              handleFilesUploaded(msg);
              return;
            }

            if (msg.type === 'direct_pipe_offer') {
              handleDirectPipeOffer(msg);
              return;
            }

            if (msg.type === 'room_full') {
              const detail =
                msg.message ||
                `Room is full (${msg.currentCount || 0}/${msg.maxParticipants || 0} participants).`;
              finishReject(new Error(`Cannot watch files: ${detail}`));
              return;
            }

            if (msg.type === 'auth_required') {
              if (msg.requiresApproval) {
                finishReject(
                  new Error(
                    'Host device approval is required by Office Security before watching files.',
                  ),
                );
              } else {
                finishReject(
                  new Error(
                    'Office Security PIN is required. Re-run with --pin <pin>.',
                  ),
                );
              }
              return;
            }

            if (msg.type === 'device_id_conflict') {
              finishReject(
                new Error(
                  msg.error ||
                    'Device ID conflict while connecting to AirBridge.',
                ),
              );
            }
          })
          .catch(() => {
            // Ignore malformed frames and keep watching
          });
      };

      const onError = (errEvent) => {
        if (stopping || settled || activeWs !== ws) return;
        const formatted = formatWsErrorMessage(errEvent);
        lastErrorMessage = formatted;
        if (isFatalWsErrorEvent(errEvent)) {
          connectionHandled = true;
          finishReject(new Error(formatted));
          return;
        }
        if (connectionHandled) return;
        connectionHandled = true;
        detachActiveSocket(true);
        scheduleReconnect(formatted);
      };

      const onClose = (closeEvent) => {
        if (stopping || settled || activeWs !== ws || connectionHandled) return;
        connectionHandled = true;
        const code =
          closeEvent && typeof closeEvent === 'object'
            ? closeEvent.code
            : closeEvent;
        const reason =
          closeEvent && typeof closeEvent === 'object' ? closeEvent.reason : '';

        if (code === 4003) {
          finishReject(new Error('Cannot watch files: Room is full.'));
          return;
        }

        detachActiveSocket(false);
        const closeDetail =
          lastErrorMessage ||
          (reason
            ? `WebSocket closed: ${reason}`
            : code
              ? `WebSocket closed (code ${code})`
              : 'WebSocket closed');
        scheduleReconnect(closeDetail);
      };

      activeUnsubscribers.push(attachWsListener(ws, 'message', onMessage));
      activeUnsubscribers.push(attachWsListener(ws, 'error', onError));
      activeUnsubscribers.push(attachWsListener(ws, 'close', onClose));
    };

    connect();
  });
}

module.exports = {
  DEFAULT_INITIAL_RECONNECT_DELAY_MS,
  DEFAULT_MAX_RECONNECT_DELAY_MS,
  computeReconnectDelayMs,
  extractUploadedFilePaths,
  watchFiles,
};
