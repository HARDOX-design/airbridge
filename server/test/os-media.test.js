'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  MIN_POLL_INTERVAL_MS,
  clampVolume,
  normalizeMediaAction,
  probeOsMediaCapabilities,
  buildMediaCommandArgs,
  buildVolumeSetArgs,
  buildVolumeMuteArgs,
  buildMediaStateArgs,
  buildVolumeStateArgs,
  parseMediaStateOutput,
  parseTabVolumeOutput,
  parsePactlVolumeOutput,
  parsePactlMuteOutput,
  createOsMediaController,
  createOsMediaPoller,
} = require('../lib/osMedia');

describe('osMedia helpers and OS adapter argument formatting', () => {
  it('clamps numeric volume inputs to 0..100 integers and rejects non-numbers', () => {
    assert.equal(clampVolume(0), 0);
    assert.equal(clampVolume(100), 100);
    assert.equal(clampVolume(42.6), 43);
    assert.equal(clampVolume(-15), 0);
    assert.equal(clampVolume(180), 100);
    assert.equal(clampVolume('50'), null);
    assert.equal(clampVolume(NaN), null);
    assert.equal(clampVolume(Infinity), null);
    assert.equal(clampVolume(null), null);
  });

  it('validates allowlisted media actions only', () => {
    assert.equal(normalizeMediaAction('play'), 'play');
    assert.equal(normalizeMediaAction(' PAUSE '), 'pause');
    assert.equal(normalizeMediaAction('play_pause'), 'play_pause');
    assert.equal(normalizeMediaAction('next'), 'next');
    assert.equal(normalizeMediaAction('previous'), 'previous');
    assert.equal(normalizeMediaAction('stop; rm -rf /'), null);
    assert.equal(normalizeMediaAction(''), null);
    assert.equal(normalizeMediaAction(123), null);
  });

  it('probes partial Linux capabilities cleanly when binaries are missing', () => {
    const onlyVolume = probeOsMediaCapabilities({
      platform: 'linux',
      whichSync: (bin) => (bin === 'pactl' ? '/usr/bin/pactl' : null),
    });
    assert.deepEqual(onlyVolume, {
      media: false,
      volume: true,
      platform: 'linux',
    });

    const onlyMedia = probeOsMediaCapabilities({
      platform: 'linux',
      whichSync: (bin) => (bin === 'playerctl' ? '/usr/bin/playerctl' : null),
    });
    assert.deepEqual(onlyMedia, {
      media: true,
      volume: false,
      platform: 'linux',
    });

    const none = probeOsMediaCapabilities({
      platform: 'linux',
      whichSync: () => null,
    });
    assert.deepEqual(none, {
      media: false,
      volume: false,
      platform: 'linux',
    });

    const unsupported = probeOsMediaCapabilities({
      platform: 'freebsd',
      whichSync: () => '/usr/bin/anything',
    });
    assert.deepEqual(unsupported, {
      media: false,
      volume: false,
      platform: 'freebsd',
    });
  });

  it('builds safe fixed allowlisted args for macOS, Linux, and Windows', () => {
    // macOS
    const macPlay = buildMediaCommandArgs('darwin', 'play_pause');
    assert.equal(macPlay.file, 'osascript');
    assert.equal(macPlay.args[0], '-e');
    assert.match(macPlay.args[1], /playpause/);

    const macVol = buildVolumeSetArgs('darwin', 140);
    assert.deepEqual(macVol, {
      file: 'osascript',
      args: ['-e', 'set volume output volume 100'],
    });

    const macMute = buildVolumeMuteArgs('darwin', true);
    assert.deepEqual(macMute, {
      file: 'osascript',
      args: ['-e', 'set volume output muted true'],
    });

    const macToggle = buildVolumeMuteArgs('darwin', null);
    assert.equal(macToggle.file, 'osascript');
    assert.match(macToggle.args[1], /not \(output muted/);

    // Linux
    assert.deepEqual(buildMediaCommandArgs('linux', 'play_pause'), {
      file: 'playerctl',
      args: ['play-pause'],
    });
    assert.deepEqual(buildMediaCommandArgs('linux', 'next'), {
      file: 'playerctl',
      args: ['next'],
    });
    assert.deepEqual(buildVolumeSetArgs('linux', -10), {
      file: 'pactl',
      args: ['set-sink-volume', '@DEFAULT_SINK@', '0%'],
    });
    assert.deepEqual(buildVolumeMuteArgs('linux', false), {
      file: 'pactl',
      args: ['set-sink-mute', '@DEFAULT_SINK@', '0'],
    });
    assert.deepEqual(buildVolumeMuteArgs('linux', null), {
      file: 'pactl',
      args: ['set-sink-mute', '@DEFAULT_SINK@', 'toggle'],
    });

    // Windows
    const winNext = buildMediaCommandArgs('win32', 'next');
    assert.equal(winNext.file, 'powershell.exe');
    assert.equal(winNext.args[0], '-NoProfile');
    assert.match(winNext.args[5], /TrySkipNextAsync/);

    const winVol = buildVolumeSetArgs('win32', 73);
    assert.equal(winVol.file, 'powershell.exe');
    assert.match(winVol.args[5], /SetVol\(73\)/);

    const winMute = buildVolumeMuteArgs('win32', true);
    assert.equal(winMute.file, 'powershell.exe');
    assert.match(winMute.args[5], /SetMute\(\$true\)/);

    // State commands
    assert.equal(buildMediaStateArgs('linux').file, 'playerctl');
    assert.equal(buildVolumeStateArgs('linux').length, 2);
    assert.equal(buildVolumeStateArgs('darwin').length, 1);
    assert.equal(buildVolumeStateArgs('win32').length, 1);
  });

  it('builds exact macOS AppleScript transport and state scripts', () => {
    const expectedActions = {
      play: 'play',
      pause: 'pause',
      play_pause: 'playpause',
      next: 'next track',
      previous: 'previous track',
    };

    for (const [action, verb] of Object.entries(expectedActions)) {
      assert.deepEqual(buildMediaCommandArgs('darwin', action), {
        file: 'osascript',
        args: [
          '-e',
          `if application "Spotify" is running then\ntell application "Spotify" to ${verb}\nelse if application "Music" is running then\ntell application "Music" to ${verb}\nend if`,
        ],
      });
    }

    assert.deepEqual(buildMediaStateArgs('darwin'), {
      file: 'osascript',
      args: [
        '-e',
        [
          'if application "Spotify" is running then',
          '  tell application "Spotify"',
          '    set st to player state as string',
          '    set t to ""',
          '    set a to ""',
          '    try',
          '      set t to name of current track as string',
          '      set a to artist of current track as string',
          '    end try',
          '    return st & tab & t & tab & a',
          '  end tell',
          'else if application "Music" is running then',
          '  tell application "Music"',
          '    set st to player state as string',
          '    set t to ""',
          '    set a to ""',
          '    try',
          '      set t to name of current track as string',
          '      set a to artist of current track as string',
          '    end try',
          '    return st & tab & t & tab & a',
          '  end tell',
          'else',
          '  return "stopped\t\t"',
          'end if',
        ].join('\n'),
      ],
    });
  });

  it('builds exact Windows PowerShell flags across all command and state builders', () => {
    const expectedPrefix = [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
    ];

    const winPlay = buildMediaCommandArgs('win32', 'play');
    assert.equal(winPlay.file, 'powershell.exe');
    assert.deepEqual(winPlay.args.slice(0, 5), expectedPrefix);
    assert.equal(winPlay.args.length, 6);
    assert.match(winPlay.args[5], /TryPlayAsync/);

    const winVol = buildVolumeSetArgs('win32', 42);
    assert.equal(winVol.file, 'powershell.exe');
    assert.deepEqual(winVol.args.slice(0, 5), expectedPrefix);
    assert.equal(winVol.args.length, 6);
    assert.match(winVol.args[5], /\[AbAudio\]::SetVol\(42\)$/);

    const winMuteTrue = buildVolumeMuteArgs('win32', true);
    assert.equal(winMuteTrue.file, 'powershell.exe');
    assert.deepEqual(winMuteTrue.args.slice(0, 5), expectedPrefix);
    assert.equal(winMuteTrue.args.length, 6);
    assert.match(winMuteTrue.args[5], /\[AbAudio\]::SetMute\(\$true\)$/);

    const winMuteToggle = buildVolumeMuteArgs('win32', null);
    assert.equal(winMuteToggle.file, 'powershell.exe');
    assert.deepEqual(winMuteToggle.args.slice(0, 5), expectedPrefix);
    assert.equal(winMuteToggle.args.length, 6);
    assert.match(winMuteToggle.args[5], /\[AbAudio\]::ToggleMute\(\)$/);

    const winMediaState = buildMediaStateArgs('win32');
    assert.equal(winMediaState.file, 'powershell.exe');
    assert.deepEqual(winMediaState.args.slice(0, 5), expectedPrefix);
    assert.equal(winMediaState.args.length, 6);
    assert.match(winMediaState.args[5], /Write-Output "\$st`t\$t`t\$a"$/);

    const winVolState = buildVolumeStateArgs('win32');
    assert.equal(winVolState.length, 1);
    assert.equal(winVolState[0].file, 'powershell.exe');
    assert.deepEqual(winVolState[0].args.slice(0, 5), expectedPrefix);
    assert.equal(winVolState[0].args.length, 6);
    assert.match(
      winVolState[0].args[5],
      /Write-Output \(\[AbAudio\]::Get\(\)\)$/,
    );
  });

  it('returns exact INVALID_ARGUMENT, CAPABILITY_UNAVAILABLE, and EXECUTION_FAILED envelopes for controller commands', async () => {
    const unavailableCalls = [];
    const unavailableController = createOsMediaController({
      platform: 'linux',
      whichSync: () => null,
      execFileAsync: async (...args) => {
        unavailableCalls.push(args);
        return '';
      },
      nowFn: () => 1700000000000,
    });

    assert.deepEqual(await unavailableController.executeMediaCommand('stop'), {
      ok: false,
      code: 'INVALID_ARGUMENT',
      reason: 'invalid_action',
      message: 'Unsupported media command action',
    });
    assert.deepEqual(await unavailableController.setVolume('50'), {
      ok: false,
      code: 'INVALID_ARGUMENT',
      reason: 'invalid_volume',
      message: 'Volume must be a number between 0 and 100',
    });
    assert.deepEqual(await unavailableController.setMute('yes'), {
      ok: false,
      code: 'INVALID_ARGUMENT',
      reason: 'invalid_mute',
      message: 'Mute value must be a boolean or omitted to toggle',
    });

    assert.deepEqual(await unavailableController.executeMediaCommand('play'), {
      ok: false,
      code: 'CAPABILITY_UNAVAILABLE',
      reason: 'capability_unavailable',
      message: 'Media playback control is unavailable on this host',
    });
    assert.deepEqual(await unavailableController.setVolume(50), {
      ok: false,
      code: 'CAPABILITY_UNAVAILABLE',
      reason: 'capability_unavailable',
      message: 'Volume control is unavailable on this host',
    });
    assert.deepEqual(await unavailableController.setMute(true), {
      ok: false,
      code: 'CAPABILITY_UNAVAILABLE',
      reason: 'capability_unavailable',
      message: 'Volume mute control is unavailable on this host',
    });
    assert.deepEqual(await unavailableController.setMute(), {
      ok: false,
      code: 'CAPABILITY_UNAVAILABLE',
      reason: 'capability_unavailable',
      message: 'Volume mute control is unavailable on this host',
    });
    assert.equal(unavailableCalls.length, 0);

    const failingController = createOsMediaController({
      platform: 'linux',
      whichSync: (bin) =>
        bin === 'playerctl' || bin === 'pactl' ? `/usr/bin/${bin}` : null,
      execFileAsync: async () => {
        throw new Error('command failed');
      },
      nowFn: () => 1700000000000,
    });

    assert.deepEqual(await failingController.executeMediaCommand('play'), {
      ok: false,
      code: 'EXECUTION_FAILED',
      reason: 'execution_failed',
      message: 'Failed to execute host media command',
    });
    assert.deepEqual(await failingController.setVolume(50), {
      ok: false,
      code: 'EXECUTION_FAILED',
      reason: 'execution_failed',
      message: 'Failed to update host volume',
    });
    assert.deepEqual(await failingController.setMute(false), {
      ok: false,
      code: 'EXECUTION_FAILED',
      reason: 'execution_failed',
      message: 'Failed to toggle host mute',
    });
  });

  it('parses media and volume outputs across platforms', () => {
    assert.deepEqual(
      parseMediaStateOutput('Playing\tBohemian Rhapsody\tQueen\n'),
      { status: 'playing', title: 'Bohemian Rhapsody', artist: 'Queen' },
    );
    assert.deepEqual(parseMediaStateOutput('Paused\tTrack 1\tArtist 1'), {
      status: 'paused',
      title: 'Track 1',
      artist: 'Artist 1',
    });
    assert.deepEqual(parseMediaStateOutput(''), {
      status: 'stopped',
      title: '',
      artist: '',
    });

    assert.deepEqual(parseTabVolumeOutput('65\tfalse\n'), {
      volume: 65,
      muted: false,
    });
    assert.deepEqual(parseTabVolumeOutput('0\ttrue'), {
      volume: 0,
      muted: true,
    });

    assert.equal(
      parsePactlVolumeOutput(
        'Volume: front-left: 42598 /  65% / -11.23 dB, front-right: 42598 /  65% / -11.23 dB',
      ),
      65,
    );
    assert.equal(parsePactlMuteOutput('Mute: yes\n'), true);
    assert.equal(parsePactlMuteOutput('Mute: no\n'), false);
  });

  it('controller degrades cleanly when OS binaries are unavailable', async () => {
    const controller = createOsMediaController({
      platform: 'linux',
      whichSync: (bin) => (bin === 'pactl' ? '/usr/bin/pactl' : null),
      execFileAsync: async (file, args) => {
        if (file === 'pactl' && args[0] === 'get-sink-volume') {
          return 'Volume: front-left: 32768 /  50% / -18.06 dB\n';
        }
        if (file === 'pactl' && args[0] === 'get-sink-mute') {
          return 'Mute: no\n';
        }
        return '';
      },
      nowFn: () => 1700000000000,
    });

    const mediaRes = await controller.executeMediaCommand('play');
    assert.equal(mediaRes.ok, false);
    assert.equal(mediaRes.code, 'CAPABILITY_UNAVAILABLE');

    const volRes = await controller.setVolume(50);
    assert.equal(volRes.ok, true);
    assert.equal(volRes.state.volume, 50);
    assert.equal(volRes.state.muted, false);
    assert.equal(volRes.state.capabilities.media, false);
    assert.equal(volRes.state.capabilities.volume, true);
  });

  it('poller enforces >= 2s interval and only polls when enabled and peers connected', async () => {
    let enabled = false;
    let clients = 0;
    let pollReads = 0;
    const broadcasts = [];
    const scheduled = [];

    const controller = {
      getCapabilities: () => ({ media: true, volume: true, platform: 'linux' }),
      buildDisabledState: () => ({
        enabled: false,
        title: '',
        artist: '',
        status: 'stopped',
        volume: null,
        muted: null,
        capabilities: { media: true, volume: true, platform: 'linux' },
        updatedAt: 1,
      }),
      readState: async () => {
        pollReads += 1;
        return {
          enabled: true,
          title: `Song ${pollReads}`,
          artist: 'Artist',
          status: 'playing',
          volume: 55,
          muted: false,
          capabilities: { media: true, volume: true, platform: 'linux' },
          updatedAt: pollReads,
        };
      },
    };

    const poller = createOsMediaPoller({
      controller,
      isEnabled: () => enabled,
      hasClients: () => clients > 0,
      broadcast: (msg) => broadcasts.push(msg),
      pollIntervalMs: 500, // should be clamped to MIN_POLL_INTERVAL_MS (2000)
      setTimeoutFn: (fn, delay) => {
        const handle = { fn, delay, cleared: false };
        scheduled.push(handle);
        return handle;
      },
      clearTimeoutFn: (handle) => {
        if (handle) handle.cleared = true;
      },
    });

    assert.equal(poller.getEffectiveIntervalMs(), MIN_POLL_INTERVAL_MS);

    // Disabled and 0 clients -> no poll
    poller.start();
    assert.equal(pollReads, 0);
    assert.equal(scheduled.length, 0);

    // Enable with 0 clients -> still no poll
    enabled = true;
    poller.refresh();
    assert.equal(pollReads, 0);

    // Connect a peer -> polls once and schedules next >= 2000ms
    clients = 1;
    poller.refresh();
    await new Promise((r) => setImmediate(r));
    assert.equal(pollReads, 1);
    assert.equal(broadcasts.length, 1);
    assert.equal(broadcasts[0].type, 'media_state_update');
    assert.equal(broadcasts[0].payload.title, 'Song 1');
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0].delay, MIN_POLL_INTERVAL_MS);

    // Disable while peer connected -> clears timer and broadcasts disabled state
    enabled = false;
    poller.refresh({ forceBroadcast: true });
    assert.equal(scheduled[0].cleared, true);
    assert.equal(broadcasts[broadcasts.length - 1].payload.enabled, false);

    poller.stop();
  });
});
