(function initAirBridgeClipboardClient(root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else if (root && typeof root === 'object') {
    root.AirBridgeClipboardClient = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : null, () => {
  const API_BASE = 'http://localhost:5050';
  const NATIVE_HOST_NAME = 'com.airbridge.host';
  const MAX_CLIPBOARD_BYTES = 256 * 1024;

  function getUtf8ByteLength(text) {
    return new TextEncoder().encode(text).length;
  }

  function validateClipboardText(text, options = {}) {
    const emptyMessage = options.emptyMessage || 'Clipboard text is required.';
    const tooLongMessage =
      options.tooLongMessage || 'Clipboard text exceeds the 256 KiB limit.';
    const maxBytes =
      typeof options.maxBytes === 'number'
        ? options.maxBytes
        : MAX_CLIPBOARD_BYTES;

    if (typeof text !== 'string' || text.trim().length === 0) {
      return { valid: false, error: emptyMessage };
    }
    if (getUtf8ByteLength(text) > maxBytes) {
      return { valid: false, error: tooLongMessage };
    }
    return { valid: true, error: '' };
  }

  async function postClipboardText(text, options = {}) {
    const apiBase = options.apiBase || API_BASE;
    const fetchImpl = options.fetchImpl || fetch;
    const formatFallbackError =
      typeof options.formatFallbackError === 'function'
        ? options.formatFallbackError
        : (status) => `Failed to send (${status})`;

    const response = await fetchImpl(`${apiBase}/api/clipboard`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    });

    if (!response.ok) {
      let errorMessage = formatFallbackError(response.status);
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

  async function sendNativeHostMessage(action, options = {}) {
    const chromeApi =
      options.chromeApi !== undefined
        ? options.chromeApi
        : typeof chrome !== 'undefined'
          ? chrome
          : null;
    const hostName = options.hostName || NATIVE_HOST_NAME;
    const unavailableMessage =
      options.unavailableMessage || 'Native host unavailable.';
    const fallbackErrorMessage =
      options.fallbackErrorMessage ||
      'AirBridge could not complete that action.';

    if (
      !chromeApi ||
      !chromeApi.runtime ||
      typeof chromeApi.runtime.sendNativeMessage !== 'function'
    ) {
      throw new Error(unavailableMessage);
    }

    let response;
    try {
      response = await chromeApi.runtime.sendNativeMessage(hostName, {
        action,
      });
    } catch (error) {
      if (typeof options.formatTransportError === 'function') {
        throw new Error(options.formatTransportError(error, chromeApi));
      }
      if (typeof options.transportErrorMessage === 'string') {
        throw new Error(options.transportErrorMessage);
      }
      throw error;
    }

    if (!response || response.ok !== true) {
      throw new Error(response?.error || fallbackErrorMessage);
    }

    return response;
  }

  async function sendClipboardWithAutoStart(text, options = {}) {
    const validation = validateClipboardText(text, options);
    if (!validation.valid) {
      throw new Error(validation.error);
    }

    try {
      const data = await postClipboardText(text, options);
      return { data, startedServer: false };
    } catch (error) {
      if (error && typeof error.status === 'number') {
        throw error;
      }
      if (typeof options.onStartingServer === 'function') {
        options.onStartingServer();
      }
      if (typeof options.ensureServer !== 'function') {
        throw new Error(
          options.missingEnsureServerMessage ||
            'AirBridge server is offline. Turn on Local network sharing and try again.',
        );
      }
      await options.ensureServer();
      const data = await postClipboardText(text, options);
      return { data, startedServer: true };
    }
  }

  return {
    API_BASE,
    NATIVE_HOST_NAME,
    MAX_CLIPBOARD_BYTES,
    getUtf8ByteLength,
    validateClipboardText,
    postClipboardText,
    sendNativeHostMessage,
    sendClipboardWithAutoStart,
  };
});
