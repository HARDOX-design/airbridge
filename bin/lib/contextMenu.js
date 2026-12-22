'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');

const ACTION_NAME = 'Send with AirBridge';
const SUPPORTED_PLATFORMS = new Set(['darwin', 'win32', 'linux']);
const WINDOWS_REGISTRY_KEYS = [
  'HKCU\\Software\\Classes\\*\\shell\\SendWithAirBridge',
  'HKCU\\Software\\Classes\\Directory\\shell\\SendWithAirBridge',
];
const THUNAR_ACTION_UID = 'airbridge-send';

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function escapePosixSingleQuoted(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function escapeDesktopExecArg(value) {
  const escaped = String(value).replace(/([\\"`$])/g, '\\$1');
  return `"${escaped}"`;
}

function escapeVbsString(value) {
  return String(value).replace(/"/g, '""');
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

function resolveTarget(options = {}) {
  const platform = options.platform || process.platform;
  if (!SUPPORTED_PLATFORMS.has(platform)) {
    throw new Error(
      `Unsupported platform "${platform}". Supported platforms: darwin, win32, linux.`,
    );
  }

  const homeDir = options.homeDir || os.homedir();
  const nodePath = options.nodePath || process.execPath;
  const cliPath = options.cliPath || path.resolve(__dirname, '../airbridge.js');

  if (platform === 'darwin') {
    const servicesDir = path.join(homeDir, 'Library', 'Services');
    const workflowDir = path.join(servicesDir, `${ACTION_NAME}.workflow`);
    return {
      platform,
      targetDir: servicesDir,
      targetPath: workflowDir,
      nodePath,
      cliPath,
    };
  }

  if (platform === 'win32') {
    const appDataDir =
      options.appDataDir ||
      process.env.APPDATA ||
      path.join(homeDir, 'AppData', 'Roaming');
    const sendToDir = path.join(appDataDir, 'Microsoft', 'Windows', 'SendTo');
    const launcherPath = path.join(sendToDir, `${ACTION_NAME}.vbs`);
    return {
      platform,
      targetDir: sendToDir,
      targetPath: launcherPath,
      registryKeys: [...WINDOWS_REGISTRY_KEYS],
      nodePath,
      cliPath,
    };
  }

  const xdgDataHome =
    options.xdgDataHome ||
    (options.homeDir
      ? path.join(homeDir, '.local', 'share')
      : process.env.XDG_DATA_HOME || path.join(homeDir, '.local', 'share'));
  const xdgConfigHome =
    options.xdgConfigHome ||
    (options.homeDir
      ? path.join(homeDir, '.config')
      : process.env.XDG_CONFIG_HOME || path.join(homeDir, '.config'));

  const scriptsDir = path.join(xdgDataHome, 'nautilus', 'scripts');
  const scriptPath = path.join(scriptsDir, ACTION_NAME);
  const desktopAppsDir = path.join(xdgDataHome, 'applications');
  const desktopFilePath = path.join(desktopAppsDir, 'airbridge-send.desktop');
  const dolphinMenusDir = path.join(xdgDataHome, 'kio', 'servicemenus');
  const dolphinServiceMenuPath = path.join(
    dolphinMenusDir,
    'airbridge-send.desktop',
  );
  const thunarConfigDir = path.join(xdgConfigHome, 'Thunar');
  const thunarUcaPath = path.join(thunarConfigDir, 'uca.xml');

  return {
    platform,
    targetDir: scriptsDir,
    targetPath: scriptPath,
    desktopAppsDir,
    desktopFilePath,
    dolphinMenusDir,
    dolphinServiceMenuPath,
    thunarConfigDir,
    thunarUcaPath,
    nodePath,
    cliPath,
  };
}

function buildMacInfoPlist() {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>NSServices</key>',
    '  <array>',
    '    <dict>',
    '      <key>NSMenuItem</key>',
    '      <dict>',
    '        <key>default</key>',
    `        <string>${escapeXml(ACTION_NAME)}</string>`,
    '      </dict>',
    '      <key>NSMessage</key>',
    '      <string>runWorkflowAsService</string>',
    '      <key>NSSendFileTypes</key>',
    '      <array>',
    '        <string>public.item</string>',
    '      </array>',
    '    </dict>',
    '  </array>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

function buildMacDocumentWflow(nodePath, cliPath) {
  const commandString = [
    'export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"',
    `${escapePosixSingleQuoted(nodePath)} ${escapePosixSingleQuoted(cliPath)} send --notify -- "$@"`,
  ].join('\n');

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>AMApplicationBuild</key>',
    '  <string>523</string>',
    '  <key>AMApplicationVersion</key>',
    '  <string>2.10</string>',
    '  <key>AMDocumentVersion</key>',
    '  <string>2</string>',
    '  <key>actions</key>',
    '  <array>',
    '    <dict>',
    '      <key>action</key>',
    '      <dict>',
    '        <key>AMAccepts</key>',
    '        <dict>',
    '          <key>Container</key>',
    '          <string>List</string>',
    '          <key>Optional</key>',
    '          <true/>',
    '          <key>Types</key>',
    '          <array>',
    '            <string>com.apple.cocoa.path</string>',
    '          </array>',
    '        </dict>',
    '        <key>AMActionVersion</key>',
    '        <string>2.0.3</string>',
    '        <key>AMApplication</key>',
    '        <array>',
    '          <string>Automator</string>',
    '        </array>',
    '        <key>AMParameterProperties</key>',
    '        <dict>',
    '          <key>COMMAND_STRING</key>',
    '          <dict/>',
    '          <key>CheckedForUserDefaultShell</key>',
    '          <dict/>',
    '          <key>inputMethod</key>',
    '          <dict/>',
    '          <key>shell</key>',
    '          <dict/>',
    '          <key>source</key>',
    '          <dict/>',
    '        </dict>',
    '        <key>AMProvides</key>',
    '        <dict>',
    '          <key>Container</key>',
    '          <string>List</string>',
    '          <key>Types</key>',
    '          <array>',
    '            <string>com.apple.cocoa.string</string>',
    '          </array>',
    '        </dict>',
    '        <key>ActionBundlePath</key>',
    '        <string>/System/Library/Automator/Run Shell Script.action</string>',
    '        <key>ActionName</key>',
    '        <string>Run Shell Script</string>',
    '        <key>ActionParameters</key>',
    '        <dict>',
    '          <key>COMMAND_STRING</key>',
    `          <string>${escapeXml(commandString)}</string>`,
    '          <key>CheckedForUserDefaultShell</key>',
    '          <true/>',
    '          <key>inputMethod</key>',
    '          <integer>1</integer>',
    '          <key>shell</key>',
    '          <string>/bin/bash</string>',
    '          <key>source</key>',
    '          <string></string>',
    '        </dict>',
    '        <key>BundleIdentifier</key>',
    '        <string>com.apple.RunShellScript</string>',
    '        <key>CFBundleVersion</key>',
    '        <string>2.0.3</string>',
    '        <key>CanShowSelectedItemsWhenRun</key>',
    '        <false/>',
    '        <key>CanShowWhenRun</key>',
    '        <false/>',
    '        <key>Category</key>',
    '        <array>',
    '          <string>AMCategoryUtilities</string>',
    '        </array>',
    '        <key>Class Name</key>',
    '        <string>RunShellScriptAction</string>',
    '        <key>InputUUID</key>',
    '        <string>5D43F8A2-4C10-4D31-9B1A-1C4A7E2B6101</string>',
    '        <key>OutputUUID</key>',
    '        <string>8A91E7C4-7B22-4E83-A1C9-6F5B2D4E9202</string>',
    '        <key>UUID</key>',
    '        <string>2F7C6B91-3A14-4F55-8E22-9D1C5A7B3303</string>',
    '      </dict>',
    '    </dict>',
    '  </array>',
    '  <key>connectors</key>',
    '  <dict/>',
    '  <key>workflowMetaData</key>',
    '  <dict>',
    '    <key>serviceApplicationBundleID</key>',
    '    <string>com.apple.finder</string>',
    '    <key>serviceApplicationPath</key>',
    '    <string>/System/Library/CoreServices/Finder.app</string>',
    '    <key>serviceInputTypeIdentifier</key>',
    '    <string>com.apple.Automator.fileSystemObject</string>',
    '    <key>serviceOutputTypeIdentifier</key>',
    '    <string>com.apple.Automator.nothing</string>',
    '    <key>serviceProcessesInput</key>',
    '    <integer>0</integer>',
    '    <key>workflowTypeIdentifier</key>',
    '    <string>com.apple.Automator.servicesMenu</string>',
    '  </dict>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

function buildWindowsSendToVbs(nodePath, cliPath) {
  const escapedNode = escapeVbsString(nodePath);
  const escapedCli = escapeVbsString(cliPath);
  return [
    'Option Explicit',
    'Dim WshShell, cmd, i',
    'If WScript.Arguments.Count = 0 Then WScript.Quit 0',
    'Set WshShell = CreateObject("WScript.Shell")',
    `cmd = """${escapedNode}"" ""${escapedCli}"" send --notify --"`,
    'For i = 0 To WScript.Arguments.Count - 1',
    '  cmd = cmd & " """ & Replace(WScript.Arguments(i), """", """""") & """"',
    'Next',
    'WshShell.Run cmd, 0, False',
    '',
  ].join('\r\n');
}

function buildWindowsRegistryCommand(launcherPath) {
  return `wscript.exe //nologo "${launcherPath}" "%1"`;
}

function buildLinuxNautilusScript(nodePath, cliPath) {
  return [
    '#!/usr/bin/env sh',
    'set -eu',
    'if [ "$#" -gt 0 ]; then',
    `  exec ${escapePosixSingleQuoted(nodePath)} ${escapePosixSingleQuoted(cliPath)} send --notify -- "$@"`,
    'fi',
    'if [ -n "${NAUTILUS_SCRIPT_SELECTED_FILE_PATHS:-}" ]; then',
    '  OLD_IFS="$IFS"',
    "  IFS='",
    "'",
    '  set -- $NAUTILUS_SCRIPT_SELECTED_FILE_PATHS',
    '  IFS="$OLD_IFS"',
    `  exec ${escapePosixSingleQuoted(nodePath)} ${escapePosixSingleQuoted(cliPath)} send --notify -- "$@"`,
    'fi',
    '',
  ].join('\n');
}

function buildLinuxDesktopEntry(nodePath, cliPath) {
  const execLine = `${escapeDesktopExecArg(nodePath)} ${escapeDesktopExecArg(cliPath)} send --notify -- %F`;
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Version=1.0',
    `Name=${ACTION_NAME}`,
    'Comment=Send selected files or folders to nearby devices with AirBridge',
    `Exec=${execLine}`,
    'Terminal=false',
    'NoDisplay=true',
    'Categories=Network;FileTransfer;',
    'MimeType=application/octet-stream;inode/directory;',
    '',
  ].join('\n');
}

function buildLinuxDolphinServiceMenu(nodePath, cliPath) {
  const execLine = `${escapeDesktopExecArg(nodePath)} ${escapeDesktopExecArg(cliPath)} send --notify -- %F`;
  return [
    '[Desktop Entry]',
    'Type=Service',
    'MimeType=all/all;inode/directory;',
    'Actions=SendWithAirBridge;',
    'X-KDE-Priority=TopLevel',
    '',
    '[Desktop Action SendWithAirBridge]',
    `Name=${ACTION_NAME}`,
    'Icon=document-send',
    `Exec=${execLine}`,
    '',
  ].join('\n');
}

function buildLinuxThunarActionXml(nodePath, cliPath) {
  const command = `${escapePosixSingleQuoted(nodePath)} ${escapePosixSingleQuoted(cliPath)} send --notify -- %F`;
  return [
    '  <action>',
    '    <icon>document-send</icon>',
    `    <name>${escapeXml(ACTION_NAME)}</name>',`.replace("',", ''),
    `    <unique-id>${THUNAR_ACTION_UID}</unique-id>`,
    '    <command>' + escapeXml(command) + '</command>',
    '    <description>Send selected files or folders with AirBridge</description>',
    '    <patterns>*</patterns>',
    '    <directories/>',
    '    <audio-files/>',
    '    <image-files/>',
    '    <other-files/>',
    '    <text-files/>',
    '    <video-files/>',
    '  </action>',
  ].join('\n');
}

function removeAirBridgeFromThunarXml(xmlText) {
  const marker = `<unique-id>${THUNAR_ACTION_UID}</unique-id>`;
  let current = String(xmlText || '');
  while (true) {
    const uidIdx = current.indexOf(marker);
    if (uidIdx === -1) break;
    const actionStart = current.lastIndexOf('<action>', uidIdx);
    const actionEndTag = '</action>';
    const actionEnd = current.indexOf(actionEndTag, uidIdx);
    if (actionStart === -1 || actionEnd === -1) break;
    const lineStart = current.lastIndexOf('\n', actionStart);
    const cutStart = lineStart === -1 ? actionStart : lineStart;
    const cutEnd = actionEnd + actionEndTag.length;
    current = current.slice(0, cutStart) + current.slice(cutEnd);
  }
  return current;
}

async function upsertLinuxThunarAction(ucaPath, nodePath, cliPath) {
  const actionBlock = buildLinuxThunarActionXml(nodePath, cliPath);
  let existing = null;
  try {
    existing = await fs.promises.readFile(ucaPath, 'utf8');
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      throw err;
    }
  }

  let nextXml;
  if (existing && existing.includes('</actions>')) {
    const cleaned = removeAirBridgeFromThunarXml(existing);
    const closeIdx = cleaned.lastIndexOf('</actions>');
    const before = cleaned.slice(0, closeIdx).replace(/\s*$/, '');
    const after = cleaned.slice(closeIdx);
    nextXml = `${before}\n${actionBlock}\n${after}`;
  } else {
    nextXml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<actions>',
      actionBlock,
      '</actions>',
      '',
    ].join('\n');
  }

  await fs.promises.mkdir(path.dirname(ucaPath), { recursive: true });
  await fs.promises.writeFile(ucaPath, nextXml, 'utf8');
}

async function removeLinuxThunarAction(ucaPath) {
  let existing = null;
  try {
    existing = await fs.promises.readFile(ucaPath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return false;
    }
    throw err;
  }

  if (!existing.includes(`<unique-id>${THUNAR_ACTION_UID}</unique-id>`)) {
    return false;
  }

  const cleaned = removeAirBridgeFromThunarXml(existing);
  if (!cleaned.includes('<action>')) {
    await fs.promises.rm(ucaPath, { force: true });
  } else {
    await fs.promises.writeFile(ucaPath, cleaned, 'utf8');
  }
  return true;
}

async function registerWindowsRegistryVerbs(target, execFileImpl) {
  const commandValue = buildWindowsRegistryCommand(target.targetPath);
  for (const key of target.registryKeys) {
    await runExecFile(execFileImpl, 'reg.exe', [
      'add',
      key,
      '/ve',
      '/d',
      ACTION_NAME,
      '/f',
    ]);
    await runExecFile(execFileImpl, 'reg.exe', [
      'add',
      `${key}\\command`,
      '/ve',
      '/d',
      commandValue,
      '/f',
    ]);
  }
}

async function unregisterWindowsRegistryVerbs(target, execFileImpl) {
  let removedAny = false;
  for (const key of target.registryKeys) {
    try {
      await runExecFile(execFileImpl, 'reg.exe', ['delete', key, '/f']);
      removedAny = true;
    } catch {
      // Key may already be absent; ignore cleanly
    }
  }
  return removedAny;
}

async function installContextMenu(options = {}) {
  const target = resolveTarget(options);

  if (target.platform === 'darwin') {
    const contentsDir = path.join(target.targetPath, 'Contents');
    await fs.promises.mkdir(contentsDir, { recursive: true });
    await fs.promises.writeFile(
      path.join(contentsDir, 'Info.plist'),
      buildMacInfoPlist(),
      'utf8',
    );
    await fs.promises.writeFile(
      path.join(contentsDir, 'document.wflow'),
      buildMacDocumentWflow(target.nodePath, target.cliPath),
      'utf8',
    );
    return {
      installed: true,
      platform: target.platform,
      path: target.targetPath,
      paths: [target.targetPath],
      label: 'macOS Finder Quick Action',
    };
  }

  if (target.platform === 'win32') {
    await fs.promises.mkdir(target.targetDir, { recursive: true });
    await fs.promises.writeFile(
      target.targetPath,
      buildWindowsSendToVbs(target.nodePath, target.cliPath),
      'utf8',
    );

    const shouldRunRegistry =
      process.platform === 'win32' ||
      typeof options.execFileImpl === 'function';
    let registryApplied = false;
    if (shouldRunRegistry) {
      await registerWindowsRegistryVerbs(
        target,
        options.execFileImpl || execFile,
      );
      registryApplied = true;
    }

    return {
      installed: true,
      platform: target.platform,
      path: target.targetPath,
      paths: [target.targetPath],
      registryKeys: target.registryKeys,
      registryApplied,
      label: 'Windows Explorer context menu (HKCU) & SendTo launcher',
    };
  }

  await fs.promises.mkdir(target.targetDir, { recursive: true });
  await fs.promises.writeFile(
    target.targetPath,
    buildLinuxNautilusScript(target.nodePath, target.cliPath),
    { encoding: 'utf8', mode: 0o755 },
  );
  await fs.promises.chmod(target.targetPath, 0o755);

  await fs.promises.mkdir(target.desktopAppsDir, { recursive: true });
  await fs.promises.writeFile(
    target.desktopFilePath,
    buildLinuxDesktopEntry(target.nodePath, target.cliPath),
    'utf8',
  );

  await fs.promises.mkdir(target.dolphinMenusDir, { recursive: true });
  await fs.promises.writeFile(
    target.dolphinServiceMenuPath,
    buildLinuxDolphinServiceMenu(target.nodePath, target.cliPath),
    'utf8',
  );

  await upsertLinuxThunarAction(
    target.thunarUcaPath,
    target.nodePath,
    target.cliPath,
  );

  return {
    installed: true,
    platform: target.platform,
    path: target.targetPath,
    paths: [
      target.targetPath,
      target.desktopFilePath,
      target.dolphinServiceMenuPath,
      target.thunarUcaPath,
    ],
    label: 'Linux file-manager actions (Nautilus, Dolphin, Thunar, .desktop)',
  };
}

async function removeIfExists(filePath) {
  try {
    await fs.promises.lstat(filePath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return false;
    throw err;
  }
  await fs.promises.rm(filePath, { recursive: true, force: true });
  return true;
}

async function uninstallContextMenu(options = {}) {
  const target = resolveTarget(options);

  if (target.platform === 'darwin') {
    const removed = await removeIfExists(target.targetPath);
    return {
      removed,
      platform: target.platform,
      path: target.targetPath,
      paths: [target.targetPath],
    };
  }

  if (target.platform === 'win32') {
    const removedLauncher = await removeIfExists(target.targetPath);
    const shouldRunRegistry =
      process.platform === 'win32' ||
      typeof options.execFileImpl === 'function';
    let removedRegistry = false;
    if (shouldRunRegistry) {
      removedRegistry = await unregisterWindowsRegistryVerbs(
        target,
        options.execFileImpl || execFile,
      );
    }
    return {
      removed: removedLauncher || removedRegistry,
      platform: target.platform,
      path: target.targetPath,
      paths: [target.targetPath],
      registryKeys: target.registryKeys,
      registryRemoved: removedRegistry,
    };
  }

  const removedNautilus = await removeIfExists(target.targetPath);
  const removedDesktop = await removeIfExists(target.desktopFilePath);
  const removedDolphin = await removeIfExists(target.dolphinServiceMenuPath);
  const removedThunar = await removeLinuxThunarAction(target.thunarUcaPath);

  return {
    removed:
      removedNautilus || removedDesktop || removedDolphin || removedThunar,
    platform: target.platform,
    path: target.targetPath,
    paths: [
      target.targetPath,
      target.desktopFilePath,
      target.dolphinServiceMenuPath,
      target.thunarUcaPath,
    ],
  };
}

async function pathExists(filePath) {
  try {
    await fs.promises.lstat(filePath);
    return true;
  } catch {
    return false;
  }
}

async function getContextMenuStatus(options = {}) {
  const target = resolveTarget(options);

  if (target.platform === 'darwin') {
    const installed = await pathExists(target.targetPath);
    return {
      installed,
      platform: target.platform,
      path: target.targetPath,
      paths: [target.targetPath],
    };
  }

  if (target.platform === 'win32') {
    const installed = await pathExists(target.targetPath);
    return {
      installed,
      platform: target.platform,
      path: target.targetPath,
      paths: [target.targetPath],
      registryKeys: target.registryKeys,
    };
  }

  const hasNautilus = await pathExists(target.targetPath);
  const hasDesktop = await pathExists(target.desktopFilePath);
  const hasDolphin = await pathExists(target.dolphinServiceMenuPath);
  let hasThunar = false;
  try {
    const raw = await fs.promises.readFile(target.thunarUcaPath, 'utf8');
    hasThunar = raw.includes(`<unique-id>${THUNAR_ACTION_UID}</unique-id>`);
  } catch {}

  return {
    installed: hasNautilus || hasDesktop || hasDolphin || hasThunar,
    platform: target.platform,
    path: target.targetPath,
    paths: [
      target.targetPath,
      target.desktopFilePath,
      target.dolphinServiceMenuPath,
      target.thunarUcaPath,
    ],
    details: {
      nautilus: hasNautilus,
      desktop: hasDesktop,
      dolphin: hasDolphin,
      thunar: hasThunar,
    },
  };
}

module.exports = {
  ACTION_NAME,
  WINDOWS_REGISTRY_KEYS,
  THUNAR_ACTION_UID,
  resolveTarget,
  installContextMenu,
  uninstallContextMenu,
  getContextMenuStatus,
};
