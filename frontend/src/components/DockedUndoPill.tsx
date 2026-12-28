import React, { useCallback, useEffect, useRef } from 'react';
import { AlertTriangle, X } from 'lucide-react';
import type { ToastInfo } from '../hooks/useWebSocket';
import { CompactButton } from './CompactButton';
import { useFocusTransition } from '../hooks/useFocusTransition';
import { useAnnouncer } from '../hooks/useAnnouncer';
import { findFallbackRoomDirectoryFocusTarget } from '../utils/roomDirectory';
import { useTranslation } from '../i18n';

export interface DockedUndoPillProps {
  activeUndoToast: ToastInfo | null;
  pendingUndoCount: number;
  isDark: boolean;
  isUndoPaused: boolean;
  isUndoPinned: boolean;
  isUndoExpiringSoon: boolean;
  islandText: string;
  islandMuted: string;
  islandSoftBg: string;
  islandPillActive: string;
  islandSurfaceStyle: React.CSSProperties;
  islandCompactShadow: string;
  undoPillRef: React.MutableRefObject<HTMLDivElement | null>;
  onPauseUndoTimers?: () => void;
  onResumeUndoTimers?: () => void;
  onSetUndoPinned?: (pinned: boolean) => void;
}

const DockedUndoPill: React.FC<DockedUndoPillProps> = ({
  activeUndoToast,
  pendingUndoCount,
  isDark,
  isUndoPaused,
  isUndoPinned,
  isUndoExpiringSoon,
  islandText,
  islandMuted,
  islandSoftBg,
  islandPillActive,
  islandSurfaceStyle,
  islandCompactShadow,
  undoPillRef,
  onPauseUndoTimers,
  onResumeUndoTimers,
  onSetUndoPinned,
}) => {
  const { t } = useTranslation();
  const { scheduleFocus } = useFocusTransition();
  const { announcePolite } = useAnnouncer();

  const isUndoHoveredRef = useRef(false);
  const isUndoFocusedRef = useRef(false);
  const hadFocusInsideUndoPillRef = useRef(false);
  const lastUndoToastRef = useRef<ToastInfo | null>(null);
  const lastUndoCloseReasonRef = useRef<'undo' | 'dismiss' | null>(null);

  useEffect(() => {
    const prevToast = lastUndoToastRef.current;
    if (activeUndoToast) {
      if (prevToast?.id !== activeUndoToast.id) {
        lastUndoCloseReasonRef.current = null;
      }
      lastUndoToastRef.current = activeUndoToast;
      return;
    }

    isUndoHoveredRef.current = false;
    isUndoFocusedRef.current = false;
    if (!prevToast) return;

    const closeReason = lastUndoCloseReasonRef.current ?? 'expire';
    lastUndoToastRef.current = null;
    lastUndoCloseReasonRef.current = null;

    if (closeReason === 'expire') {
      announcePolite(t('undoPill.removalCompleted'));
    }

    const wasFocused = hadFocusInsideUndoPillRef.current;
    hadFocusInsideUndoPillRef.current = false;

    if (wasFocused) {
      const resolvePrimary =
        closeReason === 'undo'
          ? () =>
              prevToast.restoreFocusTarget?.() ??
              prevToast.dismissFocusTarget?.() ??
              findFallbackRoomDirectoryFocusTarget()
          : () =>
              prevToast.dismissFocusTarget?.() ??
              findFallbackRoomDirectoryFocusTarget();
      scheduleFocus(resolvePrimary, {
        fallback: () =>
          document.getElementById('main-content') ??
          document.querySelector<HTMLElement>('main'),
        allowProgrammaticTabIndex: true,
      });
    }
  }, [activeUndoToast, announcePolite, scheduleFocus, t]);

  const handlePointerEnter = useCallback(() => {
    isUndoHoveredRef.current = true;
    onPauseUndoTimers?.();
  }, [onPauseUndoTimers]);

  const handlePointerLeave = useCallback(() => {
    isUndoHoveredRef.current = false;
    if (!isUndoFocusedRef.current) {
      onResumeUndoTimers?.();
    }
  }, [onResumeUndoTimers]);

  const handleFocusCapture = useCallback(() => {
    isUndoFocusedRef.current = true;
    hadFocusInsideUndoPillRef.current = true;
    onPauseUndoTimers?.();
  }, [onPauseUndoTimers]);

  const handleBlurCapture = useCallback(
    (e: React.FocusEvent<HTMLDivElement>) => {
      const relatedTarget = e.relatedTarget as Node | null;
      if (relatedTarget && e.currentTarget.contains(relatedTarget)) {
        return;
      }
      isUndoFocusedRef.current = false;
      if (relatedTarget) {
        hadFocusInsideUndoPillRef.current = false;
      }
      if (!isUndoHoveredRef.current) {
        onResumeUndoTimers?.();
      }
    },
    [onResumeUndoTimers]
  );

  const handleUndoClick = useCallback(() => {
    if (!activeUndoToast?.onAction) return;
    lastUndoCloseReasonRef.current = 'undo';
    activeUndoToast.onAction();
  }, [activeUndoToast]);

  const handleDismissClick = useCallback(() => {
    if (!activeUndoToast?.onDismiss) return;
    lastUndoCloseReasonRef.current = 'dismiss';
    announcePolite(t('undoPill.removalCompleted'));
    activeUndoToast.onDismiss();
  }, [activeUndoToast, announcePolite, t]);

  const handleTogglePinned = useCallback(() => {
    onSetUndoPinned?.(!isUndoPinned);
  }, [isUndoPinned, onSetUndoPinned]);

  if (!activeUndoToast) {
    return null;
  }

  return (
    <div
      ref={undoPillRef}
      data-testid="docked-undo-pill"
      onMouseEnter={handlePointerEnter}
      onMouseLeave={handlePointerLeave}
      onFocusCapture={handleFocusCapture}
      onBlurCapture={handleBlurCapture}
      className={`ab-undo-pill ${islandText}`}
      style={{ ...islandSurfaceStyle, boxShadow: islandCompactShadow }}
    >
      <div className="flex items-center gap-2 min-w-[200px] flex-1">
        <span className="ab-undo-pill-icon" aria-hidden="true">
          <AlertTriangle className="w-3.5 h-3.5" aria-hidden="true" />
        </span>
        <span className="text-xs font-medium leading-snug break-words" lang={activeUndoToast.lang}>
          {activeUndoToast.message}
        </span>
        {pendingUndoCount > 1 && (
          <span data-testid="docked-undo-pill-count" className={`ab-undo-pill-count ${islandSoftBg}`}>
            +{pendingUndoCount - 1}
          </span>
        )}
        {(isUndoPaused || isUndoPinned) && (
          <span
            data-testid="docked-undo-pill-status"
            className={`text-[11px] font-medium whitespace-nowrap shrink-0 ${islandMuted}`}
          >
            {t('undoPill.paused')}
          </span>
        )}
        {!isUndoPaused && !isUndoPinned && isUndoExpiringSoon && (
          <span
            data-testid="docked-undo-pill-status"
            className={`text-[11px] font-medium whitespace-nowrap shrink-0 ${isDark ? 'text-amber-300' : 'text-amber-800'}`}
          >
            {t('undoPill.expiringSoon')}
            <span className="sr-only">{` ${t('undoPill.expiringSoonAnnouncement')}`}</span>
          </span>
        )}
      </div>
      <div className="flex items-center gap-1.5 shrink-0 ms-auto">
        {onSetUndoPinned && (
          <CompactButton
            variant="pill"
            aria-pressed={isUndoPinned}
            data-testid="docked-undo-pill-keep-open"
            onClick={handleTogglePinned}
            className={`apple-press ab-undo-pill-keep ${isUndoPinned ? 'ab-undo-pill-keep-active' : ''}`}
          >
            {t('undoPill.keepOpen')}
          </CompactButton>
        )}
        {activeUndoToast.onAction && (
          <CompactButton
            variant="pill"
            onClick={handleUndoClick}
            className={`apple-press ab-undo-pill-btn ${islandPillActive}`}
          >
            {activeUndoToast.actionLabel || t('common.undo')}
          </CompactButton>
        )}
        {activeUndoToast.onDismiss && (
          <CompactButton
            variant="icon"
            aria-label={t('common.dismiss')}
            title={t('common.dismiss')}
            data-testid="docked-undo-pill-dismiss"
            onClick={handleDismissClick}
            className="apple-press ab-undo-pill-dismiss"
          >
            <X className="w-3.5 h-3.5" aria-hidden="true" />
          </CompactButton>
        )}
      </div>
    </div>
  );
};

export default DockedUndoPill;
