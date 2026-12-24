import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeServerPacedResponseTimeoutMs,
  watchUploadActivity,
} from '../src/utils/uploadActivityWatchdog.ts';

function createFakeXhr() {
  let aborted = false;
  const listeners = new Map<string, Set<() => void>>();
  return {
    get aborted() {
      return aborted;
    },
    abort() {
      aborted = true;
    },
    addEventListener(event: string, handler: () => void) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(handler);
    },
    dispatch(event: string) {
      for (const fn of listeners.get(event) || []) {
        fn();
      }
    },
  };
}

describe('chunkedUpload server-paced idle timeout resilience', () => {
  it('scales server-paced response wait timeout proportionally to flushed chunk size', () => {
    assert.equal(computeServerPacedResponseTimeoutMs(0, 60000), 60000);
    const fourMbTimeout = computeServerPacedResponseTimeoutMs(4 * 1024 * 1024, 60000);
    assert.ok(fourMbTimeout > 180000, `Expected > 180s for 4 MiB chunk, got ${fourMbTimeout}ms`);
    const hugeTimeout = computeServerPacedResponseTimeoutMs(10 * 1024 * 1024 * 1024, 60000);
    assert.equal(hugeTimeout, 30 * 60 * 1000);
  });

  it('keeps slow server-paced chunks alive after upload flush without false idle aborts', async () => {
    const xhr = createFakeXhr();
    let rejectedErr: Error | null = null;
    const activity = watchUploadActivity(
      xhr as unknown as XMLHttpRequest,
      (err) => {
        rejectedErr = err;
      },
      undefined,
      40
    );

    // Simulate upload body finishing into OS socket buffer (4 MiB chunk) while server paces read
    activity.markUploadComplete(4 * 1024 * 1024);

    // Wait longer than the 40ms base idle timeout
    await new Promise((resolve) => setTimeout(resolve, 90));
    assert.equal(xhr.aborted, false);
    assert.equal(rejectedErr, null);

    // Completing the request cleans up the timer
    xhr.dispatch('loadend');
    activity.cleanup();
  });

  it('still aborts genuinely stalled uploads that make no progress', async () => {
    const xhr = createFakeXhr();
    const err = await new Promise<Error>((resolve) => {
      watchUploadActivity(xhr as unknown as XMLHttpRequest, resolve, undefined, 35);
    });
    assert.equal(xhr.aborted, true);
    assert.match(err.message, /stopped responding/i);
  });
});
