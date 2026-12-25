import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createFocusTransitionScheduler } from '../src/hooks/useFocusTransition.ts';

interface MockTarget extends HTMLElement {
  id: string;
  focusCount: number;
}

function createMockTarget(
  id: string,
  opts: { isConnected?: boolean; disabled?: boolean; inert?: boolean } = {}
): MockTarget {
  const target = {
    id,
    focusCount: 0,
    isConnected: opts.isConnected ?? true,
    hasAttribute: (name: string) => name === 'disabled' && Boolean(opts.disabled),
    getAttribute: () => null,
    setAttribute: () => {},
    matches: (sel: string) => sel === ':disabled' && Boolean(opts.disabled),
    closest: (sel: string) => (sel === '[inert]' && opts.inert ? ({} as Element) : null),
    getClientRects: () => ({ length: 1 }) as DOMRectList,
    focus: () => {
      target.focusCount += 1;
    },
  };
  return target as unknown as MockTarget;
}

function createFakeFrameAdapter() {
  let nextId = 1;
  const callbacks = new Map<number, FrameRequestCallback>();
  const canceled: number[] = [];

  return {
    adapter: {
      requestFrame: (cb: FrameRequestCallback) => {
        const id = nextId++;
        callbacks.set(id, cb);
        return id;
      },
      cancelFrame: (id: number) => {
        canceled.push(id);
        callbacks.delete(id);
      },
    },
    flushAll: () => {
      const entries = Array.from(callbacks.entries());
      callbacks.clear();
      for (const [, cb] of entries) {
        cb(16);
      }
    },
    get pendingCount() {
      return callbacks.size;
    },
    canceled,
  };
}

describe('useFocusTransition scheduler', () => {
  it('defers focus until animation frame and cancels previous pending frame', () => {
    const frames = createFakeFrameAdapter();
    const scheduler = createFocusTransitionScheduler(frames.adapter);
    const first = createMockTarget('first');
    const second = createMockTarget('second');

    scheduler.scheduleFocus(() => first);
    assert.equal(first.focusCount, 0);
    assert.equal(frames.pendingCount, 1);

    scheduler.scheduleFocus(() => second);
    assert.equal(frames.canceled.length, 1);
    assert.equal(frames.pendingCount, 1);

    frames.flushAll();
    assert.equal(first.focusCount, 0);
    assert.equal(second.focusCount, 1);
  });

  it('cancels pending frame on cleanup so unmounted components never focus', () => {
    const frames = createFakeFrameAdapter();
    const scheduler = createFocusTransitionScheduler(frames.adapter);
    const target = createMockTarget('target');

    scheduler.scheduleFocus(() => target);
    scheduler.cancel();
    assert.equal(frames.pendingCount, 0);

    frames.flushAll();
    assert.equal(target.focusCount, 0);
  });

  it('falls back when primary target is disconnected, disabled, or inert', () => {
    const frames = createFakeFrameAdapter();
    const scheduler = createFocusTransitionScheduler(frames.adapter);
    const detached = createMockTarget('detached', { isConnected: false });
    const disabled = createMockTarget('disabled', { disabled: true });
    const inert = createMockTarget('inert', { inert: true });
    const fallback = createMockTarget('fallback');

    scheduler.scheduleFocus(() => detached, { fallback: () => fallback });
    frames.flushAll();
    assert.equal(detached.focusCount, 0);
    assert.equal(fallback.focusCount, 1);

    scheduler.scheduleFocus(() => disabled, { fallback: () => fallback });
    frames.flushAll();
    assert.equal(disabled.focusCount, 0);
    assert.equal(fallback.focusCount, 2);

    scheduler.scheduleFocus(() => inert, { fallback: () => fallback });
    frames.flushAll();
    assert.equal(inert.focusCount, 0);
    assert.equal(fallback.focusCount, 3);
  });

  it('schedules list-removal focus to next sibling, previous sibling, or fallback', () => {
    const frames = createFakeFrameAdapter();
    const scheduler = createFocusTransitionScheduler(frames.adapter);
    const chip1 = createMockTarget('chip-1');
    const chip2 = createMockTarget('chip-2');
    const input = createMockTarget('pattern-input');

    const live = new Map<string, HTMLElement>([['chip-2', chip2]]);
    scheduler.scheduleListRemovalFocus({
      orderedKeys: ['chip-1', 'chip-2'],
      removedKey: 'chip-1',
      getElement: (key) => live.get(key),
      fallback: () => input,
    });
    frames.flushAll();
    assert.equal(chip2.focusCount, 1);
    assert.equal(input.focusCount, 0);

    live.clear();
    live.set('chip-1', chip1);
    scheduler.scheduleListRemovalFocus({
      orderedKeys: ['chip-1', 'chip-2'],
      removedKey: 'chip-2',
      getElement: (key) => live.get(key),
      fallback: () => input,
    });
    frames.flushAll();
    assert.equal(chip1.focusCount, 1);

    live.clear();
    scheduler.scheduleListRemovalFocus({
      orderedKeys: ['chip-1'],
      removedKey: 'chip-1',
      getElement: (key) => live.get(key),
      fallback: () => input,
    });
    frames.flushAll();
    assert.equal(input.focusCount, 1);
  });
});
