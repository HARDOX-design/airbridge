import React, { useRef } from 'react';
import { createPortal } from 'react-dom';
import { m, AnimatePresence } from 'framer-motion';
import type { TargetAndTransition, Transition } from 'framer-motion';
import { useModalFocusTrap } from '../hooks/useModalFocusTrap';
import type { FocusTargetResolver } from '../utils/focusManagement';
import {
  AB_MODAL_BACKDROP_TRANSITION,
  AB_MODAL_PANEL_TRANSITION,
} from '../utils/motion';

export interface AccessibleModalProps {
  isOpen: boolean;
  onClose?: () => void;
  role?: 'dialog' | 'alertdialog';
  ariaLabel?: string;
  ariaLabelledBy?: string;
  ariaDescribedBy?: string;
  dismissible?: boolean;
  initialFocusRef?: React.RefObject<HTMLElement | null>;
  fallbackReturnFocusTarget?: FocusTargetResolver;
  focusTransitionKey?: unknown;
  className?: string;
  barePanel?: boolean;
  backdropClassName?: string;
  wrapperClassName?: string;
  panelInitial?: TargetAndTransition;
  panelAnimate?: TargetAndTransition;
  panelExit?: TargetAndTransition;
  panelTransition?: Transition;
  backdropTransition?: Transition;
  children: React.ReactNode;
}

const DEFAULT_PANEL_INITIAL: TargetAndTransition = {
  opacity: 0,
  scale: 0.96,
  y: 8,
};

const DEFAULT_PANEL_ANIMATE: TargetAndTransition = {
  opacity: 1,
  scale: 1,
  y: 0,
};

const DEFAULT_PANEL_EXIT: TargetAndTransition = {
  opacity: 0,
  scale: 0.96,
  y: 6,
};

const DEFAULT_PANEL_TRANSITION: Transition = AB_MODAL_PANEL_TRANSITION;

const DEFAULT_BACKDROP_TRANSITION: Transition = AB_MODAL_BACKDROP_TRANSITION;

export const AccessibleModal: React.FC<AccessibleModalProps> = ({
  isOpen,
  onClose,
  role = 'dialog',
  ariaLabel,
  ariaLabelledBy,
  ariaDescribedBy,
  dismissible = true,
  initialFocusRef,
  fallbackReturnFocusTarget,
  focusTransitionKey,
  className = '',
  barePanel = false,
  backdropClassName = '',
  wrapperClassName = 'fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6 overflow-x-hidden overflow-y-auto',
  panelInitial = DEFAULT_PANEL_INITIAL,
  panelAnimate = DEFAULT_PANEL_ANIMATE,
  panelExit = DEFAULT_PANEL_EXIT,
  panelTransition = DEFAULT_PANEL_TRANSITION,
  backdropTransition = DEFAULT_BACKDROP_TRANSITION,
  children,
}) => {
  const portalRef = useRef<HTMLDivElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);

  useModalFocusTrap({
    isOpen,
    containerRef: dialogRef,
    portalRef,
    initialFocusRef,
    fallbackReturnFocusTarget,
    focusTransitionKey,
    dismissible,
    onClose,
  });

  if (typeof document === 'undefined') {
    return null;
  }

  const resolvedBackdropClass = backdropClassName
    ? `ab-modal-backdrop ${backdropClassName}`
    : 'ab-modal-backdrop';

  const resolvedPanelClass = barePanel
    ? `relative z-10 outline-none ${className}`.trim()
    : `ab-modal outline-none ${className}`.trim();

  return createPortal(
    <div ref={portalRef} data-accessible-modal-portal="">
      <AnimatePresence>
        {isOpen && (
          <div className={wrapperClassName}>
            <m.div
              key="accessible-modal-backdrop"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={backdropTransition}
              onClick={(e) => {
                e.stopPropagation();
                if (dismissible && onClose) {
                  onClose();
                }
              }}
              aria-hidden="true"
              className={resolvedBackdropClass}
            />

            <m.div
              key="accessible-modal-panel"
              ref={dialogRef}
              role={role}
              aria-modal="true"
              aria-label={ariaLabel}
              aria-labelledby={ariaLabelledBy}
              aria-describedby={ariaDescribedBy}
              tabIndex={-1}
              initial={panelInitial}
              animate={panelAnimate}
              exit={panelExit}
              transition={panelTransition}
              onClick={(e) => {
                e.stopPropagation();
                if (barePanel && e.target === e.currentTarget && dismissible && onClose) {
                  onClose();
                }
              }}
              className={resolvedPanelClass}
            >
              {children}
            </m.div>
          </div>
        )}
      </AnimatePresence>
    </div>,
    document.body
  );
};
