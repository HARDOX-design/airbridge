import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { MouseEvent } from 'react';
import {
  getDisclosurePanelProps,
  getDisclosureTriggerProps,
} from '../src/hooks/useDisclosure.ts';

function createMockClickEvent(defaultPrevented = false): MouseEvent<HTMLButtonElement> {
  return {
    defaultPrevented,
  } as MouseEvent<HTMLButtonElement>;
}

describe('useDisclosure prop getters', () => {
  it('omits aria-controls when collapsed and binds panelId when expanded', () => {
    let toggled = 0;
    const closedProps = getDisclosureTriggerProps({
      isOpen: false,
      panelId: 'test-panel',
      onToggle: () => {
        toggled += 1;
      },
    });

    assert.equal(closedProps.type, 'button');
    assert.equal(closedProps['aria-expanded'], false);
    assert.equal(closedProps['aria-controls'], undefined);

    const openProps = getDisclosureTriggerProps({
      isOpen: true,
      panelId: 'test-panel',
      onToggle: () => {
        toggled += 1;
      },
    });

    assert.equal(openProps.type, 'button');
    assert.equal(openProps['aria-expanded'], true);
    assert.equal(openProps['aria-controls'], 'test-panel');
    assert.equal(toggled, 0);
  });

  it('invokes caller onClick before toggling and respects defaultPrevented', () => {
    const order: string[] = [];
    const triggerProps = getDisclosureTriggerProps({
      isOpen: false,
      panelId: 'shared-panel',
      onClick: () => {
        order.push('caller');
      },
      onToggle: () => {
        order.push('toggle');
      },
    });

    triggerProps.onClick(createMockClickEvent(false));
    assert.deepEqual(order, ['caller', 'toggle']);

    order.length = 0;
    triggerProps.onClick(createMockClickEvent(true));
    assert.deepEqual(order, ['caller']);
  });

  it('returns matching panel props for multiple triggers targeting the same panelId', () => {
    const panelProps = getDisclosurePanelProps('dynamic-island-panel');
    assert.deepEqual(panelProps, { id: 'dynamic-island-panel' });

    const leftTrigger = getDisclosureTriggerProps({
      isOpen: true,
      panelId: panelProps.id,
      onToggle: () => {},
    });
    const rightTrigger = getDisclosureTriggerProps({
      isOpen: true,
      panelId: panelProps.id,
      onToggle: () => {},
    });

    assert.equal(leftTrigger['aria-controls'], panelProps.id);
    assert.equal(rightTrigger['aria-controls'], panelProps.id);
  });
});
