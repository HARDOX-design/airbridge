export const AUTO_CLEAR_COMPLETED_DELAY_MS = 3000;

export interface AutoClearCandidateJob {
  id: string;
  status: string;
  blobUrl?: string;
}

export interface AutoClearTimerController {
  sync: (jobs: readonly AutoClearCandidateJob[], enabled: boolean) => void;
  clearAll: () => void;
}

export function isAutoClearEligible(job: AutoClearCandidateJob): boolean {
  return (job.status === 'completed' || job.status === 'started_native') && !job.blobUrl;
}

/**
 * Manages per-job auto-clear timers for completed and native transfers.
 * Only jobs with status === 'completed' or 'started_native' and no active blobUrl
 * are scheduled for automatic dismissal; unsaved blob-backed downloads remain
 * available until their blobUrl expires or the user dismisses them, and
 * failed, partial, paused, active, queued, and cancelled jobs are preserved.
 */
export function createAutoClearTimerController(
  onDismiss: (jobId: string) => void,
  options?: {
    delayMs?: number;
    setTimeoutFn?: (cb: () => void, ms: number) => ReturnType<typeof globalThis.setTimeout>;
    clearTimeoutFn?: (handle: ReturnType<typeof globalThis.setTimeout>) => void;
  }
): AutoClearTimerController {
  const delayMs = options?.delayMs ?? AUTO_CLEAR_COMPLETED_DELAY_MS;
  const schedule = options?.setTimeoutFn ?? ((cb: () => void, ms: number) => globalThis.setTimeout(cb, ms));
  const cancel = options?.clearTimeoutFn ?? ((handle: ReturnType<typeof globalThis.setTimeout>) => globalThis.clearTimeout(handle));
  const timers = new Map<string, ReturnType<typeof globalThis.setTimeout>>();

  const clearAll = () => {
    for (const handle of timers.values()) {
      cancel(handle);
    }
    timers.clear();
  };

  const sync = (jobs: readonly AutoClearCandidateJob[], enabled: boolean) => {
    if (!enabled) {
      clearAll();
      return;
    }

    const eligibleIds = new Set<string>();
    for (const job of jobs) {
      if (isAutoClearEligible(job)) {
        eligibleIds.add(job.id);
        if (!timers.has(job.id)) {
          const jobId = job.id;
          const handle = schedule(() => {
            timers.delete(jobId);
            onDismiss(jobId);
          }, delayMs);
          timers.set(jobId, handle);
        }
      }
    }

    for (const [jobId, handle] of timers.entries()) {
      if (!eligibleIds.has(jobId)) {
        cancel(handle);
        timers.delete(jobId);
      }
    }
  };

  return { sync, clearAll };
}
