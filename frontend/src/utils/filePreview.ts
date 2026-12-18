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

export function getPreviewKind(name: string): PreviewKind {
  const ext = name.split('.').pop()?.toLowerCase() || '';
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (VIDEO_EXTS.has(ext)) return 'video';
  if (AUDIO_EXTS.has(ext)) return 'audio';
  if (PDF_EXTS.has(ext)) return 'pdf';
  if (CODE_EXTS.has(ext)) return 'code';
  return 'unknown';
}
