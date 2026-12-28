import { serverUrl } from './serverUrl';
import { appendAuthQueryParams, getAuthHeaders } from './device';
import { resolvePeerLabel, type PeerPreference } from './peerPreferences.ts';
import type { RoomDirectoryEntry } from './roomDirectory';

/**
 * Universal clipboard copy utility.
 * Works seamlessly across both secure (HTTPS/localhost) and
 * non-secure HTTP local Wi-Fi contexts (e.g. mobile Android/iOS on http://192.168.x.x:5050).
 */
export async function copyToClipboard(text: string): Promise<boolean> {
  if (!text) return false;

  // 1. Try modern Async Clipboard API if available
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Modern API rejected (common on HTTP non-secure origins on mobile), proceed to fallback
    }
  }

  // 2. Universal textarea execCommand fallback for non-secure HTTP LAN origins.
  // Mount inside the active non-inert dialog when present so modal focus traps
  // and `inert` background subtrees do not steal focus before execCommand('copy').
  const previousActive =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const closestDialog = previousActive?.closest<HTMLElement>(
    '[aria-modal="true"], [role="dialog"], [role="alertdialog"]'
  );
  const activeDialogs = Array.from(
    document.querySelectorAll<HTMLElement>(
      '[aria-modal="true"], [role="dialog"], [role="alertdialog"]'
    )
  ).filter((el) => !el.closest('[inert]'));
  const mountRoot =
    (closestDialog && !closestDialog.closest('[inert]')
      ? closestDialog
      : activeDialogs[activeDialogs.length - 1]) ?? document.body;

  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.dataset.clipboardHelper = 'true';
  textarea.setAttribute('aria-hidden', 'true');
  // Set 16px to prevent iOS auto-zoom, and place offscreen inside mountRoot
  textarea.style.fontSize = '16px';
  textarea.style.position = 'fixed';
  textarea.style.left = '-9999px';
  textarea.style.top = '0';
  textarea.style.width = '1px';
  textarea.style.height = '1px';
  textarea.style.opacity = '0';
  textarea.style.pointerEvents = 'none';
  textarea.setAttribute('readonly', '');

  try {
    mountRoot.appendChild(textarea);

    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, text.length);

    let copiedViaEvent = false;
    const onCopy = (event: ClipboardEvent) => {
      if (event.clipboardData) {
        event.clipboardData.setData('text/plain', text);
        event.preventDefault();
        copiedViaEvent = true;
      }
    };
    document.addEventListener('copy', onCopy, { once: true });
    let successful = false;
    try {
      successful = document.execCommand('copy');
    } finally {
      document.removeEventListener('copy', onCopy);
    }
    return copiedViaEvent || (successful && document.activeElement === textarea);
  } catch (err) {
    console.error('All copy strategies failed:', err);
    return false;
  } finally {
    textarea.remove();
    if (previousActive && previousActive.isConnected && !previousActive.closest('[inert]')) {
      previousActive.focus({ preventScroll: true });
    }
  }
}

export type ClipboardReadFailureReason = 'empty' | 'permission-denied' | 'unsupported' | 'error';

export type ClipboardReadResult =
  | { ok: true; text: string }
  | { ok: false; reason: ClipboardReadFailureReason };

/**
 * Reads plain text from the system clipboard via the Async Clipboard API.
 * Returns structured outcomes so callers can gracefully fall back on non-secure
 * HTTP LAN origins or when clipboard read permission is denied.
 */
export async function readTextFromClipboard(): Promise<ClipboardReadResult> {
  if (typeof window !== 'undefined' && window.isSecureContext === false) {
    return { ok: false, reason: 'unsupported' };
  }

  if (
    typeof navigator === 'undefined' ||
    !navigator.clipboard ||
    typeof navigator.clipboard.readText !== 'function'
  ) {
    return { ok: false, reason: 'unsupported' };
  }

  try {
    const text = await navigator.clipboard.readText();
    if (!text || !text.trim()) {
      return { ok: false, reason: 'empty' };
    }
    return { ok: true, text };
  } catch (err) {
    const errName =
      err && typeof err === 'object' && 'name' in err && typeof err.name === 'string'
        ? err.name
        : '';
    if (errName === 'NotAllowedError' || errName === 'SecurityError') {
      return { ok: false, reason: 'permission-denied' };
    }
    if (errName === 'NotFoundError') {
      return { ok: false, reason: 'empty' };
    }
    return { ok: false, reason: 'error' };
  }
}

export const MAX_QR_CLIP_BYTES = 2048;

export interface ClipboardItemLike {
  text: string;
  from: string;
  fromId?: string;
  filename?: string;
  kind?: 'text' | 'image';
  pinned?: boolean;
  pinnedAt?: number;
  timestamp?: number;
}

export interface ClipboardQrEvaluation {
  canRenderQr: boolean;
  byteLength: number;
  maxBytes: number;
  reason: 'ok' | 'image' | 'empty' | 'too-long';
}

/**
 * Computes the exact UTF-8 byte length of a string.
 */
export function getUtf8ByteLength(text: string): number {
  if (!text) return 0;
  return new TextEncoder().encode(text).length;
}

/**
 * Evaluates whether a clipboard item can be reliably rendered as a QR code
 * within the 2048-byte UTF-8 capacity guardrail.
 */
export function evaluateClipboardQrPayload(
  item: Pick<ClipboardItemLike, 'kind' | 'text'> | null | undefined,
  maxBytes = MAX_QR_CLIP_BYTES
): ClipboardQrEvaluation {
  if (!item) {
    return { canRenderQr: false, byteLength: 0, maxBytes, reason: 'empty' };
  }
  if (item.kind === 'image') {
    return { canRenderQr: false, byteLength: 0, maxBytes, reason: 'image' };
  }
  const text = typeof item.text === 'string' ? item.text : '';
  if (!text.trim()) {
    return { canRenderQr: false, byteLength: 0, maxBytes, reason: 'empty' };
  }
  const byteLength = getUtf8ByteLength(text);
  if (byteLength > maxBytes) {
    return { canRenderQr: false, byteLength, maxBytes, reason: 'too-long' };
  }
  return { canRenderQr: true, byteLength, maxBytes, reason: 'ok' };
}

/**
 * Partitions clipboard items into Pinned (sorted by pinnedAt/timestamp desc)
 * and Recent History (sorted by timestamp desc).
 */
export function partitionClipboardItems<
  T extends Pick<ClipboardItemLike, 'pinned' | 'pinnedAt' | 'timestamp'>,
>(items: readonly T[]): { pinned: T[]; recent: T[] } {
  const pinned: T[] = [];
  const recent: T[] = [];
  for (const item of items) {
    if (item.pinned === true) {
      pinned.push(item);
    } else {
      recent.push(item);
    }
  }
  pinned.sort((a, b) => (b.pinnedAt ?? b.timestamp ?? 0) - (a.pinnedAt ?? a.timestamp ?? 0));
  recent.sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0));
  return { pinned, recent };
}

/**
 * Returns true if the local user (host or original sender) is permitted to delete a clipboard entry.
 * Legacy entries without `fromId` can only be deleted by the host.
 */
export function canDeleteClipboardItem(
  item: Pick<ClipboardItemLike, 'fromId'>,
  isHost: boolean,
  myDeviceId?: string | null
): boolean {
  if (isHost) return true;
  const normalizedMyId = typeof myDeviceId === 'string' ? myDeviceId.trim() : '';
  const normalizedFromId = typeof item.fromId === 'string' ? item.fromId.trim() : '';
  return Boolean(normalizedMyId && normalizedFromId && normalizedMyId === normalizedFromId);
}

export type ClipboardRoomDirectoryEntry = Pick<
  RoomDirectoryEntry,
  'deviceId' | 'roomAlias' | 'lastKnownName'
>;

export type RoomDirectoryMap = ReadonlyMap<string, ClipboardRoomDirectoryEntry>;

export interface ClipboardSenderResolutionOptions {
  peerPreferences?: Record<string, PeerPreference>;
  roomDirectory?: readonly ClipboardRoomDirectoryEntry[];
  roomDirectoryMap?: RoomDirectoryMap;
}

/**
 * Builds an O(1) lookup map from a room directory array, keyed by `deviceId`.
 * Preserves first-match semantics so duplicate `deviceId` entries resolve identically to `Array.prototype.find`.
 */
export function buildRoomDirectoryMap<T extends ClipboardRoomDirectoryEntry>(
  roomDirectory?: readonly T[] | null
): Map<string, T> {
  const map = new Map<string, T>();
  if (!roomDirectory || roomDirectory.length === 0) {
    return map;
  }
  for (const entry of roomDirectory) {
    if (entry?.deviceId && !map.has(entry.deviceId)) {
      map.set(entry.deviceId, entry);
    }
  }
  return map;
}

function resolveClipboardSenderWithDirectoryMap(
  item: Pick<ClipboardItemLike, 'from' | 'fromId'>,
  peerPreferences?: Record<string, PeerPreference>,
  directoryById?: RoomDirectoryMap
): string {
  const fromId = typeof item.fromId === 'string' ? item.fromId.trim() : '';
  if (!fromId) {
    return item.from;
  }
  const pref = peerPreferences?.[fromId];
  const dirEntry = directoryById?.get(fromId);
  if (!pref && !dirEntry) {
    return item.from;
  }
  return resolvePeerLabel(
    {
      id: fromId,
      name: item.from,
      roomAlias: dirEntry?.roomAlias ?? null,
      lastKnownName: dirEntry?.lastKnownName ?? null,
    },
    pref
  ).displayName;
}

/**
 * Resolves a clipboard item's sender label using local nicknames and room aliases when `fromId` is present.
 * Legacy items without `fromId` return the raw `from` field unchanged.
 */
export function resolveClipboardSenderName(
  item: Pick<ClipboardItemLike, 'from' | 'fromId'>,
  options?: ClipboardSenderResolutionOptions
): string {
  const fromId = typeof item.fromId === 'string' ? item.fromId.trim() : '';
  if (!fromId || !options) {
    return item.from;
  }
  const pref = options.peerPreferences?.[fromId];
  const dirEntry = options.roomDirectoryMap
    ? options.roomDirectoryMap.get(fromId)
    : options.roomDirectory?.find((entry) => entry?.deviceId === fromId);
  if (!pref && !dirEntry) {
    return item.from;
  }
  return resolvePeerLabel(
    {
      id: fromId,
      name: item.from,
      roomAlias: dirEntry?.roomAlias ?? null,
      lastKnownName: dirEntry?.lastKnownName ?? null,
    },
    pref
  ).displayName;
}

/**
 * Filters clipboard items client-side by text snippet, sender name (raw or resolved), or image filename.
 */
export function filterClipboardItems<T extends ClipboardItemLike>(
  items: readonly T[],
  query: string,
  options?: ClipboardSenderResolutionOptions
): T[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [...items];

  const directoryById =
    options?.roomDirectoryMap ??
    (options?.roomDirectory && options.roomDirectory.length > 0
      ? buildRoomDirectoryMap(options.roomDirectory)
      : undefined);

  return items.filter((item) => {
    const textMatch = typeof item.text === 'string' && item.text.toLowerCase().includes(normalized);
    const fromMatch = typeof item.from === 'string' && item.from.toLowerCase().includes(normalized);
    const resolvedFrom = options
      ? resolveClipboardSenderWithDirectoryMap(item, options.peerPreferences, directoryById)
      : '';
    const resolvedFromMatch =
      typeof resolvedFrom === 'string' && resolvedFrom.toLowerCase().includes(normalized);
    const filenameMatch =
      typeof item.filename === 'string' && item.filename.toLowerCase().includes(normalized);
    return textMatch || fromMatch || resolvedFromMatch || filenameMatch;
  });
}

const MIME_EXTENSION_MAP: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
  'image/svg+xml': 'svg',
  'image/avif': 'avif',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'image/tiff': 'tiff',
};

const GENERIC_CLIPBOARD_IMAGE_NAME_RE =
  /^(image|blob|file|screenshot|pasted[-_ ]?image)(\.[a-z0-9]+)?$/i;

/**
 * Formats a Date into a deterministic local timestamp: YYYYMMDD-HHMMSS.
 */
function formatClipboardTimestamp(date: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const yyyy = date.getFullYear();
  const mm = pad(date.getMonth() + 1);
  const dd = pad(date.getDate());
  const hh = pad(date.getHours());
  const min = pad(date.getMinutes());
  const ss = pad(date.getSeconds());
  return `${yyyy}${mm}${dd}-${hh}${min}${ss}`;
}

/**
 * Resolves a clean file extension from a MIME type.
 */
function getExtensionFromMime(mimeType: string): string {
  const normalized = (mimeType || '').split(';')[0].trim().toLowerCase();
  if (!normalized) return 'bin';
  if (MIME_EXTENSION_MAP[normalized]) {
    return MIME_EXTENSION_MAP[normalized];
  }
  const slashIdx = normalized.indexOf('/');
  if (slashIdx !== -1) {
    const subtype = normalized
      .slice(slashIdx + 1)
      .split('+')[0]
      .replace(/[^a-z0-9]/g, '');
    if (subtype) return subtype;
  }
  return normalized.startsWith('image/') ? 'png' : 'bin';
}

/**
 * Normalizes a pasted clipboard File so unnamed or generic image blobs receive
 * a deterministic timestamped filename (e.g. screenshot-20261216-074500.png).
 */
function normalizeClipboardFile(
  file: File,
  index = 0,
  now: Date = new Date()
): File {
  const trimmedName = (file.name || '').trim();
  const isImage = (file.type || '').toLowerCase().startsWith('image/');
  const needsGeneratedName =
    !trimmedName || (isImage && GENERIC_CLIPBOARD_IMAGE_NAME_RE.test(trimmedName));

  if (!needsGeneratedName) {
    return file;
  }

  const ext = getExtensionFromMime(file.type || (isImage ? 'image/png' : ''));
  const stamp = formatClipboardTimestamp(now);
  const prefix = isImage ? 'screenshot' : 'pasted-file';
  const suffix = index > 0 ? `-${index + 1}` : '';
  const generatedName = `${prefix}-${stamp}${suffix}.${ext}`;

  return new File([file], generatedName, {
    type: file.type || (isImage ? 'image/png' : 'application/octet-stream'),
    lastModified: file.lastModified || now.getTime(),
  });
}

/**
 * Extracts and normalizes files from a paste event's DataTransfer.
 * Inspects clipboardData.files and falls back to file items in clipboardData.items
 * without duplicating files when browsers populate both.
 */
export function extractFilesFromClipboardData(
  clipboardData: DataTransfer | null | undefined,
  now: Date = new Date()
): File[] {
  if (!clipboardData) return [];

  const rawFiles: File[] = [];

  if (clipboardData.files && clipboardData.files.length > 0) {
    for (let i = 0; i < clipboardData.files.length; i++) {
      const f = clipboardData.files[i];
      if (f) rawFiles.push(f);
    }
  } else if (clipboardData.items && clipboardData.items.length > 0) {
    for (let i = 0; i < clipboardData.items.length; i++) {
      const item = clipboardData.items[i];
      if (item && item.kind === 'file') {
        const f = item.getAsFile();
        if (f) rawFiles.push(f);
      }
    }
  }

  let genericCount = 0;
  return rawFiles.map((file) => {
    const trimmedName = (file.name || '').trim();
    const isImage = (file.type || '').toLowerCase().startsWith('image/');
    const isGeneric =
      !trimmedName || (isImage && GENERIC_CLIPBOARD_IMAGE_NAME_RE.test(trimmedName));
    if (isGeneric) {
      const normalized = normalizeClipboardFile(file, genericCount, now);
      genericCount += 1;
      return normalized;
    }
    return file;
  });
}

/**
 * Returns true if the event target is an editable form control or contenteditable region.
 */
export function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName.toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select') {
    return true;
  }
  if (target.isContentEditable) {
    return true;
  }
  return Boolean(
    target.closest('[contenteditable="true"], [contenteditable=""], [role="textbox"]')
  );
}

/**
 * Extracts image files (PNG, JPEG, WebP, GIF) pasted via clipboardData.
 */
export function extractImageFilesFromClipboardData(
  clipboardData: DataTransfer | null | undefined,
  now: Date = new Date()
): File[] {
  return extractFilesFromClipboardData(clipboardData, now).filter((file) =>
    /^image\/(png|jpe?g|webp|gif)$/i.test(file.type || '')
  );
}

const CLIPBOARD_IMAGE_PATH_RE = /^\/api\/clipboard\/image\/([A-Za-z0-9_-]+)$/;

function buildSafeClipboardImagePath(imageUrl: string): string | null {
  if (typeof imageUrl !== 'string') return null;
  const match = CLIPBOARD_IMAGE_PATH_RE.exec(imageUrl.trim());
  if (!match) return null;
  return `/api/clipboard/image/${encodeURIComponent(match[1])}`;
}

/**
 * Resolves a same-origin clipboard image URL with auth query params when needed.
 */
export function getClipboardImageSrc(imageUrl: string, download = false): string {
  const safePath = buildSafeClipboardImagePath(imageUrl);
  if (!safePath) return '';
  const base = serverUrl(safePath);
  const withParam = download ? `${base}?download=1` : base;
  return appendAuthQueryParams(withParam);
}

async function blobToPngBlob(blob: Blob): Promise<Blob> {
  if (blob.type === 'image/png') return blob;
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D context unavailable');
    ctx.drawImage(bitmap, 0, 0);
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((out) => {
        if (out) resolve(out);
        else reject(new Error('PNG conversion failed'));
      }, 'image/png');
    });
  } finally {
    bitmap.close?.();
  }
}

export interface CopyImageResult {
  ok: boolean;
  method: 'web' | 'host' | 'host_unavailable' | 'unsupported' | 'error';
  error?: string;
  code?: string;
  hint?: string;
}

export async function copyImageToClipboard(
  imageUrl: string,
  imageId?: string,
  isHost = false
): Promise<CopyImageResult> {
  // 1. Modern Async Clipboard API (HTTPS / localhost)
  const safeSrc = getClipboardImageSrc(imageUrl);
  if (
    safeSrc &&
    window.isSecureContext &&
    typeof ClipboardItem !== 'undefined' &&
    navigator.clipboard &&
    typeof navigator.clipboard.write === 'function'
  ) {
    try {
      const res = await fetch(safeSrc, { headers: getAuthHeaders() });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const rawBlob = await res.blob();
      const pngBlob = await blobToPngBlob(rawBlob);
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
      return { ok: true, method: 'web' };
    } catch {
      // Fall through to host-only OS clipboard fallback when running on HTTP LAN host
    }
  }

  // 2. Host-only OS clipboard endpoint (works on http://192.168.x.x:5050 from host machine)
  if (isHost && imageId) {
    try {
      const res = await fetch(serverUrl(`/api/clipboard/image/${encodeURIComponent(imageId)}/copy-host`), {
        method: 'POST',
        headers: getAuthHeaders(),
      });
      if (res.ok) return { ok: true, method: 'host' };
      const data = (await res.json().catch(() => null)) as {
        error?: unknown;
        code?: unknown;
        hint?: unknown;
      } | null;
      const error = typeof data?.error === 'string' && data.error.trim() ? data.error.trim() : undefined;
      const code = typeof data?.code === 'string' && data.code.trim() ? data.code.trim() : undefined;
      const hint = typeof data?.hint === 'string' && data.hint.trim() ? data.hint.trim() : undefined;
      if (
        res.status === 501 ||
        code === 'CLIPBOARD_TOOL_MISSING' ||
        code === 'CLIPBOARD_UNAVAILABLE'
      ) {
        return { ok: false, method: 'host_unavailable', error, code, hint };
      }
      return { ok: false, method: 'error', error, code, hint };
    } catch {
      return { ok: false, method: 'error' };
    }
  }

  return { ok: false, method: 'unsupported' };
}
