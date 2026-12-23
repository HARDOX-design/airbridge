const DEFAULT_MAX_COMMITTED_RANGES = 1024;
const DEFAULT_MAX_INFLIGHT_RANGES = 64;

const RESULT_MERGED = Object.freeze({ ok: true, merged: true });
const RESULT_INSERTED = Object.freeze({ ok: true, merged: false });
const RESULT_INVALID = Object.freeze({ ok: false, reason: 'invalid' });
const RESULT_OVERLAP = Object.freeze({ ok: false, reason: 'overlap' });
const RESULT_LIMIT_EXCEEDED = Object.freeze({
  ok: false,
  reason: 'limit_exceeded',
});
const RESULT_INFLIGHT_LIMIT = Object.freeze({
  ok: false,
  reason: 'inflight_limit',
});
const RESULT_COMMITTED_LIMIT = Object.freeze({
  ok: false,
  reason: 'committed_limit',
});
const RESULT_NOT_FOUND = Object.freeze({ ok: false, reason: 'not_found' });

let nextReservationId = 1;

function isValidInterval(start, end) {
  return (
    typeof start === 'number' &&
    typeof end === 'number' &&
    Number.isFinite(start) &&
    Number.isFinite(end) &&
    start >= 0 &&
    start <= end
  );
}

/**
 * Creates a download range grant object with coalesced committed intervals and
 * a separate in-flight stream reservation map.
 */
function createRangeGrant(fields = {}) {
  return {
    ...fields,
    committedRanges: [],
    inFlight: new Map(),
  };
}

/**
 * Binary-search overlap check on sorted, disjoint, coalesced closed intervals
 * `[start, end]`. Runs in O(log K) where K = intervals.length.
 */
function hasOverlappingInterval(intervals, start, end) {
  if (!Array.isArray(intervals) || intervals.length === 0) {
    return false;
  }
  let lo = 0;
  let hi = intervals.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (intervals[mid][1] < start) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo < intervals.length && intervals[lo][0] <= end;
}

/**
 * Checks whether `[start, end]` overlaps any active entry in the `inFlight` Map.
 */
function hasOverlappingInFlight(inFlight, start, end) {
  if (!inFlight || inFlight.size === 0) {
    return false;
  }
  for (const tuple of inFlight.values()) {
    if (start <= tuple[1] && end >= tuple[0]) {
      return true;
    }
  }
  return false;
}

/**
 * Checks whether `[start, end]` overlaps either `committedRanges` or `inFlight`.
 */
function hasRangeOverlap(grant, start, end) {
  if (!grant) return false;
  if (hasOverlappingInterval(grant.committedRanges, start, end)) {
    return true;
  }
  return hasOverlappingInFlight(grant.inFlight, start, end);
}

/**
 * Returns true if inserting non-overlapping `[start, end]` into `intervals`
 * would create a new disjoint entry rather than coalescing with an existing one.
 */
function wouldIncreaseIntervalCount(intervals, start, end) {
  let lo = 0;
  let hi = intervals.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (intervals[mid][1] < start - 1) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  if (lo < intervals.length && intervals[lo][1] + 1 === start) {
    return false;
  }
  if (lo < intervals.length && intervals[lo][0] === end + 1) {
    return false;
  }
  return true;
}

/**
 * Inserts a non-overlapping closed interval `[start, end]` into a sorted,
 * disjoint, coalesced array, immediately merging adjacent left/right intervals.
 *
 * Enforces `maxIntervals` when a new disjoint interval would be created.
 */
function insertInterval(
  intervals,
  start,
  end,
  maxIntervals = DEFAULT_MAX_COMMITTED_RANGES,
) {
  if (!isValidInterval(start, end)) {
    return RESULT_INVALID;
  }

  let lo = 0;
  let hi = intervals.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (intervals[mid][1] < start - 1) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }

  const leftAdjacent = lo < intervals.length && intervals[lo][1] + 1 === start;

  if (leftAdjacent) {
    const nextIdx = lo + 1;
    if (nextIdx < intervals.length) {
      if (intervals[nextIdx][0] <= end) {
        return RESULT_OVERLAP;
      }
      if (intervals[nextIdx][0] === end + 1) {
        intervals[lo][1] = intervals[nextIdx][1];
        intervals.splice(nextIdx, 1);
        return RESULT_MERGED;
      }
    }
    intervals[lo][1] = end;
    return RESULT_MERGED;
  }

  if (lo < intervals.length) {
    if (intervals[lo][0] <= end) {
      return RESULT_OVERLAP;
    }
    if (intervals[lo][0] === end + 1) {
      intervals[lo][0] = start;
      return RESULT_MERGED;
    }
  }

  if (intervals.length >= maxIntervals) {
    return RESULT_LIMIT_EXCEEDED;
  }

  intervals.splice(lo, 0, [start, end]);
  return RESULT_INSERTED;
}

/**
 * Directly commits a non-overlapping range into `grant.committedRanges`
 * (used by callers without a per-range stream commit hook).
 */
function insertCommittedRange(grant, start, end, options) {
  if (!grant || !isValidInterval(start, end)) {
    return RESULT_INVALID;
  }
  if (hasOverlappingInFlight(grant.inFlight, start, end)) {
    return RESULT_OVERLAP;
  }
  const maxCommittedRanges =
    options && options.maxCommittedRanges !== undefined
      ? options.maxCommittedRanges
      : DEFAULT_MAX_COMMITTED_RANGES;
  return insertInterval(grant.committedRanges, start, end, maxCommittedRanges);
}

/**
 * Reserves `[start, end]` in `grant.inFlight` after verifying no overlap
 * against `committedRanges` or `inFlight` and enforcing per-lease caps.
 */
function reserveInFlightRange(grant, start, end, options) {
  if (!grant || !isValidInterval(start, end)) {
    return RESULT_INVALID;
  }
  const maxCommittedRanges =
    options && options.maxCommittedRanges !== undefined
      ? options.maxCommittedRanges
      : DEFAULT_MAX_COMMITTED_RANGES;
  const maxInFlight =
    options && options.maxInFlight !== undefined
      ? options.maxInFlight
      : DEFAULT_MAX_INFLIGHT_RANGES;

  if (hasRangeOverlap(grant, start, end)) {
    return RESULT_OVERLAP;
  }
  if (grant.inFlight.size >= maxInFlight) {
    return RESULT_INFLIGHT_LIMIT;
  }
  if (
    grant.committedRanges.length + grant.inFlight.size >= maxCommittedRanges &&
    wouldIncreaseIntervalCount(grant.committedRanges, start, end)
  ) {
    return RESULT_COMMITTED_LIMIT;
  }

  const id = nextReservationId++;
  grant.inFlight.set(id, [start, end]);
  return { ok: true, id };
}

/**
 * Atomically moves a reserved `inFlight` entry into `grant.committedRanges`
 * with immediate adjacent coalescing.
 */
function commitInFlightRange(grant, reservationId, options) {
  if (!grant || !grant.inFlight || !grant.inFlight.has(reservationId)) {
    return RESULT_NOT_FOUND;
  }
  const tuple = grant.inFlight.get(reservationId);
  grant.inFlight.delete(reservationId);
  const maxCommittedRanges =
    options && options.maxCommittedRanges !== undefined
      ? options.maxCommittedRanges
      : DEFAULT_MAX_COMMITTED_RANGES;
  return insertInterval(
    grant.committedRanges,
    tuple[0],
    tuple[1],
    maxCommittedRanges,
  );
}

/**
 * Releases an `inFlight` reservation in O(1) time without mutating
 * `grant.committedRanges`. Safe to call multiple times or after commit.
 */
function releaseInFlightRange(grant, reservationId) {
  if (!grant || !grant.inFlight) {
    return false;
  }
  return grant.inFlight.delete(reservationId);
}

module.exports = {
  DEFAULT_MAX_COMMITTED_RANGES,
  DEFAULT_MAX_INFLIGHT_RANGES,
  createRangeGrant,
  hasOverlappingInterval,
  hasOverlappingInFlight,
  hasRangeOverlap,
  insertInterval,
  insertCommittedRange,
  reserveInFlightRange,
  commitInFlightRange,
  releaseInFlightRange,
};
