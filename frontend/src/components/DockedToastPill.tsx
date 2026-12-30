import React, { useCallback } from 'react';
import { m, AnimatePresence } from 'framer-motion';
import { AlertCircle, AlertTriangle, CheckCircle2, Info, X } from 'lucide-react';
import type { ToastInfo } from '../hooks/useWebSocket';
import { useDockedPillFocus } from '../hooks/useDockedPillFocus';
import { CompactButton } from './CompactButton';
import { useTranslation } from '../i18n';

export interface DockedToastPillProps {
  toast: ToastInfo | null;
  islandText: string;
  islandSurfaceStyle: React.CSSProperties;
  islandCompactShadow: string;
  toastPillRef: React.RefObject<HTMLDivElement | null>;
  onPauseStandardToast?: () => void;
  onResumeStandardToast?: () => void;
  onDismissToast?: () => void;
}

const TOAST_ICON_CLASS: Record<ToastInfo['type'], string> = {
  error: 'ab-toast-pill-icon-error',
  warning: 'ab-toast-pill-icon-warning',
  success: 'ab-toast-pill-icon-success',
  info: 'ab-toast-pill-icon-info',
};

function renderToastIcon(type: ToastInfo['type']) {
  switch (type) {
    case 'error':
      return <AlertCircle className="w-3.5 h-3.5" aria-hidden="true" />;
    case 'warning':
      return <AlertTriangle className="w-3.5 h-3.5" aria-hidden="true" />;
    case 'success':
      return <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />;
    case 'info':
    default:
      return <Info className="w-3.5 h-3.5" aria-hidden="true" />;
  }
}

/**
 * Dedicated docked notification pill rendered directly below the Dynamic Island
 * for standard (non-undoable) toasts. The pill container intentionally omits
 * `role="status"`, `role="alert"`, and `aria-live` so `LiveAnnouncer` in
 * RoomDashboardApp announces `toast.message` without duplicate speech, while a
 * visually hidden (`sr-only`) colocated `role="status"` live span announces
 * `toast.detail` when a rich toast provides non-empty detail text.
 */
export const DockedToastPill: React.FC<DockedToastPillProps> = ({
  toast,
  islandText,
  islandSurfaceStyle,
  islandCompactShadow,
  toastPillRef,
  onPauseStandardToast,
  onResumeStandardToast,
  onDismissToast,
}) => {
  const { t } = useTranslation();
  const {
    handlePointerEnter,
    handlePointerLeave,
    handleFocusCapture,
    handleBlurCapture,
  } = useDockedPillFocus({
    toast,
    onPause: onPauseStandardToast,
    onResume: onResumeStandardToast,
  });

  const handleDismiss = useCallback(() => {
    if (toast?.onDismiss) {
      toast.onDismiss();
      return;
    }
    onDismissToast?.();
  }, [toast, onDismissToast]);

  const canDismiss = Boolean(toast?.onDismiss || onDismissToast);
  const hasDetail = Boolean(toast?.detail && toast.detail.trim().length > 0);
  const hasRichContent = Boolean(toast?.detail || (toast?.actions && toast.actions.length > 0));

  return (
    <AnimatePresence initial={false}>
      {toast && (
        <m.div
          key="docked-toast-pill"
          ref={toastPillRef}
          initial={{ opacity: 0, y: -6, scale: 0.98 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={{ opacity: 0, y: -6, scale: 0.98 }}
          transition={{ duration: 0.16, ease: 'easeOut' }}
          data-testid="docked-toast-pill"
          data-toast-type={toast.type}
          onMouseEnter={handlePointerEnter}
          onMouseLeave={handlePointerLeave}
          onFocusCapture={handleFocusCapture}
          onBlurCapture={handleBlurCapture}
          className={`ab-toast-pill ${hasRichContent ? 'ab-toast-pill-rich' : ''} ${islandText}`}
          style={{ ...islandSurfaceStyle, boxShadow: islandCompactShadow }}
        >
          <div className="flex items-center gap-2 min-w-0 flex-1">
            <span
              className={`ab-toast-pill-icon ${TOAST_ICON_CLASS[toast.type]}`}
              aria-hidden="true"
            >
              {renderToastIcon(toast.type)}
            </span>
            <div className="min-w-0 flex-1">
              <span
                className="block text-xs font-medium leading-snug break-words min-w-0"
                lang={toast.lang}
              >
                {toast.message}
              </span>
              {toast.detail && (
                <span
                  data-testid="docked-toast-pill-detail"
                  title={toast.detailTitle || toast.detail}
                  className="block text-[11px] font-mono truncate opacity-80 mt-0.5"
                >
                  {toast.detail}
                </span>
              )}
              {hasDetail && (
                <span
                  role="status"
                  aria-live="polite"
                  aria-atomic="true"
                  data-testid="docked-toast-pill-detail-live"
                  className="sr-only"
                >
                  {toast.detail}
                </span>
              )}
            </div>
          </div>
          <div className="flex items-center gap-1.5 shrink-0 ms-auto">
            {toast.actions?.map((action, idx) => (
              <CompactButton
                key={action.testId || `${action.label}-${idx}`}
                variant="pill"
                data-testid={action.testId}
                onClick={action.onClick}
                className={`apple-press ab-toast-pill-action ${
                  action.variant === 'primary'
                    ? 'ab-toast-pill-action-primary'
                    : 'ab-toast-pill-action-secondary'
                }`}
              >
                {action.label}
              </CompactButton>
            ))}
            {canDismiss && (
              <CompactButton
                variant="icon"
                aria-label={t('common.dismiss')}
                title={t('common.dismiss')}
                data-testid="docked-toast-pill-dismiss"
                onClick={handleDismiss}
                className="apple-press ab-undo-pill-dismiss"
              >
                <X className="w-3.5 h-3.5" aria-hidden="true" />
              </CompactButton>
            )}
          </div>
        </m.div>
      )}
    </AnimatePresence>
  );
};

export default DockedToastPill;
