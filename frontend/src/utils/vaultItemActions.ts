import { formatByteCount, formatSecondsCompact } from './formatDuration.ts';

export type VaultItemActionLayout = 'list' | 'grid' | 'folder';

export type VaultDecryptStage = 'idle' | 'downloading' | 'decrypting';

export interface VaultDownloadProgressState {
  status: string;
  percent: number;
  speedMBs?: number;
  elapsedSecs?: number;
}

export interface VaultDecryptProgressState {
  loaded: number;
  total: number;
  percent: number | null;
}

export interface VaultDownloadLabelOptions {
  layout: VaultItemActionLayout;
  isDirectory: boolean;
  isDownloading: boolean;
  activeDownload?: VaultDownloadProgressState | null;
  idleSaveLabel: string;
  idleZipLabel?: string;
  queuedLabel: string;
}

export interface VaultDecryptLabelOptions {
  layout: VaultItemActionLayout;
  isDecrypting: boolean;
  decryptStage?: VaultDecryptStage;
  decryptProgress?: VaultDecryptProgressState | null;
  idleLabel: string;
}

export interface VaultInteractiveSurfaceOptions {
  name: string;
  isDirectory: boolean;
  canPreview: boolean;
  onOpenFolder?: () => void;
  onPreview?: () => void;
  openFolderLabel?: string;
  previewLabel?: string;
}

export interface VaultInteractiveSurfaceProps {
  onClick?: () => void;
  'aria-label'?: string;
}

/**
 * Normalizes a vault item relative path for share-link lookup using linear-time
 * slash trimming (avoiding trailing regex quantifiers).
 */
export function normalizeVaultShareRelPath(relPath: string): string {
  const normalized = relPath.replace(/\\/g, '/').replace(/\/+/g, '/');
  let start = 0;
  let end = normalized.length;
  while (start < end && normalized.charCodeAt(start) === 47) {
    start += 1;
  }
  while (end > start && normalized.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return normalized.slice(start, end);
}

/**
 * Returns true when `activeLinkPaths` contains an active share link matching `relPath`.
 */
export function hasActiveShareLink(
  activeLinkPaths: ReadonlySet<string> | null | undefined,
  relPath: string
): boolean {
  if (!activeLinkPaths || activeLinkPaths.size === 0) return false;
  const normalized = normalizeVaultShareRelPath(relPath);
  if (!normalized) return false;
  return activeLinkPaths.has(normalized);
}

/**
 * Formats the Download / ZIP / Save button label across list, grid, and folder views.
 */
export function formatDownloadButtonLabel({
  layout,
  isDirectory,
  isDownloading,
  activeDownload,
  idleSaveLabel,
  idleZipLabel = 'ZIP',
  queuedLabel,
}: VaultDownloadLabelOptions): string {
  if (isDownloading && activeDownload && activeDownload.status === 'active') {
    const pct = `${Math.round(activeDownload.percent)}%`;
    if (layout === 'folder') {
      return pct;
    }
    const speedSuffix = activeDownload.speedMBs ? ` · ${activeDownload.speedMBs} MB/s` : '';
    const elapsedSuffix =
      activeDownload.elapsedSecs !== undefined
        ? ` · ${formatSecondsCompact(activeDownload.elapsedSecs)}`
        : '';
    return `${pct}${speedSuffix}${elapsedSuffix}`;
  }
  if (isDownloading) {
    return queuedLabel;
  }
  return isDirectory ? idleZipLabel : idleSaveLabel;
}

/**
 * Formats the Decrypt & Save / Decrypt & Download button label across list, grid, and folder views.
 */
export function formatDecryptButtonLabel({
  layout,
  isDecrypting,
  decryptStage = 'idle',
  decryptProgress,
  idleLabel,
}: VaultDecryptLabelOptions): string {
  if (!isDecrypting) {
    return idleLabel;
  }
  if (decryptStage === 'decrypting') {
    return layout === 'grid' ? 'Decrypting...' : 'Decrypting file...';
  }
  if (layout === 'grid') {
    return decryptProgress && decryptProgress.percent !== null
      ? `${decryptProgress.percent}%`
      : 'Downloading...';
  }
  if (decryptProgress && decryptProgress.percent !== null) {
    return `Downloading ${decryptProgress.percent}% · ${formatByteCount(decryptProgress.loaded)} / ${formatByteCount(decryptProgress.total)}`;
  }
  return `Downloading ${formatByteCount(decryptProgress?.loaded || 0)}`;
}

/**
 * Computes the CSS width string for an inline decrypt progress bar.
 */
export function getDecryptProgressBarWidth(
  decryptStage: VaultDecryptStage = 'idle',
  decryptProgress?: VaultDecryptProgressState | null
): string {
  if (decryptStage === 'decrypting') {
    return '100%';
  }
  const rawPercent = decryptProgress?.percent ?? 15;
  const clamped = Math.min(100, Math.max(0, rawPercent));
  return `${clamped}%`;
}

/**
 * Builds interactive click and accessible label props for vault item `InteractiveSurface` wrappers.
 */
export function buildVaultItemInteractiveSurfaceProps({
  name,
  isDirectory,
  canPreview,
  onOpenFolder,
  onPreview,
  openFolderLabel,
  previewLabel,
}: VaultInteractiveSurfaceOptions): VaultInteractiveSurfaceProps {
  if (isDirectory && onOpenFolder) {
    return {
      onClick: onOpenFolder,
      'aria-label': openFolderLabel ?? `Open folder ${name}`,
    };
  }
  if (!isDirectory && canPreview && onPreview) {
    return {
      onClick: onPreview,
      'aria-label': previewLabel ?? `Preview ${name}`,
    };
  }
  return {};
}
