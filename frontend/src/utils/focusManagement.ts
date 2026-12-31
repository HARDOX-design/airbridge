export const FOCUSABLE_SELECTOR = [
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

export interface FocusElementOptions {
  preventScroll?: boolean;
  allowProgrammaticTabIndex?: boolean;
  requireVisible?: boolean;
}

export type FocusTargetResolver =
  | HTMLElement
  | null
  | undefined
  | (() => HTMLElement | null | undefined);

export function resolveFocusTarget(target: FocusTargetResolver): HTMLElement | null {
  if (typeof target === 'function') {
    return target() ?? null;
  }
  return target ?? null;
}

export function isElementInteractable(el: HTMLElement | null | undefined): el is HTMLElement {
  if (!el) return false;
  if ('isConnected' in el && !el.isConnected) return false;
  if (typeof el.hasAttribute === 'function' && el.hasAttribute('disabled')) {
    return false;
  }
  if (typeof el.matches === 'function') {
    try {
      if (el.matches(':disabled')) return false;
    } catch {
      // Ignore environments where :disabled selector matching is unsupported
    }
  }
  if (typeof el.closest === 'function') {
    if (el.closest('[inert]') || el.closest('[hidden]')) {
      return false;
    }
  }
  return true;
}

export function isElementVisible(el: HTMLElement | null | undefined): el is HTMLElement {
  if (!isElementInteractable(el)) {
    return false;
  }
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') {
      return false;
    }
  }
  if (typeof el.getClientRects === 'function') {
    return el.getClientRects().length > 0;
  }
  return true;
}

export function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const candidates = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  return candidates.filter((el) => {
    const tabIndexAttr = el.getAttribute('tabindex');
    if (tabIndexAttr === '-1') return false;
    return isElementVisible(el);
  });
}

export interface GetEnabledMenuItemsOptions {
  includeAriaDisabled?: boolean;
}

export function getEnabledMenuItems(
  container: HTMLElement,
  options: GetEnabledMenuItemsOptions = {}
): HTMLElement[] {
  const { includeAriaDisabled = false } = options;
  const candidates = Array.from(container.querySelectorAll<HTMLElement>('[role="menuitem"]'));
  return candidates.filter((el) => {
    if (
      !includeAriaDisabled &&
      typeof el.getAttribute === 'function' &&
      el.getAttribute('aria-disabled') === 'true'
    ) {
      return false;
    }
    return isElementVisible(el);
  });
}

export function focusElement(
  el: HTMLElement | null | undefined,
  options: FocusElementOptions = {}
): boolean {
  const {
    preventScroll = true,
    allowProgrammaticTabIndex = false,
    requireVisible = true,
  } = options;

  if (!el) {
    return false;
  }
  if (requireVisible ? !isElementVisible(el) : !isElementInteractable(el)) {
    return false;
  }

  if (
    allowProgrammaticTabIndex &&
    typeof el.hasAttribute === 'function' &&
    typeof el.setAttribute === 'function' &&
    !el.hasAttribute('tabindex')
  ) {
    el.setAttribute('tabindex', '-1');
  }

  el.focus({ preventScroll });
  return true;
}

export function focusFallbackElement(): boolean {
  if (typeof document === 'undefined') return false;
  const fallback =
    (['main', '[role="main"]', '#root'] as const)
      .map((s) => document.querySelector<HTMLElement>(s))
      .find(Boolean) || document.body;
  if (!fallback) return false;
  if (!fallback.hasAttribute('tabindex')) {
    fallback.setAttribute('tabindex', '-1');
  }
  fallback.focus({ preventScroll: true });
  return true;
}

export function resolveListRemovalTarget<K>(
  orderedKeys: readonly K[],
  removedKey: K,
  getElement: (key: K) => HTMLElement | null | undefined,
  fallback?: FocusTargetResolver,
  options: Pick<FocusElementOptions, 'requireVisible'> = {}
): HTMLElement | null {
  const isCandidateFocusable = (el: HTMLElement | null | undefined): el is HTMLElement =>
    options.requireVisible === false ? isElementInteractable(el) : isElementVisible(el);

  const removedIndex = orderedKeys.indexOf(removedKey);
  if (removedIndex !== -1) {
    for (let i = removedIndex + 1; i < orderedKeys.length; i += 1) {
      const candidate = getElement(orderedKeys[i]);
      if (isCandidateFocusable(candidate)) {
        return candidate;
      }
    }
    for (let i = removedIndex - 1; i >= 0; i -= 1) {
      const candidate = getElement(orderedKeys[i]);
      if (isCandidateFocusable(candidate)) {
        return candidate;
      }
    }
  } else {
    for (const key of orderedKeys) {
      if (Object.is(key, removedKey)) continue;
      const candidate = getElement(key);
      if (isCandidateFocusable(candidate)) {
        return candidate;
      }
    }
  }

  const fallbackEl = resolveFocusTarget(fallback);
  return isCandidateFocusable(fallbackEl) ? fallbackEl : null;
}
