import React, { useState, useMemo, useCallback, Suspense } from 'react';
import { CheckSquare, Film, Lock, Music, Play, Square } from 'lucide-react';
import { M3FolderIcon, M3DocumentIcon } from './M3Icons';
import { InteractiveSurface } from './InteractiveSurface';
import { InlineLoadingShell } from './LoadingShells';
import { VaultItemActionBar } from './VaultItemActionBar';
import { LazyVaultInlineRenameForm } from '../utils/lazyRegistry';
import { serverUrl } from '../utils/serverUrl';
import { appendAuthQueryParams } from '../utils/device';
import { getPreviewKind } from '../utils/filePreview';
import { buildVaultItemInteractiveSurfaceProps } from '../utils/vaultItemActions';
import {
  GRID_THUMBNAIL_WIDTH,
  GRID_THUMBNAIL_HEIGHT,
} from '../utils/thumbnailGuard';
import type { VaultFileItem } from '../hooks/useVaultFiles';
import { formatDurationMs, formatByteCount } from '../utils/formatDuration';
import { useTranslation } from '../i18n';
import { useVaultItemBindings, type VaultItemBaseProps } from './vaultItemBindings';

const VaultInlineRenameForm = LazyVaultInlineRenameForm.Component;

const GRID_MEDIA_BADGE_CLASS =
  'pointer-events-none absolute bottom-2 end-2 text-[10px] font-mono font-semibold px-1.5 py-0.5 rounded-md bg-black/65 text-white backdrop-blur-sm';
const GRID_MEDIA_THUMB_CLASS =
  'w-full h-full object-cover transition-transform duration-300 group-hover:scale-[1.03]';

export interface VaultGridCardProps extends VaultItemBaseProps {
  useRawFallback: boolean;
  isBrokenImage: boolean;
  getThumbnailSrc: (file: VaultFileItem, relPath: string, useRawFallback: boolean) => string;
  onGridImageError: (
    gridImageKey: string,
    useRawFallback: boolean,
    fileName: string,
    fileSize: number,
    isDirectory: boolean
  ) => void;
}

export const VaultGridCard = React.memo<VaultGridCardProps>((props) => {
  const {
    entry,
    isSelected,
    isEditing,
    isDropTarget = false,
    canMutateVault = true,
    useRawFallback,
    isBrokenImage,
    timing,
    getThumbnailSrc,
    onGridImageError,
  } = props;
  const { t } = useTranslation();
  const {
    file,
    relPath,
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
    handleDragStart,
    handleDragOver,
    handleDragLeave,
    handleDrop,
    renameFormProps,
    actionBarProps,
  } = useVaultItemBindings(props, { variant: 'grid', layout: 'grid' });
  const previewKind = getPreviewKind(file.name);
  const isVideoFile = !isDirectory && !isEncrypted && previewKind === 'video';
  const isAudioFile = !isDirectory && !isEncrypted && previewKind === 'audio';
  const isImg = canRequestThumbnail && !isBrokenImage;
  const [videoThumbError, setVideoThumbError] = useState(false);
  const thumbnailSrc = getThumbnailSrc(file, relPath, useRawFallback);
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
      draggable={!isEditing && canMutateVault}
      onDragStart={handleDragStart}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      data-testid={`vault-card-${relPath}`}
      className="group rounded-2xl p-3 flex flex-col justify-between transition-colors"
      style={{
        background: isDropTarget || isSelected ? 'var(--accent-soft)' : 'var(--surface)',
        border: isDropTarget
          ? '2px dashed var(--accent)'
          : `1px solid ${isSelected ? 'var(--accent)' : 'var(--border)'}`,
      }}
    >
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
            <Suspense fallback={<InlineLoadingShell title={t('common.rename')} />}>
              <VaultInlineRenameForm {...renameFormProps} />
            </Suspense>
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
