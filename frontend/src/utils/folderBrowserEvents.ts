export interface VaultChangedEventDetail {
  affectedFolders?: string[];
  fullRefresh?: boolean;
}

export interface FileDeletedEventDetail {
  filename?: string;
  filenames?: string[];
}

export interface FilesArrivedEventDetail {
  files?: Array<{
    name?: string;
    relativePath?: string;
    folder?: string | null;
  }>;
  sender?: string;
}

export function shouldRefreshFolderForVaultChanged(
  detail: VaultChangedEventDetail | null | undefined,
  folderName: string
): boolean {
  if (!detail) return true;
  if (detail.fullRefresh === true) return true;
  if (!Array.isArray(detail.affectedFolders)) return true;
  return detail.affectedFolders.includes(folderName);
}

export function shouldRefreshFolderForFileDeleted(
  detail: FileDeletedEventDetail | null | undefined,
  folderName: string
): boolean {
  const deletedNames = Array.isArray(detail?.filenames)
    ? detail.filenames
    : detail?.filename
      ? [detail.filename]
      : [];
  if (deletedNames.length === 0) return true;
  const prefix = `${folderName}/`;
  return deletedNames.some((raw) => {
    const normalized = String(raw).replace(/\\/g, '/').replace(/^\/+/, '');
    return normalized === folderName || normalized.startsWith(prefix);
  });
}

export function shouldRefreshFolderForFilesArrived(
  detail: FilesArrivedEventDetail | null | undefined,
  folderName: string
): boolean {
  const arrived = Array.isArray(detail?.files) ? detail.files : [];
  if (arrived.length === 0) return false;
  const prefix = `${folderName}/`;
  return arrived.some((entry) => {
    if (!entry) return false;
    if (entry.folder === folderName) return true;
    const raw = typeof entry.relativePath === 'string'
      ? entry.relativePath
      : typeof entry.name === 'string'
        ? entry.name
        : '';
    const normalized = raw.replace(/\\/g, '/').replace(/^\/+/, '');
    return normalized === folderName || normalized.startsWith(prefix);
  });
}
