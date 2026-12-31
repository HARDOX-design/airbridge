'use strict';

const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const VALID_HOST_COMMAND_PRESETS = Object.freeze([
  'lock',
  'sleep',
  'display_off',
]);

const VALID_HOST_COMMAND_PRESET_SET = new Set(VALID_HOST_COMMAND_PRESETS);

const PRESET_TO_SETTING_KEY = Object.freeze({
  lock: 'lock',
  sleep: 'sleep',
  display_off: 'displayOff',
});

const DEFAULT_REMOTE_HOST_COMMAND_PRESETS = Object.freeze({
  lock: false,
  sleep: false,
  displayOff: false,
});

const DEFAULT_COMMAND_TIMEOUT_MS = 5000;

const MAC_CGSESSION_PATH =
  '/System/Library/CoreServices/Menu Extras/User.menu/Contents/Resources/CGSession';

// Fixed PowerShell snippet to power off monitors via Win32 SendMessage(HWND_BROADCAST, WM_SYSCOMMAND, SC_MONITORPOWER, 2).
// Hardcoded string with zero user input.
const WIN_DISPLAY_OFF_SCRIPT =
  'Add-Type -TypeDefinition \'using System; using System.Runtime.InteropServices; public class AirBridgeDisplay { [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam); }\'; [AirBridgeDisplay]::SendMessage([IntPtr](-1), 0x0112, [IntPtr]0xF170, [IntPtr]2) | Out-Null';

const MAC_LOCK_APPLESCRIPT =
  'tell application "System Events" to keystroke "q" using {control down, command down}';

function normalizeHostCommandPreset(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().toLowerCase();
  return VALID_HOST_COMMAND_PRESET_SET.has(cleaned) ? cleaned : null;
}

function normalizeRemoteHostCommandPresets(
  raw,
  fallback = DEFAULT_REMOTE_HOST_COMMAND_PRESETS,
) {
  const base =
    fallback && typeof fallback === 'object'
      ? fallback
      : DEFAULT_REMOTE_HOST_COMMAND_PRESETS;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      lock: base.lock === true,
      sleep: base.sleep === true,
      displayOff: base.displayOff === true,
    };
  }
  return {
    lock: typeof raw.lock === 'boolean' ? raw.lock : base.lock === true,
    sleep: typeof raw.sleep === 'boolean' ? raw.sleep : base.sleep === true,
    displayOff:
      typeof raw.displayOff === 'boolean'
        ? raw.displayOff
        : base.displayOff === true,
  };
}

function isPresetAllowedBySettings(roomSettings, preset) {
  const normalizedPreset = normalizeHostCommandPreset(preset);
  if (!normalizedPreset) return false;
  if (!roomSettings || roomSettings.allowRemoteHostCommands !== true) {
    return false;
  }
  const presets = normalizeRemoteHostCommandPresets(
    roomSettings.remoteHostCommandPresets,
  );
  const key = PRESET_TO_SETTING_KEY[normalizedPreset];
  return Boolean(key && presets[key] === true);
}

function defaultWhichSync(binary, { platform = process.platform } = {}) {
  if (!binary || typeof binary !== 'string') return null;
  if (path.isAbsolute(binary)) {
    try {
      fs.accessSync(binary, fs.constants.X_OK);
      return binary;
    } catch {
      return null;
    }
  }
  const pathEnv = process.env.PATH || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts =
    platform === 'win32'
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

function resolveCommandSpecForPreset(
  preset,
  { platform = process.platform, whichSync = defaultWhichSync } = {},
) {
  const normalized = normalizeHostCommandPreset(preset);
  if (!normalized) return null;

  const findBin = (name) => whichSync(name, { platform });

  if (platform === 'darwin') {
    if (normalized === 'lock') {
      const cgSession = findBin(MAC_CGSESSION_PATH);
      if (cgSession) {
        return { file: cgSession, args: ['-suspend'] };
      }
      const osascript = findBin('osascript');
      if (osascript) {
        return { file: osascript, args: ['-e', MAC_LOCK_APPLESCRIPT] };
      }
      return null;
    }
    if (normalized === 'sleep') {
      const pmset = findBin('pmset');
      return pmset ? { file: pmset, args: ['sleepnow'] } : null;
    }
    if (normalized === 'display_off') {
      const pmset = findBin('pmset');
      return pmset ? { file: pmset, args: ['displaysleepnow'] } : null;
    }
    return null;
  }

  if (platform === 'win32') {
    if (normalized === 'lock') {
      const rundll = findBin('rundll32.exe') || findBin('rundll32');
      return rundll
        ? { file: rundll, args: ['user32.dll,LockWorkStation'] }
        : null;
    }
    if (normalized === 'sleep') {
      const rundll = findBin('rundll32.exe') || findBin('rundll32');
      return rundll
        ? { file: rundll, args: ['powrprof.dll,SetSuspendState', '0,1,0'] }
        : null;
    }
    if (normalized === 'display_off') {
      const ps = findBin('powershell.exe') || findBin('powershell');
      return ps
        ? {
            file: ps,
            args: [
              '-NoProfile',
              '-NonInteractive',
              '-Command',
              WIN_DISPLAY_OFF_SCRIPT,
            ],
          }
        : null;
    }
    return null;
  }

  if (platform === 'linux') {
    if (normalized === 'lock') {
      const loginctl = findBin('loginctl');
      if (loginctl) return { file: loginctl, args: ['lock-session'] };
      const xdgScreensaver = findBin('xdg-screensaver');
      if (xdgScreensaver) return { file: xdgScreensaver, args: ['lock'] };
      const gnomeScreensaver = findBin('gnome-screensaver-command');
      if (gnomeScreensaver) return { file: gnomeScreensaver, args: ['-l'] };
      const dmTool = findBin('dm-tool');
      if (dmTool) return { file: dmTool, args: ['lock'] };
      return null;
    }
    if (normalized === 'sleep') {
      const systemctl = findBin('systemctl');
      if (systemctl) return { file: systemctl, args: ['suspend'] };
      const loginctl = findBin('loginctl');
      if (loginctl) return { file: loginctl, args: ['suspend'] };
      return null;
    }
    if (normalized === 'display_off') {
      const xset = findBin('xset');
      if (xset) return { file: xset, args: ['dpms', 'force', 'off'] };
      const hyprctl = findBin('hyprctl');
      if (hyprctl) return { file: hyprctl, args: ['dispatch', 'dpms', 'off'] };
      const swaymsg = findBin('swaymsg');
      if (swaymsg)
        return { file: swaymsg, args: ['output', '*', 'dpms', 'off'] };
      return null;
    }
    return null;
  }

  return null;
}

function probeRemoteHostCommandCapabilities({
  platform = process.platform,
  whichSync = defaultWhichSync,
} = {}) {
  const supportedPresets = [];
  for (const preset of VALID_HOST_COMMAND_PRESETS) {
    if (resolveCommandSpecForPreset(preset, { platform, whichSync })) {
      supportedPresets.push(preset);
    }
  }
  return {
    platform: String(platform || 'unknown'),
    supportedPresets,
  };
}

function createRemoteHostCommandExecutor({
  platform = process.platform,
  whichSync = defaultWhichSync,
  execFileImpl = execFile,
  timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
} = {}) {
  function getSupportedPresets() {
    return probeRemoteHostCommandCapabilities({ platform, whichSync })
      .supportedPresets;
  }

  function executePreset(rawPreset) {
    const preset = normalizeHostCommandPreset(rawPreset);
    if (!preset) {
      const err = new Error('Invalid host command preset');
      err.code = 'INVALID_PRESET';
      return Promise.reject(err);
    }

    const spec = resolveCommandSpecForPreset(preset, { platform, whichSync });
    if (!spec) {
      const err = new Error('Host command preset is not supported on this OS');
      err.code = 'PRESET_UNSUPPORTED';
      return Promise.reject(err);
    }

    return new Promise((resolve, reject) => {
      execFileImpl(
        spec.file,
        spec.args,
        {
          shell: false,
          timeout: timeoutMs,
          windowsHide: true,
        },
        (error) => {
          if (error) {
            const wrapped = new Error('Failed to execute host command preset');
            wrapped.code = 'EXECUTION_FAILED';
            wrapped.cause = error;
            reject(wrapped);
            return;
          }
          resolve({ preset, executedAt: Date.now() });
        },
      );
    });
  }

  return {
    getSupportedPresets,
    executePreset,
    resolveCommandSpec: (preset) =>
      resolveCommandSpecForPreset(preset, { platform, whichSync }),
  };
}

module.exports = {
  VALID_HOST_COMMAND_PRESETS,
  PRESET_TO_SETTING_KEY,
  DEFAULT_REMOTE_HOST_COMMAND_PRESETS,
  DEFAULT_COMMAND_TIMEOUT_MS,
  normalizeHostCommandPreset,
  normalizeRemoteHostCommandPresets,
  isPresetAllowedBySettings,
  resolveCommandSpecForPreset,
  probeRemoteHostCommandCapabilities,
  createRemoteHostCommandExecutor,
};
