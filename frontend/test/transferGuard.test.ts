import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  getActiveTransferCount,
  getWakeLockStatus,
  subscribeActiveTransferCount,
  subscribeWakeLockStatus,
  withTransferGuard,
} from '../src/utils/transferGuard.ts';

type Listener = (event: any) => void;

interface MockSentinel {
  released: boolean;
  releaseCalls: number;
  release: () => Promise<void>;
  addEventListener: (type: string, listener: Listener) => void;
  triggerExternalRelease: () => void;
}

function createMockSentinel(): MockSentinel {
  const listeners = new Map<string, Set<Listener>>();
  const sentinel: MockSentinel = {
    released: false,
    releaseCalls: 0,
    release: async () => {
      sentinel.releaseCalls += 1;
      if (!sentinel.released) {
        sentinel.released = true;
        for (const fn of listeners.get('release') ?? []) {
          fn({});
        }
      }
    },
    addEventListener: (type: string, listener: Listener) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(listener);
    },
    triggerExternalRelease: () => {
      sentinel.released = true;
      for (const fn of listeners.get('release') ?? []) {
        fn({});
      }
    },
  };
  return sentinel;
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('transferGuard', () => {
  let windowListeners: Map<string, Set<Listener>>;
  let documentListeners: Map<string, Set<Listener>>;
  let visibilityState: 'visible' | 'hidden';
  let wakeLockRequests: Array<{ type: string; sentinel: MockSentinel }>;
  let wakeLockBehavior: ((type: string) => Promise<MockSentinel>) | null;

  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  function setMockNavigator(nav: unknown) {
    Object.defineProperty(globalThis, 'navigator', {
      value: nav,
      configurable: true,
      writable: true,
    });
  }

  function dispatchBeforeUnload() {
    let defaultPrevented = false;
    const event = {
      returnValue: undefined as unknown,
      preventDefault() {
        defaultPrevented = true;
      },
    };
    for (const fn of windowListeners.get('beforeunload') ?? []) {
      fn(event);
    }
    return { defaultPrevented, returnValue: event.returnValue };
  }

  function dispatchVisibilityChange(nextState: 'visible' | 'hidden') {
    visibilityState = nextState;
    for (const fn of documentListeners.get('visibilitychange') ?? []) {
      fn({});
    }
  }

  beforeEach(() => {
    windowListeners = new Map();
    documentListeners = new Map();
    visibilityState = 'visible';
    wakeLockRequests = [];
    wakeLockBehavior = async (type: string) => {
      const sentinel = createMockSentinel();
      wakeLockRequests.push({ type, sentinel });
      return sentinel;
    };

    (globalThis as any).window = {
      addEventListener(type: string, listener: Listener) {
        if (!windowListeners.has(type)) windowListeners.set(type, new Set());
        windowListeners.get(type)!.add(listener);
      },
      removeEventListener(type: string, listener: Listener) {
        windowListeners.get(type)?.delete(listener);
      },
    };

    (globalThis as any).document = {
      get visibilityState() {
        return visibilityState;
      },
      addEventListener(type: string, listener: Listener) {
        if (!documentListeners.has(type)) documentListeners.set(type, new Set());
        documentListeners.get(type)!.add(listener);
      },
      removeEventListener(type: string, listener: Listener) {
        documentListeners.get(type)?.delete(listener);
      },
    };

    setMockNavigator({
      wakeLock: {
        request: (type: string) => {
          if (!wakeLockBehavior) {
            return Promise.reject(new Error('No wake lock behavior configured'));
          }
          return wakeLockBehavior(type);
        },
      },
    });
  });

  afterEach(() => {
    assert.equal(getActiveTransferCount(), 0);
    (globalThis as any).window = originalWindow;
    (globalThis as any).document = originalDocument;
    if (originalNavigator) {
      Object.defineProperty(globalThis, 'navigator', originalNavigator);
    }
  });

  it('registers beforeunload and acquires wake lock during transfer, then cleans up on completion', async () => {
    const task = createDeferred<string>();

    const resultPromise = withTransferGuard(() => task.promise);

    assert.equal(getActiveTransferCount(), 1);
    assert.equal(windowListeners.get('beforeunload')?.size, 1);
    assert.equal(documentListeners.get('visibilitychange')?.size, 1);

    const unloadEvent = dispatchBeforeUnload();
    assert.equal(unloadEvent.defaultPrevented, true);
    assert.equal(unloadEvent.returnValue, '');

    await Promise.resolve();
    assert.equal(wakeLockRequests.length, 1);
    assert.equal(wakeLockRequests[0].type, 'screen');
    assert.equal(wakeLockRequests[0].sentinel.released, false);

    task.resolve('done');
    const result = await resultPromise;
    assert.equal(result, 'done');

    assert.equal(getActiveTransferCount(), 0);
    assert.equal(windowListeners.get('beforeunload')?.size, 0);
    assert.equal(documentListeners.get('visibilitychange')?.size, 0);
    assert.equal(wakeLockRequests[0].sentinel.released, true);
    assert.equal(wakeLockRequests[0].sentinel.releaseCalls, 1);
  });

  it('keeps guard active across overlapping upload and download until all transfers finish', async () => {
    const upload = createDeferred<void>();
    const download = createDeferred<void>();

    const uploadPromise = withTransferGuard(() => upload.promise);
    const downloadPromise = withTransferGuard(() => download.promise);

    assert.equal(getActiveTransferCount(), 2);
    assert.equal(windowListeners.get('beforeunload')?.size, 1);
    assert.equal(documentListeners.get('visibilitychange')?.size, 1);

    await Promise.resolve();
    assert.equal(wakeLockRequests.length, 1);

    // Finish first transfer: guard must stay active
    upload.resolve();
    await uploadPromise;

    assert.equal(getActiveTransferCount(), 1);
    assert.equal(windowListeners.get('beforeunload')?.size, 1);
    assert.equal(documentListeners.get('visibilitychange')?.size, 1);
    assert.equal(wakeLockRequests[0].sentinel.released, false);

    const unloadEvent = dispatchBeforeUnload();
    assert.equal(unloadEvent.defaultPrevented, true);
    assert.equal(unloadEvent.returnValue, '');

    // Finish second transfer: guard must now release
    download.resolve();
    await downloadPromise;

    assert.equal(getActiveTransferCount(), 0);
    assert.equal(windowListeners.get('beforeunload')?.size, 0);
    assert.equal(documentListeners.get('visibilitychange')?.size, 0);
    assert.equal(wakeLockRequests[0].sentinel.released, true);
  });

  it('releases wake lock and removes listeners when transfer throws an error or AbortError', async () => {
    const abortErr = new Error('User cancelled save picker');
    abortErr.name = 'AbortError';

    await assert.rejects(
      () =>
        withTransferGuard(async () => {
          await Promise.resolve();
          throw abortErr;
        }),
      (err: any) => err?.name === 'AbortError'
    );

    assert.equal(getActiveTransferCount(), 0);
    assert.equal(windowListeners.get('beforeunload')?.size, 0);
    assert.equal(documentListeners.get('visibilitychange')?.size, 0);
    assert.equal(wakeLockRequests.length, 1);
    assert.equal(wakeLockRequests[0].sentinel.released, true);
  });

  it('re-acquires wake lock on visibilitychange when tab returns to visible during active transfer', async () => {
    const task = createDeferred<void>();
    const guardPromise = withTransferGuard(() => task.promise);

    await Promise.resolve();
    assert.equal(wakeLockRequests.length, 1);

    // Simulate browser releasing wake lock when tab goes hidden
    dispatchVisibilityChange('hidden');
    wakeLockRequests[0].sentinel.triggerExternalRelease();
    assert.equal(wakeLockRequests.length, 1);

    // Return tab to visible: wake lock should be re-acquired
    dispatchVisibilityChange('visible');
    await Promise.resolve();
    assert.equal(wakeLockRequests.length, 2);
    assert.equal(wakeLockRequests[1].sentinel.released, false);

    task.resolve();
    await guardPromise;

    assert.equal(wakeLockRequests[1].sentinel.released, true);
  });

  it('releases sentinel immediately if transfer completes before wakeLock.request resolves', async () => {
    const wakeLockDeferred = createDeferred<MockSentinel>();
    const lateSentinel = createMockSentinel();
    wakeLockBehavior = () => wakeLockDeferred.promise;

    await withTransferGuard(async () => 'fast');
    assert.equal(getActiveTransferCount(), 0);

    wakeLockDeferred.resolve(lateSentinel);
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(lateSentinel.released, true);
    assert.equal(lateSentinel.releaseCalls, 1);
  });

  it('gracefully falls back when navigator.wakeLock is absent (e.g. plain HTTP LAN)', async () => {
    setMockNavigator({});

    const result = await withTransferGuard(async () => {
      assert.equal(getActiveTransferCount(), 1);
      assert.equal(windowListeners.get('beforeunload')?.size, 1);
      return 'ok-no-wakelock';
    });

    assert.equal(result, 'ok-no-wakelock');
    assert.equal(getActiveTransferCount(), 0);
    assert.equal(windowListeners.get('beforeunload')?.size, 0);
  });

  it('gracefully falls back when navigator.wakeLock.request rejects', async () => {
    wakeLockBehavior = () => Promise.reject(new Error('NotAllowedError'));

    const result = await withTransferGuard(async () => {
      await Promise.resolve();
      assert.equal(getActiveTransferCount(), 1);
      assert.equal(windowListeners.get('beforeunload')?.size, 1);
      return 'ok-after-reject';
    });

    assert.equal(result, 'ok-after-reject');
    assert.equal(getActiveTransferCount(), 0);
    assert.equal(windowListeners.get('beforeunload')?.size, 0);
  });

  it('notifies subscribeActiveTransferCount listeners on transfer start and finish', async () => {
    const observedCounts: number[] = [];
    const unsubscribe = subscribeActiveTransferCount(() => {
      observedCounts.push(getActiveTransferCount());
    });

    const first = createDeferred<void>();
    const second = createDeferred<void>();

    const p1 = withTransferGuard(() => first.promise);
    const p2 = withTransferGuard(() => second.promise);
    first.resolve();
    await p1;
    second.resolve();
    await p2;

    unsubscribe();

    await withTransferGuard(async () => {});

    assert.deepEqual(observedCounts, [1, 2, 1, 0]);
  });

  it('tracks wake lock status transitions across active, release, re-acquire, and end', async () => {
    const statuses: string[] = [];
    const unsubscribe = subscribeWakeLockStatus(() => {
      statuses.push(getWakeLockStatus());
    });

    assert.equal(getWakeLockStatus(), 'inactive');
    const task = createDeferred<void>();
    const guardPromise = withTransferGuard(() => task.promise);

    await Promise.resolve();
    assert.equal(getWakeLockStatus(), 'active');

    wakeLockRequests[0].sentinel.triggerExternalRelease();
    assert.equal(getWakeLockStatus(), 'inactive');

    dispatchVisibilityChange('visible');
    await Promise.resolve();
    assert.equal(getWakeLockStatus(), 'active');

    task.resolve();
    await guardPromise;
    unsubscribe();

    assert.equal(getWakeLockStatus(), 'inactive');
    assert.deepEqual(statuses, ['pending', 'active', 'inactive', 'pending', 'active', 'inactive']);
  });

  it('reports wake lock status unavailable when API is absent or rejected', async () => {
    setMockNavigator({});
    await withTransferGuard(async () => {
      assert.equal(getWakeLockStatus(), 'unavailable');
    });
    assert.equal(getWakeLockStatus(), 'inactive');

    setMockNavigator({
      wakeLock: {
        request: () => Promise.reject(new Error('NotAllowedError')),
      },
    });
    await withTransferGuard(async () => {
      await Promise.resolve();
      assert.equal(getWakeLockStatus(), 'unavailable');
    });
    assert.equal(getWakeLockStatus(), 'inactive');
  });
});
