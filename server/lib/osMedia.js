'use strict';

const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const VALID_MEDIA_ACTIONS = new Set([
  'play',
  'pause',
  'play_pause',
  'next',
  'previous',
]);

const MIN_POLL_INTERVAL_MS = 2000;
const DEFAULT_COMMAND_TIMEOUT_MS = 3500;

function clampVolume(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return null;
  }
  return Math.max(0, Math.min(100, Math.round(value)));
}

function normalizeMediaAction(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().toLowerCase();
  return VALID_MEDIA_ACTIONS.has(cleaned) ? cleaned : null;
}

function normalizePlaybackStatus(raw) {
  if (typeof raw !== 'string') return 'unknown';
  const cleaned = raw.trim().toLowerCase();
  if (cleaned === 'playing' || cleaned === '4') return 'playing';
  if (cleaned === 'paused' || cleaned === '5') return 'paused';
  if (
    cleaned === 'stopped' ||
    cleaned === 'closed' ||
    cleaned === '0' ||
    cleaned === '1' ||
    cleaned === '2' ||
    cleaned === '3'
  ) {
    return 'stopped';
  }
  return 'unknown';
}

function defaultWhichSync(binary) {
  if (!binary || typeof binary !== 'string') return null;
  const pathEnv = process.env.PATH || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts =
    process.platform === 'win32'
      ? (process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';').filter(Boolean)
      : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, binary + ext);
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        // continue searching PATH
      }
    }
  }
  return null;
}

function probeOsMediaCapabilities({
  platform = process.platform,
  whichSync = defaultWhichSync,
} = {}) {
  if (platform === 'darwin') {
    const hasOsascript = Boolean(whichSync('osascript'));
    return {
      media: hasOsascript,
      volume: hasOsascript,
      platform: 'darwin',
    };
  }
  if (platform === 'linux') {
    return {
      media: Boolean(whichSync('playerctl')),
      volume: Boolean(whichSync('pactl')),
      platform: 'linux',
    };
  }
  if (platform === 'win32') {
    const hasPs = Boolean(
      whichSync('powershell.exe') || whichSync('powershell'),
    );
    return {
      media: hasPs,
      volume: hasPs,
      platform: 'win32',
    };
  }
  return {
    media: false,
    volume: false,
    platform: String(platform || 'unknown'),
  };
}

// Fixed AppleScript snippets for macOS media transport and state.
const MAC_MEDIA_SCRIPTS = {
  play: 'if application "Spotify" is running then\ntell application "Spotify" to play\nelse if application "Music" is running then\ntell application "Music" to play\nend if',
  pause:
    'if application "Spotify" is running then\ntell application "Spotify" to pause\nelse if application "Music" is running then\ntell application "Music" to pause\nend if',
  play_pause:
    'if application "Spotify" is running then\ntell application "Spotify" to playpause\nelse if application "Music" is running then\ntell application "Music" to playpause\nend if',
  next: 'if application "Spotify" is running then\ntell application "Spotify" to next track\nelse if application "Music" is running then\ntell application "Music" to next track\nend if',
  previous:
    'if application "Spotify" is running then\ntell application "Spotify" to previous track\nelse if application "Music" is running then\ntell application "Music" to previous track\nend if',
};

const MAC_MEDIA_STATE_SCRIPT = [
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
].join('\n');

const MAC_VOLUME_STATE_SCRIPT =
  'set v to get volume settings\nreturn (output volume of v as string) & tab & (output muted of v as string)';

const LINUX_PLAYERCTL_ACTION = {
  play: 'play',
  pause: 'pause',
  play_pause: 'play-pause',
  next: 'next',
  previous: 'previous',
};

const WIN_MEDIA_METHODS = {
  play: 'TryPlayAsync',
  pause: 'TryPauseAsync',
  play_pause: 'TryTogglePlayPauseAsync',
  next: 'TrySkipNextAsync',
  previous: 'TrySkipPreviousAsync',
};

function buildWinMediaCommandScript(action) {
  const method = WIN_MEDIA_METHODS[action];
  if (!method) return null;
  return [
    '$null = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType=WindowsRuntime]',
    '$mgr = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync().GetAwaiter().GetResult()',
    '$sess = $mgr.GetCurrentSession()',
    `if ($sess) { $null = $sess.${method}().GetAwaiter().GetResult() }`,
  ].join('; ');
}

const WIN_MEDIA_STATE_SCRIPT = [
  '$null = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType=WindowsRuntime]',
  '$mgr = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync().GetAwaiter().GetResult()',
  '$sess = $mgr.GetCurrentSession()',
  'if (-not $sess) { Write-Output "stopped`t`t"; exit 0 }',
  '$info = $sess.GetPlaybackInfo()',
  '$props = $sess.TryGetMediaPropertiesAsync().GetAwaiter().GetResult()',
  '$st = if ($info) { [string]$info.PlaybackStatus } else { "unknown" }',
  '$t = if ($props -and $props.Title) { ($props.Title -replace "[`r`n`t]", " ") } else { "" }',
  '$a = if ($props -and $props.Artist) { ($props.Artist -replace "[`r`n`t]", " ") } else { "" }',
  'Write-Output "$st`t$t`t$a"',
].join('; ');

const WIN_AUDIO_CSHARP = [
  'using System;',
  'using System.Runtime.InteropServices;',
  'public class AbAudio {',
  '  [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class DevEnum {}',
  '  [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
  '  interface IMMDeviceEnumerator { int NotImpl(); int GetDefaultAudioEndpoint(int df, int role, out IMMDevice dev); }',
  '  [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
  '  interface IMMDevice { int Activate(ref Guid id, int ctx, IntPtr p, [MarshalAs(UnmanagedType.IUnknown)] out object iface); }',
  '  [ComImport, Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
  '  interface IAudioEndpointVolume {',
  '    int _0(); int _1(); int _2(); int _3();',
  '    int SetMasterVolumeLevelScalar(float level, Guid ctx);',
  '    int _5(); int GetMasterVolumeLevelScalar(out float level);',
  '    int _7(); int _8(); int _9(); int _10();',
  '    int SetMute([MarshalAs(UnmanagedType.Bool)] bool muted, Guid ctx);',
  '    int GetMute([MarshalAs(UnmanagedType.Bool)] out bool muted);',
  '  }',
  '  static IAudioEndpointVolume Ep() {',
  '    var en = (IMMDeviceEnumerator)(new DevEnum());',
  '    IMMDevice dev; en.GetDefaultAudioEndpoint(0, 1, out dev);',
  '    var iid = typeof(IAudioEndpointVolume).GUID;',
  '    object o; dev.Activate(ref iid, 23, IntPtr.Zero, out o);',
  '    return (IAudioEndpointVolume)o;',
  '  }',
  '  public static string Get() { var e = Ep(); float v; bool m; e.GetMasterVolumeLevelScalar(out v); e.GetMute(out m); return ((int)Math.Round(v * 100f)) + "\\t" + (m ? "true" : "false"); }',
  '  public static void SetVol(int pct) { Ep().SetMasterVolumeLevelScalar(Math.Max(0, Math.Min(100, pct)) / 100f, Guid.Empty); }',
  '  public static void SetMute(bool m) { Ep().SetMute(m, Guid.Empty); }',
  '  public static void ToggleMute() { var e = Ep(); bool m; e.GetMute(out m); e.SetMute(!m, Guid.Empty); }',
  '}',
].join('\n');

function buildWinAudioScript(callExpr) {
  return `Add-Type -TypeDefinition @'\n${WIN_AUDIO_CSHARP}\n'@; ${callExpr}`;
}

function buildMediaCommandArgs(platform, action) {
  const normalized = normalizeMediaAction(action);
  if (!normalized) return null;

  if (platform === 'darwin') {
    return {
      file: 'osascript',
      args: ['-e', MAC_MEDIA_SCRIPTS[normalized]],
    };
  }
  if (platform === 'linux') {
    return {
      file: 'playerctl',
      args: [LINUX_PLAYERCTL_ACTION[normalized]],
    };
  }
  if (platform === 'win32') {
    return {
      file: 'powershell.exe',
      args: [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        buildWinMediaCommandScript(normalized),
      ],
    };
  }
  return null;
}

function buildVolumeSetArgs(platform, volume) {
  const clamped = clampVolume(volume);
  if (clamped === null) return null;

  if (platform === 'darwin') {
    return {
      file: 'osascript',
      args: ['-e', `set volume output volume ${clamped}`],
    };
  }
  if (platform === 'linux') {
    return {
      file: 'pactl',
      args: ['set-sink-volume', '@DEFAULT_SINK@', `${clamped}%`],
    };
  }
  if (platform === 'win32') {
    return {
      file: 'powershell.exe',
      args: [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        buildWinAudioScript(`[AbAudio]::SetVol(${clamped})`),
      ],
    };
  }
  return null;
}

function buildVolumeMuteArgs(platform, muted) {
  const explicit = typeof muted === 'boolean' ? muted : null;

  if (platform === 'darwin') {
    const script =
      explicit === null
        ? 'set volume output muted (not (output muted of (get volume settings)))'
        : `set volume output muted ${explicit ? 'true' : 'false'}`;
    return {
      file: 'osascript',
      args: ['-e', script],
    };
  }
  if (platform === 'linux') {
    const arg = explicit === null ? 'toggle' : explicit ? '1' : '0';
    return {
      file: 'pactl',
      args: ['set-sink-mute', '@DEFAULT_SINK@', arg],
    };
  }
  if (platform === 'win32') {
    const callExpr =
      explicit === null
        ? '[AbAudio]::ToggleMute()'
        : `[AbAudio]::SetMute($${explicit ? 'true' : 'false'})`;
    return {
      file: 'powershell.exe',
      args: [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        buildWinAudioScript(callExpr),
      ],
    };
  }
  return null;
}

function buildMediaStateArgs(platform) {
  if (platform === 'darwin') {
    return {
      file: 'osascript',
      args: ['-e', MAC_MEDIA_STATE_SCRIPT],
    };
  }
  if (platform === 'linux') {
    return {
      file: 'playerctl',
      args: ['metadata', '--format', '{{status}}\t{{title}}\t{{artist}}'],
    };
  }
  if (platform === 'win32') {
    return {
      file: 'powershell.exe',
      args: [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        WIN_MEDIA_STATE_SCRIPT,
      ],
    };
  }
  return null;
}

function buildVolumeStateArgs(platform) {
  if (platform === 'darwin') {
    return [
      {
        file: 'osascript',
        args: ['-e', MAC_VOLUME_STATE_SCRIPT],
      },
    ];
  }
  if (platform === 'linux') {
    return [
      {
        file: 'pactl',
        args: ['get-sink-volume', '@DEFAULT_SINK@'],
      },
      {
        file: 'pactl',
        args: ['get-sink-mute', '@DEFAULT_SINK@'],
      },
    ];
  }
  if (platform === 'win32') {
    return [
      {
        file: 'powershell.exe',
        args: [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-Command',
          buildWinAudioScript('Write-Output ([AbAudio]::Get())'),
        ],
      },
    ];
  }
  return [];
}

function parseMediaStateOutput(stdout) {
  if (typeof stdout !== 'string' || !stdout.trim()) {
    return { status: 'stopped', title: '', artist: '' };
  }
  const firstLine = stdout.split(/\r?\n/)[0] || '';
  const parts = firstLine.split('\t');
  const status = normalizePlaybackStatus(parts[0] || '');
  const title = (parts[1] || '').trim().slice(0, 200);
  const artist = (parts[2] || '').trim().slice(0, 200);
  return { status, title, artist };
}

function parseTabVolumeOutput(stdout) {
  if (typeof stdout !== 'string' || !stdout.trim()) {
    return { volume: null, muted: null };
  }
  const firstLine = stdout.trim().split(/\r?\n/)[0] || '';
  const [rawVol, rawMuted] = firstLine.split('\t');
  const volNum = Number(String(rawVol || '').trim());
  const volume = Number.isFinite(volNum) ? clampVolume(volNum) : null;
  const mutedStr = String(rawMuted || '')
    .trim()
    .toLowerCase();
  const muted =
    mutedStr === 'true' || mutedStr === 'yes' || mutedStr === '1'
      ? true
      : mutedStr === 'false' || mutedStr === 'no' || mutedStr === '0'
        ? false
        : null;
  return { volume, muted };
}

function parsePactlVolumeOutput(stdout) {
  if (typeof stdout !== 'string') return null;
  const match = stdout.match(/(\d{1,3})\s*%/);
  if (!match) return null;
  return clampVolume(Number(match[1]));
}

function parsePactlMuteOutput(stdout) {
  if (typeof stdout !== 'string') return null;
  const lower = stdout.toLowerCase();
  if (lower.includes('yes')) return true;
  if (lower.includes('no')) return false;
  return null;
}

function defaultExecFileAsync(
  file,
  args,
  timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
) {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        timeout: timeoutMs,
        maxBuffer: 64 * 1024,
        windowsHide: true,
      },
      (err, stdout) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(typeof stdout === 'string' ? stdout : String(stdout || ''));
      },
    );
  });
}

function createOsMediaController({
  platform = process.platform,
  whichSync = defaultWhichSync,
  execFileAsync = defaultExecFileAsync,
  nowFn = Date.now,
  timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
} = {}) {
  const capabilities = probeOsMediaCapabilities({ platform, whichSync });

  function getCapabilities() {
    return { ...capabilities };
  }

  function buildDisabledState() {
    return {
      enabled: false,
      title: '',
      artist: '',
      status: 'stopped',
      volume: null,
      muted: null,
      capabilities: getCapabilities(),
      updatedAt: nowFn(),
    };
  }

  async function readState({ enabled = true } = {}) {
    if (!enabled) {
      return buildDisabledState();
    }

    let media = { status: 'stopped', title: '', artist: '' };
    let volume = null;
    let muted = null;

    if (capabilities.media) {
      const cmd = buildMediaStateArgs(platform);
      if (cmd) {
        try {
          const stdout = await execFileAsync(cmd.file, cmd.args, timeoutMs);
          media = parseMediaStateOutput(stdout);
        } catch {
          media = { status: 'stopped', title: '', artist: '' };
        }
      }
    }

    if (capabilities.volume) {
      const cmds = buildVolumeStateArgs(platform);
      if (platform === 'linux' && cmds.length === 2) {
        try {
          const volOut = await execFileAsync(
            cmds[0].file,
            cmds[0].args,
            timeoutMs,
          );
          volume = parsePactlVolumeOutput(volOut);
        } catch {
          volume = null;
        }
        try {
          const muteOut = await execFileAsync(
            cmds[1].file,
            cmds[1].args,
            timeoutMs,
          );
          muted = parsePactlMuteOutput(muteOut);
        } catch {
          muted = null;
        }
      } else if (cmds.length >= 1) {
        try {
          const out = await execFileAsync(
            cmds[0].file,
            cmds[0].args,
            timeoutMs,
          );
          const parsed = parseTabVolumeOutput(out);
          volume = parsed.volume;
          muted = parsed.muted;
        } catch {
          volume = null;
          muted = null;
        }
      }
    }

    return {
      enabled: true,
      title: media.title,
      artist: media.artist,
      status: media.status,
      volume,
      muted,
      capabilities: getCapabilities(),
      updatedAt: nowFn(),
    };
  }

  async function executeMediaCommand(action) {
    const normalized = normalizeMediaAction(action);
    if (!normalized) {
      return {
        ok: false,
        code: 'INVALID_ARGUMENT',
        reason: 'invalid_action',
        message: 'Unsupported media command action',
      };
    }
    if (!capabilities.media) {
      return {
        ok: false,
        code: 'CAPABILITY_UNAVAILABLE',
        reason: 'capability_unavailable',
        message: 'Media playback control is unavailable on this host',
      };
    }
    const cmd = buildMediaCommandArgs(platform, normalized);
    if (!cmd) {
      return {
        ok: false,
        code: 'CAPABILITY_UNAVAILABLE',
        reason: 'capability_unavailable',
        message: 'Media playback control is unavailable on this host',
      };
    }
    try {
      await execFileAsync(cmd.file, cmd.args, timeoutMs);
      const state = await readState({ enabled: true });
      return { ok: true, state };
    } catch {
      return {
        ok: false,
        code: 'EXECUTION_FAILED',
        reason: 'execution_failed',
        message: 'Failed to execute host media command',
      };
    }
  }

  async function setVolume(rawVolume) {
    const clamped = clampVolume(rawVolume);
    if (clamped === null) {
      return {
        ok: false,
        code: 'INVALID_ARGUMENT',
        reason: 'invalid_volume',
        message: 'Volume must be a number between 0 and 100',
      };
    }
    if (!capabilities.volume) {
      return {
        ok: false,
        code: 'CAPABILITY_UNAVAILABLE',
        reason: 'capability_unavailable',
        message: 'Volume control is unavailable on this host',
      };
    }
    const cmd = buildVolumeSetArgs(platform, clamped);
    if (!cmd) {
      return {
        ok: false,
        code: 'CAPABILITY_UNAVAILABLE',
        reason: 'capability_unavailable',
        message: 'Volume control is unavailable on this host',
      };
    }
    try {
      await execFileAsync(cmd.file, cmd.args, timeoutMs);
      const state = await readState({ enabled: true });
      return { ok: true, state };
    } catch {
      return {
        ok: false,
        code: 'EXECUTION_FAILED',
        reason: 'execution_failed',
        message: 'Failed to update host volume',
      };
    }
  }

  async function setMute(rawMuted) {
    if (
      rawMuted !== undefined &&
      rawMuted !== null &&
      typeof rawMuted !== 'boolean'
    ) {
      return {
        ok: false,
        code: 'INVALID_ARGUMENT',
        reason: 'invalid_mute',
        message: 'Mute value must be a boolean or omitted to toggle',
      };
    }
    if (!capabilities.volume) {
      return {
        ok: false,
        code: 'CAPABILITY_UNAVAILABLE',
        reason: 'capability_unavailable',
        message: 'Volume mute control is unavailable on this host',
      };
    }
    const cmd = buildVolumeMuteArgs(
      platform,
      typeof rawMuted === 'boolean' ? rawMuted : null,
    );
    if (!cmd) {
      return {
        ok: false,
        code: 'CAPABILITY_UNAVAILABLE',
        reason: 'capability_unavailable',
        message: 'Volume mute control is unavailable on this host',
      };
    }
    try {
      await execFileAsync(cmd.file, cmd.args, timeoutMs);
      const state = await readState({ enabled: true });
      return { ok: true, state };
    } catch {
      return {
        ok: false,
        code: 'EXECUTION_FAILED',
        reason: 'execution_failed',
        message: 'Failed to toggle host mute',
      };
    }
  }

  return {
    getCapabilities,
    buildDisabledState,
    readState,
    executeMediaCommand,
    setVolume,
    setMute,
  };
}

function mediaStateSignature(state) {
  if (!state || typeof state !== 'object') return '';
  return JSON.stringify({
    enabled: Boolean(state.enabled),
    title: state.title || '',
    artist: state.artist || '',
    status: state.status || 'unknown',
    volume: state.volume ?? null,
    muted: state.muted ?? null,
    media: Boolean(state.capabilities?.media),
    volCap: Boolean(state.capabilities?.volume),
  });
}

function createOsMediaPoller({
  controller,
  isEnabled,
  hasClients,
  broadcast,
  pollIntervalMs = MIN_POLL_INTERVAL_MS,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
} = {}) {
  const effectiveIntervalMs = Math.max(
    MIN_POLL_INTERVAL_MS,
    Number(pollIntervalMs) || MIN_POLL_INTERVAL_MS,
  );
  let timer = null;
  let stopped = false;
  let started = false;
  let pollInFlight = false;
  let lastSignature = '';

  function clearTimer() {
    if (timer) {
      clearTimeoutFn(timer);
      timer = null;
    }
  }

  function shouldPoll() {
    if (stopped || !started) return false;
    if (!isEnabled() || !hasClients()) return false;
    const caps = controller.getCapabilities();
    return Boolean(caps.media || caps.volume);
  }

  function emitIfChanged(state, force = false) {
    const sig = mediaStateSignature(state);
    if (force || sig !== lastSignature) {
      lastSignature = sig;
      broadcast({
        type: 'media_state_update',
        payload: state,
      });
    }
  }

  function scheduleNext() {
    clearTimer();
    if (!shouldPoll()) return;
    timer = setTimeoutFn(() => {
      timer = null;
      void runPoll();
    }, effectiveIntervalMs);
    if (timer && typeof timer.unref === 'function') {
      timer.unref();
    }
  }

  async function runPoll(force = false) {
    if (pollInFlight || !shouldPoll()) return;
    pollInFlight = true;
    try {
      const state = await controller.readState({ enabled: true });
      if (!stopped && isEnabled()) {
        emitIfChanged(state, force);
      }
    } catch {
      // Ignore transient OS tool errors so polling never crashes the server
    } finally {
      pollInFlight = false;
      if (shouldPoll()) {
        scheduleNext();
      }
    }
  }

  function start() {
    if (started) return;
    stopped = false;
    started = true;
    refresh();
  }

  function refresh({ forceBroadcast = false } = {}) {
    if (stopped || !started) return;
    if (!isEnabled()) {
      clearTimer();
      if (hasClients() && (forceBroadcast || lastSignature !== '')) {
        emitIfChanged(controller.buildDisabledState(), forceBroadcast);
      }
      return;
    }
    if (!hasClients()) {
      clearTimer();
      return;
    }
    if (!shouldPoll()) {
      clearTimer();
      emitIfChanged(
        {
          enabled: true,
          title: '',
          artist: '',
          status: 'stopped',
          volume: null,
          muted: null,
          capabilities: controller.getCapabilities(),
          updatedAt: Date.now(),
        },
        forceBroadcast,
      );
      return;
    }
    if (!timer && !pollInFlight) {
      void runPoll(forceBroadcast);
    }
  }

  function recordBroadcastState(state) {
    lastSignature = mediaStateSignature(state);
  }

  function stop() {
    stopped = true;
    started = false;
    clearTimer();
  }

  return {
    start,
    refresh,
    stop,
    recordBroadcastState,
    getEffectiveIntervalMs: () => effectiveIntervalMs,
  };
}

let defaultController = null;
let testControllerOverride = null;

function getOsMediaController() {
  if (testControllerOverride) return testControllerOverride;
  if (!defaultController) {
    defaultController = createOsMediaController();
  }
  return defaultController;
}

function setOsMediaControllerForTest(nextController) {
  testControllerOverride = nextController || null;
}

module.exports = {
  VALID_MEDIA_ACTIONS,
  MIN_POLL_INTERVAL_MS,
  clampVolume,
  normalizeMediaAction,
  normalizePlaybackStatus,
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
  mediaStateSignature,
  createOsMediaController,
  createOsMediaPoller,
  getOsMediaController,
  setOsMediaControllerForTest,
};
