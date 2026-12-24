import React, { useId, useState, useRef, useEffect } from 'react';
import { X, FileText, Info } from 'lucide-react';
import { AccessibleModal } from './AccessibleModal';
import { getUtf8ByteLength } from '../utils/clipboard';
import { formatByteCount } from '../utils/formatDuration';
import { useTranslation } from '../i18n';

export interface StageTextModalProps {
  isOpen: boolean;
  initialText?: string;
  editingItemName?: string | null;
  fallbackHint?: string | null;
  onSubmit: (text: string) => void;
  onClose: () => void;
}

export const StageTextModal: React.FC<StageTextModalProps> = ({
  isOpen,
  initialText = '',
  editingItemName = null,
  fallbackHint = null,
  onSubmit,
  onClose,
}) => {
  const { t } = useTranslation();
  const titleId = useId();
  const textareaId = useId();
  const [text, setText] = useState(initialText);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const [prevOpenKey, setPrevOpenKey] = useState(`${isOpen}:${initialText}:${editingItemName ?? ''}`);
  const currentOpenKey = `${isOpen}:${initialText}:${editingItemName ?? ''}`;
  if (currentOpenKey !== prevOpenKey) {
    setPrevOpenKey(currentOpenKey);
    if (isOpen) {
      setText(initialText);
    }
  }

  useEffect(() => {
    if (!isOpen) return;
    const raf = requestAnimationFrame(() => {
      textareaRef.current?.focus();
    });
    return () => cancelAnimationFrame(raf);
  }, [isOpen]);

  const byteLength = getUtf8ByteLength(text);
  const canSubmit = text.trim().length > 0;
  const isEditing = Boolean(editingItemName);

  const handleSubmit = (
    e: React.SubmitEvent<HTMLFormElement> | React.KeyboardEvent<HTMLTextAreaElement>
  ) => {
    e.preventDefault();
    if (!canSubmit) return;
    onSubmit(text);
  };

  return (
    <AccessibleModal
      isOpen={isOpen}
      onClose={onClose}
      role="dialog"
      ariaLabelledBy={titleId}
      className="max-w-lg w-full p-6 space-y-4"
      data-testid="stage-text-modal"
    >
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <div
            className="w-8 h-8 rounded-lg flex items-center justify-center shrink-0"
            style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
          >
            <FileText className="w-4 h-4" aria-hidden="true" />
          </div>
          <div className="min-w-0">
            <h2
              id={titleId}
              className="font-display text-base font-bold tracking-tight truncate"
              style={{ color: 'var(--text-primary)' }}
            >
              {isEditing ? t('stagingQueue.editTextTitle') : t('stagingQueue.stageTextTitle')}
            </h2>
            {editingItemName && (
              <p className="text-[11px] font-mono truncate" style={{ color: 'var(--text-tertiary)' }}>
                {editingItemName}
              </p>
            )}
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('common.close')}
          className="apple-press w-8 h-8 rounded-lg flex items-center justify-center ab-icon-btn-muted transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
        >
          <X className="w-4 h-4" aria-hidden="true" />
        </button>
      </div>

      {fallbackHint && (
        <div
          className="rounded-xl px-3.5 py-2.5 flex items-start gap-2.5 text-xs bg-amber-500/10 border border-amber-500/30"
          data-testid="stage-text-fallback-hint"
        >
          <Info
            className="w-4 h-4 shrink-0 mt-0.5"
            style={{ color: 'var(--status-warning-text)' }}
            aria-hidden="true"
          />
          <p className="leading-relaxed" style={{ color: 'var(--status-warning-text)' }}>
            {fallbackHint}
          </p>
        </div>
      )}

      <form onSubmit={handleSubmit} className="space-y-4">
        <div className="flex flex-col gap-1.5">
          <label
            htmlFor={textareaId}
            className="text-xs font-medium"
            style={{ color: 'var(--text-secondary)' }}
          >
            {t('stagingQueue.stageTextLabel')}
          </label>
          <textarea
            ref={textareaRef}
            id={textareaId}
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder={t('stagingQueue.stageTextPlaceholder')}
            rows={6}
            className="ab-input w-full p-3.5 text-xs sm:text-sm font-mono resize-y min-h-[140px]"
            data-testid="stage-text-textarea"
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                handleSubmit(e);
              }
            }}
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <span className="text-xs font-mono tabular-nums" style={{ color: 'var(--text-tertiary)' }}>
            {formatByteCount(byteLength)} · ⌘ / Ctrl + Enter
          </span>

          <div className="flex items-center gap-2 ms-auto">
            <button
              type="button"
              onClick={onClose}
              className="ab-btn ab-btn-ghost h-9 px-3.5 text-xs"
            >
              {t('common.cancel')}
            </button>
            <button
              type="submit"
              disabled={!canSubmit}
              className="ab-btn ab-btn-primary h-9 px-4 text-xs"
              data-testid="stage-text-submit-btn"
            >
              {isEditing ? t('stagingQueue.stageTextSave') : t('stagingQueue.stageTextSubmit')}
            </button>
          </div>
        </div>
      </form>
    </AccessibleModal>
  );
};
