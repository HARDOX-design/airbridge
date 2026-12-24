import React, { useState, useEffect, useRef, useId } from 'react';
import { MAX_PEER_NICKNAME_LENGTH, sanitizePeerNickname } from '../utils/peerPreferences';
import { INTERACTIVE_FOCUS_RING_CLASS } from './InteractiveSurface';
import { AccessibleModal } from './AccessibleModal';
import { useTranslation } from '../i18n';

export interface PeerRenamePopoverProps {
  rawName: string;
  currentNickname: string | null;
  onSave: (nickname: string | null) => Promise<void> | void;
  onCancel: () => void;
  className?: string;
}

export const PeerRenamePopover: React.FC<PeerRenamePopoverProps> = ({
  rawName,
  currentNickname,
  onSave,
  onCancel,
  className = '',
}) => {
  const { t } = useTranslation();
  const inputId = useId();
  const [draft, setDraft] = useState<string>(() => currentNickname || rawName);
  const [isSaving, setIsSaving] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    inputRef.current?.select();
  }, []);

  const handleSubmit = async (e: React.SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (isSaving) return;
    setIsSaving(true);
    try {
      const cleaned = sanitizePeerNickname(draft).trim();
      const nextNickname = !cleaned || cleaned === rawName ? null : cleaned;
      await onSave(nextNickname);
    } finally {
      setIsSaving(false);
    }
  };

  const handleReset = async () => {
    if (isSaving) return;
    setIsSaving(true);
    try {
      await onSave(null);
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <AccessibleModal
      isOpen={true}
      onClose={onCancel}
      dismissible={!isSaving}
      role="dialog"
      ariaLabel={t('peerPrefs.renamePeerAria', { name: rawName })}
      initialFocusRef={inputRef}
      className={`max-w-sm p-4 ${className}`.trim()}
    >
      <form onSubmit={(e) => void handleSubmit(e)}>
        <label
          htmlFor={inputId}
          className="block text-xs font-semibold mb-2"
          style={{ color: 'var(--text-primary)' }}
        >
          {t('peerPrefs.renamePeer')}
        </label>
        <input
          ref={inputRef}
          id={inputId}
          type="text"
          value={draft}
          onChange={(e) => setDraft(sanitizePeerNickname(e.target.value))}
          maxLength={MAX_PEER_NICKNAME_LENGTH}
          placeholder={t('peerPrefs.nicknamePlaceholder')}
          className="ab-input w-full h-8 px-2.5 text-xs"
        />
        <p className="text-[11px] mt-1.5 mb-3" style={{ color: 'var(--text-secondary)' }}>
          {t('peerPrefs.originalNameHint', { name: rawName })}
        </p>
        <div className="flex items-center justify-between gap-2">
          <div>
            {currentNickname && (
              <button
                type="button"
                disabled={isSaving}
                onClick={() => void handleReset()}
                className={`ab-btn ab-btn-ghost h-7 min-h-[28px] px-2.5 text-xs ${INTERACTIVE_FOCUS_RING_CLASS}`}
              >
                {t('peerPrefs.resetName')}
              </button>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={isSaving}
              onClick={onCancel}
              className={`ab-btn ab-btn-ghost h-7 min-h-[28px] px-2.5 text-xs ${INTERACTIVE_FOCUS_RING_CLASS}`}
            >
              {t('common.cancel')}
            </button>
            <button
              type="submit"
              disabled={isSaving}
              className={`ab-btn ab-btn-primary h-7 min-h-[28px] px-3 text-xs ${INTERACTIVE_FOCUS_RING_CLASS}`}
            >
              {t('common.save')}
            </button>
          </div>
        </div>
      </form>
    </AccessibleModal>
  );
};
