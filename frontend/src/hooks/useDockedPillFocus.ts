import type React from 'react';
import { useCallback, useEffect, useRef } from 'react';
import type { ToastInfo } from './useWebSocket.ts';
import { useFocusTransition } from './useFocusTransition.ts';
import { isElementInteractable, type FocusTargetResolver } from '../utils/focusManagement.ts';

export interface DockedPillCloseMeta<T extends ToastInfo = ToastInfo> {
  previousToast: T;
  wasFocused: boolean;
  getPreEntryTarget: () => HTMLElement | null;
}

export interface UseDockedPillFocusOptions<T extends ToastInfo = ToastInfo> {
  toast: T | null;
  onPause?: () => void;
  onResume?: () => void;
  onToastChange?: (nextToast: T, previousToast: T | null) => void;
  onClose?: (meta: DockedPillCloseMeta<T>) => FocusTargetResolver | void;
}

export interface DockedPillFocusHandlers {
  handlePointerEnter: () => void;
  handlePointerLeave: () => void;
  handleFocusCapture: (e: React.FocusEvent<HTMLDivElement>) => void;
  handleBlurCapture: (e: React.FocusEvent<HTMLDivElement>) => void;
}

function isHtmlElement(target: EventTarget | null | undefined): target is HTMLElement {
  if (!target || typeof target !== 'object') {
    return false;
  }
  if (typeof HTMLElement !== 'undefined') {
    return target instanceof HTMLElement;
  }
  return 'focus' in target && typeof (target as HTMLElement).focus === 'function';
}

export function isValidPreEntryFocusTarget(
  target: EventTarget | null | undefined,
  container: Pick<HTMLElement, 'contains'> | null | undefined
): target is HTMLElement {
  if (!isHtmlElement(target)) {
    return false;
  }
  if (typeof document !== 'undefined') {
    if (target === document.body || target === document.documentElement) {
      return false;
    }
  }
  if (container && typeof container.contains === 'function' && container.contains(target)) {
    return false;
  }
  return isElementInteractable(target);
}

export function resolveDockedPillFallbackTarget(): HTMLElement | null {
  if (typeof document === 'undefined') {
    return null;
  }
  return (
    document.getElementById('main-content') ?? document.querySelector<HTMLElement>('main')
  );
}

export function useDockedPillFocus<T extends ToastInfo = ToastInfo>({
  toast,
  onPause,
  onResume,
  onToastChange,
  onClose,
}: UseDockedPillFocusOptions<T>): DockedPillFocusHandlers {
  const { scheduleFocus } = useFocusTransition();

  const isHoveredRef = useRef(false);
  const isFocusedRef = useRef(false);
  const hadFocusInsideRef = useRef(false);
  const previousFocusTargetRef = useRef<HTMLElement | null>(null);
  const lastToastRef = useRef<T | null>(null);
  const onToastChangeRef = useRef(onToastChange);
  const onCloseRef = useRef(onClose);

  useEffect(() => {
    onToastChangeRef.current = onToastChange;
    onCloseRef.current = onClose;
  }, [onClose, onToastChange]);

  useEffect(() => {
    const prevToast = lastToastRef.current;
    if (toast) {
      if (prevToast?.id !== toast.id) {
        onToastChangeRef.current?.(toast, prevToast);
      }
      lastToastRef.current = toast;
      return;
    }

    isHoveredRef.current = false;
    isFocusedRef.current = false;

    const wasFocused = hadFocusInsideRef.current;
    hadFocusInsideRef.current = false;
    const capturedPreEntryEl = previousFocusTargetRef.current;
    previousFocusTargetRef.current = null;

    if (!prevToast) {
      return;
    }

    lastToastRef.current = null;

    const getPreEntryTarget = (): HTMLElement | null =>
      isElementInteractable(capturedPreEntryEl) ? capturedPreEntryEl : null;

    const customPrimaryResolver = onCloseRef.current?.({
      previousToast: prevToast,
      wasFocused,
      getPreEntryTarget,
    });

    if (wasFocused) {
      const resolvePrimary: FocusTargetResolver =
        customPrimaryResolver ??
        (() => prevToast.dismissFocusTarget?.() ?? getPreEntryTarget());
      scheduleFocus(resolvePrimary, {
        fallback: resolveDockedPillFallbackTarget,
        allowProgrammaticTabIndex: true,
        preventScroll: true,
      });
    }
  }, [scheduleFocus, toast]);

  const handlePointerEnter = useCallback(() => {
    isHoveredRef.current = true;
    onPause?.();
  }, [onPause]);

  const handlePointerLeave = useCallback(() => {
    isHoveredRef.current = false;
    if (!isFocusedRef.current && lastToastRef.current) {
      onResume?.();
    }
  }, [onResume]);

  const handleFocusCapture = useCallback(
    (e: React.FocusEvent<HTMLDivElement>) => {
      const relatedTarget = e.relatedTarget as Node | null;
      const cameFromInside = Boolean(relatedTarget && e.currentTarget.contains(relatedTarget));
      if (!cameFromInside && !isFocusedRef.current) {
        previousFocusTargetRef.current = isValidPreEntryFocusTarget(
          e.relatedTarget,
          e.currentTarget
        )
          ? e.relatedTarget
          : null;
      }
      isFocusedRef.current = true;
      hadFocusInsideRef.current = true;
      onPause?.();
    },
    [onPause]
  );

  const handleBlurCapture = useCallback(
    (e: React.FocusEvent<HTMLDivElement>) => {
      const relatedTarget = e.relatedTarget as Node | null;
      if (relatedTarget && e.currentTarget.contains(relatedTarget)) {
        return;
      }
      isFocusedRef.current = false;
      if (relatedTarget) {
        hadFocusInsideRef.current = false;
        previousFocusTargetRef.current = null;
      }
      if (!isHoveredRef.current && lastToastRef.current) {
        onResume?.();
      }
    },
    [onResume]
  );

  return {
    handlePointerEnter,
    handlePointerLeave,
    handleFocusCapture,
    handleBlurCapture,
  };
}
