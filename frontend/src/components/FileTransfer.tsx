import { serverUrl } from '../utils/serverUrl';
import React, { useState, useMemo, useEffect, useCallback, useRef, useSyncExternalStore, Suspense } from 'react';
import { m, AnimatePresence } from 'framer-motion';
import {
  Download,
  Trash2,
  Loader2,
  Search,
  LayoutGrid,
  List,
  CheckSquare,
  Square,
  Lock,
  Link2,
  Folder,
  FilePlus2,
  Film,
  Image as ImageIcon,
  Music,
  Play,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import type { CollisionPolicy, PickVaultFolderResult, RoomSettings, ServerInfo } from '../hooks/useWebSocket';
import { useTabList } from '../hooks/useTabList';
import { useFocusTransition } from '../hooks/useFocusTransition';
import type { VaultAsyncStatus, VaultFileItem } from '../hooks/useVaultFiles';
import { AsyncStateNotice } from './AsyncStateNotice';
import { requestHostAction } from '../utils/hostActions';
import { isCapabilitySupported } from '../utils/serverCapabilities';
import { M3FolderIcon, M3DocumentIcon } from './M3Icons';
import type { OpenedFolderState } from './FolderBrowser';
import { ConfirmModal } from './ConfirmModal';
import { SlidingIndicator } from './SlidingIndicator';
import { VaultInlineRenameForm, type VaultInlineRenameFormProps } from './VaultInlineRenameForm';
import { VaultItemActionBar, type VaultItemActionBarProps } from './VaultItemActionBar';
import { getPreviewKind, isPreviewableFile } from '../utils/filePreview';
import {
  indexVaultFiles,
  filterIndexedVaultFiles,
  type VaultFileClassification,
  type VaultFilterCategory,
} from '../utils/fileClassification';
import {
  computeToggleSelectAll,
  getBulkDeleteFilenames,
  getVisibleSelectedFiles,
  getVisibleSelectedItems,
  normalizeVaultSearchQuery,
  pruneSelectedFilesToVisible,
} from '../utils/vaultSearchSelection';

const VAULT_SEARCH_ANNOUNCE_DEBOUNCE_MS = 300;
import type { ShareLinkModalConfig, ShareLinkTarget } from './ShareLinkModal';
import { countPendingShareRequests, type ShareLinkRecord } from '../hooks/useShareLinks';
import { ShareLinksContext, useShareLinksContext } from '../hooks/useShareLinksContext';
import {
  buildVaultItemInteractiveSurfaceProps,
  getDecryptProgressBarWidth,
  type VaultDecryptProgressState,
  type VaultDecryptStage,
} from '../utils/vaultItemActions';

import { InlineLoadingShell, ModalLoadingShell, TabLoadingShell } from './LoadingShells';
import {
  LazyActiveLinksDrawer,
  LazyFilePreviewModal,
  LazyFolderBrowser,
  LazyShareLinkModal,
  LazyTextSnippetModal,
  LazyVaultDecryptModal,
  LazyVaultFolderModal,
  LazyVaultOptionsPopover,
  createPrefetchHandlers,
} from '../utils/lazyRegistry';

const FilePreviewModal = LazyFilePreviewModal.Component;
const FolderBrowser = LazyFolderBrowser.Component;
const ShareLinkModal = LazyShareLinkModal.Component;
const ActiveLinksDrawer = LazyActiveLinksDrawer.Component;
const TextSnippetModal = LazyTextSnippetModal.Component;
const VaultDecryptModal = LazyVaultDecryptModal.Component;
const VaultFolderModal = LazyVaultFolderModal.Component;
const VaultOptionsPopover = LazyVaultOptionsPopover.Component;
import { InteractiveSurface } from './InteractiveSurface';
import { getAuthHeaders, ensureDownloadToken, appendAuthQueryParams } from '../utils/device';
import {
  GRID_THUMBNAIL_WIDTH,
  GRID_THUMBNAIL_HEIGHT,
  canRequestGridThumbnail,
  canFallbackToRawThumbnail,
  buildGridThumbnailPath,
  getGridImageKey,
} from '../utils/thumbnailGuard';
import { buildHttpsSwitchUrl, isEncryptedPayloadFilename } from '../utils/e2ee';
import {
  getActiveTransferCount,
  getWakeLockStatus,
  subscribeActiveTransferCount,
  subscribeWakeLockStatus,
} from '../utils/transferGuard';
import { useEncryptedFileDecrypt } from '../hooks/useEncryptedFileDecrypt';
import {
  getMobileSaveHint,
  isIosDevice,
  isMobileDevice,
} from '../utils/downloadCapabilities';
import type { TransferEncryptedSource } from '../utils/transferManager';
import { useActiveDownloadForKey, useTransferActions } from '../hooks/useTransferManager';
import { formatDurationMs, formatByteCount } from '../utils/formatDuration';
import { getFallbackLang, useTranslation } from '../i18n';
import type { ShowToastOptions } from '../hooks/useWebSocket';

export interface TransferTimingRecord {
  kind: 'upload' | 'download';
  durationMs: number;
  speedMBs?: number;
}

interface FileTransferProps {
  isMac: boolean;
  isWindows?: boolean;
  serverInfo?: ServerInfo | null;
  files: VaultFileItem[];
  vaultStatus?: VaultAsyncStatus;
  vaultError?: string | null;
  isRefreshingVault?: boolean;
  onOptimisticRemove: (names: string | string[]) => void;
  onRefreshFiles: () => void;
  onRetryVault?: () => void;
  transferTimings?: Record<string, TransferTimingRecord>;
  autoReceiveDrops: boolean;
  onToggleAutoReceiveDrops: () => void;
  mobileTurboParallel: boolean;
  onToggleMobileTurboParallel: () => void;
  showToast: (msg: string, type?: 'info' | 'success' | 'error' | 'warning', options?: ShowToastOptions) => void;
  decryptTarget?: TransferEncryptedSource | null;
  onDecryptTargetChange?: (target: TransferEncryptedSource | null) => void;
  previewFile?: VaultFileItem | null;
  onPreviewFileChange?: (file: VaultFileItem | null) => void;
  pendingFolderToOpen?: VaultFileItem | null;
  onPendingFolderConsumed?: () => void;
  roomSettings?: RoomSettings;
  onUpdateRoomSettings?: (patch: Partial<RoomSettings>) => Promise<boolean>;
  onUpdateVaultDestination?: (destination: string) => Promise<{ ok: boolean; downloadsDir?: string; error?: string }>;
  onPickVaultFolder?: (initialPath?: string) => Promise<PickVaultFolderResult>;
  defaultFileView?: 'table' | 'grid';
}

type FilterCategory = VaultFilterCategory;

const MAX_BULK_DELETE_FILES = 500;
const EMPTY_TIMINGS: Record<string, TransferTimingRecord> = {};

interface VaultRowEntry {
  file: VaultFileItem;
  classification: VaultFileClassification;
  nameLower: string;
  isDirectory: boolean;
  isEncrypted: boolean;
  canPreview: boolean;
  downloadKey: string;
  gridImageKey: string;
  canRequestThumbnail: boolean;
}

interface VaultArchiveDownloadButtonProps {
  totalVaultSize: number;
  label: string;
  onDownload: (url: string, filename: string, fileSize?: number, trackingKey?: string) => void;
}

const VaultArchiveDownloadButton = React.memo<VaultArchiveDownloadButtonProps>(({
  totalVaultSize,
  label,
  onDownload,
}) => {
  const activeArchiveDownload = useActiveDownloadForKey('AirBridge_Files.zip');
  const isAllDownloading = Boolean(activeArchiveDownload);

  const handleClick = useCallback(() => {
    onDownload('/api/download-zip', 'AirBridge_Files.zip', totalVaultSize);
  }, [onDownload, totalVaultSize]);

  return (
    <button
      onClick={handleClick}
      disabled={isAllDownloading}
      className="ab-btn ab-btn-ghost h-8 px-3 text-xs"
    >
      {isAllDownloading ? (
        <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
      ) : (
        <Download className="w-3.5 h-3.5 shrink-0" />
      )}
      <span>{label} ({formatByteCount(totalVaultSize)})</span>
    </button>
  );
});
VaultArchiveDownloadButton.displayName = 'VaultArchiveDownloadButton';

const GRID_MEDIA_BADGE_CLASS =
  'pointer-events-none absolute bottom-2 end-2 text-[10px] font-mono font-semibold px-1.5 py-0.5 rounded-md bg-black/65 text-white backdrop-blur-sm';
const GRID_MEDIA_THUMB_CLASS =
  'w-full h-full object-cover transition-transform duration-300 group-hover:scale-[1.03]';
const VAULT_VIEW_TOGGLE_CLASS =
  'apple-press relative z-10 w-8 h-8 rounded-md flex items-center justify-center transition-colors';

interface VaultItemBaseProps {
  entry: VaultRowEntry;
  isSelected: boolean;
  isEditing: boolean;
  isOpeningFolder: boolean;
  isDecrypting: boolean;
  decryptStage: VaultDecryptStage;
  decryptProgress: VaultDecryptProgressState | null;
  timing?: TransferTimingRecord;
  activeLinkPaths?: ReadonlySet<string> | null;
  encryptedMenuCloseSignal: number;
  canRevealInFileManager?: boolean;
  revealTitle?: string;
  onToggleSelect: (filename: string) => void;
  onStartRename: (filename: string) => void;
  onCancelRename: () => void;
  onRenamed: (originalName: string, updatedName: string) => void;
  onOpenFolder: (file: VaultFileItem) => void;
  onPreview: (file: VaultFileItem) => void;
  onDecrypt: (target: { path: string; name: string; size?: number }) => void;
  onDownload: (url: string, filename: string, fileSize?: number, trackingKey?: string) => void;
  onShare: (target: ShareLinkTarget) => void;
  onReveal?: (filename?: string) => void;
  onDelete: (target: { name: string; isDirectory?: boolean }) => void;
  showToast: (msg: string, type?: 'info' | 'success' | 'error' | 'warning', options?: ShowToastOptions) => void;
}

interface UseVaultItemBindingsOptions {
  variant: VaultInlineRenameFormProps['variant'];
  layout: VaultItemActionBarProps['layout'];
}

function useVaultItemBindings(
  {
    entry,
    isEditing,
    isOpeningFolder,
    isDecrypting,
    decryptStage,
    decryptProgress,
    activeLinkPaths,
    encryptedMenuCloseSignal,
    canRevealInFileManager,
    revealTitle,
    onToggleSelect,
    onStartRename,
    onCancelRename,
    onRenamed,
    onOpenFolder,
    onPreview,
    onDecrypt,
    onDownload,
    onShare,
    onReveal,
    onDelete,
    showToast,
  }: VaultItemBaseProps,
  { variant, layout }: UseVaultItemBindingsOptions
) {
  const { t, locale } = useTranslation();
  const { file, isDirectory, isEncrypted, canPreview, downloadKey } = entry;
  const activeDownload = useActiveDownloadForKey(downloadKey);
  const isThisDownloading = Boolean(activeDownload);
  const renameFallbackError = t('fileTransfer.renameItemFailed');

  const handleToggleSelect = useCallback(() => {
    onToggleSelect(file.name);
  }, [onToggleSelect, file.name]);

  const handleStartRename = useCallback(() => {
    onStartRename(file.name);
  }, [onStartRename, file.name]);

  const handleRenamed = useCallback(
    (updatedName: string) => {
      onRenamed(file.name, updatedName);
    },
    [onRenamed, file.name]
  );

  const handleRenameError = useCallback(
    (msg: string) => {
      showToast(
        msg,
        'error',
        msg === renameFallbackError ? undefined : { lang: getFallbackLang(locale, true) }
      );
    },
    [locale, renameFallbackError, showToast]
  );

  const handleOpenFolder = useCallback(() => {
    onOpenFolder(file);
  }, [onOpenFolder, file]);

  const handlePreview = useCallback(() => {
    onPreview(file);
  }, [onPreview, file]);

  const handleDecrypt = useCallback(() => {
    onDecrypt({ path: file.path, name: file.name, size: file.size });
  }, [onDecrypt, file.path, file.name, file.size]);

  const handleDownload = useCallback(() => {
    onDownload(file.path, downloadKey, file.size);
  }, [onDownload, file.path, downloadKey, file.size]);

  const handleDownloadEncrypted = useCallback(() => {
    onDownload(file.path, file.name, file.size);
  }, [onDownload, file.path, file.name, file.size]);

  const handleShare = useCallback(() => {
    onShare({
      relPath: file.name,
      name: file.name,
      size: file.size,
      isDirectory,
      fileCount: file.fileCount,
    });
  }, [onShare, file.name, file.size, isDirectory, file.fileCount]);

  const handleReveal = useCallback(() => {
    onReveal?.(file.name);
  }, [onReveal, file.name]);

  const handleDelete = useCallback(() => {
    onDelete({ name: file.name, isDirectory: file.isDirectory });
  }, [onDelete, file.name, file.isDirectory]);

  const renameFormProps: VaultInlineRenameFormProps = {
    targetPath: file.name,
    initialName: file.name,
    isDirectory,
    variant,
    testIdPrefix: 'inline-rename',
    fallbackError: renameFallbackError,
    onRenamed: handleRenamed,
    onError: handleRenameError,
    onCancel: onCancelRename,
  };

  const actionBarProps: VaultItemActionBarProps = {
    layout,
    itemName: file.name,
    shareRelPath: file.name,
    isDirectory,
    isEncrypted,
    canPreview,
    isEditing,
    isOpeningFolder,
    isDownloading: isThisDownloading,
    activeDownload,
    isDecrypting,
    decryptStage,
    decryptProgress,
    activeLinkPaths,
    encryptedMenuCloseSignal,
    revealTitle,
    onRename: handleStartRename,
    onOpenFolder: handleOpenFolder,
    onPreview: handlePreview,
    onDecrypt: handleDecrypt,
    onDownload: handleDownload,
    onDownloadEncrypted: handleDownloadEncrypted,
    onShare: handleShare,
    onReveal: canRevealInFileManager && onReveal ? handleReveal : undefined,
    onDelete: handleDelete,
  };

  return {
    activeDownload,
    isThisDownloading,
    handleToggleSelect,
    handleOpenFolder,
    handlePreview,
    renameFormProps,
    actionBarProps,
  };
}

interface VaultTableRowProps extends VaultItemBaseProps {
  canRevealInFileManager: boolean;
  revealTitle: string;
  onReveal: (filename?: string) => void;
}

const VaultTableRow = React.memo<VaultTableRowProps>((props) => {
  const {
    entry,
    isSelected,
    isEditing,
    isDecrypting,
    decryptStage,
    decryptProgress,
    timing,
  } = props;
  const { t } = useTranslation();
  const { file, classification, isDirectory, isEncrypted, canPreview } = entry;
  const {
    handleToggleSelect,
    handleOpenFolder,
    handlePreview,
    renameFormProps,
    actionBarProps,
  } = useVaultItemBindings(props, { variant: 'list', layout: 'list' });

  return (
    <div
      className="px-3 sm:px-4 py-2.5 sm:py-3 flex flex-col gap-2 transition-colors group first:rounded-t-2xl last:rounded-b-2xl"
      style={{
        background: isSelected ? 'var(--accent-soft)' : 'var(--surface)',
        borderColor: 'var(--border)',
      }}
    >
      <div className="flex items-center justify-between gap-2 sm:gap-3">
        <div className="flex items-center gap-2 sm:gap-3 min-w-0 flex-1">
          <button
            type="button"
            onClick={handleToggleSelect}
            aria-pressed={isSelected}
            className="w-6 h-6 flex items-center justify-center rounded-md transition-opacity shrink-0 opacity-100"
            style={{ color: isSelected ? 'var(--accent)' : 'var(--text-tertiary)' }}
            title={isSelected ? t('fileTransfer.deselectItem') : t('fileTransfer.selectItem')}
          >
            {isSelected ? <CheckSquare className="w-4 h-4" /> : <Square className="w-4 h-4" />}
          </button>

          <div
            className="w-8 h-8 sm:w-9 sm:h-9 rounded-lg flex items-center justify-center shrink-0"
            style={{
              background: isEncrypted ? 'rgba(16, 185, 129, 0.12)' : 'var(--surface-alt)',
              border: `1px solid ${isEncrypted ? 'rgba(16, 185, 129, 0.25)' : 'var(--border)'}`,
            }}
          >
            {isDirectory ? (
              <M3FolderIcon className="w-4 h-4 text-amber-500" />
            ) : isEncrypted ? (
              <Lock className="w-4 h-4" style={{ color: 'var(--success)' }} />
            ) : getPreviewKind(file.name) === 'video' ? (
              <Film className="w-4 h-4" style={{ color: 'var(--accent)' }} />
            ) : getPreviewKind(file.name) === 'image' ? (
              <ImageIcon className="w-4 h-4" style={{ color: 'var(--accent)' }} />
            ) : getPreviewKind(file.name) === 'audio' ? (
              <Music className="w-4 h-4" style={{ color: 'var(--accent)' }} />
            ) : (
              <M3DocumentIcon className="w-4 h-4" style={{ color: 'var(--accent)' }} />
            )}
          </div>

          {isEditing ? (
            <div className="min-w-0 flex-1 space-y-1">
              <VaultInlineRenameForm {...renameFormProps} />
              <span className="flex items-center gap-1.5 text-[11px] font-mono tabular-nums truncate" style={{ color: 'var(--text-tertiary)' }}>
                <span>
                  {isEncrypted
                    ? t('fileTransfer.encryptedLabel')
                    : classification.kind === 'folder'
                      ? t('fileTransfer.typeFolder')
                      : classification.label === 'FILE'
                        ? t('fileTransfer.typeFile')
                        : classification.label}
                </span>
                <span>·</span>
                {isDirectory ? (
                  <span className="truncate">
                    <span>
                      {t((file.fileCount || 0) === 1 ? 'fileTransfer.itemCountOne' : 'fileTransfer.itemCountMany', {
                        count: file.fileCount || 0,
                      })}
                    </span>{' '}
                    · {formatByteCount(file.size)}
                  </span>
                ) : (
                  <span>{formatByteCount(file.size)}</span>
                )}
              </span>
            </div>
          ) : (
            <div className="min-w-0 flex-1">
              <InteractiveSurface
                {...buildVaultItemInteractiveSurfaceProps({
                  name: file.name,
                  isDirectory,
                  canPreview,
                  onOpenFolder: handleOpenFolder,
                  onPreview: handlePreview,
                  openFolderLabel: t('fileTransfer.openFolderAria', { name: file.name }),
                  previewLabel: t('fileTransfer.previewItemAria', { name: file.name }),
                })}
                className="block w-full rounded-lg"
              >
                <span className="block font-display text-xs sm:text-sm font-semibold truncate" style={{ color: 'var(--text-primary)' }}>
                  {file.name}
                </span>
              </InteractiveSurface>
              <span
                className="flex items-center gap-1.5 text-[11px] font-mono tabular-nums truncate"
                style={{ color: 'var(--text-tertiary)' }}
              >
                {isEncrypted ? (
                  <>
                    <span>{formatByteCount(file.size)}</span>
                    <span>·</span>
                    <span style={{ color: 'var(--success)', fontWeight: 600 }}>{t('fileTransfer.encryptedLabel')}</span>
                  </>
                ) : (
                  <>
                    <span>
                      {classification.kind === 'folder'
                        ? t('fileTransfer.typeFolder')
                        : classification.label === 'FILE'
                          ? t('fileTransfer.typeFile')
                          : classification.label}
                    </span>
                    <span>·</span>
                    {isDirectory ? (
                      <span className="truncate">
                        <span>
                          {t((file.fileCount || 0) === 1 ? 'fileTransfer.itemCountOne' : 'fileTransfer.itemCountMany', {
                            count: file.fileCount || 0,
                          })}
                        </span>{' '}
                        · {formatByteCount(file.size)}
                      </span>
                    ) : (
                      <span>{formatByteCount(file.size)}</span>
                    )}
                  </>
                )}
                {timing && (
                  <>
                    <span>·</span>
                    <span style={{ color: 'var(--success)' }}>
                      <span>{timing.kind === 'upload' ? t('fileTransfer.directionUp') : t('fileTransfer.directionDown')}</span>{' '}
                      {formatDurationMs(timing.durationMs)}
                      {timing.speedMBs ? ` (${timing.speedMBs} MB/s)` : ''}
                    </span>
                  </>
                )}
              </span>
            </div>
          )}
        </div>

        <VaultItemActionBar {...actionBarProps} />
      </div>

      {isDecrypting && (() => {
        const decryptWidth = getDecryptProgressBarWidth(decryptStage, decryptProgress);
        return (
          <div
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={parseInt(decryptWidth, 10)}
            aria-label={
              decryptStage === 'decrypting'
                ? t('vaultDecrypt.decryptingProgressAria')
                : t('vaultDecrypt.downloadingProgressAria')
            }
            className="w-full h-1.5 rounded-full overflow-hidden"
            style={{ background: 'var(--surface-alt)' }}
          >
            <div
              className="h-full rounded-full transition-all duration-200"
              style={{
                background: 'var(--success)',
                width: decryptWidth,
              }}
            />
          </div>
        );
      })()}
    </div>
  );
});
VaultTableRow.displayName = 'VaultTableRow';

interface VaultGridCardProps extends VaultItemBaseProps {
  useRawFallback: boolean;
  isBrokenImage: boolean;
  onGridImageError: (
    gridImageKey: string,
    useRawFallback: boolean,
    fileName: string,
    fileSize: number,
    isDirectory: boolean
  ) => void;
}

const VaultGridCard = React.memo<VaultGridCardProps>((props) => {
  const {
    entry,
    isSelected,
    isEditing,
    useRawFallback,
    isBrokenImage,
    timing,
    onGridImageError,
  } = props;
  const { t } = useTranslation();
  const {
    file,
    classification,
    isDirectory,
    isEncrypted,
    canPreview,
    gridImageKey,
    canRequestThumbnail,
  } = entry;

  const {
    handleToggleSelect,
    handleOpenFolder,
    handlePreview,
    renameFormProps,
    actionBarProps,
  } = useVaultItemBindings(props, { variant: 'grid', layout: 'grid' });
  const previewKind = getPreviewKind(file.name);
  const isVideoFile = !isDirectory && !isEncrypted && previewKind === 'video';
  const isAudioFile = !isDirectory && !isEncrypted && previewKind === 'audio';
  const isImg = canRequestThumbnail && !isBrokenImage;
  const [videoThumbError, setVideoThumbError] = useState(false);
  const thumbnailSrc = useRawFallback
    ? appendAuthQueryParams(serverUrl(file.path))
    : appendAuthQueryParams(
        serverUrl(buildGridThumbnailPath(file.name, file.modifiedAt, file.size, GRID_THUMBNAIL_WIDTH))
      );
  const videoThumbSrc = useMemo(() => {
    if (!isVideoFile) return '';
    const rawPath = file.path.replace(/\/api\/files(?:-ranged)?\//, '/api/files-raw/');
    return `${appendAuthQueryParams(serverUrl(rawPath))}#t=0.5`;
  }, [file.path, isVideoFile]);

  const handleImageError = useCallback(() => {
    onGridImageError(gridImageKey, useRawFallback, file.name, file.size, isDirectory);
  }, [onGridImageError, gridImageKey, useRawFallback, file.name, file.size, isDirectory]);

  return (
    <div
      className="group rounded-2xl p-3 flex flex-col justify-between transition-colors"
      style={{
        background: isSelected ? 'var(--accent-soft)' : 'var(--surface)',
        border: `1px solid ${isSelected ? 'var(--accent)' : 'var(--border)'}`,
      }}
    >
      {/* Uniform Visual Top Preview Area (Image/Video Thumbnail or Clean Emblem) */}
      {isImg ? (
        <InteractiveSurface
          {...buildVaultItemInteractiveSurfaceProps({
            name: file.name,
            isDirectory: false,
            canPreview,
            onPreview: handlePreview,
            previewLabel: t('fileTransfer.previewItemAria', { name: file.name }),
          })}
          className="relative block w-full h-36 mb-3 rounded-xl overflow-hidden bg-black/5 dark:bg-black/25"
          style={{ border: '1px solid var(--border)' }}
        >
          <img
            src={thumbnailSrc}
            alt={file.name}
            className={GRID_MEDIA_THUMB_CLASS}
            loading="lazy"
            decoding="async"
            width={GRID_THUMBNAIL_WIDTH}
            height={GRID_THUMBNAIL_HEIGHT}
            onError={handleImageError}
          />
          <span className={GRID_MEDIA_BADGE_CLASS} aria-hidden="true">
            {classification.label}
          </span>
        </InteractiveSurface>
      ) : isVideoFile ? (
        <InteractiveSurface
          {...buildVaultItemInteractiveSurfaceProps({
            name: file.name,
            isDirectory: false,
            canPreview,
            onPreview: handlePreview,
            previewLabel: t('fileTransfer.previewItemAria', { name: file.name }),
          })}
          className="relative block w-full h-36 mb-3 rounded-xl overflow-hidden bg-[#121215]"
          style={{ border: '1px solid var(--border)' }}
        >
          {!videoThumbError && videoThumbSrc ? (
            <video
              src={videoThumbSrc}
              muted
              playsInline
              preload="metadata"
              onError={() => setVideoThumbError(true)}
              className={GRID_MEDIA_THUMB_CLASS}
              aria-hidden="true"
            />
          ) : (
            <div className="w-full h-full flex items-center justify-center">
              <Film className="w-7 h-7 text-zinc-400" aria-hidden="true" />
            </div>
          )}
          <span
            className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/15 transition-colors group-hover:bg-black/25"
            aria-hidden="true"
          >
            <span className="w-9 h-9 rounded-full bg-black/60 backdrop-blur-md border border-white/20 flex items-center justify-center text-white shadow-lg transition-transform duration-200 group-hover:scale-105">
              <Play className="w-4 h-4 fill-white translate-x-[1px]" />
            </span>
          </span>
          <span className={GRID_MEDIA_BADGE_CLASS} aria-hidden="true">
            {classification.label}
          </span>
        </InteractiveSurface>
      ) : (
        <div className="relative w-full h-36 mb-3">
          <InteractiveSurface
            {...buildVaultItemInteractiveSurfaceProps({
              name: file.name,
              isDirectory,
              canPreview,
              onOpenFolder: handleOpenFolder,
              onPreview: handlePreview,
              openFolderLabel: t('fileTransfer.openFolderAria', { name: file.name }),
              previewLabel: t('fileTransfer.previewItemAria', { name: file.name }),
            })}
            className="w-full h-full rounded-xl flex flex-col items-center justify-center gap-2 pb-5"
            style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
          >
            <span
              aria-hidden="true"
              className="w-11 h-11 rounded-2xl flex items-center justify-center"
              style={{
                background: 'var(--surface)',
                border: '1px solid var(--border)',
              }}
            >
              {isDirectory ? (
                <M3FolderIcon className="w-6 h-6 text-amber-500" />
              ) : isEncrypted ? (
                <Lock className="w-5 h-5" style={{ color: 'var(--success)' }} />
              ) : isAudioFile ? (
                <Music className="w-5 h-5" style={{ color: 'var(--accent)' }} />
              ) : (
                <M3DocumentIcon className="w-5 h-5" style={{ color: 'var(--accent)' }} />
              )}
            </span>
          </InteractiveSurface>
          <span
            aria-hidden="true"
            className="pointer-events-none absolute bottom-4 left-1/2 -translate-x-1/2 text-[10px] font-mono font-semibold px-2 py-0.5 rounded-full"
            style={{ background: 'var(--surface)', color: 'var(--text-tertiary)', border: '1px solid var(--border)' }}
          >
            {classification.kind === 'folder'
              ? t('fileTransfer.typeFolder')
              : classification.label === 'FILE'
                ? t('fileTransfer.typeFile')
                : classification.label}
          </span>
        </div>
      )}

      <div className="flex items-center gap-2.5 min-w-0">
        <button
          type="button"
          onClick={handleToggleSelect}
          aria-pressed={isSelected}
          className="w-6 h-6 min-w-6 min-h-6 flex items-center justify-center shrink-0"
          style={{ color: isSelected ? 'var(--accent)' : 'var(--text-tertiary)' }}
          title={isSelected ? t('fileTransfer.deselectItem') : t('fileTransfer.selectItem')}
        >
          {isSelected ? <CheckSquare className="w-4 h-4" /> : <Square className="w-4 h-4" />}
        </button>

        <div className="min-w-0 flex-1">
          {isEditing ? (
            <VaultInlineRenameForm {...renameFormProps} />
          ) : (
            <p className="text-xs font-semibold truncate" style={{ color: 'var(--text-primary)' }} title={file.name}>
              {file.name}
            </p>
          )}
          <p className="text-[11px] font-mono tabular-nums mt-0.5 truncate" style={{ color: 'var(--text-tertiary)' }}>
            <span>
              {classification.kind === 'folder'
                ? t('fileTransfer.typeFolder')
                : classification.label === 'FILE'
                  ? t('fileTransfer.typeFile')
                  : classification.label}
            </span>{' '}
            ·{' '}
            {isDirectory ? (
              <>
                <span>
                  {t((file.fileCount || 0) === 1 ? 'fileTransfer.itemCountOne' : 'fileTransfer.itemCountMany', {
                    count: file.fileCount || 0,
                  })}
                </span>{' '}
                · {formatByteCount(file.size)}
              </>
            ) : (
              formatByteCount(file.size)
            )}
            {timing ? (
              <>
                {' · '}
                <span>{timing.kind === 'upload' ? t('fileTransfer.directionUp') : t('fileTransfer.directionDown')}</span>{' '}
                {formatDurationMs(timing.durationMs)}
              </>
            ) : (
              ''
            )}
          </p>
        </div>
      </div>

      <VaultItemActionBar {...actionBarProps} />
    </div>
  );
});
VaultGridCard.displayName = 'VaultGridCard';

export const FileTransfer: React.FC<FileTransferProps> = ({
  isMac,
  isWindows = false,
  serverInfo,
  files: allFiles,
  vaultStatus = 'ready',
  vaultError = null,
  isRefreshingVault = false,
  onOptimisticRemove,
  onRefreshFiles,
  onRetryVault,
  transferTimings = EMPTY_TIMINGS,
  autoReceiveDrops,
  onToggleAutoReceiveDrops,
  mobileTurboParallel,
  onToggleMobileTurboParallel,
  showToast,
  decryptTarget: controlledDecryptTarget,
  onDecryptTargetChange,
  previewFile: controlledPreviewFile,
  onPreviewFileChange,
  pendingFolderToOpen = null,
  onPendingFolderConsumed,
  roomSettings,
  onUpdateRoomSettings,
  onUpdateVaultDestination,
  onPickVaultFolder,
  defaultFileView = 'table',
}) => {
  const { t, locale } = useTranslation();
  const { enqueueDownload, recordCompletedDownload } = useTransferActions();
  const shareLinksContext = useShareLinksContext({ standaloneFetch: true });
  const {
    links: activeShareLinks,
    activeLinkPaths,
    setOpenShareModalLinkId,
  } = shareLinksContext;
  const wrapWithShareLinksContext = (node: React.ReactNode) =>
    shareLinksContext.isProvided ? (
      node
    ) : (
      <ShareLinksContext value={shareLinksContext}>{node}</ShareLinksContext>
    );
  const pendingShareRequestCount = useMemo(
    () => countPendingShareRequests(activeShareLinks),
    [activeShareLinks]
  );
  const [isActiveLinksOpen, setIsActiveLinksOpen] = useState(false);
  const [localPreviewFile, setLocalPreviewFile] = useState<VaultFileItem | null>(null);
  const previewFile =
    onPreviewFileChange !== undefined ? (controlledPreviewFile ?? null) : localPreviewFile;
  const setPreviewFile = useCallback(
    (file: VaultFileItem | null) => {
      if (onPreviewFileChange) {
        onPreviewFileChange(file);
      } else {
        setLocalPreviewFile(file);
      }
    },
    [onPreviewFileChange]
  );
  const [localDownloadTimings] = useState<Record<string, TransferTimingRecord>>({});
  const mergedDownloadTimings = useMemo(
    () => ({ ...transferTimings, ...localDownloadTimings }),
    [transferTimings, localDownloadTimings]
  );
  const [viewMode, setViewMode] = useState<'table' | 'grid'>(defaultFileView);
  const [prevDefaultFileView, setPrevDefaultFileView] = useState<'table' | 'grid'>(defaultFileView);
  if (prevDefaultFileView !== defaultFileView) {
    setPrevDefaultFileView(defaultFileView);
    setViewMode(defaultFileView);
  }
  const [activeCategory, setActiveCategory] = useState<FilterCategory>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const [searchStatusMessage, setSearchStatusMessage] = useState('');
  const hasSearchedRef = useRef(false);
  const [deleteTarget, setDeleteTarget] = useState<{ name: string; isDirectory?: boolean } | null>(null);
  const [selectedFiles, setSelectedFiles] = useState<Set<string>>(new Set());
  const [brokenImages, setBrokenImages] = useState<Set<string>>(new Set());
  const [rawFallbackImages, setRawFallbackImages] = useState<Set<string>>(new Set());
  const [isBulkDeleting, setIsBulkDeleting] = useState(false);
  const [showBulkConfirm, setShowBulkConfirm] = useState(false);
  const isMobile = isMobileDevice();
  const isIos = isIosDevice();
  const mobileSaveHint = getMobileSaveHint();
  const [openedFolder, setOpenedFolder] = useState<OpenedFolderState | null>(null);
  const [loadingFolderName, setLoadingFolderName] = useState<string | null>(null);
  const [localDecryptTarget, setLocalDecryptTarget] = useState<TransferEncryptedSource | null>(null);
  const decryptTarget =
    onDecryptTargetChange !== undefined ? (controlledDecryptTarget ?? null) : localDecryptTarget;
  const setDecryptTarget = useCallback(
    (target: TransferEncryptedSource | null) => {
      if (onDecryptTargetChange) {
        onDecryptTargetChange(target);
      } else {
        setLocalDecryptTarget(target);
      }
    },
    [onDecryptTargetChange]
  );
  const [shareModalConfig, setShareModalConfig] = useState<ShareLinkModalConfig | null>(null);
  const [showSnippetModal, setShowSnippetModal] = useState(false);
  const [isVaultMenuOpen, setIsVaultMenuOpen] = useState(false);
  const vaultMenuRef = useRef<HTMLDivElement | null>(null);
  const vaultMenuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const { scheduleFocus } = useFocusTransition();
  const canCreateSnippet = Boolean(serverInfo?.isHost) || roomSettings?.allowUploads !== false;

  useEffect(() => {
    if (!isVaultMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (vaultMenuRef.current && !vaultMenuRef.current.contains(e.target as Node)) {
        setIsVaultMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (e.defaultPrevented) return;
        e.preventDefault();
        setIsVaultMenuOpen(false);
        scheduleFocus(() => vaultMenuTriggerRef.current);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [isVaultMenuOpen, scheduleFocus]);

  const openSingleShareModal = useCallback((item: ShareLinkTarget) => {
    setShareModalConfig({ mode: 'send', items: [item] });
  }, []);

  const handleCloseShareModal = useCallback(() => {
    setShareModalConfig(null);
    setOpenShareModalLinkId(null);
  }, [setOpenShareModalLinkId]);

  const handleEditShareLink = useCallback((item: ShareLinkRecord) => {
    setIsActiveLinksOpen(false);
    if (item.mode === 'receive') {
      setShareModalConfig({ mode: 'receive', linkId: item.id });
    } else {
      const items =
        Array.isArray(item.items) && item.items.length > 0
          ? item.items.map((entry) => ({
              relPath: entry.relPath,
              name: entry.name,
              size: entry.size,
              isDirectory: entry.isDirectory,
              fileCount: entry.fileCount ?? undefined,
            }))
          : [
              {
                relPath: item.path,
                name: item.name,
                size: item.size,
                isDirectory: item.isDirectory,
                fileCount: item.fileCount ?? undefined,
              },
            ];
      setShareModalConfig({ mode: 'send', items });
    }
  }, []);
  const {
    passphrase: decryptPassphrase,
    setPassphrase: setDecryptPassphrase,
    isDecrypting,
    decryptStage,
    decryptProgress,
    decryptError,
    webCryptoReady,
    httpsSwitchUrl,
    reset: resetDecrypt,
    decryptAndSave,
  } = useEncryptedFileDecrypt({
    httpsPort: serverInfo?.httpsPort,
    resetKey: decryptTarget?.path ?? null,
  });
  const [encryptedMenuCloseSignal, setEncryptedMenuCloseSignal] = useState(0);
  const [showHttpsSwitchConfirm, setShowHttpsSwitchConfirm] = useState(false);
  const [isHttpsBannerDismissed, setIsHttpsBannerDismissed] = useState(false);
  const [isIosAwakeNoticeDismissed, setIsIosAwakeNoticeDismissed] = useState(false);
  const activeTransferCount = useSyncExternalStore(
    subscribeActiveTransferCount,
    getActiveTransferCount,
    () => 0
  );
  const wakeLockStatus = useSyncExternalStore(
    subscribeWakeLockStatus,
    getWakeLockStatus,
    () => 'inactive'
  );
  const hasActiveTransfers = activeTransferCount > 0;
  const isPlainHttpOrigin =
    typeof window !== 'undefined' && window.location.protocol === 'http:';
  const isInsecureContext =
    typeof window !== 'undefined' &&
    (window.isSecureContext === false ||
      (window.isSecureContext === undefined && isPlainHttpOrigin));
  const idleHttpsSwitchUrl =
    isPlainHttpOrigin && serverInfo?.httpsPort
      ? buildHttpsSwitchUrl(serverInfo.httpsPort)
      : null;

  const openDecryptModal = useCallback(
    (target: { path: string; name: string; size?: number }) => {
      setEncryptedMenuCloseSignal((prev) => prev + 1);
      resetDecrypt();
      setDecryptTarget(target);
    },
    [resetDecrypt, setDecryptTarget]
  );

  const closeDecryptModal = () => {
    setDecryptTarget(null);
    resetDecrypt();
  };

  // Dynamic host save-folder modal state
  const [showFolderModal, setShowFolderModal] = useState(false);

  // Host collision policy selector state
  const [isUpdatingPolicy, setIsUpdatingPolicy] = useState(false);
  const collisionPolicy: CollisionPolicy = roomSettings?.collisionPolicy || 'auto_suffix';

  // Inline rename state
  const [renamingItem, setRenamingItem] = useState<string | null>(null);

  const openFolderModal = () => {
    setShowFolderModal(true);
  };

  const handleCollisionPolicyChange = async (nextPolicy: CollisionPolicy) => {
    if (!onUpdateRoomSettings || nextPolicy === collisionPolicy) return;
    setIsUpdatingPolicy(true);
    try {
      const ok = await onUpdateRoomSettings({ collisionPolicy: nextPolicy });
      if (ok) {
        const label =
          nextPolicy === 'auto_suffix'
            ? t('fileTransfer.collisionAutoSuffix')
            : nextPolicy === 'overwrite'
              ? t('fileTransfer.collisionOverwrite')
              : t('fileTransfer.collisionSkip');
        showToast(t('fileTransfer.collisionPolicyUpdated', { policy: label }), 'success');
      } else {
        showToast(t('fileTransfer.collisionPolicyUpdateFailed'), 'error');
      }
    } finally {
      setIsUpdatingPolicy(false);
    }
  };

  const handleStartRename = useCallback((filename: string) => {
    setRenamingItem(filename);
  }, []);

  const handleCancelRename = useCallback(() => {
    setRenamingItem(null);
  }, []);

  const handleCloseFolder = useCallback(() => {
    setOpenedFolder(null);
  }, [setOpenedFolder]);

  const handleRequestDelete = useCallback(
    (target: { name: string; isDirectory?: boolean }) => {
      setDeleteTarget(target);
    },
    []
  );

  const handleGridImageError = useCallback(
    (
      gridImageKey: string,
      useRawFallback: boolean,
      fileName: string,
      fileSize: number,
      isDirectory: boolean
    ) => {
      if (!useRawFallback && canFallbackToRawThumbnail(fileName, fileSize, isDirectory)) {
        setRawFallbackImages((prev) => {
          const next = new Set(prev);
          next.add(gridImageKey);
          return next;
        });
        return;
      }
      setBrokenImages((prev) => {
        const next = new Set(prev);
        next.add(gridImageKey);
        return next;
      });
    },
    []
  );

  const handleItemRenamed = useCallback(
    (originalName: string, updatedName: string) => {
      setRenamingItem(null);
      setSelectedFiles((prev) => {
        if (!prev.has(originalName)) return prev;
        const next = new Set(prev);
        next.delete(originalName);
        next.add(updatedName);
        return next;
      });
      showToast(t('fileTransfer.renamedTo', { name: updatedName }), 'success');
      onRefreshFiles();
    },
    [showToast, onRefreshFiles, t]
  );

  const executeDelete = async (filename: string): Promise<boolean> => {
    const fallbackError = t('fileTransfer.deleteFileFailed');
    try {
      const headers = getAuthHeaders({ 'Content-Type': 'application/json' });
      let res = await fetch(serverUrl('/api/files/delete'), {
        method: 'POST',
        headers,
        body: JSON.stringify({ filename }),
      });

      if (!res.ok) {
        res = await fetch(serverUrl(`/api/files/${encodeURIComponent(filename)}`), {
          method: 'DELETE',
          headers,
        });
      }

      if (res.ok) {
        showToast(t('fileTransfer.removedItem', { name: filename }), 'info');
        onOptimisticRemove(filename);
        onRefreshFiles();
        return true;
      }
      const data = await res.json().catch(() => ({}));
      const serverError = typeof data.error === 'string' && data.error.trim() ? data.error.trim() : '';
      const errorMsg = serverError || fallbackError;
      showToast(errorMsg, 'error', serverError ? { lang: getFallbackLang(locale, true) } : undefined);
      throw new Error(errorMsg);
    } catch (err) {
      if (err instanceof Error && err.message) {
        throw err;
      }
      showToast(fallbackError, 'error');
      throw new Error(fallbackError);
    }
  };

  const toggleSelectFile = useCallback((filename: string) => {
    setSelectedFiles((prev) => {
      const next = new Set(prev);
      if (next.has(filename)) next.delete(filename);
      else next.add(filename);
      return next;
    });
  }, []);

  const canUpdateRoomSettings = isCapabilitySupported(serverInfo?.capabilities, 'roomSettings');
  const canUpdateVaultDestination = isCapabilitySupported(
    serverInfo?.capabilities,
    'vaultDestination'
  );
  const canRevealInFileManager = Boolean(
    serverInfo?.isHost && (isMac || isWindows || serverInfo?.isWindows) &&
      isCapabilitySupported(serverInfo?.capabilities, 'openInFinder')
  );
  const revealTitle =
    isWindows || serverInfo?.isWindows
      ? t('fileTransfer.revealInExplorer')
      : t('fileTransfer.revealInFinder');

  const handleOpenInFinder = useCallback(async (filename?: string) => {
    if (!canRevealInFileManager) return;
    const isWin = isWindows || serverInfo?.isWindows || serverInfo?.platform === 'win32';
    const forbiddenError = t('fileTransfer.revealHostOnly');
    const fallbackError = isWin
      ? t('fileTransfer.revealInExplorerFailed')
      : t('fileTransfer.revealInFinderFailed');
    const networkError = t('fileTransfer.openFileManagerFailed');
    const unavailableError = t('errors.featureUnavailable');
    const result = await requestHostAction(
      '/api/open-in-finder',
      filename ? { filename } : {},
      {
        forbiddenError,
        fallbackError,
        networkError,
        unavailableError,
      }
    );
    if (result.ok) {
      showToast(
        isWin ? t('fileTransfer.revealedInExplorer') : t('fileTransfer.revealedInFinder'),
        'info'
      );
    } else {
      const errMsg = result.error || networkError;
      const isLocalizedFallback =
        errMsg === forbiddenError ||
        errMsg === fallbackError ||
        errMsg === networkError ||
        errMsg === unavailableError;
      showToast(
        errMsg,
        'error',
        isLocalizedFallback ? undefined : { lang: getFallbackLang(locale, true) }
      );
    }
  }, [canRevealInFileManager, isWindows, locale, serverInfo?.isWindows, serverInfo?.platform, showToast, t]);

  const activeOpenedFolder =
    openedFolder && allFiles.some((f) => f.isDirectory && f.name === openedFolder.name)
      ? openedFolder
      : null;

  const fetchFolderManifest = useCallback(
    async (folder: VaultFileItem, isCancelled?: () => boolean) => {
      try {
        const res = await fetch(serverUrl(`/api/folder-manifest/${encodeURIComponent(folder.name)}`), {
          headers: getAuthHeaders({ Accept: 'application/json' }),
        });
        if (isCancelled?.()) return null;
        if (!res.ok) {
          const errData = await res.json().catch(() => ({}));
          const serverError = typeof errData.error === 'string' && errData.error.trim() ? errData.error.trim() : '';
          showToast(
            serverError || t('fileTransfer.openFolderFailed'),
            'error',
            serverError ? { lang: getFallbackLang(locale, true) } : undefined
          );
          return null;
        }
        const data = (await res.json()) as {
          folderName: string;
          totalBytes: number;
          files: Array<{ relativePath: string; size: number; url: string }>;
        };
        if (isCancelled?.()) return null;
        return {
          name: data.folderName || folder.name,
          archivePath: folder.path,
          totalBytes: Number.isFinite(Number(data.totalBytes)) ? Number(data.totalBytes) : folder.size || 0,
          files: (Array.isArray(data.files) ? data.files : []).map((entry) => ({
            name: entry.relativePath,
            size: entry.size,
            path: entry.url,
            isDirectory: false,
          })),
        };
      } catch {
        if (!isCancelled?.()) {
          showToast(t('fileTransfer.loadFolderFailed'), 'error');
        }
        return null;
      }
    },
    [locale, showToast, t]
  );

  const handleOpenFolder = useCallback(
    async (folder: VaultFileItem) => {
      if (!folder.isDirectory) return;
      setLoadingFolderName(folder.name);
      try {
        const opened = await fetchFolderManifest(folder);
        if (opened) {
          setSelectedFiles(new Set());
          setShowBulkConfirm(false);
          setOpenedFolder(opened);
        }
      } finally {
        setLoadingFolderName(null);
      }
    },
    [fetchFolderManifest, setOpenedFolder]
  );

  useEffect(() => {
    if (!pendingFolderToOpen || !pendingFolderToOpen.isDirectory) return;
    let cancelled = false;
    fetchFolderManifest(pendingFolderToOpen, () => cancelled)
      .then((opened) => {
        if (cancelled || !opened) return;
        setSelectedFiles(new Set());
        setShowBulkConfirm(false);
        setOpenedFolder(opened);
      })
      .finally(() => {
        if (!cancelled) {
          onPendingFolderConsumed?.();
        }
      });
    return () => {
      cancelled = true;
    };
  }, [pendingFolderToOpen, onPendingFolderConsumed, fetchFolderManifest]);

  const handleSafeDownload = useCallback(
    (
      url: string,
      filename: string,
      fileSize?: number,
      trackingKey?: string
    ) => {
      enqueueDownload({
        path: url,
        filename,
        fileSize,
        trackingKey: trackingKey || filename,
        mobileTurboParallel,
      });
    },
    [enqueueDownload, mobileTurboParallel]
  );

  const handleDecryptAndSave = async (e: React.SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!decryptTarget || isDecrypting) return;
    const target = decryptTarget;

    await decryptAndSave({
      cacheKey: target.path,
      fallbackName: target.name,
      fallbackTotalBytes: target.size,
      acquireSaveHandleInGesture: true,
      emptyPassphraseError: 'Enter the passphrase used to encrypt this file.',
      fetchCiphertext: async (signal) => {
        const dlToken = await ensureDownloadToken().catch(() => '');
        const separator = target.path.includes('?') ? '&' : '?';
        const fetchPath = dlToken
          ? `${target.path}${separator}dlToken=${encodeURIComponent(dlToken)}`
          : target.path;
        const res = await fetch(serverUrl(fetchPath), { headers: getAuthHeaders(), signal });
        if (!res.ok) {
          throw new Error(`Failed to fetch encrypted file (${res.status})`);
        }
        return res;
      },
      onSuccess: ({ decrypted, blobUrl, durationMs, totalBytes, deliveryMode }) => {
        recordCompletedDownload({
          filename: decrypted.name,
          totalBytes: totalBytes ?? decrypted.bytes.byteLength,
          durationMs,
          mode: deliveryMode === 'direct_disk' ? 'disk' : 'parallel',
          blobUrl: blobUrl || undefined,
          mimeType: decrypted.mimeType,
          saveHint: deliveryMode === 'direct_disk'
            ? 'Saved to chosen location'
            : (isMobile ? mobileSaveHint : 'Browser Downloads folder'),
          isEncryptedSource: true,
          encryptedSource: {
            path: target.path,
            name: target.name,
            size: target.size,
          },
        });
        showToast(t('shareDownload.unlockedAndSaved', { name: decrypted.name }), 'success');
        resetDecrypt();
        setDecryptTarget(null);
      },
    });
  };

  const vaultFileIndex = useMemo(() => {
    const baseIndex = indexVaultFiles(allFiles);
    const entries: VaultRowEntry[] = new Array(baseIndex.entries.length);
    for (let i = 0; i < baseIndex.entries.length; i += 1) {
      const base = baseIndex.entries[i];
      const { file, classification, nameLower } = base;
      const isDirectory = !!file.isDirectory;
      const isEncrypted = !isDirectory && isEncryptedPayloadFilename(file.name);
      const canPreview = isPreviewableFile(file.name, isDirectory);
      const downloadKey = isDirectory ? `${file.name}.zip` : file.name;
      const gridImageKey = getGridImageKey(file.name, file.modifiedAt, file.size);
      const canRequestThumbnail = canRequestGridThumbnail(file.name, isDirectory);
      entries[i] = {
        file,
        classification,
        nameLower,
        isDirectory,
        isEncrypted,
        canPreview,
        downloadKey,
        gridImageKey,
        canRequestThumbnail,
      };
    }
    return {
      entries,
      folderCount: baseIndex.folderCount,
      mediaCount: baseIndex.mediaCount,
      docCount: baseIndex.docCount,
    };
  }, [allFiles]);
  const { folderCount, mediaCount, docCount } = vaultFileIndex;

  const hasFolders = folderCount > 0;
  const hasMedia = mediaCount > 0;
  const hasDocs = docCount > 0;
  const filterTabIds = useMemo<FilterCategory[]>(
    () => [
      'all',
      ...(hasFolders ? (['folders'] as const) : []),
      ...(hasMedia ? (['media'] as const) : []),
      ...(hasDocs ? (['docs'] as const) : []),
    ],
    [hasFolders, hasMedia, hasDocs]
  );
  const activeFilterTabId: FilterCategory = filterTabIds.includes(activeCategory)
    ? activeCategory
    : 'all';
  const trimmedSearchQuery = normalizeVaultSearchQuery(searchQuery);

  const { filteredEntries, filteredFiles } = useMemo(() => {
    const entries = filterIndexedVaultFiles(
      vaultFileIndex.entries,
      activeFilterTabId,
      trimmedSearchQuery
    );
    return {
      filteredEntries: entries,
      filteredFiles:
        entries === vaultFileIndex.entries
          ? allFiles
          : entries.map((entry) => entry.file),
    };
  }, [vaultFileIndex.entries, activeFilterTabId, trimmedSearchQuery, allFiles]);

  const visibleSelectedFiles = useMemo(
    () => getVisibleSelectedFiles(selectedFiles, filteredFiles),
    [selectedFiles, filteredFiles]
  );

  const [prevSelectionScope, setPrevSelectionScope] = useState<{
    category: FilterCategory;
    query: string;
    files: VaultFileItem[];
  }>({
    category: activeFilterTabId,
    query: trimmedSearchQuery,
    files: allFiles,
  });
  if (
    prevSelectionScope.category !== activeFilterTabId ||
    prevSelectionScope.query !== trimmedSearchQuery ||
    prevSelectionScope.files !== allFiles
  ) {
    setPrevSelectionScope({
      category: activeFilterTabId,
      query: trimmedSearchQuery,
      files: allFiles,
    });
    const pruned = pruneSelectedFilesToVisible(selectedFiles, filteredFiles);
    if (pruned !== selectedFiles) {
      setSelectedFiles(pruned);
    }
    if (pruned.size === 0 && showBulkConfirm) {
      setShowBulkConfirm(false);
    }
  }

  const handleClearSearch = useCallback(() => {
    setSearchQuery('');
    scheduleFocus(() => searchInputRef.current);
  }, [scheduleFocus]);

  useEffect(() => {
    if (!trimmedSearchQuery) {
      if (!hasSearchedRef.current) return;
      const timer = window.setTimeout(() => {
        hasSearchedRef.current = false;
        setSearchStatusMessage(
          t(
            filteredFiles.length === 1
              ? 'fileTransfer.searchClearedSingle'
              : 'fileTransfer.searchClearedPlural',
            { count: filteredFiles.length }
          )
        );
      }, VAULT_SEARCH_ANNOUNCE_DEBOUNCE_MS);
      return () => window.clearTimeout(timer);
    }

    hasSearchedRef.current = true;
    const timer = window.setTimeout(() => {
      if (filteredFiles.length === 0) {
        setSearchStatusMessage(
          t('fileTransfer.searchNoMatches', { query: trimmedSearchQuery })
        );
      } else {
        setSearchStatusMessage(
          t(
            filteredFiles.length === 1
              ? 'fileTransfer.searchMatchesSingle'
              : 'fileTransfer.searchMatchesPlural',
            { count: filteredFiles.length }
          )
        );
      }
    }, VAULT_SEARCH_ANNOUNCE_DEBOUNCE_MS);

    return () => window.clearTimeout(timer);
  }, [trimmedSearchQuery, filteredFiles.length, t]);

  const openBulkShareModal = () => {
    const selectedItems: ShareLinkTarget[] = getVisibleSelectedItems(
      visibleSelectedFiles,
      filteredFiles
    ).map((f) => ({
      relPath: f.name,
      name: f.name,
      size: f.size,
      isDirectory: f.isDirectory,
      fileCount: f.fileCount,
    }));
    if (selectedItems.length === 0) return;
    setShareModalConfig({ mode: 'send', items: selectedItems });
  };

  const toggleSelectAll = () => {
    setSelectedFiles((prev) => computeToggleSelectAll(prev, filteredFiles));
  };

  const executeBulkDelete = async (): Promise<boolean> => {
    const toDelete = getBulkDeleteFilenames(visibleSelectedFiles, filteredFiles);
    if (toDelete.length === 0) return true;
    setIsBulkDeleting(true);
    let totalDeleted = 0;
    const deletedNames: string[] = [];
    let failedError: string | null = null;
    let failedErrorIsServer = false;
    const pruneDeletedSelection = () => {
      onOptimisticRemove(deletedNames);
      setSelectedFiles((prev) => {
        const next = new Set(prev);
        for (const name of deletedNames) next.delete(name);
        return next;
      });
    };
    try {
      const headers = getAuthHeaders({ 'Content-Type': 'application/json' });
      for (let i = 0; i < toDelete.length; i += MAX_BULK_DELETE_FILES) {
        const chunk = toDelete.slice(i, i + MAX_BULK_DELETE_FILES);
        const res = await fetch(serverUrl('/api/files/bulk-delete'), {
          method: 'POST',
          headers,
          body: JSON.stringify({ filenames: chunk }),
        });

        if (res.ok) {
          const data = await res.json();
          const chunkDeleted = Array.isArray(data.deleted) ? data.deleted : chunk;
          deletedNames.push(...chunkDeleted);
          totalDeleted += typeof data.deletedCount === 'number' ? data.deletedCount : chunkDeleted.length;
        } else {
          const data = await res.json().catch(() => ({}));
          const serverError = typeof data.error === 'string' && data.error.trim() ? data.error.trim() : '';
          failedErrorIsServer = Boolean(serverError);
          failedError = serverError || t('fileTransfer.bulkDeleteFailed');
          break;
        }
      }

      if (deletedNames.length > 0) {
        pruneDeletedSelection();
      }

      if (!failedError || deletedNames.length > 0) {
        onRefreshFiles();
      }

      if (failedError) {
        const errorMessage =
          totalDeleted > 0
            ? t('fileTransfer.bulkDeletePartialError', { count: totalDeleted, error: failedError })
            : failedError;
        showToast(
          errorMessage,
          'error',
          totalDeleted === 0 && failedErrorIsServer ? { lang: getFallbackLang(locale, true) } : undefined
        );
        throw new Error(errorMessage);
      }

      const deletedCount = totalDeleted || toDelete.length;
      showToast(
        t(deletedCount === 1 ? 'fileTransfer.bulkDeletedOne' : 'fileTransfer.bulkDeletedMany', {
          count: deletedCount,
        }),
        'info'
      );
      setSelectedFiles(new Set());
      return true;
    } catch (err) {
      if (deletedNames.length > 0 && !failedError) {
        pruneDeletedSelection();
        onRefreshFiles();
      }
      if (failedError && err instanceof Error) {
        throw err;
      }
      const fallbackError = t('fileTransfer.bulkDeleteError');
      showToast(fallbackError, 'error');
      throw new Error(fallbackError);
    } finally {
      setIsBulkDeleting(false);
    }
  };

  const totalVaultSize = useMemo(
    () => allFiles.reduce((sum, f) => sum + (Number(f.size) || 0), 0),
    [allFiles]
  );

  const filterTabs: { id: FilterCategory; label: string }[] = [
    { id: 'all', label: t('fileTransfer.filterAll', { count: allFiles.length }) },
    ...(folderCount > 0 ? [{ id: 'folders' as const, label: t('fileTransfer.filterFolders', { count: folderCount }) }] : []),
    ...(mediaCount > 0 ? [{ id: 'media' as const, label: t('fileTransfer.filterMedia', { count: mediaCount }) }] : []),
    ...(docCount > 0 ? [{ id: 'docs' as const, label: t('fileTransfer.filterDocs', { count: docCount }) }] : []),
  ];
  const hasFilterTabs = !activeOpenedFolder && allFiles.length > 0;

  const {
    getTabListProps: getFilterTabListProps,
    getTabProps: getFilterTabProps,
    getTabPanelProps: getFilterTabPanelProps,
  } = useTabList<FilterCategory>({
    tabs: filterTabIds,
    activeTab: activeFilterTabId,
    onChange: setActiveCategory,
    labelKey: 'fileTransfer.filterTabsAria',
    panelMode: 'shared',
  });

  const vaultPathLabel = (serverInfo?.downloadsDir || '~/Downloads/AirBridge')
    .replace(/^\/Users\/[^/]+/, '~')
    .replace(/^[a-zA-Z]:\\Users\\[^\\]+/i, '~');

  return (
    <div className="w-full space-y-3.5">
      {/* Row 1: Calm unified header (left identity, right primary actions + options popover) */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 min-w-0">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 min-w-0">
          <h2 className="font-display text-sm font-bold tracking-tight" style={{ color: 'var(--text-primary)' }}>
            {t('fileTransfer.sharedVault')}
          </h2>
          <span className="text-xs font-mono tabular-nums" style={{ color: 'var(--text-tertiary)' }}>
            {t('fileTransfer.itemsCount', { count: allFiles.length })}
            {allFiles.length > 0 ? ` · ${formatByteCount(totalVaultSize)}` : ''}
          </span>
          {serverInfo?.isHost && onUpdateVaultDestination && canUpdateVaultDestination ? (
            <button
              type="button"
              onClick={openFolderModal}
              data-testid="vault-folder-pill"
              className="apple-press inline-flex items-center gap-1.5 h-7 px-2 rounded-lg text-[11px] font-mono transition-colors max-w-full cursor-pointer hover:bg-black/[0.04] dark:hover:bg-white/[0.05]"
              style={{
                color: 'var(--text-tertiary)',
                border: '1px solid var(--border)',
              }}
              title={t('fileTransfer.hostSaveFolderTitle', { folder: serverInfo.downloadsDir || vaultPathLabel })}
            >
              <Folder className="w-3 h-3 shrink-0" />
              <span dir="ltr" className="truncate max-w-[160px] sm:max-w-[210px]" style={{ color: 'var(--text-secondary)' }}>
                {vaultPathLabel}
              </span>
              <span className="font-sans font-medium shrink-0">
                {t('header.changeFolder')}
              </span>
            </button>
          ) : (
            <span
              className="hidden md:inline-flex items-center gap-1.5 h-7 px-2 rounded-lg text-[11px] font-mono truncate max-w-[240px]"
              style={{
                border: '1px solid var(--border)',
                color: 'var(--text-tertiary)',
              }}
              title={serverInfo?.downloadsDir || vaultPathLabel}
            >
              <Folder className="w-3 h-3 shrink-0" />
              <span dir="ltr" className="truncate">{vaultPathLabel}</span>
            </span>
          )}
          {isMobile && (
            <span className="w-full text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
              {t('fileTransfer.savesTo', { hint: mobileSaveHint })}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 flex-wrap">
          <button
            type="button"
            onClick={() => setIsActiveLinksOpen((prev) => !prev)}
            {...createPrefetchHandlers(LazyActiveLinksDrawer.preload)}
            aria-expanded={isActiveLinksOpen}
            className="apple-press inline-flex items-center gap-1.5 h-8 px-2.5 rounded-lg text-xs font-medium transition-colors"
            style={
              activeShareLinks.length > 0 || isActiveLinksOpen
                ? {
                    background: 'var(--accent-soft)',
                    color: 'var(--accent)',
                    border: '1px solid var(--accent)',
                  }
                : {
                    background: 'transparent',
                    color: 'var(--text-secondary)',
                    border: '1px solid var(--border)',
                  }
            }
            title={t('shareLink.activeLinks')}
          >
            <span
              className={`w-1.5 h-1.5 rounded-full ${
                activeShareLinks.length > 0 ? 'bg-emerald-500' : 'bg-zinc-400'
              }`}
              aria-hidden="true"
            />
            <span>{t('fileTransfer.activeLinks')} ({activeShareLinks.length})</span>
            {pendingShareRequestCount > 0 && (
              <span
                className="inline-flex items-center px-1.5 py-0.5 rounded-full text-[10px] font-semibold leading-none"
                style={{
                  background: 'rgba(245, 158, 11, 0.16)',
                  border: '1px solid rgba(245, 158, 11, 0.35)',
                  color: 'var(--status-warning-text)',
                }}
              >
                {t('fileTransfer.pendingCount', { count: pendingShareRequestCount })}
              </span>
            )}
          </button>

          {allFiles.length > 0 && (
            <VaultArchiveDownloadButton
              totalVaultSize={totalVaultSize}
              label={t('fileTransfer.downloadZip')}
              onDownload={handleSafeDownload}
            />
          )}

          <button
            type="button"
            onClick={() => setShowSnippetModal(true)}
            disabled={!canCreateSnippet}
            {...createPrefetchHandlers(() =>
              Promise.all([
                LazyTextSnippetModal.preload(),
                LazyShareLinkModal.preload(),
              ]).then(() => undefined)
            )}
            data-testid="new-text-snippet-btn"
            className="ab-btn ab-btn-ghost h-8 px-2.5 text-xs disabled:opacity-50 disabled:cursor-not-allowed"
            title={
              canCreateSnippet
                ? t('textSnippet.toolbarTitle')
                : t('textSnippet.uploadsDisabledTitle')
            }
          >
            <FilePlus2 className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent)' }} aria-hidden="true" />
            <span className="hidden sm:inline">{t('fileTransfer.newTextSnippet')}</span>
          </button>

          {/* Compact Options Popover for secondary controls (Finder, Receive Link, Auto-Save, Collisions) */}
          <div ref={vaultMenuRef} className="relative">
            <button
              ref={vaultMenuTriggerRef}
              type="button"
              onClick={() => setIsVaultMenuOpen((prev) => !prev)}
              {...createPrefetchHandlers(LazyVaultOptionsPopover.preload)}
              aria-expanded={isVaultMenuOpen}
              aria-label={t('fileTransfer.moreOptions')}
              title={t('fileTransfer.moreOptions')}
              className="ab-btn ab-btn-ghost h-8 w-8 p-0 text-xs relative"
              style={
                isVaultMenuOpen
                  ? {
                      background: 'var(--surface-alt)',
                      borderColor: 'var(--border-hover)',
                      color: 'var(--text-primary)',
                    }
                  : undefined
              }
            >
              <SlidersHorizontal className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              {autoReceiveDrops && (
                <span
                  className="w-1.5 h-1.5 rounded-full bg-emerald-500 absolute top-1.5 end-1.5"
                  aria-hidden="true"
                />
              )}
            </button>

            <AnimatePresence>
              {isVaultMenuOpen && (
                <Suspense fallback={<InlineLoadingShell title={t('fileTransfer.moreOptions')} />}>
                  <VaultOptionsPopover
                    serverInfo={serverInfo}
                    isWindows={isWindows}
                    isMobile={isMobile}
                    isIos={isIos}
                    canRevealInFileManager={canRevealInFileManager}
                    canUpdateRoomSettings={canUpdateRoomSettings}
                    hasUpdateRoomSettings={Boolean(onUpdateRoomSettings)}
                    autoReceiveDrops={autoReceiveDrops}
                    collisionPolicy={collisionPolicy}
                    isUpdatingPolicy={isUpdatingPolicy}
                    mobileTurboParallel={mobileTurboParallel}
                    onClose={() => setIsVaultMenuOpen(false)}
                    onOpenReceiveLink={() => setShareModalConfig({ mode: 'receive' })}
                    onOpenInFinder={handleOpenInFinder}
                    onToggleAutoReceiveDrops={onToggleAutoReceiveDrops}
                    onCollisionPolicyChange={handleCollisionPolicyChange}
                    onToggleMobileTurboParallel={onToggleMobileTurboParallel}
                  >
                    {idleHttpsSwitchUrl && (
                      <button
                        type="button"
                        data-testid="vault-switch-to-https-btn"
                        disabled={hasActiveTransfers}
                        onClick={() => {
                          if (getActiveTransferCount() > 0) return;
                          setIsVaultMenuOpen(false);
                          setShowHttpsSwitchConfirm(true);
                        }}
                        className="apple-press w-full flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg text-xs font-medium text-start transition-colors hover:bg-black/[0.04] dark:hover:bg-white/[0.05] disabled:opacity-50 disabled:cursor-not-allowed"
                        style={{ color: 'var(--accent)' }}
                        title={
                          hasActiveTransfers
                            ? t('fileTransfer.finishTransfersBeforeHttps')
                            : t('fileTransfer.switchToHttpsTooltip')
                        }
                      >
                        <span className="inline-flex items-center gap-2.5 min-w-0">
                          <Lock className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                          <span className="truncate">{t('shareDownload.switchToHttps')}</span>
                        </span>
                      </button>
                    )}
                  </VaultOptionsPopover>
                </Suspense>
              )}
            </AnimatePresence>
          </div>
        </div>
      </div>

      {/* Filter Tabs + Search + View Switcher (keeps List/Grid aligned instead of wrapping) */}
      {(hasFilterTabs || (!activeOpenedFolder && allFiles.length > 0)) && (
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          {hasFilterTabs ? (
            <div
              {...getFilterTabListProps()}
              className="relative flex items-center gap-4 border-b sm:border-b-0 overflow-x-auto scrollbar-none pb-1 sm:pb-0"
              style={{ borderColor: 'var(--border)' }}
            >
              <SlidingIndicator
                activeKey={activeFilterTabId}
                measureKey={filterTabs.map((tab) => `${tab.id}:${tab.label}`).join('|')}
                variant="underline"
                className="rounded-full"
                style={{ background: 'var(--accent)' }}
                stiffness={520}
                damping={36}
              />
              {filterTabs.map((tab) => {
                const active = activeFilterTabId === tab.id;
                return (
                  <button
                    key={tab.id}
                    {...getFilterTabProps(tab.id)}
                    data-sliding-active={active ? 'true' : undefined}
                    className="apple-press relative z-10 pb-2 text-xs transition-colors shrink-0"
                    style={{
                      color: active ? 'var(--text-primary)' : 'var(--text-tertiary)',
                      fontWeight: active ? 600 : 500,
                    }}
                  >
                    {tab.label}
                  </button>
                );
              })}
            </div>
          ) : (
            <div />
          )}

          <div className="flex items-center gap-2 w-full sm:w-auto shrink-0">
            {hasFilterTabs && (
              <div className="relative flex-1 sm:w-60 sm:flex-none">
                <Search
                  className="pointer-events-none absolute start-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5"
                  style={{ color: 'var(--text-tertiary)' }}
                  aria-hidden="true"
                />
                <input
                  ref={searchInputRef}
                  type="text"
                  placeholder={t('fileTransfer.searchPlaceholder')}
                  aria-label={t('fileTransfer.searchAriaLabel')}
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  className={`ab-input ps-9 ${trimmedSearchQuery ? 'pe-9' : 'pe-3'} h-9 text-xs`}
                />
                {trimmedSearchQuery && (
                  <button
                    type="button"
                    onClick={handleClearSearch}
                    data-testid="vault-search-clear"
                    className="absolute end-1 top-1/2 -translate-y-1/2 w-7 h-7 min-w-6 min-h-6 rounded-md flex items-center justify-center transition-colors hover:bg-black/[0.06] dark:hover:bg-white/[0.08]"
                    style={{ color: 'var(--text-tertiary)' }}
                    aria-label={t('fileTransfer.clearSearch')}
                  >
                    <X className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                )}
                <span
                  role="status"
                  aria-live="polite"
                  aria-atomic="true"
                  className="sr-only"
                  data-testid="vault-search-status"
                >
                  {searchStatusMessage}
                </span>
              </div>
            )}

            {!activeOpenedFolder && allFiles.length > 0 && (
              <div
                className="relative flex items-center p-0.5 rounded-lg shrink-0"
                style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
              >
                <SlidingIndicator
                  activeKey={viewMode}
                  className="rounded-md bg-[var(--accent)]"
                  stiffness={520}
                  damping={36}
                />
                <button
                  type="button"
                  onClick={() => setViewMode('table')}
                  data-sliding-active={viewMode === 'table' ? 'true' : undefined}
                  aria-label={t('fileTransfer.listView')}
                  aria-pressed={viewMode === 'table'}
                  className={VAULT_VIEW_TOGGLE_CLASS}
                  style={{
                    color: viewMode === 'table' ? 'var(--accent-on)' : 'var(--text-tertiary)',
                  }}
                  title={t('fileTransfer.listView')}
                >
                  <List className="w-3.5 h-3.5 relative z-10" />
                </button>
                <button
                  type="button"
                  onClick={() => setViewMode('grid')}
                  data-sliding-active={viewMode === 'grid' ? 'true' : undefined}
                  aria-label={t('fileTransfer.gridView')}
                  aria-pressed={viewMode === 'grid'}
                  className={VAULT_VIEW_TOGGLE_CLASS}
                  style={{
                    color: viewMode === 'grid' ? 'var(--accent-on)' : 'var(--text-tertiary)',
                  }}
                  title={t('fileTransfer.gridView')}
                >
                  <LayoutGrid className="w-3.5 h-3.5 relative z-10" />
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Contextual Bulk Action Bar (root vault only) */}
      <AnimatePresence>
      {!activeOpenedFolder && visibleSelectedFiles.size > 0 && (
        <m.div
          initial={{ opacity: 0, y: -6 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -6 }}
          transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
          data-testid="vault-bulk-action-bar"
          className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 rounded-xl"
          style={{ background: 'var(--accent-soft)', border: '1px solid var(--border)' }}
        >
          <div className="flex items-center gap-2.5 flex-wrap">
            <button
              type="button"
              onClick={toggleSelectAll}
              className="flex items-center gap-2 text-xs font-medium"
              style={{ color: 'var(--text-primary)' }}
            >
              <CheckSquare className="w-4 h-4 shrink-0" style={{ color: 'var(--accent)' }} />
              <span>{t('fileTransfer.selectedCount', { count: visibleSelectedFiles.size })}</span>
            </button>
            <span className="text-xs" style={{ color: 'var(--text-secondary)' }}>
              {t('fileTransfer.visibleItemsOnly')}
            </span>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setSelectedFiles(new Set())}
              className="text-xs font-medium px-2 py-1"
              style={{ color: 'var(--text-secondary)' }}
            >
              {t('common.clear')}
            </button>
            <button
              type="button"
              onClick={openBulkShareModal}
              {...createPrefetchHandlers(LazyShareLinkModal.preload)}
              className="apple-press flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--accent-on)] shadow-sm transition-colors"
            >
              <Link2 className="w-3.5 h-3.5" />
              <span>{t('common.share')} ({visibleSelectedFiles.size})</span>
            </button>
            <button
              type="button"
              onClick={() => setShowBulkConfirm(true)}
              disabled={isBulkDeleting}
              className="apple-press flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-rose-600 hover:bg-rose-700 text-white disabled:opacity-50"
            >
              {isBulkDeleting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Trash2 className="w-3.5 h-3.5" />}
              <span>{t('common.delete')} ({visibleSelectedFiles.size})</span>
            </button>
          </div>
        </m.div>
      )}
      </AnimatePresence>

      {/* Dismissible banner: active iOS screen-lock notice or idle plain-HTTP HTTPS upgrade prompt */}
      {(() => {
        const showIosNotice = isIos && hasActiveTransfers && !isIosAwakeNoticeDismissed && wakeLockStatus !== 'pending';
        const showHttpNotice = Boolean(idleHttpsSwitchUrl) && !hasActiveTransfers && !isHttpsBannerDismissed;
        if (!showIosNotice && !showHttpNotice) return null;
        return (
          <div
            role={showIosNotice ? 'status' : undefined}
            data-testid={showIosNotice ? 'ios-transfer-awake-banner' : 'http-upgrade-https-banner'}
            className="mb-3 px-3 py-2 rounded-xl flex items-center justify-between gap-2 text-xs"
            style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
          >
            <div className="flex items-center gap-2 min-w-0">
              <Lock className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent)' }} aria-hidden="true" />
              <span style={{ color: 'var(--text-secondary)' }}>
                {showIosNotice
                  ? isInsecureContext
                    ? t('fileTransfer.iosKeepAwakeHttp')
                    : wakeLockStatus === 'active'
                      ? t('fileTransfer.iosWakeLockActive')
                      : t('fileTransfer.iosKeepAwakeFallback')
                  : t('fileTransfer.httpUpgradeBanner')}
              </span>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              {showHttpNotice && (
                <button
                  type="button"
                  data-testid="banner-switch-to-https-btn"
                  onClick={() => {
                    if (getActiveTransferCount() > 0) return;
                    setShowHttpsSwitchConfirm(true);
                  }}
                  className="font-semibold text-ab-accent hover:underline px-1.5 min-h-6 inline-flex items-center rounded-md"
                >
                  {t('shareDownload.switchToHttps')}
                </button>
              )}
              <button
                type="button"
                data-testid={showIosNotice ? 'dismiss-ios-awake-banner-btn' : 'dismiss-https-banner-btn'}
                aria-label={t('common.dismiss')}
                onClick={() =>
                  showIosNotice ? setIsIosAwakeNoticeDismissed(true) : setIsHttpsBannerDismissed(true)
                }
                className="min-h-6 min-w-6 inline-flex items-center justify-center rounded-md transition-colors hover:bg-black/[0.06] dark:hover:bg-white/[0.08]"
                style={{ color: 'var(--text-tertiary)' }}
              >
                <X className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            </div>
          </div>
        );
      })()}

      {/* Stale-cache error banner when showing cached vault items */}
      {!activeOpenedFolder && vaultStatus === 'stale_error' && (
        <AsyncStateNotice
          variant="stale"
          title={t('fileTransfer.vaultStaleErrorTitle')}
          description={t('fileTransfer.vaultStaleErrorHint')}
          detail={vaultError}
          onRetry={onRetryVault ?? onRefreshFiles}
          isRetrying={isRefreshingVault}
          testId="vault-stale-error-banner"
        />
      )}

      {/* Folder Browser (extracted self-contained component) */}
      {activeOpenedFolder ? (
        <Suspense
          fallback={
            <TabLoadingShell
              title={activeOpenedFolder.name}
              onCancel={() => setOpenedFolder(null)}
              cancelLabel={t('folderBrowser.backToVault')}
            />
          }
        >
          <FolderBrowser
            key={activeOpenedFolder.name}
            folder={activeOpenedFolder}
            localDownloadTimings={mergedDownloadTimings}
            isDecrypting={isDecrypting}
            decryptTargetPath={decryptTarget?.path ?? null}
            decryptStage={decryptStage}
            decryptProgress={decryptProgress}
            onBack={handleCloseFolder}
            onUpdateFolder={setOpenedFolder}
            onDownload={handleSafeDownload}
            onPreviewFile={setPreviewFile}
            onDecryptFile={openDecryptModal}
            onShareFile={openSingleShareModal}
            activeLinkPaths={activeLinkPaths}
            showToast={showToast}
            onRefreshVault={onRefreshFiles}
          />
        </Suspense>
      ) : vaultStatus === 'loading' && allFiles.length === 0 ? (
        <AsyncStateNotice
          variant="skeleton"
          title={t('fileTransfer.vaultLoading')}
          skeletonLayout={viewMode === 'grid' ? 'grid' : 'list'}
          testId="vault-loading-skeleton"
        />
      ) : vaultStatus === 'error' && allFiles.length === 0 ? (
        <AsyncStateNotice
          variant="error"
          title={t('fileTransfer.vaultLoadErrorTitle')}
          detail={vaultError}
          onRetry={onRetryVault ?? onRefreshFiles}
          isRetrying={isRefreshingVault}
          testId="vault-error-card"
        />
      ) : allFiles.length === 0 ? (
        <div {...(hasFilterTabs ? getFilterTabPanelProps() : {})}>
          <AsyncStateNotice
            variant="empty"
            title={t('fileTransfer.vaultEmpty')}
            description={t('fileTransfer.vaultEmptyHint')}
            testId="vault-empty-state"
          />
        </div>
      ) : filteredFiles.length === 0 ? (
        <div
          {...(hasFilterTabs ? getFilterTabPanelProps() : {})}
          data-testid="vault-no-matches-state"
          className="py-10 px-4 text-center rounded-2xl flex flex-col items-center gap-2"
          style={{ background: 'var(--surface)', border: '1px solid var(--border)' }}
        >
          <div
            className="w-10 h-10 rounded-xl flex items-center justify-center mb-1"
            style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
          >
            <Search className="w-5 h-5" style={{ color: 'var(--text-tertiary)' }} aria-hidden="true" />
          </div>
          <p className="text-sm font-medium" style={{ color: 'var(--text-secondary)' }}>
            {t('folderBrowser.noMatchingFilesTitle')}
          </p>
          <p className="text-xs max-w-sm" style={{ color: 'var(--text-tertiary)' }}>
            {t('fileTransfer.noMatchingFilesDesc', { query: trimmedSearchQuery })}
          </p>
          <button
            type="button"
            onClick={handleClearSearch}
            data-testid="vault-clear-search-btn"
            className="ab-btn ab-btn-ghost h-8 px-3 text-xs mt-2"
          >
            <X className="w-3.5 h-3.5" aria-hidden="true" />
            <span>{t('fileTransfer.clearSearch')}</span>
          </button>
        </div>
      ) : viewMode === 'table' ? (
        <div
          {...(hasFilterTabs ? getFilterTabPanelProps() : {})}
          className="rounded-2xl divide-y"
          style={{ border: '1px solid var(--border)', borderColor: 'var(--border)' }}
        >
          {filteredEntries.map((entry) => {
            const { file, downloadKey } = entry;
            const isThisDecrypting = isDecrypting && decryptTarget?.path === file.path;

            return (
              <VaultTableRow
                key={file.name}
                entry={entry}
                isSelected={visibleSelectedFiles.has(file.name)}
                isEditing={renamingItem === file.name}
                isOpeningFolder={loadingFolderName === file.name}
                isDecrypting={isThisDecrypting}
                decryptStage={isThisDecrypting ? decryptStage : 'idle'}
                decryptProgress={isThisDecrypting ? decryptProgress : null}
                timing={mergedDownloadTimings[downloadKey] || mergedDownloadTimings[file.name]}
                activeLinkPaths={activeLinkPaths}
                encryptedMenuCloseSignal={encryptedMenuCloseSignal}
                canRevealInFileManager={canRevealInFileManager}
                revealTitle={revealTitle}
                onToggleSelect={toggleSelectFile}
                onStartRename={handleStartRename}
                onCancelRename={handleCancelRename}
                onRenamed={handleItemRenamed}
                onOpenFolder={handleOpenFolder}
                onPreview={setPreviewFile}
                onDecrypt={openDecryptModal}
                onDownload={handleSafeDownload}
                onShare={openSingleShareModal}
                onReveal={handleOpenInFinder}
                onDelete={handleRequestDelete}
                showToast={showToast}
              />
            );
          })}
        </div>
      ) : (
        <div
          {...(hasFilterTabs ? getFilterTabPanelProps() : {})}
          className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3"
        >
          {filteredEntries.map((entry) => {
            const { file, downloadKey, gridImageKey } = entry;
            const isThisDecrypting = isDecrypting && decryptTarget?.path === file.path;

            return (
              <VaultGridCard
                key={file.name}
                entry={entry}
                isSelected={visibleSelectedFiles.has(file.name)}
                isEditing={renamingItem === file.name}
                isOpeningFolder={loadingFolderName === file.name}
                isDecrypting={isThisDecrypting}
                decryptStage={isThisDecrypting ? decryptStage : 'idle'}
                decryptProgress={isThisDecrypting ? decryptProgress : null}
                useRawFallback={rawFallbackImages.has(gridImageKey)}
                isBrokenImage={brokenImages.has(gridImageKey)}
                timing={mergedDownloadTimings[downloadKey] || mergedDownloadTimings[file.name]}
                activeLinkPaths={activeLinkPaths}
                encryptedMenuCloseSignal={encryptedMenuCloseSignal}
                onToggleSelect={toggleSelectFile}
                onStartRename={handleStartRename}
                onCancelRename={handleCancelRename}
                onRenamed={handleItemRenamed}
                onOpenFolder={handleOpenFolder}
                onPreview={setPreviewFile}
                onDecrypt={openDecryptModal}
                onDownload={handleSafeDownload}
                onShare={openSingleShareModal}
                onDelete={handleRequestDelete}
                onGridImageError={handleGridImageError}
                showToast={showToast}
              />
            );
          })}
        </div>
      )}

      {previewFile && (
        <Suspense
          fallback={
            <ModalLoadingShell
              title={t('filePreview.title')}
              onClose={() => setPreviewFile(null)}
            />
          }
        >
          <FilePreviewModal
            file={previewFile}
            files={activeOpenedFolder ? activeOpenedFolder.files.map((entry) => ({ ...entry, name: entry.name.split('/').pop() || entry.name })) : filteredFiles}
            onSelectFile={setPreviewFile}
            onDownload={(f) => handleSafeDownload(f.path, f.isDirectory ? `${f.name}.zip` : f.name, f.size)}
            onClose={() => setPreviewFile(null)}
            showToast={showToast}
          />
        </Suspense>
      )}

      {shareModalConfig && (
        <Suspense
          fallback={
            <ModalLoadingShell
              title={shareModalConfig.mode === 'receive' ? t('shareLink.receiveTitle') : t('shareLink.title')}
              onClose={handleCloseShareModal}
            />
          }
        >
          {wrapWithShareLinksContext(
            <ShareLinkModal
              config={shareModalConfig}
              onClose={handleCloseShareModal}
              serverInfo={serverInfo}
              showToast={showToast}
            />
          )}
        </Suspense>
      )}

      {isActiveLinksOpen && (
        <Suspense
          fallback={
            <ModalLoadingShell
              title={t('shareLink.activeLinks')}
              variant="drawer"
              onClose={() => setIsActiveLinksOpen(false)}
            />
          }
        >
          {wrapWithShareLinksContext(
            <ActiveLinksDrawer
              isOpen={isActiveLinksOpen}
              onClose={() => setIsActiveLinksOpen(false)}
              serverInfo={serverInfo}
              onEditLink={handleEditShareLink}
              showToast={showToast}
            />
          )}
        </Suspense>
      )}

      <ConfirmModal
        isOpen={!!deleteTarget}
        title={deleteTarget?.isDirectory ? t('fileTransfer.deleteFolderTitle') : t('fileTransfer.deleteFileTitle')}
        message={
          deleteTarget?.isDirectory
            ? t('fileTransfer.deleteFolderMessage')
            : t('fileTransfer.deleteFileMessage')
        }
        itemName={deleteTarget?.name}
        itemType={deleteTarget?.isDirectory ? 'folder' : 'file'}
        confirmLabel={deleteTarget?.isDirectory ? t('fileTransfer.deleteFolderConfirm') : t('fileTransfer.deleteFileConfirm')}
        pendingLabel={t('fileTransfer.deleting')}
        onConfirm={async () => {
          if (!deleteTarget) return true;
          return executeDelete(deleteTarget.name);
        }}
        onClose={() => setDeleteTarget(null)}
      />

      <ConfirmModal
        isOpen={showBulkConfirm}
        title={t(
          visibleSelectedFiles.size === 1 ? 'fileTransfer.deleteBulkTitleSingle' : 'fileTransfer.deleteBulkTitlePlural',
          { count: visibleSelectedFiles.size }
        )}
        message={t('fileTransfer.deleteBulkMessage', { count: visibleSelectedFiles.size })}
        itemName={t('fileTransfer.deleteBulkItemName', { count: visibleSelectedFiles.size })}
        itemType="file"
        confirmLabel={t('fileTransfer.deleteBulkConfirm', { count: visibleSelectedFiles.size })}
        pendingLabel={t('fileTransfer.deleting')}
        onConfirm={executeBulkDelete}
        onClose={() => setShowBulkConfirm(false)}
      />

      <ConfirmModal
        isOpen={showHttpsSwitchConfirm && Boolean(idleHttpsSwitchUrl)}
        title={t('fileTransfer.switchToHttpsConfirmTitle')}
        message={t('fileTransfer.switchToHttpsConfirmMessage')}
        confirmLabel={t('shareDownload.switchToHttps')}
        isDestructive={false}
        onConfirm={() => {
          if (!idleHttpsSwitchUrl || getActiveTransferCount() > 0) return false;
          window.location.assign(idleHttpsSwitchUrl);
          return true;
        }}
        onClose={() => setShowHttpsSwitchConfirm(false)}
      />

      {decryptTarget && (
        <Suspense
          fallback={
            <ModalLoadingShell
              title={t('fileTransfer.unlockAndSaveTitle')}
              onClose={closeDecryptModal}
            />
          }
        >
          <VaultDecryptModal
            decryptTarget={decryptTarget}
            webCryptoReady={webCryptoReady}
            httpsSwitchUrl={httpsSwitchUrl}
            decryptPassphrase={decryptPassphrase}
            onPassphraseChange={setDecryptPassphrase}
            isDecrypting={isDecrypting}
            decryptStage={decryptStage}
            decryptProgress={decryptProgress}
            decryptError={decryptError}
            onSubmit={handleDecryptAndSave}
            onClose={closeDecryptModal}
          />
        </Suspense>
      )}

      {showSnippetModal && (
        <Suspense
          fallback={
            <ModalLoadingShell
              title={t('textSnippet.title')}
              onClose={() => setShowSnippetModal(false)}
            />
          }
        >
          <TextSnippetModal
            isOpen={showSnippetModal}
            onClose={() => setShowSnippetModal(false)}
            onSaved={(savedTarget) => {
              setShowSnippetModal(false);
              onRefreshFiles();
              openSingleShareModal(savedTarget);
            }}
            showToast={showToast}
          />
        </Suspense>
      )}

      {showFolderModal && (
        <Suspense
          fallback={
            <ModalLoadingShell
              title={t('fileTransfer.changeHostSaveFolderTitle')}
              onClose={() => setShowFolderModal(false)}
            />
          }
        >
          <VaultFolderModal
            initialFolder={serverInfo?.downloadsDir || ''}
            canPickFolder={Boolean(onPickVaultFolder) && isCapabilitySupported(serverInfo?.capabilities, 'folderPicker')}
            onPickVaultFolder={onPickVaultFolder}
            onUpdateVaultDestination={onUpdateVaultDestination}
            onSaved={(downloadsDir) => {
              setShowFolderModal(false);
              setOpenedFolder(null);
              setSelectedFiles(new Set());
              showToast(t('ws.saveFolderUpdated', { folder: downloadsDir }), 'success');
              onRefreshFiles();
            }}
            onClose={() => setShowFolderModal(false)}
          />
        </Suspense>
      )}
    </div>
  );
};
