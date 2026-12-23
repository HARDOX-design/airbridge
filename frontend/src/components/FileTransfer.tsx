import { serverUrl } from '../utils/serverUrl';
import React, { useState, useMemo, useEffect, Suspense } from 'react';
import { m, AnimatePresence } from 'framer-motion';
import {
  Download,
  Trash2,
  Image as ImageIcon,
  Film,
  Music,
  Package,
  FileText,
  FolderArchive,
  Loader2,
  Search,
  LayoutGrid,
  List,
  CheckSquare,
  Square,
  FolderOpen,
  Zap,
  X,
  Lock,
  Link2,
  Folder,
  Check,
  ChevronDown,
  FilePlus2,
} from 'lucide-react';
import type { CollisionPolicy, RoomSettings, ServerInfo } from '../hooks/useWebSocket';
import { useTabList } from '../hooks/useTabList';
import type { VaultAsyncStatus, VaultFileItem } from '../hooks/useVaultFiles';
import { AsyncStateNotice } from './AsyncStateNotice';
import { requestHostAction } from '../utils/hostActions';
import { M3FolderIcon, M3DocumentIcon } from './M3Icons';
import type { OpenedFolderState } from './FolderBrowser';
import { ConfirmModal } from './ConfirmModal';
import { AccessibleModal } from './AccessibleModal';
import { SlidingIndicator } from './SlidingIndicator';
import { LiveStatusRegion } from './LiveStatusRegion';
import { ProgressBar } from './ProgressBar';
import { VaultInlineRenameForm } from './VaultInlineRenameForm';
import { VaultItemActionBar } from './VaultItemActionBar';
import { PassphraseInput } from './PassphraseInput';
import { TextSnippetModal } from './TextSnippetModal';
import { isPreviewableFile } from '../utils/filePreview';
import { classifyVaultFile } from '../utils/fileClassification';
import type { ShareLinkModalConfig, ShareLinkTarget } from './ShareLinkModal';
import { countPendingShareRequests } from '../hooks/useShareLinks';
import { ShareLinksContext, useShareLinksContext } from '../hooks/useShareLinksContext';
import {
  buildVaultItemInteractiveSurfaceProps,
  getDecryptProgressBarWidth,
} from '../utils/vaultItemActions';

import { ModalLoadingShell, TabLoadingShell } from './LoadingShells';
import {
  LazyActiveLinksDrawer,
  LazyFilePreviewModal,
  LazyFolderBrowser,
  LazyShareLinkModal,
  createPrefetchHandlers,
} from '../utils/lazyRegistry';

const FilePreviewModal = LazyFilePreviewModal.Component;
const FolderBrowser = LazyFolderBrowser.Component;
const ShareLinkModal = LazyShareLinkModal.Component;
const ActiveLinksDrawer = LazyActiveLinksDrawer.Component;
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
import { isEncryptedPayloadFilename } from '../utils/e2ee';
import { useEncryptedFileDecrypt } from '../hooks/useEncryptedFileDecrypt';
import {
  getMobileSaveHint,
  isIosDevice,
  isMobileDevice,
  supportsServiceWorkerStream,
} from '../utils/download';
import type { TransferEncryptedSource } from '../utils/transferManager';
import { useTransferManager } from '../hooks/useTransferManager';
import { formatDurationMs, formatByteCount } from '../utils/formatDuration';
import { useTranslation } from '../i18n';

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
  encryptEnabled?: boolean;
  showToast: (msg: string, type?: 'info' | 'success' | 'error' | 'warning') => void;
  decryptTarget?: TransferEncryptedSource | null;
  onDecryptTargetChange?: (target: TransferEncryptedSource | null) => void;
  previewFile?: VaultFileItem | null;
  onPreviewFileChange?: (file: VaultFileItem | null) => void;
  pendingFolderToOpen?: VaultFileItem | null;
  onPendingFolderConsumed?: () => void;
  roomSettings?: RoomSettings;
  onUpdateRoomSettings?: (patch: Partial<RoomSettings>) => Promise<boolean>;
  onUpdateVaultDestination?: (destination: string) => Promise<{ ok: boolean; downloadsDir?: string; error?: string }>;
}

type FilterCategory = 'all' | 'folders' | 'media' | 'docs';

const MAX_BULK_DELETE_FILES = 500;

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
  transferTimings = {},
  autoReceiveDrops,
  onToggleAutoReceiveDrops,
  mobileTurboParallel,
  onToggleMobileTurboParallel,
  encryptEnabled = false,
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
}) => {
  const { t } = useTranslation();
  const { enqueueDownload, recordCompletedDownload, getActiveDownloadForKey } = useTransferManager();
  const shareLinksContext = useShareLinksContext({ standaloneFetch: true });
  const {
    links: activeShareLinks,
    activeLinkPaths,
    setOpenShareModalLinkId,
  } = shareLinksContext;
  const pendingShareRequestCount = useMemo(
    () => countPendingShareRequests(activeShareLinks),
    [activeShareLinks]
  );
  const [isActiveLinksOpen, setIsActiveLinksOpen] = useState(false);
  const [localPreviewFile, setLocalPreviewFile] = useState<VaultFileItem | null>(null);
  const previewFile =
    onPreviewFileChange !== undefined ? (controlledPreviewFile ?? null) : localPreviewFile;
  const setPreviewFile = (file: VaultFileItem | null) => {
    if (onPreviewFileChange) {
      onPreviewFileChange(file);
    } else {
      setLocalPreviewFile(file);
    }
  };
  const [localDownloadTimings] = useState<Record<string, TransferTimingRecord>>({});
  const [viewMode, setViewMode] = useState<'table' | 'grid'>('table');
  const [activeCategory, setActiveCategory] = useState<FilterCategory>('all');
  const [searchQuery, setSearchQuery] = useState('');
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
  const setDecryptTarget = (target: TransferEncryptedSource | null) => {
    if (onDecryptTargetChange) {
      onDecryptTargetChange(target);
    } else {
      setLocalDecryptTarget(target);
    }
  };
  const [shareModalConfig, setShareModalConfig] = useState<ShareLinkModalConfig | null>(null);
  const [showSnippetModal, setShowSnippetModal] = useState(false);
  const canCreateSnippet = Boolean(serverInfo?.isHost) || roomSettings?.allowUploads !== false;

  const openSingleShareModal = (item: ShareLinkTarget) => {
    setShareModalConfig({ mode: 'send', items: [item] });
  };

  const openBulkShareModal = () => {
    const selectedItems: ShareLinkTarget[] = allFiles
      .filter((f) => selectedFiles.has(f.name))
      .map((f) => ({
        relPath: f.name,
        name: f.name,
        size: f.size,
        isDirectory: f.isDirectory,
        fileCount: f.fileCount,
      }));
    if (selectedItems.length === 0) return;
    setShareModalConfig({ mode: 'send', items: selectedItems });
  };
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
  const hasEncryptedFiles = useMemo(
    () => allFiles.some((f) => !f.isDirectory && isEncryptedPayloadFilename(f.name)),
    [allFiles]
  );

  const openDecryptModal = (target: { path: string; name: string; size?: number }) => {
    setEncryptedMenuCloseSignal((prev) => prev + 1);
    resetDecrypt();
    setDecryptTarget(target);
  };

  const closeDecryptModal = () => {
    if (isDecrypting) return;
    setDecryptTarget(null);
    resetDecrypt();
  };

  // Dynamic host save-folder modal state
  const [showFolderModal, setShowFolderModal] = useState(false);
  const [folderInput, setFolderInput] = useState('');
  const [folderError, setFolderError] = useState('');
  const [isSavingFolder, setIsSavingFolder] = useState(false);

  // Host collision policy selector state
  const [isUpdatingPolicy, setIsUpdatingPolicy] = useState(false);
  const collisionPolicy: CollisionPolicy = roomSettings?.collisionPolicy || 'auto_suffix';

  // Inline rename state
  const [renamingItem, setRenamingItem] = useState<string | null>(null);

  const openFolderModal = () => {
    setFolderInput(serverInfo?.downloadsDir || '');
    setFolderError('');
    setShowFolderModal(true);
  };

  const handleSaveVaultFolder = async (e: React.SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!onUpdateVaultDestination) return;
    const trimmed = folderInput.trim();
    if (!trimmed) {
      setFolderError('Please enter a directory path');
      return;
    }
    setIsSavingFolder(true);
    setFolderError('');
    try {
      const result = await onUpdateVaultDestination(trimmed);
      if (result.ok) {
        setShowFolderModal(false);
        setOpenedFolder(null);
        setSelectedFiles(new Set());
        showToast(`Save folder updated to ${result.downloadsDir || trimmed}`);
        onRefreshFiles();
      } else {
        setFolderError(result.error || 'Could not update save folder');
      }
    } finally {
      setIsSavingFolder(false);
    }
  };

  const handleCollisionPolicyChange = async (nextPolicy: CollisionPolicy) => {
    if (!onUpdateRoomSettings || nextPolicy === collisionPolicy) return;
    setIsUpdatingPolicy(true);
    try {
      const ok = await onUpdateRoomSettings({ collisionPolicy: nextPolicy });
      if (ok) {
        const label = nextPolicy === 'auto_suffix' ? 'Auto-Suffix' : nextPolicy === 'overwrite' ? 'Overwrite' : 'Skip';
        showToast(`Collision policy set to ${label}`);
      } else {
        showToast('Failed to update collision policy');
      }
    } finally {
      setIsUpdatingPolicy(false);
    }
  };

  const handleItemRenamed = (originalName: string, updatedName: string) => {
    setRenamingItem(null);
    setSelectedFiles((prev) => {
      if (!prev.has(originalName)) return prev;
      const next = new Set(prev);
      next.delete(originalName);
      next.add(updatedName);
      return next;
    });
    showToast(`Renamed to ${updatedName}`);
    onRefreshFiles();
  };

  const executeDelete = async (filename: string) => {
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
        showToast(`Removed ${filename}`);
        onOptimisticRemove(filename);
        onRefreshFiles();
      } else {
        const data = await res.json().catch(() => ({}));
        showToast(data.error || 'Failed to delete file');
      }
    } catch {
      showToast('Failed to delete file');
    }
  };

  const toggleSelectFile = (filename: string) => {
    setSelectedFiles((prev) => {
      const next = new Set(prev);
      if (next.has(filename)) next.delete(filename);
      else next.add(filename);
      return next;
    });
  };

  const toggleSelectAll = () => {
    if (selectedFiles.size === filteredFiles.length && filteredFiles.length > 0) {
      setSelectedFiles(new Set());
    } else {
      setSelectedFiles(new Set(filteredFiles.map((f) => f.name)));
    }
  };

  const executeBulkDelete = async () => {
    if (selectedFiles.size === 0) return;
    setIsBulkDeleting(true);
    const toDelete = Array.from(selectedFiles);
    let totalDeleted = 0;
    const deletedNames: string[] = [];
    let failedError: string | null = null;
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
          failedError = data.error || 'Failed to bulk delete items';
          break;
        }
      }

      if (deletedNames.length > 0) {
        onOptimisticRemove(deletedNames);
        setSelectedFiles((prev) => {
          const next = new Set(prev);
          for (const name of deletedNames) next.delete(name);
          return next;
        });
      }

      if (!failedError || deletedNames.length > 0) {
        onRefreshFiles();
      }

      if (failedError) {
        showToast(
          totalDeleted > 0
            ? `Deleted ${totalDeleted} item(s), then failed: ${failedError}`
            : failedError
        );
      } else {
        showToast(`Deleted ${totalDeleted || toDelete.length} item(s)`);
        setSelectedFiles(new Set());
      }
    } catch {
      if (deletedNames.length > 0) {
        onOptimisticRemove(deletedNames);
        setSelectedFiles((prev) => {
          const next = new Set(prev);
          for (const name of deletedNames) next.delete(name);
          return next;
        });
        onRefreshFiles();
      }
      showToast('Error during bulk deletion');
    } finally {
      setIsBulkDeleting(false);
      setShowBulkConfirm(false);
    }
  };

  const canRevealInFileManager = Boolean(
    serverInfo?.isHost && (isMac || isWindows || serverInfo?.isWindows)
  );

  const handleOpenInFinder = async (filename?: string) => {
    const isWin = isWindows || serverInfo?.isWindows || serverInfo?.platform === 'win32';
    const result = await requestHostAction(
      '/api/open-in-finder',
      filename ? { filename } : {},
      {
        forbiddenError: 'Only the host machine can reveal files in local file manager',
        fallbackError: isWin ? 'Failed to reveal in Explorer' : 'Failed to reveal in Finder',
        networkError: 'Failed to open file manager',
      }
    );
    if (result.ok) {
      showToast(isWin ? 'Revealed in Explorer' : 'Revealed in Finder');
    } else {
      showToast(result.error || 'Failed to open file manager', 'error');
    }
  };

  const activeOpenedFolder =
    openedFolder && allFiles.some((f) => f.isDirectory && f.name === openedFolder.name)
      ? openedFolder
      : null;

  const handleOpenFolder = async (folder: VaultFileItem) => {
    if (!folder.isDirectory) return;
    setLoadingFolderName(folder.name);
    try {
      const res = await fetch(serverUrl(`/api/folder-manifest/${encodeURIComponent(folder.name)}`), {
        headers: getAuthHeaders({ Accept: 'application/json' }),
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        showToast(errData.error || 'Could not open folder');
        return;
      }
      const data = await res.json() as {
        folderName: string;
        totalBytes: number;
        files: Array<{ relativePath: string; size: number; url: string }>;
      };
      const mappedFiles: VaultFileItem[] = (Array.isArray(data.files) ? data.files : []).map((entry) => ({
        name: entry.relativePath,
        size: entry.size,
        path: entry.url,
        isDirectory: false,
      }));
      setSelectedFiles(new Set());
      setShowBulkConfirm(false);
      setOpenedFolder({
        name: data.folderName || folder.name,
        archivePath: folder.path,
        totalBytes: Number.isFinite(Number(data.totalBytes)) ? Number(data.totalBytes) : (folder.size || 0),
        files: mappedFiles,
      });
    } catch {
      showToast('Could not load folder contents');
    } finally {
      setLoadingFolderName(null);
    }
  };

  useEffect(() => {
    if (!pendingFolderToOpen || !pendingFolderToOpen.isDirectory) return;
    let cancelled = false;
    const folder = pendingFolderToOpen;
    fetch(serverUrl(`/api/folder-manifest/${encodeURIComponent(folder.name)}`), {
      headers: getAuthHeaders({ Accept: 'application/json' }),
    })
      .then(async (res) => {
        if (cancelled) return;
        if (!res.ok) {
          const errData = await res.json().catch(() => ({}));
          showToast(errData.error || 'Could not open folder');
          return;
        }
        const data = (await res.json()) as {
          folderName: string;
          totalBytes: number;
          files: Array<{ relativePath: string; size: number; url: string }>;
        };
        if (cancelled) return;
        const mappedFiles: VaultFileItem[] = (Array.isArray(data.files) ? data.files : []).map(
          (entry) => ({
            name: entry.relativePath,
            size: entry.size,
            path: entry.url,
            isDirectory: false,
          })
        );
        setSelectedFiles(new Set());
        setShowBulkConfirm(false);
        setOpenedFolder({
          name: data.folderName || folder.name,
          archivePath: folder.path,
          totalBytes: Number.isFinite(Number(data.totalBytes))
            ? Number(data.totalBytes)
            : folder.size || 0,
          files: mappedFiles,
        });
      })
      .catch(() => {
        if (!cancelled) {
          showToast('Could not load folder contents');
        }
      })
      .finally(() => {
        if (!cancelled) {
          onPendingFolderConsumed?.();
        }
      });
    return () => {
      cancelled = true;
    };
  }, [pendingFolderToOpen, onPendingFolderConsumed, showToast]);

  const handleSafeDownload = (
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
  };

  const handleDecryptAndSave = async (e: React.SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!decryptTarget) return;
    const target = decryptTarget;

    await decryptAndSave({
      cacheKey: target.path,
      fallbackName: target.name,
      fallbackTotalBytes: target.size,
      emptyPassphraseError: 'Enter the passphrase used to encrypt this file.',
      fallbackDecryptError: 'Decryption failed',
      fetchCiphertext: async () => {
        const dlToken = await ensureDownloadToken().catch(() => '');
        const separator = target.path.includes('?') ? '&' : '?';
        const fetchPath = dlToken
          ? `${target.path}${separator}dlToken=${encodeURIComponent(dlToken)}`
          : target.path;
        const res = await fetch(serverUrl(fetchPath), { headers: getAuthHeaders() });
        if (!res.ok) {
          throw new Error(`Failed to fetch encrypted file (${res.status})`);
        }
        return res;
      },
      onSuccess: ({ decrypted, blobUrl, durationMs }) => {
        recordCompletedDownload({
          filename: decrypted.name,
          totalBytes: decrypted.bytes.byteLength,
          durationMs,
          mode: 'parallel',
          blobUrl,
          mimeType: decrypted.mimeType,
          saveHint: isMobile ? mobileSaveHint : 'Browser Downloads folder',
          isEncryptedSource: true,
          encryptedSource: {
            path: target.path,
            name: target.name,
            size: target.size,
          },
        });
        showToast(`Unlocked & saved ${decrypted.name}`);
        resetDecrypt();
        setDecryptTarget(null);
      },
    });
  };

  const getFileBadge = (name: string, isDirectory?: boolean) => {
    const classification = classifyVaultFile(name, isDirectory);
    switch (classification.kind) {
      case 'folder':
        return { icon: <FolderArchive className="w-4 h-4 text-amber-500" />, label: classification.label, type: classification.type };
      case 'image':
        return { icon: <ImageIcon className="w-4 h-4 text-purple-500" />, label: classification.label, type: classification.type };
      case 'video':
        return { icon: <Film className="w-4 h-4 text-blue-500" />, label: classification.label, type: classification.type };
      case 'audio':
        return { icon: <Music className="w-4 h-4 text-amber-500" />, label: classification.label, type: classification.type };
      case 'package':
        return { icon: <Package className="w-4 h-4 text-emerald-500" />, label: classification.label, type: classification.type };
      default:
        return { icon: <FileText className="w-4 h-4 text-blue-500" />, label: classification.label, type: classification.type };
    }
  };

  const filteredFiles = useMemo(() => {
    return allFiles.filter((f) => {
      if (activeCategory === 'folders' && !f.isDirectory) return false;
      if (activeCategory === 'media' && getFileBadge(f.name, f.isDirectory).type !== 'media') return false;
      if (activeCategory === 'docs' && getFileBadge(f.name, f.isDirectory).type !== 'docs') return false;
      if (searchQuery.trim() && !f.name.toLowerCase().includes(searchQuery.toLowerCase())) return false;
      return true;
    });
  }, [allFiles, activeCategory, searchQuery]);

  const totalVaultSize = useMemo(
    () => allFiles.reduce((sum, f) => sum + (Number(f.size) || 0), 0),
    [allFiles]
  );

  const folderCount = allFiles.filter((f) => f.isDirectory).length;
  const mediaCount = allFiles.filter((f) => getFileBadge(f.name, f.isDirectory).type === 'media').length;
  const docCount = allFiles.filter((f) => getFileBadge(f.name, f.isDirectory).type === 'docs').length;

  const filterTabs: { id: FilterCategory; label: string }[] = [
    { id: 'all', label: `All (${allFiles.length})` },
    ...(folderCount > 0 ? [{ id: 'folders' as const, label: `Folders (${folderCount})` }] : []),
    ...(mediaCount > 0 ? [{ id: 'media' as const, label: `Media (${mediaCount})` }] : []),
    ...(docCount > 0 ? [{ id: 'docs' as const, label: `Docs (${docCount})` }] : []),
  ];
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
  const hasFilterTabs = !activeOpenedFolder && allFiles.length > 0;

  const {
    getTabListProps: getFilterTabListProps,
    getTabProps: getFilterTabProps,
    getTabPanelProps: getFilterTabPanelProps,
  } = useTabList<FilterCategory>({
    tabs: filterTabIds,
    activeTab: activeFilterTabId,
    onChange: setActiveCategory,
    label: 'Filter shared files',
    panelMode: 'shared',
  });

  const vaultPathLabel = (serverInfo?.downloadsDir || '~/Downloads/AirBridge')
    .replace(/^\/Users\/[^/]+/, '~')
    .replace(/^[a-zA-Z]:\\Users\\[^\\]+/i, '~');

  return (
    <div className="w-full space-y-4">
      {/* Header Row: shows item count + total size + save folder pill + host controls */}
      <div className="flex flex-col gap-2.5">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-2 min-w-0">
          <h2 className="font-display text-sm font-bold tracking-tight" style={{ color: 'var(--text-primary)' }}>
            {t('fileTransfer.sharedVault')}
          </h2>
          <span className="text-xs font-mono tabular-nums" style={{ color: 'var(--text-tertiary)' }}>
            {t('fileTransfer.itemsCount', { count: allFiles.length })}
            {allFiles.length > 0 ? ` · ${formatByteCount(totalVaultSize)}` : ''}
          </span>
          {serverInfo?.isHost && onUpdateVaultDestination ? (
            <button
              type="button"
              onClick={openFolderModal}
              data-testid="vault-folder-pill"
              className="inline-flex items-center gap-2 h-8 px-2.5 rounded-lg text-xs font-mono transition-colors max-w-full cursor-pointer"
              style={{
                background: 'var(--surface-alt)',
                border: '1px solid var(--border)',
                color: 'var(--text-secondary)',
              }}
              title={`Host save folder: ${serverInfo.downloadsDir || vaultPathLabel}. Click to change.`}
            >
              <Folder className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--text-tertiary)' }} />
              <span dir="ltr" className="truncate max-w-[180px] sm:max-w-[260px]" style={{ color: 'var(--text-primary)' }}>
                {vaultPathLabel}
              </span>
              <span
                className="px-1.5 py-0.5 rounded text-[11px] font-sans font-medium shrink-0"
                style={{
                  background: 'var(--surface)',
                  border: '1px solid var(--border)',
                  color: 'var(--text-secondary)',
                }}
              >
                {t('header.changeFolder')}
              </span>
            </button>
          ) : (
            <span
              className="hidden md:inline-flex items-center gap-1.5 h-7 px-2.5 rounded-lg text-xs font-mono truncate max-w-[260px]"
              style={{
                background: 'var(--surface-alt)',
                border: '1px solid var(--border)',
                color: 'var(--text-tertiary)',
              }}
              title={serverInfo?.downloadsDir || vaultPathLabel}
            >
              <Folder className="w-3.5 h-3.5 shrink-0" />
              <span dir="ltr" className="truncate">{vaultPathLabel}</span>
            </span>
          )}
          {isMobile && (
            <span className="w-full text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
              Saves to: {mobileSaveHint}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 flex-wrap">
          <button
            type="button"
            onClick={() => setIsActiveLinksOpen((prev) => !prev)}
            {...createPrefetchHandlers(LazyActiveLinksDrawer.preload)}
            aria-expanded={isActiveLinksOpen}
            className="apple-press inline-flex items-center gap-2 h-8 px-3 rounded-full text-xs font-semibold transition-colors"
            style={
              activeShareLinks.length > 0 || isActiveLinksOpen
                ? {
                    background: 'var(--accent-soft)',
                    color: 'var(--accent)',
                    border: '1px solid var(--accent)',
                  }
                : {
                    background: 'var(--surface-alt)',
                    color: 'var(--text-secondary)',
                    border: '1px solid var(--border)',
                  }
            }
            title={t('shareLink.activeLinks')}
          >
            <span
              className={`w-2 h-2 rounded-full ${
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
                {pendingShareRequestCount} pending
              </span>
            )}
          </button>

          {serverInfo?.isHost && onUpdateRoomSettings && (
            <label
              data-testid="collision-policy-control"
              className="relative inline-flex items-center gap-1.5 h-8 px-2.5 rounded-lg text-xs cursor-pointer transition-colors"
              style={{
                background: 'var(--surface-alt)',
                border: '1px solid var(--border)',
                color: 'var(--text-secondary)',
              }}
              title="How AirBridge handles uploaded files that already exist in the save folder"
            >
              <span className="shrink-0" style={{ color: 'var(--text-tertiary)' }}>
                {t('fileTransfer.collisionsLabel')}
              </span>
              <select
                aria-label={t('fileTransfer.collisionPolicyAria')}
                data-testid="collision-policy-select"
                value={collisionPolicy}
                disabled={isUpdatingPolicy}
                onChange={(e) => handleCollisionPolicyChange(e.target.value as CollisionPolicy)}
                className="appearance-none bg-transparent pe-4 font-medium outline-none cursor-pointer"
                style={{ color: 'var(--text-primary)' }}
              >
                <option value="auto_suffix">{t('fileTransfer.collisionAutoSuffix')}</option>
                <option value="overwrite">{t('fileTransfer.collisionOverwrite')}</option>
                <option value="skip">{t('fileTransfer.collisionSkip')}</option>
              </select>
              <ChevronDown
                className="pointer-events-none w-3.5 h-3.5 absolute end-2"
                style={{ color: 'var(--text-tertiary)' }}
              />
            </label>
          )}

          {canRevealInFileManager && (
            <button
              type="button"
              onClick={() => handleOpenInFinder()}
              className="ab-btn ab-btn-ghost h-8 px-2.5 text-xs"
              title={isWindows || serverInfo?.isWindows ? t('fileTransfer.revealInExplorer') : t('fileTransfer.revealInFinder')}
            >
              <FolderOpen className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent)' }} />
              <span>{isWindows || serverInfo?.isWindows ? 'Explorer' : 'Finder'}</span>
            </button>
          )}

          {allFiles.length > 0 && (() => {
            const isAllDownloading = Boolean(getActiveDownloadForKey('AirBridge_Files.zip'));
            return (
              <button
                onClick={() => handleSafeDownload('/api/download-zip', 'AirBridge_Files.zip', totalVaultSize)}
                disabled={isAllDownloading}
                className="ab-btn ab-btn-ghost h-8 px-3 text-xs"
              >
                {isAllDownloading ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                ) : (
                  <Download className="w-3.5 h-3.5 shrink-0" />
                )}
                <span>{t('fileTransfer.downloadZip')} ({formatByteCount(totalVaultSize)})</span>
              </button>
            );
          })()}

          <button
            type="button"
            onClick={() => setShareModalConfig({ mode: 'receive' })}
            {...createPrefetchHandlers(LazyShareLinkModal.preload)}
            className="ab-btn ab-btn-ghost h-8 px-3 text-xs"
            title={t('shareLink.receiveTitle')}
          >
            <Download className="w-3.5 h-3.5 shrink-0" />
            <span>{t('fileTransfer.receiveLink')}</span>
          </button>

          <button
            type="button"
            onClick={() => setShowSnippetModal(true)}
            disabled={!canCreateSnippet}
            {...createPrefetchHandlers(LazyShareLinkModal.preload)}
            data-testid="new-text-snippet-btn"
            className="ab-btn ab-btn-ghost h-8 px-3 text-xs disabled:opacity-50 disabled:cursor-not-allowed"
            style={
              canCreateSnippet
                ? {
                    background: 'var(--accent-soft)',
                    borderColor: 'var(--border)',
                    color: 'var(--accent)',
                  }
                : undefined
            }
            title={
              canCreateSnippet
                ? t('textSnippet.toolbarTitle')
                : t('textSnippet.uploadsDisabledTitle')
            }
          >
            <FilePlus2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            <span>{t('fileTransfer.newTextSnippet')}</span>
          </button>

          <button
            type="button"
            onClick={onToggleAutoReceiveDrops}
            aria-pressed={autoReceiveDrops}
            className="ab-btn ab-btn-ghost h-8 px-3 text-xs"
            style={autoReceiveDrops ? { borderColor: 'var(--success)', color: 'var(--success)' } : undefined}
            title="Automatically download newly dropped files from other devices"
          >
            <span className={`w-1.5 h-1.5 rounded-full ${autoReceiveDrops ? 'bg-emerald-500' : 'bg-zinc-400'}`} />
            <span>{autoReceiveDrops ? t('fileTransfer.autoSaveOn') : t('fileTransfer.autoSaveOff')}</span>
          </button>

          {isMobile && !isIos && (() => {
            const canSwStream = supportsServiceWorkerStream();
            const modeTooltip = canSwStream
              ? 'Switch between fast parallel downloads (streamed via Service Worker) and your browser download manager'
              : 'Switch between fast parallel downloads (up to 128 MB) and your browser download manager';
            return (
              <button
                type="button"
                onClick={onToggleMobileTurboParallel}
                aria-pressed={mobileTurboParallel}
                className="ab-btn ab-btn-ghost h-8 px-3 text-xs rounded-full"
                style={
                  mobileTurboParallel
                    ? {
                        background: 'var(--accent-soft)',
                        borderColor: 'var(--accent)',
                        color: 'var(--accent)',
                      }
                    : undefined
                }
                title={modeTooltip}
              >
                <Zap className="w-3.5 h-3.5 shrink-0" />
                <span>{mobileTurboParallel ? 'Fast downloads' : 'Browser download'}</span>
              </button>
            );
          })()}

          {!activeOpenedFolder && allFiles.length > 0 && (
            <div
              className="relative flex items-center p-0.5 rounded-lg ms-auto sm:ms-0"
              style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
            >
              <SlidingIndicator
                activeKey={viewMode}
                className="rounded-md"
                style={{ background: 'var(--surface)' }}
                stiffness={520}
                damping={36}
              />
              <button
                onClick={() => setViewMode('table')}
                data-sliding-active={viewMode === 'table' ? 'true' : undefined}
                className="relative z-10 w-7 h-7 rounded-md flex items-center justify-center transition-colors"
                style={{
                  color: viewMode === 'table' ? 'var(--text-primary)' : 'var(--text-tertiary)',
                }}
                title={t('fileTransfer.listView')}
              >
                <List className="w-3.5 h-3.5 relative z-10" />
              </button>
              <button
                onClick={() => setViewMode('grid')}
                data-sliding-active={viewMode === 'grid' ? 'true' : undefined}
                className="relative z-10 w-7 h-7 rounded-md flex items-center justify-center transition-colors"
                style={{
                  color: viewMode === 'grid' ? 'var(--text-primary)' : 'var(--text-tertiary)',
                }}
                title={t('fileTransfer.gridView')}
              >
                <LayoutGrid className="w-3.5 h-3.5 relative z-10" />
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Filter Tabs + Search (only shown in root vault when files exist) */}
      {hasFilterTabs && (
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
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
              style={{ background: 'var(--text-primary)' }}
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
                  className="relative z-10 pb-2 text-xs transition-colors shrink-0"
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

          <div className="relative w-full sm:w-60 shrink-0">
            <Search
              className="pointer-events-none absolute start-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5"
              style={{ color: 'var(--text-tertiary)' }}
            />
            <input
              type="text"
              placeholder={t('fileTransfer.searchPlaceholder')}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="ab-input ps-9 pe-3 h-9 text-xs"
            />
          </div>
        </div>
      )}

      {/* Contextual Bulk Action Bar (root vault only) */}
      <AnimatePresence>
      {!activeOpenedFolder && selectedFiles.size > 0 && (
        <m.div
          initial={{ opacity: 0, y: -6 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -6 }}
          transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
          className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 rounded-xl"
          style={{ background: 'var(--accent-soft)', border: '1px solid var(--border)' }}
        >
          <button
            onClick={toggleSelectAll}
            className="flex items-center gap-2 text-xs font-medium"
            style={{ color: 'var(--text-primary)' }}
          >
            <CheckSquare className="w-4 h-4 shrink-0" style={{ color: 'var(--accent)' }} />
            <span>{t('fileTransfer.selectedCount', { count: selectedFiles.size })}</span>
          </button>

          <div className="flex items-center gap-2">
            <button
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
              className="apple-press flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-blue-600 hover:bg-blue-500 text-white shadow-sm transition-colors"
            >
              <Link2 className="w-3.5 h-3.5" />
              <span>{t('common.share')} ({selectedFiles.size})</span>
            </button>
            <button
              onClick={() => setShowBulkConfirm(true)}
              disabled={isBulkDeleting}
              className="apple-press flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-rose-600 hover:bg-rose-700 text-white disabled:opacity-50"
            >
              {isBulkDeleting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Trash2 className="w-3.5 h-3.5" />}
              <span>{t('common.delete')} ({selectedFiles.size})</span>
            </button>
          </div>
        </m.div>
      )}
      </AnimatePresence>

      {/* HTTP Speed Tip for Mobile HTTPS (encryption-aware) */}
      {typeof window !== 'undefined' &&
        window.location.protocol === 'https:' &&
        !serverInfo?.isHost &&
        serverInfo?.primaryIp &&
        /^\d{1,3}(?:\.\d{1,3}){3}$/.test(serverInfo.primaryIp) &&
        Number.isInteger(Number(serverInfo.port)) && (
        encryptEnabled || hasEncryptedFiles ? (
          <div
            className="mb-3 px-3 py-2 rounded-xl flex items-center gap-2 text-xs"
            style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
          >
            <Lock className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--success)' }} />
            <span style={{ color: 'var(--text-secondary)' }}>
              HTTPS stays active for encrypted transfers.
            </span>
          </div>
        ) : (
          <div
            className="mb-3 px-3 py-2 rounded-xl flex items-center justify-between gap-2 text-xs"
            style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
          >
            <span style={{ color: 'var(--text-secondary)' }}>
              Using self-signed HTTPS (slower over LAN & may block phone OS Downloads). Switch to HTTP for full speed.
            </span>
            <a
              href={`http://${encodeURIComponent(serverInfo.primaryIp)}:${Number(serverInfo.port)}`}
              className="font-semibold text-ab-accent hover:underline flex-shrink-0"
            >
              Switch to HTTP
            </a>
          </div>
        )
      )}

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
            getActiveDownload={getActiveDownloadForKey}
            localDownloadTimings={{ ...transferTimings, ...localDownloadTimings }}
            onBack={() => setOpenedFolder(null)}
            onUpdateFolder={setOpenedFolder}
            onDownload={handleSafeDownload}
            onPreviewFile={setPreviewFile}
            onDecryptFile={openDecryptModal}
            onShareFile={(target) => openSingleShareModal(target)}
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
      ) : filteredFiles.length === 0 ? (
        <div {...(hasFilterTabs ? getFilterTabPanelProps() : {})}>
          <AsyncStateNotice
            variant="empty"
            title={searchQuery ? t('commandPalette.noResults') : t('fileTransfer.vaultEmpty')}
            description={t('fileTransfer.vaultEmptyHint')}
            testId="vault-empty-state"
          />
        </div>
      ) : viewMode === 'table' ? (
        <div
          {...(hasFilterTabs ? getFilterTabPanelProps() : {})}
          className="rounded-2xl divide-y"
          style={{ border: '1px solid var(--border)', borderColor: 'var(--border)' }}
        >
          {filteredFiles.map((file) => {
            const isDirectory = !!file.isDirectory;
            const isEncrypted = !isDirectory && isEncryptedPayloadFilename(file.name);
            const canPreview = isPreviewableFile(file.name, isDirectory);
            const badge = getFileBadge(file.name, isDirectory);
            const downloadKey = isDirectory ? `${file.name}.zip` : file.name;
            const activeDownload = getActiveDownloadForKey(downloadKey);
            const isThisDownloading = Boolean(activeDownload);
            const isThisDecrypting = isDecrypting && decryptTarget?.path === file.path;
            const isSelected = selectedFiles.has(file.name);
            const isEditingThis = renamingItem === file.name;
            const timing = localDownloadTimings[downloadKey] || localDownloadTimings[file.name] || transferTimings[downloadKey] || transferTimings[file.name];

            return (
              <div
                key={file.name}
                className="px-3 sm:px-4 py-2.5 sm:py-3 flex flex-col gap-2 transition-colors group first:rounded-t-2xl last:rounded-b-2xl"
                style={{
                  background: isSelected ? 'var(--accent-soft)' : 'var(--surface)',
                  borderColor: 'var(--border)',
                }}
              >
                <div className="flex items-center justify-between gap-2 sm:gap-3">
                  <div className="flex items-center gap-2 sm:gap-3 min-w-0 flex-1">
                    <button
                      onClick={() => toggleSelectFile(file.name)}
                      className={`w-6 h-6 flex items-center justify-center rounded-md transition-opacity shrink-0 ${
                        isSelected ? 'opacity-100' : 'opacity-40 group-hover:opacity-100'
                      }`}
                      style={{ color: isSelected ? 'var(--accent)' : 'var(--text-tertiary)' }}
                      title={isSelected ? 'Deselect' : 'Select'}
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
                      ) : (
                        <M3DocumentIcon className="w-4 h-4" style={{ color: 'var(--accent)' }} />
                      )}
                    </div>

                    {isEditingThis ? (
                      <div className="min-w-0 flex-1 space-y-1">
                        <VaultInlineRenameForm
                          targetPath={file.name}
                          initialName={file.name}
                          isDirectory={isDirectory}
                          variant="list"
                          testIdPrefix="inline-rename"
                          fallbackError="Failed to rename item"
                          onRenamed={(updatedName) => handleItemRenamed(file.name, updatedName)}
                          onError={showToast}
                          onCancel={() => setRenamingItem(null)}
                        />
                        <span className="flex items-center gap-1.5 text-[11px] font-mono tabular-nums truncate" style={{ color: 'var(--text-tertiary)' }}>
                          <span>{isEncrypted ? 'Encrypted' : badge.label}</span>
                          <span>·</span>
                          {isDirectory ? (
                            <span className="truncate">
                              {file.fileCount || 0} items · {formatByteCount(file.size)}
                            </span>
                          ) : (
                            <span>{formatByteCount(file.size)}</span>
                          )}
                        </span>
                      </div>
                    ) : (
                      <InteractiveSurface
                        {...buildVaultItemInteractiveSurfaceProps({
                          name: file.name,
                          isDirectory,
                          canPreview,
                          onOpenFolder: () => handleOpenFolder(file),
                          onPreview: () => setPreviewFile(file),
                          openFolderLabel: t('fileTransfer.openFolderAria', { name: file.name }),
                          previewLabel: t('fileTransfer.previewItemAria', { name: file.name }),
                        })}
                        className="min-w-0 flex-1 rounded-lg"
                      >
                        <span className="block font-display text-xs sm:text-sm font-semibold truncate" style={{ color: 'var(--text-primary)' }}>
                          {file.name}
                        </span>
                        <span className="flex items-center gap-1.5 text-[11px] font-mono tabular-nums truncate" style={{ color: 'var(--text-tertiary)' }}>
                          {isEncrypted ? (
                            <>
                              <span>{formatByteCount(file.size)}</span>
                              <span>·</span>
                              <span style={{ color: 'var(--success)', fontWeight: 600 }}>Encrypted</span>
                            </>
                          ) : (
                            <>
                              <span>{badge.label}</span>
                              <span>·</span>
                              {isDirectory ? (
                                <span className="truncate">
                                  {file.fileCount || 0} items · {formatByteCount(file.size)}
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
                                {timing.kind === 'upload' ? 'Up' : 'Down'} {formatDurationMs(timing.durationMs)}
                                {timing.speedMBs ? ` (${timing.speedMBs} MB/s)` : ''}
                              </span>
                            </>
                          )}
                        </span>
                      </InteractiveSurface>
                    )}
                  </div>

                  <VaultItemActionBar
                    layout="list"
                    itemName={file.name}
                    shareRelPath={file.name}
                    isDirectory={isDirectory}
                    isEncrypted={isEncrypted}
                    canPreview={canPreview}
                    isEditing={isEditingThis}
                    isOpeningFolder={loadingFolderName === file.name}
                    isDownloading={isThisDownloading}
                    activeDownload={activeDownload}
                    isDecrypting={isThisDecrypting}
                    decryptStage={decryptStage}
                    decryptProgress={decryptProgress}
                    activeLinkPaths={activeLinkPaths}
                    encryptedMenuCloseSignal={encryptedMenuCloseSignal}
                    revealTitle={
                      isWindows || serverInfo?.isWindows
                        ? t('fileTransfer.revealInExplorer')
                        : t('fileTransfer.revealInFinder')
                    }
                    onRename={() => setRenamingItem(file.name)}
                    onOpenFolder={() => handleOpenFolder(file)}
                    onPreview={() => setPreviewFile(file)}
                    onDecrypt={() => openDecryptModal({ path: file.path, name: file.name, size: file.size })}
                    onDownload={() => handleSafeDownload(file.path, isDirectory ? `${file.name}.zip` : file.name, file.size)}
                    onDownloadEncrypted={() => handleSafeDownload(file.path, file.name, file.size)}
                    onShare={() =>
                      openSingleShareModal({
                        relPath: file.name,
                        name: file.name,
                        size: file.size,
                        isDirectory,
                        fileCount: file.fileCount,
                      })
                    }
                    onReveal={
                      canRevealInFileManager
                        ? () => handleOpenInFinder(file.name)
                        : undefined
                    }
                    onDelete={() => setDeleteTarget({ name: file.name, isDirectory: file.isDirectory })}
                  />
                </div>

                {isThisDecrypting && (
                  <div className="w-full h-1.5 rounded-full overflow-hidden" style={{ background: 'var(--surface-alt)' }}>
                    <div
                      className="h-full rounded-full transition-all duration-200"
                      style={{
                        background: 'var(--success)',
                        width: getDecryptProgressBarWidth(decryptStage, decryptProgress),
                      }}
                    />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      ) : (
        <div
          {...(hasFilterTabs ? getFilterTabPanelProps() : {})}
          className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3"
        >
          {filteredFiles.map((file) => {
            const isDirectory = !!file.isDirectory;
            const isEncrypted = !isDirectory && isEncryptedPayloadFilename(file.name);
            const canPreview = isPreviewableFile(file.name, isDirectory);
            const gridImageKey = getGridImageKey(file.name, file.modifiedAt, file.size);
            const useRawFallback = rawFallbackImages.has(gridImageKey);
            const isImg = canRequestGridThumbnail(file.name, isDirectory) && !brokenImages.has(gridImageKey);
            const thumbnailSrc = useRawFallback
              ? appendAuthQueryParams(serverUrl(file.path))
              : appendAuthQueryParams(
                  serverUrl(buildGridThumbnailPath(file.name, file.modifiedAt, file.size, GRID_THUMBNAIL_WIDTH))
                );
            const badge = getFileBadge(file.name, isDirectory);
            const downloadKey = isDirectory ? `${file.name}.zip` : file.name;
            const activeDownload = getActiveDownloadForKey(downloadKey);
            const isThisDownloading = Boolean(activeDownload);
            const isThisDecrypting = isDecrypting && decryptTarget?.path === file.path;
            const isSelected = selectedFiles.has(file.name);
            const isEditingThis = renamingItem === file.name;
            const cardTiming = localDownloadTimings[downloadKey] || localDownloadTimings[file.name] || transferTimings[downloadKey] || transferTimings[file.name];

            return (
              <div
                key={file.name}
                className="rounded-xl p-3.5 flex flex-col justify-between transition-colors"
                style={{
                  background: isSelected ? 'var(--accent-soft)' : 'var(--surface-alt)',
                  border: `1px solid ${isSelected ? 'var(--accent)' : 'var(--border)'}`,
                }}
              >
                {/* Uniform Visual Top Preview Area (Thumbnail or Folder/File Emblem) */}
                {isImg ? (
                  <InteractiveSurface
                    {...buildVaultItemInteractiveSurfaceProps({
                      name: file.name,
                      isDirectory: false,
                      canPreview,
                      onPreview: () => setPreviewFile(file),
                      previewLabel: t('fileTransfer.previewItemAria', { name: file.name }),
                    })}
                    className="relative block w-full h-28 mb-3 rounded-lg overflow-hidden bg-black/5 dark:bg-black/20"
                    style={{ border: '1px solid var(--border)' }}
                  >
                    <img
                      src={thumbnailSrc}
                      alt={file.name}
                      className="w-full h-full object-cover"
                      loading="lazy"
                      decoding="async"
                      width={GRID_THUMBNAIL_WIDTH}
                      height={GRID_THUMBNAIL_HEIGHT}
                      onError={() => {
                        if (!useRawFallback && canFallbackToRawThumbnail(file.name, file.size, isDirectory)) {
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
                      }}
                    />
                  </InteractiveSurface>
                ) : (
                  <InteractiveSurface
                    {...buildVaultItemInteractiveSurfaceProps({
                      name: file.name,
                      isDirectory,
                      canPreview,
                      onOpenFolder: () => handleOpenFolder(file),
                      onPreview: () => setPreviewFile(file),
                      openFolderLabel: t('fileTransfer.openFolderAria', { name: file.name }),
                      previewLabel: t('fileTransfer.previewItemAria', { name: file.name }),
                    })}
                    className="relative w-full h-28 mb-3 rounded-lg flex flex-col items-center justify-center gap-1.5"
                    style={{ background: 'var(--surface)', border: '1px solid var(--border)' }}
                  >
                    {isDirectory ? (
                      <M3FolderIcon className="w-7 h-7 text-amber-500" />
                    ) : isEncrypted ? (
                      <Lock className="w-7 h-7" style={{ color: 'var(--success)' }} />
                    ) : (
                      <M3DocumentIcon className="w-7 h-7" style={{ color: 'var(--accent)' }} />
                    )}
                    <span
                      className="text-[11px] font-mono font-semibold px-2 py-0.5 rounded-full"
                      style={{ background: 'var(--surface-alt)', color: 'var(--text-secondary)' }}
                    >
                      {formatByteCount(file.size)}
                    </span>
                  </InteractiveSurface>
                )}

                <div className="flex items-center gap-2.5 min-w-0">
                  <button
                    onClick={() => toggleSelectFile(file.name)}
                    className="w-6 h-6 min-w-6 min-h-6 flex items-center justify-center shrink-0"
                    style={{ color: isSelected ? 'var(--accent)' : 'var(--text-tertiary)' }}
                    title={isSelected ? 'Deselect' : 'Select'}
                  >
                    {isSelected ? <CheckSquare className="w-4 h-4" /> : <Square className="w-4 h-4 opacity-50" />}
                  </button>

                  <div className="min-w-0 flex-1">
                    {isEditingThis ? (
                      <VaultInlineRenameForm
                        targetPath={file.name}
                        initialName={file.name}
                        isDirectory={isDirectory}
                        variant="grid"
                        testIdPrefix="inline-rename"
                        fallbackError="Failed to rename item"
                        onRenamed={(updatedName) => handleItemRenamed(file.name, updatedName)}
                        onError={showToast}
                        onCancel={() => setRenamingItem(null)}
                      />
                    ) : (
                      <p className="text-xs font-semibold truncate" style={{ color: 'var(--text-primary)' }} title={file.name}>
                        {file.name}
                      </p>
                    )}
                    <p className="text-[11px] font-mono tabular-nums mt-0.5 truncate" style={{ color: 'var(--text-tertiary)' }}>
                      {badge.label} ·{' '}
                      {isDirectory
                        ? `${file.fileCount || 0} items · ${formatByteCount(file.size)}`
                        : formatByteCount(file.size)}
                      {cardTiming ? ` · ${cardTiming.kind === 'upload' ? 'Up' : 'Down'} ${formatDurationMs(cardTiming.durationMs)}` : ''}
                    </p>
                  </div>
                </div>

                <VaultItemActionBar
                  layout="grid"
                  itemName={file.name}
                  shareRelPath={file.name}
                  isDirectory={isDirectory}
                  isEncrypted={isEncrypted}
                  canPreview={canPreview}
                  isEditing={isEditingThis}
                  isOpeningFolder={loadingFolderName === file.name}
                  isDownloading={isThisDownloading}
                  activeDownload={activeDownload}
                  isDecrypting={isThisDecrypting}
                  decryptStage={decryptStage}
                  decryptProgress={decryptProgress}
                  activeLinkPaths={activeLinkPaths}
                  encryptedMenuCloseSignal={encryptedMenuCloseSignal}
                  onRename={() => setRenamingItem(file.name)}
                  onOpenFolder={() => handleOpenFolder(file)}
                  onPreview={() => setPreviewFile(file)}
                  onDecrypt={() => openDecryptModal({ path: file.path, name: file.name, size: file.size })}
                  onDownload={() => handleSafeDownload(file.path, isDirectory ? `${file.name}.zip` : file.name, file.size)}
                  onDownloadEncrypted={() => handleSafeDownload(file.path, file.name, file.size)}
                  onShare={() =>
                    openSingleShareModal({
                      relPath: file.name,
                      name: file.name,
                      size: file.size,
                      isDirectory,
                      fileCount: file.fileCount,
                    })
                  }
                  onDelete={() => setDeleteTarget({ name: file.name, isDirectory: file.isDirectory })}
                />
              </div>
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
              onClose={() => {
                setShareModalConfig(null);
                setOpenShareModalLinkId(null);
              }}
            />
          }
        >
          {shareLinksContext.isProvided ? (
            <ShareLinkModal
              config={shareModalConfig}
              onClose={() => {
                setShareModalConfig(null);
                setOpenShareModalLinkId(null);
              }}
              serverInfo={serverInfo}
              showToast={showToast}
            />
          ) : (
            <ShareLinksContext.Provider value={shareLinksContext}>
              <ShareLinkModal
                config={shareModalConfig}
                onClose={() => {
                  setShareModalConfig(null);
                  setOpenShareModalLinkId(null);
                }}
                serverInfo={serverInfo}
                showToast={showToast}
              />
            </ShareLinksContext.Provider>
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
          {shareLinksContext.isProvided ? (
            <ActiveLinksDrawer
              isOpen={isActiveLinksOpen}
              onClose={() => setIsActiveLinksOpen(false)}
              serverInfo={serverInfo}
              onEditLink={(item) => {
                setIsActiveLinksOpen(false);
                if (item.mode === 'receive') {
                  setShareModalConfig({ mode: 'receive', linkId: item.id });
                } else {
                  const items = Array.isArray(item.items) && item.items.length > 0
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
              }}
              showToast={showToast}
            />
          ) : (
            <ShareLinksContext.Provider value={shareLinksContext}>
              <ActiveLinksDrawer
                isOpen={isActiveLinksOpen}
                onClose={() => setIsActiveLinksOpen(false)}
                serverInfo={serverInfo}
                onEditLink={(item) => {
                  setIsActiveLinksOpen(false);
                  if (item.mode === 'receive') {
                    setShareModalConfig({ mode: 'receive', linkId: item.id });
                  } else {
                    const items = Array.isArray(item.items) && item.items.length > 0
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
                }}
                showToast={showToast}
              />
            </ShareLinksContext.Provider>
          )}
        </Suspense>
      )}

      <ConfirmModal
        isOpen={!!deleteTarget}
        title={deleteTarget?.isDirectory ? 'Delete Folder?' : 'Delete File?'}
        message={
          deleteTarget?.isDirectory
            ? 'All nested files inside this folder will be permanently erased.'
            : 'This file will be permanently removed from AirBridge storage.'
        }
        itemName={deleteTarget?.name}
        itemType={deleteTarget?.isDirectory ? 'folder' : 'file'}
        confirmLabel={deleteTarget?.isDirectory ? 'Delete Folder' : 'Delete File'}
        onConfirm={() => {
          if (deleteTarget) executeDelete(deleteTarget.name);
        }}
        onClose={() => setDeleteTarget(null)}
      />

      <ConfirmModal
        isOpen={showBulkConfirm}
        title={`Delete ${selectedFiles.size} Item${selectedFiles.size === 1 ? '' : 's'}?`}
        message={`Permanently delete ${selectedFiles.size} selected item(s) from AirBridge storage?`}
        itemName={`${selectedFiles.size} selected items`}
        itemType="file"
        confirmLabel={isBulkDeleting ? 'Deleting...' : `Delete ${selectedFiles.size}`}
        onConfirm={executeBulkDelete}
        onClose={() => setShowBulkConfirm(false)}
      />

      <AccessibleModal
        isOpen={!!decryptTarget}
        onClose={closeDecryptModal}
        role="dialog"
        ariaLabelledBy="decrypt-modal-title"
        wrapperClassName="fixed inset-0 z-50 flex items-center justify-center p-4"
        className="max-w-sm p-6"
      >
        <div className="space-y-4">
          <div className="flex items-center justify-between">
            <h3 id="decrypt-modal-title" className="font-display text-base font-bold flex items-center gap-2" style={{ color: 'var(--text-primary)' }}>
              <Lock className="w-4 h-4" style={{ color: 'var(--success)' }} />
              <span>Unlock &amp; Save</span>
            </h3>
            <button
              type="button"
              onClick={closeDecryptModal}
              className="w-7 h-7 rounded-full flex items-center justify-center hover:bg-black/5 dark:hover:bg-white/10"
              aria-label={t('common.close')}
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <p className="text-xs truncate font-mono" style={{ color: 'var(--text-secondary)' }}>
            {decryptTarget?.name}
          </p>

          {!webCryptoReady ? (
            <div className="space-y-4">
              <div
                className="rounded-xl p-3.5 text-xs space-y-1.5"
                style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
              >
                <p className="font-semibold" style={{ color: 'var(--text-primary)' }}>
                  {t('shareDownload.webCryptoRequired')}
                </p>
                <p style={{ color: 'var(--text-secondary)' }}>
                  {httpsSwitchUrl
                    ? t('shareDownload.switchToHttps')
                    : t('shareDownload.webCryptoRequired')}
                </p>
              </div>
              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={closeDecryptModal}
                  className="ab-btn ab-btn-ghost h-9 px-3 text-xs"
                >
                  {t('common.cancel')}
                </button>
                {httpsSwitchUrl && (
                  <a
                    href={httpsSwitchUrl}
                    className="ab-btn ab-btn-success h-9 px-4 text-xs"
                  >
                    <Lock className="w-3.5 h-3.5" />
                    <span>{t('shareDownload.switchToHttps')}</span>
                  </a>
                )}
              </div>
            </div>
          ) : (
            <form onSubmit={handleDecryptAndSave} className="space-y-3">
              <PassphraseInput
                size="md"
                value={decryptPassphrase}
                onChange={(e) => setDecryptPassphrase(e.target.value)}
                placeholder={t('shareDownload.passphrasePlaceholder')}
                aria-label={t('shareDownload.passphrasePlaceholder')}
                autoFocus
                disabled={isDecrypting}
              />

              <LiveStatusRegion
                politeness="polite"
                visuallyHidden
                active={isDecrypting}
                data-testid="vault-decrypt-stage-status"
              >
                {isDecrypting
                  ? decryptStage === 'decrypting'
                    ? 'Decrypting file...'
                    : 'Downloading encrypted file...'
                  : null}
              </LiveStatusRegion>

              {isDecrypting && (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-[11px] font-mono tabular-nums" style={{ color: 'var(--text-secondary)' }}>
                    <span>
                      {decryptStage === 'decrypting'
                        ? 'Decrypting file...'
                        : decryptProgress && decryptProgress.percent !== null
                          ? `Downloading ${decryptProgress.percent}%`
                          : 'Downloading...'}
                    </span>
                    {decryptStage === 'downloading' && decryptProgress && (
                      <span>
                        {decryptProgress.total > 0
                          ? `${formatByteCount(decryptProgress.loaded)} / ${formatByteCount(decryptProgress.total)}`
                          : formatByteCount(decryptProgress.loaded)}
                      </span>
                    )}
                  </div>
                  <ProgressBar
                    value={decryptStage === 'decrypting' ? 100 : (decryptProgress?.percent ?? 15)}
                    label={decryptStage === 'decrypting' ? 'Decrypting file progress' : 'Encrypted file download progress'}
                    valueText={
                      decryptStage === 'decrypting'
                        ? 'Decrypting file'
                        : decryptProgress && decryptProgress.percent !== null
                          ? `Downloading ${decryptProgress.percent}%`
                          : 'Downloading'
                    }
                    trackStyle={{ background: 'var(--surface-alt)' }}
                    fillStyle={{ background: 'var(--success)' }}
                    data-testid="vault-decrypt-progressbar"
                  />
                </div>
              )}

              <LiveStatusRegion
                politeness="assertive"
                active={Boolean(decryptError)}
                data-testid="vault-decrypt-error"
                className="text-xs font-medium"
                style={{ color: 'var(--status-danger-text)' }}
              >
                {decryptError}
              </LiveStatusRegion>

              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={closeDecryptModal}
                  disabled={isDecrypting}
                  className="ab-btn ab-btn-ghost h-9 px-3 text-xs"
                >
                  {t('common.cancel')}
                </button>
                <button
                  type="submit"
                  disabled={isDecrypting || !decryptPassphrase}
                  className="ab-btn ab-btn-success h-9 px-4 text-xs"
                >
                  {isDecrypting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Lock className="w-3.5 h-3.5" />}
                  <span>
                    {isDecrypting
                      ? decryptStage === 'decrypting'
                        ? t('shareDownload.decrypting')
                        : t('shareDownload.downloadingEncrypted')
                      : t('encryptedMenu.decryptDownload')}
                  </span>
                </button>
              </div>
            </form>
          )}
        </div>
      </AccessibleModal>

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

      <AccessibleModal
        isOpen={showFolderModal}
        onClose={() => {
          if (!isSavingFolder) {
            setShowFolderModal(false);
            setFolderError('');
          }
        }}
        role="dialog"
        ariaLabelledBy="vault-folder-modal-title"
        wrapperClassName="fixed inset-0 z-50 flex items-center justify-center p-4"
        className="max-w-md p-6"
      >
        <div className="space-y-4">
          <div className="flex items-center justify-between">
            <h3
              id="vault-folder-modal-title"
              className="font-display text-base font-bold flex items-center gap-2"
              style={{ color: 'var(--text-primary)' }}
            >
              <Folder className="w-4 h-4" style={{ color: 'var(--accent)' }} />
              <span>Change Host Save Folder</span>
            </h3>
            <button
              type="button"
              onClick={() => {
                if (!isSavingFolder) {
                  setShowFolderModal(false);
                  setFolderError('');
                }
              }}
              className="w-7 h-7 rounded-full flex items-center justify-center hover:bg-black/5 dark:hover:bg-white/10"
              aria-label={t('common.close')}
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <p className="text-xs leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
            Enter an existing writable directory on this host machine. New uploads and vault listings will immediately switch to the selected folder while in-flight transfers finish cleanly.
          </p>

          <form onSubmit={handleSaveVaultFolder} className="space-y-3">
            <div>
              <label htmlFor="vault-folder-path-input" className="block text-xs font-medium mb-1.5" style={{ color: 'var(--text-secondary)' }}>
                Directory Path
              </label>
              <input
                id="vault-folder-path-input"
                data-testid="vault-folder-input"
                type="text"
                value={folderInput}
                onChange={(e) => {
                  setFolderInput(e.target.value);
                  if (folderError) setFolderError('');
                }}
                placeholder="~/Downloads/AirBridge"
                autoFocus
                disabled={isSavingFolder}
                aria-invalid={Boolean(folderError)}
                aria-describedby={folderError ? 'vault-folder-error' : undefined}
                className="ab-input h-9 text-xs font-mono w-full"
              />
            </div>

            <LiveStatusRegion
              id="vault-folder-error"
              politeness="assertive"
              active={Boolean(folderError)}
              data-testid="vault-folder-error"
              className="text-xs text-ab-statusDanger font-medium"
            >
              {folderError}
            </LiveStatusRegion>

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => {
                  setShowFolderModal(false);
                  setFolderError('');
                }}
                disabled={isSavingFolder}
                className="ab-btn ab-btn-ghost h-9 px-3 text-xs"
              >
                {t('common.cancel')}
              </button>
              <button
                type="submit"
                disabled={isSavingFolder || !folderInput.trim()}
                data-testid="vault-folder-save"
                className="ab-btn ab-btn-primary h-9 px-4 text-xs"
              >
                {isSavingFolder ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
                <span>{isSavingFolder ? t('officeSecurity.saving') : t('header.saveFolder')}</span>
              </button>
            </div>
          </form>
        </div>
      </AccessibleModal>
    </div>
  );
};
