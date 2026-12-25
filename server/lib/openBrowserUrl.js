'use strict';

const { execFile: defaultExecFile } = require('node:child_process');

const PLATFORM_LAUNCHERS = {
  darwin: {
    label: 'macos',
    command: 'open',
    buildArgs: (url) => ['--', url],
  },
  win32: {
    label: 'windows',
    command: 'rundll32.exe',
    buildArgs: (url) => ['url.dll,FileProtocolHandler', url],
  },
  linux: {
    label: 'linux',
    command: 'xdg-open',
    buildArgs: (url) => [url],
  },
};

function openBrowserUrl(
  url,
  { platform = process.platform, execFile = defaultExecFile, onComplete } = {},
) {
  const launcher = Object.prototype.hasOwnProperty.call(
    PLATFORM_LAUNCHERS,
    platform,
  )
    ? PLATFORM_LAUNCHERS[platform]
    : null;
  if (!launcher) {
    return null;
  }

  const callback = typeof onComplete === 'function' ? onComplete : () => {};

  try {
    execFile(
      launcher.command,
      launcher.buildArgs(url),
      { windowsHide: true },
      callback,
    );
  } catch (err) {
    if (typeof onComplete === 'function') {
      onComplete(err);
    }
  }

  return launcher.label;
}

module.exports = {
  openBrowserUrl,
};
