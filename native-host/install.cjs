#!/usr/bin/env node
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { execFileSync } = require('node:child_process');

const SERVICE_LABEL = 'com.airbridge.server';
const HOST_NAME = 'com.airbridge.host';
const extensionId = process.argv[2] || 'mmcdohjcjbkehiabglfbjoppdlclnndc';
if (!/^[a-p]{32}$/.test(extensionId)) {
  console.error('Pass the 32-letter extension ID shown in the Chrome Web Store dashboard.');
  process.exit(1);
}
const selectedOrigin = `chrome-extension://${extensionId}/`;

function xmlEscape(value) {
  return value.replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&apos;',
  })[character]);
}

function shellQuote(value) {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

function writeAtomic(filePath, contents, mode) {
  const temporaryPath = `${filePath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporaryPath, contents, { mode, flag: 'wx' });
    fs.renameSync(temporaryPath, filePath);
    fs.chmodSync(filePath, mode);
  } finally {
    fs.rmSync(temporaryPath, { force: true });
  }
}

function samePath(first, second) {
  if (typeof first !== 'string' || typeof second !== 'string') return false;
  try {
    return fs.realpathSync(first) === fs.realpathSync(second);
  } catch {
    return false;
  }
}

function serviceIsCurrent(servicePlist, projectDir, nodePath, serverPath) {
  if (!fs.existsSync(servicePlist)) return false;
  try {
    const plist = JSON.parse(execFileSync('/usr/bin/plutil', [
      '-convert', 'json', '-o', '-', servicePlist,
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
    const args = plist.ProgramArguments;
    const environment = plist.EnvironmentVariables;
    return plist.Label === SERVICE_LABEL
      && samePath(plist.WorkingDirectory, projectDir)
      && Array.isArray(args)
      && args.length === 2
      && samePath(args[0], nodePath)
      && typeof args[1] === 'string'
      && samePath(path.resolve(projectDir, args[1]), serverPath)
      && environment?.PORT === '5050'
      && environment?.AUTO_OPEN === 'false'
      && environment?.AIRBRIDGE_EXTENSION_ID === extensionId
      && plist.RunAtLoad === true
      && plist.KeepAlive === true;
  } catch {
    return false;
  }
}

function install() {
  if (process.platform !== 'darwin') {
    throw new Error('This installer requires macOS.');
  }

  const projectDir = fs.realpathSync(path.resolve(__dirname, '..'));
  const serverPath = path.join(projectDir, 'server', 'index.js');
  const hostSource = path.join(__dirname, 'host.cjs');
  const dashboardPath = path.join(projectDir, 'server', 'public', 'index.html');
  const nodePath = process.execPath;
  for (const requiredFile of [serverPath, hostSource, dashboardPath]) {
    if (!fs.statSync(requiredFile, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`Required AirBridge file is missing. Run npm run setup in ${projectDir} and try again. Missing file ${requiredFile}`);
    }
  }
  fs.accessSync(nodePath, fs.constants.X_OK);

  const serverRequire = createRequire(serverPath);
  const serverPackage = serverRequire('./package.json');
  for (const dependency of Object.keys(serverPackage.dependencies || {})) {
    try {
      serverRequire.resolve(dependency);
    } catch {
      throw new Error(`AirBridge dependency ${dependency} is missing. Run npm run setup in ${projectDir} and try again.`);
    }
  }

  const supportDirectory = path.join(os.homedir(), 'Library', 'Application Support');
  const nativeDirectory = path.join(supportDirectory, 'AirBridge', 'native-host');
  const launchAgentDirectory = path.join(os.homedir(), 'Library', 'LaunchAgents');
  const servicePlist = path.join(launchAgentDirectory, `${SERVICE_LABEL}.plist`);
  fs.mkdirSync(nativeDirectory, { recursive: true, mode: 0o700 });
  fs.chmodSync(nativeDirectory, 0o700);
  fs.mkdirSync(launchAgentDirectory, { recursive: true });

  const installedHost = path.join(nativeDirectory, 'host.cjs');
  const launcher = path.join(nativeDirectory, 'airbridge-native-host');
  writeAtomic(installedHost, fs.readFileSync(hostSource), 0o600);
  writeAtomic(path.join(nativeDirectory, 'config.json'), JSON.stringify({
    projectDir,
    nodePath,
    serviceLabel: SERVICE_LABEL,
    servicePlist,
    extensionOrigin: selectedOrigin,
  }, null, 2) + '\n', 0o600);
  writeAtomic(launcher, `#!/bin/sh\nexec ${shellQuote(nodePath)} ${shellQuote(installedHost)} "$@"\n`, 0o700);

  if (!serviceIsCurrent(servicePlist, projectDir, nodePath, serverPath)) {
    // A loaded launch agent keeps its old environment until it is booted out.
    try {
      execFileSync('/bin/launchctl', ['bootout', `gui/${process.getuid()}/${SERVICE_LABEL}`],
        { stdio: 'ignore' });
    } catch { /* It may not be running yet. */ }
    const logDirectory = path.join(os.homedir(), 'Library', 'Logs', 'AirBridge');
    fs.mkdirSync(logDirectory, { recursive: true, mode: 0o700 });
    const logFile = path.join(logDirectory, 'server.log');
    writeAtomic(servicePlist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${SERVICE_LABEL}</string>
  <key>ProgramArguments</key>
  <array><string>${xmlEscape(nodePath)}</string><string>${xmlEscape(serverPath)}</string></array>
  <key>WorkingDirectory</key><string>${xmlEscape(projectDir)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PORT</key><string>5050</string>
    <key>AUTO_OPEN</key><string>false</string>
    <key>AIRBRIDGE_EXTENSION_ID</key><string>${extensionId}</string>
    <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${xmlEscape(logFile)}</string>
  <key>StandardErrorPath</key><string>${xmlEscape(logFile)}</string>
</dict>
</plist>
`, 0o600);
  }

  const manifest = JSON.stringify({
    name: HOST_NAME,
    description: 'Starts the local AirBridge service for the AirBridge extension.',
    path: launcher,
    type: 'stdio',
    allowed_origins: [selectedOrigin],
  }, null, 2) + '\n';
  const browserDirectories = [
    { name: 'Chrome', directory: ['Google', 'Chrome'], required: true },
    { name: 'Chromium', directory: ['Chromium'], app: 'Chromium.app' },
    { name: 'Edge', directory: ['Microsoft Edge'], app: 'Microsoft Edge.app' },
    { name: 'Brave', directory: ['BraveSoftware', 'Brave-Browser'], app: 'Brave Browser.app' },
  ];
  const registered = [];
  for (const browser of browserDirectories) {
    if (!browser.required && !['/Applications', path.join(os.homedir(), 'Applications')]
      .some(directory => fs.existsSync(path.join(directory, browser.app)))) continue;
    try {
      const registrationDirectory = path.join(supportDirectory, ...browser.directory, 'NativeMessagingHosts');
      fs.mkdirSync(registrationDirectory, { recursive: true });
      writeAtomic(path.join(registrationDirectory, `${HOST_NAME}.json`), manifest, 0o600);
      registered.push(browser.name);
    } catch (error) {
      if (browser.required) throw error;
      console.error(`Optional ${browser.name} setup was unavailable. AirBridge setup continues for Chrome.`);
    }
  }

  console.log(`AirBridge host helper installed for ${registered.join(', ')}.`);
  console.log(`Authorized Chrome extension ID: ${extensionId}`);
  console.log('Open or reload AirBridge in Chrome, then click its icon to connect.');
  console.log('Other devices can join from their browsers using the pairing QR code.');
}

try {
  install();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
