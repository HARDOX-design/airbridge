'use strict';

const { buildAuthHeaders } = require('./httpHelpers');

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
    timer.unref?.();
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
}) {
  if (!baseUrl || !shareLinkId) return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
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
    onProgress = null,
    onAbort = null,
  } = options;

  const normalizedTarget =
    typeof targetDownloads === 'number' && targetDownloads > 0
      ? Math.floor(targetDownloads)
      : 1;
  const startedAt = Date.now();

  let downloadCount = 0;
  let completedDownloads = 0;
  let activeDownloads = 0;
  let revoked = false;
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
              return buildReceipt(
                completedDownloads >= normalizedTarget
                  ? 'completed'
                  : 'exhausted',
              );
            }
          }
        } else if (pollRes && pollRes.status === 404) {
          if (completedDownloads >= normalizedTarget) {
            return buildReceipt('completed');
          }
          revoked = true;
          return buildReceipt('revoked');
        }
      } catch {
        if (controller.signal.aborted) break;
      }

      await sleepAbortable(pollIntervalMs, controller.signal);
    }

    if (abortedBySignal) {
      if (ephemeral && shareLink && shareLink.id) {
        revoked = await revokeShareLinkBestEffort({
          baseUrl,
          shareLinkId: shareLink.id,
          pin,
          fetchImpl,
        });
      }
      if (typeof onAbort === 'function') {
        onAbort({ signal: abortedBySignal, revoked });
      }
      return buildReceipt('aborted', { signal: abortedBySignal });
    }

    if (timedOut) {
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
};
