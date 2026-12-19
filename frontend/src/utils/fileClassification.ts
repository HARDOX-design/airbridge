export const IMAGE_EXTENSIONS = new Set([
  'jpg',
  'jpeg',
  'png',
  'gif',
  'webp',
  'heic',
  'svg',
]);

export const VIDEO_EXTENSIONS = new Set([
  'mp4',
  'mov',
  'mkv',
  'webm',
  'avi',
]);

export const AUDIO_EXTENSIONS = new Set([
  'mp3',
  'm4a',
  'wav',
  'flac',
  'aac',
]);

export const PACKAGE_EXTENSIONS = new Set(['apk']);

export type VaultFileKind = 'folder' | 'image' | 'video' | 'audio' | 'package' | 'file';
export type VaultFileCategory = 'folder' | 'media' | 'docs';

export interface VaultFileClassification {
  kind: VaultFileKind;
  label: string;
  type: VaultFileCategory;
}

/**
 * Classifies a vault entry into its display kind, uppercase badge label,
 * and vault filter category ('folder', 'media', or 'docs').
 */
export function classifyVaultFile(
  name: string,
  isDirectory?: boolean
): VaultFileClassification {
  if (isDirectory) {
    return { kind: 'folder', label: 'FOLDER', type: 'folder' };
  }
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  if (IMAGE_EXTENSIONS.has(ext)) {
    return { kind: 'image', label: ext.toUpperCase() || 'IMG', type: 'media' };
  }
  if (VIDEO_EXTENSIONS.has(ext)) {
    return { kind: 'video', label: ext.toUpperCase() || 'VID', type: 'media' };
  }
  if (AUDIO_EXTENSIONS.has(ext)) {
    return { kind: 'audio', label: ext.toUpperCase() || 'AUDIO', type: 'media' };
  }
  if (PACKAGE_EXTENSIONS.has(ext)) {
    return { kind: 'package', label: 'APK', type: 'docs' };
  }
  return { kind: 'file', label: ext.toUpperCase() || 'FILE', type: 'docs' };
}
