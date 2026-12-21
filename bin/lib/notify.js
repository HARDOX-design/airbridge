'use strict';

const { execFile } = require('node:child_process');

function runBestEffort(command, args, options = {}) {
  return new Promise((resolve) => {
    try {
      const child = execFile(
        command,
        args,
        {
          timeout: 3000,
          windowsHide: true,
          ...options,
        },
        () => {
          resolve();
        },
      );
      child.on('error', () => resolve());
    } catch {
      resolve();
    }
  });
}

async function sendDesktopNotification(
  title,
  message,
  platform = process.platform,
) {
  const safeTitle = String(title || 'AirBridge').slice(0, 120);
  const safeMessage = String(message || '').slice(0, 300);

  if (platform === 'darwin') {
    await runBestEffort('/usr/bin/osascript', [
      '-e',
      'on run argv',
      '-e',
      'display notification (item 2 of argv) with title (item 1 of argv)',
      '-e',
      'end run',
      '--',
      safeTitle,
      safeMessage,
    ]);
    return;
  }

  if (platform === 'linux') {
    await runBestEffort('notify-send', [
      '--app-name=AirBridge',
      '--',
      safeTitle,
      safeMessage,
    ]);
    return;
  }

  if (platform === 'win32') {
    const psScript = [
      'Add-Type -AssemblyName System.Windows.Forms;',
      '$n = New-Object System.Windows.Forms.NotifyIcon;',
      '$n.Icon = [System.Drawing.SystemIcons]::Information;',
      '$n.BalloonTipTitle = $env:AIRBRIDGE_NOTIFY_TITLE;',
      '$n.BalloonTipText = $env:AIRBRIDGE_NOTIFY_MESSAGE;',
      '$n.Visible = $true;',
      '$n.ShowBalloonTip(4000);',
      'Start-Sleep -Milliseconds 4200;',
      '$n.Dispose();',
    ].join(' ');

    await runBestEffort(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-WindowStyle',
        'Hidden',
        '-Command',
        psScript,
      ],
      {
        timeout: 6000,
        env: {
          ...process.env,
          AIRBRIDGE_NOTIFY_TITLE: safeTitle,
          AIRBRIDGE_NOTIFY_MESSAGE: safeMessage,
        },
      },
    );
  }
}

module.exports = {
  sendDesktopNotification,
};
