import type { ToastInfo } from '../hooks/useWebSocket';

export const UNDO_EXPIRY_WARNING_LEAD_MS = 2000;
export const MAX_STANDARD_TOAST_QUEUE = 3;

export interface QueuedToastEntry {
  id: number;
  toast: ToastInfo;
  expiresAt: number;
  isUndoable: boolean;
  durationMs?: number;
  remainingMs?: number;
  paused?: boolean;
  pinned?: boolean;
  warnedExpiring?: boolean;
}

export interface ToastQueueState {
  standard: QueuedToastEntry | null;
  standardQueue?: QueuedToastEntry[];
  undo: QueuedToastEntry[];
}

export function createEmptyToastQueue(): ToastQueueState {
  return { standard: null, standardQueue: [], undo: [] };
}

function isPriorityStandardToast(entry: QueuedToastEntry): boolean {
  return entry.toast.type === 'error' || entry.toast.type === 'warning';
}

function getEntryRemainingMs(entry: QueuedToastEntry, now: number): number {
  if (entry.paused || entry.pinned) {
    return Math.max(0, entry.remainingMs ?? entry.expiresAt - now);
  }
  return Math.max(0, entry.expiresAt - now);
}

function activateQueuedStandardToast(
  entry: QueuedToastEntry,
  now: number
): QueuedToastEntry {
  const durationMs = entry.durationMs ?? 4500;
  return {
    ...entry,
    durationMs,
    remainingMs: durationMs,
    expiresAt: now + durationMs,
    paused: false,
  };
}

export function getUndoEntryRemainingMs(entry: QueuedToastEntry, now: number): number {
  return getEntryRemainingMs(entry, now);
}

export function getStandardEntryRemainingMs(entry: QueuedToastEntry, now: number): number {
  return getEntryRemainingMs(entry, now);
}

export function getUndoWarningLeadMs(
  entry: QueuedToastEntry,
  defaultLeadMs: number = UNDO_EXPIRY_WARNING_LEAD_MS
): number {
  const duration = entry.durationMs ?? 5000;
  return Math.max(1, Math.min(defaultLeadMs, Math.floor(duration * 0.4)));
}

/**
 * Removes expired toast entries from both lanes as of `now`.
 * Paused standard entries and paused or pinned undo entries never expire.
 * When the active standard toast expires, the next queued standard toast (if any)
 * is promoted with a fresh expiration window.
 */
export function pruneExpiredToasts(
  state: ToastQueueState,
  now: number
): ToastQueueState {
  const queuedStandard = state.standardQueue ? [...state.standardQueue] : [];
  let nextStandard: QueuedToastEntry | null =
    state.standard && (state.standard.paused || state.standard.expiresAt > now)
      ? state.standard
      : null;

  if (!nextStandard && queuedStandard.length > 0) {
    const promoted = queuedStandard.shift()!;
    nextStandard = activateQueuedStandardToast(promoted, now);
  }

  let undoChanged = false;
  const nextUndo: QueuedToastEntry[] = [];
  for (const entry of state.undo) {
    if (entry.paused || entry.pinned || entry.expiresAt > now) {
      nextUndo.push(entry);
    } else {
      undoChanged = true;
    }
  }

  return {
    standard: nextStandard,
    standardQueue: queuedStandard,
    undo: undoChanged ? nextUndo : [...state.undo],
  };
}

/**
 * Pushes a new toast into its dedicated lane so undoable and non-undoable
 * toasts track active items independently:
 * - Undoable toasts (with `onAction`) accumulate in LIFO order in the priority
 *   `undo` lane so rapid consecutive removals never drop earlier undo actions.
 * - Non-undoable toasts occupy the `standard` lane and never cover, delay, or
 *   displace active undoable entries. If the currently visible standard toast
 *   is an error/warning or is paused (hovered/focused), incoming standard
 *   toasts queue briefly instead of overwriting it silently.
 */
export function pushToastEntry(
  state: ToastQueueState,
  entry: QueuedToastEntry,
  now: number
): ToastQueueState {
  const active = pruneExpiredToasts(state, now);
  const queuedStandard = active.standardQueue ? [...active.standardQueue] : [];
  if (entry.isUndoable) {
    const normalizedEntry: QueuedToastEntry = {
      ...entry,
      durationMs: entry.durationMs ?? Math.max(0, entry.expiresAt - now),
      remainingMs: entry.remainingMs ?? Math.max(0, entry.expiresAt - now),
      paused: Boolean(entry.paused),
      pinned: Boolean(entry.pinned),
      warnedExpiring: Boolean(entry.warnedExpiring),
    };
    return {
      standard: active.standard,
      standardQueue: queuedStandard,
      undo: [...active.undo, normalizedEntry],
    };
  }

  const durationMs = entry.durationMs ?? Math.max(0, entry.expiresAt - now);
  const normalizedStandard: QueuedToastEntry = {
    ...entry,
    durationMs,
    remainingMs: entry.remainingMs ?? durationMs,
    paused: Boolean(entry.paused),
  };

  if (
    active.standard &&
    (isPriorityStandardToast(active.standard) || active.standard.paused)
  ) {
    const isDuplicate =
      (active.standard.toast.message === normalizedStandard.toast.message &&
        active.standard.toast.type === normalizedStandard.toast.type) ||
      queuedStandard.some(
        (queued) =>
          queued.toast.message === normalizedStandard.toast.message &&
          queued.toast.type === normalizedStandard.toast.type
      );
    if (isDuplicate) {
      return {
        standard: active.standard,
        standardQueue: queuedStandard,
        undo: active.undo,
      };
    }

    const nextQueued = [...queuedStandard, normalizedStandard];
    while (nextQueued.length > MAX_STANDARD_TOAST_QUEUE) {
      const nonPriorityIdx = nextQueued.findIndex((item) => !isPriorityStandardToast(item));
      if (nonPriorityIdx >= 0) {
        nextQueued.splice(nonPriorityIdx, 1);
      } else {
        nextQueued.shift();
      }
    }

    return {
      standard: active.standard,
      standardQueue: nextQueued,
      undo: active.undo,
    };
  }

  return {
    standard: normalizedStandard,
    standardQueue: queuedStandard,
    undo: active.undo,
  };
}

/**
 * Removes a specific toast by ID from whichever lane holds it (e.g. when its
 * Undo or Dismiss action is clicked) and prunes expired items from both lanes.
 */
export function dismissToastEntry(
  state: ToastQueueState,
  toastId: number,
  now: number
): ToastQueueState {
  const active = pruneExpiredToasts(state, now);
  const filteredQueue = (active.standardQueue ?? []).filter((entry) => entry.id !== toastId);
  let nextStandard = active.standard;

  if (active.standard?.id === toastId) {
    if (filteredQueue.length > 0) {
      const promoted = filteredQueue.shift()!;
      nextStandard = activateQueuedStandardToast(promoted, now);
    } else {
      nextStandard = null;
    }
  }

  return {
    standard: nextStandard,
    standardQueue: filteredQueue,
    undo: active.undo.filter((entry) => entry.id !== toastId),
  };
}

/**
 * Pauses the active standard toast, freezing its remaining time as of `now`.
 */
export function pauseStandardToast(
  state: ToastQueueState,
  now: number
): ToastQueueState {
  if (!state.standard || state.standard.paused) return state;
  const remainingMs = getEntryRemainingMs(state.standard, now);
  return {
    ...state,
    standard: {
      ...state.standard,
      paused: true,
      remainingMs,
    },
  };
}

/**
 * Resumes the active standard toast as of `now`, restoring its remaining time.
 */
export function resumeStandardToast(
  state: ToastQueueState,
  now: number
): ToastQueueState {
  if (!state.standard || !state.standard.paused) return state;
  const remainingMs = getEntryRemainingMs(state.standard, now);
  return {
    ...state,
    standard: {
      ...state.standard,
      paused: false,
      remainingMs,
      expiresAt: now + remainingMs,
    },
  };
}

/**
 * Pauses all active undo entries, freezing their remaining time as of `now`.
 */
export function pauseUndoToasts(
  state: ToastQueueState,
  now: number
): ToastQueueState {
  if (state.undo.length === 0) return state;
  return {
    ...state,
    undo: state.undo.map((entry) => {
      if (entry.paused) return entry;
      const remainingMs = getUndoEntryRemainingMs(entry, now);
      return {
        ...entry,
        paused: true,
        remainingMs,
      };
    }),
  };
}

/**
 * Resumes all paused undo entries as of `now` unless they are pinned.
 */
export function resumeUndoToasts(
  state: ToastQueueState,
  now: number
): ToastQueueState {
  if (state.undo.length === 0) return state;
  return {
    ...state,
    undo: state.undo.map((entry) => {
      if (!entry.paused) return entry;
      if (entry.pinned) {
        return {
          ...entry,
          paused: false,
        };
      }
      const remainingMs = getUndoEntryRemainingMs(entry, now);
      return {
        ...entry,
        paused: false,
        remainingMs,
        expiresAt: now + remainingMs,
      };
    }),
  };
}

/**
 * Pins or unpins all active undo entries. Pinned entries never auto-expire.
 */
export function setUndoToastsPinned(
  state: ToastQueueState,
  pinned: boolean,
  now: number
): ToastQueueState {
  if (state.undo.length === 0) return state;
  return {
    ...state,
    undo: state.undo.map((entry) => {
      if (pinned) {
        const remainingMs = getUndoEntryRemainingMs(entry, now);
        return {
          ...entry,
          pinned: true,
          remainingMs,
        };
      }
      if (entry.paused) {
        return {
          ...entry,
          pinned: false,
        };
      }
      const remainingMs = getUndoEntryRemainingMs(entry, now);
      return {
        ...entry,
        pinned: false,
        remainingMs,
        expiresAt: now + remainingMs,
      };
    }),
  };
}

/**
 * Marks running undo entries that have entered their pre-expiry warning window
 * and returns the newly flagged entries.
 */
export function markExpiringUndoToasts(
  state: ToastQueueState,
  now: number,
  warningLeadMs: number = UNDO_EXPIRY_WARNING_LEAD_MS
): { state: ToastQueueState; newlyExpiring: QueuedToastEntry[] } {
  if (state.undo.length === 0) {
    return { state, newlyExpiring: [] };
  }
  const newlyExpiring: QueuedToastEntry[] = [];
  let changed = false;
  const nextUndo = state.undo.map((entry) => {
    if (entry.paused || entry.pinned || entry.warnedExpiring) {
      return entry;
    }
    const remaining = Math.max(0, entry.expiresAt - now);
    const lead = getUndoWarningLeadMs(entry, warningLeadMs);
    if (remaining > 0 && remaining <= lead) {
      changed = true;
      const updated = { ...entry, warnedExpiring: true };
      newlyExpiring.push(updated);
      return updated;
    }
    return entry;
  });

  if (!changed) {
    return { state, newlyExpiring };
  }
  return {
    state: {
      ...state,
      undo: nextUndo,
    },
    newlyExpiring,
  };
}

/**
 * Returns true if the active undo entry is currently running and within its
 * pre-expiry warning window.
 */
export function isActiveUndoExpiringSoon(
  state: ToastQueueState,
  now: number,
  warningLeadMs: number = UNDO_EXPIRY_WARNING_LEAD_MS
): boolean {
  const active = getActiveUndoToastEntry(state);
  if (!active || active.paused || active.pinned) return false;
  const remaining = Math.max(0, active.expiresAt - now);
  return remaining > 0 && remaining <= getUndoWarningLeadMs(active, warningLeadMs);
}

/**
 * Returns the delay in milliseconds until the next unwarned running undo entry
 * enters its pre-expiry warning window, or null if none are pending warning.
 */
export function getNextUndoWarningTimeoutMs(
  state: ToastQueueState,
  now: number,
  warningLeadMs: number = UNDO_EXPIRY_WARNING_LEAD_MS
): number | null {
  let earliest = Infinity;
  for (const entry of state.undo) {
    if (entry.paused || entry.pinned || entry.warnedExpiring) continue;
    const warnAt = entry.expiresAt - getUndoWarningLeadMs(entry, warningLeadMs);
    if (warnAt < earliest) {
      earliest = warnAt;
    }
  }
  return earliest === Infinity ? null : Math.max(0, earliest - now);
}

/**
 * Returns the currently active standard (non-undoable) toast entry, or null.
 */
export function getActiveStandardToastEntry(
  state: ToastQueueState
): QueuedToastEntry | null {
  return state.standard;
}

/**
 * Returns the currently active (latest) undoable toast entry, or null if the
 * priority undo lane is empty.
 */
export function getActiveUndoToastEntry(
  state: ToastQueueState
): QueuedToastEntry | null {
  return state.undo.length > 0 ? state.undo[state.undo.length - 1] : null;
}

/**
 * Returns the delay in milliseconds until the earliest toast expiration across
 * both lanes should fire, or null if no running entries remain.
 */
export function getNextToastTimeoutMs(
  state: ToastQueueState,
  now: number
): number | null {
  let earliest = Infinity;
  if (state.standard && !state.standard.paused && state.standard.expiresAt < earliest) {
    earliest = state.standard.expiresAt;
  }
  for (const entry of state.undo) {
    if (entry.paused || entry.pinned) continue;
    if (entry.expiresAt < earliest) {
      earliest = entry.expiresAt;
    }
  }
  return earliest === Infinity ? null : Math.max(0, earliest - now);
}
