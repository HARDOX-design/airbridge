'use strict';

const { buildAuthHeaders, parseErrorResponse } = require('./httpHelpers');

const DEFAULT_REVOKE_TIMEOUT_MS = 3000;
const DEFAULT_MAX_POLL_ERRORS = 5;
const DEFAULT_MAX_POLL_BACKOFF_MS = 5000;

async function readErrorMessage(response, fallback) {
  if (!response) return fallback;
  try {
    if (typeof response.json === 'function') {
      const data = await response.json();
      if (data && typeof data.error === 'string' && data.error.trim()) {
        return data.error.trim();
      }
    }
  } catch {
    // ignore malformed error body
  }
  return fallback;
}

function normalizeShareLinkMeta(payload, fallback = {}) {
  const maxDownloads =
    typeof payload?.maxDownloads === 'number'
      ? payload.maxDownloads
      : payload?.maxDownloads === null
        ? null
        : payload?.singleUse
          ? 1
          : typeof fallback.maxDownloads === 'number'
            ? fallback.maxDownloads
            : null;
  return {
    id:
      typeof payload?.id === 'string' && payload.id
        ? payload.id
        : fallback.id || null,
    token:
      typeof payload?.token === 'string' && payload.token
        ? payload.token
        : fallback.token || null,
    maxDownloads,
    singleUse:
      typeof payload?.singleUse === 'boolean'
        ? payload.singleUse
        : Boolean(fallback.singleUse || maxDownloads === 1),
    ephemeral:
      typeof payload?.ephemeral === 'boolean'
        ? payload.ephemeral
        : Boolean(fallback.ephemeral),
    downloadCount:
      typeof payload?.downloadCount === 'number' ? payload.downloadCount : 0,
    completedDownloads:
      typeof payload?.completedDownloads === 'number'
        ? payload.completedDownloads
        : 0,
    activeDownloads:
      typeof payload?.activeDownloads === 'number'
        ? Math.max(0, payload.activeDownloads)
        : 0,
    revoked: Boolean(payload?.revoked || payload?.status === 'revoked'),
    status:
      typeof payload?.status === 'string' && payload.status
        ? payload.status
        : fallback.status || 'active',
    inactive: Boolean(fallback.inactive),
  };
}

async function resolveShareLinkForWait({
  baseUrl,
  identifier,
  pin = null,
  fetchImpl = fetch,
}) {
  const trimmed = typeof identifier === 'string' ? identifier.trim() : '';
  if (!trimmed) {
    throw new Error('Share link ID or token is required.');
  }

  // 1. Try direct owner lookup by share link ID: GET /api/share-links/:id
  const directRes = await fetchImpl(
    `${baseUrl}/api/share-links/${encodeURIComponent(trimmed)}`,
    {
      method: 'GET',
      headers: buildAuthHeaders(pin, { Accept: 'application/json' }),
    },
  );

  if (directRes && directRes.status === 200) {
    let payload = null;
    try {
      payload = await directRes.json();
    } catch {
      payload = null;
    }
    return normalizeShareLinkMeta(payload, {
      id: trimmed,
      status: 'active',
      inactive: false,
    });
  }

  if (directRes && directRes.status === 410) {
    let payload = null;
    try {
      payload = await directRes.json();
    } catch {
      payload = null;
    }
    return normalizeShareLinkMeta(payload, {
      id: trimmed,
      status: 'exhausted',
      inactive: true,
    });
  }

  if (!directRes || directRes.status !== 404) {
    throw await parseErrorResponse(directRes, 'Failed to resolve share link');
  }

  // 2. Fall back to owner list GET /api/share-links to resolve by token
  const listRes = await fetchImpl(`${baseUrl}/api/share-links`, {
    method: 'GET',
    headers: buildAuthHeaders(pin, { Accept: 'application/json' }),
  });

  if (listRes && listRes.ok) {
    let listPayload = null;
    try {
      listPayload = await listRes.json();
    } catch {
      listPayload = null;
    }
    const links = Array.isArray(listPayload?.links) ? listPayload.links : [];
    const matched = links.find(
      (link) => link && (link.token === trimmed || link.id === trimmed),
    );
    if (matched) {
      return normalizeShareLinkMeta(matched, {
        status: 'active',
        inactive: false,
      });
    }
  } else if (listRes && (listRes.status === 401 || listRes.status === 403)) {
    throw await parseErrorResponse(listRes, 'Failed to resolve share link');
  }

  // 3. Fall back to public metadata GET /api/share/:token/meta
  const metaRes = await fetchImpl(
    `${baseUrl}/api/share/${encodeURIComponent(trimmed)}/meta`,
    {
      method: 'GET',
      headers: { Accept: 'application/json' },
    },
  );

  if (metaRes && metaRes.ok) {
    let payload = null;
    try {
      payload = await metaRes.json();
    } catch {
      payload = null;
    }
    return normalizeShareLinkMeta(payload, {
      token: trimmed,
      status: 'active',
      inactive: false,
    });
  }

  if (metaRes && metaRes.status === 410) {
    let payload = null;
    try {
      payload = await metaRes.json();
    } catch {
      payload = null;
    }
    return normalizeShareLinkMeta(payload, {
      token: trimmed,
      status: 'exhausted',
      inactive: true,
    });
  }

  if (metaRes && metaRes.status === 404) {
    throw new Error(`Share link not found: ${trimmed}`);
  }

  throw await parseErrorResponse(metaRes, 'Failed to resolve share link');
}

function sleepAbortable(ms, signal) {
  return new Promise((resolve) => {
    if (signal && signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      resolve();
    }
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

async function revokeShareLinkBestEffort({
  baseUrl,
  shareLinkId,
  pin = null,
  fetchImpl = fetch,
  timeoutMs = DEFAULT_REVOKE_TIMEOUT_MS,
}) {
  if (!baseUrl || !shareLinkId) return false;
  const boundedTimeoutMs =
    typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : DEFAULT_REVOKE_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), boundedTimeoutMs);
  timer.unref?.();
  try {
    const res = await fetchImpl(
      `${baseUrl}/api/share-links/${encodeURIComponent(shareLinkId)}`,
      {
        method: 'DELETE',
        headers: buildAuthHeaders(pin, { Accept: 'application/json' }),
        signal: controller.signal,
      },
    );
    return Boolean(res && (res.ok || res.status === 404 || res.status === 410));
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function* iterateBodyChunks(body) {
  if (!body) return;
  if (typeof body.getReader === 'function') {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          yield typeof value === 'string'
            ? value
            : decoder.decode(value, { stream: true });
        }
      }
      const tail = decoder.decode();
      if (tail) yield tail;
    } finally {
      reader.releaseLock?.();
    }
    return;
  }
  if (typeof body[Symbol.asyncIterator] === 'function') {
    for await (const chunk of body) {
      yield typeof chunk === 'string'
        ? chunk
        : Buffer.from(chunk).toString('utf8');
    }
  }
}

async function waitForShareReceipts(options = {}) {
  const {
    baseUrl,
    shareLink,
    pin = null,
    targetDownloads = 1,
    waitTimeoutMs = null,
    ephemeral = false,
    fetchImpl = fetch,
    signalTarget = process,
    pollIntervalMs = 500,
    maxPollErrors = DEFAULT_MAX_POLL_ERRORS,
    maxPollBackoffMs = DEFAULT_MAX_POLL_BACKOFF_MS,
    revokeTimeoutMs = DEFAULT_REVOKE_TIMEOUT_MS,
    onProgress = null,
    onAbort = null,
  } = options;

  const normalizedTarget =
    typeof targetDownloads === 'number' && targetDownloads > 0
      ? Math.floor(targetDownloads)
      : 1;
  const normalizedPollIntervalMs =
    typeof pollIntervalMs === 'number' &&
    Number.isFinite(pollIntervalMs) &&
    pollIntervalMs > 0
      ? pollIntervalMs
      : 500;
  const normalizedMaxPollErrors =
    typeof maxPollErrors === 'number' &&
    Number.isFinite(maxPollErrors) &&
    maxPollErrors >= 1
      ? Math.floor(maxPollErrors)
      : DEFAULT_MAX_POLL_ERRORS;
  const normalizedMaxPollBackoffMs =
    typeof maxPollBackoffMs === 'number' &&
    Number.isFinite(maxPollBackoffMs) &&
    maxPollBackoffMs > 0
      ? Math.max(normalizedPollIntervalMs, maxPollBackoffMs)
      : Math.max(normalizedPollIntervalMs, DEFAULT_MAX_POLL_BACKOFF_MS);
  const startedAt = Date.now();

  let downloadCount =
    typeof shareLink?.downloadCount === 'number'
      ? Math.max(0, shareLink.downloadCount)
      : 0;
  let completedDownloads =
    typeof shareLink?.completedDownloads === 'number'
      ? Math.max(0, shareLink.completedDownloads)
      : 0;
  let activeDownloads =
    typeof shareLink?.activeDownloads === 'number'
      ? Math.max(0, shareLink.activeDownloads)
      : 0;
  let revoked = Boolean(shareLink?.revoked);
  let abortedBySignal = null;
  let timedOut = false;

  const controller = new AbortController();

  const onSigInt = () => {
    if (abortedBySignal) return;
    abortedBySignal = 'SIGINT';
    controller.abort();
  };
  const onSigTerm = () => {
    if (abortedBySignal) return;
    abortedBySignal = 'SIGTERM';
    controller.abort();
  };

  if (signalTarget && typeof signalTarget.on === 'function') {
    signalTarget.on('SIGINT', onSigInt);
    signalTarget.on('SIGTERM', onSigTerm);
  }

  let timeoutTimer = null;
  if (typeof waitTimeoutMs === 'number' && waitTimeoutMs > 0) {
    timeoutTimer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, waitTimeoutMs);
    timeoutTimer.unref?.();
  }

  const buildReceipt = (status, extra = {}) => ({
    status,
    completedDownloads,
    targetDownloads: normalizedTarget,
    downloadCount,
    ephemeral: Boolean(ephemeral),
    revoked,
    elapsedMs: Math.max(0, Date.now() - startedAt),
    ...extra,
  });

  const handleStatusPayload = (payload) => {
    if (!payload || typeof payload !== 'object') return null;

    const prevDownloadCount = downloadCount;
    const prevCompleted = completedDownloads;

    if (typeof payload.downloadCount === 'number') {
      downloadCount = Math.max(downloadCount, payload.downloadCount);
    }
    if (typeof payload.completedDownloads === 'number') {
      completedDownloads = Math.max(
        completedDownloads,
        payload.completedDownloads,
      );
    }
    if (typeof payload.activeDownloads === 'number') {
      activeDownloads = Math.max(0, payload.activeDownloads);
    }

    const status = payload.status;
    if (status === 'download_started') {
      if (typeof payload.downloadCount !== 'number') {
        downloadCount = prevDownloadCount + 1;
      }
      if (typeof onProgress === 'function') {
        onProgress({
          event: 'download_started',
          downloadCount,
          completedDownloads,
          activeDownloads,
          targetDownloads: normalizedTarget,
        });
      }
      return null;
    }

    if (status === 'download_completed') {
      if (typeof payload.completedDownloads !== 'number') {
        completedDownloads = prevCompleted + 1;
      }
      if (typeof onProgress === 'function') {
        onProgress({
          event: 'download_completed',
          downloadCount,
          completedDownloads,
          activeDownloads,
          targetDownloads: normalizedTarget,
        });
      }
      if (completedDownloads >= normalizedTarget) {
        return buildReceipt('completed');
      }
      return null;
    }

    if (status === 'exhausted') {
      if (completedDownloads >= normalizedTarget) {
        return buildReceipt('completed');
      }
      return buildReceipt('exhausted');
    }

    if (status === 'revoked') {
      revoked = true;
      return buildReceipt('revoked');
    }

    if (status === 'expired') {
      return buildReceipt('expired');
    }

    if (status === 'unavailable') {
      return buildReceipt('unavailable');
    }

    return null;
  };

  try {
    if (completedDownloads >= normalizedTarget) {
      return buildReceipt('completed');
    }
    if (shareLink && shareLink.inactive) {
      if (shareLink.revoked || shareLink.status === 'revoked') {
        revoked = true;
        return buildReceipt('revoked');
      }
      if (shareLink.status === 'expired') {
        return buildReceipt('expired');
      }
      if (shareLink.status === 'unavailable') {
        return buildReceipt('unavailable');
      }
      if (shareLink.status === 'exhausted' && activeDownloads === 0) {
        return buildReceipt('exhausted');
      }
    }

    // Phase 1: Subscribe to SSE stream GET /api/share/:token/events
    if (shareLink && shareLink.token && !controller.signal.aborted) {
      try {
        const sseRes = await fetchImpl(
          `${baseUrl}/api/share/${encodeURIComponent(shareLink.token)}/events`,
          {
            method: 'GET',
            headers: { Accept: 'text/event-stream' },
            signal: controller.signal,
          },
        );
        if (sseRes && sseRes.ok && sseRes.body) {
          let buffer = '';
          for await (const chunk of iterateBodyChunks(sseRes.body)) {
            if (controller.signal.aborted) break;
            buffer += chunk;
            const blocks = buffer.split(/\r?\n\r?\n/);
            buffer = blocks.pop() || '';
            for (const block of blocks) {
              const dataLines = block
                .split(/\r?\n/)
                .filter((line) => line.startsWith('data:'))
                .map((line) => line.slice(5).trimStart());
              if (dataLines.length === 0) continue;
              let payload;
              try {
                payload = JSON.parse(dataLines.join('\n'));
              } catch {
                continue;
              }
              const terminal = handleStatusPayload(payload);
              if (terminal) {
                return terminal;
              }
            }
          }
        }
      } catch {
        // SSE failed or dropped; fall back to polling unless aborted/timed out
      }
    }

    // Phase 2: Polling fallback GET /api/share-links/:id
    let consecutivePollErrors = 0;
    while (!controller.signal.aborted && shareLink && shareLink.id) {
      try {
        const pollRes = await fetchImpl(
          `${baseUrl}/api/share-links/${encodeURIComponent(shareLink.id)}`,
          {
            method: 'GET',
            headers: buildAuthHeaders(pin, { Accept: 'application/json' }),
            signal: controller.signal,
          },
        );
        if (pollRes && (pollRes.status === 200 || pollRes.status === 410)) {
          consecutivePollErrors = 0;
          let payload = null;
          try {
            payload = await pollRes.json();
          } catch {
            payload = null;
          }
          if (payload && typeof payload === 'object') {
            const prevStarted = downloadCount;
            const prevCompleted = completedDownloads;
            if (typeof payload.downloadCount === 'number') {
              downloadCount = Math.max(downloadCount, payload.downloadCount);
            }
            if (typeof payload.completedDownloads === 'number') {
              completedDownloads = Math.max(
                completedDownloads,
                payload.completedDownloads,
              );
            }
            if (typeof payload.activeDownloads === 'number') {
              activeDownloads = Math.max(0, payload.activeDownloads);
            }

            if (
              downloadCount > prevStarted &&
              typeof onProgress === 'function'
            ) {
              onProgress({
                event: 'download_started',
                downloadCount,
                completedDownloads,
                activeDownloads,
                targetDownloads: normalizedTarget,
              });
            }
            if (
              completedDownloads > prevCompleted &&
              typeof onProgress === 'function'
            ) {
              onProgress({
                event: 'download_completed',
                downloadCount,
                completedDownloads,
                activeDownloads,
                targetDownloads: normalizedTarget,
              });
            }

            if (completedDownloads >= normalizedTarget) {
              return buildReceipt('completed');
            }
            if (payload.revoked || payload.status === 'revoked') {
              revoked = true;
              return buildReceipt('revoked');
            }
            if (payload.status === 'expired') {
              return buildReceipt('expired');
            }
            if (payload.status === 'unavailable') {
              return buildReceipt('unavailable');
            }
            if (payload.status === 'exhausted' && activeDownloads === 0) {
              return buildReceipt('exhausted');
            }
          }
        } else if (pollRes && pollRes.status === 404) {
          if (completedDownloads >= normalizedTarget) {
            return buildReceipt('completed');
          }
          revoked = true;
          return buildReceipt('revoked');
        } else if (
          pollRes &&
          (pollRes.status === 401 || pollRes.status === 403)
        ) {
          const reason = await readErrorMessage(
            pollRes,
            `Authorization failed while polling share link (HTTP ${pollRes.status})`,
          );
          return buildReceipt('error', {
            statusCode: pollRes.status,
            error: reason,
          });
        } else if (
          pollRes &&
          (pollRes.status >= 500 || pollRes.status === 429)
        ) {
          consecutivePollErrors += 1;
          const reason = await readErrorMessage(
            pollRes,
            `Server error while polling share link (HTTP ${pollRes.status})`,
          );
          if (consecutivePollErrors >= normalizedMaxPollErrors) {
            return buildReceipt('error', {
              statusCode: pollRes.status,
              error: `Polling failed after ${consecutivePollErrors} consecutive errors: ${reason}`,
            });
          }
          const backoffMs = Math.min(
            normalizedMaxPollBackoffMs,
            normalizedPollIntervalMs * 2 ** (consecutivePollErrors - 1),
          );
          await sleepAbortable(backoffMs, controller.signal);
          continue;
        } else if (pollRes) {
          const reason = await readErrorMessage(
            pollRes,
            `Unexpected response while polling share link (HTTP ${pollRes.status})`,
          );
          return buildReceipt('error', {
            statusCode: pollRes.status,
            error: reason,
          });
        }
      } catch (err) {
        if (controller.signal.aborted) break;
        consecutivePollErrors += 1;
        const reason = err && err.message ? err.message : String(err);
        if (consecutivePollErrors >= normalizedMaxPollErrors) {
          return buildReceipt('error', {
            error: `Polling failed after ${consecutivePollErrors} consecutive network errors: ${reason}`,
          });
        }
        const backoffMs = Math.min(
          normalizedMaxPollBackoffMs,
          normalizedPollIntervalMs * 2 ** (consecutivePollErrors - 1),
        );
        await sleepAbortable(backoffMs, controller.signal);
        continue;
      }

      await sleepAbortable(normalizedPollIntervalMs, controller.signal);
    }

    if (abortedBySignal) {
      if (ephemeral && shareLink && shareLink.id) {
        revoked = await revokeShareLinkBestEffort({
          baseUrl,
          shareLinkId: shareLink.id,
          pin,
          fetchImpl,
          timeoutMs: revokeTimeoutMs,
        });
      }
      if (typeof onAbort === 'function') {
        onAbort({ signal: abortedBySignal, revoked });
      }
      return buildReceipt('aborted', { signal: abortedBySignal });
    }

    if (timedOut) {
      if (ephemeral && shareLink && shareLink.id) {
        revoked = await revokeShareLinkBestEffort({
          baseUrl,
          shareLinkId: shareLink.id,
          pin,
          fetchImpl,
          timeoutMs: revokeTimeoutMs,
        });
      }
      return buildReceipt('timeout');
    }

    return buildReceipt(
      completedDownloads >= normalizedTarget ? 'completed' : 'exhausted',
    );
  } finally {
    if (timeoutTimer) {
      clearTimeout(timeoutTimer);
    }
    if (signalTarget && typeof signalTarget.off === 'function') {
      signalTarget.off('SIGINT', onSigInt);
      signalTarget.off('SIGTERM', onSigTerm);
    } else if (
      signalTarget &&
      typeof signalTarget.removeListener === 'function'
    ) {
      signalTarget.removeListener('SIGINT', onSigInt);
      signalTarget.removeListener('SIGTERM', onSigTerm);
    }
  }
}

module.exports = {
  waitForShareReceipts,
  revokeShareLinkBestEffort,
  resolveShareLinkForWait,
};
