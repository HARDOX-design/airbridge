'use strict';

function buildAuthHeaders(pin, extraHeaders = {}) {
  const headers = { ...extraHeaders };
  if (pin) {
    headers['X-AirBridge-Pin'] = pin;
  }
  return headers;
}

async function parseErrorResponse(response, fallbackMessage) {
  let payload = null;
  try {
    const contentType =
      response && response.headers && typeof response.headers.get === 'function'
        ? String(response.headers.get('content-type') || '')
        : '';

    if (
      contentType.toLowerCase().includes('application/json') &&
      typeof response.json === 'function'
    ) {
      payload = await response.json();
    } else if (response && typeof response.text === 'function') {
      const text = await response.text();
      const trimmed = typeof text === 'string' ? text.trim() : '';
      if (trimmed) {
        try {
          payload = JSON.parse(trimmed);
        } catch {
          payload = { error: trimmed.slice(0, 200) };
        }
      }
    } else if (response && typeof response.json === 'function') {
      payload = await response.json();
    }
  } catch {
    payload = null;
  }

  const status = response ? response.status : undefined;
  const reason =
    (payload && payload.error) || `${fallbackMessage} (HTTP ${status})`;
  const err = new Error(reason);
  err.statusCode = status;
  return err;
}

async function parseJsonResponse(response, fallbackMessage) {
  if (!response || !response.ok) {
    throw await parseErrorResponse(response, fallbackMessage);
  }

  try {
    if (typeof response.json === 'function') {
      return await response.json();
    }
    if (typeof response.text === 'function') {
      const text = await response.text();
      const trimmed = typeof text === 'string' ? text.trim() : '';
      return trimmed ? JSON.parse(trimmed) : null;
    }
  } catch {
    return null;
  }

  return null;
}

module.exports = {
  buildAuthHeaders,
  parseErrorResponse,
  parseJsonResponse,
};
