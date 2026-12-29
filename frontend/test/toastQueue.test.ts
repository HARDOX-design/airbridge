import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  createEmptyToastQueue,
  dismissToastEntry,
  getActiveStandardToastEntry,
  getNextToastTimeoutMs,
  getNextUndoWarningTimeoutMs,
  isActiveUndoExpiringSoon,
  markExpiringUndoToasts,
  pauseStandardToast,
  pauseUndoToasts,
  pruneExpiredToasts,
  pushToastEntry,
  resumeStandardToast,
  resumeUndoToasts,
  setUndoToastsPinned,
  type QueuedToastEntry,
  type ToastQueueState,
} from '../src/utils/toastQueue.ts';

function makeEntry(
  id: number,
  message: string,
  expiresAt: number,
  isUndoable: boolean,
  type: 'info' | 'success' | 'error' | 'warning' = 'info'
): QueuedToastEntry {
  return {
    id,
    expiresAt,
    isUndoable,
    toast: {
      id,
      message,
      type,
      ...(isUndoable ? { actionLabel: 'Undo', onAction: () => {} } : {}),
    },
  };
}

describe('toastQueue two-lane behavior', () => {
  it('stacks rapid consecutive undoable toasts in the undo lane without dropping earlier actions', () => {
    const t0 = 10_000;
    let queue: ToastQueueState = createEmptyToastQueue();

    queue = pushToastEntry(queue, makeEntry(1, 'Removed Device A', t0 + 5000, true), t0);
    assert.deepEqual(
      queue.undo.map((e) => e.id),
      [1]
    );
    assert.equal(getActiveStandardToastEntry(queue), null);

    queue = pushToastEntry(queue, makeEntry(2, 'Removed Device B', t0 + 6000, true), t0 + 1000);
    assert.equal(queue.undo.length, 2);
    assert.equal(queue.undo.at(-1)?.id, 2);
    assert.equal(getActiveStandardToastEntry(queue), null);

    // Dismissing/undoing Device B surfaces Device A while still within its 5s window
    queue = dismissToastEntry(queue, 2, t0 + 1500);
    assert.deepEqual(
      queue.undo.map((e) => e.id),
      [1]
    );
    assert.equal(getNextToastTimeoutMs(queue, t0 + 1500), 3500);
  });

  it('does not displace the active undoable toast when non-undoable info toasts arrive', () => {
    const t0 = 20_000;
    let queue: ToastQueueState = createEmptyToastQueue();

    queue = pushToastEntry(
      queue,
      makeEntry(1, 'Removed iPad Pro from saved favorites', t0 + 5000, true),
      t0
    );
    queue = pushToastEntry(queue, makeEntry(2, 'Copied to clipboard', t0 + 5500, false), t0 + 1000);

    // Standard lane shows the info toast, while the undo lane still exposes the active undo entry
    assert.equal(getActiveStandardToastEntry(queue)?.id, 2);
    assert.deepEqual(
      queue.undo.map((e) => e.id),
      [1]
    );

    // Another non-undoable toast replaces only the standard lane
    queue = pushToastEntry(queue, makeEntry(3, 'Synced clipboard', t0 + 6000, false), t0 + 1500);
    assert.equal(getActiveStandardToastEntry(queue)?.id, 3);
    assert.deepEqual(
      queue.undo.map((e) => e.id),
      [1]
    );

    // Dismissing the undo toast leaves the standard toast intact
    queue = dismissToastEntry(queue, 1, t0 + 2000);
    assert.equal(queue.undo.length, 0);
    assert.equal(getActiveStandardToastEntry(queue)?.id, 3);
    assert.equal(getNextToastTimeoutMs(queue, t0 + 2000), 4000);
  });

  it('prunes expired entries independently across both lanes and computes earliest timeout', () => {
    const t0 = 30_000;
    let queue: ToastQueueState = {
      standard: makeEntry(10, 'Peer connected', t0 + 4500, false),
      undo: [
        makeEntry(1, 'Removed Device A', t0 + 5000, true),
        makeEntry(2, 'Removed Device B', t0 + 6000, true),
      ],
    };

    assert.equal(getNextToastTimeoutMs(queue, t0 + 2000), 2500);

    // Standard toast expires first at t0 + 4500; undo lane remains untouched
    queue = pruneExpiredToasts(queue, t0 + 4500);
    assert.equal(getActiveStandardToastEntry(queue), null);
    assert.deepEqual(
      queue.undo.map((e) => e.id),
      [1, 2]
    );
    assert.equal(getNextToastTimeoutMs(queue, t0 + 4500), 500);

    // Device A expires at t0 + 5000; Device B remains active
    queue = pruneExpiredToasts(queue, t0 + 5000);
    assert.deepEqual(
      queue.undo.map((e) => e.id),
      [2]
    );

    // Device B expires at t0 + 6000; both lanes empty
    queue = pruneExpiredToasts(queue, t0 + 6000);
    assert.equal(queue.undo.length, 0);
    assert.equal(getActiveStandardToastEntry(queue), null);
    assert.equal(getNextToastTimeoutMs(queue, t0 + 6000), null);
  });

  it('pauses, resumes, pins, and emits pre-expiry warnings for undo toasts without affecting standard toasts', () => {
    const t0 = 50_000;
    let queue: ToastQueueState = createEmptyToastQueue();

    queue = pushToastEntry(queue, makeEntry(1, 'Removed iPad Air', t0 + 5000, true), t0);
    queue = pushToastEntry(queue, makeEntry(2, 'Peer connected', t0 + 4500, false), t0);

    // Warning fires 2000ms before expiry (at t0 + 3000)
    assert.equal(getNextUndoWarningTimeoutMs(queue, t0), 3000);
    assert.equal(isActiveUndoExpiringSoon(queue, t0 + 2000), false);

    // Pause undo at t0 + 1500 (3500ms remaining)
    queue = pauseUndoToasts(queue, t0 + 1500);
    assert.equal(queue.undo[0].paused, true);
    assert.equal(queue.undo[0].remainingMs, 3500);
    // Standard toast still expires at t0 + 4500; undo toast does not expire while paused
    assert.equal(getNextToastTimeoutMs(queue, t0 + 1500), 3000);
    assert.equal(getNextUndoWarningTimeoutMs(queue, t0 + 1500), null);

    queue = pruneExpiredToasts(queue, t0 + 10_000);
    assert.equal(getActiveStandardToastEntry(queue), null);
    assert.equal(queue.undo.at(-1)?.id, 1);

    // Pin while paused, then resume -> stays pinned and does not expire
    queue = setUndoToastsPinned(queue, true, t0 + 10_000);
    queue = resumeUndoToasts(queue, t0 + 10_500);
    assert.equal(queue.undo[0].paused, false);
    assert.equal(queue.undo[0].pinned, true);
    assert.equal(getNextToastTimeoutMs(queue, t0 + 10_500), null);
    queue = pruneExpiredToasts(queue, t0 + 50_000);
    assert.equal(queue.undo.at(-1)?.id, 1);

    // Unpin at t0 + 50_000 -> resumes with 3500ms remaining (expires at t0 + 53_500)
    queue = setUndoToastsPinned(queue, false, t0 + 50_000);
    assert.equal(queue.undo[0].pinned, false);
    assert.equal(getNextToastTimeoutMs(queue, t0 + 50_000), 3500);
    assert.equal(getNextUndoWarningTimeoutMs(queue, t0 + 50_000), 1500);

    // Enter warning window at t0 + 51_500 (2000ms remaining)
    assert.equal(isActiveUndoExpiringSoon(queue, t0 + 51_500), true);
    const marked = markExpiringUndoToasts(queue, t0 + 51_500);
    assert.equal(marked.newlyExpiring.length, 1);
    assert.equal(marked.newlyExpiring[0].id, 1);
    assert.equal(getNextUndoWarningTimeoutMs(marked.state, t0 + 51_500), null);

    // Expires at t0 + 53_500
    queue = pruneExpiredToasts(marked.state, t0 + 53_500);
    assert.equal(queue.undo.length, 0);
  });

  it('pauses and resumes standard toasts on hover/focus without expiring while paused', () => {
    const t0 = 60_000;
    let queue: ToastQueueState = createEmptyToastQueue();

    queue = pushToastEntry(
      queue,
      makeEntry(1, 'Use Download on HTTP or open HTTPS to copy images', t0 + 4500, false, 'warning'),
      t0
    );
    assert.equal(getNextToastTimeoutMs(queue, t0), 4500);

    // Pause at t0 + 1500 (3000ms remaining)
    queue = pauseStandardToast(queue, t0 + 1500);
    assert.equal(queue.standard?.paused, true);
    assert.equal(queue.standard?.remainingMs, 3000);
    assert.equal(getNextToastTimeoutMs(queue, t0 + 1500), null);

    // Does not expire while paused even well past original expiresAt
    queue = pruneExpiredToasts(queue, t0 + 20_000);
    assert.equal(getActiveStandardToastEntry(queue)?.id, 1);

    // Resume at t0 + 20_000 -> expires at t0 + 23_000
    queue = resumeStandardToast(queue, t0 + 20_000);
    assert.equal(queue.standard?.paused, false);
    assert.equal(getNextToastTimeoutMs(queue, t0 + 20_000), 3000);

    queue = pruneExpiredToasts(queue, t0 + 23_000);
    assert.equal(getActiveStandardToastEntry(queue), null);
  });

  it('queues rapid standard toasts behind active warning/error toasts and promotes on dismiss or expiry', () => {
    const t0 = 70_000;
    let queue: ToastQueueState = createEmptyToastQueue();

    queue = pushToastEntry(
      queue,
      makeEntry(1, 'Failed to copy image', t0 + 4500, false, 'error'),
      t0
    );
    queue = pushToastEntry(
      queue,
      makeEntry(2, 'Peer connected: Pixel 9 Pro', t0 + 5000, false, 'info'),
      t0 + 500
    );
    queue = pushToastEntry(
      queue,
      makeEntry(3, 'Desktop alerts blocked', t0 + 5500, false, 'warning'),
      t0 + 1000
    );

    // Error stays visible; subsequent toasts are queued rather than overwriting it
    assert.equal(getActiveStandardToastEntry(queue)?.id, 1);
    assert.deepEqual(
      (queue.standardQueue ?? []).map((e) => e.id),
      [2, 3]
    );

    // Dismissing error promotes toast #2 with a fresh duration
    queue = dismissToastEntry(queue, 1, t0 + 1200);
    assert.equal(getActiveStandardToastEntry(queue)?.id, 2);
    assert.equal(getNextToastTimeoutMs(queue, t0 + 1200), 4500);

    // Expiring toast #2 promotes toast #3 with a fresh duration
    queue = pruneExpiredToasts(queue, t0 + 5700);
    assert.equal(getActiveStandardToastEntry(queue)?.id, 3);
    assert.equal(getNextToastTimeoutMs(queue, t0 + 5700), 4500);

    // Expiring toast #3 empties the lane
    queue = pruneExpiredToasts(queue, t0 + 10_200);
    assert.equal(getActiveStandardToastEntry(queue), null);
    assert.equal(getNextToastTimeoutMs(queue, t0 + 10_200), null);
  });

  it('treats standard toasts with interactive actions as priority so info toasts queue behind them', () => {
    const t0 = 90_000;
    let queue: ToastQueueState = createEmptyToastQueue();

    queue = pushToastEntry(
      queue,
      {
        id: 10,
        toast: {
          id: 10,
          message: 'Pixel 9 sent a link',
          detail: 'example.com/article',
          type: 'info',
          actions: [{ label: 'Open Link', onClick: () => {}, variant: 'primary' }],
        },
        expiresAt: t0 + 15_000,
        durationMs: 15_000,
        remainingMs: 15_000,
        isUndoable: false,
      },
      t0
    );

    queue = pushToastEntry(
      queue,
      makeEntry(11, 'Peer connected: iPad', t0 + 5000, false, 'info'),
      t0 + 500
    );

    assert.equal(getActiveStandardToastEntry(queue)?.id, 10);
    assert.deepEqual(
      (queue.standardQueue ?? []).map((e) => e.id),
      [11]
    );
  });
});
