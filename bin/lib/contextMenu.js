'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ACTION_NAME = 'Send with AirBridge';
const SUPPORTED_PLATFORMS = new Set(['darwin', 'win32', 'linux']);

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

function escapeVbsString(value) {
  return String(value).replace(/"/g, '""');
}

function resolveTarget(options = {}) {
  const platform = options.platform || process.platform;
  if (!SUPPORTED_PLATFORMS.has(platform)) {
    throw new Error(
      `Unsupported platform "${platform}". Supported platforms: darwin, win32, linux.`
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
    const appDataDir = options.appDataDir
      || process.env.APPDATA
      || path.join(homeDir, 'AppData', 'Roaming');
    const sendToDir = path.join(appDataDir, 'Microsoft', 'Windows', 'SendTo');
    const launcherPath = path.join(sendToDir, `${ACTION_NAME}.vbs`);
    return {
      platform,
      targetDir: sendToDir,
      targetPath: launcherPath,
      nodePath,
      cliPath,
    };
  }

  const scriptsDir = path.join(homeDir, '.local', 'share', 'nautilus', 'scripts');
  const scriptPath = path.join(scriptsDir, ACTION_NAME);
  return {
    platform,
    targetDir: scriptsDir,
    targetPath: scriptPath,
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

async function installContextMenu(options = {}) {
  const target = resolveTarget(options);

  if (target.platform === 'darwin') {
    const contentsDir = path.join(target.targetPath, 'Contents');
    await fs.promises.mkdir(contentsDir, { recursive: true });
    await fs.promises.writeFile(
      path.join(contentsDir, 'Info.plist'),
      buildMacInfoPlist(),
      'utf8'
    );
    await fs.promises.writeFile(
      path.join(contentsDir, 'document.wflow'),
      buildMacDocumentWflow(target.nodePath, target.cliPath),
      'utf8'
    );
    return {
      installed: true,
      platform: target.platform,
      path: target.targetPath,
      label: 'macOS Finder Quick Action',
    };
  }

  if (target.platform === 'win32') {
    await fs.promises.mkdir(target.targetDir, { recursive: true });
    await fs.promises.writeFile(
      target.targetPath,
      buildWindowsSendToVbs(target.nodePath, target.cliPath),
      'utf8'
    );
    return {
      installed: true,
      platform: target.platform,
      path: target.targetPath,
      label: 'Windows Explorer SendTo launcher',
    };
  }

  await fs.promises.mkdir(target.targetDir, { recursive: true });
  await fs.promises.writeFile(
    target.targetPath,
    buildLinuxNautilusScript(target.nodePath, target.cliPath),
    { encoding: 'utf8', mode: 0o755 }
  );
  await fs.promises.chmod(target.targetPath, 0o755);
  return {
    installed: true,
    platform: target.platform,
    path: target.targetPath,
    label: 'Linux Nautilus script',
  };
}

async function uninstallContextMenu(options = {}) {
  const target = resolveTarget(options);
  const existed = fs.existsSync(target.targetPath);
  if (existed) {
    await fs.promises.rm(target.targetPath, { recursive: true, force: true });
  }
  return {
    removed: existed,
    platform: target.platform,
    path: target.targetPath,
  };
}

module.exports = {
  ACTION_NAME,
  resolveTarget,
  installContextMenu,
  uninstallContextMenu,
};
