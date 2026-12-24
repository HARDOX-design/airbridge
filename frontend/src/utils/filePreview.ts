const IMAGE_EXTS = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'avif']);
const VIDEO_EXTS = new Set(['mp4', 'mov', 'webm', 'm4v', 'ogv']);
const AUDIO_EXTS = new Set(['mp3', 'm4a', 'wav', 'flac', 'aac', 'ogg']);
const CODE_EXTS = new Set([
  'txt', 'md', 'json', 'js', 'ts', 'tsx', 'jsx', 'py', 'css', 'scss',
  'yml', 'yaml', 'csv', 'log', 'sh', 'sql', 'env', 'ini', 'toml', 'rs', 'go', 'java', 'cpp', 'c', 'h',
]);
const PDF_EXTS = new Set(['pdf']);

export type PreviewKind = 'image' | 'video' | 'audio' | 'code' | 'pdf' | 'unknown';

export function isPreviewableFile(name: string, isDirectory?: boolean): boolean {
  if (isDirectory) return false;
  const ext = name.split('.').pop()?.toLowerCase() || '';
  return (
    IMAGE_EXTS.has(ext) ||
    VIDEO_EXTS.has(ext) ||
    AUDIO_EXTS.has(ext) ||
    CODE_EXTS.has(ext) ||
    PDF_EXTS.has(ext)
  );
}

export const PREVIEW_MAX_BYTES = 262144;
export const PREVIEW_MAX_CHARS = 250000;
export const PREVIEW_TRUNCATED_SUFFIX = '\n\n... [Preview truncated at 250 KB]';

export interface FetchBoundedTextPreviewOptions {
  headers?: Record<string, string>;
  credentials?: RequestCredentials;
  signal?: AbortSignal;
  expectedFileSize?: number;
  includeRangeHeader?: boolean;
  fetchImpl?: typeof fetch;
}

export function isEmptyFileRangeResponse(status: number, contentRange: string | null): boolean {
  return status === 416 && /^bytes\s+\*\/0$/i.test((contentRange || '').trim());
}

export function decodeBoundedTextPreview(
  buffer: ArrayBuffer,
  status: number,
  contentRange: string | null,
  expectedFileSize?: number
): string {
  const bytes = new Uint8Array(buffer);
  let isPartialRange = false;

  if (status === 206) {
    const match = (contentRange || '').trim().match(/^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i);
    if (match && match[3] !== '*') {
      const rangeEnd = Number(match[2]);
      const totalSize = Number(match[3]);
      isPartialRange = rangeEnd + 1 < totalSize;
    } else if (typeof expectedFileSize === 'number' && expectedFileSize > bytes.byteLength) {
      isPartialRange = true;
    }
  }

  const decoder = new TextDecoder('utf-8');
  const decoded = isPartialRange
    ? decoder.decode(bytes, { stream: true })
    : decoder.decode(bytes);

  const wasTruncated = isPartialRange || decoded.length > PREVIEW_MAX_CHARS;
  const clipped = decoded.length > PREVIEW_MAX_CHARS ? decoded.slice(0, PREVIEW_MAX_CHARS) : decoded;
  return wasTruncated ? clipped + PREVIEW_TRUNCATED_SUFFIX : clipped;
}

export async function fetchBoundedTextPreview(
  url: string,
  options: FetchBoundedTextPreviewOptions = {}
): Promise<string> {
  const fetchFn = options.fetchImpl ?? fetch;
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.includeRangeHeader ?? true) {
    headers.Range = `bytes=0-${PREVIEW_MAX_BYTES - 1}`;
  }

  const init: RequestInit = {
    headers,
    signal: options.signal,
  };
  if (options.credentials !== undefined) {
    init.credentials = options.credentials;
  }

  const res = await fetchFn(url, init);
  const contentRange = res.headers.get('content-range');
  if (isEmptyFileRangeResponse(res.status, contentRange)) {
    return '';
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  const buffer = await res.arrayBuffer();
  return decodeBoundedTextPreview(buffer, res.status, contentRange, options.expectedFileSize);
}

export function getPreviewKind(name: string): PreviewKind {
  const ext = name.split('.').pop()?.toLowerCase() || '';
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (VIDEO_EXTS.has(ext)) return 'video';
  if (AUDIO_EXTS.has(ext)) return 'audio';
  if (PDF_EXTS.has(ext)) return 'pdf';
  if (CODE_EXTS.has(ext)) return 'code';
  return 'unknown';
}
