import React, { useEffect, useRef } from 'react';
import { ArrowLeft, ChevronRight, FolderPlus, Loader2 } from 'lucide-react';
import { useTranslation } from '../i18n';
import {
  VAULT_MOVE_MIME,
  getParentVaultDir,
  getVaultBreadcrumbs,
} from '../utils/vaultExplorer';

export interface VaultExplorerChromeProps {
  currentDir: string;
  canMutateVault: boolean;
  dragTargetDir: string | null;
  showNewFolderForm: boolean;
  newFolderName: string;
  isCreatingFolder: boolean;
  onNavigateDir: (dir: string) => void;
  onDragTargetChange: (dir: string | null) => void;
  onDropMove: (sourceRelPath: string, targetDirRelPath: string) => void;
  onNewFolderNameChange: (name: string) => void;
  onCreateFolderSubmit: (e: React.SubmitEvent<HTMLFormElement>) => void;
  onCancelNewFolder: () => void;
}

export const VaultExplorerChrome: React.FC<VaultExplorerChromeProps> = ({
  currentDir,
  canMutateVault,
  dragTargetDir,
  showNewFolderForm,
  newFolderName,
  isCreatingFolder,
  onNavigateDir,
  onDragTargetChange,
  onDropMove,
  onNewFolderNameChange,
  onCreateFolderSubmit,
  onCancelNewFolder,
}) => {
  const { t } = useTranslation();
  const newFolderInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (showNewFolderForm) {
      newFolderInputRef.current?.focus();
    }
  }, [showNewFolderForm]);

  const breadcrumbs = currentDir
    ? getVaultBreadcrumbs(currentDir, t('fileTransfer.sharedVault'))
    : [];

  return (
    <>
      {currentDir && (
        <nav
          aria-label={t('fileTransfer.breadcrumbsAria')}
          data-testid="vault-breadcrumbs"
          className="flex items-center gap-1.5 flex-wrap px-3 py-2 rounded-xl text-xs"
          style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
        >
          <button
            type="button"
            onClick={() => onNavigateDir(getParentVaultDir(currentDir))}
            data-testid="vault-breadcrumb-up"
            aria-label={t('fileTransfer.parentFolder')}
            title={t('fileTransfer.parentFolder')}
            className="apple-press inline-flex items-center justify-center w-7 h-7 rounded-lg transition-colors hover:bg-black/[0.06] dark:hover:bg-white/[0.08]"
            style={{ color: 'var(--text-secondary)' }}
          >
            <ArrowLeft className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
          <ol className="flex items-center gap-1 flex-wrap min-w-0">
            {breadcrumbs.map((crumb, idx) => {
              const isLast = idx === breadcrumbs.length - 1;
              const isDropHighlight = dragTargetDir === crumb.path && !isLast;
              return (
                <li key={crumb.path || '__root__'} className="flex items-center gap-1 min-w-0">
                  {idx > 0 && (
                    <ChevronRight
                      className="w-3.5 h-3.5 shrink-0"
                      style={{ color: 'var(--text-tertiary)' }}
                      aria-hidden="true"
                    />
                  )}
                  {isLast ? (
                    <span
                      aria-current="page"
                      className="font-semibold px-1.5 py-0.5 truncate max-w-[200px]"
                      style={{ color: 'var(--text-primary)' }}
                    >
                      {crumb.label}
                    </span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => onNavigateDir(crumb.path)}
                      onDragOver={(e) => {
                        if (!canMutateVault || !e.dataTransfer.types.includes(VAULT_MOVE_MIME)) return;
                        e.preventDefault();
                        e.stopPropagation();
                        e.dataTransfer.dropEffect = 'move';
                        onDragTargetChange(crumb.path);
                      }}
                      onDragLeave={() => onDragTargetChange(null)}
                      onDrop={(e) => {
                        if (!canMutateVault) return;
                        const sourceRel = e.dataTransfer.getData(VAULT_MOVE_MIME);
                        if (!sourceRel) return;
                        e.preventDefault();
                        e.stopPropagation();
                        onDragTargetChange(null);
                        onDropMove(sourceRel, crumb.path);
                      }}
                      className={`px-1.5 py-0.5 rounded-md truncate max-w-[180px] transition-colors hover:underline ${
                        isDropHighlight ? 'ring-2 ring-[var(--accent)] bg-[var(--accent-soft)]' : ''
                      }`}
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      {crumb.label}
                    </button>
                  )}
                </li>
              );
            })}
          </ol>
        </nav>
      )}

      {showNewFolderForm && canMutateVault && (
        <form
          onSubmit={onCreateFolderSubmit}
          data-testid="vault-new-folder-form"
          className="flex flex-wrap items-center gap-2 px-3 py-2.5 rounded-xl"
          style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
        >
          <FolderPlus className="w-4 h-4 shrink-0" style={{ color: 'var(--accent)' }} aria-hidden="true" />
          <input
            ref={newFolderInputRef}
            type="text"
            value={newFolderName}
            onChange={(e) => onNewFolderNameChange(e.target.value)}
            placeholder={t('fileTransfer.newFolderPlaceholder')}
            aria-label={t('fileTransfer.newFolderAria')}
            disabled={isCreatingFolder}
            className="ab-input h-8 text-xs flex-1 min-w-[160px]"
          />
          <div className="flex items-center gap-1.5">
            <button
              type="submit"
              disabled={!newFolderName.trim() || isCreatingFolder}
              data-testid="vault-create-folder-submit"
              className="apple-press h-8 px-3 rounded-lg text-xs font-semibold bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--accent-on)] disabled:opacity-50"
            >
              {isCreatingFolder ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                t('fileTransfer.createFolder')
              )}
            </button>
            <button
              type="button"
              onClick={onCancelNewFolder}
              className="ab-btn ab-btn-ghost h-8 px-2.5 text-xs"
            >
              {t('common.cancel')}
            </button>
          </div>
        </form>
      )}
    </>
  );
};
