import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Download,
  FolderOpen,
  Loader2,
  Lock,
  Search,
  X,
} from 'lucide-react';
import type { VaultFileItem } from '../hooks/useVaultFiles';
import type { TransferTimingRecord } from './FileTransfer';
import type { ShareLinkTarget } from './ShareLinkModal';
import { M3DocumentIcon, M3FolderIcon } from './M3Icons';
import { InteractiveSurface } from './InteractiveSurface';
import { VaultInlineRenameForm } from './VaultInlineRenameForm';
import { VaultItemActionBar } from './VaultItemActionBar';
import {
  buildVaultItemInteractiveSurfaceProps,
  normalizeVaultShareRelPath,
  type VaultDecryptProgressState,
  type VaultDecryptStage,
} from '../utils/vaultItemActions';
import { isAbortError } from '../utils/abortError';
import { isPreviewableFile } from '../utils/filePreview';
import { classifyVaultFile } from '../utils/fileClassification';
import { getAuthHeaders } from '../utils/device';
import { isEncryptedPayloadFilename } from '../utils/e2ee';
import type { TransferJob } from '../utils/transferManager';
import { useActiveDownloadForKey } from '../hooks/useTransferManager';
import { formatByteCount, formatDurationMs } from '../utils/formatDuration';
import { serverUrl } from '../utils/serverUrl';
import { getFallbackLang, useTranslation } from '../i18n';
import type { ShowToastOptions, ToastInfo } from '../hooks/useWebSocket';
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

interface FolderBrowserProps {
  folder: OpenedFolderState;
  getActiveDownload?: (trackingKey: string) => TransferJob | undefined;
  localDownloadTimings: Record<string, TransferTimingRecord>;
  isDecrypting?: boolean;
  decryptTargetPath?: string | null;
  decryptStage?: VaultDecryptStage;
  decryptProgress?: VaultDecryptProgressState | null;
  onBack: () => void;
  onUpdateFolder: (updater: (prev: OpenedFolderState | null) => OpenedFolderState | null) => void;
  onDownload: (url: string, filename: string, fileSize?: number, trackingKey?: string) => void;
  onPreviewFile: (file: VaultFileItem) => void;
  onDecryptFile: (target: { path: string; name: string; size?: number }) => void;
  onShareFile?: (target: ShareLinkTarget) => void;
  activeLinkPaths?: Set<string>;
  showToast?: (msg: string, type?: ToastInfo['type'], options?: ShowToastOptions) => void;
  onRefreshVault?: () => void;
}

interface IndexedFolderEntry {
  entry: VaultFileItem;
  nameLower: string;
  leafName: string;
  parentPrefix: string;
  isEncrypted: boolean;
  canPreview: boolean;
  typeLabel: string;
  trackingKey: string;
  renameTargetPath: string;
  shareRelPath: string;
}

function indexFolderEntries(
  folderName: string,
  files: readonly VaultFileItem[]
): IndexedFolderEntry[] {
  const indexed: IndexedFolderEntry[] = new Array(files.length);
  for (let i = 0; i < files.length; i += 1) {
    const entry = files[i];
    const lastSlash = entry.name.lastIndexOf('/');
    const leafName = lastSlash >= 0 ? entry.name.slice(lastSlash + 1) || entry.name : entry.name;
    const parentPrefix = lastSlash >= 0 ? entry.name.slice(0, lastSlash + 1) : '';
    const isEncrypted = isEncryptedPayloadFilename(leafName);
    const canPreview = isPreviewableFile(leafName, false);
    const typeLabel = classifyVaultFile(leafName).label;
    const trackingKey = `${folderName}/${entry.name}`;
    const renameTargetPath = trackingKey.replace(/\/+/g, '/');
    const shareRelPath = normalizeVaultShareRelPath(trackingKey);

    indexed[i] = {
      entry,
      nameLower: entry.name.toLowerCase(),
      leafName,
      parentPrefix,
      isEncrypted,
      canPreview,
      typeLabel,
      trackingKey,
      renameTargetPath,
      shareRelPath,
    };
  }
  return indexed;
}

interface FolderArchiveDownloadButtonProps {
  folderName: string;
  archivePath: string;
  totalBytes: number;
  isEmpty: boolean;
  label: string;
  getActiveDownload?: (trackingKey: string) => TransferJob | undefined;
  onDownload: (url: string, filename: string, fileSize?: number, trackingKey?: string) => void;
}

const FolderArchiveDownloadButton = React.memo<FolderArchiveDownloadButtonProps>(({
  folderName,
  archivePath,
  totalBytes,
  isEmpty,
  label,
  getActiveDownload,
  onDownload,
}) => {
  const zipFilename = `${folderName}.zip`;
  const activeZipDownload = useActiveDownloadForKey(zipFilename, getActiveDownload);
  const isZipDownloading = Boolean(activeZipDownload);

  const handleClick = useCallback(() => {
    onDownload(archivePath, zipFilename, totalBytes);
  }, [onDownload, archivePath, zipFilename, totalBytes]);

  return (
    <button
      type="button"
      onClick={handleClick}
      disabled={isZipDownloading || isEmpty}
      className="ab-btn ab-btn-primary h-8 px-3 text-xs shrink-0 disabled:opacity-50"
    >
      {isZipDownloading ? (
        <Loader2 className="w-3.5 h-3.5 animate-spin" />
      ) : (
        <Download className="w-3.5 h-3.5" />
      )}
      <span>{label}</span>
    </button>
  );
});
FolderArchiveDownloadButton.displayName = 'FolderArchiveDownloadButton';

interface FolderBrowserRowProps {
  item: IndexedFolderEntry;
  isEditing: boolean;
  isDecrypting?: boolean;
  decryptStage?: VaultDecryptStage;
  decryptProgress?: VaultDecryptProgressState | null;
  timing?: TransferTimingRecord;
  activeLinkPaths?: Set<string>;
  getActiveDownload?: (trackingKey: string) => TransferJob | undefined;
  onStartRename: (entryName: string) => void;
  onCancelRename: () => void;
  onRenamed: (entryName: string, updatedLeaf: string) => void;
  onRenameError: (msg: string) => void;
  onPreviewFile: (file: VaultFileItem) => void;
  onDecryptFile: (target: { path: string; name: string; size?: number }) => void;
  onDownload: (url: string, filename: string, fileSize?: number, trackingKey?: string) => void;
  onShareFile?: (target: ShareLinkTarget) => void;
}

const FolderBrowserRow = React.memo<FolderBrowserRowProps>(({
  item,
  isEditing,
  isDecrypting = false,
  decryptStage = 'idle',
  decryptProgress = null,
  timing,
  activeLinkPaths,
  getActiveDownload,
  onStartRename,
  onCancelRename,
  onRenamed,
  onRenameError,
  onPreviewFile,
  onDecryptFile,
  onDownload,
  onShareFile,
}) => {
  const { t } = useTranslation();
  const {
    entry,
    leafName,
    parentPrefix,
    isEncrypted,
    canPreview,
    typeLabel,
    trackingKey,
    renameTargetPath,
    shareRelPath,
  } = item;

  const activeEntryDownload = useActiveDownloadForKey(trackingKey, getActiveDownload);
  const isEntryDownloading = Boolean(activeEntryDownload);

  const handleStartRename = useCallback(() => {
    onStartRename(entry.name);
  }, [onStartRename, entry.name]);

  const handleRenamed = useCallback(
    (updatedLeaf: string) => {
      onRenamed(entry.name, updatedLeaf);
    },
    [onRenamed, entry.name]
  );

  const handlePreview = useCallback(() => {
    onPreviewFile({ ...entry, name: leafName });
  }, [onPreviewFile, entry, leafName]);

  const handleDecrypt = useCallback(() => {
    onDecryptFile({ path: entry.path, name: leafName, size: entry.size });
  }, [onDecryptFile, entry.path, leafName, entry.size]);

  const handleDownload = useCallback(() => {
    onDownload(entry.path, leafName, entry.size, trackingKey);
  }, [onDownload, entry.path, leafName, entry.size, trackingKey]);

  const handleShare = useCallback(() => {
    onShareFile?.({
      relPath: shareRelPath,
      name: leafName,
      size: entry.size,
      isDirectory: false,
    });
  }, [onShareFile, shareRelPath, leafName, entry.size]);

  return (
    <div
      className="px-3 sm:px-4 py-2.5 flex items-center justify-between gap-2 transition-colors first:rounded-t-2xl last:rounded-b-2xl"
      style={{ background: 'var(--surface)', borderColor: 'var(--border)' }}
    >
      {isEditing ? (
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
            <VaultInlineRenameForm
              targetPath={renameTargetPath}
              initialName={leafName}
              isDirectory={false}
              parentPrefix={parentPrefix || undefined}
              variant="list"
              testIdPrefix="folder-inline-rename"
              fallbackError={t('folderBrowser.renameFileFailed')}
              onRenamed={handleRenamed}
              onError={onRenameError}
              onCancel={onCancelRename}
            />
            <span className="flex items-center gap-1.5 text-[11px] font-mono tabular-nums truncate" style={{ color: 'var(--text-tertiary)' }}>
              <span>{isEncrypted ? t('fileTransfer.encryptedLabel') : (typeLabel === 'FILE' ? t('fileTransfer.typeFile') : typeLabel)}</span>
              <span>·</span>
              <span>{formatByteCount(entry.size)}</span>
            </span>
          </div>
        </div>
      ) : (
        <div className="flex items-center gap-2.5 min-w-0 flex-1">
          <div
            aria-hidden="true"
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
            <InteractiveSurface
              {...buildVaultItemInteractiveSurfaceProps({
                name: entry.name,
                isDirectory: false,
                canPreview,
                onPreview: handlePreview,
                previewLabel: t('fileTransfer.previewItemAria', { name: entry.name }),
              })}
              className="block w-full rounded-lg"
            >
              <span className="block font-display text-xs sm:text-sm font-semibold truncate" style={{ color: 'var(--text-primary)' }}>
                {entry.name}
              </span>
            </InteractiveSurface>
            <span
              className="flex items-center gap-1.5 text-[11px] font-mono tabular-nums truncate"
              style={{ color: 'var(--text-tertiary)' }}
            >
              {isEncrypted ? (
                <>
                  <span>{formatByteCount(entry.size)}</span>
                  <span>·</span>
                  <span style={{ color: 'var(--success)', fontWeight: 600 }}>{t('fileTransfer.encryptedLabel')}</span>
                </>
              ) : (
                <>
                  <span>{typeLabel === 'FILE' ? t('fileTransfer.typeFile') : typeLabel}</span>
                  <span>·</span>
                  <span>{formatByteCount(entry.size)}</span>
                </>
              )}
              {timing && (
                <>
                  <span>·</span>
                  <span style={{ color: 'var(--success)' }}>
                    <span>{t('fileTransfer.directionDown')}</span> {formatDurationMs(timing.durationMs)}
                    {timing.speedMBs ? ` (${timing.speedMBs} MB/s)` : ''}
                  </span>
                </>
              )}
            </span>
          </div>
        </div>
      )}

      <VaultItemActionBar
        layout="folder"
        itemName={leafName}
        shareRelPath={shareRelPath}
        isDirectory={false}
        isEncrypted={isEncrypted}
        canPreview={canPreview}
        isEditing={isEditing}
        isDownloading={isEntryDownloading}
        activeDownload={activeEntryDownload}
        isDecrypting={isDecrypting}
        decryptStage={decryptStage}
        decryptProgress={decryptProgress}
        activeLinkPaths={activeLinkPaths}
        onRename={handleStartRename}
        onPreview={handlePreview}
        onDecrypt={handleDecrypt}
        onDownload={handleDownload}
        onDownloadEncrypted={handleDownload}
        onShare={onShareFile ? handleShare : undefined}
      />
    </div>
  );
});
FolderBrowserRow.displayName = 'FolderBrowserRow';

const MANIFEST_REFRESH_DEBOUNCE_MS = 250;
const SEARCH_ANNOUNCE_DEBOUNCE_MS = 300;

export const FolderBrowser: React.FC<FolderBrowserProps> = ({
  folder,
  getActiveDownload,
  localDownloadTimings,
  isDecrypting = false,
  decryptTargetPath = null,
  decryptStage = 'idle',
  decryptProgress = null,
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
  const { t, locale } = useTranslation();
  const [folderSearchQuery, setFolderSearchQuery] = useState('');
  const [renamingEntry, setRenamingEntry] = useState<string | null>(null);
  const [searchStatusMessage, setSearchStatusMessage] = useState('');
  const hasSearchedRef = useRef(false);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);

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
        if (isAbortError(err)) {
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

  const indexedEntries = useMemo(
    () => indexFolderEntries(folder.name, folder.files),
    [folder.name, folder.files]
  );

  const trimmedQuery = folderSearchQuery.trim();
  const filteredEntries = useMemo(() => {
    if (!trimmedQuery) return indexedEntries;
    const needle = trimmedQuery.toLowerCase();
    return indexedEntries.filter((item) => item.nameLower.includes(needle));
  }, [indexedEntries, trimmedQuery]);

  useEffect(() => {
    if (!trimmedQuery) {
      if (!hasSearchedRef.current) return;
      const timer = window.setTimeout(() => {
        hasSearchedRef.current = false;
        setSearchStatusMessage(
          t(
            folder.files.length === 1
              ? 'folderBrowser.searchClearedSingle'
              : 'folderBrowser.searchClearedPlural',
            { count: folder.files.length, folder: folder.name }
          )
        );
      }, SEARCH_ANNOUNCE_DEBOUNCE_MS);
      return () => window.clearTimeout(timer);
    }

    hasSearchedRef.current = true;
    const timer = window.setTimeout(() => {
      if (filteredEntries.length === 0) {
        setSearchStatusMessage(
          t('folderBrowser.searchNoMatches', { folder: folder.name, query: trimmedQuery })
        );
      } else {
        setSearchStatusMessage(
          t(
            filteredEntries.length === 1
              ? 'folderBrowser.searchMatchesSingle'
              : 'folderBrowser.searchMatchesPlural',
            { count: filteredEntries.length, folder: folder.name }
          )
        );
      }
    }, SEARCH_ANNOUNCE_DEBOUNCE_MS);

    return () => window.clearTimeout(timer);
  }, [trimmedQuery, filteredEntries.length, folder.files.length, folder.name, t]);

  const handleStartRename = useCallback((entryName: string) => {
    setRenamingEntry(entryName);
  }, []);

  const handleCancelRename = useCallback(() => {
    setRenamingEntry(null);
  }, []);

  const handleRenameError = useCallback(
    (msg: string) => {
      const fallbackError = t('folderBrowser.renameFileFailed');
      showToast?.(
        msg,
        'error',
        msg === fallbackError ? undefined : { lang: getFallbackLang(locale, true) }
      );
    },
    [locale, showToast, t]
  );

  const handleEntryRenamed = useCallback(
    (entryRelName: string, updatedLeaf: string) => {
      const parentPrefix = entryRelName.includes('/')
        ? entryRelName.slice(0, entryRelName.lastIndexOf('/') + 1)
        : '';
      const updatedEntryRelName = `${parentPrefix}${updatedLeaf}`;
      const updatedUrlPath = `/api/download/${`${folder.name}/${updatedEntryRelName}`
        .split('/')
        .filter(Boolean)
        .map((seg) => encodeURIComponent(seg))
        .join('/')}`;
      setRenamingEntry(null);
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
      showToast?.(t('fileTransfer.renamedTo', { name: updatedLeaf }), 'success');
      onRefreshVault?.();
    },
    [folder.name, onUpdateFolder, showToast, onRefreshVault, t]
  );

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
            <ArrowLeft className="w-3.5 h-3.5 rtl:rotate-180" />
            <span>{t('common.back')}</span>
          </button>
          <M3FolderIcon className="w-4 h-4 text-amber-500 shrink-0" />
          <div className="min-w-0">
            <p className="font-display text-xs sm:text-sm font-bold truncate" style={{ color: 'var(--text-primary)' }}>
              {folder.name}
            </p>
            <p className="text-[11px] font-mono tabular-nums" style={{ color: 'var(--text-tertiary)' }}>
              {folder.files.length} {folder.files.length === 1 ? t('common.file') : t('common.files')} · {formatByteCount(folder.totalBytes)}
              {trimmedQuery ? ` · ${filteredEntries.length}` : ''}
            </p>
          </div>
        </div>

        <FolderArchiveDownloadButton
          folderName={folder.name}
          archivePath={folder.archivePath}
          totalBytes={folder.totalBytes}
          isEmpty={folder.files.length === 0}
          label={t('folderBrowser.downloadFolder')}
          getActiveDownload={getActiveDownload}
          onDownload={onDownload}
        />
      </div>

      {folder.files.length > 0 && (
        <div className="relative w-full sm:w-72">
          <Search
            className="pointer-events-none absolute start-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5"
            style={{ color: 'var(--text-tertiary)' }}
          />
          <input
            type="text"
            placeholder={t('folderBrowser.searchInFolder')}
            aria-label={t('folder.searchAriaLabel', { name: folder.name })}
            value={folderSearchQuery}
            onChange={(e) => setFolderSearchQuery(e.target.value)}
            className="ab-input ps-9 pe-9 h-9 text-xs w-full"
          />
          {folderSearchQuery && (
            <button
              type="button"
              onClick={() => setFolderSearchQuery('')}
              className="absolute end-1 top-1/2 -translate-y-1/2 w-7 h-7 min-w-6 min-h-6 rounded-md flex items-center justify-center"
              style={{ color: 'var(--text-tertiary)' }}
              aria-label={t('folder.clearSearch')}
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
            {t('folderBrowser.emptyFolder')}
          </p>
          <p className="text-xs max-w-sm" style={{ color: 'var(--text-tertiary)' }}>
            {folder.name}
          </p>
          <button
            type="button"
            onClick={onBack}
            className="ab-btn ab-btn-ghost h-8 px-3 text-xs mt-2"
          >
            <ArrowLeft className="w-3.5 h-3.5 rtl:rotate-180" />
            <span>{t('folderBrowser.backToVault')}</span>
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
            {t('folderBrowser.noMatchingFilesTitle')}
          </p>
          <p className="text-xs max-w-sm" style={{ color: 'var(--text-tertiary)' }}>
            {t('folderBrowser.noMatchingFilesDesc', { folder: folder.name, query: trimmedQuery })}
          </p>
          <button
            type="button"
            onClick={() => setFolderSearchQuery('')}
            className="ab-btn ab-btn-ghost h-8 px-3 text-xs mt-2"
          >
            <X className="w-3.5 h-3.5" />
            <span>{t('common.clear')}</span>
          </button>
        </div>
      ) : (
        <div
          className="rounded-2xl divide-y"
          style={{ border: '1px solid var(--border)', borderColor: 'var(--border)' }}
        >
          {filteredEntries.map((item) => {
            const isRowDecrypting = Boolean(isDecrypting && decryptTargetPath === item.entry.path);
            return (
              <FolderBrowserRow
                key={item.entry.name}
                item={item}
                isEditing={renamingEntry === item.entry.name}
                isDecrypting={isRowDecrypting}
                decryptStage={isRowDecrypting ? decryptStage : 'idle'}
                decryptProgress={isRowDecrypting ? decryptProgress : null}
                timing={localDownloadTimings[item.trackingKey]}
                activeLinkPaths={activeLinkPaths}
                getActiveDownload={getActiveDownload}
                onStartRename={handleStartRename}
                onCancelRename={handleCancelRename}
                onRenamed={handleEntryRenamed}
                onRenameError={handleRenameError}
                onPreviewFile={onPreviewFile}
                onDecryptFile={onDecryptFile}
                onDownload={onDownload}
                onShareFile={onShareFile}
              />
            );
          })}
        </div>
      )}
    </div>
  );
};
