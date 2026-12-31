import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  BUTTON_TARGET_SELECTOR,
  EDITABLE_TARGET_SELECTOR,
  LINK_TARGET_SELECTOR,
  hasShortcutModifier,
  isEditableTarget,
  isLinkTarget,
  isNonAcceptButtonTarget,
  shouldIgnoreModalEnterTarget,
  shouldIgnoreModalShortcutEvent,
} from '../src/utils/modalShortcutGuards.ts';

interface MockTargetOptions {
  isContentEditable?: boolean;
  closestMatches?: Record<string, Element | null>;
}

function createMockTarget(opts: MockTargetOptions = {}): HTMLElement {
  const el = {
    isContentEditable: Boolean(opts.isContentEditable),
    closest: (selector: string) => {
      if (opts.closestMatches && selector in opts.closestMatches) {
        return opts.closestMatches[selector];
      }
      return null;
    },
  };
  return el as unknown as HTMLElement;
}

function createKeyEvent(
  overrides: Partial<{
    defaultPrevented: boolean;
    isComposing: boolean;
    repeat: boolean;
    ctrlKey: boolean;
    metaKey: boolean;
    altKey: boolean;
    shiftKey: boolean;
  }> = {}
) {
  return {
    defaultPrevented: false,
    isComposing: false,
    repeat: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    ...overrides,
  };
}

describe('modalShortcutGuards utilities', () => {
  it('exports the expected shared DOM selectors', () => {
    assert.equal(
      EDITABLE_TARGET_SELECTOR,
      'input, textarea, select, [contenteditable=""], [contenteditable="true"]'
    );
    assert.equal(LINK_TARGET_SELECTOR, 'a[href], [role="link"]');
    assert.equal(BUTTON_TARGET_SELECTOR, 'button, [role="button"]');
  });

  it('hasShortcutModifier detects ctrl, meta, alt, and shift keys', () => {
    assert.equal(hasShortcutModifier(createKeyEvent()), false);
    assert.equal(hasShortcutModifier(createKeyEvent({ ctrlKey: true })), true);
    assert.equal(hasShortcutModifier(createKeyEvent({ metaKey: true })), true);
    assert.equal(hasShortcutModifier(createKeyEvent({ altKey: true })), true);
    assert.equal(hasShortcutModifier(createKeyEvent({ shiftKey: true })), true);
  });

  it('shouldIgnoreModalShortcutEvent guards defaultPrevented, isComposing, repeat, and modifiers', () => {
    assert.equal(shouldIgnoreModalShortcutEvent(createKeyEvent()), false);
    assert.equal(shouldIgnoreModalShortcutEvent(createKeyEvent({ defaultPrevented: true })), true);
    assert.equal(shouldIgnoreModalShortcutEvent(createKeyEvent({ isComposing: true })), true);
    assert.equal(shouldIgnoreModalShortcutEvent(createKeyEvent({ repeat: true })), true);
    assert.equal(shouldIgnoreModalShortcutEvent(createKeyEvent({ ctrlKey: true })), true);
    assert.equal(shouldIgnoreModalShortcutEvent(createKeyEvent({ metaKey: true })), true);
    assert.equal(shouldIgnoreModalShortcutEvent(createKeyEvent({ altKey: true })), true);
    assert.equal(shouldIgnoreModalShortcutEvent(createKeyEvent({ shiftKey: true })), true);
  });

  it('isEditableTarget detects contenteditable elements and EDITABLE_TARGET_SELECTOR ancestors', () => {
    assert.equal(isEditableTarget(null), false);
    assert.equal(isEditableTarget(undefined), false);
    assert.equal(isEditableTarget({} as EventTarget), false);
    assert.equal(isEditableTarget(createMockTarget()), false);
    assert.equal(isEditableTarget(createMockTarget({ isContentEditable: true })), true);

    const inputAncestor = {} as Element;
    assert.equal(
      isEditableTarget(
        createMockTarget({ closestMatches: { [EDITABLE_TARGET_SELECTOR]: inputAncestor } })
      ),
      true
    );
  });

  it('isLinkTarget detects LINK_TARGET_SELECTOR ancestors', () => {
    assert.equal(isLinkTarget(null), false);
    assert.equal(isLinkTarget(undefined), false);
    assert.equal(isLinkTarget({} as EventTarget), false);
    assert.equal(isLinkTarget(createMockTarget()), false);

    const linkAncestor = {} as Element;
    assert.equal(
      isLinkTarget(createMockTarget({ closestMatches: { [LINK_TARGET_SELECTOR]: linkAncestor } })),
      true
    );
  });

  it('isNonAcceptButtonTarget ignores non-buttons and the acceptButton itself, while blocking other buttons', () => {
    const acceptButton = { id: 'accept' } as unknown as Element;
    const declineButton = { id: 'decline' } as unknown as Element;

    assert.equal(isNonAcceptButtonTarget(null, acceptButton), false);
    assert.equal(isNonAcceptButtonTarget(undefined, acceptButton), false);
    assert.equal(isNonAcceptButtonTarget({} as EventTarget, acceptButton), false);
    assert.equal(isNonAcceptButtonTarget(createMockTarget(), acceptButton), false);

    // Target inside or equal to the accept button is allowed
    assert.equal(
      isNonAcceptButtonTarget(
        createMockTarget({ closestMatches: { [BUTTON_TARGET_SELECTOR]: acceptButton } }),
        acceptButton
      ),
      false
    );

    // Target inside a different button is blocked
    assert.equal(
      isNonAcceptButtonTarget(
        createMockTarget({ closestMatches: { [BUTTON_TARGET_SELECTOR]: declineButton } }),
        acceptButton
      ),
      true
    );

    // Target inside any button when acceptButton is null/undefined is blocked
    assert.equal(
      isNonAcceptButtonTarget(
        createMockTarget({ closestMatches: { [BUTTON_TARGET_SELECTOR]: declineButton } }),
        null
      ),
      true
    );
  });

  it('shouldIgnoreModalEnterTarget combines editable, link, and non-accept button guards', () => {
    const acceptButton = { id: 'accept' } as unknown as Element;
    const otherButton = { id: 'other' } as unknown as Element;
    const editableEl = {} as Element;
    const linkEl = {} as Element;

    assert.equal(shouldIgnoreModalEnterTarget(null, acceptButton), false);
    assert.equal(shouldIgnoreModalEnterTarget(createMockTarget(), acceptButton), false);
    assert.equal(
      shouldIgnoreModalEnterTarget(
        createMockTarget({ closestMatches: { [BUTTON_TARGET_SELECTOR]: acceptButton } }),
        acceptButton
      ),
      false
    );

    assert.equal(
      shouldIgnoreModalEnterTarget(createMockTarget({ isContentEditable: true }), acceptButton),
      true
    );
    assert.equal(
      shouldIgnoreModalEnterTarget(
        createMockTarget({ closestMatches: { [EDITABLE_TARGET_SELECTOR]: editableEl } }),
        acceptButton
      ),
      true
    );
    assert.equal(
      shouldIgnoreModalEnterTarget(
        createMockTarget({ closestMatches: { [LINK_TARGET_SELECTOR]: linkEl } }),
        acceptButton
      ),
      true
    );
    assert.equal(
      shouldIgnoreModalEnterTarget(
        createMockTarget({ closestMatches: { [BUTTON_TARGET_SELECTOR]: otherButton } }),
        acceptButton
      ),
      true
    );
  });
});
