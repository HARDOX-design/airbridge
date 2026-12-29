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
export type VaultFilterCategory = 'all' | 'folders' | 'media' | 'docs';

export interface VaultFileClassification {
  kind: VaultFileKind;
  label: string;
  type: VaultFileCategory;
}

export interface VaultFileEntry {
  name: string;
  isDirectory?: boolean;
}

export interface IndexedVaultFile<T extends VaultFileEntry = VaultFileEntry> {
  file: T;
  classification: VaultFileClassification;
  nameLower: string;
}

export interface VaultFileIndex<T extends VaultFileEntry = VaultFileEntry> {
  entries: IndexedVaultFile<T>[];
  folderCount: number;
  mediaCount: number;
  docCount: number;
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

/**
 * Classifies all vault files in a single pass, returning cached classifications,
 * pre-lowercased names for search, and category totals.
 */
export function indexVaultFiles<T extends VaultFileEntry>(
  files: readonly T[]
): VaultFileIndex<T> {
  const entries: IndexedVaultFile<T>[] = new Array(files.length);
  let folderCount = 0;
  let mediaCount = 0;
  let docCount = 0;

  for (let i = 0; i < files.length; i += 1) {
    const file = files[i];
    const classification = classifyVaultFile(file.name, file.isDirectory);
    if (classification.type === 'folder') {
      folderCount += 1;
    } else if (classification.type === 'media') {
      mediaCount += 1;
    } else {
      docCount += 1;
    }
    entries[i] = {
      file,
      classification,
      nameLower: file.name.toLowerCase(),
    };
  }

  return {
    entries,
    folderCount,
    mediaCount,
    docCount,
  };
}

/**
 * Filters pre-indexed vault entries by category and case-insensitive search query
 * without re-running file classification or lowercasing filenames.
 */
export function filterIndexedVaultFiles<
  E extends IndexedVaultFile<VaultFileEntry>,
>(
  entries: readonly E[],
  activeCategory: VaultFilterCategory,
  searchQuery: string
): readonly E[] {
  const expectedType: VaultFileCategory | null =
    activeCategory === 'folders'
      ? 'folder'
      : activeCategory === 'media'
        ? 'media'
        : activeCategory === 'docs'
          ? 'docs'
          : null;
  const trimmedQuery = searchQuery.trim();
  const hasSearch = trimmedQuery.length > 0;
  const normalizedQuery = hasSearch ? trimmedQuery.toLowerCase() : '';

  if (expectedType === null && !hasSearch) {
    return entries;
  }

  const filtered: E[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (expectedType !== null && entry.classification.type !== expectedType) {
      continue;
    }
    if (hasSearch && !entry.nameLower.includes(normalizedQuery)) {
      continue;
    }
    filtered.push(entry);
  }
  return filtered;
}
