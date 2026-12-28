import type { ToastInfo } from '../hooks/useWebSocket';

export const UNDO_EXPIRY_WARNING_LEAD_MS = 2000;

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
  undo: QueuedToastEntry[];
}

export function createEmptyToastQueue(): ToastQueueState {
  return { standard: null, undo: [] };
}

export function getUndoEntryRemainingMs(entry: QueuedToastEntry, now: number): number {
  if (entry.paused || entry.pinned) {
    return Math.max(0, entry.remainingMs ?? entry.expiresAt - now);
  }
  return Math.max(0, entry.expiresAt - now);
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
 * Paused or pinned undo entries never expire.
 */
export function pruneExpiredToasts(
  state: ToastQueueState,
  now: number
): ToastQueueState {
  const nextStandard =
    state.standard && state.standard.expiresAt > now ? state.standard : null;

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
    undo: undoChanged ? nextUndo : [...state.undo],
  };
}

/**
 * Pushes a new toast into its dedicated lane so undoable and non-undoable
 * toasts track active items independently:
 * - Undoable toasts (with `onAction`) accumulate in LIFO order in the priority
 *   `undo` lane so rapid consecutive removals never drop earlier undo actions.
 * - Non-undoable toasts replace only the `standard` lane and never cover,
 *   delay, or displace active undoable entries.
 */
export function pushToastEntry(
  state: ToastQueueState,
  entry: QueuedToastEntry,
  now: number
): ToastQueueState {
  const active = pruneExpiredToasts(state, now);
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
      undo: [...active.undo, normalizedEntry],
    };
  }
  return {
    standard: entry,
    undo: active.undo,
  };
}

/**
 * Removes a specific toast by ID from whichever lane holds it (e.g. when its
 * Undo action is clicked) and prunes expired items from both lanes.
 */
export function dismissToastEntry(
  state: ToastQueueState,
  toastId: number,
  now: number
): ToastQueueState {
  const active = pruneExpiredToasts(state, now);
  return {
    standard: active.standard?.id === toastId ? null : active.standard,
    undo: active.undo.filter((entry) => entry.id !== toastId),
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
    standard: state.standard,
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
    standard: state.standard,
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
    standard: state.standard,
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
      standard: state.standard,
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
  if (state.standard && state.standard.expiresAt < earliest) {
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
