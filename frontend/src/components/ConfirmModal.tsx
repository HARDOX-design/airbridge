import React, { useId, useRef } from 'react';
import { Trash2, AlertTriangle, Folder, FileText, MessageSquare } from 'lucide-react';
import { AccessibleModal } from './AccessibleModal';
import { useTranslation } from '../i18n';

export interface ConfirmModalProps {
  isOpen: boolean;
  title: string;
  message: string;
  itemName?: string;
  itemType?: 'file' | 'folder' | 'history' | 'general';
  confirmLabel?: string;
  cancelLabel?: string;
  isDestructive?: boolean;
  onConfirm: () => void;
  onClose: () => void;
}

export const ConfirmModal: React.FC<ConfirmModalProps> = ({
  isOpen,
  title,
  message,
  itemName,
  itemType = 'general',
  confirmLabel,
  cancelLabel,
  isDestructive = true,
  onConfirm,
  onClose,
}) => {
  const { t } = useTranslation();
  const resolvedConfirmLabel = confirmLabel ?? t('confirmModal.defaultConfirm');
  const resolvedCancelLabel = cancelLabel ?? t('confirmModal.defaultCancel');
  const titleId = useId();
  const descriptionId = useId();
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null);

  return (
    <AccessibleModal
      isOpen={isOpen}
      onClose={onClose}
      role="alertdialog"
      ariaLabelledBy={titleId}
      ariaDescribedBy={descriptionId}
      initialFocusRef={cancelButtonRef}
      className="max-w-[360px] rounded-2xl p-5 sm:p-6 overflow-hidden"
      panelInitial={{ opacity: 0, scale: 0.96, y: 8 }}
      panelAnimate={{ opacity: 1, scale: 1, y: 0 }}
      panelExit={{ opacity: 0, scale: 0.96, y: 8 }}
      panelTransition={{ type: 'spring', stiffness: 460, damping: 34 }}
      backdropTransition={{ duration: 0.18 }}
    >
      {/* Inline Header Icon + Title */}
      <div className="flex items-center gap-3">
        <div
          className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${
            isDestructive
              ? 'bg-red-500/10 dark:bg-red-500/15 text-red-600 dark:text-red-400'
              : 'bg-amber-500/10 dark:bg-amber-500/15 text-amber-600 dark:text-amber-400'
          }`}
        >
          {isDestructive ? (
            <Trash2 className="w-4 h-4 stroke-[2]" aria-hidden="true" />
          ) : (
            <AlertTriangle className="w-4 h-4 stroke-[2]" aria-hidden="true" />
          )}
        </div>
        <h3
          id={titleId}
          className="font-display font-semibold text-base text-[#0F1115] dark:text-[#F3F4F6] tracking-tight"
        >
          {title}
        </h3>
      </div>

      {/* Description */}
      <p
        id={descriptionId}
        className="text-sm text-[#64748B] dark:text-[#94A3B8] mt-2.5 leading-relaxed"
      >
        {message}
      </p>

      {/* Highlighted Item Pill */}
      {itemName && (
        <div className="mt-3.5 px-3 py-2 rounded-xl bg-black/[0.03] dark:bg-white/[0.05] border border-black/[0.06] dark:border-white/[0.08] flex items-center gap-2">
          <span className="text-[#64748B] dark:text-[#94A3B8] shrink-0">
            {itemType === 'folder' ? (
              <Folder className="w-3.5 h-3.5" aria-hidden="true" />
            ) : itemType === 'file' ? (
              <FileText className="w-3.5 h-3.5" aria-hidden="true" />
            ) : (
              <MessageSquare className="w-3.5 h-3.5" aria-hidden="true" />
            )}
          </span>
          <span className="text-xs font-mono font-medium text-[#0F1115] dark:text-[#E2E8F0] truncate flex-1">
            {itemName}
          </span>
        </div>
      )}

      {/* Actions Bar */}
      <div className="mt-5 flex items-center justify-end gap-2">
        <button
          ref={cancelButtonRef}
          type="button"
          onClick={onClose}
          className="apple-press min-h-9 px-4 py-2 rounded-xl text-xs font-medium bg-black/[0.05] hover:bg-black/[0.09] dark:bg-white/[0.08] dark:hover:bg-white/[0.14] text-[#0F1115] dark:text-[#F3F4F6] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0071E3]/60 focus-visible:ring-offset-1 focus-visible:ring-offset-white dark:focus-visible:ring-offset-[#14171F]"
        >
          {resolvedCancelLabel}
        </button>

        <button
          type="button"
          onClick={() => {
            onConfirm();
            onClose();
          }}
          className={`apple-press min-h-9 px-4 py-2 rounded-xl text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-1 focus-visible:ring-offset-white dark:focus-visible:ring-offset-[#14171F] ${
            isDestructive
              ? 'bg-red-600 hover:bg-red-700 active:bg-red-800 text-white focus-visible:ring-red-500/70'
              : 'ab-btn ab-btn-primary focus-visible:ring-[#0071E3]/60'
          }`}
        >
          {resolvedConfirmLabel}
        </button>
      </div>
    </AccessibleModal>
  );
};
