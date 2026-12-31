import React from 'react';
import { m } from 'framer-motion';
import { CheckSquare, Download, FolderInput, Link2, Loader2, Trash2 } from 'lucide-react';
import { useTranslation } from '../i18n';
import { LazyShareLinkModal, LazyVaultMoveModal, createPrefetchHandlers } from '../utils/lazyRegistry';

export interface VaultBulkActionBarProps {
  selectedCount: number;
  canMutateVault: boolean;
  isBulkDownloading: boolean;
  isBulkDeleting: boolean;
  onToggleSelectAll: () => void;
  onClearSelection: () => void;
  onBulkDownloadZip: () => void;
  onBulkMove: () => void;
  onBulkShare: () => void;
  onBulkDelete: () => void;
}

export const VaultBulkActionBar: React.FC<VaultBulkActionBarProps> = ({
  selectedCount,
  canMutateVault,
  isBulkDownloading,
  isBulkDeleting,
  onToggleSelectAll,
  onClearSelection,
  onBulkDownloadZip,
  onBulkMove,
  onBulkShare,
  onBulkDelete,
}) => {
  const { t } = useTranslation();

  return (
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
          onClick={onToggleSelectAll}
          className="flex items-center gap-2 text-xs font-medium"
          style={{ color: 'var(--text-primary)' }}
        >
          <CheckSquare className="w-4 h-4 shrink-0" style={{ color: 'var(--accent)' }} />
          <span>{t('fileTransfer.selectedCount', { count: selectedCount })}</span>
        </button>
        <span className="text-xs" style={{ color: 'var(--text-secondary)' }}>
          {t('fileTransfer.visibleItemsOnly')}
        </span>
      </div>

      <div className="flex items-center gap-2 flex-wrap">
        <button
          type="button"
          onClick={onClearSelection}
          className="text-xs font-medium px-2 py-1"
          style={{ color: 'var(--text-secondary)' }}
        >
          {t('common.clear')}
        </button>
        <button
          type="button"
          onClick={onBulkDownloadZip}
          disabled={isBulkDownloading}
          data-testid="vault-bulk-download-btn"
          className="apple-press flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors disabled:opacity-50"
          style={{
            background: 'var(--surface)',
            color: 'var(--text-primary)',
            border: '1px solid var(--border)',
          }}
        >
          {isBulkDownloading ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
          ) : (
            <Download className="w-3.5 h-3.5" />
          )}
          <span>
            {t('fileTransfer.bulkDownloadZip')} ({selectedCount})
          </span>
        </button>
        {canMutateVault && (
          <button
            type="button"
            onClick={onBulkMove}
            {...createPrefetchHandlers(LazyVaultMoveModal.preload)}
            data-testid="vault-bulk-move-btn"
            className="apple-press flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors"
            style={{
              background: 'var(--surface)',
              color: 'var(--text-primary)',
              border: '1px solid var(--border)',
            }}
          >
            <FolderInput className="w-3.5 h-3.5" />
            <span>
              {t('fileTransfer.moveItem')} ({selectedCount})
            </span>
          </button>
        )}
        <button
          type="button"
          onClick={onBulkShare}
          {...createPrefetchHandlers(LazyShareLinkModal.preload)}
          className="apple-press flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--accent-on)] shadow-sm transition-colors"
        >
          <Link2 className="w-3.5 h-3.5" />
          <span>
            {t('common.share')} ({selectedCount})
          </span>
        </button>
        <button
          type="button"
          onClick={onBulkDelete}
          disabled={isBulkDeleting}
          className="apple-press flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-rose-600 hover:bg-rose-700 text-white disabled:opacity-50"
        >
          {isBulkDeleting ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
          ) : (
            <Trash2 className="w-3.5 h-3.5" />
          )}
          <span>
            {t('common.delete')} ({selectedCount})
          </span>
        </button>
      </div>
    </m.div>
  );
};
