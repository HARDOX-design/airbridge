import React, { useState } from 'react';
import { Check, Folder, Loader2, X } from 'lucide-react';
import { AccessibleModal } from './AccessibleModal';
import { LiveStatusRegion } from './LiveStatusRegion';
import { useTranslation } from '../i18n';

export interface VaultFolderModalProps {
  initialFolder: string;
  onUpdateVaultDestination?: (destination: string) => Promise<{ ok: boolean; downloadsDir?: string; error?: string }>;
  onSaved: (downloadsDir: string) => void;
  onClose: () => void;
}

export const VaultFolderModal: React.FC<VaultFolderModalProps> = ({
  initialFolder,
  onUpdateVaultDestination,
  onSaved,
  onClose,
}) => {
  const { t, locale } = useTranslation();
  const [folderInput, setFolderInput] = useState(initialFolder);
  const [folderError, setFolderError] = useState('');
  const [folderErrorIsFallback, setFolderErrorIsFallback] = useState(false);
  const [isSavingFolder, setIsSavingFolder] = useState(false);

  const handleClose = () => {
    if (!isSavingFolder) {
      setFolderError('');
      setFolderErrorIsFallback(false);
      onClose();
    }
  };

  const handleSaveVaultFolder = async (e: React.SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!onUpdateVaultDestination) return;
    const trimmed = folderInput.trim();
    if (!trimmed) {
      setFolderError(t('vaultFolder.emptyPathError'));
      setFolderErrorIsFallback(false);
      return;
    }
    setIsSavingFolder(true);
    setFolderError('');
    setFolderErrorIsFallback(false);
    try {
      const result = await onUpdateVaultDestination(trimmed);
      if (result.ok) {
        onSaved(result.downloadsDir || trimmed);
      } else if (result.error && result.error.trim()) {
        setFolderError(result.error);
        setFolderErrorIsFallback(true);
      } else {
        setFolderError(t('vaultFolder.updateFailed'));
        setFolderErrorIsFallback(false);
      }
    } finally {
      setIsSavingFolder(false);
    }
  };

  return (
    <AccessibleModal
      isOpen
      onClose={handleClose}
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
            <span>{t('vaultFolder.title')}</span>
          </h3>
          <button
            type="button"
            onClick={handleClose}
            className="w-7 h-7 rounded-full flex items-center justify-center hover:bg-black/5 dark:hover:bg-white/10"
            aria-label={t('common.close')}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <p className="text-xs leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
          {t('vaultFolder.description')}
        </p>

        <form onSubmit={handleSaveVaultFolder} className="space-y-3">
          <div>
            <label htmlFor="vault-folder-path-input" className="block text-xs font-medium mb-1.5" style={{ color: 'var(--text-secondary)' }}>
              {t('vaultFolder.directoryPathLabel')}
            </label>
            <input
              id="vault-folder-path-input"
              data-testid="vault-folder-input"
              type="text"
              value={folderInput}
              onChange={(e) => {
                setFolderInput(e.target.value);
                if (folderError) {
                  setFolderError('');
                  setFolderErrorIsFallback(false);
                }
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
            lang={folderErrorIsFallback && locale !== 'en' ? 'en' : undefined}
            data-testid="vault-folder-error"
            className="text-xs text-ab-statusDanger font-medium"
          >
            {folderError}
          </LiveStatusRegion>

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={handleClose}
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
  );
};
