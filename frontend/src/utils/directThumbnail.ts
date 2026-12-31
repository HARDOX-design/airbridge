export const DIRECT_THUMBNAIL_MAX_DIM = 128;
export const DIRECT_THUMBNAIL_MAX_DATA_URL_BYTES = 12 * 1024;
export const DIRECT_THUMBNAIL_BATCH_BUDGET_BYTES = 256 * 1024;
export const DIRECT_THUMBNAIL_TIMEOUT_MS = 1500;

const ALLOWED_THUMBNAIL_PREFIX_RE = /^data:image\/(webp|jpeg|png);base64,/;
const BASE64_PAYLOAD_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const RASTER_IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|avif|heic|heif|ico)$/i;
const ENCODE_QUALITIES = [0.76, 0.56, 0.36] as const;

export interface GenerateDirectThumbnailOptions {
  maxDim?: number;
  maxBytes?: number;
  timeoutMs?: number;
}

export interface ThumbnailBatchBudgetOptions {
  maxItemBytes?: number;
  maxBatchBytes?: number;
}

export interface GenerateBatchThumbnailsOptions
  extends GenerateDirectThumbnailOptions,
    ThumbnailBatchBudgetOptions {}

/**
 * Validates that a thumbnail value is a base64-encoded raster data URL
 * (image/webp, image/jpeg, or image/png) within the per-file byte cap.
 * Rejects SVG, external URLs, non-base64 data URLs, and oversized strings.
 */
export function sanitizeThumbnailDataUrl(
  value: unknown,
  maxBytes: number = DIRECT_THUMBNAIL_MAX_DATA_URL_BYTES
): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxBytes) return undefined;
  const prefixMatch = ALLOWED_THUMBNAIL_PREFIX_RE.exec(trimmed);
  if (!prefixMatch) return undefined;
  const payload = trimmed.slice(prefixMatch[0].length);
  if (!payload || payload.length % 4 === 1) return undefined;
  if (!BASE64_PAYLOAD_RE.test(payload)) return undefined;
  return trimmed;
}

/**
 * Returns true for non-empty raster image files that are eligible for
 * sender-side thumbnail generation. Explicitly skips SVG and non-image files.
 */
export function isThumbnailCandidateFile(
  file: Pick<File, 'name' | 'type' | 'size'> | null | undefined
): boolean {
  if (!file || !(Number(file.size) > 0)) return false;
  const mime = String(file.type || '').trim().toLowerCase();
  const name = String(file.name || '').trim().toLowerCase();
  if (mime === 'image/svg+xml' || mime === 'image/svg' || name.endsWith('.svg')) {
    return false;
  }
  if (mime.startsWith('image/')) {
    return true;
  }
  if (!mime || mime === 'application/octet-stream') {
    return RASTER_IMAGE_EXT_RE.test(name);
  }
  return false;
}

/**
 * Computes aspect-ratio-preserving thumbnail dimensions clamped to maxDim
 * without upscaling smaller images.
 */
export function computeThumbnailDimensions(
  width: number,
  height: number,
  maxDim: number = DIRECT_THUMBNAIL_MAX_DIM
): { width: number; height: number } | null {
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    !Number.isFinite(maxDim) ||
    width <= 0 ||
    height <= 0 ||
    maxDim <= 0
  ) {
    return null;
  }
  const longest = Math.max(width, height);
  if (longest <= maxDim) {
    return { width: Math.max(1, Math.round(width)), height: Math.max(1, Math.round(height)) };
  }
  const scale = maxDim / longest;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/**
 * Sanitizes a list of thumbnails and stops attaching extra thumbnails once
 * the total batch byte budget is reached.
 */
export function applyThumbnailBatchBudget(
  thumbnails: readonly (string | undefined)[],
  options: ThumbnailBatchBudgetOptions = {}
): (string | undefined)[] {
  const maxItemBytes = options.maxItemBytes ?? DIRECT_THUMBNAIL_MAX_DATA_URL_BYTES;
  const maxBatchBytes = options.maxBatchBytes ?? DIRECT_THUMBNAIL_BATCH_BUDGET_BYTES;
  let usedBytes = 0;
  let budgetExhausted = false;

  return thumbnails.map((candidate) => {
    if (budgetExhausted) return undefined;
    const sanitized = sanitizeThumbnailDataUrl(candidate, maxItemBytes);
    if (!sanitized) return undefined;
    if (usedBytes + sanitized.length > maxBatchBytes) {
      budgetExhausted = true;
      return undefined;
    }
    usedBytes += sanitized.length;
    return sanitized;
  });
}

interface DecodedImageSource {
  source: CanvasImageSource;
  width: number;
  height: number;
  cleanup: () => void;
}

function decodeWithHtmlImage(file: File): Promise<DecodedImageSource> {
  return new Promise((resolve, reject) => {
    if (typeof Image === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
      reject(new Error('HTMLImageElement decoding unavailable'));
      return;
    }
    const objectUrl = URL.createObjectURL(file);
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => {
      const width = img.naturalWidth || img.width;
      const height = img.naturalHeight || img.height;
      if (width > 0 && height > 0) {
        resolve({
          source: img,
          width,
          height,
          cleanup: () => {
            URL.revokeObjectURL(objectUrl);
          },
        });
      } else {
        URL.revokeObjectURL(objectUrl);
        reject(new Error('Decoded image had empty dimensions'));
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error('Failed to decode image'));
    };
    img.src = objectUrl;
  });
}

async function decodeImageFile(file: File): Promise<DecodedImageSource> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file);
      if (bitmap.width > 0 && bitmap.height > 0) {
        return {
          source: bitmap,
          width: bitmap.width,
          height: bitmap.height,
          cleanup: () => {
            try {
              bitmap.close();
            } catch {
              // ignore close errors
            }
          },
        };
      }
      bitmap.close();
    } catch {
      // Fall back to HTMLImageElement decoding below.
    }
  }
  return decodeWithHtmlImage(file);
}

function decodeWithTimeout(file: File, timeoutMs: number): Promise<DecodedImageSource | null> {
  let settled = false;
  let timerId: ReturnType<typeof setTimeout> | null = null;

  return new Promise((resolve) => {
    const finish = (result: DecodedImageSource | null) => {
      if (settled) {
        result?.cleanup();
        return;
      }
      settled = true;
      if (timerId !== null) {
        clearTimeout(timerId);
        timerId = null;
      }
      resolve(result);
    };

    timerId = setTimeout(() => {
      finish(null);
    }, Math.max(50, timeoutMs));

    decodeImageFile(file)
      .then((decoded) => finish(decoded))
      .catch(() => finish(null));
  });
}

function encodeCanvasBounded(
  canvas: HTMLCanvasElement,
  maxBytes: number
): string | undefined {
  const mimeCandidates: readonly ('image/webp' | 'image/jpeg')[] = ['image/webp', 'image/jpeg'];
  for (const mime of mimeCandidates) {
    const expectedPrefix = `data:${mime};base64,`;
    for (const quality of ENCODE_QUALITIES) {
      let dataUrl = '';
      try {
        dataUrl = canvas.toDataURL(mime, quality);
      } catch {
        break;
      }
      if (!dataUrl.startsWith(expectedPrefix)) {
        // Browser does not support encoding this MIME type (e.g., WebP fell back to PNG).
        break;
      }
      const sanitized = sanitizeThumbnailDataUrl(dataUrl, maxBytes);
      if (sanitized) {
        return sanitized;
      }
    }
  }
  return undefined;
}

/**
 * Decodes a local raster image file, downscales it to at most 128px per side,
 * and encodes a bounded WebP or JPEG data URL under the per-file cap.
 */
export async function generateDirectThumbnail(
  file: File,
  options: GenerateDirectThumbnailOptions = {}
): Promise<string | undefined> {
  if (!isThumbnailCandidateFile(file)) return undefined;
  if (typeof document === 'undefined') return undefined;

  const maxDim = options.maxDim ?? DIRECT_THUMBNAIL_MAX_DIM;
  const maxBytes = options.maxBytes ?? DIRECT_THUMBNAIL_MAX_DATA_URL_BYTES;
  const timeoutMs = options.timeoutMs ?? DIRECT_THUMBNAIL_TIMEOUT_MS;

  const decoded = await decodeWithTimeout(file, timeoutMs);
  if (!decoded) return undefined;

  try {
    const dims = computeThumbnailDimensions(decoded.width, decoded.height, maxDim);
    if (!dims) return undefined;

    const canvas = document.createElement('canvas');
    canvas.width = dims.width;
    canvas.height = dims.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;

    ctx.drawImage(decoded.source, 0, 0, dims.width, dims.height);
    return encodeCanvasBounded(canvas, maxBytes);
  } catch {
    return undefined;
  } finally {
    decoded.cleanup();
  }
}

/**
 * Generates bounded thumbnails for a batch of files, stopping once the
 * total batch budget is reached so direct_signal frames stay well below
 * the 512 KiB WebSocket limit.
 */
export async function generateBatchThumbnails(
  files: readonly (File | undefined)[],
  options: GenerateBatchThumbnailsOptions = {}
): Promise<(string | undefined)[]> {
  const maxItemBytes = options.maxItemBytes ?? DIRECT_THUMBNAIL_MAX_DATA_URL_BYTES;
  const maxBatchBytes = options.maxBatchBytes ?? DIRECT_THUMBNAIL_BATCH_BUDGET_BYTES;
  const results: (string | undefined)[] = new Array(files.length).fill(undefined);
  let usedBytes = 0;

  for (let i = 0; i < files.length; i += 1) {
    const remaining = maxBatchBytes - usedBytes;
    if (remaining <= 0) break;

    const file = files[i];
    if (!file || !isThumbnailCandidateFile(file)) continue;

    const thumb = await generateDirectThumbnail(file, {
      maxDim: options.maxDim,
      maxBytes: Math.min(maxItemBytes, remaining),
      timeoutMs: options.timeoutMs,
    });
    if (!thumb) continue;

    if (usedBytes + thumb.length > maxBatchBytes) {
      break;
    }
    results[i] = thumb;
    usedBytes += thumb.length;
  }

  return results;
}
