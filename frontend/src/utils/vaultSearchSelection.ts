export interface NamedVaultItem {
  name: string;
}

export type VaultEmptyStateKind = 'none' | 'vault-empty' | 'no-matches';

/**
 * Normalizes a root Vault search query consistently so filtering,
 * inline clear visibility, live status announcements, and zero-match
 * recovery states never disagree on whitespace-only input.
 */
export function normalizeVaultSearchQuery(query: string): string {
  return query.trim();
}

/**
 * Intersects the selected filename set with the currently visible files.
 */
export function getVisibleSelectedFiles(
  selectedFiles: ReadonlySet<string>,
  visibleFiles: readonly NamedVaultItem[]
): Set<string> {
  const visibleSelected = new Set<string>();
  if (selectedFiles.size === 0 || visibleFiles.length === 0) {
    return visibleSelected;
  }
  for (let i = 0; i < visibleFiles.length; i += 1) {
    const name = visibleFiles[i].name;
    if (selectedFiles.has(name)) {
      visibleSelected.add(name);
    }
  }
  return visibleSelected;
}

/**
 * Prunes any offscreen or removed entries from selectedFiles.
 * Returns the original Set reference when all selected entries remain visible.
 */
export function pruneSelectedFilesToVisible(
  selectedFiles: Set<string>,
  visibleFiles: readonly NamedVaultItem[]
): Set<string> {
  if (selectedFiles.size === 0) {
    return selectedFiles;
  }
  const visibleSelected = getVisibleSelectedFiles(selectedFiles, visibleFiles);
  if (visibleSelected.size === selectedFiles.size) {
    return selectedFiles;
  }
  return visibleSelected;
}

/**
 * Returns true only when there is at least one visible file and
 * every visible file is currently selected.
 */
export function areAllVisibleFilesSelected(
  selectedFiles: ReadonlySet<string>,
  visibleFiles: readonly NamedVaultItem[]
): boolean {
  if (visibleFiles.length === 0 || selectedFiles.size < visibleFiles.length) {
    return false;
  }
  for (let i = 0; i < visibleFiles.length; i += 1) {
    if (!selectedFiles.has(visibleFiles[i].name)) {
      return false;
    }
  }
  return true;
}

/**
 * Toggles selection across the currently visible files only.
 * If every visible file is already selected, clears selection;
 * otherwise selects all visible files and drops any offscreen entries.
 */
export function computeToggleSelectAll(
  selectedFiles: ReadonlySet<string>,
  visibleFiles: readonly NamedVaultItem[]
): Set<string> {
  if (areAllVisibleFilesSelected(selectedFiles, visibleFiles)) {
    return new Set();
  }
  return new Set(visibleFiles.map((file) => file.name));
}

/**
 * Returns the currently visible items that are selected, preserving display order.
 */
export function getVisibleSelectedItems<T extends NamedVaultItem>(
  selectedFiles: ReadonlySet<string>,
  visibleFiles: readonly T[]
): T[] {
  if (selectedFiles.size === 0 || visibleFiles.length === 0) {
    return [];
  }
  return visibleFiles.filter((file) => selectedFiles.has(file.name));
}

/**
 * Returns the filenames to send to bulk-delete, strictly scoped to visible files.
 */
export function getBulkDeleteFilenames(
  selectedFiles: ReadonlySet<string>,
  visibleFiles: readonly NamedVaultItem[]
): string[] {
  return getVisibleSelectedItems(selectedFiles, visibleFiles).map((file) => file.name);
}

/**
 * Distinguishes a truly empty vault from a zero-match search/filter state.
 */
export function getVaultEmptyStateKind(
  allFilesCount: number,
  filteredFilesCount: number,
  searchQuery: string
): VaultEmptyStateKind {
  if (allFilesCount === 0) {
    return 'vault-empty';
  }
  if (filteredFilesCount === 0 && normalizeVaultSearchQuery(searchQuery).length > 0) {
    return 'no-matches';
  }
  if (filteredFilesCount === 0) {
    return 'no-matches';
  }
  return 'none';
}
