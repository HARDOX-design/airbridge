import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { formatShareCountdown } from '../src/hooks/useShareLinks.ts';
import { SUPPORTED_LOCALES, formatDurationLocalized } from '../src/i18n/locale.ts';
import type { SupportedLocale } from '../src/i18n/types.ts';
import {
  MAX_SAFE_TIMEOUT_MS,
  clampTimeoutDelay,
  getEarliestActiveExpiry,
  getNextCountdownDelayMs,
  getNextLocalizedCountdownDelayMs,
  getNextShortCountdownDelayMs,
  scheduleExpiryTimer,
} from '../src/utils/expiryCountdown.ts';

const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

function formatLocalizedAt(expiresAt: number, nowMs: number, locale: SupportedLocale = 'en'): string {
  const diffMs = expiresAt - nowMs;
  if (diffMs <= 0) return 'Expired';
  return formatDurationLocalized(locale, Math.ceil(diffMs / 1000));
}

describe('expiryCountdown boundary delay math', () => {
  it('returns null when already expired for both localized and short modes', () => {
    const base = 1_700_000_000_000;
    assert.equal(getNextLocalizedCountdownDelayMs(base, base), null);
    assert.equal(getNextLocalizedCountdownDelayMs(base - 1, base), null);
    assert.equal(getNextShortCountdownDelayMs(base, base), null);
    assert.equal(getNextShortCountdownDelayMs(base - 5000, base), null);
    assert.equal(getNextCountdownDelayMs(base, base, 'localized'), null);
    assert.equal(getNextCountdownDelayMs(base, base, 'short'), null);
  });

  it('computes exact next-change boundary delays for formatDurationLocalized across all regimes', () => {
    const base = 1_700_000_000_000;
    const sampleDiffs = [
      1,
      500,
      999,
      1000,
      1001,
      45 * SEC,
      59 * SEC,
      59 * SEC + 1,
      60 * SEC,
      60 * SEC + 1,
      61 * SEC + 250,
      59 * MIN + 59 * SEC,
      59 * MIN + 59 * SEC + 1,
      1 * HOUR,
      1 * HOUR + 1,
      1 * HOUR + 59 * SEC,
      1 * HOUR + 59 * SEC + 1,
      1 * HOUR + 1 * MIN,
      2 * HOUR + 30 * MIN + 42 * SEC + 333,
      23 * HOUR + 59 * MIN + 59 * SEC,
      23 * HOUR + 59 * MIN + 59 * SEC + 1,
      24 * HOUR,
      24 * HOUR + 1,
      24 * HOUR + 59 * MIN + 59 * SEC,
      24 * HOUR + 59 * MIN + 59 * SEC + 1,
      25 * HOUR,
      3 * DAY + 4 * HOUR + 12 * MIN + 7 * SEC + 999,
      7 * DAY,
      30 * DAY,
    ];

    for (const diffMs of sampleDiffs) {
      const expiresAt = base + diffMs;
      const delay = getNextLocalizedCountdownDelayMs(expiresAt, base);
      assert.ok(delay !== null && delay >= 1, `Expected positive delay for diffMs=${diffMs}`);

      const currentLabel = formatLocalizedAt(expiresAt, base);
      const justBeforeLabel = formatLocalizedAt(expiresAt, base + delay - 1);
      const atBoundaryLabel = formatLocalizedAt(expiresAt, base + delay);

      assert.equal(
        justBeforeLabel,
        currentLabel,
        `Localized text changed early for diffMs=${diffMs} (delay=${delay}): "${currentLabel}" -> "${justBeforeLabel}"`
      );
      assert.notEqual(
        atBoundaryLabel,
        currentLabel,
        `Localized text failed to change at boundary for diffMs=${diffMs} (delay=${delay}): stayed "${currentLabel}"`
      );
    }

    // Verify cadence buckets: >=24h ticks at <=1h, 1h..24h ticks at <=1m, <1h ticks at <=1s
    assert.equal(getNextLocalizedCountdownDelayMs(base + 24 * HOUR + 59 * MIN + 59 * SEC, base), 1 * HOUR);
    assert.equal(getNextLocalizedCountdownDelayMs(base + 2 * HOUR + 59 * SEC, base), 1 * MIN);
    assert.equal(getNextLocalizedCountdownDelayMs(base + 59 * MIN + 59 * SEC, base), 1 * SEC);
  });

  it('computes exact next-change boundary delays for formatShareCountdown across all regimes', () => {
    const base = 1_700_000_000_000;
    const sampleDiffs = [
      1,
      500,
      999,
      1000,
      1001,
      45 * SEC,
      58 * SEC + 999,
      59 * SEC,
      59 * SEC + 1,
      59 * SEC + 500,
      60 * SEC,
      60 * SEC + 1,
      2 * MIN,
      2 * MIN + 1,
      59 * MIN,
      59 * MIN + 1,
      60 * MIN,
      60 * MIN + 1,
      2 * HOUR + 30 * MIN + 12 * SEC + 456,
      23 * HOUR + 59 * MIN,
      23 * HOUR + 59 * MIN + 1,
      24 * HOUR,
      24 * HOUR + 1,
      24 * HOUR + 59 * MIN,
      24 * HOUR + 59 * MIN + 1,
      25 * HOUR,
      3 * DAY + 4 * HOUR + 12 * MIN + 7 * SEC + 999,
      7 * DAY,
      30 * DAY,
    ];

    for (const diffMs of sampleDiffs) {
      const expiresAt = base + diffMs;
      const delay = getNextShortCountdownDelayMs(expiresAt, base);
      assert.ok(delay !== null && delay >= 1, `Expected positive delay for diffMs=${diffMs}`);

      const currentLabel = formatShareCountdown(expiresAt, base);
      const justBeforeLabel = formatShareCountdown(expiresAt, base + delay - 1);
      const atBoundaryLabel = formatShareCountdown(expiresAt, base + delay);

      assert.equal(
        justBeforeLabel,
        currentLabel,
        `Short text changed early for diffMs=${diffMs} (delay=${delay}): "${currentLabel}" -> "${justBeforeLabel}"`
      );
      assert.notEqual(
        atBoundaryLabel,
        currentLabel,
        `Short text failed to change at boundary for diffMs=${diffMs} (delay=${delay}): stayed "${currentLabel}"`
      );
    }

    // Verify cadence buckets: >=24h ticks at <=1h, 60s..24h ticks at <=1m, <60s ticks at <=1s
    assert.equal(getNextShortCountdownDelayMs(base + 24 * HOUR + 59 * MIN, base), 1 * HOUR);
    assert.equal(getNextShortCountdownDelayMs(base + 2 * MIN, base), 1 * MIN);
    assert.equal(getNextShortCountdownDelayMs(base + 60 * SEC, base), 1 * SEC); // 1m -> 59s at 59_000ms
    assert.equal(getNextShortCountdownDelayMs(base + 59 * SEC, base), 1 * SEC);
  });

  it('supports a custom localized expiredLabel in formatShareCountdown while preserving default Expired', () => {
    const base = 1_700_000_000_000;
    assert.equal(formatShareCountdown(base, base), 'Expired');
    assert.equal(formatShareCountdown(base - 1000, base), 'Expired');
    assert.equal(formatShareCountdown(base, base, 'Caducado'), 'Caducado');
    assert.equal(formatShareCountdown(base - 1000, base, '期限切れ'), '期限切れ');
    assert.equal(formatShareCountdown(base + 30 * SEC, base, 'Caducado'), '30s');
  });

  it('clamps timeout delays to MAX_SAFE_TIMEOUT_MS and handles edge inputs', () => {
    assert.equal(clampTimeoutDelay(-100), 0);
    assert.equal(clampTimeoutDelay(0), 0);
    assert.equal(clampTimeoutDelay(Number.NaN), 0);
    assert.equal(clampTimeoutDelay(12.2), 13);
    assert.equal(clampTimeoutDelay(MAX_SAFE_TIMEOUT_MS + 999_999), MAX_SAFE_TIMEOUT_MS);
    assert.equal(clampTimeoutDelay(10_000, 5_000), 5_000);
  });
});

describe('getEarliestActiveExpiry', () => {
  it('selects the earliest upcoming expiry across active links and pending requests', () => {
    const now = 1_700_000_000_000;
    const links = [
      {
        revoked: true,
        expiresAt: now + 5_000,
        pendingRequests: [{ status: 'pending', expiresAt: now + 1_000 }],
      },
      {
        revoked: false,
        expiresAt: now - 1_000,
        pendingRequests: [{ status: 'pending', expiresAt: now + 2_000 }],
      },
      {
        revoked: false,
        expiresAt: now + 60_000,
        pendingRequests: [
          { status: 'accepted', expiresAt: now + 3_000 },
          { status: 'pending', expiresAt: now - 500 },
          { status: 'pending', expiresAt: now + 15_000 },
        ],
      },
      {
        revoked: false,
        expiresAt: now + 30_000,
        pendingRequests: [],
      },
    ];

    assert.equal(getEarliestActiveExpiry(links, now), now + 15_000);
    assert.equal(getEarliestActiveExpiry(links, now + 15_000), now + 30_000);
    assert.equal(getEarliestActiveExpiry(links, now + 30_000), now + 60_000);
    assert.equal(getEarliestActiveExpiry(links, now + 60_000), null);
  });
});

describe('scheduleExpiryTimer', () => {
  it('clamps long delays, reschedules on early wake, resyncs on visibilitychange, and cleans up', () => {
    const originalDateNow = Date.now;
    const originalSetTimeout = globalThis.setTimeout;
    const originalClearTimeout = globalThis.clearTimeout;
    const originalDocument = globalThis.document;

    let fakeNow = 1_700_000_000_000;
    let nextTimerId = 1;
    const timers = new Map<number, { fn: () => void; delay: number }>();
    const visibilityListeners = new Set<() => void>();
    let visibilityState: DocumentVisibilityState = 'visible';

    Date.now = () => fakeNow;
    globalThis.setTimeout = ((fn: () => void, delay?: number) => {
      const id = nextTimerId++;
      timers.set(id, { fn, delay: delay ?? 0 });
      return id as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
      timers.delete(id as unknown as number);
    }) as typeof clearTimeout;
    globalThis.document = {
      get visibilityState() {
        return visibilityState;
      },
      addEventListener(type: string, listener: () => void) {
        if (type === 'visibilitychange') visibilityListeners.add(listener);
      },
      removeEventListener(type: string, listener: () => void) {
        if (type === 'visibilitychange') visibilityListeners.delete(listener);
      },
    } as unknown as Document;

    try {
      // 1. Long expiry window clamped to maxTimeoutMs, reschedules on wake without firing early
      let expiredAt: number | null = null;
      const dispose1 = scheduleExpiryTimer(
        fakeNow + 2500,
        (nowMs) => {
          expiredAt = nowMs;
        },
        1000
      );
      assert.equal(timers.size, 1);
      assert.equal(visibilityListeners.size, 1);
      const firstEntry = [...timers.values()][0];
      assert.equal(firstEntry.delay, 1000);

      // Wake up at +1000ms (still 1500ms left -> reschedules for 1000ms)
      fakeNow += 1000;
      timers.clear();
      firstEntry.fn();
      assert.equal(expiredAt, null);
      assert.equal(timers.size, 1);
      assert.equal([...timers.values()][0].delay, 1000);

      // Tab hidden, time passes past expiry, then tab becomes visible -> expires immediately
      visibilityState = 'hidden';
      fakeNow += 2000;
      visibilityState = 'visible';
      for (const listener of visibilityListeners) listener();
      assert.equal(expiredAt, fakeNow);
      assert.equal(timers.size, 0);

      dispose1();
      assert.equal(visibilityListeners.size, 0);

      // 2. Dispose cancels pending timer so callback never fires
      let firedAfterDispose = false;
      const dispose2 = scheduleExpiryTimer(fakeNow + 5000, () => {
        firedAfterDispose = true;
      });
      assert.equal(timers.size, 1);
      dispose2();
      assert.equal(timers.size, 0);
      assert.equal(visibilityListeners.size, 0);
      assert.equal(firedAfterDispose, false);
    } finally {
      Date.now = originalDateNow;
      globalThis.setTimeout = originalSetTimeout;
      globalThis.clearTimeout = originalClearTimeout;
      globalThis.document = originalDocument;
    }
  });
});

describe('formatDurationLocalized Intl.NumberFormat cache', () => {
  it('reuses cached Intl.NumberFormat instances per (locale, unit) and caches throwing fallbacks', () => {
    const OriginalNumberFormat = Intl.NumberFormat;
    const calls: string[] = [];

    const SpyNumberFormat = function (
      this: unknown,
      locale?: string | string[],
      options?: Intl.NumberFormatOptions
    ) {
      const loc = Array.isArray(locale) ? locale[0] : String(locale ?? '');
      calls.push(`${loc}:${options?.unit ?? ''}`);
      if (loc === 'x-throw') {
        throw new RangeError('Simulated unsupported unit');
      }
      return new OriginalNumberFormat(locale, options);
    } as unknown as typeof Intl.NumberFormat;

    Intl.NumberFormat = SpyNumberFormat;
    try {
      // Call multiple times for 'fr' across all 4 units (not previously cached in this test file)
      for (let i = 0; i < 20; i++) {
        formatDurationLocalized('fr', 45);
        formatDurationLocalized('fr', 125);
        formatDurationLocalized('fr', 3661);
        formatDurationLocalized('fr', 90_000);
      }
      assert.deepEqual(
        calls.sort(),
        ['fr:day', 'fr:hour', 'fr:minute', 'fr:second'],
        'Expected Intl.NumberFormat to be constructed at most once per (locale, unit)'
      );

      // Throwing locale caches fallback marker and does not re-invoke constructor
      calls.length = 0;
      const throwLocale = 'x-throw' as SupportedLocale;
      assert.equal(formatDurationLocalized(throwLocale, 45), '45s');
      assert.equal(formatDurationLocalized(throwLocale, 45), '45s');
      assert.equal(formatDurationLocalized(throwLocale, 125), '2m 5s');
      assert.equal(formatDurationLocalized(throwLocale, 125), '2m 5s');
      assert.equal(formatDurationLocalized(throwLocale, 3660), '1h 1m');
      assert.equal(formatDurationLocalized(throwLocale, 90_000), '1d 1h');
      assert.equal(formatDurationLocalized(throwLocale, 90_000), '1d 1h');
      assert.deepEqual(
        calls.sort(),
        ['x-throw:day', 'x-throw:hour', 'x-throw:minute', 'x-throw:second'],
        'Expected throwing (locale, unit) pairs to cache fallback marker after first throw'
      );
    } finally {
      Intl.NumberFormat = OriginalNumberFormat;
    }
  });

  it('produces byte-identical output to uncached Intl.NumberFormat across all supported locales', () => {
    const referenceFormat = (locale: SupportedLocale, totalSeconds: number): string => {
      const safeSeconds = Math.max(0, Math.round(totalSeconds));
      const fmt = (val: number, unit: 'second' | 'minute' | 'hour' | 'day') =>
        new Intl.NumberFormat(locale, {
          style: 'unit',
          unit,
          unitDisplay: 'narrow',
        }).format(val);
      if (safeSeconds < 60) return fmt(safeSeconds, 'second');
      const totalMinutes = Math.floor(safeSeconds / 60);
      if (totalMinutes < 60) {
        const remSecs = safeSeconds % 60;
        return remSecs > 0
          ? `${fmt(totalMinutes, 'minute')} ${fmt(remSecs, 'second')}`
          : fmt(totalMinutes, 'minute');
      }
      const totalHours = Math.floor(totalMinutes / 60);
      if (totalHours >= 24) {
        const days = Math.floor(totalHours / 24);
        const remHours = totalHours % 24;
        return remHours > 0
          ? `${fmt(days, 'day')} ${fmt(remHours, 'hour')}`
          : fmt(days, 'day');
      }
      const remMins = totalMinutes % 60;
      return remMins > 0
        ? `${fmt(totalHours, 'hour')} ${fmt(remMins, 'minute')}`
        : fmt(totalHours, 'hour');
    };

    const durations = [0, 1, 45, 60, 61, 125, 3599, 3600, 3660, 86_399, 86_400, 90_000, 7 * 86_400];
    for (const locale of SUPPORTED_LOCALES) {
      for (const seconds of durations) {
        assert.equal(
          formatDurationLocalized(locale, seconds),
          referenceFormat(locale, seconds),
          `Output mismatch for locale=${locale}, seconds=${seconds}`
        );
      }
    }
  });
});
