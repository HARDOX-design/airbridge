import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadLocaleCatalog, translate } from '../src/i18n/locale.ts';
import type { TranslationKey } from '../src/i18n/types.ts';
import {
  DEFAULT_RELEASES_URL,
  formatLastCheckedLabel,
  formatVersionTag,
  getSafeReleaseNotesUrl,
  getUpdateStatusSummary,
  isVerifiedReleaseNotesUrl,
} from '../src/utils/updateStatus.ts';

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
  });
});
