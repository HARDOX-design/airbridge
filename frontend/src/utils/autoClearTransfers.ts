export const AUTO_CLEAR_COMPLETED_DELAY_MS = 3000;

export interface AutoClearCandidateJob {
  id: string;
  status: string;
}

export interface AutoClearTimerController {
  sync: (jobs: readonly AutoClearCandidateJob[], enabled: boolean) => void;
  clearAll: () => void;
}

/**
 * Manages per-job auto-clear timers for completed transfers.
 * Only jobs with status === 'completed' are scheduled for automatic dismissal;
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

    const completedIds = new Set<string>();
    for (const job of jobs) {
      if (job.status === 'completed') {
        completedIds.add(job.id);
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
      if (!completedIds.has(jobId)) {
        cancel(handle);
        timers.delete(jobId);
      }
    }
  };

  return { sync, clearAll };
}
