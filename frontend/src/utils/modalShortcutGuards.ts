export const EDITABLE_TARGET_SELECTOR =
  'input, textarea, select, [contenteditable=""], [contenteditable="true"]';
export const LINK_TARGET_SELECTOR = 'a[href], [role="link"]';
export const BUTTON_TARGET_SELECTOR = 'button, [role="button"]';

export type ShortcutModifierEvent = Pick<
  KeyboardEvent,
  'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'
>;

export type ModalShortcutKeyEvent = Pick<
  KeyboardEvent,
  'defaultPrevented' | 'isComposing' | 'repeat' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'
>;

function asHtmlElement(target: EventTarget | null | undefined): HTMLElement | null {
  if (!target || typeof target !== 'object') return null;
  if (typeof HTMLElement !== 'undefined') {
    return target instanceof HTMLElement ? target : null;
  }
  if ('closest' in target && typeof (target as HTMLElement).closest === 'function') {
    return target as HTMLElement;
  }
  return null;
}

export function hasShortcutModifier(event: ShortcutModifierEvent): boolean {
  return event.ctrlKey || event.metaKey || event.altKey || event.shiftKey;
}

export function shouldIgnoreModalShortcutEvent(event: ModalShortcutKeyEvent): boolean {
  return event.defaultPrevented || event.isComposing || event.repeat || hasShortcutModifier(event);
}

export function isEditableTarget(target: EventTarget | null | undefined): boolean {
  const el = asHtmlElement(target);
  if (!el) return false;
  return Boolean(el.isContentEditable || el.closest(EDITABLE_TARGET_SELECTOR));
}

export function isLinkTarget(target: EventTarget | null | undefined): boolean {
  const el = asHtmlElement(target);
  if (!el) return false;
  return Boolean(el.closest(LINK_TARGET_SELECTOR));
}

export function isNonAcceptButtonTarget(
  target: EventTarget | null | undefined,
  acceptButton: Element | null | undefined
): boolean {
  const el = asHtmlElement(target);
  if (!el) return false;
  const button = el.closest(BUTTON_TARGET_SELECTOR);
  return Boolean(button && button !== acceptButton);
}

export function shouldIgnoreModalEnterTarget(
  target: EventTarget | null | undefined,
  acceptButton: Element | null | undefined
): boolean {
  return (
    isEditableTarget(target) ||
    isLinkTarget(target) ||
    isNonAcceptButtonTarget(target, acceptButton)
  );
}
