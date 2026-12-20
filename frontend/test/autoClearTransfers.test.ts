import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  AUTO_CLEAR_COMPLETED_DELAY_MS,
  createAutoClearTimerController,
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
});
