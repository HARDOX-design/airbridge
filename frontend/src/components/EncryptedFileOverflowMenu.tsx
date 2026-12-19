import React, { useEffect, useRef, useState } from 'react';
import { Download, MoreVertical } from 'lucide-react';
import { useTranslation } from '../i18n';

export interface EncryptedFileOverflowMenuProps {
  fileName: string;
  disabled?: boolean;
  onDownloadEncrypted: () => void;
  closeSignal?: number;
}

export const EncryptedFileOverflowMenu: React.FC<EncryptedFileOverflowMenuProps> = ({
  fileName,
  disabled = false,
  onDownloadEncrypted,
  closeSignal = 0,
}) => {
  const { t } = useTranslation();
  const [openedAtSignal, setOpenedAtSignal] = useState<number | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const isOpen = openedAtSignal !== null && openedAtSignal === closeSignal;

  useEffect(() => {
    if (!isOpen) return;

    const handlePointerDown = (event: MouseEvent) => {
      if (event.target instanceof Node && containerRef.current?.contains(event.target)) {
        return;
      }
      setOpenedAtSignal(null);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpenedAtSignal(null);
      }
    };

    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen]);

  return (
    <div className="relative" ref={containerRef}>
      <button
        type="button"
        onClick={() => setOpenedAtSignal(isOpen ? null : closeSignal)}
        className="apple-press w-8 h-8 rounded-lg flex items-center justify-center transition-colors"
        style={{ color: 'var(--text-secondary)' }}
        title={t('encryptedMenu.moreActions')}
        aria-label={`${t('encryptedMenu.moreActions')}: ${fileName}`}
        aria-haspopup="menu"
        aria-expanded={isOpen}
      >
        <MoreVertical className="w-4 h-4" />
      </button>
      {isOpen && (
        <div
          role="menu"
          className="absolute end-0 mt-1 w-48 rounded-xl shadow-lg py-1 z-30"
          style={{
            background: 'var(--surface)',
            border: '1px solid var(--border)',
          }}
        >
          <button
            type="button"
            role="menuitem"
            disabled={disabled}
            onClick={() => {
              setOpenedAtSignal(null);
              onDownloadEncrypted();
            }}
            className="w-full text-start px-3 py-2 text-xs flex items-center gap-2 transition-colors hover:bg-black/[0.04] dark:hover:bg-white/[0.06] disabled:opacity-50"
            style={{ color: 'var(--text-primary)' }}
          >
            <Download className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--text-secondary)' }} />
            <span>{t('encryptedMenu.downloadRaw')}</span>
          </button>
        </div>
      )}
    </div>
  );
};
