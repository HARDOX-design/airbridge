import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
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
import { isCapabilitySupported } from '../src/utils/serverCapabilities.ts';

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
});
