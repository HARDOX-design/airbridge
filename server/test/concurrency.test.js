const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  mapWithConcurrency,
  createConcurrencyLimiter,
} = require('../lib/concurrency');

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('mapWithConcurrency', () => {
  it('returns an empty array for empty input without invoking worker', async () => {
    let calls = 0;
    const results = await mapWithConcurrency([], 4, async () => {
      calls += 1;
      return 'unexpected';
    });
    assert.deepEqual(results, []);
    assert.equal(calls, 0);
  });

  it('preserves input order and passes both item and index to worker', async () => {
    const items = ['alpha', 'beta', 'gamma', 'delta', 'epsilon'];
    const delays = [40, 10, 30, 5, 20];
    const results = await mapWithConcurrency(items, 3, async (item, idx) => {
      await delay(delays[idx]);
      return `${idx}:${item}`;
    });
    assert.deepEqual(results, [
      '0:alpha',
      '1:beta',
      '2:gamma',
      '3:delta',
      '4:epsilon',
    ]);
  });

  it('enforces the requested concurrency bound', async () => {
    const items = Array.from({ length: 12 }, (_, idx) => idx);
    let active = 0;
    let peakActive = 0;

    const results = await mapWithConcurrency(items, 3, async (item) => {
      active += 1;
      peakActive = Math.max(peakActive, active);
      await delay(10);
      active -= 1;
      return item * 2;
    });

    assert.equal(peakActive, 3);
    assert.deepEqual(
      results,
      items.map((n) => n * 2),
    );
  });

  it('clamps non-positive and non-numeric concurrency limits to 1', async () => {
    const invalidLimits = [0, -5, NaN, undefined, null, 'invalid', Infinity];

    for (const badLimit of invalidLimits) {
      let active = 0;
      let peakActive = 0;
      const results = await mapWithConcurrency(
        [10, 20, 30],
        badLimit,
        async (item, idx) => {
          active += 1;
          peakActive = Math.max(peakActive, active);
          await delay(5);
          active -= 1;
          return item + idx;
        },
      );

      assert.equal(
        peakActive,
        1,
        `Expected serial execution for concurrency=${String(badLimit)}`,
      );
      assert.deepEqual(results, [10, 21, 32]);
    }
  });

  it('stops claiming new items, drains in-flight tasks, and rethrows the first error when abortOnError is true', async () => {
    const started = [];
    const finished = [];
    let releaseSlowTask;
    const slowTaskGate = new Promise((resolve) => {
      releaseSlowTask = resolve;
    });

    const firstErr = new Error('first failure');
    const secondErr = new Error('second failure');

    const promise = mapWithConcurrency(
      [0, 1, 2, 3, 4, 5],
      2,
      async (item) => {
        started.push(item);
        if (item === 0) {
          await slowTaskGate;
          finished.push(item);
          throw secondErr;
        }
        if (item === 1) {
          await delay(10);
          finished.push(item);
          throw firstErr;
        }
        finished.push(item);
        return item;
      },
      { abortOnError: true },
    );

    let settled = false;
    promise.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );

    // Wait for item 1 to fail while item 0 is still in flight
    await delay(25);
    assert.equal(
      settled,
      false,
      'Promise must not reject before in-flight tasks drain',
    );
    assert.deepEqual(
      started,
      [0, 1],
      'Workers must not claim new items after first error',
    );

    // Allow in-flight task 0 to finish
    releaseSlowTask();

    await assert.rejects(promise, (err) => err === firstErr);
    assert.deepEqual(started, [0, 1]);
    assert.deepEqual(finished, [1, 0]);
  });

  it('rejects immediately via Promise.all when abortOnError is false (default)', async () => {
    let releaseSlowTask;
    const slowTaskGate = new Promise((resolve) => {
      releaseSlowTask = resolve;
    });
    const boom = new Error('boom');
    let slowFinished = false;

    const promise = mapWithConcurrency([0, 1, 2], 2, async (item) => {
      if (item === 0) {
        await slowTaskGate;
        slowFinished = true;
        return item;
      }
      if (item === 1) {
        await delay(10);
        throw boom;
      }
      return item;
    });

    await assert.rejects(promise, (err) => err === boom);
    assert.equal(
      slowFinished,
      false,
      'Default mode rejects without waiting for sibling workers to drain',
    );

    // Clean up pending promise
    releaseSlowTask();
    await delay(10);
  });
});

describe('createConcurrencyLimiter', () => {
  it('bounds concurrent executions to maxConcurrency', async () => {
    const runLimited = createConcurrencyLimiter(3);
    let active = 0;
    let peakActive = 0;

    const tasks = Array.from({ length: 12 }, (_, idx) =>
      runLimited(async () => {
        active += 1;
        peakActive = Math.max(peakActive, active);
        await delay(10);
        active -= 1;
        return idx * 3;
      }),
    );

    const results = await Promise.all(tasks);
    assert.equal(peakActive, 3);
    assert.deepEqual(
      results,
      Array.from({ length: 12 }, (_, idx) => idx * 3),
    );
  });

  it('clamps invalid or non-positive limits using defaultLimit', async () => {
    const invalidLimits = [0, -2, NaN, undefined, null, 'bad', Infinity];

    for (const badLimit of invalidLimits) {
      // Default fallback is 1
      const serialLimiter = createConcurrencyLimiter(badLimit);
      let serialActive = 0;
      let serialPeak = 0;
      await Promise.all(
        [0, 1, 2].map(() =>
          serialLimiter(async () => {
            serialActive += 1;
            serialPeak = Math.max(serialPeak, serialActive);
            await delay(5);
            serialActive -= 1;
          }),
        ),
      );
      assert.equal(
        serialPeak,
        1,
        `Expected defaultLimit=1 for maxConcurrency=${String(badLimit)}`,
      );

      // Custom defaultLimit (e.g. DEFAULT_OS_RESIZE_CONCURRENCY = 2)
      const customLimiter = createConcurrencyLimiter(badLimit, {
        defaultLimit: 2,
      });
      let customActive = 0;
      let customPeak = 0;
      await Promise.all(
        [0, 1, 2, 3].map(() =>
          customLimiter(async () => {
            customActive += 1;
            customPeak = Math.max(customPeak, customActive);
            await delay(15);
            customActive -= 1;
          }),
        ),
      );
      assert.equal(
        customPeak,
        2,
        `Expected defaultLimit=2 for maxConcurrency=${String(badLimit)}`,
      );
    }
  });

  it('rejects cleanly on synchronous throws and releases the concurrency slot', async () => {
    const runLimited = createConcurrencyLimiter(1);
    const syncError = new Error('synchronous failure');

    const failedPromise = runLimited(() => {
      throw syncError;
    });
    const nextPromise = runLimited(async () => 'recovered');

    await assert.rejects(failedPromise, (err) => err === syncError);
    assert.equal(await nextPromise, 'recovered');
  });

  it('rejects cleanly on async errors and releases the concurrency slot', async () => {
    const runLimited = createConcurrencyLimiter(1);
    const asyncError = new Error('async failure');

    const failedPromise = runLimited(async () => {
      await delay(5);
      throw asyncError;
    });
    const nextPromise = runLimited(async () => 'after-async-error');

    await assert.rejects(failedPromise, (err) => err === asyncError);
    assert.equal(await nextPromise, 'after-async-error');
  });

  it('handles more than 64 queued tasks with queue compaction and bounded concurrency', async () => {
    const runLimited = createConcurrencyLimiter(4);
    const totalTasks = 160;
    let active = 0;
    let peakActive = 0;

    const results = await Promise.all(
      Array.from({ length: totalTasks }, (_, idx) =>
        runLimited(async () => {
          active += 1;
          peakActive = Math.max(peakActive, active);
          if (idx % 7 === 0) {
            await delay(1);
          } else {
            await Promise.resolve();
          }
          active -= 1;
          return idx;
        }),
      ),
    );

    assert.ok(peakActive <= 4, `Expected peakActive <= 4, got ${peakActive}`);
    assert.equal(peakActive, 4);
    assert.deepEqual(
      results,
      Array.from({ length: totalTasks }, (_, idx) => idx),
    );
  });
});
