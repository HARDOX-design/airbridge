const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  HOST_NAME,
  SERVICE_LABEL,
  install,
  validateManifestFile,
} = require('../../native-host/install.cjs');

const VALID_EXTENSION_ID = 'mmcdohjcjbkehiabglfbjoppdlclnndc';
const PROJECT_DIR = path.resolve(__dirname, '..', '..');

function makeTempHome(prefix) {
  return fs.mkdtempSync(
    path.join(os.tmpdir(), `airbridge-native-host-${prefix}-`),
  );
}

test('native-host/install.cjs installs and validates manifest + systemd unit on Linux', () => {
  const homeDir = makeTempHome('linux');
  try {
    // Pre-create Chromium config dir so optional Chromium target is also registered
    fs.mkdirSync(path.join(homeDir, '.config', 'chromium'), {
      recursive: true,
    });

    const result = install({
      extensionId: VALID_EXTENSION_ID,
      platform: 'linux',
      homeDir,
      env: {},
      projectDir: PROJECT_DIR,
      skipDashboardCheck: true,
      skipDependencyCheck: true,
      silent: true,
    });

    assert.ok(result.registered.includes('Chrome'));
    assert.ok(result.registered.includes('Chromium'));
    assert.equal(result.manifestPaths.length, 2);

    const expectedOrigin = `chrome-extension://${VALID_EXTENSION_ID}/`;
    for (const manifestPath of result.manifestPaths) {
      const parsed = validateManifestFile(
        manifestPath,
        result.launcher,
        expectedOrigin,
      );
      assert.equal(parsed.name, HOST_NAME);
      assert.equal(parsed.type, 'stdio');
    }

    assert.ok(fs.existsSync(result.serviceFile));
    const unitText = fs.readFileSync(result.serviceFile, 'utf8');
    assert.match(unitText, /Environment=PORT=5050/);
    assert.match(unitText, /Environment=AUTO_OPEN=false/);
    assert.match(
      unitText,
      new RegExp(`Environment=AIRBRIDGE_EXTENSION_ID=${VALID_EXTENSION_ID}`),
    );

    const config = JSON.parse(
      fs.readFileSync(path.join(result.nativeDirectory, 'config.json'), 'utf8'),
    );
    assert.equal(config.platform, 'linux');
    assert.equal(config.serviceLabel, SERVICE_LABEL);
    assert.equal(config.extensionOrigin, expectedOrigin);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('native-host/install.cjs installs and validates manifest + registry entries on Windows', () => {
  const homeDir = makeTempHome('win32');
  const regCalls = [];
  try {
    const result = install({
      extensionId: VALID_EXTENSION_ID,
      platform: 'win32',
      homeDir,
      env: { LOCALAPPDATA: path.join(homeDir, 'AppData', 'Local') },
      projectDir: PROJECT_DIR,
      skipDashboardCheck: true,
      skipDependencyCheck: true,
      silent: true,
      execFileSyncFn: (cmd, args) => {
        regCalls.push({ cmd, args });
        return '';
      },
    });

    assert.ok(result.registered.includes('Chrome'));
    assert.equal(result.manifestPaths.length, 1);
    assert.ok(result.launcher.endsWith('airbridge-native-host.cmd'));
    assert.ok(result.serviceFile.endsWith('start-server.cmd'));

    const expectedOrigin = `chrome-extension://${VALID_EXTENSION_ID}/`;
    const parsed = validateManifestFile(
      result.manifestPaths[0],
      result.launcher,
      expectedOrigin,
    );
    assert.equal(parsed.name, HOST_NAME);
    assert.equal(parsed.path, result.launcher);

    const chromeRegCall = regCalls.find(
      (call) =>
        call.cmd === 'reg.exe' &&
        call.args.includes(
          `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${HOST_NAME}`,
        ),
    );
    assert.ok(
      chromeRegCall,
      'Expected reg.exe call registering Chrome native messaging host',
    );
    assert.ok(chromeRegCall.args.includes(result.manifestPaths[0]));
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('native-host/install.cjs installs and validates manifest + LaunchAgent plist on macOS', () => {
  const homeDir = makeTempHome('darwin');
  try {
    const result = install({
      extensionId: VALID_EXTENSION_ID,
      platform: 'darwin',
      homeDir,
      env: {},
      projectDir: PROJECT_DIR,
      skipDashboardCheck: true,
      skipDependencyCheck: true,
      silent: true,
      execFileSyncFn: () => '',
      applicationsDirectories: [path.join(homeDir, 'Applications')],
    });

    assert.ok(result.registered.includes('Chrome'));
    assert.equal(result.manifestPaths.length, 1);
    assert.ok(fs.existsSync(result.serviceFile));
    const plistText = fs.readFileSync(result.serviceFile, 'utf8');
    assert.match(plistText, new RegExp(`<string>${SERVICE_LABEL}</string>`));
    assert.match(
      plistText,
      new RegExp(`<string>${VALID_EXTENSION_ID}</string>`),
    );

    const expectedOrigin = `chrome-extension://${VALID_EXTENSION_ID}/`;
    const parsed = validateManifestFile(
      result.manifestPaths[0],
      result.launcher,
      expectedOrigin,
    );
    assert.equal(parsed.name, HOST_NAME);
    assert.equal(parsed.path, result.launcher);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('native-host/install.cjs rejects invalid extension IDs', () => {
  assert.throws(
    () =>
      install({
        extensionId: 'not-a-valid-id',
        platform: 'linux',
        skipDashboardCheck: true,
        skipDependencyCheck: true,
        silent: true,
      }),
    /32-letter extension ID/,
  );
});
