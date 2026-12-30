import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  createHostClipboardPolicyController,
  type HostClipboardDocumentTarget,
  type HostClipboardTimerHandle,
  type HostClipboardWindowTarget,
  type HostClipboardSyncFetchResult,
  type HostClipboardSyncState,
  type HostClipboardSyncUpdateResult,
} from '../src/utils/hostClipboardSync.ts';

class FakeWindowTarget extends EventTarget implements HostClipboardWindowTarget {
  triggerFocus() {
    this.dispatchEvent(new Event('focus'));
  }
}

class FakeDocumentTarget extends EventTarget implements HostClipboardDocumentTarget {
  hidden = false;
  setHidden(nextHidden: boolean) {
    this.hidden = nextHidden;
    this.dispatchEvent(new Event('visibilitychange'));
  }
}

function createFakeTimers() {
  let nextId = 1;
  const timers = new Map<number, { cb: () => void; ms: number }>();
  const delays: number[] = [];

  return {
    delays,
    setTimeoutFn: (cb: () => void, ms: number): HostClipboardTimerHandle => {
      const id = nextId++;
      timers.set(id, { cb, ms });
      delays.push(ms);
      return id as unknown as HostClipboardTimerHandle;
    },
    clearTimeoutFn: (handle: HostClipboardTimerHandle) => {
      timers.delete(handle as unknown as number);
    },
    pendingCount: () => timers.size,
    fireAll: () => {
      const entries = [...timers.entries()];
      timers.clear();
      for (const [, entry] of entries) {
        entry.cb();
      }
    },
  };
}

async function flushMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
}

describe('createHostClipboardPolicyController', () => {
  it('never fetches or mutates when isHost is false (guest peer guard)', async () => {
    const win = new FakeWindowTarget();
    const doc = new FakeDocumentTarget();
    const timers = createFakeTimers();
    let fetchCount = 0;
    let patchCount = 0;

    const controller = createHostClipboardPolicyController({
      isHost: false,
      getHeaders: () => ({}),
      fetchPolicy: async () => {
        fetchCount += 1;
        return { ok: true, policy: { paused: true, excludePasswords: false } };
      },
      patchPolicy: async () => {
        patchCount += 1;
        return { ok: true, policy: { paused: true, excludePasswords: true } };
      },
      windowTarget: win,
      documentTarget: doc,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    });

    const detach = controller.attachFocusListeners();
    win.triggerFocus();
    doc.setHidden(false);
    timers.fireAll();
    const revalRes = await controller.revalidate({ force: true });
    const patchRes = await controller.updatePolicy({ paused: true });

    assert.equal(fetchCount, 0);
    assert.equal(patchCount, 0);
    assert.equal(revalRes, null);
    assert.equal(patchRes.ok, false);

    detach();
    controller.dispose();
  });

  it('debounces rapid focus and visibility switches and reconciles tray changes within one focus event', async () => {
    const win = new FakeWindowTarget();
    const doc = new FakeDocumentTarget();
    const timers = createFakeTimers();
    let clock = 5000;
    let serverPolicy: HostClipboardSyncState = { paused: false, excludePasswords: true };
    let fetchCount = 0;

    const controller = createHostClipboardPolicyController({
      isHost: true,
      initialPolicy: { paused: false, excludePasswords: true },
      getHeaders: () => ({ 'x-airbridge-host-token': 'tok' }),
      fetchPolicy: async () => {
        fetchCount += 1;
        return { ok: true, policy: { ...serverPolicy } };
      },
      focusDebounceMs: 200,
      focusCooldownMs: 1500,
      now: () => clock,
      windowTarget: win,
      documentTarget: doc,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    });

    const detach = controller.attachFocusListeners();

    // Simulate tray toggling paused=true while tab is blurred
    serverPolicy = { paused: true, excludePasswords: false };

    // Browser often fires visibilitychange + focus back-to-back on a single tab switch
    doc.setHidden(false);
    win.triggerFocus();
    win.triggerFocus();
    assert.equal(timers.pendingCount(), 1);
    assert.equal(fetchCount, 0);

    timers.fireAll();
    await flushMicrotasks();

    assert.equal(fetchCount, 1);
    assert.deepEqual(controller.getSnapshot().policy, {
      paused: true,
      excludePasswords: false,
    });

    // Rapid subsequent tab switches within cooldown (1500ms) should not spam GETs
    clock += 400;
    win.triggerFocus();
    doc.setHidden(false);
    timers.fireAll();
    await flushMicrotasks();
    assert.equal(fetchCount, 1);

    // After cooldown expires, a single focus event reconciles again
    clock += 1600;
    serverPolicy = { paused: false, excludePasswords: true };
    win.triggerFocus();
    timers.fireAll();
    await flushMicrotasks();

    assert.equal(fetchCount, 2);
    assert.deepEqual(controller.getSnapshot().policy, {
      paused: false,
      excludePasswords: true,
    });

    // Force revalidation (e.g. WebSocket reconnect or Host Settings open) bypasses cooldown
    serverPolicy = { paused: true, excludePasswords: true };
    await controller.revalidate({ force: true });
    assert.equal(fetchCount, 3);
    assert.deepEqual(controller.getSnapshot().policy, {
      paused: true,
      excludePasswords: true,
    });

    detach();
    controller.dispose();
  });

  it('applies optimistic updates, allows repeated toggles without locking stale state, and rolls back on failure', async () => {
    let serverPolicy: HostClipboardSyncState = { paused: false, excludePasswords: true };
    let failNext = false;

    const controller = createHostClipboardPolicyController({
      isHost: true,
      initialPolicy: serverPolicy,
      getHeaders: () => ({ 'x-airbridge-host-token': 'tok' }),
      patchPolicy: async (patch): Promise<HostClipboardSyncUpdateResult> => {
        if (failNext) {
          failNext = false;
          return { ok: false, error: 'Server rejected update' };
        }
        serverPolicy = {
          paused: typeof patch.paused === 'boolean' ? patch.paused : serverPolicy.paused,
          excludePasswords:
            typeof patch.excludePasswords === 'boolean'
              ? patch.excludePasswords
              : serverPolicy.excludePasswords,
        };
        return { ok: true, policy: { ...serverPolicy } };
      },
      fetchPolicy: async (): Promise<HostClipboardSyncFetchResult> => ({
        ok: true,
        policy: { ...serverPolicy },
      }),
    });

    // First click: pause
    const res1 = await controller.updatePolicy({ paused: true });
    assert.equal(res1.ok, true);
    assert.deepEqual(controller.getSnapshot().policy, {
      paused: true,
      excludePasswords: true,
    });

    // External tray change reflected by revalidation (must not be shadowed by an override!)
    serverPolicy = { paused: false, excludePasswords: false };
    await controller.revalidate({ force: true });
    assert.deepEqual(controller.getSnapshot().policy, {
      paused: false,
      excludePasswords: false,
    });

    // Failed toggle rolls back cleanly
    failNext = true;
    const res2 = await controller.updatePolicy({ excludePasswords: true });
    assert.equal(res2.ok, false);
    assert.deepEqual(controller.getSnapshot().policy, {
      paused: false,
      excludePasswords: false,
    });

    controller.dispose();
  });

  it('ignores stale in-flight GET responses if a newer mutation started while GET was pending', async () => {
    let resolveFetch!: (value: HostClipboardSyncFetchResult) => void;
    const fetchPromise = new Promise<HostClipboardSyncFetchResult>((resolve) => {
      resolveFetch = resolve;
    });

    const controller = createHostClipboardPolicyController({
      isHost: true,
      initialPolicy: { paused: false, excludePasswords: true },
      getHeaders: () => ({}),
      fetchPolicy: () => fetchPromise,
      patchPolicy: async (patch) => ({
        ok: true,
        policy: {
          paused: Boolean(patch.paused),
          excludePasswords: patch.excludePasswords !== false,
        },
      }),
    });

    const revalPromise = controller.revalidate({ force: true });
    await controller.updatePolicy({ paused: true });
    assert.deepEqual(controller.getSnapshot().policy, {
      paused: true,
      excludePasswords: true,
    });

    // Now the older GET resolves with stale paused: false
    resolveFetch({ ok: true, policy: { paused: false, excludePasswords: true } });
    await revalPromise;

    // Newer mutation state must be preserved
    assert.deepEqual(controller.getSnapshot().policy, {
      paused: true,
      excludePasswords: true,
    });

    controller.dispose();
  });

  it('does not overwrite in-flight optimistic updates on concurrent syncServerSeed and applies later WS toggles back to prior state', async () => {
    let resolvePatch!: (value: HostClipboardSyncUpdateResult) => void;
    const patchPromise = new Promise<HostClipboardSyncUpdateResult>((resolve) => {
      resolvePatch = resolve;
    });

    const controller = createHostClipboardPolicyController({
      isHost: true,
      initialPolicy: { paused: false, excludePasswords: true },
      getHeaders: () => ({ 'x-airbridge-host-token': 'tok' }),
      patchPolicy: () => patchPromise,
    });

    // Start optimistic pause from web UI
    const updatePromise = controller.updatePolicy({ paused: true });
    assert.equal(controller.getSnapshot().isUpdating, true);
    assert.deepEqual(controller.getSnapshot().policy, {
      paused: true,
      excludePasswords: true,
    });

    // Concurrent WS event arrives with stale/different values while PATCH is in flight: must be ignored
    controller.syncServerSeed({ paused: false, excludePasswords: false });
    assert.deepEqual(controller.getSnapshot().policy, {
      paused: true,
      excludePasswords: true,
    });

    // Finish PATCH
    resolvePatch({ ok: true, policy: { paused: true, excludePasswords: true } });
    await updatePromise;
    assert.equal(controller.getSnapshot().isUpdating, false);
    assert.deepEqual(controller.getSnapshot().policy, {
      paused: true,
      excludePasswords: true,
    });

    // Go tray now unpauses back to the initial { paused: false, excludePasswords: true } state via WS
    controller.syncServerSeed({ paused: false, excludePasswords: true });
    assert.deepEqual(controller.getSnapshot().policy, {
      paused: false,
      excludePasswords: true,
    });

    // Go tray toggles excludePasswords to false via WS
    controller.syncServerSeed({ paused: false, excludePasswords: false });
    assert.deepEqual(controller.getSnapshot().policy, {
      paused: false,
      excludePasswords: false,
    });

    controller.dispose();
  });
});
