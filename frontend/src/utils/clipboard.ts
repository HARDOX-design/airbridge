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
    } catch (e) {
      // Modern API rejected (common on HTTP non-secure origins on mobile), proceed to fallback
    }
  }

  // 2. Universal textarea execCommand fallback for mobile browsers on HTTP
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    // Set 16px to prevent iOS auto-zoom, and place offscreen
    textarea.style.fontSize = '16px';
    textarea.style.position = 'fixed';
    textarea.style.left = '-9999px';
    textarea.style.top = '0';
    textarea.style.opacity = '0';
    textarea.setAttribute('readonly', '');
    document.body.appendChild(textarea);

    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, 999999);

    const successful = document.execCommand('copy');
    document.body.removeChild(textarea);
    return successful;
  } catch (err) {
    console.error('All copy strategies failed:', err);
    return false;
  }
}

export interface CopyImageResult {
  ok: boolean;
  message?: string;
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
export function formatClipboardTimestamp(date: Date = new Date()): string {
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
export function getExtensionFromMime(mimeType: string): string {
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
export function normalizeClipboardFile(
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
 * Copies an image Blob or URL to the system clipboard on secure origins (HTTPS/localhost).
 * Returns a clear fallback message on plain HTTP LAN origins where navigator.clipboard.write is unavailable.
 */
export async function copyImageToClipboard(
  source: Blob | string
): Promise<CopyImageResult> {
  if (
    typeof window === 'undefined' ||
    !window.isSecureContext ||
    !navigator.clipboard ||
    typeof navigator.clipboard.write !== 'function' ||
    typeof ClipboardItem === 'undefined'
  ) {
    return {
      ok: false,
      message:
        'Image copy requires HTTPS or localhost. On HTTP LAN origins, save or copy the image from the browser menu.',
    };
  }

  try {
    let blob: Blob;
    if (typeof source === 'string') {
      const response = await fetch(source);
      if (!response.ok) {
        return { ok: false, message: 'Failed to load image for clipboard copy.' };
      }
      blob = await response.blob();
    } else {
      blob = source;
    }

    const mimeType = blob.type || 'image/png';
    await navigator.clipboard.write([new ClipboardItem({ [mimeType]: blob })]);
    return { ok: true };
  } catch (err) {
    console.error('Image copy failed:', err);
    return {
      ok: false,
      message:
        'Browser blocked image copy. Try downloading the image or copying it via right-click.',
    };
  }
}
