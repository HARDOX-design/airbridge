const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');

const {
  DEFAULT_MAX_COMMITTED_RANGES,
  DEFAULT_MAX_INFLIGHT_RANGES,
  createRangeGrant,
  hasOverlappingInterval,
  hasRangeOverlap,
  insertInterval,
  insertCommittedRange,
  reserveInFlightRange,
  commitInFlightRange,
  releaseInFlightRange,
} = require('../lib/rangeIntervals');
const {
  consumeShareDownload,
  clearShareLinks,
} = require('../security/shareLinks');

describe('rangeIntervals', () => {
  it('detects overlaps in O(log K) via binary search across sorted disjoint intervals', () => {
    const intervals = [
      [10, 19],
      [30, 39],
      [50, 59],
      [100, 199],
    ];

    // Non-overlapping ranges
    assert.equal(hasOverlappingInterval([], 0, 10), false);
    assert.equal(hasOverlappingInterval(intervals, 0, 9), false);
    assert.equal(hasOverlappingInterval(intervals, 20, 29), false);
    assert.equal(hasOverlappingInterval(intervals, 40, 49), false);
    assert.equal(hasOverlappingInterval(intervals, 60, 99), false);
    assert.equal(hasOverlappingInterval(intervals, 200, 250), false);

    // Exact matches, boundary touches, partial overlaps, and containment
    assert.equal(hasOverlappingInterval(intervals, 10, 19), true);
    assert.equal(hasOverlappingInterval(intervals, 0, 10), true);
    assert.equal(hasOverlappingInterval(intervals, 19, 25), true);
    assert.equal(hasOverlappingInterval(intervals, 15, 35), true);
    assert.equal(hasOverlappingInterval(intervals, 120, 130), true);
    assert.equal(hasOverlappingInterval(intervals, 0, 500), true);
  });

  it('maintains sorted order and immediately coalesces left-adjacent, right-adjacent, and bridging intervals', () => {
    const intervals = [];

    assert.deepEqual(insertInterval(intervals, 20, 29), {
      ok: true,
      merged: false,
    });
    assert.deepEqual(intervals, [[20, 29]]);

    // Disjoint left insertion
    assert.deepEqual(insertInterval(intervals, 0, 9), {
      ok: true,
      merged: false,
    });
    assert.deepEqual(intervals, [
      [0, 9],
      [20, 29],
    ]);

    // Left-adjacent extend
    assert.deepEqual(insertInterval(intervals, 10, 14), {
      ok: true,
      merged: true,
    });
    assert.deepEqual(intervals, [
      [0, 14],
      [20, 29],
    ]);

    // Right-adjacent prepend
    assert.deepEqual(insertInterval(intervals, 17, 19), {
      ok: true,
      merged: true,
    });
    assert.deepEqual(intervals, [
      [0, 14],
      [17, 29],
    ]);

    // Bridging interval merges two intervals into one
    assert.deepEqual(insertInterval(intervals, 15, 16), {
      ok: true,
      merged: true,
    });
    assert.deepEqual(intervals, [[0, 29]]);

    // Overlapping insertion rejected without mutating intervals
    assert.deepEqual(insertInterval(intervals, 14, 15), {
      ok: false,
      reason: 'overlap',
    });
    assert.deepEqual(insertInterval(intervals, 29, 35), {
      ok: false,
      reason: 'overlap',
    });
    assert.deepEqual(intervals, [[0, 29]]);
  });

  it('enforces disjoint interval cap while still permitting adjacent coalescing at the cap', () => {
    const intervals = [];
    const cap = 3;

    assert.equal(insertInterval(intervals, 0, 9, cap).ok, true);
    assert.equal(insertInterval(intervals, 20, 29, cap).ok, true);
    assert.equal(insertInterval(intervals, 40, 49, cap).ok, true);
    assert.equal(intervals.length, 3);

    // A 4th disjoint interval must be rejected
    assert.deepEqual(insertInterval(intervals, 60, 69, cap), {
      ok: false,
      reason: 'limit_exceeded',
    });
    assert.equal(intervals.length, 3);

    // Adjacent coalescing does not increase interval count and must succeed
    assert.deepEqual(insertInterval(intervals, 50, 59, cap), {
      ok: true,
      merged: true,
    });
    assert.deepEqual(intervals, [
      [0, 9],
      [20, 29],
      [40, 59],
    ]);

    // Bridging reduces interval count below cap, allowing a new disjoint interval
    assert.deepEqual(insertInterval(intervals, 10, 19, cap), {
      ok: true,
      merged: true,
    });
    assert.deepEqual(intervals, [
      [0, 29],
      [40, 59],
    ]);
    assert.equal(insertInterval(intervals, 70, 79, cap).ok, true);
    assert.equal(intervals.length, 3);
  });

  it('isolates in-flight reservations from committed intervals and rolls back aborts in O(1)', () => {
    const grant = createRangeGrant({ expiresAt: Date.now() + 60_000 });

    // Commit [0, 99] and [200, 299]
    assert.equal(insertCommittedRange(grant, 0, 99).ok, true);
    assert.equal(insertCommittedRange(grant, 200, 299).ok, true);

    // Reserve adjacent middle chunk [100, 199] in-flight
    const resv = reserveInFlightRange(grant, 100, 199);
    assert.equal(resv.ok, true);
    assert.equal(grant.inFlight.size, 1);

    // Overlapping requests against in-flight reservation must be rejected
    assert.equal(hasRangeOverlap(grant, 150, 160), true);
    assert.deepEqual(reserveInFlightRange(grant, 150, 160), {
      ok: false,
      reason: 'overlap',
    });
    assert.deepEqual(insertCommittedRange(grant, 100, 105), {
      ok: false,
      reason: 'overlap',
    });

    // Abort releases in-flight reservation without touching committedRanges
    assert.equal(releaseInFlightRange(grant, resv.id), true);
    assert.equal(grant.inFlight.size, 0);
    assert.deepEqual(grant.committedRanges, [
      [0, 99],
      [200, 299],
    ]);
    // Releasing again is a safe no-op
    assert.equal(releaseInFlightRange(grant, resv.id), false);

    // Retry succeeds and committing bridges [0, 99] and [200, 299] into [0, 299]
    const retry = reserveInFlightRange(grant, 100, 199);
    assert.equal(retry.ok, true);
    assert.deepEqual(commitInFlightRange(grant, retry.id), {
      ok: true,
      merged: true,
    });
    assert.equal(grant.inFlight.size, 0);
    assert.deepEqual(grant.committedRanges, [[0, 299]]);

    // Release after commit is a no-op and never mutates committedRanges
    assert.equal(releaseInFlightRange(grant, retry.id), false);
    assert.deepEqual(grant.committedRanges, [[0, 299]]);
  });

  it('enforces maxInFlight and maxCommittedRanges caps on in-flight reservations', () => {
    const grant = createRangeGrant();
    assert.ok(DEFAULT_MAX_COMMITTED_RANGES >= 256);
    assert.ok(DEFAULT_MAX_INFLIGHT_RANGES >= 16);

    const r1 = reserveInFlightRange(grant, 0, 9, {
      maxInFlight: 2,
      maxCommittedRanges: 2,
    });
    const r2 = reserveInFlightRange(grant, 20, 29, {
      maxInFlight: 2,
      maxCommittedRanges: 2,
    });
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);

    // 3rd concurrent reservation rejected by maxInFlight
    assert.deepEqual(
      reserveInFlightRange(grant, 40, 49, {
        maxInFlight: 2,
        maxCommittedRanges: 2,
      }),
      { ok: false, reason: 'inflight_limit' },
    );

    // Commit both -> 2 disjoint committed intervals
    assert.equal(
      commitInFlightRange(grant, r1.id, { maxCommittedRanges: 2 }).ok,
      true,
    );
    assert.equal(
      commitInFlightRange(grant, r2.id, { maxCommittedRanges: 2 }).ok,
      true,
    );
    assert.equal(grant.committedRanges.length, 2);

    // Disjoint reservation rejected by maxCommittedRanges
    assert.deepEqual(
      reserveInFlightRange(grant, 40, 49, {
        maxInFlight: 2,
        maxCommittedRanges: 2,
      }),
      { ok: false, reason: 'committed_limit' },
    );

    // Adjacent reservation is allowed even at maxCommittedRanges
    const rAdj = reserveInFlightRange(grant, 10, 19, {
      maxInFlight: 2,
      maxCommittedRanges: 2,
    });
    assert.equal(rAdj.ok, true);
    assert.deepEqual(
      commitInFlightRange(grant, rAdj.id, { maxCommittedRanges: 2 }),
      { ok: true, merged: true },
    );
    assert.deepEqual(grant.committedRanges, [[0, 29]]);
  });

  it('coalesces 8,000 contiguous 256 KiB Range requests into 1 interval with sub-millisecond tracking overhead', () => {
    const CHUNK_SIZE = 256 * 1024;
    const CHUNK_COUNT = 8000;

    // Warmup JIT
    const warmupGrant = createRangeGrant();
    for (let i = 0; i < 200; i++) {
      const start = i * CHUNK_SIZE;
      insertCommittedRange(warmupGrant, start, start + CHUNK_SIZE - 1);
    }

    // 1. Direct rangeIntervals benchmark/regression
    const grant = createRangeGrant();
    const t0 = performance.now();
    for (let i = 0; i < CHUNK_COUNT; i++) {
      const start = i * CHUNK_SIZE;
      const end = start + CHUNK_SIZE - 1;
      assert.equal(hasRangeOverlap(grant, start, end), false);
      const res = insertCommittedRange(grant, start, end);
      assert.equal(res.ok, true);
    }
    const elapsedMs = performance.now() - t0;

    assert.equal(grant.committedRanges.length, 1);
    assert.deepEqual(grant.committedRanges[0], [
      0,
      CHUNK_COUNT * CHUNK_SIZE - 1,
    ]);
    assert.ok(
      elapsedMs < 25,
      `Expected 8,000 contiguous range inserts to stay fast (got ${elapsedMs.toFixed(3)} ms)`,
    );

    // 2. consumeShareDownload regression for 8,000 contiguous 256 KiB requests
    clearShareLinks();
    const fakeReq = {
      method: 'GET',
      ip: '127.0.0.1',
      socket: { remoteAddress: '127.0.0.1' },
      headers: {},
    };
    const fakeLink = {
      id: 'bench-single-use-link',
      singleUse: true,
      downloadCount: 0,
    };

    const s0 = performance.now();
    for (let i = 0; i < CHUNK_COUNT; i++) {
      const start = i * CHUNK_SIZE;
      const allowed = consumeShareDownload(fakeReq, fakeLink, {
        start,
        end: start + CHUNK_SIZE - 1,
      });
      assert.equal(allowed, true);
    }
    const shareElapsedMs = performance.now() - s0;

    assert.equal(fakeLink.downloadCount, 1);
    // Duplicate range anywhere inside the coalesced interval must be rejected
    assert.equal(
      consumeShareDownload(fakeReq, fakeLink, {
        start: 1000 * CHUNK_SIZE,
        end: 1000 * CHUNK_SIZE + 1023,
      }),
      false,
    );
    assert.ok(
      shareElapsedMs < 50,
      `Expected 8,000 contiguous consumeShareDownload calls to stay fast (got ${shareElapsedMs.toFixed(3)} ms)`,
    );
    clearShareLinks();
  });
});
