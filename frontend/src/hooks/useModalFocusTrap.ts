import { useEffect, useRef } from 'react';
import type { RefObject } from 'react';
import {
  focusElement,
  focusFallbackElement,
  getFocusableElements,
  isElementInteractable,
  isElementVisible,
  resolveFocusTarget,
  type FocusTargetResolver,
} from '../utils/focusManagement.ts';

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

export interface UseModalFocusTrapOptions {
  isOpen: boolean;
  containerRef: RefObject<HTMLElement | null>;
  portalRef?: RefObject<HTMLElement | null>;
  initialFocusRef?: RefObject<HTMLElement | null>;
  focusTransitionKey?: unknown;
  dismissible?: boolean;
  onClose?: () => void;
  restoreFocus?: boolean;
  fallbackReturnFocusTarget?: FocusTargetResolver;
}

export function restoreModalReturnFocus(
  previousActiveElement: HTMLElement | null,
  parentContainer: HTMLElement | null,
  fallbackReturnFocusTarget?: FocusTargetResolver
): void {
  const canFocusPrevious = Boolean(
    previousActiveElement &&
      !isFocusLostToDocument(previousActiveElement) &&
      isElementInteractable(previousActiveElement) &&
      (!parentContainer || parentContainer.contains(previousActiveElement))
  );

  if (canFocusPrevious && previousActiveElement) {
    previousActiveElement.focus({ preventScroll: true });
    return;
  }

  if (parentContainer) {
    const focusables = getFocusableElements(parentContainer);
    if (focusables.length > 0) {
      focusables[0].focus({ preventScroll: true });
    } else {
      if (!parentContainer.hasAttribute('tabindex')) {
        parentContainer.setAttribute('tabindex', '-1');
      }
      parentContainer.focus({ preventScroll: true });
    }
    return;
  }

  const fallbackTarget = resolveFocusTarget(fallbackReturnFocusTarget);
  if (focusElement(fallbackTarget, { preventScroll: true })) {
    return;
  }

  focusFallbackElement();
}

function isClipboardHelperElement(node: EventTarget | Node | null): boolean {
  return node instanceof HTMLElement && node.dataset.clipboardHelper === 'true';
}

function isFocusLostToDocument(active: Element | null): boolean {
  return (
    active === null ||
    (typeof document !== 'undefined' &&
      (active === document.body || active === document.documentElement))
  );
}

function focusFirstOrContainer(
  container: HTMLElement,
  initialFocusRef?: RefObject<HTMLElement | null>,
  preferInitialTarget = false
): void {
  if (preferInitialTarget) {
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
  }

  const focusables = getFocusableElements(container);
  if (focusables.length > 0) {
    focusables[0].focus({ preventScroll: true });
  } else {
    container.focus({ preventScroll: true });
  }
}

export function useModalFocusTrap({
  isOpen,
  containerRef,
  portalRef,
  initialFocusRef,
  focusTransitionKey,
  dismissible = true,
  onClose,
  restoreFocus = true,
  fallbackReturnFocusTarget,
}: UseModalFocusTrapOptions): void {
  const onCloseRef = useRef(onClose);
  const dismissibleRef = useRef(dismissible);
  const fallbackReturnFocusTargetRef = useRef(fallbackReturnFocusTarget);
  const activeModalIdRef = useRef<symbol | null>(null);
  const wasOpenRef = useRef(false);
  const prevFocusTransitionKeyRef = useRef<unknown>(focusTransitionKey);

  useEffect(() => {
    onCloseRef.current = onClose;
    dismissibleRef.current = dismissible;
    fallbackReturnFocusTargetRef.current = fallbackReturnFocusTarget;
  }, [onClose, dismissible, fallbackReturnFocusTarget]);

  useEffect(() => {
    if (!isOpen) return;

    // Capture trigger element BEFORE marking #root inert, because inert blurs activeElement
    const previousActiveElement =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const modalId = Symbol('accessible-modal');
    activeModalIdRef.current = modalId;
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
      focusFirstOrContainer(container, initialFocusRef, true);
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

    // Guard against focus dropping to document.body when an active control inside
    // the topmost modal is unmounted or disabled. Deferred to the next animation frame
    // so local useFocusTransition handlers (e.g. list-removal focus) take precedence.
    let recoveryRafId: number | null = null;
    const isActiveInsideAndInteractable = (
      container: HTMLElement,
      active: Element | null
    ): boolean => {
      if (!(active instanceof Node) || !container.contains(active)) {
        return false;
      }
      if (active instanceof HTMLElement) {
        return isElementInteractable(active);
      }
      return true;
    };

    const scheduleFocusLossRecovery = () => {
      if (!isTopmost()) return;
      const container = containerRef.current;
      if (!container) return;
      const active = document.activeElement;
      if (isClipboardHelperElement(active)) return;
      if (isActiveInsideAndInteractable(container, active)) return;
      const activeInsideContainer = active instanceof Node && container.contains(active);
      if (!isFocusLostToDocument(active) && !activeInsideContainer) return;

      if (recoveryRafId !== null) {
        window.cancelAnimationFrame(recoveryRafId);
      }
      recoveryRafId = window.requestAnimationFrame(() => {
        recoveryRafId = null;
        if (!isTopmost()) return;
        const currentContainer = containerRef.current;
        if (!currentContainer) return;
        const currentActive = document.activeElement;
        if (isClipboardHelperElement(currentActive)) return;
        if (isActiveInsideAndInteractable(currentContainer, currentActive)) return;
        const currentInsideContainer =
          currentActive instanceof Node && currentContainer.contains(currentActive);
        if (!isFocusLostToDocument(currentActive) && !currentInsideContainer) return;
        focusFirstOrContainer(currentContainer, undefined, false);
      });
    };

    let mutationObserver: MutationObserver | null = null;
    if (typeof MutationObserver === 'function' && containerRef.current) {
      mutationObserver = new MutationObserver(() => {
        scheduleFocusLossRecovery();
      });
      mutationObserver.observe(containerRef.current, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['disabled', 'hidden', 'inert'],
      });
    }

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
        isClipboardHelperElement(target)
      ) {
        return;
      }

      focusFirstOrContainer(container, undefined, false);
    };

    document.addEventListener('keydown', handleKeyDown);
    document.addEventListener('focusin', handleFocusIn);

    return () => {
      window.cancelAnimationFrame(rafId);
      if (recoveryRafId !== null) {
        window.cancelAnimationFrame(recoveryRafId);
        recoveryRafId = null;
      }
      mutationObserver?.disconnect();
      document.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('focusin', handleFocusIn);

      const wasTopmost = isTopmost();
      if (activeModalIdRef.current === modalId) {
        activeModalIdRef.current = null;
      }
      const idx = activeModalStack.findIndex((item) => item.id === modalId);
      if (idx !== -1) {
        activeModalStack.splice(idx, 1);
      }

      // Restore inert state BEFORE restoring focus so the trigger (or parent modal) is focusable again
      syncBodyInert();

      if (restoreFocus && wasTopmost) {
        restoreModalReturnFocus(
          previousActiveElement,
          getTopModalContainer(),
          fallbackReturnFocusTargetRef.current
        );
      }
    };
  }, [isOpen, containerRef, portalRef, initialFocusRef, restoreFocus]);

  useEffect(() => {
    const wasOpen = wasOpenRef.current;
    const prevKey = prevFocusTransitionKeyRef.current;
    wasOpenRef.current = isOpen;
    prevFocusTransitionKeyRef.current = focusTransitionKey;

    if (!isOpen || !wasOpen || Object.is(prevKey, focusTransitionKey)) {
      return;
    }

    const isTopmost = () =>
      activeModalIdRef.current !== null &&
      activeModalStack.length > 0 &&
      activeModalStack[activeModalStack.length - 1].id === activeModalIdRef.current;

    const focusPhaseStart = () => {
      const container = containerRef.current;
      if (!container || !isTopmost()) return;
      focusFirstOrContainer(container, initialFocusRef, true);
    };

    focusPhaseStart();
    const transitionRafId = window.requestAnimationFrame(() => {
      const container = containerRef.current;
      if (!container || !isTopmost()) return;
      const active = document.activeElement;
      if (isClipboardHelperElement(active)) return;
      if (!active || !container.contains(active)) {
        focusPhaseStart();
      }
    });

    return () => {
      window.cancelAnimationFrame(transitionRafId);
    };
  }, [isOpen, focusTransitionKey, containerRef, initialFocusRef]);
}
