import React from 'react';
import {
  Download,
  Eye,
  FolderInput,
  FolderOpen,
  Link2,
  Loader2,
  Lock,
  SquarePen,
  Trash2,
} from 'lucide-react';
import { EncryptedFileOverflowMenu } from './EncryptedFileOverflowMenu';
import { useTranslation } from '../i18n';
import {
  formatDecryptButtonLabel,
  formatDownloadButtonLabel,
  getDecryptProgressBarWidth,
  hasActiveShareLink,
  type VaultDecryptProgressState,
  type VaultDecryptStage,
  type VaultDownloadProgressState,
  type VaultItemActionLayout,
} from '../utils/vaultItemActions';

export interface VaultItemActionBarProps {
  layout: VaultItemActionLayout;
  itemName: string;
  shareRelPath?: string;
  isDirectory?: boolean;
  isEncrypted?: boolean;
  canPreview?: boolean;
  isEditing?: boolean;
  isOpeningFolder?: boolean;
  isDownloading?: boolean;
  activeDownload?: VaultDownloadProgressState | null;
  isDecrypting?: boolean;
  decryptStage?: VaultDecryptStage;
  decryptProgress?: VaultDecryptProgressState | null;
  activeLinkPaths?: ReadonlySet<string> | null;
  encryptedMenuCloseSignal?: number;
  revealTitle?: string;
  onRename?: () => void;
  onMove?: () => void;
  onOpenFolder?: () => void;
  onPreview?: () => void;
  onDecrypt?: () => void;
  onDownload?: () => void;
  onDownloadEncrypted?: () => void;
  onShare?: () => void;
  onReveal?: () => void;
  onDelete?: () => void;
}

const VaultItemActionBarComponent: React.FC<VaultItemActionBarProps> = ({
  layout,
  itemName,
  shareRelPath,
  isDirectory = false,
  isEncrypted = false,
  canPreview = false,
  isEditing = false,
  isOpeningFolder = false,
  isDownloading = false,
  activeDownload = null,
  isDecrypting = false,
  decryptStage = 'idle',
  decryptProgress = null,
  activeLinkPaths = null,
  encryptedMenuCloseSignal,
  revealTitle,
  onRename,
  onMove,
  onOpenFolder,
  onPreview,
  onDecrypt,
  onDownload,
  onDownloadEncrypted,
  onShare,
  onReveal,
  onDelete,
}) => {
  const { t } = useTranslation();

  if (isEditing) {
    return null;
  }

  const primaryPaddingClass =
    layout === 'grid' ? 'px-3' : layout === 'folder' ? 'px-2.5' : 'px-2.5 sm:px-3';

  const renameButton = onRename ? (
    <button
      type="button"
      onClick={onRename}
      className="apple-press w-8 h-8 rounded-lg flex items-center justify-center transition-colors"
      style={{ color: 'var(--text-secondary)' }}
      title={t('common.rename')}
      aria-label={`${t('common.rename')} ${itemName}`}
    >
      <SquarePen className="w-4 h-4" />
    </button>
  ) : null;

  const moveButton = onMove ? (
    <button
      type="button"
      onClick={onMove}
      className="apple-press w-8 h-8 rounded-lg flex items-center justify-center transition-colors"
      style={{ color: 'var(--text-secondary)' }}
      title={t('fileTransfer.moveItem')}
      aria-label={t('fileTransfer.moveItemAria', { name: itemName })}
    >
      <FolderInput className="w-4 h-4" />
    </button>
  ) : null;

  const openFolderButton =
    isDirectory && onOpenFolder ? (
      <button
        type="button"
        onClick={onOpenFolder}
        disabled={isOpeningFolder}
        className="ab-btn ab-btn-ghost h-8 px-2.5 text-xs"
        title={t('common.open')}
      >
        {isOpeningFolder ? (
          <Loader2 className="w-3.5 h-3.5 animate-spin" />
        ) : (
          <FolderOpen className="w-3.5 h-3.5" />
        )}
        <span>{t('common.open')}</span>
      </button>
    ) : null;

  const previewButton =
    canPreview && onPreview ? (
      <button
        type="button"
        onClick={onPreview}
        className="apple-press w-8 h-8 rounded-lg flex items-center justify-center transition-colors"
        style={{ color: 'var(--text-secondary)' }}
        title={t('common.preview')}
      >
        <Eye className="w-4 h-4" />
      </button>
    ) : null;

  const decryptIdleLabel =
    layout === 'folder' ? t('encryptedMenu.decryptDownload') : t('vaultItem.decryptAndSave');
  const decryptTitle =
    layout === 'folder' ? t('encryptedMenu.decryptDownload') : t('vaultItem.decryptAndSaveTitle');

  const primaryButton = isEncrypted ? (
    onDecrypt ? (
      <button
        type="button"
        onClick={onDecrypt}
        className={`ab-btn ab-btn-success h-8 ${primaryPaddingClass} text-xs`}
        title={decryptTitle}
      >
        {isDecrypting ? (
          <Loader2 className="w-3.5 h-3.5 animate-spin" />
        ) : (
          <Lock className="w-3.5 h-3.5" />
        )}
        <span className={layout === 'list' ? 'tabular-nums' : undefined}>
          {formatDecryptButtonLabel({
            layout,
            isDecrypting,
            decryptStage,
            decryptProgress,
            idleLabel: decryptIdleLabel,
          })}
        </span>
      </button>
    ) : null
  ) : onDownload ? (
    <button
      type="button"
      onClick={onDownload}
      disabled={isDownloading}
      className={`ab-btn ab-btn-primary h-8 ${primaryPaddingClass} text-xs`}
    >
      {isDownloading ? (
        <Loader2 className="w-3.5 h-3.5 animate-spin" />
      ) : (
        <Download className="w-3.5 h-3.5" />
      )}
      <span>
        {formatDownloadButtonLabel({
          layout,
          isDirectory,
          isDownloading,
          activeDownload,
          idleSaveLabel: t('common.save'),
          queuedLabel: layout === 'folder' ? t('transferTray.active') : t('transferTray.queued'),
        })}
      </span>
    </button>
  ) : null;

  const hasActiveLink = hasActiveShareLink(activeLinkPaths, shareRelPath ?? itemName);
  const shareButton = onShare ? (
    <button
      type="button"
      onClick={onShare}
      className="apple-press relative w-8 h-8 rounded-lg flex items-center justify-center transition-colors"
      style={
        hasActiveLink
          ? {
              background: 'var(--accent-soft)',
              color: 'var(--accent)',
            }
          : { color: 'var(--text-secondary)' }
      }
      title={hasActiveLink ? t('fileTransfer.activeShareLinkTitle') : t('fileTransfer.shareViaLinkTitle')}
      aria-label={
        hasActiveLink
          ? t('fileTransfer.manageActiveShareLinkAria', { name: itemName })
          : t('fileTransfer.shareViaLinkAria', { name: itemName })
      }
    >
      <Link2 className="w-4 h-4" />
      {hasActiveLink && (
        <span
          className="absolute top-1 end-1 w-1.5 h-1.5 rounded-full bg-emerald-500"
          aria-hidden="true"
        />
      )}
    </button>
  ) : null;

  const overflowMenu =
    isEncrypted && onDownloadEncrypted ? (
      <EncryptedFileOverflowMenu
        fileName={itemName}
        disabled={isDownloading}
        closeSignal={encryptedMenuCloseSignal}
        onDownloadEncrypted={onDownloadEncrypted}
      />
    ) : null;

  const revealButton = onReveal ? (
    <button
      type="button"
      onClick={onReveal}
      className="apple-press hidden md:flex w-8 h-8 rounded-lg items-center justify-center transition-colors"
      style={{ color: 'var(--text-secondary)' }}
      title={revealTitle}
    >
      <FolderOpen className="w-4 h-4" />
    </button>
  ) : null;

  const deleteButton = onDelete ? (
    <button
      type="button"
      onClick={onDelete}
      className="apple-press w-8 h-8 rounded-lg flex items-center justify-center ab-icon-btn-muted transition-colors"
      title={t('common.delete')}
    >
      <Trash2 className="w-4 h-4" />
    </button>
  ) : null;

  if (layout === 'grid') {
    return (
      <>
        <div
          className="mt-3 pt-2.5 flex items-center justify-between gap-2"
          style={{ borderTop: '1px solid var(--border)' }}
        >
          <div className="flex items-center gap-1">
            {openFolderButton}
            {primaryButton}
          </div>

          <div className="flex items-center gap-1">
            {renameButton}
            {moveButton}
            {overflowMenu}
            {previewButton}
            {shareButton}
            {revealButton}
            {deleteButton}
          </div>
        </div>
        {isDecrypting && (
          <div
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={
              decryptStage === 'decrypting'
                ? 100
                : Math.min(100, Math.max(0, decryptProgress?.percent ?? 15))
            }
            aria-label={
              decryptStage === 'decrypting'
                ? t('vaultDecrypt.decryptingProgressAria')
                : t('vaultDecrypt.downloadingProgressAria')
            }
            className="mt-2 w-full h-1.5 rounded-full overflow-hidden"
            style={{ background: 'var(--surface)' }}
          >
            <div
              className="h-full rounded-full transition-all duration-200"
              style={{
                background: 'var(--success)',
                width: getDecryptProgressBarWidth(decryptStage, decryptProgress),
              }}
            />
          </div>
        )}
      </>
    );
  }

  return (
    <div className="flex items-center gap-1 shrink-0">
      {renameButton}
      {moveButton}
      {openFolderButton}
      {previewButton}
      {primaryButton}
      {shareButton}
      {overflowMenu}
      {revealButton}
      {deleteButton}
    </div>
  );
};

export const VaultItemActionBar = React.memo(VaultItemActionBarComponent);
VaultItemActionBar.displayName = 'VaultItemActionBar';
