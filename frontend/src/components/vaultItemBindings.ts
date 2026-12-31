import { useCallback } from 'react';
import type { VaultFileItem } from '../hooks/useVaultFiles';
import type { VaultFileClassification } from '../utils/fileClassification';
import type { VaultDecryptProgressState, VaultDecryptStage } from '../utils/vaultItemActions';
import type { ShareLinkTarget } from './ShareLinkModal';
import type { VaultInlineRenameFormProps } from './VaultInlineRenameForm';
import type { VaultItemActionBarProps } from './VaultItemActionBar';
import type { VaultMoveTargetItem } from './VaultMoveModal';
import type { ShowToastOptions } from '../hooks/useWebSocket';
import { useActiveDownloadForKey } from '../hooks/useTransferManager';
import { getFallbackLang, useTranslation } from '../i18n';
import { VAULT_MOVE_MIME, isSameOrDescendantPath } from '../utils/vaultExplorer';

export interface TransferTimingRecord {
  kind: 'upload' | 'download';
  durationMs: number;
  speedMBs?: number;
}

export interface VaultRowEntry {
  file: VaultFileItem;
  relPath: string;
  classification: VaultFileClassification;
  nameLower: string;
  isDirectory: boolean;
  isEncrypted: boolean;
  canPreview: boolean;
  downloadKey: string;
  gridImageKey: string;
  canRequestThumbnail: boolean;
}

export interface VaultItemBaseProps {
  entry: VaultRowEntry;
  currentDir: string;
  isSelected: boolean;
  isEditing: boolean;
  isOpeningFolder: boolean;
  isDropTarget?: boolean;
  canMutateVault?: boolean;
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
  onMove?: (item: VaultMoveTargetItem) => void;
  onDropMove?: (sourceRelPath: string, targetDirRelPath: string) => void;
  onDragTargetChange?: (targetDirRelPath: string | null) => void;
  onOpenFolder: (file: VaultFileItem) => void;
  onPreview: (file: VaultFileItem) => void;
  onDecrypt: (target: { path: string; name: string; size?: number }) => void;
  onDownload: (url: string, filename: string, fileSize?: number, trackingKey?: string) => void;
  onShare: (target: ShareLinkTarget) => void;
  onReveal?: (filename?: string) => void;
  onDelete: (target: { name: string; relPath: string; isDirectory?: boolean }) => void;
  showToast: (msg: string, type?: 'info' | 'success' | 'error' | 'warning', options?: ShowToastOptions) => void;
}

export interface UseVaultItemBindingsOptions {
  variant: VaultInlineRenameFormProps['variant'];
  layout: VaultItemActionBarProps['layout'];
}

export function useVaultItemBindings(
  {
    entry,
    currentDir,
    isEditing,
    isOpeningFolder,
    canMutateVault = true,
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
    onMove,
    onDropMove,
    onDragTargetChange,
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
  const { file, relPath, isDirectory, isEncrypted, canPreview, downloadKey } = entry;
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

  const handleMove = useCallback(() => {
    onMove?.({ relPath, name: file.name, isDirectory });
  }, [onMove, relPath, file.name, isDirectory]);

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
      relPath,
      name: file.name,
      size: file.size,
      isDirectory,
      fileCount: file.fileCount,
    });
  }, [onShare, relPath, file.name, file.size, isDirectory, file.fileCount]);

  const handleReveal = useCallback(() => {
    onReveal?.(relPath);
  }, [onReveal, relPath]);

  const handleDelete = useCallback(() => {
    onDelete({ name: file.name, relPath, isDirectory: file.isDirectory });
  }, [onDelete, file.name, relPath, file.isDirectory]);

  const handleDragStart = useCallback(
    (e: React.DragEvent) => {
      if (!canMutateVault || isEditing) {
        e.preventDefault();
        return;
      }
      e.dataTransfer.setData(VAULT_MOVE_MIME, relPath);
      e.dataTransfer.effectAllowed = 'move';
    },
    [canMutateVault, isEditing, relPath]
  );

  const handleDragOver = useCallback(
    (e: React.DragEvent) => {
      if (!isDirectory || !canMutateVault) return;
      if (!e.dataTransfer.types.includes(VAULT_MOVE_MIME)) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = 'move';
      onDragTargetChange?.(relPath);
    },
    [isDirectory, canMutateVault, onDragTargetChange, relPath]
  );

  const handleDragLeave = useCallback(() => {
    if (!isDirectory) return;
    onDragTargetChange?.(null);
  }, [isDirectory, onDragTargetChange]);

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      if (!isDirectory || !canMutateVault) return;
      const sourceRel = e.dataTransfer.getData(VAULT_MOVE_MIME);
      if (!sourceRel) return;
      e.preventDefault();
      e.stopPropagation();
      onDragTargetChange?.(null);
      if (sourceRel !== relPath && !isSameOrDescendantPath(sourceRel, relPath)) {
        onDropMove?.(sourceRel, relPath);
      }
    },
    [isDirectory, canMutateVault, onDragTargetChange, onDropMove, relPath]
  );

  const renameFormProps: VaultInlineRenameFormProps = {
    targetPath: relPath,
    initialName: file.name,
    isDirectory,
    parentPrefix: currentDir || undefined,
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
    shareRelPath: relPath,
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
    onMove: canMutateVault && onMove ? handleMove : undefined,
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
    handleDragStart,
    handleDragOver,
    handleDragLeave,
    handleDrop,
    renameFormProps,
    actionBarProps,
  };
}
