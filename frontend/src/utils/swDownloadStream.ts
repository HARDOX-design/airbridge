/**
 * Shared ReadableStream<Uint8Array> transport for streaming downloads through the
 * local Service Worker `/sw-download/` endpoint via a MessageChannel port with
 * credit-based backpressure, standardized cancellation, and error propagation.
 */

export const SW_STREAM_REGISTER_TIMEOUT_MS = 500;
export const SW_STREAM_START_TIMEOUT_MS = 6000;

export function createAbortError(message = 'Transfer cancelled'): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException(message, 'AbortError');
  }
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

export function isAbortError(err: unknown): boolean {
  return Boolean(
    err &&
      typeof err === 'object' &&
      'name' in err &&
      (err as { name?: string }).name === 'AbortError'
  );
}

export function generateStreamId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().replace(/-/g, '');
  }
  return `sw_${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;
}

export function concatUint8Arrays(chunks: Uint8Array[], totalLength: number): ArrayBuffer {
  if (
    chunks.length === 1 &&
    chunks[0].byteOffset === 0 &&
    chunks[0].byteLength === chunks[0].buffer.byteLength
  ) {
    return chunks[0].buffer as ArrayBuffer;
  }
  const merged = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged.buffer;
}

/**
 * Navigates a hidden same-origin iframe (never `<a download>`, which Chromium
 * routes past Service Worker `fetch` interception) so the Service Worker responds
 * with `Content-Disposition: attachment` directly into the OS Download Manager.
 */
export function triggerServiceWorkerDownload(swUrl: string): () => void {
  const iframe = document.createElement('iframe');
  if (iframe.style) {
    iframe.style.display = 'none';
  }
  if (typeof iframe.setAttribute === 'function') {
    iframe.setAttribute('aria-hidden', 'true');
  }
  iframe.tabIndex = -1;
  iframe.src = swUrl;
  document.body.appendChild(iframe);
  let cleaned = false;
  return () => {
    if (cleaned) return;
    cleaned = true;
    try {
      iframe.src = 'about:blank';
    } catch {}
    try {
      if (typeof iframe.remove === 'function') {
        iframe.remove();
      } else {
        document.body.removeChild(iframe);
      }
    } catch {}
  };
}

export interface SwDownloadStreamOptions {
  stream: ReadableStream<Uint8Array>;
  filename: string;
  mimeType: string;
  expectedSize?: number | null;
  signal?: AbortSignal;
  triggerDownload?: (swUrl: string) => () => void;
}

export interface SwDownloadStreamResult {
  ok: boolean;
  bytesWritten: number;
}

/**
 * Streams a `ReadableStream<Uint8Array>` through the local Service Worker
 * `/sw-download/` endpoint directly into the OS Downloads manager.
 *
 * Returns `{ ok: false, bytesWritten: 0 }` without consuming `stream` if the
 * Service Worker channel is unavailable or registration times out.
 */
export async function streamToServiceWorker(
  options: SwDownloadStreamOptions
): Promise<SwDownloadStreamResult> {
  const { stream, filename, mimeType, expectedSize, signal, triggerDownload } = options;

  if (signal?.aborted) throw createAbortError();
  const controller = typeof navigator !== 'undefined' ? navigator.serviceWorker?.controller : null;
  if (!controller || typeof MessageChannel === 'undefined') {
    return { ok: false, bytesWritten: 0 };
  }

  const streamId = generateStreamId();
  const channel = new MessageChannel();
  const port = channel.port1;

  const internalAbort = new AbortController();
  const onExternalAbort = () => {
    internalAbort.abort();
  };
  signal?.addEventListener('abort', onExternalAbort, { once: true });

  const combinedSignal = internalAbort.signal;
  let readyReceived = false;
  let swStarted = false;
  let swCancelled = false;
  let swDone = false;
  let swCredits = 0;
  const waiters = new Set<() => void>();

  const notifyWaiters = () => {
    for (const wake of Array.from(waiters)) {
      wake();
    }
  };

  const waitUntil = (predicate: () => boolean, timeoutMs?: number): Promise<void> => {
    if (predicate()) return Promise.resolve();
    if (combinedSignal.aborted) return Promise.reject(createAbortError());
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        combinedSignal.removeEventListener('abort', onAbort);
        waiters.delete(check);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(createAbortError());
      };
      const check = () => {
        if (settled) return;
        if (combinedSignal.aborted) {
          onAbort();
          return;
        }
        if (predicate()) {
          settled = true;
          cleanup();
          resolve();
        }
      };
      if (timeoutMs) {
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new Error('Service worker download stream timed out'));
        }, timeoutMs);
      }
      combinedSignal.addEventListener('abort', onAbort, { once: true });
      waiters.add(check);
    });
  };

  let cleanupStreamFrame: (() => void) | null = null;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let bytesWritten = 0;

  const onCombinedAbort = () => {
    if (reader) {
      void reader.cancel(createAbortError()).catch(() => {});
    }
  };
  combinedSignal.addEventListener('abort', onCombinedAbort, { once: true });

  port.onmessage = (msgEvent) => {
    const msg = msgEvent.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'ready') {
      readyReceived = true;
      notifyWaiters();
      return;
    }
    if (msg.type === 'start') {
      swStarted = true;
      swCredits += 2;
      notifyWaiters();
      return;
    }
    if (msg.type === 'pull') {
      swCredits = Math.min(2, swCredits + 1);
      notifyWaiters();
      return;
    }
    if (msg.type === 'done') {
      swDone = true;
      notifyWaiters();
      return;
    }
    if (msg.type === 'cancel') {
      swCancelled = true;
      internalAbort.abort();
      notifyWaiters();
    }
  };

  try {
    controller.postMessage(
      {
        type: 'AIRBRIDGE_SW_DOWNLOAD_REGISTER',
        id: streamId,
        filename,
        size:
          typeof expectedSize === 'number' && Number.isFinite(expectedSize) && expectedSize > 0
            ? expectedSize
            : null,
        mimeType,
      },
      [channel.port2]
    );

    try {
      await waitUntil(() => readyReceived, SW_STREAM_REGISTER_TIMEOUT_MS);
    } catch {
      return { ok: false, bytesWritten: 0 };
    }

    const swStreamUrl = `/sw-download/${streamId}/${encodeURIComponent(filename)}`;
    cleanupStreamFrame = (triggerDownload ?? triggerServiceWorkerDownload)(swStreamUrl);

    reader = stream.getReader();
    await waitUntil(() => swStarted && swCredits > 0, SW_STREAM_START_TIMEOUT_MS);

    while (true) {
      if (combinedSignal.aborted) throw createAbortError();
      const { done, value } = await reader.read();
      if (combinedSignal.aborted) throw createAbortError();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      await waitUntil(() => swStarted && swCredits > 0, SW_STREAM_START_TIMEOUT_MS);
      if (combinedSignal.aborted) throw createAbortError();

      const transferable =
        value.byteOffset === 0 && value.byteLength === value.buffer.byteLength
          ? value.buffer
          : value.slice().buffer;
      bytesWritten += value.byteLength;
      swCredits--;
      port.postMessage({ type: 'chunk', data: transferable }, [transferable]);
    }

    if (combinedSignal.aborted) throw createAbortError();
    port.postMessage({ type: 'end' });
    await waitUntil(() => swDone, 3000).catch(() => {});
    return { ok: true, bytesWritten };
  } catch (err) {
    if (reader) {
      await reader.cancel().catch(() => {});
    }
    if (swCancelled || signal?.aborted || isAbortError(err)) {
      throw createAbortError();
    }
    if (swStarted) {
      try {
        port.postMessage({
          type: 'error',
          message: err instanceof Error ? err.message : 'Download failed',
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
      } catch {}
    }
    throw err;
  } finally {
    signal?.removeEventListener('abort', onExternalAbort);
    combinedSignal.removeEventListener('abort', onCombinedAbort);
    waiters.clear();
    try { cleanupStreamFrame?.(); } catch {}
    try { port.onmessage = null; } catch {}
    try { port.close(); } catch {}
  }
}
