export { consumeStagedShares } from './shareTargetDb.ts';

export const SHARE_TARGET_SW_MESSAGE_TYPE = 'AIRBRIDGE_SHARE_TARGET';

export interface StagedShareRecord {
  id: string;
  kind: 'files' | 'text';
  createdAt: number;
  expiresAt: number;
  title?: string;
  text?: string;
  url?: string;
  files?: File[];
}

export interface ShareQueryState {
  shareTarget: 'files' | 'text' | null;
  shareError: string | null;
  shareTitle?: string | null;
  shareText?: string | null;
  shareUrl?: string | null;
  shortcutUploadedCount?: number | null;
}

export interface LaunchParamsLike {
  readonly targetURL?: string;
}

export interface LaunchQueueLike {
  setConsumer: (consumer: (launchParams: LaunchParamsLike) => void) => void;
}

/**
 * Formats shared title, text, and url fields into a single deduplicated string.
 */
export function formatSharedText(payload: { title?: string; text?: string; url?: string }): string {
  const title = (payload.title || '').trim();
  const text = (payload.text || '').trim();
  const url = (payload.url || '').trim();

  const parts: string[] = [];
  if (title && !text.includes(title)) {
    parts.push(title);
  }
  if (text) {
    parts.push(text);
  }
  if (url && !text.includes(url) && !title.includes(url)) {
    parts.push(url);
  }

  return parts.join('\n').trim();
}

const SHARE_QUERY_KEYS = [
  'share_target',
  'share_error',
  'share_title',
  'share_text',
  'share_url',
  'shortcut_uploaded',
] as const;

const EMPTY_SHARE_QUERY_STATE: ShareQueryState = {
  shareTarget: null,
  shareError: null,
};

const cachedWindowShareStates = new WeakMap<object, ShareQueryState>();

/**
 * Parses share_target, share_error, and iOS Shortcut deep-link query parameters
 * from a URL string or URL object.
 * Shared by initial page mount and window.launchQueue launches.
 */
export function parseShareQueryParams(
  rawUrl: string | URL | null | undefined,
  baseOrigin?: string,
): ShareQueryState {
  if (!rawUrl) {
    return { ...EMPTY_SHARE_QUERY_STATE };
  }

  try {
    const resolvedBase =
      baseOrigin ?? (typeof window !== 'undefined' ? window.location.origin : 'http://localhost');
    const url = rawUrl instanceof URL ? rawUrl : new URL(rawUrl, resolvedBase);
    const rawTarget = url.searchParams.get('share_target');
    const shareTarget = rawTarget === 'files' || rawTarget === 'text' ? rawTarget : null;
    const rawError = url.searchParams.get('share_error');
    const shareError = rawError && rawError.trim() ? rawError.trim() : null;
    const shareTitle = url.searchParams.get('share_title');
    const shareText = url.searchParams.get('share_text');
    const shareUrl = url.searchParams.get('share_url');
    const rawUploaded = url.searchParams.get('shortcut_uploaded');
    const parsedUploaded = rawUploaded ? Number.parseInt(rawUploaded, 10) : Number.NaN;
    const shortcutUploadedCount =
      Number.isInteger(parsedUploaded) && parsedUploaded > 0 ? parsedUploaded : null;

    const state: ShareQueryState = { shareTarget, shareError };
    if (shareTitle !== null) state.shareTitle = shareTitle;
    if (shareText !== null) state.shareText = shareText;
    if (shareUrl !== null) state.shareUrl = shareUrl;
    if (shortcutUploadedCount !== null) state.shortcutUploadedCount = shortcutUploadedCount;
    return state;
  } catch {
    return { ...EMPTY_SHARE_QUERY_STATE };
  }
}

/**
 * Validates and parses an incoming Service Worker share-target message.
 * Requires either an exact origin match or a strict match against the active
 * navigator.serviceWorker.controller when event.origin is empty.
 */
export function parseServiceWorkerShareMessage(
  event: {
    origin?: string;
    source?: unknown;
    data?: unknown;
  },
  options?: {
    expectedOrigin?: string;
    controller?: unknown;
  },
): ShareQueryState | null {
  const expectedOrigin =
    options?.expectedOrigin ?? (typeof window !== 'undefined' ? window.location.origin : '');
  const controller =
    options && 'controller' in options
      ? options.controller
      : typeof navigator !== 'undefined'
        ? navigator.serviceWorker?.controller
        : undefined;

  const hasOrigin = typeof event.origin === 'string' && event.origin.length > 0;
  if (hasOrigin) {
    if (!expectedOrigin || event.origin !== expectedOrigin) {
      return null;
    }
  } else {
    if (!controller || event.source !== controller) {
      return null;
    }
  }

  const data = event.data;
  if (!data || typeof data !== 'object') {
    return null;
  }

  const payload = data as Record<string, unknown>;
  if (payload.type !== SHARE_TARGET_SW_MESSAGE_TYPE) {
    return null;
  }

  const shareTarget =
    payload.shareTarget === 'files' || payload.shareTarget === 'text'
      ? payload.shareTarget
      : null;
  const shareError =
    typeof payload.shareError === 'string' && payload.shareError.trim()
      ? payload.shareError.trim()
      : null;

  if (!shareTarget && !shareError) {
    return null;
  }

  return { shareTarget, shareError };
}

/**
 * Inspects location.search for share_target / share_error / iOS Shortcut deep-link
 * parameters and removes only those parameters from browser history so reloads
 * never duplicate shared text drafts or upload notifications.
 */
export function readAndClearShareQueryParams(
  locationLike?: { href: string },
  historyLike?: {
    replaceState: (data: unknown, unused: string, url?: string | URL | null) => void;
  },
): ShareQueryState {
  const isDefaultWindowCall = locationLike === undefined && historyLike === undefined;
  const targetLocation =
    locationLike ?? (typeof window !== 'undefined' ? window.location : undefined);
  const targetHistory =
    historyLike ?? (typeof window !== 'undefined' ? window.history : undefined);
  if (!targetLocation) {
    return { ...EMPTY_SHARE_QUERY_STATE };
  }

  if (isDefaultWindowCall) {
    const cached = cachedWindowShareStates.get(targetLocation);
    if (cached) {
      return cached;
    }
  }

  try {
    const url = new URL(targetLocation.href);
    const parsed = parseShareQueryParams(url);

    const hasAnyShareParam = SHARE_QUERY_KEYS.some((key) => url.searchParams.has(key));
    if (hasAnyShareParam) {
      for (const key of SHARE_QUERY_KEYS) {
        url.searchParams.delete(key);
      }
      const nextUrl = `${url.pathname}${url.search}${url.hash}`;
      targetHistory?.replaceState(null, '', nextUrl);
    }

    if (isDefaultWindowCall) {
      cachedWindowShareStates.set(targetLocation, parsed);
    }
    return parsed;
  } catch {
    return { ...EMPTY_SHARE_QUERY_STATE };
  }
}
