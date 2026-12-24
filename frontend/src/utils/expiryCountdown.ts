export const MAX_SAFE_TIMEOUT_MS = 2_147_483_647;

export type ExpiryCountdownMode = 'localized' | 'short';

export interface ExpiringPendingRequestLike {
  status?: string;
  expiresAt: number;
}

export interface ExpiringLinkLike {
  revoked?: boolean;
  expiresAt: number;
  pendingRequests?: ReadonlyArray<ExpiringPendingRequestLike> | null;
}

export function clampTimeoutDelay(
  delayMs: number,
  maxMs: number = MAX_SAFE_TIMEOUT_MS
): number {
  if (!Number.isFinite(delayMs) || delayMs <= 0) return 0;
  return Math.min(Math.ceil(delayMs), maxMs);
}

/**
 * Exact delay in ms until `formatDurationLocalized(locale, Math.ceil((expiresAt - nowMs) / 1000))`
 * produces a different string, or `null` if already expired.
 *
 * Display thresholds in `formatDurationLocalized`:
 * - `< 1h` (`totalSeconds < 3600`): seconds shown -> ticks every second
 * - `1h <= d < 24h` (`3600 <= totalSeconds < 86400`): hours & minutes -> ticks at minute boundaries
 * - `>= 24h` (`totalSeconds >= 86400`): days & hours -> ticks at hour boundaries
 */
export function getNextLocalizedCountdownDelayMs(
  expiresAt: number,
  nowMs: number
): number | null {
  const diffMs = expiresAt - nowMs;
  if (diffMs <= 0) return null;

  const totalSeconds = Math.ceil(diffMs / 1000);
  if (totalSeconds < 3600) {
    const nextThresholdMs = (totalSeconds - 1) * 1000;
    return Math.max(1, diffMs - nextThresholdMs);
  }

  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 1440) {
    const nextThresholdMs = (totalMinutes * 60 - 1) * 1000;
    return Math.max(1, diffMs - nextThresholdMs);
  }

  const totalHours = Math.floor(totalMinutes / 60);
  const nextThresholdMs = (totalHours * 3600 - 1) * 1000;
  return Math.max(1, diffMs - nextThresholdMs);
}

/**
 * Exact delay in ms until `formatShareCountdown(expiresAt, nowMs)` produces a
 * different string, or `null` if already expired.
 *
 * Display thresholds in `formatShareCountdown`:
 * - `< 60s` (`Math.ceil(diffMs / 1000) < 60`): seconds shown -> ticks every second
 * - `60s <= d < 24h` (`Math.ceil(diffMs / 60000) < 1440`): minutes / hours & minutes -> ticks at minute boundaries
 *   (with the 1m -> 59s transition occurring at `diffMs === 59_000`)
 * - `>= 24h` (`Math.floor(Math.ceil(diffMs / 60000) / 60) >= 24`): days & hours -> ticks at hour boundaries
 */
export function getNextShortCountdownDelayMs(
  expiresAt: number,
  nowMs: number
): number | null {
  const diffMs = expiresAt - nowMs;
  if (diffMs <= 0) return null;

  const totalSeconds = Math.ceil(diffMs / 1000);
  if (totalSeconds < 60) {
    const nextThresholdMs = (totalSeconds - 1) * 1000;
    return Math.max(1, diffMs - nextThresholdMs);
  }

  const totalMinutes = Math.ceil(diffMs / 60_000);
  if (totalMinutes === 1) {
    return Math.max(1, diffMs - 59_000);
  }

  if (totalMinutes < 1440) {
    const nextThresholdMs = (totalMinutes - 1) * 60_000;
    return Math.max(1, diffMs - nextThresholdMs);
  }

  const totalHours = Math.floor(totalMinutes / 60);
  const nextThresholdMs = (totalHours * 60 - 1) * 60_000;
  return Math.max(1, diffMs - nextThresholdMs);
}

export function getNextCountdownDelayMs(
  expiresAt: number,
  nowMs: number,
  mode: ExpiryCountdownMode
): number | null {
  return mode === 'short'
    ? getNextShortCountdownDelayMs(expiresAt, nowMs)
    : getNextLocalizedCountdownDelayMs(expiresAt, nowMs);
}

/**
 * Finds the earliest upcoming `expiresAt` (> `nowMs`) across all non-revoked
 * active links and their pending approval requests.
 */
export function getEarliestActiveExpiry(
  links: ReadonlyArray<ExpiringLinkLike>,
  nowMs: number
): number | null {
  let earliest: number | null = null;
  for (const link of links) {
    if (link.revoked || link.expiresAt <= nowMs) continue;
    if (earliest === null || link.expiresAt < earliest) {
      earliest = link.expiresAt;
    }
    if (Array.isArray(link.pendingRequests)) {
      for (const req of link.pendingRequests) {
        if (req.status && req.status !== 'pending') continue;
        if (req.expiresAt <= nowMs) continue;
        if (earliest === null || req.expiresAt < earliest) {
          earliest = req.expiresAt;
        }
      }
    }
  }
  return earliest;
}

/**
 * Schedules a one-shot expiry callback for `expiresAt`, clamping individual
 * `setTimeout` delays to `MAX_SAFE_TIMEOUT_MS` and resyncing on `document`
 * `visibilitychange` when returning to a visible tab.
 */
export function scheduleExpiryTimer(
  expiresAt: number,
  onExpire: (nowMs: number) => void,
  maxTimeoutMs: number = MAX_SAFE_TIMEOUT_MS
): () => void {
  let timerId: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const clearPending = () => {
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
  };

  const schedule = () => {
    if (disposed) return;
    clearPending();
    const remaining = expiresAt - Date.now();
    if (remaining <= 0) {
      timerId = setTimeout(() => {
        timerId = null;
        if (!disposed) {
          onExpire(Date.now());
        }
      }, 0);
      return;
    }

    const delay = clampTimeoutDelay(remaining, maxTimeoutMs);
    timerId = setTimeout(() => {
      timerId = null;
      if (disposed) return;
      const wakeMs = Date.now();
      if (wakeMs >= expiresAt) {
        onExpire(wakeMs);
      } else {
        schedule();
      }
    }, delay);
  };

  const handleVisibilityChange = () => {
    if (disposed) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
      const wakeMs = Date.now();
      if (wakeMs >= expiresAt) {
        clearPending();
        onExpire(wakeMs);
      } else {
        schedule();
      }
    }
  };

  schedule();
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handleVisibilityChange);
  }

  return () => {
    disposed = true;
    clearPending();
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    }
  };
}
