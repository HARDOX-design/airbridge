const SHARE_DB_NAME = 'airbridge-share-target';
const SHARE_DB_VERSION = 1;
const SHARE_STORE_NAME = 'pending-shares';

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
}

export interface LaunchParamsLike {
  readonly targetURL?: string;
}

export interface LaunchQueueLike {
  setConsumer: (consumer: (launchParams: LaunchParamsLike) => void) => void;
}

function openShareDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const request = indexedDB.open(SHARE_DB_NAME, SHARE_DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(SHARE_STORE_NAME)) {
        db.createObjectStore(SHARE_STORE_NAME, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Failed to open IndexedDB'));
  });
}

/**
 * Reads all non-expired staged share records from IndexedDB and deletes them
 * (along with any expired records) so storage is cleaned up immediately.
 */
export async function consumeStagedShares(): Promise<StagedShareRecord[]> {
  if (typeof indexedDB === 'undefined') return [];

  let db: IDBDatabase | null = null;
  try {
    db = await openShareDb();
    const database = db;
    const records = await new Promise<StagedShareRecord[]>((resolve, reject) => {
      const tx = database.transaction(SHARE_STORE_NAME, 'readwrite');
      const store = tx.objectStore(SHARE_STORE_NAME);
      const req = store.getAll();
      const now = Date.now();
      let validRecords: StagedShareRecord[] = [];

      req.onsuccess = () => {
        const all = Array.isArray(req.result) ? (req.result as StagedShareRecord[]) : [];
        validRecords = all
          .filter((item) => item && typeof item.expiresAt === 'number' && item.expiresAt > now)
          .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));

        // Delete every record we read (both valid consumed items and expired items)
        for (const item of all) {
          if (item?.id) {
            store.delete(item.id);
          }
        }
      };

      req.onerror = () => reject(req.error || new Error('Failed to read staged shares'));
      tx.oncomplete = () => resolve(validRecords);
      tx.onerror = () => reject(tx.error || new Error('Failed to consume staged shares'));
      tx.onabort = () => reject(tx.error || new Error('Staged share transaction aborted'));
    });

    return records;
  } catch {
    return [];
  } finally {
    db?.close();
  }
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

/**
 * Parses share_target and share_error query parameters from a URL string or URL object.
 * Shared by initial page mount and window.launchQueue launches.
 */
export function parseShareQueryParams(
  rawUrl: string | URL | null | undefined,
  baseOrigin?: string,
): ShareQueryState {
  if (!rawUrl) {
    return { shareTarget: null, shareError: null };
  }

  try {
    const resolvedBase =
      baseOrigin ?? (typeof window !== 'undefined' ? window.location.origin : 'http://localhost');
    const url = rawUrl instanceof URL ? rawUrl : new URL(rawUrl, resolvedBase);
    const rawTarget = url.searchParams.get('share_target');
    const shareTarget = rawTarget === 'files' || rawTarget === 'text' ? rawTarget : null;
    const rawError = url.searchParams.get('share_error');
    const shareError = rawError && rawError.trim() ? rawError.trim() : null;
    return { shareTarget, shareError };
  } catch {
    return { shareTarget: null, shareError: null };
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
 * Inspects window.location.search for share_target / share_error parameters
 * and removes only those parameters from browser history.
 */
export function readAndClearShareQueryParams(): ShareQueryState {
  if (typeof window === 'undefined') {
    return { shareTarget: null, shareError: null };
  }

  try {
    const url = new URL(window.location.href);
    const parsed = parseShareQueryParams(url);

    if (url.searchParams.has('share_target') || url.searchParams.has('share_error')) {
      url.searchParams.delete('share_target');
      url.searchParams.delete('share_error');
      const nextUrl = `${url.pathname}${url.search}${url.hash}`;
      window.history.replaceState(null, '', nextUrl);
    }

    return parsed;
  } catch {
    return { shareTarget: null, shareError: null };
  }
}
