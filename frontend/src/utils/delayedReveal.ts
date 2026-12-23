export const DEFAULT_SKELETON_DELAY_MS = 150;

export interface TimerScheduler {
  setTimeout: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (handle: ReturnType<typeof setTimeout>) => void;
}

const defaultTimerScheduler: TimerScheduler = {
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle),
};

/**
 * Schedules a delayed reveal callback and returns a cleanup function that
 * cancels any pending timer so fast unmounts never trigger stale state updates.
 */
export function scheduleDelayedReveal(
  delayMs: number,
  onReveal: () => void,
  timers: TimerScheduler = defaultTimerScheduler
): () => void {
  if (delayMs <= 0) {
    onReveal();
    return () => {};
  }

  let cancelled = false;
  const handle = timers.setTimeout(() => {
    if (!cancelled) {
      onReveal();
    }
  }, delayMs);

  return () => {
    if (cancelled) return;
    cancelled = true;
    timers.clearTimeout(handle);
  };
}
