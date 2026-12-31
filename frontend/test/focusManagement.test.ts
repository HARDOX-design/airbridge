import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  focusElement,
  getEnabledMenuItems,
  isElementInteractable,
  isElementVisible,
  resolveListRemovalTarget,
} from '../src/utils/focusManagement.ts';
import { restoreModalReturnFocus } from '../src/hooks/useModalFocusTrap.ts';

interface MockElementOptions {
  id?: string;
  isConnected?: boolean;
  disabled?: boolean;
  inert?: boolean;
  hidden?: boolean;
  ariaDisabled?: boolean;
  tabIndex?: string | null;
  rectCount?: number;
}

interface MockElement extends HTMLElement {
  id: string;
  focusCalls: Array<FocusOptions | undefined>;
  attrs: Map<string, string>;
}

function createMockElement(opts: MockElementOptions = {}): MockElement {
  const attrs = new Map<string, string>();
  if (opts.disabled) attrs.set('disabled', '');
  if (opts.ariaDisabled) attrs.set('aria-disabled', 'true');
  if (opts.tabIndex !== undefined && opts.tabIndex !== null) {
    attrs.set('tabindex', opts.tabIndex);
  }

  const focusCalls: Array<FocusOptions | undefined> = [];
  const el = {
    id: opts.id ?? 'el',
    isConnected: opts.isConnected ?? true,
    focusCalls,
    attrs,
    hasAttribute: (name: string) => attrs.has(name),
    getAttribute: (name: string) => attrs.get(name) ?? null,
    setAttribute: (name: string, value: string) => {
      attrs.set(name, value);
    },
    matches: (selector: string) => {
      if (selector === ':disabled') return Boolean(opts.disabled);
      return false;
    },
    closest: (selector: string) => {
      if (selector === '[inert]' && opts.inert) return {} as Element;
      if (selector === '[hidden]' && opts.hidden) return {} as Element;
      return null;
    },
    getClientRects: () => ({ length: opts.rectCount ?? 1 }) as DOMRectList,
    focus: (options?: FocusOptions) => {
      focusCalls.push(options);
    },
  };

  return el as unknown as MockElement;
}

describe('focusManagement utilities', () => {
  it('checks isConnected, disabled, inert, and hidden guards in isElementInteractable', () => {
    assert.equal(isElementInteractable(null), false);
    assert.equal(isElementInteractable(createMockElement()), true);
    assert.equal(isElementInteractable(createMockElement({ isConnected: false })), false);
    assert.equal(isElementInteractable(createMockElement({ disabled: true })), false);
    assert.equal(isElementInteractable(createMockElement({ inert: true })), false);
    assert.equal(isElementInteractable(createMockElement({ hidden: true })), false);
  });

  it('rejects elements with zero client rects in isElementVisible', () => {
    assert.equal(isElementVisible(createMockElement({ rectCount: 1 })), true);
    assert.equal(isElementVisible(createMockElement({ rectCount: 0 })), false);
  });

  it('focusElement respects guards and optionally sets tabindex=-1', () => {
    const disabled = createMockElement({ disabled: true });
    assert.equal(focusElement(disabled), false);
    assert.equal(disabled.focusCalls.length, 0);

    const container = createMockElement({ id: 'section' });
    assert.equal(focusElement(container, { allowProgrammaticTabIndex: true }), true);
    assert.equal(container.attrs.get('tabindex'), '-1');
    assert.deepEqual(container.focusCalls, [{ preventScroll: true }]);
  });

  it('getEnabledMenuItems filters disabled, aria-disabled, inert, and hidden items', () => {
    const enabledA = createMockElement({ id: 'a' });
    const disabledB = createMockElement({ id: 'b', disabled: true });
    const ariaDisabledC = createMockElement({ id: 'c', ariaDisabled: true });
    const hiddenD = createMockElement({ id: 'd', hidden: true });
    const enabledE = createMockElement({ id: 'e' });

    const container = {
      querySelectorAll: () => [enabledA, disabledB, ariaDisabledC, hiddenD, enabledE],
    } as unknown as HTMLElement;

    const items = getEnabledMenuItems(container);
    assert.deepEqual(
      items.map((el) => el.id),
      ['a', 'e']
    );
  });

  it('getEnabledMenuItems includes aria-disabled items when includeAriaDisabled is true', () => {
    const enabledA = createMockElement({ id: 'a' });
    const disabledB = createMockElement({ id: 'b', disabled: true });
    const ariaDisabledC = createMockElement({ id: 'c', ariaDisabled: true });
    const inertD = createMockElement({ id: 'd', inert: true });
    const hiddenE = createMockElement({ id: 'e', hidden: true });
    const enabledF = createMockElement({ id: 'f' });

    const container = {
      querySelectorAll: () => [enabledA, disabledB, ariaDisabledC, inertD, hiddenE, enabledF],
    } as unknown as HTMLElement;

    const items = getEnabledMenuItems(container, { includeAriaDisabled: true });
    assert.deepEqual(
      items.map((el) => el.id),
      ['a', 'c', 'f']
    );
  });

  it('resolveListRemovalTarget prefers next sibling, then previous sibling, then fallback', () => {
    const a = createMockElement({ id: 'a' });
    const b = createMockElement({ id: 'b' });
    const c = createMockElement({ id: 'c' });
    const fallback = createMockElement({ id: 'input' });

    // Remove first item -> focuses next sibling (b)
    const mapAfterRemoveA = new Map<string, HTMLElement>([
      ['b', b],
      ['c', c],
    ]);
    assert.equal(
      resolveListRemovalTarget(['a', 'b', 'c'], 'a', (k) => mapAfterRemoveA.get(k), fallback),
      b
    );

    // Remove last item -> focuses previous sibling (b)
    const mapAfterRemoveC = new Map<string, HTMLElement>([
      ['a', a],
      ['b', b],
    ]);
    assert.equal(
      resolveListRemovalTarget(['a', 'b', 'c'], 'c', (k) => mapAfterRemoveC.get(k), fallback),
      b
    );

    // Remove middle item when next sibling is disabled -> falls back to previous sibling (a)
    const disabledC = createMockElement({ id: 'c', disabled: true });
    const mapDisabledNext = new Map<string, HTMLElement>([
      ['a', a],
      ['c', disabledC],
    ]);
    assert.equal(
      resolveListRemovalTarget(['a', 'b', 'c'], 'b', (k) => mapDisabledNext.get(k), fallback),
      a
    );

    // Remove only item -> focuses fallback
    assert.equal(
      resolveListRemovalTarget(['a'], 'a', () => null, () => fallback),
      fallback
    );
  });

  it('restoreModalReturnFocus prefers connected previousActiveElement, then parentContainer, then fallbackReturnFocusTarget', () => {
    const previous = createMockElement({ id: 'previous-trigger' });
    const fallbackToggle = createMockElement({ id: 'island-toggle' });

    // Connected previousActiveElement wins over fallbackReturnFocusTarget
    restoreModalReturnFocus(previous, null, () => fallbackToggle);
    assert.deepEqual(previous.focusCalls, [{ preventScroll: true }]);
    assert.equal(fallbackToggle.focusCalls.length, 0);

    // Disconnected previousActiveElement falls back to fallbackReturnFocusTarget
    const disconnectedPrevious = createMockElement({ id: 'unmounted-trigger', isConnected: false });
    restoreModalReturnFocus(disconnectedPrevious, null, () => fallbackToggle);
    assert.equal(disconnectedPrevious.focusCalls.length, 0);
    assert.deepEqual(fallbackToggle.focusCalls, [{ preventScroll: true }]);

    // Nested parentContainer takes precedence over fallbackReturnFocusTarget when previousActiveElement disconnects
    const parentFirstFocusable = createMockElement({ id: 'parent-first' });
    const parentContainer = {
      ...createMockElement({ id: 'parent-modal' }),
      contains: () => false,
      querySelectorAll: () => [parentFirstFocusable],
    } as unknown as HTMLElement;
    restoreModalReturnFocus(disconnectedPrevious, parentContainer, () => fallbackToggle);
    assert.deepEqual(parentFirstFocusable.focusCalls, [{ preventScroll: true }]);
    assert.equal(fallbackToggle.focusCalls.length, 1);

    // Falls back to document main when both previousActiveElement and fallbackReturnFocusTarget are unavailable
    const mainFallback = createMockElement({ id: 'main-content' });
    const originalDocument = globalThis.document;
    try {
      (globalThis as { document?: unknown }).document = {
        querySelector: (selector: string) => (selector.includes('main') ? mainFallback : null),
        body: mainFallback,
      };
      const disconnectedFallback = createMockElement({ id: 'detached-toggle', isConnected: false });
      restoreModalReturnFocus(disconnectedPrevious, null, () => disconnectedFallback);
      assert.equal(disconnectedFallback.focusCalls.length, 0);
      assert.equal(mainFallback.attrs.get('tabindex'), '-1');
      assert.deepEqual(mainFallback.focusCalls, [{ preventScroll: true }]);
    } finally {
      (globalThis as { document?: unknown }).document = originalDocument;
    }
  });
});
