const os = require('os');

/**
 * Creates a serialized OS clipboard poller that:
 * - Never overlaps OS clipboard subprocesses (uses a self-scheduling setTimeout loop).
 * - Waits for the startup clipboard seed to settle before scheduling the first poll timer.
 * - Skips spawning OS reads when no clients are connected or allowClipboard is false.
 * - Syncs both UTF-8 text and clipboard images (PNG/JPEG/TIFF->PNG) with echo suppression.
 * - Re-checks allowClipboard and stopped state after async awaits before mutating or broadcasting.
 * - Stops cleanly on shutdown, clearing any pending timer and preventing further scheduling.
 */
function createOsClipboardPoller({
  readOsClipboard,
  readOsClipboardImage = null,
  getOsClipboardImageSignature = null,
  clipboardImageStore = null,
  stateStore,
  connectedClients,
  broadcast,
  getLastSyncedOsClip,
  setLastSyncedOsClip,
  getLastSyncedOsClipImageHash = null,
  setLastSyncedOsClipImageHash = null,
  getHostName = () => os.hostname().split('.')[0] || 'Host',
  pollIntervalMs = 900,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  seedOnStart = true,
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

    const image = await readOsClipboardImage();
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
    if (image.signature) {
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
    if (stopped) return;
    try {
      if (connectedClients.size === 0) return;
      if (!isClipboardAllowed()) return;

      const syncedText = await pollTextOnce();
      if (!syncedText && readOsClipboardImage && clipboardImageStore) {
        await pollImageOnce();
      }
    } catch {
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
                const img = await readOsClipboardImage();
                if (!stopped && isClipboardAllowed() && img && img.sha256) {
                  writeLastImageHash(img.sha256);
                }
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
