import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Check,
  Download,
  Eye,
  FolderOpen,
  Link2,
  Loader2,
  Lock,
  MoreVertical,
  Search,
  SquarePen,
  X,
} from 'lucide-react';
import type { VaultFileItem } from '../hooks/useVaultFiles';
import type { TransferTimingRecord } from './FileTransfer';
import type { ShareLinkTarget } from './ShareLinkModal';
import { normalizeShareRelPath } from '../hooks/useShareLinks';
import { M3DocumentIcon, M3FolderIcon } from './M3Icons';
import { InteractiveSurface } from './InteractiveSurface';
import { isPreviewableFile } from '../utils/filePreview';
import { getAuthHeaders } from '../utils/device';
import { isEncryptedPayloadFilename } from '../utils/e2ee';
import type { TransferJob } from '../utils/transferManager';
import { formatByteCount, formatDurationMs } from '../utils/formatDuration';
import { serverUrl } from '../utils/serverUrl';
import {
  shouldRefreshFolderForFileDeleted,
  shouldRefreshFolderForFilesArrived,
  shouldRefreshFolderForVaultChanged,
  type FileDeletedEventDetail,
  type FilesArrivedEventDetail,
  type VaultChangedEventDetail,
} from '../utils/folderBrowserEvents';

export interface OpenedFolderState {
  name: string;
  archivePath: string;
  totalBytes: number;
  files: VaultFileItem[];
}

function getFileTypeLabel(name: string): string {
  const ext = name.split('.').pop()?.toLowerCase();
  if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'heic', 'svg'].includes(ext || '')) {
    return ext?.toUpperCase() || 'IMG';
  }
  if (['mp4', 'mov', 'mkv', 'webm', 'avi'].includes(ext || '')) {
    return ext?.toUpperCase() || 'VID';
  }
  if (['mp3', 'm4a', 'wav', 'flac', 'aac'].includes(ext || '')) {
    return ext?.toUpperCase() || 'AUDIO';
  }
  if (ext === 'apk') {
    return 'APK';
  }
  return ext?.toUpperCase() || 'FILE';
}

interface FolderBrowserProps {
  folder: OpenedFolderState;
  getActiveDownload: (trackingKey: string) => TransferJob | undefined;
  localDownloadTimings: Record<string, TransferTimingRecord>;
  onBack: () => void;
  onUpdateFolder: (updater: (prev: OpenedFolderState | null) => OpenedFolderState | null) => void;
  onDownload: (url: string, filename: string, fileSize?: number, trackingKey?: string) => void;
  onPreviewFile: (file: VaultFileItem) => void;
  onDecryptFile: (target: { path: string; name: string; size?: number }) => void;
  onShareFile?: (target: ShareLinkTarget) => void;
  activeLinkPaths?: Set<string>;
  showToast?: (msg: string) => void;
  onRefreshVault?: () => void;
}

const MANIFEST_REFRESH_DEBOUNCE_MS = 250;
const SEARCH_ANNOUNCE_DEBOUNCE_MS = 300;

export const FolderBrowser: React.FC<FolderBrowserProps> = ({
  folder,
  getActiveDownload,
  localDownloadTimings,
  onBack,
  onUpdateFolder,
  onDownload,
  onPreviewFile,
  onDecryptFile,
  onShareFile,
  activeLinkPaths,
  showToast,
  onRefreshVault,
}) => {
  const [folderSearchQuery, setFolderSearchQuery] = useState('');
  const [openEncryptedMenuKey, setOpenEncryptedMenuKey] = useState<string | null>(null);
  const [renamingEntry, setRenamingEntry] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [isRenaming, setIsRenaming] = useState(false);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const [searchStatusMessage, setSearchStatusMessage] = useState('');
  const hasSearchedRef = useRef(false);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!openEncryptedMenuKey) return;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest('[data-folder-encrypted-menu]')) return;
      setOpenEncryptedMenuKey(null);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpenEncryptedMenuKey(null);
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [openEncryptedMenuKey]);

  const onBackRef = useRef(onBack);
  const onUpdateFolderRef = useRef(onUpdateFolder);
  useEffect(() => {
    onBackRef.current = onBack;
    onUpdateFolderRef.current = onUpdateFolder;
  }, [onBack, onUpdateFolder]);

  useEffect(() => {
    const targetFolderName = folder.name;
    let isDisposed = false;

    const refreshManifest = async () => {
      if (isDisposed) return;
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
      const controller = new AbortController();
      abortControllerRef.current = controller;

      try {
        const res = await fetch(serverUrl(`/api/folder-manifest/${encodeURIComponent(targetFolderName)}`), {
          headers: getAuthHeaders({ Accept: 'application/json' }),
          signal: controller.signal,
        });
        if (isDisposed || controller.signal.aborted) return;
        if (res.status === 404) {
          onBackRef.current();
          return;
        }
        if (!res.ok) return;

        const data = (await res.json()) as {
          folderName?: string;
          totalBytes?: number;
          files?: Array<{ relativePath: string; size: number; url: string }>;
        };
        if (isDisposed || controller.signal.aborted) return;

        const mappedFiles: VaultFileItem[] = (Array.isArray(data.files) ? data.files : []).map((entry) => ({
          name: entry.relativePath,
          size: entry.size,
          path: entry.url,
          isDirectory: false,
        }));

        onUpdateFolderRef.current((prev) => {
          if (!prev || prev.name !== targetFolderName) return prev;
          return {
            ...prev,
            name: data.folderName || prev.name,
            totalBytes: Number.isFinite(Number(data.totalBytes)) ? Number(data.totalBytes) : 0,
            files: mappedFiles,
          };
        });
      } catch (err: unknown) {
        if (err && typeof err === 'object' && 'name' in err && (err as { name?: string }).name === 'AbortError') {
          return;
        }
      } finally {
        if (abortControllerRef.current === controller) {
          abortControllerRef.current = null;
        }
      }
    };

    const scheduleManifestRefresh = () => {
      if (isDisposed) return;
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
      }
      debounceTimerRef.current = setTimeout(() => {
        debounceTimerRef.current = null;
        void refreshManifest();
      }, MANIFEST_REFRESH_DEBOUNCE_MS);
    };

    const handleVaultChanged = (ev: Event) => {
      const detail = (ev as CustomEvent<VaultChangedEventDetail>).detail;
      if (shouldRefreshFolderForVaultChanged(detail, targetFolderName)) {
        scheduleManifestRefresh();
      }
    };

    const handleFileDeleted = (ev: Event) => {
      const detail = (ev as CustomEvent<FileDeletedEventDetail>).detail;
      if (shouldRefreshFolderForFileDeleted(detail, targetFolderName)) {
        scheduleManifestRefresh();
      }
    };

    const handleFilesArrived = (ev: Event) => {
      const detail = (ev as CustomEvent<FilesArrivedEventDetail>).detail;
      if (shouldRefreshFolderForFilesArrived(detail, targetFolderName)) {
        scheduleManifestRefresh();
      }
    };

    window.addEventListener('airbridge_vault_changed', handleVaultChanged);
    window.addEventListener('airbridge_file_deleted', handleFileDeleted);
    window.addEventListener('airbridge_files_arrived', handleFilesArrived);

    return () => {
      isDisposed = true;
      window.removeEventListener('airbridge_vault_changed', handleVaultChanged);
      window.removeEventListener('airbridge_file_deleted', handleFileDeleted);
      window.removeEventListener('airbridge_files_arrived', handleFilesArrived);
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
        abortControllerRef.current = null;
      }
    };
  }, [folder.name]);

  const trimmedQuery = folderSearchQuery.trim();
  const filteredEntries = useMemo(() => {
    if (!trimmedQuery) return folder.files;
    const needle = trimmedQuery.toLowerCase();
    return folder.files.filter((f) => f.name.toLowerCase().includes(needle));
  }, [folder.files, trimmedQuery]);

  useEffect(() => {
    if (!trimmedQuery) {
      if (!hasSearchedRef.current) return;
      const timer = window.setTimeout(() => {
        hasSearchedRef.current = false;
        setSearchStatusMessage(
          `Search cleared. Showing all ${folder.files.length} ${folder.files.length === 1 ? 'file' : 'files'} in ${folder.name}`
        );
      }, SEARCH_ANNOUNCE_DEBOUNCE_MS);
      return () => window.clearTimeout(timer);
    }

    hasSearchedRef.current = true;
    const timer = window.setTimeout(() => {
      if (filteredEntries.length === 0) {
        setSearchStatusMessage(`No matching files in ${folder.name} for "${trimmedQuery}"`);
      } else {
        setSearchStatusMessage(
          `${filteredEntries.length} matching ${filteredEntries.length === 1 ? 'file' : 'files'} in ${folder.name}`
        );
      }
    }, SEARCH_ANNOUNCE_DEBOUNCE_MS);

    return () => window.clearTimeout(timer);
  }, [trimmedQuery, filteredEntries.length, folder.files.length, folder.name]);

  const isZipDownloading = Boolean(getActiveDownload(`${folder.name}.zip`));

  const startEntryRename = (entryRelName: string) => {
    const leaf = entryRelName.split('/').pop() || entryRelName;
    setRenamingEntry(entryRelName);
    setRenameValue(leaf);
    setTimeout(() => {
      const input = renameInputRef.current;
      if (!input) return;
      input.focus();
      const dotIdx = leaf.lastIndexOf('.');
      if (dotIdx > 0) {
        input.setSelectionRange(0, dotIdx);
      } else {
        input.select();
      }
    }, 0);
  };

  const cancelEntryRename = () => {
    setRenamingEntry(null);
    setRenameValue('');
  };

  const submitEntryRename = async (entryRelName: string) => {
    const leaf = entryRelName.split('/').pop() || entryRelName;
    const trimmed = renameValue.trim();
    if (!trimmed || trimmed === leaf) {
      cancelEntryRename();
      return;
    }
    const fullRelPath = `${folder.name}/${entryRelName}`.replace(/\/+/g, '/');
    setIsRenaming(true);
    try {
      const res = await fetch(serverUrl('/api/files/rename'), {
        method: 'POST',
        headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ path: fullRelPath, newName: trimmed }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        const updatedLeaf = typeof data.newName === 'string' ? data.newName : trimmed;
        const parentPrefix = entryRelName.includes('/')
          ? entryRelName.slice(0, entryRelName.lastIndexOf('/') + 1)
          : '';
        const updatedEntryRelName = `${parentPrefix}${updatedLeaf}`;
        const updatedUrlPath = `/api/download/${`${folder.name}/${updatedEntryRelName}`
          .split('/')
          .filter(Boolean)
          .map((seg) => encodeURIComponent(seg))
          .join('/')}`;
        cancelEntryRename();
        onUpdateFolder((prev) => {
          if (!prev || prev.name !== folder.name) return prev;
          return {
            ...prev,
            files: prev.files.map((item) =>
              item.name === entryRelName
                ? { ...item, name: updatedEntryRelName, path: updatedUrlPath }
                : item
            ),
          };
        });
        showToast?.(`Renamed to ${updatedLeaf}`);
        onRefreshVault?.();
      } else {
        showToast?.(data.error || 'Failed to rename file');
      }
    } catch {
      showToast?.('Failed to rename file');
    } finally {
      setIsRenaming(false);
    }
  };

  return (
    <div className="space-y-3" data-testid="folder-browser">
      <div
        className="p-3 rounded-xl flex flex-wrap items-center justify-between gap-2"
        style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
      >
        <div className="flex items-center gap-2 min-w-0">
          <button
            type="button"
            onClick={onBack}
            className="ab-btn ab-btn-ghost h-8 px-2.5 text-xs shrink-0"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>Back</span>
          </button>
          <M3FolderIcon className="w-4 h-4 text-amber-500 shrink-0" />
          <div className="min-w-0">
            <p className="font-display text-xs sm:text-sm font-bold truncate" style={{ color: 'var(--text-primary)' }}>
              {folder.name}
            </p>
            <p className="text-[11px] font-mono tabular-nums" style={{ color: 'var(--text-tertiary)' }}>
              {folder.files.length} {folder.files.length === 1 ? 'file' : 'files'} · {formatByteCount(folder.totalBytes)}
              {trimmedQuery ? ` · ${filteredEntries.length} shown` : ''}
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={() => onDownload(folder.archivePath, `${folder.name}.zip`, folder.totalBytes)}
          disabled={isZipDownloading || folder.files.length === 0}
          className="ab-btn ab-btn-primary h-8 px-3 text-xs shrink-0 disabled:opacity-50"
        >
          {isZipDownloading ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
          ) : (
            <Download className="w-3.5 h-3.5" />
          )}
          <span>Download Folder ZIP</span>
        </button>
      </div>

      {folder.files.length > 0 && (
        <div className="relative w-full sm:w-72">
          <Search
            className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5"
            style={{ color: 'var(--text-tertiary)' }}
          />
          <input
            type="text"
            placeholder={`Search inside ${folder.name}...`}
            aria-label={`Search files in ${folder.name}`}
            value={folderSearchQuery}
            onChange={(e) => setFolderSearchQuery(e.target.value)}
            className="ab-input pl-9 pr-9 h-9 text-xs w-full"
          />
          {folderSearchQuery && (
            <button
              type="button"
              onClick={() => setFolderSearchQuery('')}
              className="absolute right-1 top-1/2 -translate-y-1/2 w-7 h-7 min-w-6 min-h-6 rounded-md flex items-center justify-center"
              style={{ color: 'var(--text-tertiary)' }}
              aria-label="Clear folder search"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
          <span
            role="status"
            aria-live="polite"
            aria-atomic="true"
            className="sr-only"
            data-testid="folder-search-status"
          >
            {searchStatusMessage}
          </span>
        </div>
      )}

      {folder.files.length === 0 ? (
        <div
          className="py-10 px-4 text-center rounded-2xl flex flex-col items-center gap-2"
          style={{ background: 'var(--surface)', border: '1px solid var(--border)' }}
        >
          <div
            className="w-10 h-10 rounded-xl flex items-center justify-center mb-1"
            style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
          >
            <FolderOpen className="w-5 h-5" style={{ color: 'var(--text-tertiary)' }} />
          </div>
          <p className="text-sm font-medium" style={{ color: 'var(--text-secondary)' }}>
            This folder is empty
          </p>
          <p className="text-xs max-w-sm" style={{ color: 'var(--text-tertiary)' }}>
            No files are currently inside {folder.name}. New files added to this folder will appear automatically.
          </p>
          <button
            type="button"
            onClick={onBack}
            className="ab-btn ab-btn-ghost h-8 px-3 text-xs mt-2"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>Back to vault</span>
          </button>
        </div>
      ) : filteredEntries.length === 0 ? (
        <div
          className="py-10 px-4 text-center rounded-2xl flex flex-col items-center gap-2"
          style={{ background: 'var(--surface)', border: '1px solid var(--border)' }}
        >
          <div
            className="w-10 h-10 rounded-xl flex items-center justify-center mb-1"
            style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
          >
            <Search className="w-5 h-5" style={{ color: 'var(--text-tertiary)' }} />
          </div>
          <p className="text-sm font-medium" style={{ color: 'var(--text-secondary)' }}>
            No matching files
          </p>
          <p className="text-xs max-w-sm" style={{ color: 'var(--text-tertiary)' }}>
            No files in {folder.name} match &ldquo;{trimmedQuery}&rdquo;.
          </p>
          <button
            type="button"
            onClick={() => setFolderSearchQuery('')}
            className="ab-btn ab-btn-ghost h-8 px-3 text-xs mt-2"
          >
            <X className="w-3.5 h-3.5" />
            <span>Clear search</span>
          </button>
        </div>
      ) : (
        <div
          className="rounded-2xl divide-y"
          style={{ border: '1px solid var(--border)', borderColor: 'var(--border)' }}
        >
          {filteredEntries.map((entry) => {
            const leafName = entry.name.split('/').pop() || entry.name;
            const isEncrypted = isEncryptedPayloadFilename(leafName);
            const trackingKey = `${folder.name}/${entry.name}`;
            const canPreview = isPreviewableFile(leafName, false);
            const typeLabel = getFileTypeLabel(leafName);
            const activeEntryDownload = getActiveDownload(trackingKey);
            const isEntryDownloading = Boolean(activeEntryDownload);
            const isEditingThis = renamingEntry === entry.name;
            const parentPrefix = entry.name.includes('/')
              ? entry.name.slice(0, entry.name.lastIndexOf('/') + 1)
              : '';
            const timing = localDownloadTimings[trackingKey];
            const isMenuOpen = openEncryptedMenuKey === entry.name;

            return (
              <div
                key={entry.name}
                className="px-3 sm:px-4 py-2.5 flex items-center justify-between gap-2 transition-colors first:rounded-t-2xl last:rounded-b-2xl"
                style={{ background: 'var(--surface)', borderColor: 'var(--border)' }}
              >
                {isEditingThis ? (
                  <div className="flex items-center gap-2.5 min-w-0 flex-1">
                    <div
                      className="w-8 h-8 rounded-lg flex items-center justify-center shrink-0"
                      style={{
                        background: isEncrypted ? 'rgba(16, 185, 129, 0.12)' : 'var(--surface-alt)',
                        border: `1px solid ${isEncrypted ? 'rgba(16, 185, 129, 0.25)' : 'var(--border)'}`,
                      }}
                    >
                      {isEncrypted ? (
                        <Lock className="w-4 h-4" style={{ color: 'var(--success)' }} />
                      ) : (
                        <M3DocumentIcon className="w-4 h-4" style={{ color: 'var(--accent)' }} />
                      )}
                    </div>
                    <div className="min-w-0 flex-1 space-y-1">
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          void submitEntryRename(entry.name);
                        }}
                        className="flex items-center gap-1.5 min-w-0"
                      >
                        {parentPrefix && (
                          <span className="text-xs font-mono shrink-0" style={{ color: 'var(--text-tertiary)' }}>
                            {parentPrefix}
                          </span>
                        )}
                        <input
                          ref={renameInputRef}
                          type="text"
                          value={renameValue}
                          onChange={(e) => setRenameValue(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Escape') {
                              e.preventDefault();
                              cancelEntryRename();
                            }
                          }}
                          disabled={isRenaming}
                          aria-label={`Rename ${leafName}`}
                          data-testid="folder-inline-rename-input"
                          className="h-8 px-2.5 rounded-lg text-xs sm:text-sm font-medium outline-none w-full max-w-md"
                          style={{
                            background: 'var(--surface-alt)',
                            color: 'var(--text-primary)',
                            border: '1.5px solid var(--accent)',
                            boxShadow: '0 0 0 3px var(--accent-soft)',
                          }}
                        />
                        <button
                          type="submit"
                          disabled={isRenaming}
                          data-testid="folder-inline-rename-save"
                          className="w-7 h-7 rounded-lg flex items-center justify-center shrink-0 transition-opacity disabled:opacity-50"
                          style={{ background: 'var(--accent)', color: '#ffffff' }}
                          title="Save name"
                          aria-label="Save name"
                        >
                          {isRenaming ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
                        </button>
                        <button
                          type="button"
                          onClick={cancelEntryRename}
                          disabled={isRenaming}
                          data-testid="folder-inline-rename-cancel"
                          className="w-7 h-7 rounded-lg flex items-center justify-center shrink-0 transition-colors"
                          style={{
                            background: 'var(--surface-alt)',
                            border: '1px solid var(--border)',
                            color: 'var(--text-secondary)',
                          }}
                          title="Cancel rename"
                          aria-label="Cancel rename"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </form>
                      <span className="flex items-center gap-1.5 text-[11px] font-mono tabular-nums truncate" style={{ color: 'var(--text-tertiary)' }}>
                        <span>{isEncrypted ? 'Encrypted' : typeLabel}</span>
                        <span>·</span>
                        <span>{formatByteCount(entry.size)}</span>
                      </span>
                    </div>
                  </div>
                ) : (
                  <InteractiveSurface
                    onClick={canPreview ? () => onPreviewFile({ ...entry, name: leafName }) : undefined}
                    aria-label={canPreview ? `Preview ${leafName}` : undefined}
                    className="flex items-center gap-2.5 min-w-0 flex-1 rounded-lg"
                  >
                    <div
                      className="w-8 h-8 rounded-lg flex items-center justify-center shrink-0"
                      style={{
                        background: isEncrypted ? 'rgba(16, 185, 129, 0.12)' : 'var(--surface-alt)',
                        border: `1px solid ${isEncrypted ? 'rgba(16, 185, 129, 0.25)' : 'var(--border)'}`,
                      }}
                    >
                      {isEncrypted ? (
                        <Lock className="w-4 h-4" style={{ color: 'var(--success)' }} />
                      ) : (
                        <M3DocumentIcon className="w-4 h-4" style={{ color: 'var(--accent)' }} />
                      )}
                    </div>
                    <div className="min-w-0 flex-1">
                      <span className="block font-display text-xs sm:text-sm font-semibold truncate" style={{ color: 'var(--text-primary)' }}>
                        {entry.name}
                      </span>
                      <span className="flex items-center gap-1.5 text-[11px] font-mono tabular-nums truncate" style={{ color: 'var(--text-tertiary)' }}>
                        {isEncrypted ? (
                          <>
                            <span>{formatByteCount(entry.size)}</span>
                            <span>·</span>
                            <span style={{ color: 'var(--success)', fontWeight: 600 }}>Encrypted</span>
                          </>
                        ) : (
                          <>
                            <span>{typeLabel}</span>
                            <span>·</span>
                            <span>{formatByteCount(entry.size)}</span>
                          </>
                        )}
                        {timing && (
                          <>
                            <span>·</span>
                            <span style={{ color: 'var(--success)' }}>
                              Down {formatDurationMs(timing.durationMs)}
                              {timing.speedMBs ? ` (${timing.speedMBs} MB/s)` : ''}
                            </span>
                          </>
                        )}
                      </span>
                    </div>
                  </InteractiveSurface>
                )}

                {!isEditingThis && (
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    onClick={() => startEntryRename(entry.name)}
                    className="apple-press w-8 h-8 rounded-lg flex items-center justify-center transition-colors"
                    style={{ color: 'var(--text-secondary)' }}
                    title="Rename file"
                    aria-label={`Rename ${leafName}`}
                  >
                    <SquarePen className="w-4 h-4" />
                  </button>
                  {canPreview && (
                    <button
                      type="button"
                      onClick={() => onPreviewFile({ ...entry, name: leafName })}
                      className="apple-press w-8 h-8 rounded-lg flex items-center justify-center"
                      style={{ color: 'var(--text-secondary)' }}
                      title="Preview"
                    >
                      <Eye className="w-4 h-4" />
                    </button>
                  )}
                  {isEncrypted ? (
                    <button
                      type="button"
                      onClick={() => onDecryptFile({ path: entry.path, name: leafName, size: entry.size })}
                      className="ab-btn ab-btn-success h-8 px-2.5 text-xs"
                      title="Unlock and save decrypted file"
                    >
                      <Lock className="w-3.5 h-3.5" />
                      <span>Decrypt &amp; Save</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => onDownload(entry.path, leafName, entry.size, trackingKey)}
                      disabled={isEntryDownloading}
                      className="ab-btn ab-btn-primary h-8 px-2.5 text-xs"
                    >
                      {isEntryDownloading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />}
                      <span>
                        {isEntryDownloading && activeEntryDownload && activeEntryDownload.status === 'active'
                          ? `${Math.round(activeEntryDownload.percent)}%`
                          : isEntryDownloading
                            ? 'Queued'
                            : 'Save'}
                      </span>
                    </button>
                  )}
                  {onShareFile && (() => {
                    const entryRelPath = normalizeShareRelPath(`${folder.name}/${entry.name}`);
                    const hasActiveLink = Boolean(activeLinkPaths?.has(entryRelPath));
                    return (
                      <button
                        type="button"
                        onClick={() =>
                          onShareFile({
                            relPath: entryRelPath,
                            name: leafName,
                            size: entry.size,
                            isDirectory: false,
                          })
                        }
                        className="apple-press relative w-8 h-8 rounded-lg flex items-center justify-center transition-colors"
                        style={
                          hasActiveLink
                            ? {
                                background: 'var(--accent-soft)',
                                color: 'var(--accent)',
                              }
                            : { color: 'var(--text-secondary)' }
                        }
                        title={hasActiveLink ? 'Active share link: click to manage' : 'Share via Link'}
                        aria-label={
                          hasActiveLink
                            ? `Manage active share link for ${leafName}`
                            : `Share ${leafName} via Link`
                        }
                      >
                        <Link2 className="w-4 h-4" />
                        {hasActiveLink && (
                          <span
                            className="absolute top-1 right-1 w-1.5 h-1.5 rounded-full bg-emerald-500"
                            aria-hidden="true"
                          />
                        )}
                      </button>
                    );
                  })()}
                  {isEncrypted && (
                    <div className="relative" data-folder-encrypted-menu>
                      <button
                        type="button"
                        onClick={() => setOpenEncryptedMenuKey(isMenuOpen ? null : entry.name)}
                        className="apple-press w-8 h-8 rounded-lg flex items-center justify-center transition-colors"
                        style={{ color: 'var(--text-secondary)' }}
                        title="More options"
                        aria-label={`More options for ${leafName}`}
                        aria-haspopup="menu"
                        aria-expanded={isMenuOpen}
                      >
                        <MoreVertical className="w-4 h-4" />
                      </button>
                      {isMenuOpen && (
                        <div
                          role="menu"
                          className="absolute right-0 mt-1 w-48 rounded-xl shadow-lg py-1 z-30"
                          style={{
                            background: 'var(--surface)',
                            border: '1px solid var(--border)',
                          }}
                        >
                          <button
                            type="button"
                            role="menuitem"
                            disabled={isEntryDownloading}
                            onClick={() => {
                              setOpenEncryptedMenuKey(null);
                              onDownload(entry.path, leafName, entry.size, trackingKey);
                            }}
                            className="w-full text-left px-3 py-2 text-xs flex items-center gap-2 transition-colors hover:bg-black/[0.04] dark:hover:bg-white/[0.06] disabled:opacity-50"
                            style={{ color: 'var(--text-primary)' }}
                          >
                            <Download className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--text-secondary)' }} />
                            <span>Download encrypted file</span>
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
