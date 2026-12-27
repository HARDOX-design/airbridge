/**
 * Reference-counted guard for active file transfers.
 *
 * While one or more transfers are running:
 * - Registers a `window` `beforeunload` listener to warn before accidental tab close/reload.
 * - Acquires a Screen Wake Lock (`navigator.wakeLock.request('screen')`) when supported and
 *   re-acquires it when the tab becomes visible again via `document` `visibilitychange`.
 *
 * When the active transfer count returns to zero, listeners are removed and any held
 * `WakeLockSentinel` is released.
 */

let activeTransferCount = 0;
let wakeLockSentinel: WakeLockSentinel | null = null;
let wakeLockRequestInFlight = false;
const activeTransferListeners = new Set<() => void>();

function notifyActiveTransferListeners(): void {
  for (const listener of activeTransferListeners) {
    try {
      listener();
    } catch {
      // Ignore subscriber errors so transfer guards always complete cleanly.
    }
  }
}

function handleBeforeUnload(event: BeforeUnloadEvent): void {
  event.preventDefault();
  event.returnValue = '';
}

function handleVisibilityChange(): void {
  if (
    activeTransferCount > 0 &&
    typeof document !== 'undefined' &&
    document.visibilityState === 'visible'
  ) {
    void acquireWakeLock();
  }
}

async function acquireWakeLock(): Promise<void> {
  if (activeTransferCount <= 0) return;
  if (wakeLockRequestInFlight) return;
  if (wakeLockSentinel && !wakeLockSentinel.released) return;
  if (
    typeof navigator === 'undefined' ||
    !('wakeLock' in navigator) ||
    typeof navigator.wakeLock?.request !== 'function'
  ) {
    return;
  }

  wakeLockRequestInFlight = true;
  try {
    const sentinel = await navigator.wakeLock.request('screen');
    if (activeTransferCount <= 0) {
      await sentinel.release().catch(() => {});
      return;
    }

    wakeLockSentinel = sentinel;
    if (typeof sentinel.addEventListener === 'function') {
      sentinel.addEventListener('release', () => {
        if (wakeLockSentinel === sentinel) {
          wakeLockSentinel = null;
        }
      });
    }
  } catch {
    // Plain HTTP LAN origins, denied permissions, or background tabs may reject wake lock requests.
  } finally {
    wakeLockRequestInFlight = false;
  }
}

function releaseWakeLock(): void {
  const sentinel = wakeLockSentinel;
  wakeLockSentinel = null;
  if (!sentinel) return;

  try {
    const result = sentinel.release();
    if (result && typeof result.catch === 'function') {
      result.catch(() => {});
    }
  } catch {
    // Ignore release errors when the sentinel was already released by the browser.
  }
}

function beginTransferGuard(): void {
  activeTransferCount += 1;
  notifyActiveTransferListeners();
  if (activeTransferCount !== 1) return;

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('beforeunload', handleBeforeUnload);
  }
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', handleVisibilityChange);
  }
  void acquireWakeLock();
}

function endTransferGuard(): void {
  if (activeTransferCount <= 0) return;
  activeTransferCount -= 1;
  notifyActiveTransferListeners();
  if (activeTransferCount !== 0) return;

  if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
    window.removeEventListener('beforeunload', handleBeforeUnload);
  }
  if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
    document.removeEventListener('visibilitychange', handleVisibilityChange);
  }
  releaseWakeLock();
}

export function getActiveTransferCount(): number {
  return activeTransferCount;
}

export function subscribeActiveTransferCount(listener: () => void): () => void {
  activeTransferListeners.add(listener);
  return () => {
    activeTransferListeners.delete(listener);
  };
}

export async function withTransferGuard<T>(task: () => Promise<T>): Promise<T> {
  beginTransferGuard();
  try {
    return await task();
  } finally {
    endTransferGuard();
  }
}
