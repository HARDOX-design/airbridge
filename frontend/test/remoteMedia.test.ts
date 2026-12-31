import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  clampVolumePercent,
  normalizePlaybackStatus,
  normalizeRemoteMediaState,
  resolveMediaErrorTranslationKey,
} from '../src/utils/remoteMedia.ts';
import {
  buildMediaArtworkUrl,
  computeInterpolatedPositionMs,
  formatMediaTime,
  formatPlayerDisplayName,
} from '../src/utils/remoteMediaUi.ts';
import {
  getRemoteMediaStatusAnnouncement,
  type RemoteMediaAnnouncementSnapshot,
} from '../src/utils/remoteMediaAnnouncements.ts';
import type { TranslationKey } from '../src/i18n/types.ts';
import { isCapabilitySupported } from '../src/utils/serverCapabilities.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcRoot = path.resolve(__dirname, '../src');

function hexToRelativeLuminance(hex: string): number {
  const normalized = hex.replace('#', '');
  const channels = [0, 2, 4].map((offset) => {
    const srgb = parseInt(normalized.slice(offset, offset + 2), 16) / 255;
    return srgb <= 0.03928 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrastRatio(fgHex: string, bgHex: string): number {
  const l1 = hexToRelativeLuminance(fgHex);
  const l2 = hexToRelativeLuminance(bgHex);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function extractCssVar(cssBlock: string, varName: string): string {
  const match = cssBlock.match(new RegExp(`${varName}:\\s*(#[0-9A-Fa-f]{6})`));
  assert.ok(match, `Expected ${varName} hex token in CSS block`);
  return match[1];
}

describe('remoteMedia frontend utilities and capability gating', () => {
  it('clamps volume percentages to integers between 0 and 100', () => {
    assert.equal(clampVolumePercent(-20), 0);
    assert.equal(clampVolumePercent(0), 0);
    assert.equal(clampVolumePercent(64.6), 65);
    assert.equal(clampVolumePercent(140), 100);
    assert.equal(clampVolumePercent(Number.NaN), 0);
  });

  it('normalizes playback status and media_state_update payloads safely', () => {
    assert.equal(normalizePlaybackStatus('Playing'), 'playing');
    assert.equal(normalizePlaybackStatus(' paused '), 'paused');
    assert.equal(normalizePlaybackStatus('stopped'), 'stopped');
    assert.equal(normalizePlaybackStatus('something_else'), 'unknown');

    assert.equal(normalizeRemoteMediaState(null), null);
    assert.equal(normalizeRemoteMediaState([]), null);

    const parsed = normalizeRemoteMediaState({
      enabled: true,
      title: '  Midnight City  ',
      artist: ' M83 ',
      status: 'PLAYING',
      volume: 120,
      muted: false,
      capabilities: { media: true, volume: false, platform: 'linux' },
      updatedAt: 1700000000000,
    });
    assert.deepEqual(parsed, {
      enabled: true,
      title: 'Midnight City',
      artist: 'M83',
      status: 'playing',
      positionMs: null,
      durationMs: null,
      canSeek: false,
      activePlayer: '',
      players: [],
      artworkHash: null,
      volume: 100,
      muted: false,
      capabilities: { media: true, volume: false, platform: 'linux' },
      updatedAt: 1700000000000,
    });

    const validHash = 'a'.repeat(64);
    const rich = normalizeRemoteMediaState({
      enabled: true,
      title: 'YouTube Video',
      artist: 'Channel',
      status: 'playing',
      positionMs: 42500.4,
      durationMs: 215000,
      canSeek: true,
      activePlayer: 'com.google.Chrome',
      players: ['com.google.Chrome', 'com.spotify.client', 'com.google.Chrome'],
      artworkHash: validHash.toUpperCase(),
      volume: 80,
      muted: false,
      capabilities: { media: true, volume: true, platform: 'darwin', nowPlaying: true },
      updatedAt: 1700000000000,
    });
    assert.deepEqual(rich, {
      enabled: true,
      title: 'YouTube Video',
      artist: 'Channel',
      status: 'playing',
      positionMs: 42500,
      durationMs: 215000,
      canSeek: true,
      activePlayer: 'com.google.Chrome',
      players: ['com.google.Chrome', 'com.spotify.client'],
      artworkHash: validHash,
      volume: 80,
      muted: false,
      capabilities: { media: true, volume: true, platform: 'darwin', nowPlaying: true },
      updatedAt: 1700000000000,
    });
  });

  it('formats media times, artwork URLs, player names, and live interpolated positions', () => {
    assert.equal(formatMediaTime(0), '0:00');
    assert.equal(formatMediaTime(65000), '1:05');
    assert.equal(formatMediaTime(3661000), '1:01:01');
    assert.equal(formatMediaTime(null), '0:00');

    const hash = 'b'.repeat(64);
    assert.equal(buildMediaArtworkUrl(hash), `/api/media/artwork?hash=${hash}`);
    assert.equal(buildMediaArtworkUrl('invalid'), null);
    assert.equal(buildMediaArtworkUrl(null), null);

    assert.equal(formatPlayerDisplayName('chromium.instance1234'), 'Chromium');
    assert.equal(formatPlayerDisplayName('com.google.Chrome'), 'Chrome');
    assert.equal(formatPlayerDisplayName('Spotify.exe'), 'Spotify');

    const playingState = normalizeRemoteMediaState({
      enabled: true,
      title: 'Track',
      artist: 'Artist',
      status: 'playing',
      positionMs: 10000,
      durationMs: 20000,
      canSeek: true,
      updatedAt: 1000,
    });
    assert.equal(computeInterpolatedPositionMs(playingState, 4000), 13000);
    assert.equal(computeInterpolatedPositionMs(playingState, 50000), 20000);

    const pausedState = normalizeRemoteMediaState({
      enabled: true,
      title: 'Track',
      artist: 'Artist',
      status: 'paused',
      positionMs: 10000,
      durationMs: 20000,
      canSeek: true,
      updatedAt: 1000,
    });
    assert.equal(computeInterpolatedPositionMs(pausedState, 9000), 10000);
  });

  it('maps structured media_error payloads to localized translation keys', () => {
    assert.equal(
      resolveMediaErrorTranslationKey({ code: 'PERMISSION_DENIED', reason: 'disabled_by_host' }),
      'ws.mediaErrorDisabled'
    );
    assert.equal(
      resolveMediaErrorTranslationKey({ code: 'RATE_LIMITED', reason: 'rate_limited' }),
      'ws.mediaErrorRateLimited'
    );
    assert.equal(
      resolveMediaErrorTranslationKey({ code: 'CAPABILITY_UNAVAILABLE' }),
      'ws.mediaErrorUnavailable'
    );
    assert.equal(
      resolveMediaErrorTranslationKey({ code: 'INVALID_ARGUMENT' }),
      'ws.mediaErrorInvalid'
    );
    assert.equal(
      resolveMediaErrorTranslationKey({ code: 'EXECUTION_FAILED' }),
      'ws.mediaErrorFailed'
    );
  });

  it('gates remoteMediaControl capability via ServerCapabilities contract', () => {
    assert.equal(isCapabilitySupported(undefined, 'remoteMediaControl'), true);
    assert.equal(isCapabilitySupported({ remoteMediaControl: true }, 'remoteMediaControl'), true);
    assert.equal(isCapabilitySupported({ remoteMediaControl: false }, 'remoteMediaControl'), false);
  });

  it('uses accessible surface and status-success-text tokens on the Playing badge across all light and dark themes', () => {
    const cardSrc = fs.readFileSync(path.join(srcRoot, 'components/RemoteMediaCard.tsx'), 'utf8');
    const badgeMatch = cardSrc.match(
      /<span[\s\S]*?data-testid="remote-media-status-badge"[\s\S]*?<\/span>/
    );
    assert.ok(badgeMatch, 'Expected remote-media-status-badge in RemoteMediaCard.tsx');
    const badgeMarkup = badgeMatch[0];

    assert.equal(
      badgeMarkup.includes('color-mix(in srgb, var(--success) 16%, transparent)'),
      false,
      'Playing badge must not use low-contrast 16% success tint'
    );
    assert.match(badgeMarkup, /background:\s*'var\(--surface\)'/);
    assert.match(badgeMarkup, /var\(--status-success-text\)/);
    assert.match(
      badgeMarkup,
      /1px solid color-mix\(in srgb, var\(--success\) 40%, var\(--border\)\)/
    );

    const css = fs.readFileSync(path.join(srcRoot, 'index.css'), 'utf8');
    const rootBlock = css.match(/:root\s*\{[\s\S]*?\}/)?.[0] ?? '';
    const lightSoftBlock = css.match(/html\[data-surface-style="soft"\]\s*\{[\s\S]*?\}/)?.[0] ?? '';
    const lightCrispBlock = css.match(/html\[data-surface-style="crisp"\]\s*\{[\s\S]*?\}/)?.[0] ?? '';
    const darkBlock = css.match(/\.dark\s*\{[\s\S]*?\}/)?.[0] ?? '';
    const darkSoftBlock = css.match(/html\.dark\[data-surface-style="soft"\]\s*\{[\s\S]*?\}/)?.[0] ?? '';
    const darkCrispBlock = css.match(/html\.dark\[data-surface-style="crisp"\]\s*\{[\s\S]*?\}/)?.[0] ?? '';

    const lightSuccessText = extractCssVar(rootBlock, '--status-success-text');
    const darkSuccessText = extractCssVar(darkBlock, '--status-success-text');

    const themePairs: Array<[string, string, string]> = [
      ['light-default', lightSuccessText, extractCssVar(rootBlock, '--surface')],
      ['light-soft', lightSuccessText, extractCssVar(lightSoftBlock, '--surface')],
      ['light-crisp', lightSuccessText, extractCssVar(lightCrispBlock, '--surface')],
      ['dark-default', darkSuccessText, extractCssVar(darkBlock, '--surface')],
      ['dark-soft', darkSuccessText, extractCssVar(darkSoftBlock, '--surface')],
      ['dark-crisp', darkSuccessText, extractCssVar(darkCrispBlock, '--surface')],
    ];

    for (const [themeName, fg, bg] of themePairs) {
      const ratio = contrastRatio(fg, bg);
      assert.ok(
        ratio >= 4.5,
        `Expected Playing badge contrast >= 4.5:1 in ${themeName}, got ${ratio.toFixed(2)}:1 (${fg} on ${bg})`
      );
    }
  });

  it('exposes stable mute button semantics, muted volume slider aria-valuetext, and a polite LiveStatusRegion', () => {
    const cardSrc = fs.readFileSync(path.join(srcRoot, 'components/RemoteMediaCard.tsx'), 'utf8');

    const muteMatch = cardSrc.match(
      /<button[\s\S]*?data-testid="remote-media-mute-toggle"[\s\S]*?<\/button>/
    );
    assert.ok(muteMatch, 'Expected remote-media-mute-toggle in RemoteMediaCard.tsx');
    const muteMarkup = muteMatch[0];
    assert.match(muteMarkup, /aria-label=\{t\('tools\.mediaMute'\)\}/);
    assert.match(muteMarkup, /title=\{t\('tools\.mediaMute'\)\}/);
    assert.match(muteMarkup, /aria-pressed=\{isMuted\}/);
    assert.equal(
      muteMarkup.includes("t('tools.mediaUnmute')"),
      false,
      'Mute toggle must keep a stable accessible name when aria-pressed toggles'
    );

    const sliderMatch = cardSrc.match(
      /<input[\s\S]*?data-testid="remote-media-volume-slider"[\s\S]*?\/>/
    );
    assert.ok(sliderMatch, 'Expected remote-media-volume-slider in RemoteMediaCard.tsx');
    const sliderMarkup = sliderMatch[0];
    assert.match(
      sliderMarkup,
      /aria-valuetext=\{\s*isMuted\s*\?\s*`\$\{t\('tools\.mediaMutedShort'\)\}, \$\{displayedVolume\}%`\s*:\s*`\$\{displayedVolume\}%`\s*\}/s
    );

    assert.match(
      cardSrc,
      /<LiveStatusRegion[\s\S]*?politeness="polite"[\s\S]*?visuallyHidden[\s\S]*?data-testid="remote-media-status-live"/
    );
  });

  it('computes concise polite live-region announcements only for meaningful state transitions', () => {
    const mockStrings: Partial<Record<TranslationKey, string>> = {
      'tools.mediaTitle': 'Media & Volume',
      'common.enabled': 'Enabled',
      'common.disabled': 'Disabled',
      'tools.mediaStatusPlaying': 'Playing',
      'tools.mediaStatusPaused': 'Paused',
      'tools.mediaStatusStopped': 'Stopped',
      'tools.mediaVolumeSliderAria': 'Host volume level',
      'tools.mediaMutedShort': 'Muted',
    };
    const t = (key: TranslationKey) => mockStrings[key] ?? key;

    const base: RemoteMediaAnnouncementSnapshot = {
      allowRemoteMediaControl: true,
      status: 'playing',
      title: 'Midnight City',
      muted: false,
    };

    // Unchanged snapshot (e.g. initial mount or volume scrub) must stay silent.
    assert.equal(getRemoteMediaStatusAnnouncement(base, { ...base }, t, 65), null);
    assert.equal(getRemoteMediaStatusAnnouncement(base, { ...base }, t, 80), null);

    // Host opt-in toggle off/on
    assert.equal(
      getRemoteMediaStatusAnnouncement(
        base,
        { ...base, allowRemoteMediaControl: false },
        t,
        65
      ),
      'Media & Volume: Disabled'
    );
    assert.equal(
      getRemoteMediaStatusAnnouncement(
        { allowRemoteMediaControl: false, status: null, title: '', muted: null },
        { allowRemoteMediaControl: true, status: null, title: '', muted: null },
        t,
        65
      ),
      'Media & Volume: Enabled'
    );

    // Playback status and track title updates
    assert.equal(
      getRemoteMediaStatusAnnouncement(
        { ...base, status: 'paused' },
        { ...base, status: 'playing' },
        t,
        65
      ),
      'Playing: Midnight City'
    );
    assert.equal(
      getRemoteMediaStatusAnnouncement(
        base,
        { ...base, title: 'Wait' },
        t,
        65
      ),
      'Playing: Wait'
    );
    assert.equal(
      getRemoteMediaStatusAnnouncement(
        base,
        { ...base, status: 'stopped', title: '' },
        t,
        65
      ),
      'Stopped'
    );

    // Mute / unmute updates
    assert.equal(
      getRemoteMediaStatusAnnouncement(
        base,
        { ...base, muted: true },
        t,
        65
      ),
      'Host volume level: Muted'
    );
    assert.equal(
      getRemoteMediaStatusAnnouncement(
        { ...base, muted: true },
        { ...base, muted: false },
        t,
        65
      ),
      'Host volume level: 65%'
    );

    // Initial hydration with muted=false should not emit a spurious unmute announcement
    assert.equal(
      getRemoteMediaStatusAnnouncement(
        { allowRemoteMediaControl: true, status: null, title: '', muted: null },
        { allowRemoteMediaControl: true, status: 'playing', title: 'Midnight City', muted: false },
        t,
        65
      ),
      'Playing: Midnight City'
    );
  });
});
