const os = require('os');

/**
 * Creates a serialized OS clipboard poller that:
 * - Uses an optional persistent OS clipboard change-count watcher when provided,
 *   spawning zero idle subprocesses while the clipboard stays unchanged.
 * - Starts the watcher lazily when connectedClients.size > 0 and allowClipboard is not false,
 *   and stops it immediately when no clients remain, allowClipboard becomes false, or stop() runs.
 * - Restarts crashed watchers with bounded exponential backoff and falls back to serialized
 *   polling if the persistent helper fails repeatedly.
 * - Never overlaps OS clipboard subprocesses (uses serialized reads and self-scheduling setTimeout).
 * - Waits for the startup clipboard seed to settle before activating the watcher or polling timer.
 * - Syncs both UTF-8 text and clipboard images (PNG/JPEG/TIFF->PNG) with echo suppression.
 * - Re-checks allowClipboard and stopped state after async awaits before mutating or broadcasting.
 * - Stops cleanly on shutdown, clearing any pending timer and preventing further scheduling.
 */
function createOsClipboardPoller({
  readOsClipboard,
  readOsClipboardImage = null,
  getOsClipboardImageSignature = null,
  clipboardImageStore = null,
  clipboardWatcher = null,
  stateStore,
  connectedClients,
  broadcast,
  getLastSyncedOsClip,
  setLastSyncedOsClip,
  getLastSyncedOsClipImageHash = null,
  setLastSyncedOsClipImageHash = null,
  getHostName = () => os.hostname().split('.')[0] || 'Host',
  pollIntervalMs = 900,
  watcherMaxRestarts = 3,
  watcherRestartBaseDelayMs = 1000,
  watcherRestartMaxDelayMs = 10000,
  watcherStableResetMs = 30000,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  nowFn = Date.now,
  seedOnStart = true,
  enabled = true,
  lazyPolling = false,
}) {
  let internalLastSynced = '';
  const readLastSynced = getLastSyncedOsClip || (() => internalLastSynced);
  const writeLastSynced =
    setLastSyncedOsClip ||
    ((val) => {
      internalLastSynced = val;
    });

  let internalLastImageHash = '';
  const readLastImageHash =
    getLastSyncedOsClipImageHash || (() => internalLastImageHash);
  const writeLastImageHash =
    setLastSyncedOsClipImageHash ||
    ((val) => {
      internalLastImageHash = val;
    });

  let lastSeenImageSignature = '';
  let lastSeenSequence = null;
  let timer = null;
  let restartTimer = null;
  let stopped = false;
  let started = false;
  let seedSettled = false;
  let watcherActive = false;
  let watcherStartedAt = 0;
  let watcherRestartAttempts = 0;
  let fallbackToPolling = false;
  let pollInFlight = false;
  let pendingWatcherChange = false;

  function isClipboardAllowed() {
    const s = stateStore.getState();
    return !(s && s.roomSettings && s.roomSettings.allowClipboard === false);
  }

  function canWatch() {
    return (
      started &&
      !stopped &&
      seedSettled &&
      connectedClients.size > 0 &&
      isClipboardAllowed()
    );
  }

  function clearPollTimer() {
    if (timer !== null) {
      clearTimeoutFn(timer);
      timer = null;
    }
  }

  function clearRestartTimer() {
    if (restartTimer !== null) {
      clearTimeoutFn(restartTimer);
      restartTimer = null;
    }
  }

  function scheduleNext() {
    if (stopped || !enabled) return;
    if (((clipboardWatcher && fallbackToPolling) || lazyPolling) && !canWatch())
      return;
    if (timer !== null) return;
    timer = setTimeoutFn(() => {
      timer = null;
      void pollOnce();
    }, pollIntervalMs);
    if (timer && typeof timer.unref === 'function') {
      timer.unref();
    }
  }

  function stopWatcherOnly() {
    clearRestartTimer();
    pendingWatcherChange = false;
    if (clipboardWatcher && watcherActive) {
      watcherActive = false;
      try {
        clipboardWatcher.stop();
      } catch {}
    }
  }

  async function runClipboardCheck() {
    const syncedText = await pollTextOnce();
    if (
      !syncedText &&
      !stopped &&
      isClipboardAllowed() &&
      readOsClipboardImage &&
      clipboardImageStore
    ) {
      await pollImageOnce();
    }
  }

  async function drainWatcherChanges() {
    if (pollInFlight || stopped) return;
    pollInFlight = true;
    try {
      do {
        pendingWatcherChange = false;
        if (stopped || connectedClients.size === 0 || !isClipboardAllowed()) {
          if (!canWatch()) {
            stopWatcherOnly();
          }
          break;
        }
        await runClipboardCheck();
      } while (
        pendingWatcherChange &&
        !stopped &&
        connectedClients.size > 0 &&
        isClipboardAllowed()
      );
    } catch {
      // Keep the watcher loop resilient if clipboard read or state recording rejects
    } finally {
      pollInFlight = false;
    }
  }

  function handleWatcherChange(seq) {
    if (stopped) return;
    if (connectedClients.size === 0 || !isClipboardAllowed()) {
      stopWatcherOnly();
      return;
    }
    const normalized = String(seq ?? '').trim();
    if (!normalized) return;
    if (normalized === lastSeenSequence) return;
    lastSeenSequence = normalized;

    if (pollInFlight) {
      pendingWatcherChange = true;
      return;
    }
    void drainWatcherChanges();
  }

  function handleWatcherExit() {
    watcherActive = false;
    if (stopped || !canWatch()) {
      clearRestartTimer();
      return;
    }

    if (
      watcherStartedAt > 0 &&
      nowFn() - watcherStartedAt >= watcherStableResetMs
    ) {
      watcherRestartAttempts = 0;
    }

    if (watcherRestartAttempts >= watcherMaxRestarts) {
      fallbackToPolling = true;
      clearRestartTimer();
      scheduleNext();
      return;
    }

    const delay = Math.min(
      watcherRestartMaxDelayMs,
      watcherRestartBaseDelayMs * Math.pow(2, watcherRestartAttempts),
    );
    watcherRestartAttempts++;
    clearRestartTimer();
    restartTimer = setTimeoutFn(() => {
      restartTimer = null;
      if (!stopped && canWatch() && !fallbackToPolling) {
        startWatcher();
      }
    }, delay);
    if (restartTimer && typeof restartTimer.unref === 'function') {
      restartTimer.unref();
    }
  }

  function startWatcher() {
    if (!clipboardWatcher || watcherActive || fallbackToPolling || !canWatch())
      return;
    clearRestartTimer();
    watcherStartedAt = nowFn();
    watcherActive = true;
    let startedOk = false;
    try {
      startedOk =
        clipboardWatcher.start({
          onChange: handleWatcherChange,
          onExit: handleWatcherExit,
          onError: () => {},
        }) !== false;
    } catch {
      startedOk = false;
    }
    if (!startedOk && watcherActive) {
      handleWatcherExit();
    }
  }

  function syncWatcherState() {
    if (stopped || !enabled) {
      stopWatcherOnly();
      clearPollTimer();
      return;
    }
    if (!started || !seedSettled) return;
    if (!clipboardWatcher) {
      if (!lazyPolling) return;
      if (canWatch()) {
        scheduleNext();
      } else {
        clearPollTimer();
      }
      return;
    }

    if (canWatch()) {
      if (fallbackToPolling) {
        scheduleNext();
      } else if (!watcherActive && restartTimer === null) {
        startWatcher();
      }
    } else {
      stopWatcherOnly();
      clearPollTimer();
    }
  }

  async function pollTextOnce() {
    const text = await readOsClipboard();
    if (stopped || !isClipboardAllowed()) return false;
    if (!text || !text.trim() || text === readLastSynced()) return false;

    writeLastSynced(text);
    const clipItem = {
      id:
        'clip_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
      kind: 'text',
      text,
      from: getHostName(),
      timestamp: Date.now(),
      isUrl: /^https?:\/\//i.test(text.trim()),
      isPhone: /^\+?[0-9\s-]{7,15}$/.test(text.trim()),
    };
    await stateStore.recordClipboardItem(clipItem);
    if (stopped || !isClipboardAllowed()) return true;
    broadcast({ type: 'clipboard_sync', payload: clipItem });
    return true;
  }

  async function pollImageOnce() {
    if (!readOsClipboardImage || !clipboardImageStore) return false;
    if (stopped || !isClipboardAllowed()) return false;

    let signature = '';
    if (getOsClipboardImageSignature) {
      signature = await getOsClipboardImageSignature();
      if (stopped || !isClipboardAllowed()) return false;
      if (!signature) {
        lastSeenImageSignature = '';
        return false;
      }
      if (signature === lastSeenImageSignature) {
        return false;
      }
    }

    const image = signature
      ? await readOsClipboardImage({ signature })
      : await readOsClipboardImage();
    if (stopped || !isClipboardAllowed()) return false;
    if (signature) {
      lastSeenImageSignature = signature;
    }
    if (!image || !image.buffer || !image.sha256) return false;
    if (image.sha256 === readLastImageHash()) return false;

    const saved = await clipboardImageStore.saveImage(image.buffer, {
      timestamp: Date.now(),
    });
    if (stopped || !isClipboardAllowed()) return false;

    writeLastImageHash(saved.sha256);
    if (!signature && image.signature) {
      lastSeenImageSignature = image.signature;
    }

    const clipItem = {
      id: saved.id,
      kind: 'image',
      text: '',
      imageId: saved.imageId,
      imageUrl: saved.imageUrl,
      mimeType: saved.mimeType,
      size: saved.size,
      filename: saved.filename,
      sha256: saved.sha256,
      from: getHostName(),
      timestamp: saved.timestamp,
      isUrl: false,
      isPhone: false,
    };
    await stateStore.recordClipboardItem(clipItem);
    await clipboardImageStore.pruneToItems(
      stateStore.getState().clipboardHistory,
    );
    if (stopped || !isClipboardAllowed()) return true;
    broadcast({ type: 'clipboard_sync', payload: clipItem });
    return true;
  }

  async function pollOnce() {
    if (stopped || !enabled) return;
    try {
      if (connectedClients.size === 0) return;
      if (!isClipboardAllowed()) return;

      await runClipboardCheck();
    } catch {
      // Keep the polling loop resilient if clipboard read or state recording rejects
    } finally {
      if (
        !stopped &&
        enabled &&
        ((!clipboardWatcher && (!lazyPolling || canWatch())) ||
          (fallbackToPolling && canWatch()))
      ) {
        scheduleNext();
      }
    }
  }

  function start() {
    if (started || stopped || !enabled) return Promise.resolve();
    started = true;

    const seedPromise =
      seedOnStart && isClipboardAllowed()
        ? Promise.resolve()
            .then(() => readOsClipboard())
            .then((t) => {
              if (!stopped && isClipboardAllowed() && t) {
                writeLastSynced(t);
              }
            })
            .then(async () => {
              if (
                stopped ||
                !isClipboardAllowed() ||
                !readOsClipboardImage ||
                !getOsClipboardImageSignature
              ) {
                return;
              }
              const sig = await getOsClipboardImageSignature();
              if (!stopped && isClipboardAllowed() && sig) {
                lastSeenImageSignature = sig;
                const img = await readOsClipboardImage({ signature: sig });
                if (!stopped && isClipboardAllowed() && img && img.sha256) {
                  writeLastImageHash(img.sha256);
                }
              }
            })
            .catch(() => {})
        : Promise.resolve();

    return seedPromise.finally(() => {
      seedSettled = true;
      if (!stopped) {
        if (clipboardWatcher || lazyPolling) {
          syncWatcherState();
        } else {
          scheduleNext();
        }
      }
    });
  }

  function stop() {
    stopped = true;
    stopWatcherOnly();
    clearPollTimer();
  }

  return {
    start,
    stop,
    pollOnce,
    refresh: syncWatcherState,
    isWatching: () => watcherActive,
    isUsingFallbackPolling: () => fallbackToPolling,
  };
}

module.exports = {
  createOsClipboardPoller,
};
