import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  AUTO_CLEAR_COMPLETED_DELAY_MS,
  createAutoClearTimerController,
  isAutoClearEligible,
} from '../src/utils/autoClearTransfers.ts';

describe('autoClearTransfers', () => {
  it('auto-clears only completed transfers after 3 seconds while preserving failed, paused, and active jobs', () => {
    const dismissed: string[] = [];
    const scheduled = new Map<number, { cb: () => void; ms: number }>();
    let nextId = 1;

    const controller = createAutoClearTimerController(
      (jobId) => dismissed.push(jobId),
      {
        setTimeoutFn: (cb, ms) => {
          const id = nextId++;
          scheduled.set(id, { cb, ms });
          return id as unknown as ReturnType<typeof globalThis.setTimeout>;
        },
        clearTimeoutFn: (handle) => {
          scheduled.delete(handle as unknown as number);
        },
      }
    );

    const jobs = [
      { id: 'job-completed', status: 'completed' },
      { id: 'job-failed', status: 'failed' },
      { id: 'job-paused', status: 'paused' },
      { id: 'job-active', status: 'active' },
      { id: 'job-queued', status: 'queued' },
      { id: 'job-partial', status: 'partial' },
    ];

    // Disabled -> nothing scheduled
    controller.sync(jobs, false);
    assert.equal(scheduled.size, 0);

    // Enabled -> only completed job gets a 3000ms timer
    controller.sync(jobs, true);
    assert.equal(scheduled.size, 1);
    const [entry] = Array.from(scheduled.values());
    assert.equal(entry.ms, AUTO_CLEAR_COMPLETED_DELAY_MS);
    assert.equal(entry.ms, 3000);

    // Fire timer -> only completed job is dismissed
    entry.cb();
    assert.deepEqual(dismissed, ['job-completed']);
  });

  it('cancels pending timers when disabled or when a completed job is removed manually', () => {
    const dismissed: string[] = [];
    const scheduled = new Map<number, { cb: () => void; ms: number }>();
    let nextId = 1;

    const controller = createAutoClearTimerController(
      (jobId) => dismissed.push(jobId),
      {
        setTimeoutFn: (cb, ms) => {
          const id = nextId++;
          scheduled.set(id, { cb, ms });
          return id as unknown as ReturnType<typeof globalThis.setTimeout>;
        },
        clearTimeoutFn: (handle) => {
          scheduled.delete(handle as unknown as number);
        },
      }
    );

    controller.sync([{ id: 'job-1', status: 'completed' }], true);
    assert.equal(scheduled.size, 1);

    // Turning off cancels pending timer
    controller.sync([{ id: 'job-1', status: 'completed' }], false);
    assert.equal(scheduled.size, 0);

    // Re-enabling schedules again, then manual removal cancels it
    controller.sync([{ id: 'job-1', status: 'completed' }], true);
    assert.equal(scheduled.size, 1);
    controller.sync([], true);
    assert.equal(scheduled.size, 0);
    assert.deepEqual(dismissed, []);
  });

  it('preserves completed jobs with an active blobUrl and auto-clears them once blobUrl expires', () => {
    const dismissed: string[] = [];
    const scheduled = new Map<number, { cb: () => void; ms: number }>();
    let nextId = 1;

    const controller = createAutoClearTimerController(
      (jobId) => dismissed.push(jobId),
      {
        setTimeoutFn: (cb, ms) => {
          const id = nextId++;
          scheduled.set(id, { cb, ms });
          return id as unknown as ReturnType<typeof globalThis.setTimeout>;
        },
        clearTimeoutFn: (handle) => {
          scheduled.delete(handle as unknown as number);
        },
      }
    );

    // Active blob-backed download is preserved; empty blobUrl is treated as absent
    controller.sync(
      [
        { id: 'job-blob', status: 'completed', blobUrl: 'blob:http://localhost/file-1' },
        { id: 'job-empty-blob', status: 'completed', blobUrl: '' },
      ],
      true
    );
    assert.equal(scheduled.size, 1);
    const [emptyBlobEntry] = Array.from(scheduled.values());
    assert.equal(emptyBlobEntry.ms, AUTO_CLEAR_COMPLETED_DELAY_MS);
    emptyBlobEntry.cb();
    scheduled.clear();
    assert.deepEqual(dismissed, ['job-empty-blob']);

    // Once TTL expiry clears blobUrl, the expired card is scheduled for auto-clear
    controller.sync(
      [{ id: 'job-blob', status: 'completed', blobUrl: undefined }],
      true
    );
    assert.equal(scheduled.size, 1);
    const [expiredEntry] = Array.from(scheduled.values());
    assert.equal(expiredEntry.ms, AUTO_CLEAR_COMPLETED_DELAY_MS);
    expiredEntry.cb();
    assert.deepEqual(dismissed, ['job-empty-blob', 'job-blob']);
  });

  it('auto-clears started_native transfers after 3 seconds while preserving cancelled jobs', () => {
    const dismissed: string[] = [];
    const scheduled = new Map<number, { cb: () => void; ms: number }>();
    let nextId = 1;

    const controller = createAutoClearTimerController(
      (jobId) => dismissed.push(jobId),
      {
        setTimeoutFn: (cb, ms) => {
          const id = nextId++;
          scheduled.set(id, { cb, ms });
          return id as unknown as ReturnType<typeof globalThis.setTimeout>;
        },
        clearTimeoutFn: (handle) => {
          scheduled.delete(handle as unknown as number);
        },
      }
    );

    controller.sync(
      [
        { id: 'job-native', status: 'started_native' },
        { id: 'job-cancelled', status: 'cancelled' },
      ],
      true
    );
    assert.equal(scheduled.size, 1);
    const [entry] = Array.from(scheduled.values());
    assert.equal(entry.ms, AUTO_CLEAR_COMPLETED_DELAY_MS);

    entry.cb();
    assert.deepEqual(dismissed, ['job-native']);
  });

  it('cancels a pending timer if a job gains an active blobUrl or leaves an eligible status', () => {
    const dismissed: string[] = [];
    const scheduled = new Map<number, { cb: () => void; ms: number }>();
    let nextId = 1;

    const controller = createAutoClearTimerController(
      (jobId) => dismissed.push(jobId),
      {
        setTimeoutFn: (cb, ms) => {
          const id = nextId++;
          scheduled.set(id, { cb, ms });
          return id as unknown as ReturnType<typeof globalThis.setTimeout>;
        },
        clearTimeoutFn: (handle) => {
          scheduled.delete(handle as unknown as number);
        },
      }
    );

    // Initially eligible -> timer scheduled
    controller.sync([{ id: 'job-1', status: 'completed' }], true);
    assert.equal(scheduled.size, 1);

    // Gaining a blobUrl cancels the pending timer
    controller.sync(
      [{ id: 'job-1', status: 'completed', blobUrl: 'blob:http://localhost/file-2' }],
      true
    );
    assert.equal(scheduled.size, 0);

    // Becoming eligible again schedules a timer; leaving eligible status cancels it
    controller.sync([{ id: 'job-2', status: 'started_native' }], true);
    assert.equal(scheduled.size, 1);
    controller.sync([{ id: 'job-2', status: 'active' }], true);
    assert.equal(scheduled.size, 0);
    assert.deepEqual(dismissed, []);
  });

  it('evaluates eligibility across statuses and blobUrl states', () => {
    assert.equal(isAutoClearEligible({ id: '1', status: 'completed' }), true);
    assert.equal(isAutoClearEligible({ id: '2', status: 'completed', blobUrl: '' }), true);
    assert.equal(isAutoClearEligible({ id: '3', status: 'completed', blobUrl: 'blob:http://localhost/x' }), false);
    assert.equal(isAutoClearEligible({ id: '4', status: 'started_native' }), true);
    assert.equal(isAutoClearEligible({ id: '5', status: 'started_native', blobUrl: '' }), true);
    assert.equal(isAutoClearEligible({ id: '6', status: 'started_native', blobUrl: 'blob:http://localhost/y' }), false);
    assert.equal(isAutoClearEligible({ id: '7', status: 'cancelled' }), false);
    assert.equal(isAutoClearEligible({ id: '8', status: 'failed' }), false);
    assert.equal(isAutoClearEligible({ id: '9', status: 'partial' }), false);
    assert.equal(isAutoClearEligible({ id: '10', status: 'paused' }), false);
    assert.equal(isAutoClearEligible({ id: '11', status: 'active' }), false);
    assert.equal(isAutoClearEligible({ id: '12', status: 'queued' }), false);
  });
});
