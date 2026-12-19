import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  canActivateMenuItem,
  focusMenuItem,
  getMenuItems,
  getMenuKeyAction,
  getNextMenuItemIndex,
  getTriggerOpenFocusTarget,
  shouldCloseMenuOnFocusOut,
  type FocusableMenuItem,
} from '../src/utils/encryptedFileOverflowMenu.ts';

function createMockMenuItem(id: string) {
  let focusCalls = 0;
  const item: FocusableMenuItem & { id: string; getFocusCalls: () => number } = {
    id,
    focus() {
      focusCalls += 1;
    },
    getFocusCalls() {
      return focusCalls;
    },
  };
  return item;
}

describe('encryptedFileOverflowMenu navigation helpers', () => {
  describe('getTriggerOpenFocusTarget', () => {
    it('maps ArrowDown to first item and ArrowUp to last item', () => {
      assert.equal(getTriggerOpenFocusTarget('ArrowDown'), 'first');
      assert.equal(getTriggerOpenFocusTarget('ArrowUp'), 'last');
    });

    it('returns null for keys that do not open the menu via arrow navigation', () => {
      assert.equal(getTriggerOpenFocusTarget('ArrowLeft'), null);
      assert.equal(getTriggerOpenFocusTarget('ArrowRight'), null);
      assert.equal(getTriggerOpenFocusTarget('Escape'), null);
      assert.equal(getTriggerOpenFocusTarget('Tab'), null);
      assert.equal(getTriggerOpenFocusTarget('Enter'), null);
    });
  });

  describe('getNextMenuItemIndex', () => {
    it('returns null when menu has no items', () => {
      assert.equal(getNextMenuItemIndex('ArrowDown', 0, 0), null);
      assert.equal(getNextMenuItemIndex('ArrowUp', 0, 0), null);
      assert.equal(getNextMenuItemIndex('Home', 0, 0), null);
      assert.equal(getNextMenuItemIndex('End', 0, 0), null);
    });

    it('wraps ArrowDown and ArrowUp across multiple items', () => {
      assert.equal(getNextMenuItemIndex('ArrowDown', 0, 3), 1);
      assert.equal(getNextMenuItemIndex('ArrowDown', 1, 3), 2);
      assert.equal(getNextMenuItemIndex('ArrowDown', 2, 3), 0);

      assert.equal(getNextMenuItemIndex('ArrowUp', 2, 3), 1);
      assert.equal(getNextMenuItemIndex('ArrowUp', 1, 3), 0);
      assert.equal(getNextMenuItemIndex('ArrowUp', 0, 3), 2);
    });

    it('keeps index at 0 when wrapping across a single menu item', () => {
      assert.equal(getNextMenuItemIndex('ArrowDown', 0, 1), 0);
      assert.equal(getNextMenuItemIndex('ArrowUp', 0, 1), 0);
      assert.equal(getNextMenuItemIndex('Home', 0, 1), 0);
      assert.equal(getNextMenuItemIndex('End', 0, 1), 0);
    });

    it('targets first or last item when no menuitem is currently focused', () => {
      assert.equal(getNextMenuItemIndex('ArrowDown', -1, 3), 0);
      assert.equal(getNextMenuItemIndex('ArrowUp', -1, 3), 2);
    });

    it('jumps to first item on Home and last item on End', () => {
      assert.equal(getNextMenuItemIndex('Home', 2, 4), 0);
      assert.equal(getNextMenuItemIndex('End', 0, 4), 3);
    });

    it('returns null for unhandled keys', () => {
      assert.equal(getNextMenuItemIndex('Escape', 0, 3), null);
      assert.equal(getNextMenuItemIndex('Tab', 0, 3), null);
      assert.equal(getNextMenuItemIndex('Enter', 0, 3), null);
    });
  });

  describe('getMenuKeyAction', () => {
    it('returns focus actions for ArrowDown, ArrowUp, Home, and End', () => {
      assert.deepEqual(getMenuKeyAction('ArrowDown', 0, 2), { type: 'focus', index: 1 });
      assert.deepEqual(getMenuKeyAction('ArrowUp', 0, 2), { type: 'focus', index: 1 });
      assert.deepEqual(getMenuKeyAction('Home', 1, 2), { type: 'focus', index: 0 });
      assert.deepEqual(getMenuKeyAction('End', 0, 2), { type: 'focus', index: 1 });
    });

    it('closes, stops propagation, and restores trigger focus on Escape', () => {
      assert.deepEqual(getMenuKeyAction('Escape', 0, 1), {
        type: 'close',
        restoreFocus: true,
        preventDefault: true,
        stopPropagation: true,
      });
    });

    it('dismisses without preventing default or restoring focus on Tab', () => {
      assert.deepEqual(getMenuKeyAction('Tab', 0, 1), {
        type: 'close',
        restoreFocus: false,
        preventDefault: false,
        stopPropagation: false,
      });
    });

    it('returns none for unrelated keys', () => {
      assert.deepEqual(getMenuKeyAction('a', 0, 1), { type: 'none' });
      assert.deepEqual(getMenuKeyAction(' ', 0, 1), { type: 'none' });
    });
  });

  describe('shouldCloseMenuOnFocusOut', () => {
    it('keeps menu open when relatedTarget remains inside container', () => {
      const child = {} as EventTarget;
      const container = {
        contains: (node: Node | null) => node === (child as unknown as Node),
      };
      assert.equal(shouldCloseMenuOnFocusOut(container, child), false);
    });

    it('closes menu when relatedTarget moves outside container or is null', () => {
      const inside = {} as EventTarget;
      const outside = {} as EventTarget;
      const container = {
        contains: (node: Node | null) => node === (inside as unknown as Node),
      };
      assert.equal(shouldCloseMenuOnFocusOut(container, outside), true);
      assert.equal(shouldCloseMenuOnFocusOut(container, null), true);
      assert.equal(shouldCloseMenuOnFocusOut(null, inside), true);
    });
  });

  describe('canActivateMenuItem', () => {
    it('prevents activation when aria-disabled is active', () => {
      assert.equal(canActivateMenuItem(true), false);
      assert.equal(canActivateMenuItem(false), true);
    });
  });

  describe('getMenuItems and focusMenuItem', () => {
    it('queries [role="menuitem"] elements and focuses first, last, or indexed items', () => {
      const first = createMockMenuItem('first');
      const second = createMockMenuItem('second');
      const third = createMockMenuItem('third');

      let queriedSelector = '';
      const items = getMenuItems({
        querySelectorAll(selector: string) {
          queriedSelector = selector;
          return [first, second, third];
        },
      });

      assert.equal(queriedSelector, '[role="menuitem"]');
      assert.equal(items.length, 3);

      assert.equal(focusMenuItem(items, 'first'), true);
      assert.equal(first.getFocusCalls(), 1);

      assert.equal(focusMenuItem(items, 'last'), true);
      assert.equal(third.getFocusCalls(), 1);

      assert.equal(focusMenuItem(items, 1), true);
      assert.equal(second.getFocusCalls(), 1);

      assert.equal(focusMenuItem([], 'first'), false);
      assert.equal(focusMenuItem(items, 99), false);
      assert.deepEqual(getMenuItems(null), []);
    });
  });
});
