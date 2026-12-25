import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent } from 'react';
import {
  getMenuContainerProps,
  getMenuTriggerProps,
  navigateMenuItems,
  type MenuInitialFocus,
} from '../src/hooks/useMenuButton.ts';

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
});
