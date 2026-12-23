import { buildGridThumbnailPath, canRequestGridThumbnail } from './thumbnailGuard.ts';
import { hasHiddenPathSegment } from './folderUpload.ts';

export interface ChatAttachment {
  name: string;
  relativePath: string;
  path: string;
  size: number;
  mimetype?: string;
  uploadedAt?: number;
}

export const MAX_CHAT_ATTACHMENTS = 20;
export const MAX_CHAT_COMPOSER_LINES = 5;

/**
 * Sanitizes and normalizes an array of chat attachments for safe rendering and
 * IndexedDB persistence, enforcing vault-relative paths without traversal or hidden segments.
 */
export function sanitizeChatAttachments(raw: unknown): ChatAttachment[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const result: ChatAttachment[] = [];

  for (const item of raw) {
    if (result.length >= MAX_CHAT_ATTACHMENTS) break;
    if (!item || typeof item !== 'object') continue;
    const candidate = item as Partial<ChatAttachment>;

    const rawRel =
      typeof candidate.relativePath === 'string' && candidate.relativePath.trim()
        ? candidate.relativePath.trim()
        : typeof candidate.name === 'string' && candidate.name.trim()
          ? candidate.name.trim()
          : '';
    if (!rawRel || rawRel.length > 512 || rawRel.includes('\0')) continue;

    const normalizedRel = rawRel.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!normalizedRel) continue;

    const segments = normalizedRel.split('/');
    if (
      segments.some(
        (seg) => !seg || seg === '.' || seg === '..' || hasHiddenPathSegment(seg)
      )
    ) {
      continue;
    }

    const fallbackName = segments[segments.length - 1];
    const name =
      typeof candidate.name === 'string' && candidate.name.trim()
        ? candidate.name.trim().slice(0, 255)
        : fallbackName.slice(0, 255);
    if (!name || name.includes('\0')) continue;

    const size =
      typeof candidate.size === 'number' && Number.isFinite(candidate.size) && candidate.size >= 0
        ? Math.floor(candidate.size)
        : 0;
    const mimetype =
      typeof candidate.mimetype === 'string' && candidate.mimetype.trim()
        ? candidate.mimetype.trim().slice(0, 128)
        : undefined;
    const uploadedAt =
      typeof candidate.uploadedAt === 'number' && Number.isFinite(candidate.uploadedAt)
        ? candidate.uploadedAt
        : undefined;

    const canonicalPath = `/api/files/${segments.map(encodeURIComponent).join('/')}`;
    result.push({
      name,
      relativePath: normalizedRel,
      path: canonicalPath,
      size,
      ...(mimetype ? { mimetype } : {}),
      ...(uploadedAt !== undefined ? { uploadedAt } : {}),
    });
  }

  return result;
}

/**
 * Returns true when an attachment is a raster image eligible for inline thumbnail preview.
 * Excludes SVG to avoid inline scriptable content.
 */
export function isImageChatAttachment(att: Pick<ChatAttachment, 'name' | 'mimetype'>): boolean {
  if (canRequestGridThumbnail(att.name, false)) {
    return true;
  }
  const mime = (att.mimetype || '').toLowerCase();
  if (mime.startsWith('image/') && !mime.includes('svg')) {
    return true;
  }
  return false;
}

export interface ChatAttachmentPaths {
  thumbnailPath: string;
  rawPreviewPath: string;
  downloadPath: string;
}

/**
 * Builds canonical API paths for an inline chat attachment thumbnail, raw inline preview,
 * and direct download.
 */
export function buildChatAttachmentPaths(
  att: Pick<ChatAttachment, 'name' | 'relativePath' | 'path' | 'size' | 'uploadedAt'>,
  thumbnailWidth = 480
): ChatAttachmentPaths {
  const relPath = (att.relativePath || att.name || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const encodedRel = relPath
    .split('/')
    .filter(Boolean)
    .map(encodeURIComponent)
    .join('/');
  const downloadPath = encodedRel ? `/api/files/${encodedRel}` : att.path;
  const rawPreviewPath = encodedRel ? `/api/files-raw/${encodedRel}` : downloadPath.replace(/^\/api\/files\//, '/api/files-raw/');
  const thumbnailPath = buildGridThumbnailPath(relPath || att.name, att.uploadedAt, att.size, thumbnailWidth);
  return { thumbnailPath, rawPreviewPath, downloadPath };
}

/**
 * Computes the clamped pixel height for an auto-growing chat composer textarea,
 * capping visible height at `maxLines` before enabling internal vertical scrolling.
 */
export function computeComposerTextareaHeight(
  scrollHeight: number,
  lineHeight: number,
  verticalPadding: number,
  maxLines = MAX_CHAT_COMPOSER_LINES
): { height: number; shouldScroll: boolean } {
  const safeLineHeight = Number.isFinite(lineHeight) && lineHeight > 0 ? lineHeight : 20;
  const safePadding = Number.isFinite(verticalPadding) && verticalPadding >= 0 ? verticalPadding : 16;
  const minHeight = Math.ceil(safeLineHeight + safePadding);
  const maxHeight = Math.ceil(safeLineHeight * maxLines + safePadding);
  const measured = Number.isFinite(scrollHeight) && scrollHeight > 0 ? scrollHeight : minHeight;
  const clamped = Math.max(minHeight, Math.min(measured, maxHeight));
  return {
    height: clamped,
    shouldScroll: measured > maxHeight,
  };
}
