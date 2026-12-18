import { serverUrl } from '../utils/serverUrl';
import React, { useState, useMemo, useId, useRef, useEffect, lazy, Suspense } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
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
  Eye,
  FolderOpen,
  Share2,
  Zap,
  CheckCircle2,
  X,
  Lock,
  EyeOff,
  Link2,
  MoreVertical,
  Folder,
  SquarePen,
  Check,
  ChevronDown,
} from 'lucide-react';
import type { CollisionPolicy, RoomSettings, ServerInfo } from '../hooks/useWebSocket';
import type { VaultFileItem } from '../hooks/useVaultFiles';
import { M3FolderIcon, M3DocumentIcon } from './M3Icons';
import type { OpenedFolderState } from './FolderBrowser';
import { ConfirmModal } from './ConfirmModal';
import { AccessibleModal } from './AccessibleModal';
import { FilePreviewModal } from './FilePreviewModal';
import { isPreviewableFile } from '../utils/filePreview';
import type { ShareLinkModalConfig, ShareLinkTarget } from './ShareLinkModal';
import { useShareLinks, normalizeShareRelPath } from '../hooks/useShareLinks';

const FolderBrowser = lazy(() => import('./FolderBrowser').then((m) => ({ default: m.FolderBrowser })));
const ShareLinkModal = lazy(() => import('./ShareLinkModal').then((m) => ({ default: m.ShareLinkModal })));
const ActiveLinksDrawer = lazy(() => import('./ActiveLinksDrawer').then((m) => ({ default: m.ActiveLinksDrawer })));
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
import {
  buildHttpsSwitchUrl,
  decryptBufferAesGcm,
  isEncryptedPayloadFilename,
  isWebCryptoAvailable,
  readResponseWithProgress,
  type DownloadProgress,
} from '../utils/e2ee';
import {
  getMobileSaveHint,
  isIosDevice,
  isMobileDevice,
  type DownloadStats,
} from '../utils/download';
import { useTransferManager } from '../hooks/useTransferManager';
import { formatDurationMs, formatSecondsCompact, formatByteCount } from '../utils/formatDuration';

export interface TransferTimingRecord {
  kind: 'upload' | 'download';
  durationMs: number;
  speedMBs?: number;
}

interface FileTransferProps {
  isAndroid: boolean;
  isMac: boolean;
  isWindows?: boolean;
  serverInfo?: ServerInfo | null;
  files: VaultFileItem[];
  onOptimisticRemove: (names: string | string[]) => void;
  onRefreshFiles: () => void;
  transferTimings?: Record<string, TransferTimingRecord>;
  onRecordTiming?: (name: string, timing: TransferTimingRecord) => void;
  autoReceiveDrops: boolean;
  onToggleAutoReceiveDrops: () => void;
  mobileTurboParallel: boolean;
  onToggleMobileTurboParallel: () => void;
  encryptEnabled?: boolean;
  showToast: (msg: string) => void;
  roomSettings?: RoomSettings;
  onUpdateRoomSettings?: (patch: Partial<RoomSettings>) => Promise<boolean>;
  onUpdateVaultDestination?: (destination: string) => Promise<{ ok: boolean; downloadsDir?: string; error?: string }>;
  companionDeck?: React.ReactNode;
}

type FilterCategory = 'all' | 'folders' | 'media' | 'docs';

const MAX_BULK_DELETE_FILES = 500;

export const FileTransfer: React.FC<FileTransferProps> = ({
  isMac,
  isWindows = false,
  serverInfo,
  files: allFiles,
  onOptimisticRemove,
  onRefreshFiles,
  transferTimings = {},
  autoReceiveDrops,
  onToggleAutoReceiveDrops,
  mobileTurboParallel,
  onToggleMobileTurboParallel,
  encryptEnabled = false,
  showToast,
  roomSettings,
  onUpdateRoomSettings,
  onUpdateVaultDestination,
}) => {
  const { enqueueDownload, getActiveDownloadForKey } = useTransferManager();
  const { links: activeShareLinks, activeLinkPaths, revokeLink } = useShareLinks();
  const [isActiveLinksOpen, setIsActiveLinksOpen] = useState(false);
  const [previewFile, setPreviewFile] = useState<VaultFileItem | null>(null);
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
  const [lastDownload, setLastDownload] = useState<{
    filename: string;
    trackingKey?: string;
    path: string;
    size?: number;
    mode: DownloadStats['mode'];
    durationMs?: number;
    avgSpeedMBs?: number;
    blobUrl?: string;
    mimeType?: string;
    saveHint: string;
  } | null>(null);
  const [openedFolder, setOpenedFolder] = useState<OpenedFolderState | null>(null);
  const [loadingFolderName, setLoadingFolderName] = useState<string | null>(null);
  const [decryptTarget, setDecryptTarget] = useState<{ path: string; name: string; size?: number } | null>(null);
  const [shareModalConfig, setShareModalConfig] = useState<ShareLinkModalConfig | null>(null);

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
  const [decryptPassphrase, setDecryptPassphrase] = useState('');
  const [showDecryptPass, setShowDecryptPass] = useState(false);
  const [isDecrypting, setIsDecrypting] = useState(false);
  const [decryptStage, setDecryptStage] = useState<'idle' | 'downloading' | 'decrypting'>('idle');
  const [decryptProgress, setDecryptProgress] = useState<DownloadProgress | null>(null);
  const [decryptError, setDecryptError] = useState('');
  const [openEncryptedMenuKey, setOpenEncryptedMenuKey] = useState<string | null>(null);
  const decryptCacheRef = useRef<{ path: string; bytes: Uint8Array<ArrayBuffer> } | null>(null);
  const webCryptoReady = isWebCryptoAvailable();
  const httpsSwitchUrl = buildHttpsSwitchUrl(serverInfo?.httpsPort);
  const hasEncryptedFiles = useMemo(
    () => allFiles.some((f) => !f.isDirectory && isEncryptedPayloadFilename(f.name)),
    [allFiles]
  );

  useEffect(() => {
    if (!openEncryptedMenuKey) return;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest('[data-encrypted-menu]')) return;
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

  const openDecryptModal = (target: { path: string; name: string; size?: number }) => {
    setOpenEncryptedMenuKey(null);
    setDecryptError('');
    setDecryptPassphrase('');
    setDecryptStage('idle');
    setDecryptProgress(null);
    decryptCacheRef.current = null;
    setDecryptTarget(target);
  };

  const closeDecryptModal = () => {
    if (isDecrypting) return;
    setDecryptTarget(null);
    setDecryptError('');
    setDecryptPassphrase('');
    setDecryptStage('idle');
    setDecryptProgress(null);
    decryptCacheRef.current = null;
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
  const [renameValue, setRenameValue] = useState('');
  const [isRenaming, setIsRenaming] = useState(false);
  const renameInputRef = useRef<HTMLInputElement | null>(null);

  const openFolderModal = () => {
    setFolderInput(serverInfo?.downloadsDir || '');
    setFolderError('');
    setShowFolderModal(true);
  };

  const handleSaveVaultFolder = async (e: React.FormEvent) => {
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

  const startInlineRename = (name: string, isDirectory?: boolean) => {
    setRenamingItem(name);
    setRenameValue(name);
    setTimeout(() => {
      const input = renameInputRef.current;
      if (!input) return;
      input.focus();
      if (!isDirectory) {
        const dotIdx = name.lastIndexOf('.');
        if (dotIdx > 0) {
          input.setSelectionRange(0, dotIdx);
          return;
        }
      }
      input.select();
    }, 0);
  };

  const cancelInlineRename = () => {
    setRenamingItem(null);
    setRenameValue('');
  };

  const submitInlineRename = async (originalName: string) => {
    const trimmed = renameValue.trim();
    if (!trimmed || trimmed === originalName) {
      cancelInlineRename();
      return;
    }
    setIsRenaming(true);
    try {
      const res = await fetch(serverUrl('/api/files/rename'), {
        method: 'POST',
        headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ path: originalName, newName: trimmed }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        const updatedName = typeof data.newName === 'string' ? data.newName : trimmed;
        cancelInlineRename();
        setSelectedFiles((prev) => {
          if (!prev.has(originalName)) return prev;
          const next = new Set(prev);
          next.delete(originalName);
          next.add(updatedName);
          return next;
        });
        showToast(`Renamed to ${updatedName}`);
        onRefreshFiles();
      } else {
        showToast(data.error || 'Failed to rename item');
      }
    } catch {
      showToast('Failed to rename item');
    } finally {
      setIsRenaming(false);
    }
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

  const handleOpenInFinder = async (filename?: string) => {
    try {
      const headers = getAuthHeaders({ 'Content-Type': 'application/json' });
      const res = await fetch(serverUrl('/api/open-in-finder'), {
        method: 'POST',
        headers,
        body: JSON.stringify({ filename }),
      });
      if (res.ok) {
        const isWin = isWindows || serverInfo?.isWindows || serverInfo?.platform === 'win32';
        showToast(isWin ? 'Revealed in Explorer' : 'Revealed in Finder');
      }
    } catch {
      showToast('Failed to open file manager');
    }
  };

  const activeOpenedFolder =
    openedFolder && allFiles.some((f) => f.isDirectory && f.name === openedFolder.name)
      ? openedFolder
      : null;

  React.useEffect(() => {
    if (!lastDownload?.blobUrl) return;
    const timer = setTimeout(() => {
      setLastDownload((prev) => (prev && prev.blobUrl === lastDownload.blobUrl ? { ...prev, blobUrl: undefined } : prev));
    }, 115000);
    return () => clearTimeout(timer);
  }, [lastDownload?.blobUrl]);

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

  const handleShareDownloadedBlob = async () => {
    if (!lastDownload?.blobUrl || typeof navigator === 'undefined' || typeof navigator.share !== 'function') return;
    try {
      const resp = await fetch(lastDownload.blobUrl);
      const blob = await resp.blob();
      const shareFile = new File([blob], lastDownload.filename, {
        type: lastDownload.mimeType || blob.type || 'application/octet-stream',
      });
      if (typeof navigator.canShare === 'function' && !navigator.canShare({ files: [shareFile] })) {
        showToast('Use Save File to store directly in Downloads');
        return;
      }
      await navigator.share({
        files: [shareFile],
        title: lastDownload.filename,
      });
    } catch (err: any) {
      if (err?.name !== 'AbortError') {
        showToast('Could not open share sheet');
      }
    }
  };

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

  const handleDecryptAndSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!decryptTarget) return;
    if (!isWebCryptoAvailable()) {
      setDecryptError('Private decryption requires a secure HTTPS connection.');
      return;
    }
    if (!decryptPassphrase) {
      setDecryptError('Enter the passphrase used to encrypt this file.');
      return;
    }

    setIsDecrypting(true);
    setDecryptError('');
    try {
      const startedAt = performance.now();
      let cipherBytes =
        decryptCacheRef.current?.path === decryptTarget.path
          ? decryptCacheRef.current.bytes
          : null;

      if (!cipherBytes) {
        setDecryptStage('downloading');
        setDecryptProgress({
          loaded: 0,
          total: decryptTarget.size || 0,
          percent: decryptTarget.size ? 0 : null,
        });
        const dlToken = await ensureDownloadToken().catch(() => '');
        const separator = decryptTarget.path.includes('?') ? '&' : '?';
        const fetchPath = dlToken
          ? `${decryptTarget.path}${separator}dlToken=${encodeURIComponent(dlToken)}`
          : decryptTarget.path;
        const res = await fetch(serverUrl(fetchPath), { headers: getAuthHeaders() });
        if (!res.ok) {
          throw new Error(`Failed to fetch encrypted file (${res.status})`);
        }
        cipherBytes = await readResponseWithProgress(res, decryptTarget.size, (progress) => {
          setDecryptProgress(progress);
        });
        decryptCacheRef.current = { path: decryptTarget.path, bytes: cipherBytes };
      }
      setDecryptStage('decrypting');
      await new Promise((resolve) => setTimeout(resolve, 0));

      const decrypted = await decryptBufferAesGcm(cipherBytes, decryptPassphrase, decryptTarget.name);
      const blob = new Blob([decrypted.bytes], { type: decrypted.mimeType });
      const blobUrl = URL.createObjectURL(blob);

      const anchor = document.createElement('a');
      anchor.href = blobUrl;
      anchor.download = decrypted.name;
      anchor.style.display = 'none';
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);

      const durationMs = Math.max(1, Math.round(performance.now() - startedAt));
      setLastDownload({
        filename: decrypted.name,
        path: decryptTarget.path,
        size: decrypted.bytes.byteLength,
        mode: 'parallel',
        durationMs,
        blobUrl,
        mimeType: decrypted.mimeType,
        saveHint: isMobile ? mobileSaveHint : 'Browser Downloads folder',
      });
      showToast(`Unlocked & saved ${decrypted.name}`);
      decryptCacheRef.current = null;
      setDecryptTarget(null);
      setDecryptPassphrase('');
      setDecryptStage('idle');
      setDecryptProgress(null);
    } catch (err: any) {
      setDecryptError(err?.message || 'Decryption failed');
    } finally {
      setIsDecrypting(false);
      setDecryptStage('idle');
    }
  };

  const getFileBadge = (name: string, isDirectory?: boolean) => {
    if (isDirectory) return { icon: <FolderArchive className="w-4 h-4 text-amber-500" />, label: 'FOLDER', type: 'folder' };
    const ext = name.split('.').pop()?.toLowerCase();
    if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'heic', 'svg'].includes(ext || '')) {
      return { icon: <ImageIcon className="w-4 h-4 text-purple-500" />, label: ext?.toUpperCase() || 'IMG', type: 'media' };
    }
    if (['mp4', 'mov', 'mkv', 'webm', 'avi'].includes(ext || '')) {
      return { icon: <Film className="w-4 h-4 text-blue-500" />, label: ext?.toUpperCase() || 'VID', type: 'media' };
    }
    if (['mp3', 'm4a', 'wav', 'flac', 'aac'].includes(ext || '')) {
      return { icon: <Music className="w-4 h-4 text-amber-500" />, label: ext?.toUpperCase() || 'AUDIO', type: 'media' };
    }
    if (['apk'].includes(ext || '')) {
      return { icon: <Package className="w-4 h-4 text-emerald-500" />, label: 'APK', type: 'docs' };
    }
    return { icon: <FileText className="w-4 h-4 text-blue-500" />, label: ext?.toUpperCase() || 'FILE', type: 'docs' };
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

  const idPrefix = useId();
  const filterTabRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const filterTabs: { id: FilterCategory; label: string }[] = [
    { id: 'all', label: `All (${allFiles.length})` },
    ...(folderCount > 0 ? [{ id: 'folders' as const, label: `Folders (${folderCount})` }] : []),
    ...(mediaCount > 0 ? [{ id: 'media' as const, label: `Media (${mediaCount})` }] : []),
    ...(docCount > 0 ? [{ id: 'docs' as const, label: `Docs (${docCount})` }] : []),
  ];
  const activeFilterTabId: FilterCategory = filterTabs.some((t) => t.id === activeCategory)
    ? activeCategory
    : 'all';
  const vaultPanelId = `${idPrefix}-vault-panel`;
  const hasFilterTabs = !activeOpenedFolder && allFiles.length > 0;

  const handleFilterTabKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
    let nextIndex: number | null = null;
    if (e.key === 'ArrowRight') {
      nextIndex = (currentIndex + 1) % filterTabs.length;
    } else if (e.key === 'ArrowLeft') {
      nextIndex = (currentIndex - 1 + filterTabs.length) % filterTabs.length;
    } else if (e.key === 'Home') {
      nextIndex = 0;
    } else if (e.key === 'End') {
      nextIndex = filterTabs.length - 1;
    }
    if (nextIndex !== null) {
      e.preventDefault();
      setActiveCategory(filterTabs[nextIndex].id);
      filterTabRefs.current[nextIndex]?.focus();
    }
  };

  const vaultPathLabel = (serverInfo?.downloadsDir || '~/Downloads/AirBridge')
    .replace(/^\/Users\/[^/]+/, '~')
    .replace(/^[a-zA-Z]:\\Users\\[^\\]+/i, '~');

  return (
    <div className="w-full space-y-4">
      {/* Header Row: shows item count + total size + save folder pill + host controls */}
      <div className="flex flex-col gap-2.5">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-2 min-w-0">
          <h2 className="font-display text-sm font-bold tracking-tight" style={{ color: 'var(--text-primary)' }}>
            Shared Vault
          </h2>
          <span className="text-xs font-mono tabular-nums" style={{ color: 'var(--text-tertiary)' }}>
            {allFiles.length} {allFiles.length === 1 ? 'item' : 'items'}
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
              <span className="truncate max-w-[180px] sm:max-w-[260px]" style={{ color: 'var(--text-primary)' }}>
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
                Change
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
              <span className="truncate">{vaultPathLabel}</span>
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
            title="Manage active share links"
          >
            <span
              className={`w-2 h-2 rounded-full ${
                activeShareLinks.length > 0 ? 'bg-emerald-500' : 'bg-zinc-400'
              }`}
              aria-hidden="true"
            />
            <span>Active Links ({activeShareLinks.length})</span>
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
                Collisions:
              </span>
              <select
                aria-label="File collision policy"
                data-testid="collision-policy-select"
                value={collisionPolicy}
                disabled={isUpdatingPolicy}
                onChange={(e) => handleCollisionPolicyChange(e.target.value as CollisionPolicy)}
                className="appearance-none bg-transparent pr-4 font-medium outline-none cursor-pointer"
                style={{ color: 'var(--text-primary)' }}
              >
                <option value="auto_suffix">Auto-Suffix</option>
                <option value="overwrite">Overwrite</option>
                <option value="skip">Skip</option>
              </select>
              <ChevronDown
                className="pointer-events-none w-3.5 h-3.5 absolute right-2"
                style={{ color: 'var(--text-tertiary)' }}
              />
            </label>
          )}

          {(isMac || isWindows || serverInfo?.isWindows) && (
            <button
              onClick={() => handleOpenInFinder()}
              className="ab-btn ab-btn-ghost h-8 px-2.5 text-xs"
              title={isWindows || serverInfo?.isWindows ? 'Reveal in Explorer' : 'Reveal in Finder'}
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
                <span>Download All ({formatByteCount(totalVaultSize)})</span>
              </button>
            );
          })()}

          <button
            type="button"
            onClick={() => setShareModalConfig({ mode: 'receive' })}
            className="ab-btn ab-btn-ghost h-8 px-3 text-xs"
            title="Generate an isolated upload link so a guest can send files into the vault"
          >
            <Download className="w-3.5 h-3.5 shrink-0" />
            <span>Receive via Link</span>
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
            <span>{autoReceiveDrops ? 'Auto-Save ON' : 'Auto-Save OFF'}</span>
          </button>

          {isMobile && !isIos && (
            <button
              type="button"
              onClick={onToggleMobileTurboParallel}
              aria-pressed={mobileTurboParallel}
              className="ab-btn ab-btn-ghost h-8 px-2.5 text-xs"
              style={mobileTurboParallel ? { borderColor: 'var(--accent)', color: 'var(--accent)' } : undefined}
              title="Toggle 4-channel parallel chunk acceleration on Android (files <= 128 MB)"
            >
              <Zap className="w-3.5 h-3.5 shrink-0" />
              <span>{mobileTurboParallel ? 'Turbo 4x ON' : 'OS Direct'}</span>
            </button>
          )}

          {!activeOpenedFolder && allFiles.length > 0 && (
            <div
              className="flex items-center p-0.5 rounded-lg ml-auto sm:ml-0"
              style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
            >
              <button
                onClick={() => setViewMode('table')}
                className="relative w-7 h-7 rounded-md flex items-center justify-center transition-colors"
                style={{
                  color: viewMode === 'table' ? 'var(--text-primary)' : 'var(--text-tertiary)',
                }}
                title="List view"
              >
                {viewMode === 'table' && (
                  <motion.div
                    layoutId="vaultViewModePill"
                    className="absolute inset-0 rounded-md"
                    style={{ background: 'var(--surface)' }}
                    transition={{ type: 'spring', stiffness: 520, damping: 36 }}
                  />
                )}
                <List className="w-3.5 h-3.5 relative z-10" />
              </button>
              <button
                onClick={() => setViewMode('grid')}
                className="relative w-7 h-7 rounded-md flex items-center justify-center transition-colors"
                style={{
                  color: viewMode === 'grid' ? 'var(--text-primary)' : 'var(--text-tertiary)',
                }}
                title="Grid view"
              >
                {viewMode === 'grid' && (
                  <motion.div
                    layoutId="vaultViewModePill"
                    className="absolute inset-0 rounded-md"
                    style={{ background: 'var(--surface)' }}
                    transition={{ type: 'spring', stiffness: 520, damping: 36 }}
                  />
                )}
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
            role="tablist"
            aria-label="Filter shared files"
            className="flex items-center gap-4 border-b sm:border-b-0 overflow-x-auto scrollbar-none pb-1 sm:pb-0"
            style={{ borderColor: 'var(--border)' }}
          >
            {filterTabs.map((tab, idx) => {
              const active = activeFilterTabId === tab.id;
              return (
                <button
                  key={tab.id}
                  ref={(el) => {
                    filterTabRefs.current[idx] = el;
                  }}
                  id={`${idPrefix}-vault-tab-${tab.id}`}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  aria-controls={vaultPanelId}
                  tabIndex={active ? 0 : -1}
                  onClick={() => setActiveCategory(tab.id)}
                  onKeyDown={(e) => handleFilterTabKeyDown(e, idx)}
                  className="relative pb-2 text-xs transition-colors shrink-0"
                  style={{
                    color: active ? 'var(--text-primary)' : 'var(--text-tertiary)',
                    fontWeight: active ? 600 : 500,
                  }}
                >
                  {tab.label}
                  {active && (
                    <motion.div
                      layoutId="vaultFilterUnderline"
                      className="absolute bottom-0 inset-x-0 h-0.5 rounded-full"
                      style={{ background: 'var(--text-primary)' }}
                      transition={{ type: 'spring', stiffness: 520, damping: 36 }}
                    />
                  )}
                </button>
              );
            })}
          </div>

          <div className="relative w-full sm:w-60 shrink-0">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5"
              style={{ color: 'var(--text-tertiary)' }}
            />
            <input
              type="text"
              placeholder="Search files..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="ab-input pl-9 pr-3 h-9 text-xs"
            />
          </div>
        </div>
      )}

      {/* Contextual Bulk Action Bar (root vault only) */}
      <AnimatePresence>
      {!activeOpenedFolder && selectedFiles.size > 0 && (
        <motion.div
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
            <span>{selectedFiles.size} of {filteredFiles.length} selected</span>
          </button>

          <div className="flex items-center gap-2">
            <button
              onClick={() => setSelectedFiles(new Set())}
              className="text-xs font-medium px-2 py-1"
              style={{ color: 'var(--text-secondary)' }}
            >
              Clear
            </button>
            <button
              type="button"
              onClick={openBulkShareModal}
              className="apple-press flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-blue-600 hover:bg-blue-500 text-white shadow-sm transition-colors"
            >
              <Link2 className="w-3.5 h-3.5" />
              <span>Share Link ({selectedFiles.size})</span>
            </button>
            <button
              onClick={() => setShowBulkConfirm(true)}
              disabled={isBulkDeleting}
              className="apple-press flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-rose-600 hover:bg-rose-700 text-white disabled:opacity-50"
            >
              {isBulkDeleting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Trash2 className="w-3.5 h-3.5" />}
              <span>Delete ({selectedFiles.size})</span>
            </button>
          </div>
        </motion.div>
      )}
      </AnimatePresence>

      {/* Mobile / Latest Download Save Location & Manual Action Card */}
      {lastDownload && (isMobile || lastDownload.blobUrl) && (
        <div
          className="mb-3 p-3 rounded-xl flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 text-xs"
          style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
        >
          <div className="flex items-start gap-2 min-w-0">
            <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0 mt-0.5" />
            <div className="min-w-0">
              <p className="font-semibold truncate" style={{ color: 'var(--text-primary)' }}>
                {lastDownload.mode === 'native' ? 'Downloading' : 'Ready / Saved'}: {lastDownload.filename}
                {lastDownload.avgSpeedMBs ? ` (${lastDownload.avgSpeedMBs} MB/s)` : ''}
              </p>
              <p className="text-[11px] mt-0.5" style={{ color: 'var(--text-secondary)' }}>
                Location: {lastDownload.saveHint}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0 flex-wrap">
            {lastDownload.blobUrl && (
              <a
                href={lastDownload.blobUrl}
                download={lastDownload.filename}
                className="ab-btn ab-btn-primary h-7 px-2.5 text-xs"
              >
                <Download className="w-3 h-3" />
                <span>Save File</span>
              </a>
            )}
            {lastDownload.blobUrl && typeof navigator !== 'undefined' && typeof navigator.share === 'function' && (
              <button
                type="button"
                onClick={handleShareDownloadedBlob}
                className="ab-btn ab-btn-ghost h-7 px-2.5 text-xs"
              >
                <Share2 className="w-3 h-3" />
                <span>Share / Photos</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => handleSafeDownload(lastDownload.path, lastDownload.filename, lastDownload.size, lastDownload.trackingKey)}
              className="ab-btn ab-btn-ghost h-7 px-2.5 text-xs"
            >
              <Download className="w-3 h-3" />
              <span>Again</span>
            </button>
            <button
              type="button"
              onClick={() => setLastDownload(null)}
              className="w-7 h-7 rounded-lg flex items-center justify-center"
              style={{ color: 'var(--text-tertiary)' }}
              aria-label="Dismiss save notice"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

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

      {/* Folder Browser (extracted self-contained component) */}
      {activeOpenedFolder ? (
        <Suspense fallback={null}>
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
      ) : filteredFiles.length === 0 ? (
        <div
          id={hasFilterTabs ? vaultPanelId : undefined}
          role={hasFilterTabs ? 'tabpanel' : undefined}
          aria-labelledby={hasFilterTabs ? `${idPrefix}-vault-tab-${activeFilterTabId}` : undefined}
          className="py-10 text-center rounded-2xl"
          style={{ border: '1px solid var(--border)' }}
        >
          <p className="text-sm font-medium" style={{ color: 'var(--text-secondary)' }}>
            {searchQuery ? 'No matching files' : 'No shared files yet'}
          </p>
          <p className="text-xs mt-1" style={{ color: 'var(--text-tertiary)' }}>
            Drop files or folders above to transfer across devices
          </p>
        </div>
      ) : viewMode === 'table' ? (
        <div
          id={hasFilterTabs ? vaultPanelId : undefined}
          role={hasFilterTabs ? 'tabpanel' : undefined}
          aria-labelledby={hasFilterTabs ? `${idPrefix}-vault-tab-${activeFilterTabId}` : undefined}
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
            const menuKey = `table:${file.name}`;
            const isMenuOpen = openEncryptedMenuKey === menuKey;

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
                        <form
                          onSubmit={(e) => {
                            e.preventDefault();
                            void submitInlineRename(file.name);
                          }}
                          className="flex items-center gap-1.5 min-w-0"
                        >
                          <input
                            ref={renameInputRef}
                            type="text"
                            value={renameValue}
                            onChange={(e) => setRenameValue(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Escape') {
                                e.preventDefault();
                                cancelInlineRename();
                              }
                            }}
                            disabled={isRenaming}
                            aria-label={`Rename ${file.name}`}
                            data-testid="inline-rename-input"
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
                            data-testid="inline-rename-save"
                            className="w-7 h-7 rounded-lg flex items-center justify-center shrink-0 transition-opacity disabled:opacity-50"
                            style={{ background: 'var(--accent)', color: '#ffffff' }}
                            title="Save name"
                            aria-label="Save name"
                          >
                            {isRenaming ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
                          </button>
                          <button
                            type="button"
                            onClick={cancelInlineRename}
                            disabled={isRenaming}
                            data-testid="inline-rename-cancel"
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
                        onClick={
                          isDirectory
                            ? () => handleOpenFolder(file)
                            : canPreview
                              ? () => setPreviewFile(file)
                              : undefined
                        }
                        aria-label={
                          isDirectory
                            ? `Open folder ${file.name}`
                            : canPreview
                              ? `Preview ${file.name}`
                              : undefined
                        }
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

                  {!isEditingThis && (
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() => startInlineRename(file.name, isDirectory)}
                        className="apple-press w-8 h-8 rounded-lg flex items-center justify-center transition-colors"
                        style={{ color: 'var(--text-secondary)' }}
                        title={isDirectory ? 'Rename folder' : 'Rename file'}
                        aria-label={`Rename ${file.name}`}
                      >
                        <SquarePen className="w-4 h-4" />
                      </button>

                      {isDirectory && (
                        <button
                          type="button"
                          onClick={() => handleOpenFolder(file)}
                          disabled={loadingFolderName === file.name}
                          className="ab-btn ab-btn-ghost h-8 px-2.5 text-xs"
                          title="Open folder to browse or save individual files"
                        >
                          {loadingFolderName === file.name ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <FolderOpen className="w-3.5 h-3.5" />
                          )}
                          <span>Open</span>
                        </button>
                      )}

                      {isPreviewableFile(file.name, isDirectory) && (
                        <button
                          onClick={() => setPreviewFile(file)}
                          className="apple-press w-8 h-8 rounded-lg flex items-center justify-center transition-colors"
                          style={{ color: 'var(--text-secondary)' }}
                          title="Preview"
                        >
                          <Eye className="w-4 h-4" />
                        </button>
                      )}

                      {isEncrypted ? (
                        <button
                          type="button"
                          onClick={() => openDecryptModal({ path: file.path, name: file.name, size: file.size })}
                          className="ab-btn ab-btn-success h-8 px-2.5 sm:px-3 text-xs"
                          title="Unlock and save decrypted file"
                        >
                          {isThisDecrypting ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <Lock className="w-3.5 h-3.5" />
                          )}
                          <span className="tabular-nums">
                            {isThisDecrypting
                              ? decryptStage === 'decrypting'
                                ? 'Decrypting file...'
                                : decryptProgress && decryptProgress.percent !== null
                                  ? `Downloading ${decryptProgress.percent}% · ${formatByteCount(decryptProgress.loaded)} / ${formatByteCount(decryptProgress.total)}`
                                  : `Downloading ${formatByteCount(decryptProgress?.loaded || 0)}`
                              : 'Decrypt & Save'}
                          </span>
                        </button>
                      ) : (
                        <button
                          onClick={() => handleSafeDownload(file.path, isDirectory ? `${file.name}.zip` : file.name, file.size)}
                          disabled={isThisDownloading}
                          className="ab-btn ab-btn-primary h-8 px-2.5 sm:px-3 text-xs"
                        >
                          {isThisDownloading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />}
                          <span>
                            {isThisDownloading && activeDownload && activeDownload.status === 'active'
                              ? `${Math.round(activeDownload.percent)}%${activeDownload.speedMBs ? ` · ${activeDownload.speedMBs} MB/s` : ''}${activeDownload.elapsedSecs !== undefined ? ` · ${formatSecondsCompact(activeDownload.elapsedSecs)}` : ''}`
                              : isThisDownloading
                                ? 'Queued'
                                : (isDirectory ? 'ZIP' : 'Save')}
                          </span>
                        </button>
                      )}

                      {(() => {
                        const hasActiveLink = activeLinkPaths.has(normalizeShareRelPath(file.name));
                        return (
                          <button
                            type="button"
                            onClick={() =>
                              openSingleShareModal({
                                relPath: file.name,
                                name: file.name,
                                size: file.size,
                                isDirectory,
                                fileCount: file.fileCount,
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
                                ? `Manage active share link for ${file.name}`
                                : `Share ${file.name} via Link`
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
                        <div className="relative" data-encrypted-menu>
                          <button
                            type="button"
                            onClick={() => setOpenEncryptedMenuKey(isMenuOpen ? null : menuKey)}
                            className="apple-press w-8 h-8 rounded-lg flex items-center justify-center transition-colors"
                            style={{ color: 'var(--text-secondary)' }}
                            title="More options"
                            aria-label={`More options for ${file.name}`}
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
                                disabled={isThisDownloading}
                                onClick={() => {
                                  setOpenEncryptedMenuKey(null);
                                  handleSafeDownload(file.path, file.name, file.size);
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

                      {(isMac || isWindows || serverInfo?.isWindows) && (
                        <button
                          onClick={() => handleOpenInFinder(file.name)}
                          className="apple-press hidden md:flex w-8 h-8 rounded-lg items-center justify-center transition-colors"
                          style={{ color: 'var(--text-secondary)' }}
                          title={isWindows || serverInfo?.isWindows ? 'Reveal in Explorer' : 'Reveal in Finder'}
                        >
                          <FolderOpen className="w-4 h-4" />
                        </button>
                      )}

                      <button
                        onClick={() => setDeleteTarget({ name: file.name, isDirectory: file.isDirectory })}
                        className="apple-press w-8 h-8 rounded-lg flex items-center justify-center ab-icon-btn-muted transition-colors"
                        title={file.isDirectory ? 'Delete folder' : 'Delete file'}
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  )}
                </div>

                {isThisDecrypting && (
                  <div className="w-full h-1.5 rounded-full overflow-hidden" style={{ background: 'var(--surface-alt)' }}>
                    <div
                      className="h-full rounded-full transition-all duration-200"
                      style={{
                        background: 'var(--success)',
                        width: decryptStage === 'decrypting' ? '100%' : `${decryptProgress?.percent ?? 15}%`,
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
          id={hasFilterTabs ? vaultPanelId : undefined}
          role={hasFilterTabs ? 'tabpanel' : undefined}
          aria-labelledby={hasFilterTabs ? `${idPrefix}-vault-tab-${activeFilterTabId}` : undefined}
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
            const menuKey = `grid:${file.name}`;
            const isMenuOpen = openEncryptedMenuKey === menuKey;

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
                    onClick={canPreview ? () => setPreviewFile(file) : undefined}
                    aria-label={canPreview ? `Preview ${file.name}` : undefined}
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
                    onClick={
                      isDirectory
                        ? () => handleOpenFolder(file)
                        : canPreview
                          ? () => setPreviewFile(file)
                          : undefined
                    }
                    aria-label={
                      isDirectory
                        ? `Open folder ${file.name}`
                        : canPreview
                          ? `Preview ${file.name}`
                          : undefined
                    }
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
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          void submitInlineRename(file.name);
                        }}
                        className="flex items-center gap-1"
                      >
                        <input
                          ref={renameInputRef}
                          type="text"
                          value={renameValue}
                          onChange={(e) => setRenameValue(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Escape') {
                              e.preventDefault();
                              cancelInlineRename();
                            }
                          }}
                          disabled={isRenaming}
                          aria-label={`Rename ${file.name}`}
                          className="h-7 px-2 rounded-md text-xs font-medium outline-none w-full min-w-0"
                          style={{
                            background: 'var(--surface)',
                            color: 'var(--text-primary)',
                            border: '1.5px solid var(--accent)',
                            boxShadow: '0 0 0 2px var(--accent-soft)',
                          }}
                        />
                        <button
                          type="submit"
                          disabled={isRenaming}
                          className="w-7 h-7 rounded-md flex items-center justify-center shrink-0"
                          style={{ background: 'var(--accent)', color: '#ffffff' }}
                          title="Save name"
                          aria-label="Save name"
                        >
                          {isRenaming ? <Loader2 className="w-3 h-3 animate-spin" /> : <Check className="w-3 h-3" />}
                        </button>
                        <button
                          type="button"
                          onClick={cancelInlineRename}
                          disabled={isRenaming}
                          className="w-7 h-7 rounded-md flex items-center justify-center shrink-0"
                          style={{
                            background: 'var(--surface)',
                            border: '1px solid var(--border)',
                            color: 'var(--text-secondary)',
                          }}
                          title="Cancel rename"
                          aria-label="Cancel rename"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      </form>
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

                <div className="mt-3 pt-2.5 flex items-center justify-between gap-2" style={{ borderTop: '1px solid var(--border)' }}>
                  <div className="flex items-center gap-1">
                    {isDirectory && (
                      <button
                        type="button"
                        onClick={() => handleOpenFolder(file)}
                        disabled={loadingFolderName === file.name}
                        className="ab-btn ab-btn-ghost h-8 px-2.5 text-xs"
                        title="Open folder"
                      >
                        {loadingFolderName === file.name ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <FolderOpen className="w-3.5 h-3.5" />
                        )}
                        <span>Open</span>
                      </button>
                    )}
                    {isEncrypted ? (
                      <button
                        type="button"
                        onClick={() => openDecryptModal({ path: file.path, name: file.name, size: file.size })}
                        className="ab-btn ab-btn-success h-8 px-3 text-xs"
                        title="Unlock and save decrypted file"
                      >
                        {isThisDecrypting ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Lock className="w-3.5 h-3.5" />
                        )}
                        <span>
                          {isThisDecrypting
                            ? decryptStage === 'decrypting'
                              ? 'Decrypting...'
                              : decryptProgress && decryptProgress.percent !== null
                                ? `${decryptProgress.percent}%`
                                : 'Downloading...'
                            : 'Decrypt & Save'}
                        </span>
                      </button>
                    ) : (
                      <button
                        onClick={() => handleSafeDownload(file.path, isDirectory ? `${file.name}.zip` : file.name, file.size)}
                        disabled={isThisDownloading}
                        className="ab-btn ab-btn-primary h-8 px-3 text-xs"
                      >
                        {isThisDownloading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />}
                        <span>
                          {isThisDownloading && activeDownload && activeDownload.status === 'active'
                            ? `${Math.round(activeDownload.percent)}%${activeDownload.speedMBs ? ` · ${activeDownload.speedMBs} MB/s` : ''}${activeDownload.elapsedSecs !== undefined ? ` · ${formatSecondsCompact(activeDownload.elapsedSecs)}` : ''}`
                            : isThisDownloading
                              ? 'Queued'
                              : (isDirectory ? 'ZIP' : 'Save')}
                        </span>
                      </button>
                    )}
                  </div>

                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => startInlineRename(file.name, isDirectory)}
                      className="apple-press w-8 h-8 rounded-lg flex items-center justify-center transition-colors"
                      style={{ color: 'var(--text-secondary)' }}
                      title={isDirectory ? 'Rename folder' : 'Rename file'}
                      aria-label={`Rename ${file.name}`}
                    >
                      <SquarePen className="w-4 h-4" />
                    </button>
                    {isEncrypted && (
                      <div className="relative" data-encrypted-menu>
                        <button
                          type="button"
                          onClick={() => setOpenEncryptedMenuKey(isMenuOpen ? null : menuKey)}
                          className="apple-press w-8 h-8 rounded-lg flex items-center justify-center transition-colors"
                          style={{ color: 'var(--text-secondary)' }}
                          title="More options"
                          aria-label={`More options for ${file.name}`}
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
                              disabled={isThisDownloading}
                              onClick={() => {
                                setOpenEncryptedMenuKey(null);
                                handleSafeDownload(file.path, file.name, file.size);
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
                    {isPreviewableFile(file.name, isDirectory) && (
                      <button
                        onClick={() => setPreviewFile(file)}
                        className="apple-press w-8 h-8 rounded-lg flex items-center justify-center"
                        style={{ color: 'var(--text-secondary)' }}
                        title="Preview"
                      >
                        <Eye className="w-4 h-4" />
                      </button>
                    )}
                    {(() => {
                      const hasActiveLink = activeLinkPaths.has(normalizeShareRelPath(file.name));
                      return (
                        <button
                          type="button"
                          onClick={() =>
                            openSingleShareModal({
                              relPath: file.name,
                              name: file.name,
                              size: file.size,
                              isDirectory,
                              fileCount: file.fileCount,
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
                              ? `Manage active share link for ${file.name}`
                              : `Share ${file.name} via Link`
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
                    <button
                      onClick={() => setDeleteTarget({ name: file.name, isDirectory: file.isDirectory })}
                      className="apple-press w-8 h-8 rounded-lg flex items-center justify-center ab-icon-btn-muted transition-colors"
                      title="Delete"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <FilePreviewModal
        file={previewFile}
        files={activeOpenedFolder ? activeOpenedFolder.files.map((entry) => ({ ...entry, name: entry.name.split('/').pop() || entry.name })) : filteredFiles}
        onSelectFile={setPreviewFile}
        onDownload={(f) => handleSafeDownload(f.path, f.isDirectory ? `${f.name}.zip` : f.name, f.size)}
        onClose={() => setPreviewFile(null)}
        showToast={showToast}
      />

      {shareModalConfig && (
        <Suspense fallback={null}>
          <ShareLinkModal
            config={shareModalConfig}
            onClose={() => setShareModalConfig(null)}
            serverInfo={serverInfo}
            showToast={showToast}
          />
        </Suspense>
      )}

      <Suspense fallback={null}>
        <ActiveLinksDrawer
          isOpen={isActiveLinksOpen}
          onClose={() => setIsActiveLinksOpen(false)}
          links={activeShareLinks}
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
          onRevokeLink={revokeLink}
          showToast={showToast}
        />
      </Suspense>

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
              aria-label="Close"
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
                  Secure connection required
                </p>
                <p style={{ color: 'var(--text-secondary)' }}>
                  {httpsSwitchUrl
                    ? 'Private decryption only runs over HTTPS so your passphrase stays on this device.'
                    : 'Private decryption requires HTTPS. Enable HTTPS on the host to unlock encrypted files.'}
                </p>
              </div>
              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={closeDecryptModal}
                  className="ab-btn ab-btn-ghost h-9 px-3 text-xs"
                >
                  Cancel
                </button>
                {httpsSwitchUrl && (
                  <a
                    href={httpsSwitchUrl}
                    className="ab-btn ab-btn-success h-9 px-4 text-xs"
                  >
                    <Lock className="w-3.5 h-3.5" />
                    <span>Switch to HTTPS</span>
                  </a>
                )}
              </div>
            </div>
          ) : (
            <form onSubmit={handleDecryptAndSave} className="space-y-3">
              <div className="relative flex items-center">
                <input
                  type={showDecryptPass ? 'text' : 'password'}
                  value={decryptPassphrase}
                  onChange={(e) => setDecryptPassphrase(e.target.value)}
                  placeholder="Enter a passphrase"
                  aria-label="Decryption passphrase"
                  autoFocus
                  disabled={isDecrypting}
                  className="ab-input h-9 text-xs pr-9 w-full"
                />
                <button
                  type="button"
                  onClick={() => setShowDecryptPass((p) => !p)}
                  className="absolute right-2.5 text-[#64748B] hover:text-[#0F172A] dark:hover:text-white"
                  aria-label={showDecryptPass ? 'Hide passphrase' : 'Show passphrase'}
                >
                  {showDecryptPass ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                </button>
              </div>

              {isDecrypting && (
                <div className="space-y-1.5" role="status" aria-live="polite">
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
                  <div className="w-full h-1.5 rounded-full overflow-hidden" style={{ background: 'var(--surface-alt)' }}>
                    <div
                      className="h-full rounded-full transition-all duration-200"
                      style={{
                        background: 'var(--success)',
                        width: decryptStage === 'decrypting' ? '100%' : `${decryptProgress?.percent ?? 15}%`,
                      }}
                    />
                  </div>
                </div>
              )}

              {decryptError && (
                <p role="alert" className="text-xs font-medium" style={{ color: 'var(--status-danger-text)' }}>
                  {decryptError}
                </p>
              )}

              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={closeDecryptModal}
                  disabled={isDecrypting}
                  className="ab-btn ab-btn-ghost h-9 px-3 text-xs"
                >
                  Cancel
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
                        ? 'Decrypting file...'
                        : 'Downloading...'
                      : 'Unlock & Save'}
                  </span>
                </button>
              </div>
            </form>
          )}
        </div>
      </AccessibleModal>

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
              aria-label="Close"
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
                className="ab-input h-9 text-xs font-mono w-full"
              />
            </div>

            {folderError && (
              <p data-testid="vault-folder-error" className="text-xs text-rose-500 font-medium">
                {folderError}
              </p>
            )}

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
                Cancel
              </button>
              <button
                type="submit"
                disabled={isSavingFolder || !folderInput.trim()}
                data-testid="vault-folder-save"
                className="ab-btn ab-btn-primary h-9 px-4 text-xs"
              >
                {isSavingFolder ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
                <span>{isSavingFolder ? 'Saving...' : 'Save Folder'}</span>
              </button>
            </div>
          </form>
        </div>
      </AccessibleModal>
    </div>
  );
};
