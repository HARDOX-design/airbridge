import React, { useMemo, useState } from 'react';
import {
  FilePlus2,
  FolderPlus,
  X,
  FileText,
  FileCode2,
  Film,
  Music,
  Image as ImageIcon,
  File as FileIcon,
  Folder,
  ChevronRight,
  ChevronDown,
  AlertTriangle,
  ClipboardPaste,
  Pencil,
} from 'lucide-react';
import { formatByteCount } from '../utils/formatDuration';
import { isWebCryptoAvailable } from '../utils/e2ee';
import {
  LARGE_BATCH_GROUP_THRESHOLD,
  evaluateStagingCapacity,
  evaluateStagingEncryptionState,
  groupStagedItems,
  summarizeStagedItems,
  type StagedItem,
} from '../utils/stagingQueue';
import { M3PhotosIcon } from './M3Icons';
import { useTranslation } from '../i18n';
import { LiveStatusRegion } from './LiveStatusRegion';
import { UploadEncryptionPanel, UploadEncryptionToggle } from './UploadEncryptionControls';
import { LazyStageTextModal, createPrefetchHandlers } from '../utils/lazyRegistry';

const EXPANDED_GROUP_PAGE_SIZE = 50;

export interface StagingQueueCardProps {
  items: StagedItem[];
  recipientSummary: string;
  hostName?: string;
  availableUploadBytes?: number;
  isDraggingStage: boolean;
  uploadsDisabled?: boolean;
  isSending?: boolean;
  encryptEnabled?: boolean;
  encryptPassphrase?: string;
  httpsSwitchUrl?: string | null;
  onToggleEncrypt?: () => void;
  onChangeEncryptPassphrase?: (value: string) => void;
  onPickFiles: () => void;
  onPickFolder: () => void;
  onPickPhotos: () => void;
  onPickText?: () => void;
  onPickClipboard?: () => void;
  onEditTextItem?: (item: StagedItem) => void;
  onRemoveItem: (id: string) => void;
  onRemoveItems: (ids: Set<string>) => void;
  onClearAll: () => void;
  onSend: () => void;
}

const StagedItemIcon: React.FC<{ item: StagedItem }> = ({ item }) => {
  if (item.thumbnailUrl) {
    return (
      <div
        className="w-9 h-9 rounded-lg overflow-hidden shrink-0 flex items-center justify-center"
        style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
      >
        <img
          src={item.thumbnailUrl}
          alt=""
          loading="lazy"
          className="w-full h-full object-cover"
        />
      </div>
    );
  }

  switch (item.kind) {
    case 'pdf':
      return (
        <div className="w-9 h-9 rounded-lg bg-rose-500/10 border border-rose-500/20 flex items-center justify-center text-rose-600 dark:text-rose-400 shrink-0">
          <FileText className="w-4 h-4" aria-hidden="true" />
        </div>
      );
    case 'image':
      return (
        <div className="w-9 h-9 rounded-lg bg-indigo-500/10 border border-indigo-500/20 flex items-center justify-center text-indigo-600 dark:text-indigo-400 shrink-0">
          <ImageIcon className="w-4 h-4" aria-hidden="true" />
        </div>
      );
    case 'video':
      return (
        <div className="w-9 h-9 rounded-lg bg-purple-500/10 border border-purple-500/20 flex items-center justify-center text-purple-600 dark:text-purple-400 shrink-0">
          <Film className="w-4 h-4" aria-hidden="true" />
        </div>
      );
    case 'audio':
      return (
        <div className="w-9 h-9 rounded-lg bg-amber-500/10 border border-amber-500/20 flex items-center justify-center text-amber-600 dark:text-amber-400 shrink-0">
          <Music className="w-4 h-4" aria-hidden="true" />
        </div>
      );
    case 'code':
      return (
        <div
          className="w-9 h-9 rounded-lg flex items-center justify-center shrink-0"
          style={{
            background: 'var(--surface-alt)',
            border: '1px solid var(--border)',
            color: 'var(--text-secondary)',
          }}
        >
          <FileCode2 className="w-4 h-4" aria-hidden="true" />
        </div>
      );
    default:
      return (
        <div
          className="w-9 h-9 rounded-lg flex items-center justify-center shrink-0"
          style={{
            background: 'var(--surface-alt)',
            border: '1px solid var(--border)',
            color: 'var(--text-secondary)',
          }}
        >
          <FileIcon className="w-4 h-4" aria-hidden="true" />
        </div>
      );
  }
};

export const StagingQueueCard: React.FC<StagingQueueCardProps> = ({
  items,
  recipientSummary,
  hostName,
  availableUploadBytes,
  isDraggingStage,
  uploadsDisabled = false,
  isSending = false,
  encryptEnabled = false,
  encryptPassphrase = '',
  httpsSwitchUrl = null,
  onToggleEncrypt,
  onChangeEncryptPassphrase,
  onPickFiles,
  onPickFolder,
  onPickPhotos,
  onPickText,
  onPickClipboard,
  onEditTextItem,
  onRemoveItem,
  onRemoveItems,
  onClearAll,
  onSend,
}) => {
  const { t, locale } = useTranslation();
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(() => new Set());
  const [groupVisibleCounts, setGroupVisibleCounts] = useState<Map<string, number>>(() => new Map());
  const webCryptoReady = isWebCryptoAvailable();

  const { fileCount, totalBytes } = useMemo(() => summarizeStagedItems(items), [items]);
  const isGroupedMode = items.length > LARGE_BATCH_GROUP_THRESHOLD;
  const groups = useMemo(
    () => (isGroupedMode ? groupStagedItems(items) : []),
    [isGroupedMode, items],
  );

  const toggleGroup = (key: string) => {
    setExpandedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  };

  const showMoreInGroup = (key: string) => {
    setGroupVisibleCounts((prev) => {
      const next = new Map(prev);
      const current = next.get(key) ?? EXPANDED_GROUP_PAGE_SIZE;
      next.set(key, current + EXPANDED_GROUP_PAGE_SIZE);
      return next;
    });
  };

  const formattedTotalSize = formatByteCount(totalBytes);
  const fileCountLabel = `${fileCount.toLocaleString(locale)} ${fileCount === 1 ? t('common.file') : t('common.files')}`;
  const capacity = useMemo(
    () => evaluateStagingCapacity(totalBytes, availableUploadBytes),
    [totalBytes, availableUploadBytes],
  );
  const encryptionState = evaluateStagingEncryptionState({
    encryptEnabled,
    webCryptoReady,
    httpsSwitchUrl,
    uploadsDisabled,
    isSending,
    fileCount,
    isOverCapacity: capacity.isOverCapacity,
  });
  const formattedAvailableSpace = capacity.availableUploadBytes !== null
    ? formatByteCount(capacity.availableUploadBytes)
    : null;
  const formattedShortfall = capacity.isOverCapacity
    ? formatByteCount(capacity.shortfallBytes)
    : null;
  const formattedRemaining = capacity.isNearCapacity
    ? formatByteCount(capacity.remainingBytes)
    : null;
  const capacityTextColor = capacity.isOverCapacity
    ? 'var(--status-danger-text)'
    : capacity.isNearCapacity
      ? 'var(--status-warning-text)'
      : 'var(--text-primary)';
  const capacityBarColor = capacity.isOverCapacity
    ? 'var(--danger)'
    : capacity.isNearCapacity
      ? 'var(--status-warning-bar)'
      : 'var(--text-primary)';

  return (
    <div className="p-4 sm:p-6" data-testid="staging-queue-card">
      {/* Staging Header Row */}
      <div
        className="flex flex-wrap items-center justify-between gap-3 pb-4"
        style={{ borderBottom: '1px solid var(--border)' }}
      >
        <div className="flex items-baseline gap-2.5 min-w-0">
          <h1
            className="font-display text-base sm:text-lg font-bold tracking-tight"
            style={{ color: 'var(--text-primary)' }}
          >
            {t('stagingQueue.title')}
          </h1>
          <span
            className="text-xs font-medium tabular-nums"
            style={{ color: 'var(--text-secondary)' }}
            data-testid="staging-summary"
          >
            {fileCountLabel} · {formattedTotalSize}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
          <button
            type="button"
            onClick={onPickFiles}
            disabled={uploadsDisabled}
            className="ab-btn ab-btn-ghost h-8 px-2.5 text-xs"
          >
            <FilePlus2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            <span>{t('fileTransfer.chooseFiles')}</span>
          </button>
          <button
            type="button"
            onClick={onPickFolder}
            disabled={uploadsDisabled}
            className="ab-btn ab-btn-ghost h-8 px-2.5 text-xs"
          >
            <FolderPlus className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            <span>{t('fileTransfer.chooseFolder')}</span>
          </button>
          <button
            type="button"
            onClick={onPickPhotos}
            disabled={uploadsDisabled}
            className="ab-btn ab-btn-ghost h-8 px-2.5 text-xs"
          >
            <M3PhotosIcon className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--success)' }} />
            <span>{t('stagingQueue.photos')}</span>
          </button>
          {onPickText && (
            <button
              type="button"
              onClick={onPickText}
              disabled={uploadsDisabled}
              {...createPrefetchHandlers(LazyStageTextModal.preload)}
              className="ab-btn ab-btn-ghost h-8 px-2.5 text-xs"
              data-testid="staging-pick-text-btn"
            >
              <FileText className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent)' }} aria-hidden="true" />
              <span>{t('fileTransfer.pickText')}</span>
            </button>
          )}
          {onPickClipboard && (
            <button
              type="button"
              onClick={onPickClipboard}
              disabled={uploadsDisabled}
              className="ab-btn ab-btn-ghost h-8 px-2.5 text-xs"
              data-testid="staging-pick-clipboard-btn"
            >
              <ClipboardPaste className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>{t('fileTransfer.pickClipboard')}</span>
            </button>
          )}
          <button
            type="button"
            onClick={onClearAll}
            className="apple-press px-2 py-1.5 rounded-lg text-xs font-medium transition-colors hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
            style={{ color: 'var(--text-secondary)' }}
          >
            {t('common.clearAll')}
          </button>
        </div>
      </div>

      {/* Host Storage Capacity Strip */}
      {capacity.status !== 'unknown' && formattedAvailableSpace && (
        <div
          className="py-3 px-3 -mx-1 rounded-xl mt-3 mb-1"
          style={{
            background: 'var(--surface-alt)',
            border: '1px solid var(--border)',
          }}
          data-testid="staging-capacity-bar"
          data-capacity-status={capacity.status}
        >
          <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
            <span className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>
              {hostName
                ? t('stagingQueue.hostStorageOn', { host: hostName })
                : t('stagingQueue.hostStorage')}
            </span>
            <span
              className="text-xs font-semibold tabular-nums"
              style={{ color: capacityTextColor }}
              data-testid="staging-capacity-text"
            >
              {t('stagingQueue.storageAvailable', {
                used: formattedTotalSize,
                available: formattedAvailableSpace,
              })}
            </span>
          </div>
          <div
            className="w-full h-1.5 rounded-full overflow-hidden"
            style={{ background: 'var(--border)' }}
            role="progressbar"
            aria-label={t('stagingQueue.hostStorageCapacity')}
            aria-valuenow={Math.round(capacity.percentUsed)}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <div
              className="h-full rounded-full transition-all duration-300"
              style={{
                width: `${capacity.percentUsed}%`,
                background: capacityBarColor,
              }}
            />
          </div>
        </div>
      )}

      {/* Scrollable Staged Files List */}
      {isGroupedMode ? (
        <ul
          className="my-2 max-h-[280px] sm:max-h-[320px] overflow-y-auto divide-y"
          style={{ borderColor: 'var(--border)' }}
          aria-label={t('stagingQueue.stagedFoldersAndFiles')}
          data-testid="staged-files-list"
        >
          {groups.map((group) => {
            const isExpanded = expandedGroups.has(group.key);
            const visibleLimit = groupVisibleCounts.get(group.key) ?? EXPANDED_GROUP_PAGE_SIZE;
            const visibleItems = isExpanded ? group.items.slice(0, visibleLimit) : [];
            const remainingCount = group.items.length - visibleItems.length;

            return (
              <li
                key={group.key}
                className="py-2"
                style={{ borderColor: 'var(--border)' }}
              >
                <div className="flex items-center justify-between gap-2 px-1">
                  <button
                    type="button"
                    onClick={() => toggleGroup(group.key)}
                    aria-expanded={isExpanded}
                    className="flex items-center gap-2.5 min-w-0 flex-1 text-start py-1 rounded-lg hover:bg-black/[0.03] dark:hover:bg-white/[0.04] transition-colors"
                  >
                    {isExpanded ? (
                      <ChevronDown className="w-4 h-4 shrink-0" style={{ color: 'var(--text-tertiary)' }} aria-hidden="true" />
                    ) : (
                      <ChevronRight className="w-4 h-4 shrink-0 rtl:rotate-180" style={{ color: 'var(--text-tertiary)' }} aria-hidden="true" />
                    )}
                    <div
                      className="w-8 h-8 rounded-lg flex items-center justify-center shrink-0"
                      style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
                    >
                      {group.isFolder ? (
                        <Folder className="w-4 h-4 text-amber-500" aria-hidden="true" />
                      ) : (
                        <FileIcon className="w-4 h-4" style={{ color: 'var(--text-secondary)' }} aria-hidden="true" />
                      )}
                    </div>
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="text-sm font-semibold truncate" style={{ color: 'var(--text-primary)' }}>
                        {group.label}
                      </span>
                      <span className="text-xs tabular-nums shrink-0" style={{ color: 'var(--text-tertiary)' }}>
                        · {group.items.length.toLocaleString(locale)} {group.items.length === 1 ? t('common.file') : t('common.files')} · {formatByteCount(group.totalBytes)}
                      </span>
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => onRemoveItems(new Set(group.items.map((i) => i.id)))}
                    aria-label={t('stagingQueue.removeItem', { name: group.label })}
                    className="apple-press p-1.5 rounded-lg transition-colors hover:bg-black/[0.05] dark:hover:bg-white/[0.06] shrink-0"
                    style={{ color: 'var(--text-tertiary)' }}
                  >
                    <X className="w-4 h-4" aria-hidden="true" />
                  </button>
                </div>

                {isExpanded && (
                  <ul className="mt-1 ms-7 ps-3 space-y-1 border-s" style={{ borderColor: 'var(--border)' }}>
                    {visibleItems.map((item) => (
                      <li key={item.id} className="flex items-center justify-between gap-2 py-1.5 px-1">
                        <div className="flex items-center gap-2.5 min-w-0">
                          <StagedItemIcon item={item} />
                          <div className="flex items-center gap-2 min-w-0">
                            <span
                              className="text-xs sm:text-sm font-medium truncate"
                              style={{ color: 'var(--text-primary)' }}
                              title={item.relativePath}
                            >
                              {item.relativePath}
                            </span>
                            <span
                              className="text-xs tabular-nums shrink-0"
                              style={{ color: 'var(--text-tertiary)' }}
                            >
                              · {formatByteCount(item.size)}
                            </span>
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => onRemoveItem(item.id)}
                          aria-label={t('stagingQueue.removeItem', { name: item.relativePath })}
                          className="apple-press p-1.5 rounded-lg transition-colors hover:bg-black/[0.05] dark:hover:bg-white/[0.06] shrink-0"
                          style={{ color: 'var(--text-tertiary)' }}
                        >
                          <X className="w-3.5 h-3.5" aria-hidden="true" />
                        </button>
                      </li>
                    ))}
                    {remainingCount > 0 && (
                      <li className="pt-1 pb-1.5">
                        <button
                          type="button"
                          onClick={() => showMoreInGroup(group.key)}
                          className="text-xs font-medium px-2 py-1 rounded-lg hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
                          style={{ color: 'var(--accent)' }}
                        >
                          {t('stagingQueue.showMore', {
                            count: Math.min(remainingCount, EXPANDED_GROUP_PAGE_SIZE),
                            remaining: remainingCount.toLocaleString(locale),
                          })}
                        </button>
                      </li>
                    )}
                  </ul>
                )}
              </li>
            );
          })}
        </ul>
      ) : (
        <ul
          className="my-2 max-h-[280px] sm:max-h-[320px] overflow-y-auto divide-y"
          style={{ borderColor: 'var(--border)' }}
          aria-label={t('stagingQueue.stagedFiles')}
          data-testid="staged-files-list"
        >
          {items.map((item) => (
            <li
              key={item.id}
              className="flex items-center justify-between gap-3 py-2.5 px-1"
              style={{ borderColor: 'var(--border)' }}
            >
              <div className="flex items-center gap-3 min-w-0">
                <StagedItemIcon item={item} />
                <div className="flex items-center gap-2 min-w-0">
                  <span
                    className="text-sm font-medium truncate"
                    style={{ color: 'var(--text-primary)' }}
                    title={item.relativePath}
                  >
                    {item.folderPath ? (
                      <>
                        <span style={{ color: 'var(--text-secondary)' }}>{item.folderPath}/</span>
                        <span>{item.name}</span>
                      </>
                    ) : (
                      item.name
                    )}
                  </span>
                  <span
                    className="text-xs tabular-nums shrink-0"
                    style={{ color: 'var(--text-tertiary)' }}
                  >
                    · {formatByteCount(item.size)}
                  </span>
                </div>
              </div>
              <div className="flex items-center gap-1 shrink-0">
                {item.textSnippet !== undefined && onEditTextItem && (
                  <button
                    type="button"
                    onClick={() => onEditTextItem(item)}
                    {...createPrefetchHandlers(LazyStageTextModal.preload)}
                    aria-label={t('stagingQueue.editTextItemAria', { name: item.relativePath })}
                    title={t('common.edit')}
                    className="apple-press p-1.5 rounded-lg transition-colors hover:bg-black/[0.05] dark:hover:bg-white/[0.06]"
                    style={{ color: 'var(--text-secondary)' }}
                    data-testid="staging-edit-text-btn"
                  >
                    <Pencil className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => onRemoveItem(item.id)}
                  aria-label={t('stagingQueue.removeItem', { name: item.relativePath })}
                  className="apple-press p-1.5 rounded-lg transition-colors hover:bg-black/[0.05] dark:hover:bg-white/[0.06]"
                  style={{ color: 'var(--text-tertiary)' }}
                >
                  <X className="w-4 h-4" aria-hidden="true" />
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}

      {/* Compact Drop Hint Bar */}
      <div
        className="mt-3 mb-4 rounded-xl py-2.5 px-4 text-center transition-colors"
        style={{
          border: `1px dashed ${isDraggingStage ? 'var(--accent)' : 'var(--border)'}`,
          background: isDraggingStage ? 'var(--accent-soft)' : 'transparent',
        }}
      >
        <p className="text-xs" style={{ color: isDraggingStage ? 'var(--accent)' : 'var(--text-tertiary)' }}>
          {isDraggingStage
            ? t('stagingQueue.dropHintRelease')
            : t('stagingQueue.dropHintIdle')}
        </p>
      </div>

      {/* Encryption Passphrase Field or HTTPS Handoff (when enabled) */}
      {onToggleEncrypt && (
        <UploadEncryptionPanel
          encryptEnabled={encryptEnabled}
          webCryptoReady={webCryptoReady}
          encryptPassphrase={encryptPassphrase}
          onChangeEncryptPassphrase={onChangeEncryptPassphrase}
          httpsSwitchUrl={encryptionState.httpsSwitchUrl}
          variant="staging"
        />
      )}

      {/* Inline Storage Capacity Warning / Overflow Alert */}
      <LiveStatusRegion
        politeness="assertive"
        active={Boolean(capacity.isOverCapacity && formattedShortfall)}
        data-testid="staging-capacity-alert"
      >
        {capacity.isOverCapacity && formattedShortfall && (
          <div className="mb-4 flex items-center gap-2.5 px-3.5 py-2.5 rounded-xl bg-rose-500/10 border border-rose-500/30">
            <AlertTriangle
              className="w-4 h-4 shrink-0"
              style={{ color: 'var(--status-danger-text)' }}
              aria-hidden="true"
            />
            <p className="text-xs sm:text-sm font-medium" style={{ color: 'var(--status-danger-text)' }}>
              {t('stagingQueue.overCapacityAlert', { shortfall: formattedShortfall })}
            </p>
          </div>
        )}
      </LiveStatusRegion>

      <LiveStatusRegion
        politeness="polite"
        active={Boolean(capacity.isNearCapacity && formattedRemaining)}
        data-testid="staging-capacity-warning"
      >
        {capacity.isNearCapacity && formattedRemaining && (
          <div className="mb-4 flex items-center gap-2.5 px-3.5 py-2.5 rounded-xl bg-amber-500/10 border border-amber-500/30">
            <AlertTriangle
              className="w-4 h-4 shrink-0"
              style={{ color: 'var(--status-warning-text)' }}
              aria-hidden="true"
            />
            <p className="text-xs sm:text-sm font-medium" style={{ color: 'var(--status-warning-text)' }}>
              {t('stagingQueue.nearCapacityWarning', {
                percent: Math.round(capacity.percentUsed),
                remaining: formattedRemaining,
              })}
            </p>
          </div>
        )}
      </LiveStatusRegion>

      {/* Staging Footer Row */}
      <div
        className="flex flex-wrap items-center justify-between gap-3 pt-4"
        style={{ borderTop: '1px solid var(--border)' }}
      >
        <div className="flex flex-wrap items-center gap-3">
          {onToggleEncrypt && (
            <UploadEncryptionToggle
              encryptEnabled={encryptEnabled}
              encryptionActive={encryptionState.encryptionActive}
              onToggle={onToggleEncrypt}
              size="md"
            />
          )}

          <span className="text-xs" style={{ color: 'var(--text-secondary)' }} data-testid="staging-recipient-summary">
            {t('stagingQueue.targetPeers')}:{' '}
            <strong className="font-semibold" style={{ color: 'var(--text-primary)' }}>
              {recipientSummary}
            </strong>
          </span>
        </div>

        <button
          type="button"
          onClick={onSend}
          disabled={!encryptionState.canSend}
          className="ab-btn ab-btn-primary h-10 px-4 sm:px-5 text-xs sm:text-sm tabular-nums w-full sm:w-auto"
          data-testid="staging-send-btn"
        >
          {isSending ? t('shareDownload.sendingFiles') : `${t('stagingQueue.sendNow')} (${fileCountLabel} · ${formattedTotalSize})`}
        </button>
      </div>
    </div>
  );
};
