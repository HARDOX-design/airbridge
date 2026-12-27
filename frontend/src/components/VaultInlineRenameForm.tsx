import React, { useEffect, useRef, useState } from 'react';
import { Check, Loader2, X } from 'lucide-react';
import { renameVaultItem, selectRenameInput } from '../utils/vaultRename';
import { useTranslation } from '../i18n';

export interface VaultInlineRenameFormProps {
  targetPath: string;
  initialName: string;
  isDirectory?: boolean;
  parentPrefix?: string;
  variant: 'list' | 'grid';
  testIdPrefix: string;
  fallbackError: string;
  onRenamed: (newName: string) => void;
  onError: (message: string) => void;
  onCancel: () => void;
}

export const VaultInlineRenameForm: React.FC<VaultInlineRenameFormProps> = ({
  targetPath,
  initialName,
  isDirectory = false,
  parentPrefix,
  variant,
  testIdPrefix,
  fallbackError,
  onRenamed,
  onError,
  onCancel,
}) => {
  const { t } = useTranslation();
  const [renameValue, setRenameValue] = useState(initialName);
  const [isRenaming, setIsRenaming] = useState(false);
  const renameInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    selectRenameInput(renameInputRef.current, initialName, isDirectory);
  }, [initialName, isDirectory]);

  const handleSubmit = async (e: React.SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    const trimmed = renameValue.trim();
    if (!trimmed || trimmed === initialName) {
      onCancel();
      return;
    }
    setIsRenaming(true);
    try {
      const result = await renameVaultItem(targetPath, trimmed);
      if (result.ok) {
        onRenamed(result.newName ?? trimmed);
      } else {
        onError(result.error || fallbackError);
      }
    } finally {
      setIsRenaming(false);
    }
  };

  const isGrid = variant === 'grid';
  const iconClass = isGrid ? 'w-3 h-3' : 'w-3.5 h-3.5';
  const buttonRadius = isGrid ? 'rounded-md' : 'rounded-lg';

  return (
    <form
      onSubmit={(e) => {
        void handleSubmit(e);
      }}
      className={isGrid ? 'flex items-center gap-1' : 'flex items-center gap-1.5 min-w-0'}
    >
      {!isGrid && parentPrefix && (
        <span className="text-xs font-mono shrink-0" style={{ color: 'var(--text-tertiary)' }}>
          {parentPrefix}
        </span>
      )}
      <input
        ref={renameInputRef}
        type="text"
        value={renameValue}
        onChange={(e) => setRenameValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            onCancel();
          }
        }}
        disabled={isRenaming}
        aria-label={`${t('common.rename')} ${initialName}`}
        placeholder={t('vaultRename.placeholder')}
        data-testid={`${testIdPrefix}-input`}
        className={
          isGrid
            ? 'h-7 px-2 rounded-md text-xs font-medium outline-none w-full min-w-0'
            : 'h-8 px-2.5 rounded-lg text-xs sm:text-sm font-medium outline-none w-full max-w-md'
        }
        style={{
          background: isGrid ? 'var(--surface)' : 'var(--surface-alt)',
          color: 'var(--text-primary)',
          border: '1.5px solid var(--accent)',
          boxShadow: isGrid ? '0 0 0 2px var(--accent-soft)' : '0 0 0 3px var(--accent-soft)',
        }}
      />
      <button
        type="submit"
        disabled={isRenaming}
        data-testid={`${testIdPrefix}-save`}
        className={`w-7 h-7 ${buttonRadius} flex items-center justify-center shrink-0 transition-opacity disabled:opacity-50`}
        style={{ background: 'var(--accent)', color: 'var(--accent-on)' }}
        title={t('vaultRename.save')}
        aria-label={t('vaultRename.save')}
      >
        {isRenaming ? <Loader2 className={`${iconClass} animate-spin`} /> : <Check className={iconClass} />}
      </button>
      <button
        type="button"
        onClick={onCancel}
        disabled={isRenaming}
        data-testid={`${testIdPrefix}-cancel`}
        className={`w-7 h-7 ${buttonRadius} flex items-center justify-center shrink-0 transition-colors`}
        style={{
          background: isGrid ? 'var(--surface)' : 'var(--surface-alt)',
          border: '1px solid var(--border)',
          color: 'var(--text-secondary)',
        }}
        title={t('vaultRename.cancel')}
        aria-label={t('vaultRename.cancel')}
      >
        <X className={iconClass} />
      </button>
    </form>
  );
};
