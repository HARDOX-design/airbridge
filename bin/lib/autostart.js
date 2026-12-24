'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');

const SUPPORTED_PLATFORMS = new Set(['darwin', 'win32', 'linux']);
const MAC_LAUNCH_AGENT_LABEL = 'com.airbridge.server';
const LINUX_SYSTEMD_UNIT_NAME = 'airbridge.service';
const LINUX_DESKTOP_ENTRY_NAME = 'airbridge.desktop';
const WINDOWS_STARTUP_SCRIPT_NAME = 'AirBridge.vbs';

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function escapeVbsString(value) {
  return String(value).replace(/"/g, '""');
}

function escapeDesktopExecArg(value) {
  const escaped = String(value).replace(/([\\"`$])/g, '\\$1');
  return `"${escaped}"`;
}

function escapeSystemdArg(value) {
  const escaped = String(value).replace(/([\\"])/g, '\\$1');
  return `"${escaped}"`;
}

function runExecFile(execFileImpl, command, args) {
  return new Promise((resolve, reject) => {
    execFileImpl(
      command,
      args,
      { windowsHide: true, timeout: 10000 },
      (err, stdout, stderr) => {
        if (err) {
          err.stdout = stdout;
          err.stderr = stderr;
          reject(err);
          return;
        }
        resolve({ stdout, stderr });
      },
    );
  });
}

async function pathExists(filePath) {
  try {
    await fs.promises.lstat(filePath);
    return true;
  } catch {
    return false;
  }
}

async function removeIfExists(filePath, { recursive = false } = {}) {
  try {
    await fs.promises.lstat(filePath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return false;
    throw err;
  }
  await fs.promises.rm(filePath, { recursive, force: true });
  return true;
}

function resolveAutostartTarget(options = {}) {
  const platform = options.platform || process.platform;
  if (!SUPPORTED_PLATFORMS.has(platform)) {
    throw new Error(
      `Unsupported platform "${platform}". Supported platforms: darwin, win32, linux.`,
    );
  }

  const homeDir = options.homeDir || os.homedir();
  const projectRoot = options.projectRoot || path.resolve(__dirname, '../..');
  const nodePath = options.nodePath || process.execPath;
  const serverPath =
    options.serverPath || path.join(projectRoot, 'server', 'index.js');

  if (platform === 'darwin') {
    const launchAgentsDir = path.join(homeDir, 'Library', 'LaunchAgents');
    const plistPath = path.join(
      launchAgentsDir,
      `${MAC_LAUNCH_AGENT_LABEL}.plist`,
    );
    const logDir = path.join(homeDir, 'Library', 'Logs', 'AirBridge');
    const logPath = path.join(logDir, 'airbridge.log');
    return {
      platform,
      method: 'launchd',
      targetDir: launchAgentsDir,
      targetPath: plistPath,
      logDir,
      logPath,
      nodePath,
      serverPath,
      projectRoot,
    };
  }

  if (platform === 'win32') {
    const appDataDir =
      options.appDataDir ||
      process.env.APPDATA ||
      path.join(homeDir, 'AppData', 'Roaming');
    const startupDir = path.join(
      appDataDir,
      'Microsoft',
      'Windows',
      'Start Menu',
      'Programs',
      'Startup',
    );
    const vbsPath = path.join(startupDir, WINDOWS_STARTUP_SCRIPT_NAME);
    return {
      platform,
      method: 'windows-startup',
      targetDir: startupDir,
      targetPath: vbsPath,
      nodePath,
      serverPath,
      projectRoot,
    };
  }

  const xdgConfigHome =
    options.xdgConfigHome ||
    (options.homeDir
      ? path.join(homeDir, '.config')
      : process.env.XDG_CONFIG_HOME || path.join(homeDir, '.config'));
  const systemdUserDir = path.join(xdgConfigHome, 'systemd', 'user');
  const systemdUnitPath = path.join(systemdUserDir, LINUX_SYSTEMD_UNIT_NAME);
  const autostartDir = path.join(xdgConfigHome, 'autostart');
  const desktopEntryPath = path.join(autostartDir, LINUX_DESKTOP_ENTRY_NAME);

  return {
    platform,
    method: 'systemd',
    targetDir: systemdUserDir,
    targetPath: systemdUnitPath,
    systemdUserDir,
    systemdUnitPath,
    autostartDir,
    desktopEntryPath,
    nodePath,
    serverPath,
    projectRoot,
  };
}

function buildMacLaunchAgentPlist(target) {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${escapeXml(MAC_LAUNCH_AGENT_LABEL)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    `    <string>${escapeXml(target.nodePath)}</string>`,
    `    <string>${escapeXml(target.serverPath)}</string>`,
    '    <string>--hidden</string>',
    '  </array>',
    '  <key>WorkingDirectory</key>',
    `  <string>${escapeXml(target.projectRoot)}</string>`,
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    '    <key>AUTO_OPEN</key>',
    '    <string>false</string>',
    '    <key>PATH</key>',
    '    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>',
    '  </dict>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <true/>',
    '  <key>StandardOutPath</key>',
    `  <string>${escapeXml(target.logPath)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${escapeXml(target.logPath)}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

function buildWindowsStartupVbs(target) {
  const escapedRoot = escapeVbsString(target.projectRoot);
  const escapedNode = escapeVbsString(target.nodePath);
  const escapedServer = escapeVbsString(target.serverPath);
  return [
    'Option Explicit',
    'Dim WshShell, procEnv, cmd',
    'Set WshShell = CreateObject("WScript.Shell")',
    `WshShell.CurrentDirectory = "${escapedRoot}"`,
    'Set procEnv = WshShell.Environment("Process")',
    'procEnv("AUTO_OPEN") = "false"',
    `cmd = """${escapedNode}"" ""${escapedServer}"" --hidden"`,
    'WshShell.Run cmd, 0, False',
    '',
  ].join('\r\n');
}

function buildLinuxSystemdUnit(target) {
  const execStart = `${escapeSystemdArg(target.nodePath)} ${escapeSystemdArg(target.serverPath)} --hidden`;
  return [
    '[Unit]',
    'Description=AirBridge Local Network File Transfer Server',
    'After=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `WorkingDirectory=${target.projectRoot}`,
    'Environment=AUTO_OPEN=false',
    `ExecStart=${execStart}`,
    'Restart=on-failure',
    'RestartSec=3',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

function buildLinuxAutostartDesktop(target) {
  const execLine = `env AUTO_OPEN=false ${escapeDesktopExecArg(target.nodePath)} ${escapeDesktopExecArg(target.serverPath)} --hidden`;
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Version=1.0',
    'Name=AirBridge',
    'Comment=Start AirBridge silently in the background on login',
    `Exec=${execLine}`,
    `Path=${target.projectRoot}`,
    'Terminal=false',
    'Hidden=false',
    'X-GNOME-Autostart-enabled=true',
    'Categories=Network;FileTransfer;',
    '',
  ].join('\n');
}

async function isSystemdUserAvailable(execFileImpl) {
  try {
    await runExecFile(execFileImpl, 'systemctl', ['--user', 'daemon-reload']);
    return true;
  } catch {
    return false;
  }
}

async function enableAutostart(options = {}) {
  const target = resolveAutostartTarget(options);
  const execFileImpl = options.execFileImpl || execFile;
  const shouldRunOsCommands =
    target.platform === process.platform ||
    typeof options.execFileImpl === 'function';

  if (target.platform === 'darwin') {
    await fs.promises.mkdir(target.targetDir, { recursive: true });
    await fs.promises.mkdir(target.logDir, { recursive: true, mode: 0o700 });
    try {
      await fs.promises.chmod(target.logDir, 0o700);
    } catch {}

    await fs.promises.writeFile(
      target.targetPath,
      buildMacLaunchAgentPlist(target),
      'utf8',
    );

    if (shouldRunOsCommands) {
      try {
        await runExecFile(execFileImpl, 'launchctl', [
          'unload',
          target.targetPath,
        ]);
      } catch {}
      try {
        await runExecFile(execFileImpl, 'launchctl', [
          'load',
          target.targetPath,
        ]);
      } catch {}
    }

    return {
      enabled: true,
      supported: true,
      platform: target.platform,
      method: target.method,
      path: target.targetPath,
      label: 'macOS LaunchAgent',
    };
  }

  if (target.platform === 'win32') {
    await fs.promises.mkdir(target.targetDir, { recursive: true });
    await fs.promises.writeFile(
      target.targetPath,
      buildWindowsStartupVbs(target),
      'utf8',
    );

    return {
      enabled: true,
      supported: true,
      platform: target.platform,
      method: target.method,
      path: target.targetPath,
      label: 'Windows Startup folder launcher',
    };
  }

  // Linux: prefer systemd user unit, fall back to XDG autostart .desktop entry
  const requestedMethod = options.linuxMethod || null;
  let useSystemd = false;
  if (requestedMethod === 'systemd') {
    useSystemd = true;
  } else if (requestedMethod === 'xdg-autostart') {
    useSystemd = false;
  } else if (shouldRunOsCommands) {
    useSystemd = await isSystemdUserAvailable(execFileImpl);
  }

  if (useSystemd) {
    await fs.promises.mkdir(target.systemdUserDir, { recursive: true });
    await fs.promises.writeFile(
      target.systemdUnitPath,
      buildLinuxSystemdUnit(target),
      'utf8',
    );
    await removeIfExists(target.desktopEntryPath);

    let systemdEnabled = false;
    if (shouldRunOsCommands) {
      try {
        await runExecFile(execFileImpl, 'systemctl', [
          '--user',
          'daemon-reload',
        ]);
        await runExecFile(execFileImpl, 'systemctl', [
          '--user',
          'enable',
          LINUX_SYSTEMD_UNIT_NAME,
        ]);
        systemdEnabled = true;
      } catch {
        // If systemd enable fails at runtime, fall back cleanly to XDG autostart
        await removeIfExists(target.systemdUnitPath);
        useSystemd = false;
      }
    }

    if (useSystemd) {
      return {
        enabled: true,
        supported: true,
        platform: target.platform,
        method: 'systemd',
        path: target.systemdUnitPath,
        systemdEnabled,
        label: 'Linux systemd user service',
      };
    }
  }

  await fs.promises.mkdir(target.autostartDir, { recursive: true });
  await fs.promises.writeFile(
    target.desktopEntryPath,
    buildLinuxAutostartDesktop(target),
    'utf8',
  );

  return {
    enabled: true,
    supported: true,
    platform: target.platform,
    method: 'xdg-autostart',
    path: target.desktopEntryPath,
    label: 'Linux XDG autostart desktop entry',
  };
}

async function disableAutostart(options = {}) {
  const target = resolveAutostartTarget(options);
  const execFileImpl = options.execFileImpl || execFile;
  const shouldRunOsCommands =
    target.platform === process.platform ||
    typeof options.execFileImpl === 'function';

  if (target.platform === 'darwin') {
    if (shouldRunOsCommands) {
      try {
        const uid =
          typeof process.getuid === 'function' ? process.getuid() : '';
        if (uid !== '') {
          await runExecFile(execFileImpl, 'launchctl', [
            'bootout',
            `gui/${uid}/${MAC_LAUNCH_AGENT_LABEL}`,
          ]);
        }
      } catch {}
      try {
        await runExecFile(execFileImpl, 'launchctl', [
          'unload',
          target.targetPath,
        ]);
      } catch {}
    }
    const removed = await removeIfExists(target.targetPath);
    return {
      enabled: false,
      removed,
      supported: true,
      platform: target.platform,
      method: target.method,
      path: target.targetPath,
    };
  }

  if (target.platform === 'win32') {
    const removed = await removeIfExists(target.targetPath);
    return {
      enabled: false,
      removed,
      supported: true,
      platform: target.platform,
      method: target.method,
      path: target.targetPath,
    };
  }

  const hadSystemd = await pathExists(target.systemdUnitPath);
  if (hadSystemd && shouldRunOsCommands) {
    try {
      await runExecFile(execFileImpl, 'systemctl', [
        '--user',
        'disable',
        LINUX_SYSTEMD_UNIT_NAME,
      ]);
    } catch {}
  }

  const removedSystemd = await removeIfExists(target.systemdUnitPath);
  if (removedSystemd && shouldRunOsCommands) {
    try {
      await runExecFile(execFileImpl, 'systemctl', ['--user', 'daemon-reload']);
    } catch {}
  }
  const removedDesktop = await removeIfExists(target.desktopEntryPath);

  return {
    enabled: false,
    removed: removedSystemd || removedDesktop,
    supported: true,
    platform: target.platform,
    method: removedSystemd ? 'systemd' : 'xdg-autostart',
    path: removedSystemd ? target.systemdUnitPath : target.desktopEntryPath,
    paths: [target.systemdUnitPath, target.desktopEntryPath],
  };
}

async function getAutostartStatus(options = {}) {
  const platform = options.platform || process.platform;
  if (!SUPPORTED_PLATFORMS.has(platform)) {
    return {
      enabled: false,
      supported: false,
      platform,
      method: null,
      path: null,
    };
  }

  const target = resolveAutostartTarget(options);

  if (target.platform === 'darwin' || target.platform === 'win32') {
    const enabled = await pathExists(target.targetPath);
    return {
      enabled,
      supported: true,
      platform: target.platform,
      method: target.method,
      path: target.targetPath,
    };
  }

  const hasSystemd = await pathExists(target.systemdUnitPath);
  const hasDesktop = await pathExists(target.desktopEntryPath);
  const method = hasSystemd
    ? 'systemd'
    : hasDesktop
      ? 'xdg-autostart'
      : 'systemd';
  const activePath = hasSystemd
    ? target.systemdUnitPath
    : hasDesktop
      ? target.desktopEntryPath
      : target.systemdUnitPath;

  return {
    enabled: hasSystemd || hasDesktop,
    supported: true,
    platform: target.platform,
    method,
    path: activePath,
    paths: [target.systemdUnitPath, target.desktopEntryPath],
    details: {
      systemd: hasSystemd,
      xdgAutostart: hasDesktop,
    },
  };
}

module.exports = {
  SUPPORTED_PLATFORMS,
  MAC_LAUNCH_AGENT_LABEL,
  LINUX_SYSTEMD_UNIT_NAME,
  LINUX_DESKTOP_ENTRY_NAME,
  WINDOWS_STARTUP_SCRIPT_NAME,
  escapeXml,
  escapeVbsString,
  escapeDesktopExecArg,
  runExecFile,
  pathExists,
  removeIfExists,
  resolveAutostartTarget,
  buildMacLaunchAgentPlist,
  buildWindowsStartupVbs,
  buildLinuxSystemdUnit,
  buildLinuxAutostartDesktop,
  enableAutostart,
  disableAutostart,
  getAutostartStatus,
};
