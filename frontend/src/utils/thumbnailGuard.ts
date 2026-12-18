export const GRID_THUMBNAIL_WIDTH = 300;
export const GRID_THUMBNAIL_HEIGHT = 224;
export const MAX_RAW_THUMBNAIL_FALLBACK_BYTES = 256 * 1024;

const GRID_RASTER_IMAGE_EXTS = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'heic']);

function getFileExtension(name: string): string {
  const dotIdx = name.lastIndexOf('.');
  if (dotIdx < 0 || dotIdx === name.length - 1) return '';
  return name.slice(dotIdx + 1).toLowerCase();
}

/**
 * Returns true for raster image files that should attempt to load a Grid View thumbnail.
 * Excludes directories and .svg (which is in server UNSAFE_INLINE_EXTS).
 */
export function canRequestGridThumbnail(name: string, isDirectory?: boolean): boolean {
  if (isDirectory) return false;
  return GRID_RASTER_IMAGE_EXTS.has(getFileExtension(name));
}

/**
 * Returns true when a raster image is small enough (<= 256 KB) to fall back to the raw
 * file URL if /api/thumbnails/* returns 404/204. Excludes .svg and large files.
 */
export function canFallbackToRawThumbnail(
  name: string,
  size: number | undefined,
  isDirectory?: boolean
): boolean {
  if (!canRequestGridThumbnail(name, isDirectory)) return false;
  return typeof size === 'number' && Number.isFinite(size) && size > 0 && size <= MAX_RAW_THUMBNAIL_FALLBACK_BYTES;
}

export function buildGridThumbnailPath(
  name: string,
  modifiedAt?: number,
  size?: number,
  width: number = GRID_THUMBNAIL_WIDTH
): string {
  const version = modifiedAt ?? size ?? 0;
  return `/api/thumbnails/${encodeURIComponent(name)}?w=${width}&v=${encodeURIComponent(String(version))}`;
}

export function getGridImageKey(name: string, modifiedAt?: number, size?: number): string {
  return `${name}:${modifiedAt ?? size ?? 0}`;
}
