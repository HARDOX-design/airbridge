const os = require('os');

/**
 * Creates a serialized OS clipboard poller that:
 * - Never overlaps readOsClipboard() subprocesses (uses a self-scheduling setTimeout loop).
 * - Waits for the startup clipboard seed to settle before scheduling the first poll timer.
 * - Skips spawning readOsClipboard() when no clients are connected or allowClipboard is false.
 * - Re-checks allowClipboard and stopped state after async awaits before mutating or broadcasting.
 * - Stops cleanly on shutdown, clearing any pending timer and preventing further scheduling.
 */
function createOsClipboardPoller({
  readOsClipboard,
  stateStore,
  connectedClients,
  broadcast,
  getLastSyncedOsClip,
  setLastSyncedOsClip,
  getHostName = () => os.hostname().split('.')[0] || 'Host',
  pollIntervalMs = 900,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  seedOnStart = true,
}) {
  let internalLastSynced = '';
  const readLastSynced = getLastSyncedOsClip || (() => internalLastSynced);
  const writeLastSynced = setLastSyncedOsClip || ((val) => {
    internalLastSynced = val;
  });

  let timer = null;
  let stopped = false;
  let started = false;

  function isClipboardAllowed() {
    const s = stateStore.getState();
    return !(s && s.roomSettings && s.roomSettings.allowClipboard === false);
  }

  function scheduleNext() {
    if (stopped) return;
    timer = setTimeoutFn(() => {
      timer = null;
      void pollOnce();
    }, pollIntervalMs);
    if (timer && typeof timer.unref === 'function') {
      timer.unref();
    }
  }

  async function pollOnce() {
    if (stopped) return;
    try {
      if (connectedClients.size === 0) return;
      if (!isClipboardAllowed()) return;

      const text = await readOsClipboard();
      if (stopped) return;
      if (!isClipboardAllowed()) return;
      if (!text || !text.trim() || text === readLastSynced()) return;

      writeLastSynced(text);
      const clipItem = {
        id: 'clip_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
        text,
        from: getHostName(),
        timestamp: Date.now(),
        isUrl: /^https?:\/\//i.test(text.trim()),
        isPhone: /^\+?[0-9\s-]{7,15}$/.test(text.trim()),
      };
      await stateStore.recordClipboardItem(clipItem);
      if (stopped || !isClipboardAllowed()) return;
      broadcast({ type: 'clipboard_sync', payload: clipItem });
    } catch (_) {
      // Keep the polling loop resilient if clipboard read or state recording rejects
    } finally {
      if (!stopped) {
        scheduleNext();
      }
    }
  }

  function start() {
    if (started || stopped) return Promise.resolve();
    started = true;

    const seedPromise = seedOnStart && isClipboardAllowed()
      ? Promise.resolve()
        .then(() => readOsClipboard())
        .then((t) => {
          if (!stopped && isClipboardAllowed() && t) {
            writeLastSynced(t);
          }
        })
        .catch(() => {})
      : Promise.resolve();

    return seedPromise.finally(() => {
      if (!stopped) {
        scheduleNext();
      }
    });
  }

  function stop() {
    stopped = true;
    if (timer !== null) {
      clearTimeoutFn(timer);
      timer = null;
    }
  }

  return {
    start,
    stop,
    pollOnce,
    isStopped: () => stopped,
  };
}

module.exports = {
  createOsClipboardPoller,
};
