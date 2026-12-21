#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { execFileSync } = require('node:child_process');

const SERVICE_LABEL = 'com.airbridge.server';
const HOST_NAME = 'com.airbridge.host';
const DEFAULT_EXTENSION_ID = 'mmcdohjcjbkehiabglfbjoppdlclnndc';

function xmlEscape(value) {
  return value.replace(
    /[&<>"']/g,
    (character) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&apos;',
      })[character],
  );
}

function shellQuote(value) {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

function systemdQuote(value) {
  return '"' + value.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

function cmdQuote(value) {
  return '"' + value.replace(/"/g, '""') + '"';
}

function writeAtomic(filePath, contents, mode) {
  const temporaryPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(temporaryPath, contents, { mode, flag: 'wx' });
    fs.renameSync(temporaryPath, filePath);
    if (process.platform !== 'win32' && typeof mode === 'number') {
      fs.chmodSync(filePath, mode);
    }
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

function buildNativeManifest(launcherPath, extensionOrigin) {
  return {
    name: HOST_NAME,
    description:
      'Starts the local AirBridge service for the AirBridge extension.',
    path: launcherPath,
    type: 'stdio',
    allowed_origins: [extensionOrigin],
  };
}

function validateManifestFile(
  manifestPath,
  expectedLauncherPath,
  expectedOrigin,
) {
  const raw = fs.readFileSync(manifestPath, 'utf8');
  const parsed = JSON.parse(raw);
  if (
    !parsed ||
    parsed.name !== HOST_NAME ||
    parsed.type !== 'stdio' ||
    parsed.path !== expectedLauncherPath ||
    !Array.isArray(parsed.allowed_origins) ||
    !parsed.allowed_origins.includes(expectedOrigin)
  ) {
    throw new Error(
      `Native messaging manifest validation failed at ${manifestPath}`,
    );
  }
  if (!fs.statSync(expectedLauncherPath, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(
      `Native messaging launcher is missing at ${expectedLauncherPath}`,
    );
  }
  return parsed;
}

function serviceIsCurrent(
  servicePlist,
  projectDir,
  nodePath,
  serverPath,
  extensionId,
  execFileSyncFn,
) {
  if (!fs.existsSync(servicePlist)) return false;
  try {
    const plist = JSON.parse(
      execFileSyncFn(
        '/usr/bin/plutil',
        ['-convert', 'json', '-o', '-', servicePlist],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      ),
    );
    const args = plist.ProgramArguments;
    const environment = plist.EnvironmentVariables;
    return (
      plist.Label === SERVICE_LABEL &&
      samePath(plist.WorkingDirectory, projectDir) &&
      Array.isArray(args) &&
      args.length === 2 &&
      samePath(args[0], nodePath) &&
      typeof args[1] === 'string' &&
      samePath(path.resolve(projectDir, args[1]), serverPath) &&
      environment?.PORT === '5050' &&
      environment?.AUTO_OPEN === 'false' &&
      environment?.AIRBRIDGE_EXTENSION_ID === extensionId &&
      plist.RunAtLoad === true &&
      plist.KeepAlive === true
    );
  } catch {
    return false;
  }
}

function installMacOS({
  projectDir,
  serverPath,
  hostSource,
  nodePath,
  extensionId,
  selectedOrigin,
  homeDir,
  execFileSyncFn,
  applicationsDirectories,
}) {
  const supportDirectory = path.join(homeDir, 'Library', 'Application Support');
  const nativeDirectory = path.join(
    supportDirectory,
    'AirBridge',
    'native-host',
  );
  const launchAgentDirectory = path.join(homeDir, 'Library', 'LaunchAgents');
  const servicePlist = path.join(
    launchAgentDirectory,
    `${SERVICE_LABEL}.plist`,
  );
  fs.mkdirSync(nativeDirectory, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') fs.chmodSync(nativeDirectory, 0o700);
  fs.mkdirSync(launchAgentDirectory, { recursive: true });

  const installedHost = path.join(nativeDirectory, 'host.cjs');
  const launcher = path.join(nativeDirectory, 'airbridge-native-host');
  writeAtomic(installedHost, fs.readFileSync(hostSource), 0o600);
  writeAtomic(
    path.join(nativeDirectory, 'config.json'),
    JSON.stringify(
      {
        platform: 'darwin',
        projectDir,
        nodePath,
        serviceLabel: SERVICE_LABEL,
        servicePlist,
        extensionOrigin: selectedOrigin,
      },
      null,
      2,
    ) + '\n',
    0o600,
  );
  writeAtomic(
    launcher,
    `#!/bin/sh\nexec ${shellQuote(nodePath)} ${shellQuote(installedHost)} "$@"\n`,
    0o700,
  );

  if (
    !serviceIsCurrent(
      servicePlist,
      projectDir,
      nodePath,
      serverPath,
      extensionId,
      execFileSyncFn,
    )
  ) {
    try {
      if (typeof process.getuid === 'function') {
        execFileSyncFn(
          '/bin/launchctl',
          ['bootout', `gui/${process.getuid()}/${SERVICE_LABEL}`],
          { stdio: 'ignore' },
        );
      }
    } catch {
      /* It may not be running yet. */
    }
    const logDirectory = path.join(homeDir, 'Library', 'Logs', 'AirBridge');
    fs.mkdirSync(logDirectory, { recursive: true, mode: 0o700 });
    const logFile = path.join(logDirectory, 'server.log');
    writeAtomic(
      servicePlist,
      `<?xml version="1.0" encoding="UTF-8"?>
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
`,
      0o600,
    );
  }

  const manifestJson =
    JSON.stringify(buildNativeManifest(launcher, selectedOrigin), null, 2) +
    '\n';
  const browserDirectories = [
    { name: 'Chrome', directory: ['Google', 'Chrome'], required: true },
    { name: 'Chromium', directory: ['Chromium'], app: 'Chromium.app' },
    { name: 'Edge', directory: ['Microsoft Edge'], app: 'Microsoft Edge.app' },
    {
      name: 'Brave',
      directory: ['BraveSoftware', 'Brave-Browser'],
      app: 'Brave Browser.app',
    },
  ];
  const registered = [];
  const manifestPaths = [];
  const searchAppDirs = applicationsDirectories || [
    '/Applications',
    path.join(homeDir, 'Applications'),
  ];
  for (const browser of browserDirectories) {
    if (
      !browser.required &&
      !searchAppDirs.some((directory) =>
        fs.existsSync(path.join(directory, browser.app)),
      )
    )
      continue;
    try {
      const registrationDirectory = path.join(
        supportDirectory,
        ...browser.directory,
        'NativeMessagingHosts',
      );
      fs.mkdirSync(registrationDirectory, { recursive: true });
      const manifestPath = path.join(
        registrationDirectory,
        `${HOST_NAME}.json`,
      );
      writeAtomic(manifestPath, manifestJson, 0o600);
      validateManifestFile(manifestPath, launcher, selectedOrigin);
      registered.push(browser.name);
      manifestPaths.push(manifestPath);
    } catch (error) {
      if (browser.required) throw error;
      console.error(
        `Optional ${browser.name} setup was unavailable. AirBridge setup continues for Chrome.`,
      );
    }
  }

  return {
    registered,
    manifestPaths,
    launcher,
    nativeDirectory,
    serviceFile: servicePlist,
  };
}

function installLinux({
  projectDir,
  serverPath,
  hostSource,
  nodePath,
  extensionId,
  selectedOrigin,
  homeDir,
  env,
}) {
  const dataHome = env.XDG_DATA_HOME || path.join(homeDir, '.local', 'share');
  const configHome = env.XDG_CONFIG_HOME || path.join(homeDir, '.config');
  const nativeDirectory = path.join(dataHome, 'airbridge', 'native-host');
  const systemdUserDir = path.join(configHome, 'systemd', 'user');
  const serviceUnit = path.join(systemdUserDir, `${SERVICE_LABEL}.service`);

  fs.mkdirSync(nativeDirectory, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') fs.chmodSync(nativeDirectory, 0o700);
  fs.mkdirSync(systemdUserDir, { recursive: true });

  const installedHost = path.join(nativeDirectory, 'host.cjs');
  const launcher = path.join(nativeDirectory, 'airbridge-native-host');
  const pidFile = path.join(nativeDirectory, 'server.pid');
  writeAtomic(installedHost, fs.readFileSync(hostSource), 0o600);
  writeAtomic(
    path.join(nativeDirectory, 'config.json'),
    JSON.stringify(
      {
        platform: 'linux',
        projectDir,
        nodePath,
        serviceLabel: SERVICE_LABEL,
        serviceUnit,
        pidFile,
        extensionOrigin: selectedOrigin,
      },
      null,
      2,
    ) + '\n',
    0o600,
  );
  writeAtomic(
    launcher,
    `#!/bin/sh\nexec ${shellQuote(nodePath)} ${shellQuote(installedHost)} "$@"\n`,
    0o700,
  );

  writeAtomic(
    serviceUnit,
    `[Unit]
Description=AirBridge Local File Transfer Server
After=network-online.target

[Service]
Type=simple
WorkingDirectory=${systemdQuote(projectDir)}
ExecStart=${systemdQuote(nodePath)} ${systemdQuote(serverPath)}
Environment=PORT=5050
Environment=AUTO_OPEN=false
Environment=AIRBRIDGE_EXTENSION_ID=${extensionId}
Restart=on-failure
RestartSec=2

[Install]
WantedBy=default.target
`,
    0o600,
  );

  const manifestJson =
    JSON.stringify(buildNativeManifest(launcher, selectedOrigin), null, 2) +
    '\n';
  const browserDirectories = [
    { name: 'Chrome', directory: ['google-chrome'], required: true },
    { name: 'Chromium', directory: ['chromium'], required: false },
    { name: 'Edge', directory: ['microsoft-edge'], required: false },
    {
      name: 'Brave',
      directory: ['BraveSoftware', 'Brave-Browser'],
      required: false,
    },
  ];
  const registered = [];
  const manifestPaths = [];
  for (const browser of browserDirectories) {
    const browserRoot = path.join(configHome, ...browser.directory);
    if (!browser.required && !fs.existsSync(browserRoot)) continue;
    try {
      const registrationDirectory = path.join(
        browserRoot,
        'NativeMessagingHosts',
      );
      fs.mkdirSync(registrationDirectory, { recursive: true });
      const manifestPath = path.join(
        registrationDirectory,
        `${HOST_NAME}.json`,
      );
      writeAtomic(manifestPath, manifestJson, 0o600);
      validateManifestFile(manifestPath, launcher, selectedOrigin);
      registered.push(browser.name);
      manifestPaths.push(manifestPath);
    } catch (error) {
      if (browser.required) throw error;
      console.error(
        `Optional ${browser.name} setup was unavailable. AirBridge setup continues for Chrome.`,
      );
    }
  }

  return {
    registered,
    manifestPaths,
    launcher,
    nativeDirectory,
    serviceFile: serviceUnit,
  };
}

function installWindows({
  projectDir,
  serverPath,
  hostSource,
  nodePath,
  extensionId,
  selectedOrigin,
  homeDir,
  env,
  execFileSyncFn,
}) {
  const localAppData =
    env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local');
  const nativeDirectory = path.join(localAppData, 'AirBridge', 'native-host');
  fs.mkdirSync(nativeDirectory, { recursive: true });

  const installedHost = path.join(nativeDirectory, 'host.cjs');
  const launcher = path.join(nativeDirectory, 'airbridge-native-host.cmd');
  const serverLauncher = path.join(nativeDirectory, 'start-server.cmd');
  const pidFile = path.join(nativeDirectory, 'server.pid');
  const manifestPath = path.join(nativeDirectory, `${HOST_NAME}.json`);

  writeAtomic(installedHost, fs.readFileSync(hostSource), 0o600);
  writeAtomic(
    path.join(nativeDirectory, 'config.json'),
    JSON.stringify(
      {
        platform: 'win32',
        projectDir,
        nodePath,
        serviceLabel: SERVICE_LABEL,
        serverLauncher,
        pidFile,
        extensionOrigin: selectedOrigin,
      },
      null,
      2,
    ) + '\n',
    0o600,
  );
  writeAtomic(
    launcher,
    `@echo off\r\n${cmdQuote(nodePath)} ${cmdQuote(installedHost)} %*\r\n`,
    0o700,
  );
  writeAtomic(
    serverLauncher,
    `@echo off\r\nset PORT=5050\r\nset AUTO_OPEN=false\r\nset AIRBRIDGE_EXTENSION_ID=${extensionId}\r\ncd /d ${cmdQuote(projectDir)}\r\n${cmdQuote(nodePath)} ${cmdQuote(serverPath)}\r\n`,
    0o700,
  );

  const manifestJson =
    JSON.stringify(buildNativeManifest(launcher, selectedOrigin), null, 2) +
    '\n';
  writeAtomic(manifestPath, manifestJson, 0o600);
  validateManifestFile(manifestPath, launcher, selectedOrigin);

  const registryTargets = [
    {
      name: 'Chrome',
      key: `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${HOST_NAME}`,
      required: true,
    },
    {
      name: 'Edge',
      key: `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\${HOST_NAME}`,
      required: false,
    },
    {
      name: 'Brave',
      key: `HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\${HOST_NAME}`,
      required: false,
    },
    {
      name: 'Chromium',
      key: `HKCU\\Software\\Chromium\\NativeMessagingHosts\\${HOST_NAME}`,
      required: false,
    },
  ];
  const registered = [];
  for (const target of registryTargets) {
    try {
      execFileSyncFn(
        'reg.exe',
        ['add', target.key, '/ve', '/t', 'REG_SZ', '/d', manifestPath, '/f'],
        {
          stdio: 'ignore',
        },
      );
      registered.push(target.name);
    } catch (error) {
      if (target.required) throw error;
      console.error(
        `Optional ${target.name} registry setup was unavailable. AirBridge setup continues for Chrome.`,
      );
    }
  }

  return {
    registered,
    manifestPaths: [manifestPath],
    launcher,
    nativeDirectory,
    serviceFile: serverLauncher,
  };
}

function install(options = {}) {
  const extensionId =
    options.extensionId || process.argv[2] || DEFAULT_EXTENSION_ID;
  if (!/^[a-p]{32}$/.test(extensionId)) {
    throw new Error(
      'Pass the 32-letter extension ID shown in the Chrome extensions page or Chrome Web Store dashboard.',
    );
  }
  const selectedOrigin = `chrome-extension://${extensionId}/`;
  const platform = options.platform || process.platform;
  if (!['darwin', 'linux', 'win32'].includes(platform)) {
    throw new Error(
      `Unsupported operating system: ${platform}. AirBridge supports macOS, Windows, and Linux.`,
    );
  }

  const projectDir =
    options.projectDir || fs.realpathSync(path.resolve(__dirname, '..'));
  const serverPath = path.join(projectDir, 'server', 'index.js');
  const hostSource = options.hostSource || path.join(__dirname, 'host.cjs');
  const dashboardPath = path.join(projectDir, 'server', 'public', 'index.html');
  const nodePath = options.nodePath || process.execPath;
  const homeDir = options.homeDir || os.homedir();
  const env = options.env || process.env;
  const execFileSyncFn = options.execFileSyncFn || execFileSync;

  const requiredFiles = options.skipDashboardCheck
    ? [serverPath, hostSource]
    : [serverPath, hostSource, dashboardPath];
  for (const requiredFile of requiredFiles) {
    if (!fs.statSync(requiredFile, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(
        `Required AirBridge file is missing. Run npm run setup in ${projectDir} and try again. Missing file ${requiredFile}`,
      );
    }
  }
  fs.accessSync(
    nodePath,
    platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK,
  );

  if (!options.skipDependencyCheck) {
    const serverRequire = createRequire(serverPath);
    const serverPackage = serverRequire('./package.json');
    for (const dependency of Object.keys(serverPackage.dependencies || {})) {
      try {
        serverRequire.resolve(dependency);
      } catch {
        throw new Error(
          `AirBridge dependency ${dependency} is missing. Run npm run setup in ${projectDir} and try again.`,
        );
      }
    }
  }

  const ctx = {
    projectDir,
    serverPath,
    hostSource,
    nodePath,
    extensionId,
    selectedOrigin,
    homeDir,
    env,
    execFileSyncFn,
    applicationsDirectories: options.applicationsDirectories,
  };

  let result;
  if (platform === 'darwin') {
    result = installMacOS(ctx);
  } else if (platform === 'linux') {
    result = installLinux(ctx);
  } else {
    result = installWindows(ctx);
  }

  if (!options.silent) {
    console.log(
      `AirBridge host helper installed for ${result.registered.join(', ')} (${platform}).`,
    );
    console.log(`Authorized Chrome extension ID: ${extensionId}`);
    console.log(
      'Open or reload AirBridge in Chrome, then click its icon to connect.',
    );
    console.log(
      'Other devices can join from their browsers using the pairing QR code.',
    );
  }

  return result;
}

if (require.main === module) {
  try {
    install();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

module.exports = {
  HOST_NAME,
  SERVICE_LABEL,
  buildNativeManifest,
  validateManifestFile,
  install,
};
