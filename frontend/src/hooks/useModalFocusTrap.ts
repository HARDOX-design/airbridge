import { useEffect, useRef } from 'react';
import type { RefObject } from 'react';

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'area[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'iframe',
  'object',
  'embed',
  '[contenteditable="true"]',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

const IGNORED_BODY_TAGS = new Set(['SCRIPT', 'STYLE', 'LINK', 'NOSCRIPT', 'TEMPLATE']);

interface SavedInertState {
  hadInert: boolean;
  ariaHidden: string | null;
}

interface ModalStackEntry {
  id: symbol;
  portalElement: HTMLElement | null;
  containerRef: RefObject<HTMLElement | null>;
}

const activeModalStack: ModalStackEntry[] = [];
const savedInertStates = new Map<HTMLElement, SavedInertState>();

export function hasOpenModal(): boolean {
  return activeModalStack.length > 0;
}

function getTopModalContainer(): HTMLElement | null {
  const topModal = activeModalStack[activeModalStack.length - 1];
  return topModal?.containerRef.current ?? topModal?.portalElement ?? null;
}

function setElementInert(el: HTMLElement, active: boolean) {
  const inertEl = el as HTMLElement & { inert?: boolean };
  if (active) {
    if (!savedInertStates.has(el)) {
      savedInertStates.set(el, {
        hadInert: el.hasAttribute('inert') || Boolean(inertEl.inert),
        ariaHidden: el.getAttribute('aria-hidden'),
      });
    }
    el.setAttribute('aria-hidden', 'true');
    el.setAttribute('inert', '');
    inertEl.inert = true;
  } else {
    const saved = savedInertStates.get(el);
    if (!saved) return;
    if (saved.ariaHidden === null) {
      el.removeAttribute('aria-hidden');
    } else {
      el.setAttribute('aria-hidden', saved.ariaHidden);
    }
    if (!saved.hadInert) {
      el.removeAttribute('inert');
      inertEl.inert = false;
    }
    savedInertStates.delete(el);
  }
}

function syncBodyInert() {
  if (typeof document === 'undefined') return;
  const topModal = activeModalStack[activeModalStack.length - 1];
  const activePortal = topModal?.portalElement ?? null;

  for (const child of Array.from(document.body.children)) {
    if (!(child instanceof HTMLElement)) continue;
    if (IGNORED_BODY_TAGS.has(child.tagName)) continue;

    if (activePortal && child !== activePortal) {
      setElementInert(child, true);
    } else {
      setElementInert(child, false);
    }
  }

  // Clean up any tracked elements that may have been removed from document.body
  if (!activePortal) {
    for (const el of Array.from(savedInertStates.keys())) {
      setElementInert(el, false);
    }
  }
}

function isElementVisible(el: HTMLElement): boolean {
  if (el.hasAttribute('disabled') || el.closest('[inert]') || el.closest('[hidden]')) {
    return false;
  }
  const style = window.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden') {
    return false;
  }
  return el.getClientRects().length > 0;
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const candidates = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  return candidates.filter((el) => {
    const tabIndexAttr = el.getAttribute('tabindex');
    if (tabIndexAttr === '-1') return false;
    return isElementVisible(el);
  });
}

function focusFallbackElement() {
  const fallback =
    document.querySelector<HTMLElement>('main, [role="main"], #root') || document.body;
  if (!fallback) return;
  if (!fallback.hasAttribute('tabindex')) {
    fallback.setAttribute('tabindex', '-1');
  }
  fallback.focus({ preventScroll: true });
}

export interface UseModalFocusTrapOptions {
  isOpen: boolean;
  containerRef: RefObject<HTMLElement | null>;
  portalRef?: RefObject<HTMLElement | null>;
  initialFocusRef?: RefObject<HTMLElement | null>;
  dismissible?: boolean;
  onClose?: () => void;
  restoreFocus?: boolean;
}

export function useModalFocusTrap({
  isOpen,
  containerRef,
  portalRef,
  initialFocusRef,
  dismissible = true,
  onClose,
  restoreFocus = true,
}: UseModalFocusTrapOptions): void {
  const onCloseRef = useRef(onClose);
  const dismissibleRef = useRef(dismissible);

  useEffect(() => {
    onCloseRef.current = onClose;
    dismissibleRef.current = dismissible;
  }, [onClose, dismissible]);

  useEffect(() => {
    if (!isOpen) return;

    // Capture trigger element BEFORE marking #root inert, because inert blurs activeElement
    const previousActiveElement =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const modalId = Symbol('accessible-modal');
    const entry: ModalStackEntry = {
      id: modalId,
      portalElement: portalRef?.current ?? null,
      containerRef,
    };

    activeModalStack.push(entry);
    syncBodyInert();

    const isTopmost = () =>
      activeModalStack.length > 0 && activeModalStack[activeModalStack.length - 1].id === modalId;

    const focusInitialElement = () => {
      const container = containerRef.current;
      if (!container || !isTopmost()) return;

      const target = initialFocusRef?.current;
      if (target && container.contains(target) && isElementVisible(target)) {
        target.focus({ preventScroll: true });
        return;
      }

      const autoFocusEl = container.querySelector<HTMLElement>('[autofocus]');
      if (autoFocusEl && isElementVisible(autoFocusEl)) {
        autoFocusEl.focus({ preventScroll: true });
        return;
      }

      const focusables = getFocusableElements(container);
      if (focusables.length > 0) {
        focusables[0].focus({ preventScroll: true });
      } else {
        container.focus({ preventScroll: true });
      }
    };

    // Focus immediately if mounted, and confirm on next animation frame in case of portal/motion mount
    focusInitialElement();
    const rafId = window.requestAnimationFrame(() => {
      const container = containerRef.current;
      if (!container || !isTopmost()) return;
      if (!document.activeElement || !container.contains(document.activeElement)) {
        focusInitialElement();
      }
    });

    const handleKeyDown = (e: KeyboardEvent) => {
      if (!isTopmost()) return;
      const container = containerRef.current;
      if (!container) return;

      if (e.key === 'Escape') {
        if (e.defaultPrevented) return;
        if (dismissibleRef.current && onCloseRef.current) {
          e.preventDefault();
          onCloseRef.current();
        }
        return;
      }

      if (e.key === 'Tab') {
        const focusables = getFocusableElements(container);
        if (focusables.length === 0) {
          e.preventDefault();
          container.focus({ preventScroll: true });
          return;
        }

        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;

        if (!active || !container.contains(active)) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus({ preventScroll: true });
          return;
        }

        if (e.shiftKey) {
          if (active === first || active === container) {
            e.preventDefault();
            last.focus({ preventScroll: true });
          }
        } else {
          if (active === last) {
            e.preventDefault();
            first.focus({ preventScroll: true });
          }
        }
      }
    };

    const handleFocusIn = (e: FocusEvent) => {
      if (!isTopmost()) return;
      const container = containerRef.current;
      if (!container) return;

      const target = e.target;
      if (
        (target instanceof Node && container.contains(target)) ||
        (target instanceof HTMLElement && target.dataset.clipboardHelper === 'true')
      ) {
        return;
      }

      const focusables = getFocusableElements(container);
      if (focusables.length > 0) {
        focusables[0].focus({ preventScroll: true });
      } else {
        container.focus({ preventScroll: true });
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    document.addEventListener('focusin', handleFocusIn);

    return () => {
      window.cancelAnimationFrame(rafId);
      document.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('focusin', handleFocusIn);

      const wasTopmost = isTopmost();
      const idx = activeModalStack.findIndex((item) => item.id === modalId);
      if (idx !== -1) {
        activeModalStack.splice(idx, 1);
      }

      // Restore inert state BEFORE restoring focus so the trigger (or parent modal) is focusable again
      syncBodyInert();

      if (restoreFocus && wasTopmost) {
        const parentContainer = getTopModalContainer();
        const canFocusPrevious = Boolean(
          previousActiveElement &&
            previousActiveElement.isConnected &&
            !previousActiveElement.hasAttribute('disabled') &&
            !previousActiveElement.matches(':disabled') &&
            !previousActiveElement.closest('[inert]') &&
            !previousActiveElement.closest('[hidden]') &&
            (!parentContainer || parentContainer.contains(previousActiveElement))
        );

        if (canFocusPrevious && previousActiveElement) {
          previousActiveElement.focus({ preventScroll: true });
        } else if (parentContainer) {
          const focusables = getFocusableElements(parentContainer);
          if (focusables.length > 0) {
            focusables[0].focus({ preventScroll: true });
          } else {
            if (!parentContainer.hasAttribute('tabindex')) {
              parentContainer.setAttribute('tabindex', '-1');
            }
            parentContainer.focus({ preventScroll: true });
          }
        } else {
          focusFallbackElement();
        }
      }
    };
  }, [isOpen, containerRef, portalRef, initialFocusRef, restoreFocus]);
}
