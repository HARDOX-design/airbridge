const clipboardClient =
  typeof module !== 'undefined' &&
  module.exports &&
  typeof require === 'function'
    ? require('./clipboard-client.js')
    : globalThis.AirBridgeClipboardClient;

const DISABLED_KEY = 'airbridge_server_enabled';
const { API_BASE, MAX_CLIPBOARD_BYTES } = clipboardClient;
const LAST_CONTEXT_MENU_ERROR_KEY = 'airbridge_last_context_menu_error';
const DEFAULT_ACTION_TITLE = 'AirBridge controls';

const POPUP_VALIDATION_MESSAGES = {
  emptyMessage: 'Enter a link or note to send.',
  tooLongMessage: 'Text exceeds the 256 KiB limit.',
};

function formatPopupFallbackError(status) {
  return `Could not send (${status}).`;
}

function validateClipboardText(text) {
  return clipboardClient.validateClipboardText(text, POPUP_VALIDATION_MESSAGES);
}

function formatRoomAddress(info) {
  if (!info || typeof info !== 'object') return '';
  if (typeof info.url === 'string' && info.url.trim()) {
    return info.url.trim().replace(/^https?:\/\//i, '');
  }
  if (
    typeof info.primaryIp === 'string' &&
    info.primaryIp.trim() &&
    info.port
  ) {
    return `${info.primaryIp.trim()}:${info.port}`;
  }
  return '';
}

function formatPeerStatus(info) {
  if (!info || typeof info !== 'object') {
    return {
      text: 'Available to devices on your local network',
      isMono: false,
    };
  }
  const count = Number.isFinite(Number(info.connectedCount))
    ? Math.max(0, Math.floor(Number(info.connectedCount)))
    : 0;
  const deviceLabel =
    count === 1 ? '1 device connected' : `${count} devices connected`;
  const address = formatRoomAddress(info);
  return {
    text: address ? `${deviceLabel} · ${address}` : deviceLabel,
    isMono: true,
    connectedCount: count,
  };
}

function formatTabPreview(url) {
  if (typeof url !== 'string' || !url.trim()) return '';
  return url.trim().replace(/^https?:\/\//i, '');
}

function isShareableTabUrl(url) {
  return typeof url === 'string' && /^https?:\/\//i.test(url.trim());
}

function formatSentConfirmation(connectedCount) {
  if (
    typeof connectedCount === 'number' &&
    Number.isFinite(connectedCount) &&
    connectedCount > 0
  ) {
    return connectedCount === 1
      ? 'Sent to 1 device'
      : `Sent to ${connectedCount} devices`;
  }
  return 'Sent to AirBridge clipboard';
}

async function fetchServerInfo(options = {}) {
  const apiBase = options.apiBase || API_BASE;
  const fetchImpl = options.fetchImpl || fetch;
  const response = await fetchImpl(`${apiBase}/api/info`, {
    method: 'GET',
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) {
    throw new Error(`Unable to read server info (${response.status}).`);
  }
  return response.json();
}

function postClipboardPayload(text, options = {}) {
  return clipboardClient.postClipboardText(text, {
    ...options,
    formatFallbackError:
      options.formatFallbackError || formatPopupFallbackError,
  });
}

function postClipboardWithAutoStart(text, options = {}) {
  return clipboardClient.sendClipboardWithAutoStart(text, {
    ...options,
    ...POPUP_VALIDATION_MESSAGES,
    formatFallbackError:
      options.formatFallbackError || formatPopupFallbackError,
  });
}

async function openOrFocusDashboard(
  chromeApi = typeof chrome !== 'undefined' ? chrome : null,
) {
  if (!chromeApi || !chromeApi.runtime || !chromeApi.tabs) return null;
  const dashboardUrl = chromeApi.runtime.getURL('index.html');
  if (typeof chromeApi.runtime.getContexts === 'function') {
    try {
      const contexts = await chromeApi.runtime.getContexts({
        contextTypes: ['TAB'],
        documentUrls: [dashboardUrl],
      });
      const dashboard = Array.isArray(contexts) ? contexts[0] : null;
      if (dashboard && typeof dashboard.tabId === 'number') {
        await chromeApi.tabs.update(dashboard.tabId, { active: true });
        if (
          typeof dashboard.windowId === 'number' &&
          chromeApi.windows &&
          typeof chromeApi.windows.update === 'function'
        ) {
          await chromeApi.windows.update(dashboard.windowId, { focused: true });
        }
        return { reused: true, tabId: dashboard.tabId };
      }
    } catch {
      // A tab or window can close between lookup and activation.
    }
  }
  const tab = await chromeApi.tabs.create({ url: dashboardUrl });
  return { reused: false, tab };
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

function initPopup(options = {}) {
  const doc =
    options.doc || (typeof document !== 'undefined' ? document : null);
  const chromeApi =
    options.chromeApi || (typeof chrome !== 'undefined' ? chrome : null);
  const fetchImpl =
    options.fetchImpl || (typeof fetch !== 'undefined' ? fetch : null);
  const apiBase = options.apiBase || API_BASE;

  if (!doc) return;

  const toggleButton = doc.getElementById('toggle');
  const openButton = doc.getElementById('open-dashboard');
  const statusTitle = doc.getElementById('status-title');
  const statusDetail = doc.getElementById('status-detail');
  const statusDot = doc.getElementById('status-dot');
  const switchState = doc.getElementById('switch-state');
  const message = doc.getElementById('message');
  const popupAnnouncer = doc.getElementById('popup-announcer');
  const sendTabButton = doc.getElementById('send-tab-btn');
  const currentTabUrlEl = doc.getElementById('current-tab-url');
  const quickSendInput = doc.getElementById('quick-send-input');
  const sendNoteButton = doc.getElementById('send-note-btn');
  const quickSendStatus = doc.getElementById('quick-send-status');
  const quickSendStatusText = doc.getElementById('quick-send-status-text');

  if (!toggleButton || !openButton || !statusTitle || !statusDetail) {
    return;
  }

  let running = false;
  let busy = false;
  let sending = false;
  let activeTabUrl = '';
  let lastConnectedCount = null;

  let feedbackAnnouncementFrame = 0;
  let popupMessageAnnouncementFrame = 0;

  function schedulePopupFrame(callback) {
    if (typeof requestAnimationFrame === 'function') {
      return requestAnimationFrame(callback);
    }
    return setTimeout(callback, 0);
  }

  function cancelPopupFrame(handle) {
    if (typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(handle);
      return;
    }
    clearTimeout(handle);
  }

  function announcePopupMessage(text) {
    if (!popupAnnouncer) return;
    if (popupMessageAnnouncementFrame) {
      cancelPopupFrame(popupMessageAnnouncementFrame);
      popupMessageAnnouncementFrame = 0;
    }
    const trimmed = typeof text === 'string' ? text.trim() : '';
    popupAnnouncer.textContent = '';
    if (!trimmed) return;
    popupMessageAnnouncementFrame = schedulePopupFrame(() => {
      popupMessageAnnouncementFrame = 0;
      popupAnnouncer.textContent = trimmed;
    });
  }

  function setPopupMessage(text) {
    const nextText = typeof text === 'string' ? text : '';
    if (message) {
      message.textContent = nextText;
    }
    announcePopupMessage(nextText);
  }

  function setQuickSendFeedback(kind, text) {
    if (!quickSendStatus || !quickSendStatusText) return;
    if (feedbackAnnouncementFrame) {
      cancelAnimationFrame(feedbackAnnouncementFrame);
      feedbackAnnouncementFrame = 0;
    }
    if (!text) {
      quickSendStatus.className = 'quick-send-status is-empty';
      quickSendStatusText.textContent = '';
      return;
    }
    const nextClassName = `quick-send-status is-${kind}`;
    if (quickSendStatusText.textContent === text) {
      quickSendStatus.className = nextClassName;
      quickSendStatusText.textContent = '';
      feedbackAnnouncementFrame = requestAnimationFrame(() => {
        feedbackAnnouncementFrame = 0;
        quickSendStatusText.textContent = text;
      });
      return;
    }
    quickSendStatus.className = nextClassName;
    quickSendStatusText.textContent = text;
  }

  function setStatusDetail(text, isMono = false) {
    statusDetail.textContent = text;
    statusDetail.classList.toggle('is-mono', Boolean(isMono));
    statusDetail.title = text;
  }

  function updateQuickSendControls() {
    if (sendTabButton) {
      sendTabButton.disabled = sending || !activeTabUrl;
    }
    if (sendNoteButton) {
      const hasNoteText = Boolean(
        quickSendInput && quickSendInput.value.trim().length > 0,
      );
      sendNoteButton.disabled = sending || !hasNoteText;
    }
  }

  function setRunning(value) {
    running = value;
    statusTitle.textContent = value ? 'AirBridge is on' : 'AirBridge is off';
    if (!value) {
      lastConnectedCount = null;
      setStatusDetail('Files are not being shared right now', false);
    } else if (lastConnectedCount === null) {
      setStatusDetail('Available to devices on your local network', false);
    }
    statusDot.className = `dot ${value ? 'online' : 'offline'}`;
    switchState.textContent = value ? 'ON' : 'OFF';
    switchState.classList.toggle('is-on', value);
    toggleButton.setAttribute('aria-checked', String(value));
    toggleButton.classList.toggle('is-on', value);
    toggleButton.disabled = busy;
    openButton.hidden = !value;
  }

  function sendNativeMessage(action) {
    const setupErrorMessage =
      chromeApi && chromeApi.runtime
        ? `Host setup required. Run node native-host/install.cjs ${chromeApi.runtime.id || ''} from the AirBridge folder.`
        : 'Native host unavailable.';
    return clipboardClient.sendNativeHostMessage(action, {
      chromeApi,
      unavailableMessage: setupErrorMessage,
      transportErrorMessage: setupErrorMessage,
      fallbackErrorMessage: 'AirBridge could not complete that action.',
    });
  }

  function setExtensionEnabled(value) {
    try {
      localStorage.setItem(DISABLED_KEY, value ? 'true' : 'false');
    } catch {}
  }

  async function refreshLiveInfo() {
    try {
      const info = await fetchServerInfo({ apiBase, fetchImpl });
      const formatted = formatPeerStatus(info);
      lastConnectedCount = formatted.connectedCount;
      setStatusDetail(formatted.text, formatted.isMono);
      return info;
    } catch {
      lastConnectedCount = null;
      if (running) {
        setStatusDetail('Available to devices on your local network', false);
      }
      return null;
    }
  }

  async function loadPersistedContextMenuError() {
    if (
      !chromeApi ||
      !chromeApi.storage ||
      !chromeApi.storage.local ||
      typeof chromeApi.storage.local.get !== 'function'
    ) {
      return;
    }
    try {
      const stored = await chromeApi.storage.local.get(
        LAST_CONTEXT_MENU_ERROR_KEY,
      );
      const entry = stored ? stored[LAST_CONTEXT_MENU_ERROR_KEY] : null;
      if (entry && typeof entry.message === 'string' && entry.message.trim()) {
        const isStatusEmpty =
          !quickSendStatusText ||
          quickSendStatusText.textContent.trim().length === 0;
        if (!sending && quickSendStatus && isStatusEmpty) {
          setQuickSendFeedback('error', entry.message.trim());
        }
        await clearContextMenuError(chromeApi);
      }
    } catch {
      // Best-effort read of persisted context-menu errors.
    }
  }

  async function loadActiveTab() {
    if (!currentTabUrlEl) return;
    try {
      const [tab] = await chromeApi.tabs.query({
        active: true,
        currentWindow: true,
      });
      const url = tab && typeof tab.url === 'string' ? tab.url.trim() : '';
      if (isShareableTabUrl(url)) {
        activeTabUrl = url;
        const preview = formatTabPreview(url);
        currentTabUrlEl.textContent = preview;
        currentTabUrlEl.title = url;
      } else {
        activeTabUrl = '';
        currentTabUrlEl.textContent = 'Open a webpage to send its URL';
        currentTabUrlEl.title = '';
      }
    } catch {
      activeTabUrl = '';
      currentTabUrlEl.textContent = 'Active tab URL unavailable';
      currentTabUrlEl.title = '';
    }
    updateQuickSendControls();
  }

  async function refreshStatus() {
    try {
      const status = await sendNativeMessage('getStatus');
      const isRunning = Boolean(status.running);
      setRunning(isRunning);
      if (isRunning) {
        await refreshLiveInfo();
      }
    } catch (error) {
      // Fallback: if the server was started outside the native host, still show live peer info.
      const info = await refreshLiveInfo();
      if (info) {
        setRunning(true);
        const formatted = formatPeerStatus(info);
        lastConnectedCount = formatted.connectedCount;
        setStatusDetail(formatted.text, formatted.isMono);
        setPopupMessage('');
        return;
      }
      statusTitle.textContent = 'AirBridge status unavailable';
      setStatusDetail('Check the one-time extension host setup', false);
      statusDot.className = 'dot offline';
      switchState.textContent = 'CHECK SETUP';
      switchState.classList.remove('is-on');
      toggleButton.setAttribute('aria-checked', 'false');
      toggleButton.classList.remove('is-on');
      toggleButton.disabled = false;
      openButton.hidden = true;
      setPopupMessage(error.message);
    }
  }

  async function handleQuickSend(text, { clearInput = false } = {}) {
    if (sending) return;
    const validation = validateClipboardText(text);
    if (!validation.valid) {
      setQuickSendFeedback('error', validation.error);
      return;
    }

    sending = true;
    updateQuickSendControls();
    setQuickSendFeedback('pending', 'Sending...');
    void clearContextMenuError(chromeApi);

    try {
      const result = await postClipboardWithAutoStart(text, {
        apiBase,
        fetchImpl,
        onStartingServer: () => {
          setQuickSendFeedback('pending', 'Starting AirBridge...');
        },
        ensureServer: async () => {
          await sendNativeMessage('ensureServer');
          setExtensionEnabled(true);
          setRunning(true);
        },
      });

      if (result.startedServer || !running || lastConnectedCount === null) {
        setRunning(true);
        await refreshLiveInfo();
      }

      if (clearInput && quickSendInput) {
        quickSendInput.value = '';
      }
      setQuickSendFeedback(
        'success',
        formatSentConfirmation(lastConnectedCount),
      );
    } catch (error) {
      setQuickSendFeedback(
        'error',
        error instanceof Error ? error.message : 'Could not send to AirBridge.',
      );
    } finally {
      sending = false;
      updateQuickSendControls();
    }
  }

  toggleButton.addEventListener('click', async () => {
    if (busy) return;
    busy = true;
    toggleButton.disabled = true;
    switchState.textContent = running ? 'TURNING OFF' : 'STARTING';
    setPopupMessage('');

    try {
      if (running) {
        await sendNativeMessage('stopServer');
        setExtensionEnabled(false);
        setRunning(false);
      } else {
        await sendNativeMessage('ensureServer');
        setExtensionEnabled(true);
        setRunning(true);
        await refreshLiveInfo();
        await openOrFocusDashboard(chromeApi);
      }
    } catch (error) {
      setPopupMessage(error.message);
      setRunning(running);
    } finally {
      busy = false;
      toggleButton.disabled = false;
    }
  });

  openButton.addEventListener('click', async () => {
    await openOrFocusDashboard(chromeApi);
  });

  if (sendTabButton) {
    sendTabButton.addEventListener('click', () => {
      if (!activeTabUrl) {
        setQuickSendFeedback('error', 'No active webpage URL to send.');
        return;
      }
      void handleQuickSend(activeTabUrl, { clearInput: false });
    });
  }

  if (sendNoteButton && quickSendInput) {
    quickSendInput.addEventListener('input', () => {
      updateQuickSendControls();
    });

    sendNoteButton.addEventListener('click', () => {
      void handleQuickSend(quickSendInput.value, { clearInput: true });
    });

    quickSendInput.addEventListener('keydown', (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
        event.preventDefault();
        if (quickSendInput.value.trim().length === 0) {
          return;
        }
        void handleQuickSend(quickSendInput.value, { clearInput: true });
      }
    });
  }

  updateQuickSendControls();
  void loadPersistedContextMenuError();
  void loadActiveTab();
  void refreshStatus();
}

if (typeof document !== 'undefined') {
  initPopup();
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    API_BASE,
    MAX_CLIPBOARD_BYTES,
    LAST_CONTEXT_MENU_ERROR_KEY,
    DEFAULT_ACTION_TITLE,
    validateClipboardText,
    formatRoomAddress,
    formatPeerStatus,
    formatTabPreview,
    isShareableTabUrl,
    formatSentConfirmation,
    fetchServerInfo,
    postClipboardPayload,
    postClipboardWithAutoStart,
    openOrFocusDashboard,
    clearContextMenuError,
    initPopup,
  };
}
