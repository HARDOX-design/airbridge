import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type {
  FocusEvent as ReactFocusEvent,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
} from 'react';
import {
  getMenuContainerProps,
  getMenuTriggerProps,
  isFocusWithinMenu,
  navigateMenuItems,
  type MenuInitialFocus,
} from '../src/hooks/useMenuButton.ts';
import { getEnabledMenuItems } from '../src/utils/focusManagement.ts';

function createMockKeyEvent(key: string, defaultPrevented = false) {
  let prevented = defaultPrevented;
  return {
    key,
    get defaultPrevented() {
      return prevented;
    },
    preventDefault: () => {
      prevented = true;
    },
  } as unknown as ReactKeyboardEvent<HTMLButtonElement>;
}

function createMockClickEvent(defaultPrevented = false): ReactMouseEvent<HTMLButtonElement> {
  return {
    defaultPrevented,
  } as ReactMouseEvent<HTMLButtonElement>;
}

function createMockBlurEvent(
  relatedTarget: EventTarget | null,
  defaultPrevented = false
): ReactFocusEvent<HTMLDivElement> {
  let prevented = defaultPrevented;
  return {
    relatedTarget,
    get defaultPrevented() {
      return prevented;
    },
    preventDefault: () => {
      prevented = true;
    },
  } as unknown as ReactFocusEvent<HTMLDivElement>;
}

describe('useMenuButton prop getters and navigation', () => {
  it('binds menu ARIA attributes and handles ArrowDown/ArrowUp opening on trigger', () => {
    const openedWith: MenuInitialFocus[] = [];
    let toggles = 0;

    const closedProps = getMenuTriggerProps({
      triggerId: 'row-trigger',
      menuId: 'row-menu',
      isOpen: false,
      onToggle: () => {
        toggles += 1;
      },
      onOpenWithFocus: (pos) => {
        openedWith.push(pos);
      },
    });

    assert.equal(closedProps.type, 'button');
    assert.equal(closedProps['aria-haspopup'], 'menu');
    assert.equal(closedProps['aria-expanded'], false);
    assert.equal(closedProps['aria-controls'], undefined);

    const arrowDown = createMockKeyEvent('ArrowDown');
    closedProps.onKeyDown(arrowDown);
    assert.equal(arrowDown.defaultPrevented, true);

    const arrowUp = createMockKeyEvent('ArrowUp');
    closedProps.onKeyDown(arrowUp);
    assert.equal(arrowUp.defaultPrevented, true);

    assert.deepEqual(openedWith, ['first', 'last']);

    closedProps.onClick(createMockClickEvent(false));
    closedProps.onClick(createMockClickEvent(true));
    assert.equal(toggles, 1);

    const openProps = getMenuTriggerProps({
      triggerId: 'row-trigger',
      menuId: 'row-menu',
      isOpen: true,
      onToggle: () => {},
      onOpenWithFocus: () => {},
    });
    assert.equal(openProps['aria-expanded'], true);
    assert.equal(openProps['aria-controls'], 'row-menu');
  });

  it('returns menu container props with optional aria-labelledby', () => {
    const withLabel = getMenuContainerProps({
      menuId: 'menu-1',
      triggerId: 'trigger-1',
      onNavigateKeyDown: () => {},
    });
    assert.equal(withLabel.id, 'menu-1');
    assert.equal(withLabel.role, 'menu');
    assert.equal(withLabel['aria-labelledby'], 'trigger-1');

    const withoutLabel = getMenuContainerProps({
      menuId: 'menu-2',
      onNavigateKeyDown: () => {},
    });
    assert.equal(withoutLabel['aria-labelledby'], undefined);
  });

  it('navigates menu items with ArrowDown, ArrowUp, Home, End, and Escape', () => {
    const items = [
      { id: 'item-1' } as HTMLElement,
      { id: 'item-2' } as HTMLElement,
      { id: 'item-3' } as HTMLElement,
    ];

    assert.deepEqual(navigateMenuItems('ArrowDown', items, null), {
      handled: true,
      nextItem: items[0],
      dismiss: false,
    });

    assert.deepEqual(navigateMenuItems('ArrowDown', items, items[2]), {
      handled: true,
      nextItem: items[0],
      dismiss: false,
    });

    assert.deepEqual(navigateMenuItems('ArrowUp', items, items[0]), {
      handled: true,
      nextItem: items[2],
      dismiss: false,
    });

    assert.deepEqual(navigateMenuItems('Home', items, items[2]), {
      handled: true,
      nextItem: items[0],
      dismiss: false,
    });

    assert.deepEqual(navigateMenuItems('End', items, items[0]), {
      handled: true,
      nextItem: items[2],
      dismiss: false,
    });

    assert.deepEqual(navigateMenuItems('Escape', items, items[1]), {
      handled: true,
      nextItem: null,
      dismiss: true,
    });

    assert.deepEqual(navigateMenuItems('Tab', items, items[1]), {
      handled: false,
      nextItem: null,
      dismiss: false,
    });
  });

  it('ignores non-vertical-arrow keys on trigger without opening', () => {
    const openedWith: MenuInitialFocus[] = [];
    const props = getMenuTriggerProps({
      triggerId: 'row-trigger',
      menuId: 'row-menu',
      isOpen: false,
      onToggle: () => {},
      onOpenWithFocus: (pos) => {
        openedWith.push(pos);
      },
    });

    for (const key of ['ArrowLeft', 'ArrowRight', 'Escape', 'Tab', 'Enter']) {
      const event = createMockKeyEvent(key);
      props.onKeyDown(event);
      assert.equal(event.defaultPrevented, false);
    }

    assert.deepEqual(openedWith, []);
  });

  it('supports opt-in Tab dismissal without marking Tab as handled', () => {
    const items = [
      { id: 'item-1' } as HTMLElement,
      { id: 'item-2' } as HTMLElement,
    ];

    assert.deepEqual(navigateMenuItems('Tab', items, items[0], { closeOnTab: false }), {
      handled: false,
      nextItem: null,
      dismiss: false,
    });

    assert.deepEqual(navigateMenuItems('Tab', items, items[0], { closeOnTab: true }), {
      handled: false,
      nextItem: null,
      dismiss: true,
    });

    // Tab still dismisses when menu has no enabled items
    assert.deepEqual(navigateMenuItems('Tab', [], null, { closeOnTab: true }), {
      handled: false,
      nextItem: null,
      dismiss: true,
    });
  });

  it('handles single-item wrap-around, ArrowUp with no active item, and empty menus', () => {
    const single = [{ id: 'only' } as HTMLElement];
    assert.deepEqual(navigateMenuItems('ArrowDown', single, single[0]), {
      handled: true,
      nextItem: single[0],
      dismiss: false,
    });
    assert.deepEqual(navigateMenuItems('ArrowUp', single, single[0]), {
      handled: true,
      nextItem: single[0],
      dismiss: false,
    });

    const items = [{ id: 'a' } as HTMLElement, { id: 'b' } as HTMLElement];
    assert.deepEqual(navigateMenuItems('ArrowUp', items, null), {
      handled: true,
      nextItem: items[1],
      dismiss: false,
    });

    assert.deepEqual(navigateMenuItems('ArrowDown', [], null), {
      handled: false,
      nextItem: null,
      dismiss: false,
    });
    assert.deepEqual(navigateMenuItems('Escape', [], null), {
      handled: true,
      nextItem: null,
      dismiss: true,
    });
  });

  it('checks whether focus remains inside menu or trigger containers on focusout', () => {
    const insideMenu = {} as EventTarget;
    const insideTrigger = {} as EventTarget;
    const outside = {} as EventTarget;

    const menuContainer = {
      contains: (node: Node | null) => node === (insideMenu as unknown as Node),
    };
    const triggerContainer = {
      contains: (node: Node | null) => node === (insideTrigger as unknown as Node),
    };

    assert.equal(isFocusWithinMenu([menuContainer, triggerContainer], insideMenu), true);
    assert.equal(isFocusWithinMenu([menuContainer, triggerContainer], insideTrigger), true);
    assert.equal(isFocusWithinMenu([menuContainer, triggerContainer], outside), false);
    assert.equal(isFocusWithinMenu([menuContainer, triggerContainer], null), false);
    assert.equal(isFocusWithinMenu([null, undefined], insideMenu), false);
  });

  it('wires optional onContainerBlur in getMenuContainerProps without affecting defaults', () => {
    const defaultProps = getMenuContainerProps({
      menuId: 'menu-default',
      onNavigateKeyDown: () => {},
    });
    assert.equal(defaultProps.onBlur, undefined);

    let containerBlurCalls = 0;
    const blurProps = getMenuContainerProps({
      menuId: 'menu-blur',
      onNavigateKeyDown: () => {},
      onContainerBlur: () => {
        containerBlurCalls += 1;
      },
      onBlur: (event) => {
        if (event.relatedTarget === null) {
          event.preventDefault();
        }
      },
    });

    assert.equal(typeof blurProps.onBlur, 'function');
    blurProps.onBlur?.(createMockBlurEvent({} as EventTarget));
    assert.equal(containerBlurCalls, 1);

    blurProps.onBlur?.(createMockBlurEvent(null));
    assert.equal(containerBlurCalls, 1);
  });

  it('supports focusing aria-disabled menu items when opt-in includeAriaDisabled is enabled', () => {
    const createItem = (id: string, ariaDisabled: boolean) =>
      ({
        id,
        isConnected: true,
        hasAttribute: () => false,
        getAttribute: (name: string) => (name === 'aria-disabled' && ariaDisabled ? 'true' : null),
        matches: () => false,
        closest: () => null,
        getClientRects: () => ({ length: 1 }),
      }) as unknown as HTMLElement;

    const enabledItem = createItem('enabled', false);
    const disabledItem = createItem('aria-disabled', true);
    const menuEl = {
      querySelectorAll: () => [enabledItem, disabledItem],
    } as unknown as HTMLElement;

    const defaultItems = getEnabledMenuItems(menuEl);
    assert.deepEqual(
      defaultItems.map((el) => el.id),
      ['enabled']
    );

    const optInItems = getEnabledMenuItems(menuEl, { includeAriaDisabled: true });
    assert.deepEqual(
      optInItems.map((el) => el.id),
      ['enabled', 'aria-disabled']
    );

    assert.deepEqual(navigateMenuItems('ArrowDown', optInItems, enabledItem), {
      handled: true,
      nextItem: disabledItem,
      dismiss: false,
    });
  });

  it('supports omitAriaLabelledBy combined with closeOnTab and closeOnBlur', () => {
    const blurReasons: string[] = [];
    const menuProps = getMenuContainerProps({
      menuId: 'send-url-menu',
      triggerId: undefined,
      onNavigateKeyDown: () => {},
      onContainerBlur: () => {
        blurReasons.push('blur');
      },
    });

    assert.equal(menuProps.id, 'send-url-menu');
    assert.equal(menuProps.role, 'menu');
    assert.equal(menuProps['aria-labelledby'], undefined);
    assert.equal(typeof menuProps.onBlur, 'function');

    menuProps.onBlur?.(createMockBlurEvent(null));
    assert.deepEqual(blurReasons, ['blur']);

    const items = [
      { id: 'peer-1' } as HTMLElement,
      { id: 'peer-2' } as HTMLElement,
    ];
    assert.deepEqual(navigateMenuItems('Tab', items, items[0], { closeOnTab: true }), {
      handled: false,
      nextItem: null,
      dismiss: true,
    });
  });
});
