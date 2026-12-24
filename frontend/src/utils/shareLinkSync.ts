import type { ShareLinkRecord } from '../hooks/useShareLinks.ts';
import { isEncryptedPayloadFilename } from './e2ee.ts';
import { isPreviewableFile } from './filePreview.ts';

export const SHARE_LINK_UPDATED_EVENT = 'airbridge_share_links_updated';
export const SHARE_LINK_FALLBACK_POLL_MS = 15_000;
export const DEFAULT_CUSTOM_DOWNLOAD_LIMIT = 10;
export const MAX_CUSTOM_DOWNLOAD_LIMIT = 1000;

export type ShareLinkMode = 'send' | 'receive';

export type ParsedCustomDownloadLimit =
  | { valid: true; value: number }
  | { valid: false; value: null };

/**
 * Validates and parses a custom download/upload cap string.
 * Accepts only unsigned whole integers in [1, MAX_CUSTOM_DOWNLOAD_LIMIT].
 */
export function parseCustomDownloadLimit(raw: string): ParsedCustomDownloadLimit {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return { valid: false, value: null };
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_CUSTOM_DOWNLOAD_LIMIT) {
    return { valid: false, value: null };
  }
  return { valid: true, value: parsed };
}

/**
 * Resolves the share link mode ('send' | 'receive') for error states from
 * explicit payload metadata, active share meta, or receive-specific copy.
 */
export function resolveShareErrorMode(
  rawMode: unknown,
  fallbackMode?: ShareLinkMode | null,
  message?: string | null
): ShareLinkMode | undefined {
  if (rawMode === 'receive' || rawMode === 'send') {
    return rawMode;
  }
  if (fallbackMode === 'receive' || fallbackMode === 'send') {
    return fallbackMode;
  }
  if (typeof message === 'string' && /\b(receive link|upload limit)\b/i.test(message)) {
    return 'receive';
  }
  return undefined;
}

export interface BuildShareQrUrlOptions {
  requirePin: boolean;
  pin?: string | null;
  embedPin: boolean;
}

export interface ExtractedSharePinUrl {
  pin: string | null;
  cleanPath: string;
}

export interface ShareItemPreviewEligibility {
  mode: 'send' | 'receive';
  verified: boolean;
  autoAccept: boolean;
  singleUse: boolean;
  maxDownloads?: number | null;
  isDirectory: boolean;
  name: string;
}

/**
 * Appends `?pin=` to a share URL for QR scanning when PIN protection and
 * embedding are enabled, while leaving the plain share URL untouched.
 */
export function buildShareQrUrl(
  shareUrl: string,
  { requirePin, pin, embedPin }: BuildShareQrUrlOptions
): string {
  const trimmedUrl = shareUrl.trim();
  const trimmedPin = typeof pin === 'string' ? pin.trim() : '';
  if (!trimmedUrl || !embedPin || !requirePin || !trimmedPin) {
    return shareUrl;
  }
  try {
    const parsed = new URL(trimmedUrl);
    parsed.searchParams.set('pin', trimmedPin);
    return parsed.toString();
  } catch {
    const hashIdx = trimmedUrl.indexOf('#');
    const base = hashIdx >= 0 ? trimmedUrl.slice(0, hashIdx) : trimmedUrl;
    const hash = hashIdx >= 0 ? trimmedUrl.slice(hashIdx) : '';
    const separator = base.includes('?') ? '&' : '?';
    return `${base}${separator}pin=${encodeURIComponent(trimmedPin)}${hash}`;
  }
}

/**
 * Extracts `?pin=` from a full URL or relative path+search string and returns
 * a cleaned path+search+hash suitable for `window.history.replaceState`.
 */
export function extractAndStripSharePinFromUrl(urlOrPath: string): ExtractedSharePinUrl {
  try {
    const parsed = new URL(urlOrPath, 'http://airbridge.local');
    const rawPin = parsed.searchParams.get('pin');
    const cleanedPin = rawPin !== null ? rawPin.trim() : '';
    if (parsed.searchParams.has('pin')) {
      parsed.searchParams.delete('pin');
    }
    const nextSearch = parsed.searchParams.toString();
    const cleanPath = `${parsed.pathname}${nextSearch ? `?${nextSearch}` : ''}${parsed.hash}`;
    return {
      pin: cleanedPin.length > 0 ? cleanedPin : null,
      cleanPath,
    };
  } catch {
    return { pin: null, cleanPath: urlOrPath };
  }
}

/**
 * Returns true only when a shared item can be safely previewed inline via
 * `/api/share/:token/preview` without bypassing PIN, approval, E2EE, or
 * download-limit protections.
 */
export function canPreviewSharedItem({
  mode,
  verified,
  autoAccept,
  singleUse,
  maxDownloads,
  isDirectory,
  name,
}: ShareItemPreviewEligibility): boolean {
  if (
    mode !== 'send' ||
    !verified ||
    !autoAccept ||
    singleUse ||
    typeof maxDownloads === 'number' ||
    isDirectory
  ) {
    return false;
  }
  if (isEncryptedPayloadFilename(name)) {
    return false;
  }
  return isPreviewableFile(name, false);
}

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
