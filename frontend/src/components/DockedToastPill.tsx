import React, { useCallback, useEffect, useRef } from 'react';
import { m, AnimatePresence } from 'framer-motion';
import { AlertCircle, AlertTriangle, CheckCircle2, Info, X } from 'lucide-react';
import type { ToastInfo } from '../hooks/useWebSocket';
import { CompactButton } from './CompactButton';
import { useTranslation } from '../i18n';

export interface DockedToastPillProps {
  toast: ToastInfo | null;
  islandText: string;
  islandSurfaceStyle: React.CSSProperties;
  islandCompactShadow: string;
  toastPillRef: React.MutableRefObject<HTMLDivElement | null>;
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
 * for standard (non-undoable) toasts. Intentionally omits `role="status"`,
 * `role="alert"`, and `aria-live` so `LiveAnnouncer` in RoomDashboardApp remains
 * the single screen-reader announcement channel with zero duplicate speech.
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
  const isHoveredRef = useRef(false);
  const isFocusedRef = useRef(false);

  useEffect(() => {
    if (!toast) {
      isHoveredRef.current = false;
      isFocusedRef.current = false;
    }
  }, [toast]);

  const handlePointerEnter = useCallback(() => {
    isHoveredRef.current = true;
    onPauseStandardToast?.();
  }, [onPauseStandardToast]);

  const handlePointerLeave = useCallback(() => {
    isHoveredRef.current = false;
    if (!isFocusedRef.current) {
      onResumeStandardToast?.();
    }
  }, [onResumeStandardToast]);

  const handleFocusCapture = useCallback(() => {
    isFocusedRef.current = true;
    onPauseStandardToast?.();
  }, [onPauseStandardToast]);

  const handleBlurCapture = useCallback(
    (e: React.FocusEvent<HTMLDivElement>) => {
      const relatedTarget = e.relatedTarget as Node | null;
      if (relatedTarget && e.currentTarget.contains(relatedTarget)) {
        return;
      }
      isFocusedRef.current = false;
      if (!isHoveredRef.current) {
        onResumeStandardToast?.();
      }
    },
    [onResumeStandardToast]
  );

  const handleDismiss = useCallback(() => {
    if (toast?.onDismiss) {
      toast.onDismiss();
      return;
    }
    onDismissToast?.();
  }, [toast, onDismissToast]);

  const canDismiss = Boolean(toast?.onDismiss || onDismissToast);

  return (
    <AnimatePresence initial={false}>
      {toast && (
        <m.div
          key={toast.id ?? `${toast.type}:${toast.message}`}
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
          className={`ab-toast-pill ${islandText}`}
          style={{ ...islandSurfaceStyle, boxShadow: islandCompactShadow }}
        >
          <div className="flex items-center gap-2 min-w-0 flex-1">
            <span
              className={`ab-toast-pill-icon ${TOAST_ICON_CLASS[toast.type]}`}
              aria-hidden="true"
            >
              {renderToastIcon(toast.type)}
            </span>
            <span
              className="text-xs font-medium leading-snug break-words min-w-0"
              lang={toast.lang}
            >
              {toast.message}
            </span>
          </div>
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
        </m.div>
      )}
    </AnimatePresence>
  );
};

export default DockedToastPill;
