import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isValidPreEntryFocusTarget } from '../src/hooks/useDockedPillFocus.ts';

function createMockElement(
  opts: { isConnected?: boolean; disabled?: boolean; inert?: boolean; hidden?: boolean } = {}
): HTMLElement {
  return {
    isConnected: opts.isConnected ?? true,
    hasAttribute: (name: string) => name === 'disabled' && Boolean(opts.disabled),
    matches: (sel: string) => sel === ':disabled' && Boolean(opts.disabled),
    closest: (sel: string) => {
      if (sel === '[inert]' && opts.inert) return {} as Element;
      if (sel === '[hidden]' && opts.hidden) return {} as Element;
      return null;
    },
    focus: () => {},
  } as unknown as HTMLElement;
}

describe('useDockedPillFocus helpers', () => {
  it('accepts an interactable element outside the pill container', () => {
    const outsideButton = createMockElement();
    const container = {
      contains: (node: Node | null) => node !== outsideButton,
    };

    assert.equal(isValidPreEntryFocusTarget(outsideButton, container), true);
  });

  it('rejects null, non-elements, elements inside the pill, and non-interactable elements', () => {
    const insideButton = createMockElement();
    const detachedButton = createMockElement({ isConnected: false });
    const disabledButton = createMockElement({ disabled: true });
    const inertButton = createMockElement({ inert: true });
    const hiddenButton = createMockElement({ hidden: true });
    const container = {
      contains: (node: Node | null) => node === insideButton,
    };

    assert.equal(isValidPreEntryFocusTarget(null, container), false);
    assert.equal(isValidPreEntryFocusTarget(undefined, container), false);
    assert.equal(isValidPreEntryFocusTarget(insideButton, container), false);
    assert.equal(isValidPreEntryFocusTarget(detachedButton, container), false);
    assert.equal(isValidPreEntryFocusTarget(disabledButton, container), false);
    assert.equal(isValidPreEntryFocusTarget(inertButton, container), false);
    assert.equal(isValidPreEntryFocusTarget(hiddenButton, container), false);
  });
});
