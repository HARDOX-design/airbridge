export type MenuFocusTarget = 'first' | 'last';

export type MenuKeyAction =
  | { type: 'focus'; index: number }
  | { type: 'close'; restoreFocus: boolean; preventDefault: boolean; stopPropagation: boolean }
  | { type: 'none' };

export interface FocusableMenuItem {
  focus: () => void;
}

export interface MenuContainerLike {
  contains: (node: Node | null) => boolean;
}

export interface MenuElementLike<T extends FocusableMenuItem = HTMLElement> {
  querySelectorAll: (selector: string) => ArrayLike<T>;
}

/**
 * Returns which menu item should receive initial focus when a keyboard user
 * opens the menu from the trigger button, or null if the key does not open it.
 */
export function getTriggerOpenFocusTarget(key: string): MenuFocusTarget | null {
  if (key === 'ArrowDown') return 'first';
  if (key === 'ArrowUp') return 'last';
  return null;
}

/**
 * Computes the next menuitem index for WAI-ARIA menu navigation keys
 * (ArrowDown, ArrowUp, Home, End) with wrap-around across all items.
 */
export function getNextMenuItemIndex(
  key: string,
  currentIndex: number,
  itemCount: number
): number | null {
  if (itemCount <= 0) return null;

  switch (key) {
    case 'ArrowDown':
      return currentIndex < 0 ? 0 : (currentIndex + 1) % itemCount;
    case 'ArrowUp':
      return currentIndex < 0 ? itemCount - 1 : (currentIndex - 1 + itemCount) % itemCount;
    case 'Home':
      return 0;
    case 'End':
      return itemCount - 1;
    default:
      return null;
  }
}

/**
 * Resolves the WAI-ARIA menu action for a keydown event inside a role="menu" popup.
 */
export function getMenuKeyAction(
  key: string,
  currentIndex: number,
  itemCount: number
): MenuKeyAction {
  const nextIndex = getNextMenuItemIndex(key, currentIndex, itemCount);
  if (nextIndex !== null) {
    return { type: 'focus', index: nextIndex };
  }

  if (key === 'Escape') {
    return {
      type: 'close',
      restoreFocus: true,
      preventDefault: true,
      stopPropagation: true,
    };
  }

  if (key === 'Tab') {
    return {
      type: 'close',
      restoreFocus: false,
      preventDefault: false,
      stopPropagation: false,
    };
  }

  return { type: 'none' };
}

/**
 * Returns true when a focusout / blur event moves focus outside the menu container.
 */
export function shouldCloseMenuOnFocusOut(
  container: MenuContainerLike | null,
  relatedTarget: EventTarget | null
): boolean {
  if (!container || !relatedTarget) return true;
  if (typeof Node !== 'undefined' && !(relatedTarget instanceof Node)) {
    return true;
  }
  return !container.contains(relatedTarget as Node);
}

/**
 * Guards activation on aria-disabled menuitems so they remain focusable
 * while preventing action execution.
 */
export function canActivateMenuItem(disabled: boolean): boolean {
  return !disabled;
}

/**
 * Queries all [role="menuitem"] elements inside the popup menu.
 */
export function getMenuItems(menuElement: ParentNode | null): HTMLElement[];
export function getMenuItems<T extends FocusableMenuItem>(
  menuElement: MenuElementLike<T> | null
): T[];
export function getMenuItems<T extends FocusableMenuItem = HTMLElement>(
  menuElement: ParentNode | MenuElementLike<T> | null
): T[] {
  if (!menuElement) return [];
  return Array.from(menuElement.querySelectorAll('[role="menuitem"]') as ArrayLike<T>);
}

/**
 * Moves focus to the requested menuitem by target ('first' | 'last') or index.
 */
export function focusMenuItem<T extends FocusableMenuItem>(
  items: ReadonlyArray<T>,
  target: MenuFocusTarget | number
): boolean {
  if (items.length === 0) return false;
  const index =
    target === 'first'
      ? 0
      : target === 'last'
        ? items.length - 1
        : target;
  const item = items[index];
  if (!item) return false;
  item.focus();
  return true;
}
