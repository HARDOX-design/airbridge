import React, { useEffect, useId, useRef, useState } from 'react';
import {
  Trash2,
  AlertTriangle,
  AlertCircle,
  Folder,
  FileText,
  MessageSquare,
  ClipboardList,
  Loader2,
} from 'lucide-react';
import { AccessibleModal } from './AccessibleModal';
import {
  AB_MODAL_BACKDROP_TRANSITION,
  AB_MODAL_PANEL_TRANSITION,
} from '../utils/motion';
import { useTranslation } from '../i18n';

export interface ConfirmModalProps {
  isOpen: boolean;
  title: string;
  message: string;
  itemName?: string;
  itemType?: 'file' | 'folder' | 'history' | 'clipboard' | 'general';
  confirmLabel?: string;
  pendingLabel?: string;
  cancelLabel?: string;
  isDestructive?: boolean;
  onConfirm: () => void | boolean | Promise<void | boolean>;
  onClose: () => void;
}

const BUTTON_FOCUS_RING =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-1 focus-visible:ring-offset-white dark:focus-visible:ring-offset-[#14171F]';

export const ConfirmModal: React.FC<ConfirmModalProps> = ({
  isOpen,
  title,
  message,
  itemName,
  itemType = 'general',
  confirmLabel,
  pendingLabel,
  cancelLabel,
  isDestructive = true,
  onConfirm,
  onClose,
}) => {
  const { t } = useTranslation();
  const resolvedConfirmLabel = confirmLabel ?? t('confirmModal.defaultConfirm');
  const resolvedPendingLabel = pendingLabel ?? t('confirmModal.processing');
  const resolvedCancelLabel = cancelLabel ?? t('confirmModal.defaultCancel');
  const titleId = useId();
  const descriptionId = useId();
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null);
  const pendingRef = useRef(false);
  const isMountedRef = useRef(true);

  const [isPending, setIsPending] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [prevIsOpen, setPrevIsOpen] = useState(isOpen);

  if (isOpen !== prevIsOpen) {
    setPrevIsOpen(isOpen);
    if (!isOpen) {
      setErrorMessage(null);
      setIsPending(false);
    }
  }

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      pendingRef.current = false;
    };
  }, []);

  const handleClose = () => {
    if (pendingRef.current) return;
    onClose();
  };

  const handleConfirm = async () => {
    if (pendingRef.current) return;
    pendingRef.current = true;
    setIsPending(true);
    setErrorMessage(null);

    try {
      const result = await onConfirm();
      if (!isMountedRef.current) return;
      if (result === false) {
        setErrorMessage(t('confirmModal.actionFailed'));
        return;
      }
      pendingRef.current = false;
      setIsPending(false);
      onClose();
    } catch (err) {
      if (!isMountedRef.current) return;
      const msg =
        err instanceof Error && err.message.trim().length > 0
          ? err.message.trim()
          : t('confirmModal.actionFailed');
      setErrorMessage(msg);
    } finally {
      pendingRef.current = false;
      if (isMountedRef.current) {
        setIsPending(false);
      }
    }
  };

  const ActionIcon = isDestructive ? Trash2 : AlertTriangle;
  const ItemIcon =
    itemType === 'folder'
      ? Folder
      : itemType === 'file'
        ? FileText
        : itemType === 'clipboard'
          ? ClipboardList
          : MessageSquare;

  return (
    <AccessibleModal
      isOpen={isOpen}
      onClose={handleClose}
      dismissible={!isPending}
      role="alertdialog"
      ariaLabelledBy={titleId}
      ariaDescribedBy={descriptionId}
      initialFocusRef={cancelButtonRef}
      className="max-w-[380px] rounded-2xl p-5 sm:p-6 overflow-hidden"
      panelInitial={{ opacity: 0, scale: 0.96, y: 8 }}
      panelAnimate={{ opacity: 1, scale: 1, y: 0 }}
      panelExit={{ opacity: 0, scale: 0.96, y: 8 }}
      panelTransition={AB_MODAL_PANEL_TRANSITION}
      backdropTransition={AB_MODAL_BACKDROP_TRANSITION}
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
          <ActionIcon className="w-4 h-4 stroke-[2]" aria-hidden="true" />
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

      {/* Highlighted Item / Scope Pill */}
      {itemName && (
        <div className="mt-3.5 px-3 py-2 rounded-xl bg-black/[0.03] dark:bg-white/[0.05] border border-black/[0.06] dark:border-white/[0.08] flex items-center gap-2">
          <span className="text-[#64748B] dark:text-[#94A3B8] shrink-0">
            <ItemIcon className="w-3.5 h-3.5" aria-hidden="true" />
          </span>
          <span className="text-xs font-mono font-medium text-[#0F1115] dark:text-[#E2E8F0] truncate flex-1">
            {itemName}
          </span>
        </div>
      )}

      {/* Async Failure Error Banner */}
      {errorMessage && (
        <div
          role="alert"
          className="mt-3.5 px-3 py-2.5 rounded-xl bg-red-500/10 dark:bg-red-500/15 border border-red-500/25 flex items-start gap-2 text-xs text-red-700 dark:text-red-300"
        >
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-red-600 dark:text-red-400" aria-hidden="true" />
          <span className="leading-snug break-words">{errorMessage}</span>
        </div>
      )}

      {/* Actions Bar */}
      <div className="mt-5 flex items-center justify-end gap-2">
        <button
          ref={cancelButtonRef}
          type="button"
          disabled={isPending}
          onClick={handleClose}
          className={`apple-press min-h-9 px-4 py-2 rounded-xl text-xs font-medium bg-black/[0.05] hover:bg-black/[0.09] dark:bg-white/[0.08] dark:hover:bg-white/[0.14] text-[#0F1115] dark:text-[#F3F4F6] transition-colors disabled:opacity-50 disabled:pointer-events-none ${BUTTON_FOCUS_RING} focus-visible:ring-[#0071E3]/60`}
        >
          {resolvedCancelLabel}
        </button>

        <button
          type="button"
          disabled={isPending}
          aria-busy={isPending}
          onClick={() => void handleConfirm()}
          className={`apple-press min-h-9 px-4 py-2 rounded-xl text-xs font-semibold inline-flex items-center justify-center gap-1.5 transition-colors disabled:opacity-75 disabled:pointer-events-none ${BUTTON_FOCUS_RING} ${
            isDestructive
              ? 'bg-red-600 hover:bg-red-700 active:bg-red-800 text-white focus-visible:ring-red-500/70'
              : 'ab-btn ab-btn-primary focus-visible:ring-[#0071E3]/60'
          }`}
        >
          {isPending && <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />}
          <span>{isPending ? resolvedPendingLabel : resolvedConfirmLabel}</span>
        </button>
      </div>
    </AccessibleModal>
  );
};
