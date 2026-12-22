const API_BASE = 'http://localhost:5050';
const NATIVE_HOST_NAME = 'com.airbridge.host';
const MAX_CLIPBOARD_BYTES = 256 * 1024;
const BADGE_DURATION_MS = 2500;
const LAST_CONTEXT_MENU_ERROR_KEY = 'airbridge_last_context_menu_error';
const DEFAULT_ACTION_TITLE = 'AirBridge controls';

const MENU_IDS = {
  LINK: 'airbridge-send-link',
  SELECTION: 'airbridge-send-selection',
  PAGE: 'airbridge-send-page',
};

const CONTEXT_MENU_ITEMS = [
  {
    id: MENU_IDS.LINK,
    title: 'Send link to AirBridge',
    contexts: ['link'],
  },
  {
    id: MENU_IDS.SELECTION,
    title: 'Send selection to AirBridge',
    contexts: ['selection'],
  },
  {
    id: MENU_IDS.PAGE,
    title: 'Send page URL to AirBridge',
    contexts: ['page'],
  },
];

let badgeClearTimer = null;

async function openDashboard() {
  const [dashboard] = await chrome.runtime.getContexts({
    contextTypes: ['TAB'],
  });
  if (dashboard) {
    try {
      await chrome.tabs.update(dashboard.tabId, { active: true });
      await chrome.windows.update(dashboard.windowId, { focused: true });
      return;
    } catch {
      // A tab or window can close between lookup and activation.
    }
  }
  await chrome.tabs.create({ url: chrome.runtime.getURL('index.html') });
}

function getUtf8ByteLength(text) {
  return new TextEncoder().encode(text).length;
}

function extractContextMenuPayload(info, tab) {
  if (!info || typeof info !== 'object') return '';
  switch (info.menuItemId) {
    case MENU_IDS.LINK:
      return typeof info.linkUrl === 'string' ? info.linkUrl.trim() : '';
    case MENU_IDS.SELECTION:
      return typeof info.selectionText === 'string' ? info.selectionText : '';
    case MENU_IDS.PAGE: {
      const pageUrl =
        typeof info.pageUrl === 'string' && info.pageUrl.trim()
          ? info.pageUrl.trim()
          : tab && typeof tab.url === 'string'
            ? tab.url.trim()
            : '';
      return pageUrl;
    }
    default:
      return '';
  }
}

function registerContextMenus(
  chromeApi = typeof chrome !== 'undefined' ? chrome : null,
) {
  if (!chromeApi || !chromeApi.contextMenus) return Promise.resolve();
  return new Promise((resolve) => {
    const createAll = () => {
      for (const item of CONTEXT_MENU_ITEMS) {
        try {
          chromeApi.contextMenus.create(item, () => {
            if (chromeApi.runtime) {
              void chromeApi.runtime.lastError;
            }
          });
        } catch {
          // Ignore duplicate creation errors during concurrent startup/install.
        }
      }
      resolve();
    };

    try {
      const maybePromise = chromeApi.contextMenus.removeAll(() => {
        if (chromeApi.runtime) {
          void chromeApi.runtime.lastError;
        }
        createAll();
      });
      if (maybePromise && typeof maybePromise.then === 'function') {
        // Callback already invoked createAll; swallow any unhandled rejection.
        maybePromise.catch(() => {});
      }
    } catch {
      createAll();
    }
  });
}

function flashBadge(
  kind,
  chromeApi = typeof chrome !== 'undefined' ? chrome : null,
  durationMs = BADGE_DURATION_MS,
) {
  if (!chromeApi || !chromeApi.action) return;
  const isSuccess = kind === 'success';
  const text = isSuccess ? '✓' : '!';
  const color = isSuccess ? '#10b981' : '#ef4444';

  if (badgeClearTimer !== null) {
    clearTimeout(badgeClearTimer);
    badgeClearTimer = null;
  }

  try {
    Promise.resolve(chromeApi.action.setBadgeBackgroundColor({ color })).catch(
      () => {},
    );
    if (typeof chromeApi.action.setBadgeTextColor === 'function') {
      Promise.resolve(
        chromeApi.action.setBadgeTextColor({ color: '#ffffff' }),
      ).catch(() => {});
    }
    Promise.resolve(chromeApi.action.setBadgeText({ text })).catch(() => {});
  } catch {
    // Badge updates are best-effort.
  }

  badgeClearTimer = setTimeout(() => {
    badgeClearTimer = null;
    try {
      Promise.resolve(chromeApi.action.setBadgeText({ text: '' })).catch(
        () => {},
      );
    } catch {
      // Ignore badge clear failures.
    }
  }, durationMs);
}

async function ensureServerRunning(
  chromeApi = typeof chrome !== 'undefined' ? chrome : null,
) {
  if (
    !chromeApi ||
    !chromeApi.runtime ||
    typeof chromeApi.runtime.sendNativeMessage !== 'function'
  ) {
    throw new Error('Native host unavailable.');
  }
  const response = await chromeApi.runtime.sendNativeMessage(NATIVE_HOST_NAME, {
    action: 'ensureServer',
  });
  if (!response || response.ok !== true) {
    throw new Error(response?.error || 'Could not start AirBridge server.');
  }
  return response;
}

async function postClipboardText(text, options = {}) {
  const apiBase = options.apiBase || API_BASE;
  const fetchImpl = options.fetchImpl || fetch;
  const response = await fetchImpl(`${apiBase}/api/clipboard`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  });

  if (!response.ok) {
    let errorMessage = `Failed to send (${response.status})`;
    try {
      const data = await response.json();
      if (data && typeof data.error === 'string' && data.error) {
        errorMessage = data.error;
      }
    } catch {
      // Ignore non-JSON error bodies.
    }
    const err = new Error(errorMessage);
    err.status = response.status;
    throw err;
  }

  return response.json();
}

async function sendTextToAirBridge(text, options = {}) {
  const chromeApi =
    options.chromeApi || (typeof chrome !== 'undefined' ? chrome : null);
  if (typeof text !== 'string' || text.trim().length === 0) {
    throw new Error('Clipboard text is required.');
  }
  if (getUtf8ByteLength(text) > MAX_CLIPBOARD_BYTES) {
    throw new Error('Clipboard text exceeds the 256 KiB limit.');
  }

  try {
    return await postClipboardText(text, options);
  } catch (error) {
    if (error && typeof error.status === 'number') {
      throw error;
    }
    await ensureServerRunning(chromeApi);
    return postClipboardText(text, options);
  }
}

async function persistContextMenuError(
  errorMessage,
  chromeApi = typeof chrome !== 'undefined' ? chrome : null,
) {
  if (!chromeApi) return;
  if (
    chromeApi.storage &&
    chromeApi.storage.local &&
    typeof chromeApi.storage.local.set === 'function'
  ) {
    try {
      await chromeApi.storage.local.set({
        [LAST_CONTEXT_MENU_ERROR_KEY]: {
          message: errorMessage,
          timestamp: Date.now(),
        },
      });
    } catch {
      // Best-effort error persistence.
    }
  }
  if (chromeApi.action && typeof chromeApi.action.setTitle === 'function') {
    try {
      await chromeApi.action.setTitle({
        title: `AirBridge — ${errorMessage}`,
      });
    } catch {
      // Best-effort tooltip update.
    }
  }
}

async function clearContextMenuError(
  chromeApi = typeof chrome !== 'undefined' ? chrome : null,
) {
  if (!chromeApi) return;
  if (
    chromeApi.storage &&
    chromeApi.storage.local &&
    typeof chromeApi.storage.local.remove === 'function'
  ) {
    try {
      await chromeApi.storage.local.remove(LAST_CONTEXT_MENU_ERROR_KEY);
    } catch {
      // Best-effort error cleanup.
    }
  }
  if (chromeApi.action && typeof chromeApi.action.setTitle === 'function') {
    try {
      await chromeApi.action.setTitle({ title: DEFAULT_ACTION_TITLE });
    } catch {
      // Best-effort tooltip reset.
    }
  }
}

async function handleContextMenuClick(info, tab, options = {}) {
  const chromeApi =
    options.chromeApi || (typeof chrome !== 'undefined' ? chrome : null);
  const badgeDurationMs =
    typeof options.badgeDurationMs === 'number'
      ? options.badgeDurationMs
      : BADGE_DURATION_MS;
  const text = extractContextMenuPayload(info, tab);
  if (!text || text.trim().length === 0) {
    const errorMessage = 'Nothing to send.';
    flashBadge('error', chromeApi, badgeDurationMs);
    await persistContextMenuError(errorMessage, chromeApi);
    return { ok: false, error: errorMessage };
  }

  try {
    const result = await sendTextToAirBridge(text, options);
    flashBadge('success', chromeApi, badgeDurationMs);
    await clearContextMenuError(chromeApi);
    return { ok: true, result };
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : 'Failed to send to AirBridge.';
    flashBadge('error', chromeApi, badgeDurationMs);
    await persistContextMenuError(errorMessage, chromeApi);
    return {
      ok: false,
      error: errorMessage,
    };
  }
}

if (typeof chrome !== 'undefined' && chrome.runtime) {
  chrome.runtime.onInstalled.addListener(({ reason }) => {
    void registerContextMenus();
    if (reason === 'install') {
      void openDashboard();
    }
  });

  if (chrome.runtime.onStartup) {
    chrome.runtime.onStartup.addListener(() => {
      void registerContextMenus();
    });
  }

  if (chrome.contextMenus && chrome.contextMenus.onClicked) {
    chrome.contextMenus.onClicked.addListener((info, tab) => {
      void handleContextMenuClick(info, tab);
    });
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    API_BASE,
    MAX_CLIPBOARD_BYTES,
    LAST_CONTEXT_MENU_ERROR_KEY,
    DEFAULT_ACTION_TITLE,
    MENU_IDS,
    CONTEXT_MENU_ITEMS,
    extractContextMenuPayload,
    registerContextMenus,
    flashBadge,
    persistContextMenuError,
    clearContextMenuError,
    sendTextToAirBridge,
    handleContextMenuClick,
  };
}
