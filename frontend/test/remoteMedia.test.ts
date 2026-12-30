import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  clampVolumePercent,
  normalizePlaybackStatus,
  normalizeRemoteMediaState,
  resolveMediaErrorTranslationKey,
} from '../src/utils/remoteMedia.ts';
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
      volume: 100,
      muted: false,
      capabilities: { media: true, volume: false, platform: 'linux' },
      updatedAt: 1700000000000,
    });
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
