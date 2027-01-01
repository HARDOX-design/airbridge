import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadLocaleCatalog, translate } from '../src/i18n/locale.ts';
import type { TranslationKey } from '../src/i18n/types.ts';
import {
  DEFAULT_RELEASES_URL,
  formatLastCheckedLabel,
  formatVersionTag,
  getCooldownRemainingSeconds,
  getRemainingCooldownSecondsFromDeadline,
  getSafeReleaseNotesUrl,
  getUpdateStatusSummary,
  isUpdateStatusActive,
  isVerifiedReleaseNotesUrl,
  shouldStopUpdateStatusPoll,
} from '../src/utils/updateStatus.ts';
import { startVisibilityAwarePoll } from '../src/hooks/useVisibilityAwarePoll.ts';

describe('updateStatus helpers', () => {
  it('verifies only https://github.com/ursishant/airbridge/releases URLs', () => {
    assert.equal(
      isVerifiedReleaseNotesUrl('https://github.com/ursishant/airbridge/releases'),
      true
    );
    assert.equal(
      isVerifiedReleaseNotesUrl('https://github.com/ursishant/airbridge/releases/tag/v1.2.0'),
      true
    );
    assert.equal(
      isVerifiedReleaseNotesUrl('http://github.com/ursishant/airbridge/releases/tag/v1.2.0'),
      false
    );
    assert.equal(
      isVerifiedReleaseNotesUrl('https://github.com/other/repo/releases/tag/v1.2.0'),
      false
    );
    assert.equal(
      isVerifiedReleaseNotesUrl('https://evil.example.com/ursishant/airbridge/releases'),
      false
    );
    assert.equal(isVerifiedReleaseNotesUrl('javascript:alert(1)'), false);
    assert.equal(isVerifiedReleaseNotesUrl(null), false);
  });

  it('falls back to DEFAULT_RELEASES_URL for unverified or missing release URLs', () => {
    assert.equal(
      getSafeReleaseNotesUrl({
        releaseUrl: 'https://github.com/ursishant/airbridge/releases/tag/v1.2.0',
      }),
      'https://github.com/ursishant/airbridge/releases/tag/v1.2.0'
    );
    assert.equal(
      getSafeReleaseNotesUrl({ releaseUrl: 'https://evil.example.com/phish' }),
      DEFAULT_RELEASES_URL
    );
    assert.equal(getSafeReleaseNotesUrl(null), DEFAULT_RELEASES_URL);
  });

  it('formats version tags consistently', () => {
    assert.equal(formatVersionTag('1.1.0'), 'v1.1.0');
    assert.equal(formatVersionTag('v1.2.0'), 'v1.2.0');
    assert.equal(formatVersionTag('  '), '');
    assert.equal(formatVersionTag(null), '');
  });

  it('formats last checked timestamps and update status labels using i18n', async () => {
    await loadLocaleCatalog('en');
    const t = (key: TranslationKey, params?: Record<string, string | number>) =>
      translate('en', key, params);

    const now = Date.parse('2026-12-23T12:00:00.000Z');
    assert.equal(formatLastCheckedLabel(null, 'en', t, now), 'Not checked yet');
    assert.equal(
      formatLastCheckedLabel('2026-12-23T11:59:30.000Z', 'en', t, now),
      'Last checked just now'
    );
    assert.equal(
      formatLastCheckedLabel('2026-12-23T11:55:00.000Z', 'en', t, now),
      'Last checked 5m ago'
    );
    assert.equal(
      formatLastCheckedLabel('2026-12-23T09:00:00.000Z', 'en', t, now),
      'Last checked 3h ago'
    );

    assert.equal(
      getUpdateStatusSummary({ status: 'up_to_date' }, false, t),
      'You are up to date'
    );
    assert.equal(
      getUpdateStatusSummary({ status: 'available', latestVersion: '1.2.0' }, false, t),
      'Update v1.2.0 is available'
    );
    assert.equal(
      getUpdateStatusSummary({ status: 'ready', downloadedVersion: '1.2.0' }, false, t),
      'Update v1.2.0 is ready to install'
    );
    assert.equal(
      getUpdateStatusSummary({ status: 'idle' }, true, t),
      'Checking for updates...'
    );
    assert.equal(
      t('aboutUpdates.cooldownNotice', { seconds: 45 }),
      'Recently checked - try again in 45s'
    );
  });

  it('computes cooldown remaining seconds from milliseconds and deadline timestamps', () => {
    assert.equal(getCooldownRemainingSeconds(null), 0);
    assert.equal(getCooldownRemainingSeconds(undefined), 0);
    assert.equal(getCooldownRemainingSeconds(0), 0);
    assert.equal(getCooldownRemainingSeconds(-500), 0);
    assert.equal(getCooldownRemainingSeconds(Number.NaN), 0);
    assert.equal(getCooldownRemainingSeconds(1), 1);
    assert.equal(getCooldownRemainingSeconds(1000), 1);
    assert.equal(getCooldownRemainingSeconds(1001), 2);
    assert.equal(getCooldownRemainingSeconds(45000), 45);

    const now = 1_000_000;
    assert.equal(getRemainingCooldownSecondsFromDeadline(null, now), 0);
    assert.equal(getRemainingCooldownSecondsFromDeadline(now - 10, now), 0);
    assert.equal(getRemainingCooldownSecondsFromDeadline(now, now), 0);
    assert.equal(getRemainingCooldownSecondsFromDeadline(now + 12_300, now), 13);
    assert.equal(getRemainingCooldownSecondsFromDeadline(now + 60_000, now), 60);
  });

  it('identifies active update statuses and terminates visibility-aware polling once status settles', async () => {
    assert.equal(isUpdateStatusActive('checking'), true);
    assert.equal(isUpdateStatusActive('downloading'), true);
    assert.equal(isUpdateStatusActive('idle'), false);
    assert.equal(isUpdateStatusActive('up_to_date'), false);
    assert.equal(isUpdateStatusActive('available'), false);
    assert.equal(isUpdateStatusActive('ready'), false);
    assert.equal(isUpdateStatusActive('error'), false);
    assert.equal(isUpdateStatusActive('disabled'), false);
    assert.equal(isUpdateStatusActive('unsupported'), false);
    assert.equal(isUpdateStatusActive(null), false);

    assert.equal(shouldStopUpdateStatusPoll('checking'), false);
    assert.equal(shouldStopUpdateStatusPoll('downloading'), false);
    assert.equal(shouldStopUpdateStatusPoll('ready'), true);
    assert.equal(shouldStopUpdateStatusPoll('up_to_date'), true);
    assert.equal(shouldStopUpdateStatusPoll('error'), true);

    const scheduledCallbacks: Array<() => void> = [];
    const responses = ['checking', 'downloading', 'ready'] as const;
    let pollCount = 0;

    const controller = startVisibilityAwarePoll({
      intervalMs: 2000,
      documentTarget: {
        hidden: false,
        addEventListener() {},
        removeEventListener() {},
      },
      setTimeoutFn: (callback) => {
        scheduledCallbacks.push(callback);
        return scheduledCallbacks.length as unknown as ReturnType<typeof globalThis.setTimeout>;
      },
      clearTimeoutFn: () => {},
      poll: async () => {
        const status = responses[pollCount];
        pollCount += 1;
        return shouldStopUpdateStatusPoll(status);
      },
    });

    try {
      // Tick 1: 'checking' -> keeps polling
      assert.equal(scheduledCallbacks.length, 1);
      scheduledCallbacks.shift()?.();
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(pollCount, 1);
      assert.equal(scheduledCallbacks.length, 1);

      // Tick 2: 'downloading' -> keeps polling
      scheduledCallbacks.shift()?.();
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(pollCount, 2);
      assert.equal(scheduledCallbacks.length, 1);

      // Tick 3: 'ready' -> stops polling (no further timer scheduled)
      scheduledCallbacks.shift()?.();
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(pollCount, 3);
      assert.equal(scheduledCallbacks.length, 0);
    } finally {
      controller.dispose();
    }
  });
});
