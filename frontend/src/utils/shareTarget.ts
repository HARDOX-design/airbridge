export { consumeStagedShares } from './shareTargetDb.ts';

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
  shareTitle: string | null;
  shareText: string | null;
  shareUrl: string | null;
  shortcutUploadedCount: number | null;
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
  shareTitle: null,
  shareText: null,
  shareUrl: null,
  shortcutUploadedCount: null,
};

let cachedWindowShareState: ShareQueryState | null = null;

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
  if (isDefaultWindowCall && cachedWindowShareState) {
    return cachedWindowShareState;
  }

  const targetLocation =
    locationLike ?? (typeof window !== 'undefined' ? window.location : undefined);
  const targetHistory =
    historyLike ?? (typeof window !== 'undefined' ? window.history : undefined);
  if (!targetLocation) {
    return { ...EMPTY_SHARE_QUERY_STATE };
  }

  try {
    const url = new URL(targetLocation.href);
    const rawTarget = url.searchParams.get('share_target');
    const shareTarget = rawTarget === 'files' || rawTarget === 'text' ? rawTarget : null;
    const shareError = url.searchParams.get('share_error');
    const shareTitle = url.searchParams.get('share_title');
    const shareText = url.searchParams.get('share_text');
    const shareUrl = url.searchParams.get('share_url');
    const rawUploaded = url.searchParams.get('shortcut_uploaded');
    const parsedUploaded = rawUploaded ? Number.parseInt(rawUploaded, 10) : Number.NaN;
    const shortcutUploadedCount =
      Number.isInteger(parsedUploaded) && parsedUploaded > 0 ? parsedUploaded : null;

    const hasAnyShareParam = SHARE_QUERY_KEYS.some((key) => url.searchParams.has(key));
    if (hasAnyShareParam) {
      for (const key of SHARE_QUERY_KEYS) {
        url.searchParams.delete(key);
      }
      const nextUrl = `${url.pathname}${url.search}${url.hash}`;
      targetHistory?.replaceState(null, '', nextUrl);
    }

    const parsed: ShareQueryState = {
      shareTarget,
      shareError,
      shareTitle,
      shareText,
      shareUrl,
      shortcutUploadedCount,
    };
    if (isDefaultWindowCall) {
      cachedWindowShareState = parsed;
    }
    return parsed;
  } catch {
    return { ...EMPTY_SHARE_QUERY_STATE };
  }
}
