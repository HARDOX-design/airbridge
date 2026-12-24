export const UPLOAD_IDLE_TIMEOUT_MS = 60000;
const MIN_SERVER_PACED_BYTES_PER_SEC = 32 * 1024; // 32 KiB/s floor for server-paced response wait
const MAX_SERVER_PACED_RESPONSE_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes cap

export function computeServerPacedResponseTimeoutMs(
  uploadedBytes: number,
  baseTimeoutMs = UPLOAD_IDLE_TIMEOUT_MS
): number {
  const safeBytes = Number.isFinite(uploadedBytes) && uploadedBytes > 0 ? uploadedBytes : 0;
  if (safeBytes === 0) return baseTimeoutMs;
  const pacedWaitMs = Math.ceil((safeBytes / MIN_SERVER_PACED_BYTES_PER_SEC) * 1000) + baseTimeoutMs;
  return Math.min(MAX_SERVER_PACED_RESPONSE_TIMEOUT_MS, Math.max(baseTimeoutMs, pacedWaitMs));
}

export function watchUploadActivity(
  xhr: Pick<XMLHttpRequest, 'abort' | 'addEventListener'>,
  reject: (error: Error) => void,
  signal?: AbortSignal,
  idleTimeoutMs = UPLOAD_IDLE_TIMEOUT_MS
): {
  markActivity: (nextTimeoutMs?: number) => void;
  markUploadComplete: (uploadedBytes: number) => void;
  cleanup: () => void;
} {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let currentTimeoutMs = idleTimeoutMs;
  const clear = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  const reset = (nextTimeoutMs?: number) => {
    if (typeof nextTimeoutMs === 'number' && Number.isFinite(nextTimeoutMs) && nextTimeoutMs > 0) {
      currentTimeoutMs = nextTimeoutMs;
    }
    clear();
    if (signal?.aborted) return;
    const timeoutMs = currentTimeoutMs;
    timer = setTimeout(() => {
      xhr.abort();
      const timeoutSecs = Math.max(1, Math.round(timeoutMs / 1000));
      reject(new Error(`Upload stopped responding for ${timeoutSecs} seconds`));
    }, timeoutMs);
  };
  xhr.addEventListener('loadend', clear);
  reset();
  return {
    markActivity: reset,
    markUploadComplete: (uploadedBytes: number) => {
      reset(computeServerPacedResponseTimeoutMs(uploadedBytes, idleTimeoutMs));
    },
    cleanup: clear,
  };
}
