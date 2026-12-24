import { useEffect } from 'react';

export interface VisibilityAwarePollDocumentTarget {
  readonly hidden: boolean;
  addEventListener: (type: string, listener: EventListenerOrEventListenerObject) => void;
  removeEventListener: (type: string, listener: EventListenerOrEventListenerObject) => void;
}

export type VisibilityAwarePollTimerHandle = ReturnType<typeof globalThis.setTimeout>;

export interface VisibilityAwarePollOptions {
  intervalMs: number;
  poll: (signal: AbortSignal) => Promise<boolean | void> | boolean | void;
  documentTarget?: VisibilityAwarePollDocumentTarget | null;
  setTimeoutFn?: (callback: () => void, ms: number) => VisibilityAwarePollTimerHandle;
  clearTimeoutFn?: (id: VisibilityAwarePollTimerHandle) => void;
}

export interface VisibilityAwarePollController {
  dispose: () => void;
}

export interface UseVisibilityAwarePollOptions {
  enabled: boolean;
  intervalMs: number;
  poll: (signal: AbortSignal) => Promise<boolean | void> | boolean | void;
}

/**
 * Starts a sequential, visibility-aware polling loop with per-request
 * AbortController cleanup. Waits one interval before the first poll unless
 * the document becomes visible while idle, and stops scheduling once `poll`
 * resolves to `true` or `dispose()` is called.
 */
export function startVisibilityAwarePoll(
  options: VisibilityAwarePollOptions
): VisibilityAwarePollController {
  const {
    intervalMs,
    poll,
    documentTarget = typeof document !== 'undefined' ? document : null,
    setTimeoutFn = (callback, ms) => globalThis.setTimeout(callback, ms),
    clearTimeoutFn = (id) => {
      globalThis.clearTimeout(id);
    },
  } = options;

  let cancelled = false;
  let resolved = false;
  let inFlight = false;
  let timer: VisibilityAwarePollTimerHandle | null = null;
  let activeController: AbortController | null = null;

  const clearPendingTimer = () => {
    if (timer !== null) {
      clearTimeoutFn(timer);
      timer = null;
    }
  };

  const scheduleNext = () => {
    if (cancelled || resolved || documentTarget?.hidden) return;
    clearPendingTimer();
    timer = setTimeoutFn(() => {
      timer = null;
      void runPoll();
    }, intervalMs);
  };

  const runPoll = async (): Promise<void> => {
    if (cancelled || resolved || inFlight) return;
    inFlight = true;
    clearPendingTimer();
    const controller = new AbortController();
    activeController = controller;

    try {
      const shouldStop = await poll(controller.signal);
      if (shouldStop === true && !cancelled && !controller.signal.aborted) {
        resolved = true;
      }
    } catch {
      // Ignore transient network poll hiccups and aborts
    } finally {
      if (activeController === controller) {
        activeController = null;
      }
      inFlight = false;
      if (!cancelled && !resolved && !documentTarget?.hidden) {
        scheduleNext();
      }
    }
  };

  const handleVisibilityChange: EventListener = () => {
    if (cancelled || resolved) return;
    if (documentTarget?.hidden) {
      clearPendingTimer();
      return;
    }
    if (!inFlight) {
      clearPendingTimer();
      void runPoll();
    }
  };

  documentTarget?.addEventListener('visibilitychange', handleVisibilityChange);
  scheduleNext();

  const dispose = () => {
    if (cancelled) return;
    cancelled = true;
    clearPendingTimer();
    activeController?.abort();
    activeController = null;
    documentTarget?.removeEventListener('visibilitychange', handleVisibilityChange);
  };

  return { dispose };
}

/**
 * Runs a sequential, visibility-aware polling loop inside a React effect while
 * `enabled` is true. Stops scheduling when `poll(signal)` resolves to `true`.
 */
export function useVisibilityAwarePoll({
  enabled,
  intervalMs,
  poll,
}: UseVisibilityAwarePollOptions): void {
  useEffect(() => {
    if (!enabled) return;
    const controller = startVisibilityAwarePoll({ intervalMs, poll });
    return () => {
      controller.dispose();
    };
  }, [enabled, intervalMs, poll]);
}
