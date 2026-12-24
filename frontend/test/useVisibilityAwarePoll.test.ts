import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  startVisibilityAwarePoll,
  type VisibilityAwarePollDocumentTarget,
  type VisibilityAwarePollTimerHandle,
} from '../src/hooks/useVisibilityAwarePoll.ts';

class FakeDocumentTarget extends EventTarget implements VisibilityAwarePollDocumentTarget {
  hidden: boolean;
  listenerCount = 0;

  constructor(hidden = false) {
    super();
    this.hidden = hidden;
  }

  override addEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    if (type === 'visibilitychange') {
      this.listenerCount += 1;
    }
    super.addEventListener(type, listener);
  }

  override removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    if (type === 'visibilitychange') {
      this.listenerCount -= 1;
    }
    super.removeEventListener(type, listener);
  }

  setHidden(nextHidden: boolean): void {
    this.hidden = nextHidden;
    this.dispatchEvent(new Event('visibilitychange'));
  }
}

interface FakeTimerScheduler {
  setTimeoutFn: (callback: () => void, ms: number) => VisibilityAwarePollTimerHandle;
  clearTimeoutFn: (id: VisibilityAwarePollTimerHandle) => void;
  pendingCount: () => number;
  delays: number[];
  fireNext: () => boolean;
}

function createFakeTimerScheduler(): FakeTimerScheduler {
  let nextId = 1;
  const timers = new Map<number, { callback: () => void; ms: number }>();
  const delays: number[] = [];

  return {
    delays,
    setTimeoutFn: (callback, ms) => {
      const id = nextId++;
      timers.set(id, { callback, ms });
      delays.push(ms);
      return id as unknown as VisibilityAwarePollTimerHandle;
    },
    clearTimeoutFn: (handle) => {
      timers.delete(handle as unknown as number);
    },
    pendingCount: () => timers.size,
    fireNext: () => {
      const firstEntry = timers.entries().next();
      if (firstEntry.done) return false;
      const [id, entry] = firstEntry.value;
      timers.delete(id);
      entry.callback();
      return true;
    },
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('startVisibilityAwarePoll', () => {
  it('waits one interval before the first poll instead of firing immediately on start', async () => {
    const doc = new FakeDocumentTarget(false);
    const scheduler = createFakeTimerScheduler();
    let pollCalls = 0;

    const controller = startVisibilityAwarePoll({
      intervalMs: 2000,
      documentTarget: doc,
      setTimeoutFn: scheduler.setTimeoutFn,
      clearTimeoutFn: scheduler.clearTimeoutFn,
      poll: async () => {
        pollCalls += 1;
        return false;
      },
    });

    assert.equal(pollCalls, 0);
    assert.equal(scheduler.pendingCount(), 1);
    assert.deepEqual(scheduler.delays, [2000]);

    assert.equal(scheduler.fireNext(), true);
    await flushMicrotasks();

    assert.equal(pollCalls, 1);
    assert.equal(scheduler.pendingCount(), 1);
    assert.deepEqual(scheduler.delays, [2000, 2000]);

    controller.dispose();
  });

  it('schedules polls sequentially without overlapping in-flight requests', async () => {
    const doc = new FakeDocumentTarget(false);
    const scheduler = createFakeTimerScheduler();
    const resolvers: Array<(value: boolean) => void> = [];
    let pollCalls = 0;

    const controller = startVisibilityAwarePoll({
      intervalMs: 1200,
      documentTarget: doc,
      setTimeoutFn: scheduler.setTimeoutFn,
      clearTimeoutFn: scheduler.clearTimeoutFn,
      poll: () => {
        pollCalls += 1;
        return new Promise<boolean>((resolve) => {
          resolvers.push(resolve);
        });
      },
    });

    assert.equal(scheduler.fireNext(), true);
    assert.equal(pollCalls, 1);
    // While poll 1 is still in flight, no timer should be scheduled
    assert.equal(scheduler.pendingCount(), 0);

    // Visibility change while in-flight should not start a duplicate poll
    doc.setHidden(false);
    assert.equal(pollCalls, 1);

    // Resolving poll 1 schedules poll 2
    resolvers.shift()?.(false);
    await flushMicrotasks();
    assert.equal(scheduler.pendingCount(), 1);

    assert.equal(scheduler.fireNext(), true);
    assert.equal(pollCalls, 2);
    assert.equal(scheduler.pendingCount(), 0);

    controller.dispose();
  });

  it('stops scheduling permanently when poll resolves to true', async () => {
    const doc = new FakeDocumentTarget(false);
    const scheduler = createFakeTimerScheduler();
    let pollCalls = 0;

    const controller = startVisibilityAwarePoll({
      intervalMs: 1200,
      documentTarget: doc,
      setTimeoutFn: scheduler.setTimeoutFn,
      clearTimeoutFn: scheduler.clearTimeoutFn,
      poll: async () => {
        pollCalls += 1;
        return pollCalls === 2;
      },
    });

    assert.equal(scheduler.fireNext(), true);
    await flushMicrotasks();
    assert.equal(pollCalls, 1);
    assert.equal(scheduler.pendingCount(), 1);

    assert.equal(scheduler.fireNext(), true);
    await flushMicrotasks();
    assert.equal(pollCalls, 2);
    assert.equal(scheduler.pendingCount(), 0);

    // Subsequent visibility changes must not restart polling once resolved
    doc.setHidden(true);
    doc.setHidden(false);
    await flushMicrotasks();
    assert.equal(pollCalls, 2);
    assert.equal(scheduler.pendingCount(), 0);

    controller.dispose();
  });

  it('recovers from transient poll errors and continues scheduling', async () => {
    const doc = new FakeDocumentTarget(false);
    const scheduler = createFakeTimerScheduler();
    let pollCalls = 0;

    const controller = startVisibilityAwarePoll({
      intervalMs: 2000,
      documentTarget: doc,
      setTimeoutFn: scheduler.setTimeoutFn,
      clearTimeoutFn: scheduler.clearTimeoutFn,
      poll: async () => {
        pollCalls += 1;
        if (pollCalls === 1) {
          throw new Error('transient network failure');
        }
        return false;
      },
    });

    assert.equal(scheduler.fireNext(), true);
    await flushMicrotasks();
    assert.equal(pollCalls, 1);
    assert.equal(scheduler.pendingCount(), 1);

    assert.equal(scheduler.fireNext(), true);
    await flushMicrotasks();
    assert.equal(pollCalls, 2);
    assert.equal(scheduler.pendingCount(), 1);

    controller.dispose();
  });

  it('pauses polling while hidden and immediately resumes when tab becomes visible', async () => {
    const doc = new FakeDocumentTarget(false);
    const scheduler = createFakeTimerScheduler();
    let pollCalls = 0;

    const controller = startVisibilityAwarePoll({
      intervalMs: 1200,
      documentTarget: doc,
      setTimeoutFn: scheduler.setTimeoutFn,
      clearTimeoutFn: scheduler.clearTimeoutFn,
      poll: async () => {
        pollCalls += 1;
        return false;
      },
    });

    assert.equal(scheduler.pendingCount(), 1);

    // Hiding the document clears the pending timer
    doc.setHidden(true);
    assert.equal(scheduler.pendingCount(), 0);
    assert.equal(pollCalls, 0);

    // Returning to visible triggers an immediate poll and reschedules after completion
    doc.setHidden(false);
    assert.equal(pollCalls, 1);
    await flushMicrotasks();
    assert.equal(scheduler.pendingCount(), 1);

    controller.dispose();
  });

  it('does not schedule while initially hidden and polls once visible', async () => {
    const doc = new FakeDocumentTarget(true);
    const scheduler = createFakeTimerScheduler();
    let pollCalls = 0;

    const controller = startVisibilityAwarePoll({
      intervalMs: 2000,
      documentTarget: doc,
      setTimeoutFn: scheduler.setTimeoutFn,
      clearTimeoutFn: scheduler.clearTimeoutFn,
      poll: async () => {
        pollCalls += 1;
        return false;
      },
    });

    assert.equal(scheduler.pendingCount(), 0);
    assert.equal(pollCalls, 0);

    doc.setHidden(false);
    assert.equal(pollCalls, 1);
    await flushMicrotasks();
    assert.equal(scheduler.pendingCount(), 1);

    controller.dispose();
  });

  it('aborts in-flight poll, clears pending timer, and removes listener on dispose', async () => {
    const doc = new FakeDocumentTarget(false);
    const scheduler = createFakeTimerScheduler();
    const signals: AbortSignal[] = [];
    const resolvers: Array<(value: boolean) => void> = [];

    const controller = startVisibilityAwarePoll({
      intervalMs: 1200,
      documentTarget: doc,
      setTimeoutFn: scheduler.setTimeoutFn,
      clearTimeoutFn: scheduler.clearTimeoutFn,
      poll: (signal) => {
        signals.push(signal);
        return new Promise<boolean>((resolve) => {
          resolvers.push(resolve);
        });
      },
    });

    assert.equal(doc.listenerCount, 1);
    assert.equal(scheduler.fireNext(), true);
    assert.equal(signals.length, 1);
    assert.equal(signals[0].aborted, false);

    controller.dispose();

    assert.equal(signals[0].aborted, true);
    assert.equal(doc.listenerCount, 0);
    assert.equal(scheduler.pendingCount(), 0);

    // Late resolution after dispose must not reschedule
    resolvers.shift()?.(false);
    await flushMicrotasks();
    assert.equal(scheduler.pendingCount(), 0);

    // Visibility changes after dispose must have no effect
    doc.setHidden(true);
    doc.setHidden(false);
    assert.equal(signals.length, 1);
    assert.equal(scheduler.pendingCount(), 0);
  });
});
