import type { ShareLinkRecord } from '../hooks/useShareLinks.ts';

export const SHARE_LINK_UPDATED_EVENT = 'airbridge_share_links_updated';
export const SHARE_LINK_FALLBACK_POLL_MS = 15_000;

export interface ShareLinksUpdatedEventDetail {
  action?: string;
  id?: string;
  path?: string;
  downloadCount?: number;
}

export interface ShareLinkPollEligibility {
  activeLinkId: string | null | undefined;
  autoAccept: boolean;
  isDocumentHidden: boolean;
}

export interface ShareLinkSyncEventTarget {
  addEventListener: (type: string, listener: EventListenerOrEventListenerObject) => void;
  removeEventListener: (type: string, listener: EventListenerOrEventListenerObject) => void;
}

export interface ShareLinkSyncDocumentTarget extends ShareLinkSyncEventTarget {
  readonly hidden: boolean;
}

export type ShareLinkIntervalHandle = ReturnType<typeof globalThis.setInterval>;

export interface ShareLinkSyncControllerOptions {
  activeLinkId: string;
  autoAccept: boolean;
  fetchLink: (linkId: string, signal: AbortSignal) => Promise<ShareLinkRecord | null>;
  onLink: (record: ShareLinkRecord) => void;
  pollIntervalMs?: number;
  eventTarget?: ShareLinkSyncEventTarget | null;
  documentTarget?: ShareLinkSyncDocumentTarget | null;
  setIntervalFn?: (callback: () => void, ms: number) => ShareLinkIntervalHandle;
  clearIntervalFn?: (id: ShareLinkIntervalHandle) => void;
}

export interface ShareLinkSyncController {
  refresh: () => Promise<void>;
  dispose: () => void;
}

/**
 * Returns true when an `airbridge_share_links_updated` event applies to the
 * currently displayed share link. Falls back to true when `detail.id` is absent
 * so legacy or broadcast-only events still refresh the modal.
 */
export function shouldRefreshShareLinkForEvent(
  detail: ShareLinksUpdatedEventDetail | null | undefined,
  activeLinkId: string | null | undefined
): boolean {
  if (!activeLinkId) return false;
  if (!detail || typeof detail.id !== 'string' || detail.id.trim().length === 0) {
    return true;
  }
  return detail.id === activeLinkId;
}

/**
 * Fallback polling is only enabled when an active link is open, manual approval
 * is required (`!autoAccept`), and the document tab is currently visible.
 */
export function shouldPollShareLink({
  activeLinkId,
  autoAccept,
  isDocumentHidden,
}: ShareLinkPollEligibility): boolean {
  return Boolean(activeLinkId) && !autoAccept && !isDocumentHidden;
}

/**
 * Compares two ShareLinkRecord payloads by their serialized JSON representation
 * so unchanged poll/push responses do not trigger unnecessary React re-renders.
 */
export function areShareLinkRecordsEqual(
  prev: ShareLinkRecord | null,
  next: ShareLinkRecord | null
): boolean {
  if (prev === next) return true;
  if (!prev || !next) return false;
  return JSON.stringify(prev) === JSON.stringify(next);
}

/**
 * Returns the previous record reference when the incoming payload is identical,
 * otherwise returns the incoming record.
 */
export function mergeShareLinkRecord(
  prev: ShareLinkRecord | null,
  next: ShareLinkRecord
): ShareLinkRecord {
  return areShareLinkRecordsEqual(prev, next) && prev ? prev : next;
}

/**
 * Coordinates WebSocket-driven share link refreshes, visibility catch-up,
 * guarded fallback polling, in-flight deduplication with a single trailing
 * refresh, and AbortController cleanup.
 */
export function createShareLinkSyncController(
  options: ShareLinkSyncControllerOptions
): ShareLinkSyncController {
  const {
    activeLinkId,
    autoAccept,
    fetchLink,
    onLink,
    pollIntervalMs = SHARE_LINK_FALLBACK_POLL_MS,
    eventTarget = typeof window !== 'undefined' ? window : null,
    documentTarget = typeof document !== 'undefined' ? document : null,
    setIntervalFn = (callback, ms) => globalThis.setInterval(callback, ms),
    clearIntervalFn = (id) => {
      globalThis.clearInterval(id);
    },
  } = options;

  let disposed = false;
  let inFlight = false;
  let pendingTrailingRefresh = false;
  let activeController: AbortController | null = null;
  let pollTimer: ShareLinkIntervalHandle | null = null;

  const stopPolling = () => {
    if (pollTimer !== null) {
      clearIntervalFn(pollTimer);
      pollTimer = null;
    }
  };

  const refresh = async (): Promise<void> => {
    if (disposed) return;
    if (inFlight) {
      pendingTrailingRefresh = true;
      return;
    }

    inFlight = true;
    pendingTrailingRefresh = false;
    const controller = new AbortController();
    activeController = controller;

    try {
      const fresh = await fetchLink(activeLinkId, controller.signal);
      if (!disposed && !controller.signal.aborted && fresh) {
        onLink(fresh);
      }
    } catch {
      // Ignore transient network errors and aborts
    } finally {
      if (activeController === controller) {
        activeController = null;
      }
      inFlight = false;
      if (!disposed && pendingTrailingRefresh) {
        pendingTrailingRefresh = false;
        void refresh();
      }
    }
  };

  const syncPollingTimer = () => {
    const isDocumentHidden = Boolean(documentTarget?.hidden);
    if (shouldPollShareLink({ activeLinkId, autoAccept, isDocumentHidden })) {
      if (pollTimer === null) {
        pollTimer = setIntervalFn(() => {
          void refresh();
        }, pollIntervalMs);
      }
    } else {
      stopPolling();
    }
  };

  const handleShareLinksUpdated: EventListener = (event) => {
    const detail = (event as CustomEvent<ShareLinksUpdatedEventDetail | undefined>).detail;
    if (shouldRefreshShareLinkForEvent(detail, activeLinkId)) {
      void refresh();
    }
  };

  const handleVisibilityChange: EventListener = () => {
    syncPollingTimer();
    if (!documentTarget?.hidden) {
      void refresh();
    }
  };

  eventTarget?.addEventListener(SHARE_LINK_UPDATED_EVENT, handleShareLinksUpdated);
  documentTarget?.addEventListener('visibilitychange', handleVisibilityChange);
  syncPollingTimer();

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    pendingTrailingRefresh = false;
    stopPolling();
    eventTarget?.removeEventListener(SHARE_LINK_UPDATED_EVENT, handleShareLinksUpdated);
    documentTarget?.removeEventListener('visibilitychange', handleVisibilityChange);
    if (activeController) {
      activeController.abort();
      activeController = null;
    }
  };

  return { refresh, dispose };
}
