import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const ROOT_INSTALL_SH = path.join(REPO_ROOT, 'install.sh');
const INSTALL_SH = path.join(REPO_ROOT, 'server-go', 'install.sh');
const INSTALL_PS1 = path.join(REPO_ROOT, 'server-go', 'install.ps1');
const COMMON_INSTALL_LIB = path.join(
  REPO_ROOT,
  'scripts',
  'lib',
  'installer-common.sh',
);
const GENERATE_INSTALLERS_SCRIPT = path.join(
  REPO_ROOT,
  'scripts',
  'generate-installers.mjs',
);

const UNIX_ASSET_NAME = 'AirBridge-2.0.0-linux-x64.tar.xz';
const UNIX_BIN_NAME = 'AirBridge-2.0.0-linux-x64';
const WIN_ASSET_NAME = 'AirBridge-2.0.0-windows-x64.zip';
const WIN_BIN_NAME = 'AirBridge-2.0.0-windows-x64.exe';
const GO_RELEASE_MARKER = 'airbridge-go-release.json';
const UNIX_PARSERS = ['jq', 'python3', 'awk'];

const HAS_PWSH =
  spawnSync('pwsh', ['--version'], { encoding: 'utf8' }).status === 0;

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function findExecutable(name) {
  if (name === 'python3') {
    const resolved = spawnSync(
      'python3',
      ['-c', 'import sys; print(sys.executable)'],
      { encoding: 'utf8' },
    );
    if (resolved.status === 0) {
      const exe = resolved.stdout.trim();
      if (exe && fs.existsSync(exe)) {
        return exe;
      }
    }
  }
  const pathDirs = (process.env.PATH || '').split(path.delimiter);
  for (const dir of pathDirs) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    try {
      if (!fs.statSync(candidate).isFile()) continue;
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // continue searching PATH
    }
  }
  return null;
}

function writeExecutable(filePath, content) {
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  fs.chmodSync(filePath, 0o755);
}

function createUnixFixture(options = {}) {
  const {
    includeSumsAsset = true,
    includeGoMarker = true,
    sumsContent = null,
    sumsBuilder = null,
    hashTool = 'sha256sum',
    parserTool = 'awk',
    failHash = false,
    includeDownloadTools = true,
    includeXz = true,
    failOnCurl = false,
    dummyBinContent = null,
    releasesBuilder = null,
    expectedApiUrl = null,
    osName = 'Linux',
    archName = 'x86_64',
    assetName = UNIX_ASSET_NAME,
    binName = UNIX_BIN_NAME,
    recordMacosTools = false,
  } = options;

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-install-sh-'));
  const homeDir = path.join(root, 'home');
  const binDir = path.join(root, 'bin');
  const dataDir = path.join(root, 'data');
  const uploadsDir = path.join(root, 'uploads');
  const fixtureDir = path.join(root, 'fixtures');
  const stageDir = path.join(root, 'stage');
  const stubBinDir = path.join(root, 'stub-bin');
  const macosLogPath = path.join(root, 'macos-tools.log');

  for (const dir of [
    homeDir,
    binDir,
    dataDir,
    uploadsDir,
    fixtureDir,
    stageDir,
    stubBinDir,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const dummyBinPath = path.join(stageDir, binName);
  writeExecutable(
    dummyBinPath,
    dummyBinContent ?? '#!/bin/sh\necho "airbridge-stub $*"\n',
  );

  const archivePath = path.join(fixtureDir, assetName);
  const tarResult = spawnSync(
    'tar',
    ['-cJf', archivePath, '-C', stageDir, binName],
    { encoding: 'utf8' },
  );
  assert.equal(
    tarResult.status,
    0,
    `Failed to build test archive: ${tarResult.stderr || tarResult.stdout}`,
  );

  const archiveDigest = sha256File(archivePath);
  const resolvedSums = sumsBuilder
    ? sumsBuilder(archiveDigest)
    : sumsContent !== null
      ? sumsContent
      : `${archiveDigest}  ${assetName}\n`;
  const sumsPath = path.join(fixtureDir, 'SHA256SUMS.txt');
  fs.writeFileSync(sumsPath, resolvedSums);

  const assetUrl = `https://example.invalid/downloads/${assetName}`;
  const sumsUrl = 'https://example.invalid/downloads/SHA256SUMS.txt';
  const markerUrl = `https://example.invalid/downloads/${GO_RELEASE_MARKER}`;
  const assets = [{ name: assetName, browser_download_url: assetUrl }];
  if (includeSumsAsset) {
    assets.push({ name: 'SHA256SUMS.txt', browser_download_url: sumsUrl });
  }
  if (includeGoMarker) {
    assets.push({ name: GO_RELEASE_MARKER, browser_download_url: markerUrl });
  }
  const releasesPayload = releasesBuilder
    ? releasesBuilder({ assetUrl, sumsUrl, markerUrl, assets })
    : [{ draft: false, assets }];
  const releaseJsonPath = path.join(fixtureDir, 'releases.json');
  fs.writeFileSync(releaseJsonPath, JSON.stringify(releasesPayload, null, 2));

  // Symlink only the specific commands needed for an isolated PATH.
  const baseTools = [
    'bash',
    'mktemp',
    'rm',
    'mkdir',
    'cp',
    'mv',
    'chmod',
    'find',
    'head',
    'tr',
    'cat',
    'dirname',
  ];
  const downloadTools = includeDownloadTools
    ? includeXz
      ? ['tar', 'xz']
      : ['tar']
    : [];
  for (const tool of [...baseTools, ...downloadTools]) {
    const resolved = findExecutable(tool);
    if (resolved) {
      fs.symlinkSync(resolved, path.join(stubBinDir, tool));
    }
  }
  if (includeDownloadTools && parserTool) {
    const resolvedParser = findExecutable(parserTool);
    assert.ok(resolvedParser, `Expected ${parserTool} to exist on test host`);
    fs.symlinkSync(resolvedParser, path.join(stubBinDir, parserTool));
  }

  if (failHash) {
    writeExecutable(
      path.join(stubBinDir, 'sha256sum'),
      '#!/bin/sh\necho "simulated hash failure" >&2\nexit 1\n',
    );
  } else if (hashTool === 'sha256sum' || hashTool === 'shasum') {
    const resolved = findExecutable(hashTool);
    assert.ok(resolved, `Expected ${hashTool} to exist on test host`);
    fs.symlinkSync(resolved, path.join(stubBinDir, hashTool));
  }

  if (recordMacosTools) {
    writeExecutable(
      path.join(stubBinDir, 'xattr'),
      `#!/bin/sh\necho "xattr $*" >> "${macosLogPath}"\n`,
    );
    writeExecutable(
      path.join(stubBinDir, 'codesign'),
      `#!/bin/sh\necho "codesign $*" >> "${macosLogPath}"\n`,
    );
  }

  // Deterministic uname stub so tests behave identically on macOS/Linux.
  writeExecutable(
    path.join(stubBinDir, 'uname'),
    `#!/bin/sh
if [ "$1" = "-s" ]; then
  echo "${osName}"
elif [ "$1" = "-m" ]; then
  echo "${archName}"
else
  echo "${osName}"
fi
`,
  );

  if (includeDownloadTools) {
    const apiUrlPattern = expectedApiUrl
      ? `"${expectedApiUrl}"`
      : 'https://api.github.com/repos/*/releases*';
    writeExecutable(
      path.join(stubBinDir, 'curl'),
      failOnCurl
        ? `#!/bin/sh
echo "unexpected curl invocation: $*" >&2
exit 99
`
        : `#!/bin/sh
set -eu
url=""
out=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o)
      out="$2"
      shift 2
      ;;
    -*)
      shift
      ;;
    *)
      url="$1"
      shift
      ;;
  esac
done
case "$url" in
  ${apiUrlPattern})
    src="${releaseJsonPath}"
    ;;
  "${assetUrl}")
    src="${archivePath}"
    ;;
  "${sumsUrl}")
    src="${sumsPath}"
    ;;
  *)
    echo "unexpected curl url: $url" >&2
    exit 1
    ;;
esac
if [ -n "$out" ]; then
  cp "$src" "$out"
else
  cat "$src"
fi
`,
    );
  }

  return {
    root,
    homeDir,
    binDir,
    dataDir,
    uploadsDir,
    stubBinDir,
    dummyBinPath,
    archiveDigest,
    macosLogPath,
    installedBinPath: path.join(binDir, 'airbridge-server'),
    legacyBinPath: path.join(binDir, 'airbridge'),
  };
}

function runRootUnixInstall(fixture, extraArgs = [], { piped = false } = {}) {
  const bashPath = findExecutable('bash');
  assert.ok(bashPath, 'Expected bash to exist on test host');
  const env = {
    HOME: fixture.homeDir,
    PATH: fixture.stubBinDir,
    AIRBRIDGE_BIN_DIR: fixture.binDir,
    AIRBRIDGE_DATA_DIR: fixture.dataDir,
    AIRBRIDGE_UPLOADS_DIR: fixture.uploadsDir,
  };
  const args = piped
    ? extraArgs.length > 0
      ? ['-s', '--', ...extraArgs]
      : ['-s']
    : [ROOT_INSTALL_SH, ...extraArgs];
  const input = piped ? fs.readFileSync(ROOT_INSTALL_SH, 'utf8') : undefined;
  return spawnSync(bashPath, args, {
    encoding: 'utf8',
    env,
    input,
  });
}

function runUnixInstall(fixture, extraArgs = [], { piped = false } = {}) {
  const bashPath = findExecutable('bash');
  assert.ok(bashPath, 'Expected bash to exist on test host');
  const env = {
    HOME: fixture.homeDir,
    PATH: fixture.stubBinDir,
    AIRBRIDGE_BIN_DIR: fixture.binDir,
    AIRBRIDGE_DATA_DIR: fixture.dataDir,
    AIRBRIDGE_UPLOADS_DIR: fixture.uploadsDir,
  };
  const args = piped
    ? ['-s', '--', '--no-autostart', '--no-open', ...extraArgs]
    : [INSTALL_SH, '--no-autostart', '--no-open', ...extraArgs];
  const input = piped ? fs.readFileSync(INSTALL_SH, 'utf8') : undefined;
  return spawnSync(bashPath, args, {
    encoding: 'utf8',
    env,
    input,
  });
}

test('install.sh installs archive when LF SHA256SUMS.txt matches', () => {
  const fixture = createUnixFixture();
  try {
    const result = runUnixInstall(fixture);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /SHA-256 verified\./);
    assert.equal(fs.existsSync(fixture.installedBinPath), true);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('install.sh handles CRLF, uppercase hex digests, and *filename binary prefix', () => {
  const fixture = createUnixFixture({
    sumsBuilder: (digest) =>
      `# release checksums\r\n${digest.toUpperCase()} *${UNIX_ASSET_NAME}\r\n`,
  });
  try {
    const result = runUnixInstall(fixture);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /SHA-256 verified\./);
    assert.equal(fs.existsSync(fixture.installedBinPath), true);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test(
  'install.sh verifies checksums with shasum when sha256sum is absent',
  {
    skip: !findExecutable('shasum') && 'shasum is not available',
  },
  () => {
    const fixture = createUnixFixture({ hashTool: 'shasum' });
    try {
      const result = runUnixInstall(fixture);
      assert.equal(result.status, 0, result.stderr || result.stdout);
      assert.match(result.stdout, /SHA-256 verified\./);
      assert.equal(fs.existsSync(fixture.installedBinPath), true);
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  },
);

test('install.sh fails closed when hash tool exits non-zero', () => {
  const fixture = createUnixFixture({ failHash: true });
  try {
    const result = runUnixInstall(fixture);
    assert.notEqual(
      result.status,
      0,
      'Expected non-zero exit when hash tool fails',
    );
    assert.match(result.stderr, /failed to compute SHA-256 digest/i);
    assert.equal(fs.existsSync(fixture.installedBinPath), false);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('install.sh fails closed when SHA256SUMS.txt asset is missing from release', () => {
  const fixture = createUnixFixture({ includeSumsAsset: false });
  try {
    const result = runUnixInstall(fixture);
    assert.notEqual(
      result.status,
      0,
      'Expected non-zero exit without SHA256SUMS.txt',
    );
    assert.match(result.stderr, /missing SHA256SUMS\.txt/i);
    assert.equal(fs.existsSync(fixture.installedBinPath), false);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('install.sh fails closed when archive entry is missing from SHA256SUMS.txt', () => {
  const fixture = createUnixFixture({
    sumsContent: `${'a'.repeat(64)}  AirBridge-2.0.0-macos-arm64.tar.xz\n`,
  });
  try {
    const result = runUnixInstall(fixture);
    assert.notEqual(
      result.status,
      0,
      'Expected non-zero exit when entry is missing',
    );
    assert.match(result.stderr, /does not contain an entry/i);
    assert.equal(fs.existsSync(fixture.installedBinPath), false);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('install.sh rejects substring and regex-metacharacter filename collisions', () => {
  const fixture = createUnixFixture();
  try {
    const regexDotVariant = UNIX_ASSET_NAME.replaceAll('.', 'X');
    fs.writeFileSync(
      path.join(fixture.root, 'fixtures', 'SHA256SUMS.txt'),
      [
        `${fixture.archiveDigest}  extra-${UNIX_ASSET_NAME}`,
        `${fixture.archiveDigest}  ${UNIX_ASSET_NAME}.sig`,
        `${fixture.archiveDigest}  ${regexDotVariant}`,
        '',
      ].join('\n'),
    );
    const result = runUnixInstall(fixture);
    assert.notEqual(
      result.status,
      0,
      'Expected non-zero exit on filename collision',
    );
    assert.match(result.stderr, /does not contain an entry/i);
    assert.equal(fs.existsSync(fixture.installedBinPath), false);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('install.sh fails closed on digest mismatch', () => {
  const fixture = createUnixFixture({
    sumsContent: `${'0'.repeat(64)}  ${UNIX_ASSET_NAME}\n`,
  });
  try {
    const result = runUnixInstall(fixture);
    assert.notEqual(
      result.status,
      0,
      'Expected non-zero exit on digest mismatch',
    );
    assert.match(result.stderr, /SHA-256 verification failed/i);
    assert.equal(fs.existsSync(fixture.installedBinPath), false);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('install.sh fails closed on malformed digest in SHA256SUMS.txt', () => {
  const fixture = createUnixFixture({
    sumsContent: `not-a-valid-digest  ${UNIX_ASSET_NAME}\n`,
  });
  try {
    const result = runUnixInstall(fixture);
    assert.notEqual(
      result.status,
      0,
      'Expected non-zero exit on malformed digest',
    );
    assert.match(result.stderr, /invalid SHA-256 digest/i);
    assert.equal(fs.existsSync(fixture.installedBinPath), false);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('install.sh fails closed when neither shasum nor sha256sum is installed', () => {
  const fixture = createUnixFixture({ hashTool: null });
  try {
    const result = runUnixInstall(fixture);
    assert.notEqual(
      result.status,
      0,
      'Expected non-zero exit without hash tools',
    );
    assert.match(result.stderr, /shasum or sha256sum/i);
    assert.equal(fs.existsSync(fixture.installedBinPath), false);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('install.sh preserves --from local installs without download or hash tools', () => {
  const fixture = createUnixFixture({
    hashTool: null,
    includeDownloadTools: false,
  });
  try {
    const result = runUnixInstall(fixture, ['--from', fixture.dummyBinPath]);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.equal(fs.existsSync(fixture.installedBinPath), true);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('install.sh supports piped curl | bash execution with unset BASH_SOURCE', () => {
  const fixture = createUnixFixture();
  try {
    const result = runUnixInstall(fixture, [], { piped: true });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /SHA-256 verified\./);
    assert.equal(fs.existsSync(fixture.installedBinPath), true);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('install.sh and install.ps1 contain no inline autostart templates', () => {
  const shContent = fs.readFileSync(INSTALL_SH, 'utf8');
  const psContent = fs.readFileSync(INSTALL_PS1, 'utf8');

  assert.doesNotMatch(shContent, /<key>KeepAlive<\/key>/);
  assert.doesNotMatch(shContent, /\[Unit\]/);
  assert.doesNotMatch(shContent, /airbridge-engine/);
  assert.doesNotMatch(psContent, /CreateShortcut/);
  assert.doesNotMatch(psContent, /AirBridge\.lnk/);
});

test('install.sh delegates install and uninstall subcommands to the installed binary', () => {
  const fixture = createUnixFixture({
    hashTool: null,
    includeDownloadTools: false,
  });
  try {
    const installRes = runUnixInstall(fixture, [
      '--from',
      fixture.dummyBinPath,
      '--port',
      '6161',
      '--https-port',
      '6543',
    ]);
    assert.equal(installRes.status, 0, installRes.stderr || installRes.stdout);
    assert.match(
      installRes.stdout,
      /airbridge-stub install .*--port 6161 --https-port 6543/,
    );
    assert.match(installRes.stdout, /--no-autostart/);
    assert.match(installRes.stdout, /--no-open/);

    const uninstallRes = runUnixInstall(fixture, ['--uninstall']);
    assert.equal(
      uninstallRes.status,
      0,
      uninstallRes.stderr || uninstallRes.stdout,
    );
    assert.match(uninstallRes.stdout, /airbridge-stub uninstall /);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('install.sh replaces an existing binary atomically without ETXTBSY', () => {
  const fixture = createUnixFixture({
    hashTool: null,
    includeDownloadTools: false,
  });
  try {
    const first = runUnixInstall(fixture, ['--from', fixture.dummyBinPath]);
    assert.equal(first.status, 0, first.stderr || first.stdout);
    const firstInode = fs.statSync(fixture.installedBinPath).ino;

    const second = runUnixInstall(fixture, ['--from', fixture.dummyBinPath]);
    assert.equal(second.status, 0, second.stderr || second.stdout);
    const secondInode = fs.statSync(fixture.installedBinPath).ino;

    assert.notEqual(
      secondInode,
      firstInode,
      'Expected atomic rename to replace the binary inode',
    );
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

for (const parserTool of UNIX_PARSERS) {
  test(
    `install.sh (${parserTool}) skips unmarked Node SEA and draft releases in favor of marked Go release`,
    {
      skip: !findExecutable(parserTool) && `${parserTool} is not available`,
    },
    () => {
      const fixture = createUnixFixture({
        parserTool,
        releasesBuilder: ({ assets }) => [
          {
            tag_name: 'v1.3.0',
            draft: false,
            assets: [
              {
                name: 'AirBridge-v1.3.0-linux-x64.tar.xz',
                browser_download_url:
                  'https://example.invalid/node-sea/AirBridge-v1.3.0-linux-x64.tar.xz',
              },
              {
                name: 'SHA256SUMS.txt',
                browser_download_url:
                  'https://example.invalid/node-sea/SHA256SUMS.txt',
              },
            ],
          },
          {
            tag_name: 'v2.0.0-draft',
            draft: true,
            assets: [
              {
                name: GO_RELEASE_MARKER,
                browser_download_url: `https://example.invalid/draft/${GO_RELEASE_MARKER}`,
              },
              {
                name: 'AirBridge-v2.0.0-draft-linux-x64.tar.xz',
                browser_download_url:
                  'https://example.invalid/draft/AirBridge-v2.0.0-draft-linux-x64.tar.xz',
              },
              {
                name: 'SHA256SUMS.txt',
                browser_download_url:
                  'https://example.invalid/draft/SHA256SUMS.txt',
              },
            ],
          },
          {
            tag_name: 'v2.0.0-rc.1',
            draft: false,
            assets,
          },
        ],
      });
      try {
        const result = runUnixInstall(fixture);
        assert.equal(result.status, 0, result.stderr || result.stdout);
        assert.match(result.stdout, /SHA-256 verified\./);
        assert.equal(fs.existsSync(fixture.installedBinPath), true);
      } finally {
        fs.rmSync(fixture.root, { recursive: true, force: true });
      }
    },
  );

  test(
    `install.sh (${parserTool}) bypasses Go marker requirement when --tag is explicitly provided`,
    {
      skip: !findExecutable(parserTool) && `${parserTool} is not available`,
    },
    () => {
      const fixture = createUnixFixture({
        parserTool,
        includeGoMarker: false,
        expectedApiUrl:
          'https://api.github.com/repos/ursishant/airbridge/releases/tags/go-beta-1',
        releasesBuilder: ({ assets }) => ({
          tag_name: 'go-beta-1',
          draft: false,
          assets,
        }),
      });
      try {
        const result = runUnixInstall(fixture, ['--tag', 'go-beta-1']);
        assert.equal(result.status, 0, result.stderr || result.stdout);
        assert.match(result.stdout, /SHA-256 verified\./);
        assert.equal(fs.existsSync(fixture.installedBinPath), true);
      } finally {
        fs.rmSync(fixture.root, { recursive: true, force: true });
      }
    },
  );

  test(
    `install.sh (${parserTool}) fails with actionable error when no release carries ${GO_RELEASE_MARKER}`,
    {
      skip: !findExecutable(parserTool) && `${parserTool} is not available`,
    },
    () => {
      const fixture = createUnixFixture({
        parserTool,
        includeGoMarker: false,
        releasesBuilder: () => [
          {
            tag_name: 'v1.3.0',
            draft: false,
            assets: [
              {
                name: 'AirBridge-v1.3.0-linux-x64.tar.xz',
                browser_download_url:
                  'https://example.invalid/node-sea/AirBridge-v1.3.0-linux-x64.tar.xz',
              },
              {
                name: 'SHA256SUMS.txt',
                browser_download_url:
                  'https://example.invalid/node-sea/SHA256SUMS.txt',
              },
            ],
          },
        ],
      });
      try {
        const result = runUnixInstall(fixture);
        assert.notEqual(
          result.status,
          0,
          'Expected non-zero exit when no Go marker asset exists',
        );
        assert.match(result.stderr, /airbridge-go-release\.json/);
        assert.match(result.stderr, /--tag/);
        assert.equal(fs.existsSync(fixture.installedBinPath), false);
      } finally {
        fs.rmSync(fixture.root, { recursive: true, force: true });
      }
    },
  );
}

function createPsFixture(options = {}) {
  const {
    includeSumsAsset = true,
    includeGoMarker = true,
    sumsBuilder = null,
    failHash = false,
    releasesBuilder = null,
    expectedApiUrl = null,
  } = options;

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-install-ps1-'));
  const homeDir = path.join(root, 'home');
  const localAppData = path.join(root, 'localappdata');
  const appData = path.join(root, 'appdata');
  const tempDir = path.join(root, 'temp');
  const fixtureDir = path.join(root, 'fixtures');
  const stageDir = path.join(root, 'stage');

  for (const dir of [
    homeDir,
    localAppData,
    appData,
    tempDir,
    fixtureDir,
    stageDir,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const dummyExePath = path.join(stageDir, WIN_BIN_NAME);
  fs.writeFileSync(dummyExePath, 'dummy-windows-exe\n');

  const zipPath = path.join(fixtureDir, WIN_ASSET_NAME);
  const zipResult = spawnSync(
    'pwsh',
    [
      '-NoProfile',
      '-Command',
      `Compress-Archive -Path '${dummyExePath.replaceAll("'", "''")}' -DestinationPath '${zipPath.replaceAll("'", "''")}' -Force`,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(
    zipResult.status,
    0,
    `Failed to build test zip: ${zipResult.stderr || zipResult.stdout}`,
  );

  const archiveDigest = sha256File(zipPath);
  const sumsContent = sumsBuilder
    ? sumsBuilder(archiveDigest)
    : `${archiveDigest}  ${WIN_ASSET_NAME}\n`;
  const sumsPath = path.join(fixtureDir, 'SHA256SUMS.txt');
  fs.writeFileSync(sumsPath, sumsContent);

  const assetUrl = `https://example.invalid/downloads/${WIN_ASSET_NAME}`;
  const sumsUrl = 'https://example.invalid/downloads/SHA256SUMS.txt';
  const markerUrl = `https://example.invalid/downloads/${GO_RELEASE_MARKER}`;
  const assets = [{ name: WIN_ASSET_NAME, browser_download_url: assetUrl }];
  if (includeSumsAsset) {
    assets.push({ name: 'SHA256SUMS.txt', browser_download_url: sumsUrl });
  }
  if (includeGoMarker) {
    assets.push({ name: GO_RELEASE_MARKER, browser_download_url: markerUrl });
  }
  const releasesPayload = releasesBuilder
    ? releasesBuilder({ assetUrl, sumsUrl, markerUrl, assets })
    : [{ draft: false, assets }];
  const releaseJsonPath = path.join(fixtureDir, 'releases.json');
  fs.writeFileSync(releaseJsonPath, JSON.stringify(releasesPayload, null, 2));

  const hashOverride = failHash
    ? `
function Get-FileHash {
  param([string]$Algorithm, [string]$Path)
  throw "Simulated Get-FileHash failure"
}
`
    : '';

  const psEscape = (value) => value.replaceAll("'", "''");
  const apiUrlGuard = expectedApiUrl
    ? `
  if ($Uri -ne '${psEscape(expectedApiUrl)}') {
    throw "Unexpected API URL: $Uri"
  }
`
    : '';
  const harnessPath = path.join(root, 'run-install.ps1');
  fs.writeFileSync(
    harnessPath,
    `param([string]$FromPath = '', [string]$Tag = '')
$ErrorActionPreference = 'Stop'

function Get-Process {
  param([string]$Name, [string]$ErrorAction)
  return @()
}

function Invoke-RestMethod {
  param([string]$Uri, [hashtable]$Headers)
${apiUrlGuard}  return (Get-Content -Raw -Path '${psEscape(releaseJsonPath)}' | ConvertFrom-Json)
}

function Invoke-WebRequest {
  param([string]$Uri, [string]$OutFile)
  if ($Uri -eq '${assetUrl}') {
    Copy-Item -Force '${psEscape(zipPath)}' $OutFile
  } elseif ($Uri -eq '${sumsUrl}') {
    Copy-Item -Force '${psEscape(sumsPath)}' $OutFile
  } else {
    throw "Unexpected URL: $Uri"
  }
}

function New-Object {
  param(
    [Parameter(Position = 0)]
    [string]$TypeName,
    [Parameter(Position = 1)]
    [object[]]$ArgumentList,
    [string]$ComObject,
    [hashtable]$Property,
    [switch]$Strict
  )
  if ($ComObject -eq 'WScript.Shell') {
    $shell = [PSCustomObject]@{}
    $shell | Add-Member -MemberType ScriptMethod -Name CreateShortcut -Value {
      param($ShortcutPath)
      $shortcut = [PSCustomObject]@{
        TargetPath = ''
        WorkingDirectory = ''
        Description = ''
        Arguments = ''
        IconLocation = ''
        WindowStyle = 0
      }
      $shortcut | Add-Member -MemberType ScriptMethod -Name Save -Value {}
      return $shortcut
    }
    return $shell
  }
  Microsoft.PowerShell.Utility\\New-Object @PSBoundParameters
}
function Invoke-AirBridgeCli {
  param(
    [string]$Executable,
    [string[]]$Arguments
  )
  Write-Host ("airbridge-cli-stub " + ($Arguments -join " "))
}
${hashOverride}
if ($FromPath -ne '') {
  & '${psEscape(INSTALL_PS1)}' -From $FromPath -NoAutoStart -NoOpen
} elseif ($Tag -ne '') {
  & '${psEscape(INSTALL_PS1)}' -Tag $Tag -NoAutoStart -NoOpen
} else {
  & '${psEscape(INSTALL_PS1)}' -NoAutoStart -NoOpen
}
`,
  );

  return {
    root,
    homeDir,
    localAppData,
    appData,
    tempDir,
    dummyExePath,
    harnessPath,
    installedBinPath: path.join(localAppData, 'AirBridge', 'AirBridge.exe'),
  };
}

function runPsInstall(fixture, { fromPath = '', tag = '' } = {}) {
  const args = ['-NoProfile', '-File', fixture.harnessPath];
  if (fromPath) {
    args.push('-FromPath', fromPath);
  }
  if (tag) {
    args.push('-Tag', tag);
  }
  return spawnSync('pwsh', args, {
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: fixture.homeDir,
      LOCALAPPDATA: fixture.localAppData,
      APPDATA: fixture.appData,
      TEMP: fixture.tempDir,
    },
  });
}

const psTestOptions = HAS_PWSH ? {} : { skip: 'pwsh is not available' };

test(
  'install.ps1 installs archive when LF SHA256SUMS.txt matches',
  psTestOptions,
  () => {
    const fixture = createPsFixture();
    try {
      const result = runPsInstall(fixture);
      assert.equal(result.status, 0, result.stderr || result.stdout);
      assert.match(result.stdout, /SHA-256 verified\./);
      assert.equal(fs.existsSync(fixture.installedBinPath), true);
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  },
);

test(
  'install.ps1 handles CRLF, uppercase hex digests, and *filename binary prefix',
  psTestOptions,
  () => {
    const fixture = createPsFixture({
      sumsBuilder: (digest) =>
        `# release checksums\r\n${digest.toUpperCase()} *${WIN_ASSET_NAME}\r\n`,
    });
    try {
      const result = runPsInstall(fixture);
      assert.equal(result.status, 0, result.stderr || result.stdout);
      assert.match(result.stdout, /SHA-256 verified\./);
      assert.equal(fs.existsSync(fixture.installedBinPath), true);
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  },
);

test(
  'install.ps1 fails closed when SHA256SUMS.txt asset is missing from release',
  psTestOptions,
  () => {
    const fixture = createPsFixture({ includeSumsAsset: false });
    try {
      const result = runPsInstall(fixture);
      assert.notEqual(
        result.status,
        0,
        'Expected non-zero exit without SHA256SUMS.txt',
      );
      assert.match(result.stderr, /missing SHA256SUMS\.txt/i);
      assert.equal(fs.existsSync(fixture.installedBinPath), false);
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  },
);

test(
  'install.ps1 fails closed when archive entry is missing from SHA256SUMS.txt',
  psTestOptions,
  () => {
    const fixture = createPsFixture({
      sumsBuilder: () =>
        `${'a'.repeat(64)}  AirBridge-2.0.0-linux-x64.tar.xz\n`,
    });
    try {
      const result = runPsInstall(fixture);
      assert.notEqual(
        result.status,
        0,
        'Expected non-zero exit when entry is missing',
      );
      assert.match(result.stderr, /does not contain an entry/i);
      assert.equal(fs.existsSync(fixture.installedBinPath), false);
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  },
);

test('install.ps1 rejects substring filename collisions', psTestOptions, () => {
  const fixture = createPsFixture({
    sumsBuilder: (digest) =>
      [
        `${digest}  extra-${WIN_ASSET_NAME}`,
        `${digest}  ${WIN_ASSET_NAME}.sig`,
        '',
      ].join('\n'),
  });
  try {
    const result = runPsInstall(fixture);
    assert.notEqual(
      result.status,
      0,
      'Expected non-zero exit on substring collision',
    );
    assert.match(result.stderr, /does not contain an entry/i);
    assert.equal(fs.existsSync(fixture.installedBinPath), false);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('install.ps1 fails closed on digest mismatch', psTestOptions, () => {
  const fixture = createPsFixture({
    sumsBuilder: () => `${'0'.repeat(64)}  ${WIN_ASSET_NAME}\n`,
  });
  try {
    const result = runPsInstall(fixture);
    assert.notEqual(
      result.status,
      0,
      'Expected non-zero exit on digest mismatch',
    );
    assert.match(result.stderr, /SHA-256 verification failed/i);
    assert.equal(fs.existsSync(fixture.installedBinPath), false);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('install.ps1 fails closed on malformed digest', psTestOptions, () => {
  const fixture = createPsFixture({
    sumsBuilder: () => `invalid-digest  ${WIN_ASSET_NAME}\n`,
  });
  try {
    const result = runPsInstall(fixture);
    assert.notEqual(
      result.status,
      0,
      'Expected non-zero exit on malformed digest',
    );
    assert.match(result.stderr, /Invalid SHA-256 digest/i);
    assert.equal(fs.existsSync(fixture.installedBinPath), false);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('install.ps1 fails closed when Get-FileHash fails', psTestOptions, () => {
  const fixture = createPsFixture({ failHash: true });
  try {
    const result = runPsInstall(fixture);
    assert.notEqual(
      result.status,
      0,
      'Expected non-zero exit when Get-FileHash fails',
    );
    assert.equal(fs.existsSync(fixture.installedBinPath), false);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test(
  'install.ps1 preserves -From local installs without release downloads',
  psTestOptions,
  () => {
    const fixture = createPsFixture({ includeSumsAsset: false });
    try {
      const result = runPsInstall(fixture, { fromPath: fixture.dummyExePath });
      assert.equal(result.status, 0, result.stderr || result.stdout);
      assert.equal(fs.existsSync(fixture.installedBinPath), true);
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  },
);

test(
  'install.ps1 skips unmarked Node SEA and draft releases in favor of marked Go release',
  psTestOptions,
  () => {
    const fixture = createPsFixture({
      releasesBuilder: ({ assets }) => [
        {
          tag_name: 'v1.3.0',
          draft: false,
          assets: [
            {
              name: 'AirBridge-v1.3.0-windows-x64.zip',
              browser_download_url:
                'https://example.invalid/node-sea/AirBridge-v1.3.0-windows-x64.zip',
            },
            {
              name: 'SHA256SUMS.txt',
              browser_download_url:
                'https://example.invalid/node-sea/SHA256SUMS.txt',
            },
          ],
        },
        {
          tag_name: 'v2.0.0-draft',
          draft: true,
          assets: [
            {
              name: GO_RELEASE_MARKER,
              browser_download_url: `https://example.invalid/draft/${GO_RELEASE_MARKER}`,
            },
            {
              name: 'AirBridge-v2.0.0-draft-windows-x64.zip',
              browser_download_url:
                'https://example.invalid/draft/AirBridge-v2.0.0-draft-windows-x64.zip',
            },
            {
              name: 'SHA256SUMS.txt',
              browser_download_url:
                'https://example.invalid/draft/SHA256SUMS.txt',
            },
          ],
        },
        {
          tag_name: 'v2.0.0-rc.1',
          draft: false,
          assets,
        },
      ],
    });
    try {
      const result = runPsInstall(fixture);
      assert.equal(result.status, 0, result.stderr || result.stdout);
      assert.match(result.stdout, /SHA-256 verified\./);
      assert.equal(fs.existsSync(fixture.installedBinPath), true);
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  },
);

test(
  'install.ps1 bypasses Go marker requirement when -Tag is explicitly provided',
  psTestOptions,
  () => {
    const fixture = createPsFixture({
      includeGoMarker: false,
      expectedApiUrl:
        'https://api.github.com/repos/ursishant/airbridge/releases/tags/go-beta-1',
      releasesBuilder: ({ assets }) => ({
        tag_name: 'go-beta-1',
        draft: false,
        assets,
      }),
    });
    try {
      const result = runPsInstall(fixture, { tag: 'go-beta-1' });
      assert.equal(result.status, 0, result.stderr || result.stdout);
      assert.match(result.stdout, /SHA-256 verified\./);
      assert.equal(fs.existsSync(fixture.installedBinPath), true);
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  },
);

test(
  `install.ps1 fails with actionable error when no release carries ${GO_RELEASE_MARKER}`,
  psTestOptions,
  () => {
    const fixture = createPsFixture({
      includeGoMarker: false,
      releasesBuilder: () => [
        {
          tag_name: 'v1.3.0',
          draft: false,
          assets: [
            {
              name: 'AirBridge-v1.3.0-windows-x64.zip',
              browser_download_url:
                'https://example.invalid/node-sea/AirBridge-v1.3.0-windows-x64.zip',
            },
            {
              name: 'SHA256SUMS.txt',
              browser_download_url:
                'https://example.invalid/node-sea/SHA256SUMS.txt',
            },
          ],
        },
      ],
    });
    try {
      const result = runPsInstall(fixture);
      assert.notEqual(
        result.status,
        0,
        'Expected non-zero exit when no Go marker asset exists',
      );
      assert.match(result.stderr, /airbridge-go-release\.json/);
      assert.match(result.stderr, /-Tag/);
      assert.equal(fs.existsSync(fixture.installedBinPath), false);
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  },
);

for (const parserTool of UNIX_PARSERS) {
  test(
    `root install.sh (${parserTool}) installs stable v1.2.0 from releases/latest without Go marker or install subcommand`,
    {
      skip: !findExecutable(parserTool) && `${parserTool} is not available`,
    },
    () => {
      const fixture = createUnixFixture({
        parserTool,
        includeGoMarker: false,
        assetName: 'AirBridge-v1.2.0-linux-x64.tar.xz',
        binName: 'AirBridge-linux-x64',
        expectedApiUrl:
          'https://api.github.com/repos/ursishant/airbridge/releases/latest',
        releasesBuilder: ({ assets }) => ({
          tag_name: 'v1.2.0',
          draft: false,
          assets,
        }),
      });
      try {
        const result = runRootUnixInstall(fixture);
        assert.equal(result.status, 0, result.stderr || result.stdout);
        assert.match(result.stdout, /SHA-256 verified\./);
        assert.match(result.stdout, /Login autostart: disabled/i);
        assert.doesNotMatch(
          result.stdout,
          /airbridge-stub install/,
          'Stable Node SEA v1.2.0 must not invoke Go-only install subcommand',
        );
        assert.equal(fs.existsSync(fixture.installedBinPath), true);
      } finally {
        fs.rmSync(fixture.root, { recursive: true, force: true });
      }
    },
  );
}

test('root install.sh clears macOS quarantine and applies ad-hoc codesign for v1.2.0 without invoking install subcommand', () => {
  const fixture = createUnixFixture({
    osName: 'Darwin',
    archName: 'arm64',
    assetName: 'AirBridge-v1.2.0-macos-arm64.tar.xz',
    binName: 'AirBridge-macos-arm64',
    includeGoMarker: false,
    recordMacosTools: true,
    expectedApiUrl:
      'https://api.github.com/repos/ursishant/airbridge/releases/latest',
    releasesBuilder: ({ assets }) => ({
      tag_name: 'v1.2.0',
      draft: false,
      assets,
    }),
  });
  try {
    const result = runRootUnixInstall(fixture);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /SHA-256 verified\./);
    assert.match(result.stdout, /Cleared macOS quarantine/i);
    assert.doesNotMatch(result.stdout, /airbridge-stub install/);
    assert.equal(fs.existsSync(fixture.installedBinPath), true);

    const macosLog = fs.readFileSync(fixture.macosLogPath, 'utf8');
    assert.match(
      macosLog,
      new RegExp(
        `xattr -d com\\.apple\\.quarantine ${fixture.installedBinPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`,
      ),
    );
    assert.match(
      macosLog,
      new RegExp(
        `codesign --force --sign - ${fixture.installedBinPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`,
      ),
    );
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('root install.sh fails closed when SHA256SUMS.txt is missing or digest mismatches', () => {
  const missingSumsFixture = createUnixFixture({
    includeGoMarker: false,
    includeSumsAsset: false,
    assetName: 'AirBridge-v1.2.0-linux-x64.tar.xz',
    binName: 'AirBridge-linux-x64',
    releasesBuilder: ({ assets }) => ({
      tag_name: 'v1.2.0',
      draft: false,
      assets,
    }),
  });
  const badDigestFixture = createUnixFixture({
    includeGoMarker: false,
    assetName: 'AirBridge-v1.2.0-linux-x64.tar.xz',
    binName: 'AirBridge-linux-x64',
    sumsContent: `${'0'.repeat(64)}  AirBridge-v1.2.0-linux-x64.tar.xz\n`,
    releasesBuilder: ({ assets }) => ({
      tag_name: 'v1.2.0',
      draft: false,
      assets,
    }),
  });
  try {
    const missingRes = runRootUnixInstall(missingSumsFixture);
    assert.notEqual(missingRes.status, 0);
    assert.match(missingRes.stderr, /missing SHA256SUMS\.txt/i);
    assert.equal(fs.existsSync(missingSumsFixture.installedBinPath), false);

    const badRes = runRootUnixInstall(badDigestFixture);
    assert.notEqual(badRes.status, 0);
    assert.match(badRes.stderr, /SHA-256 verification failed/i);
    assert.equal(fs.existsSync(badDigestFixture.installedBinPath), false);
  } finally {
    fs.rmSync(missingSumsFixture.root, { recursive: true, force: true });
    fs.rmSync(badDigestFixture.root, { recursive: true, force: true });
  }
});

test('root install.sh supports piped curl | bash execution and safe uninstall on stable v1.2.0', () => {
  const fixture = createUnixFixture({
    includeGoMarker: false,
    assetName: 'AirBridge-v1.2.0-linux-x64.tar.xz',
    binName: 'AirBridge-linux-x64',
    releasesBuilder: ({ assets }) => ({
      tag_name: 'v1.2.0',
      draft: false,
      assets,
    }),
  });
  try {
    const installRes = runRootUnixInstall(fixture, [], { piped: true });
    assert.equal(installRes.status, 0, installRes.stderr || installRes.stdout);
    assert.equal(fs.existsSync(fixture.installedBinPath), true);

    const uninstallRes = runRootUnixInstall(fixture, ['--uninstall']);
    assert.equal(
      uninstallRes.status,
      0,
      uninstallRes.stderr || uninstallRes.stdout,
    );
    assert.doesNotMatch(uninstallRes.stdout, /airbridge-stub uninstall/);
    assert.equal(fs.existsSync(fixture.installedBinPath), false);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('root install.sh --channel go-beta delegates install subcommand with autostart opt-in only', () => {
  const defaultBetaFixture = createUnixFixture({
    includeGoMarker: true,
    expectedApiUrl: 'https://api.github.com/repos/ursishant/airbridge/releases',
  });
  const optInBetaFixture = createUnixFixture({
    includeGoMarker: false,
    expectedApiUrl:
      'https://api.github.com/repos/ursishant/airbridge/releases/tags/go-beta-1',
    releasesBuilder: ({ assets }) => ({
      tag_name: 'go-beta-1',
      draft: false,
      assets,
    }),
  });
  try {
    const defaultRes = runRootUnixInstall(defaultBetaFixture, [
      '--channel',
      'go-beta',
      '--no-open',
    ]);
    assert.equal(defaultRes.status, 0, defaultRes.stderr || defaultRes.stdout);
    assert.match(defaultRes.stdout, /airbridge-stub install /);
    assert.match(defaultRes.stdout, /--no-autostart/);

    const optInRes = runRootUnixInstall(optInBetaFixture, [
      '--channel',
      'go-beta',
      '--tag',
      'go-beta-1',
      '--autostart',
      '--no-open',
    ]);
    assert.equal(optInRes.status, 0, optInRes.stderr || optInRes.stdout);
    assert.match(optInRes.stdout, /login autostart enabled/i);
    assert.match(optInRes.stdout, /airbridge-stub install /);
    assert.doesNotMatch(optInRes.stdout, /--no-autostart/);
  } finally {
    fs.rmSync(defaultBetaFixture.root, { recursive: true, force: true });
    fs.rmSync(optInBetaFixture.root, { recursive: true, force: true });
  }
});

test('server-go/install.sh defaults to no-autostart and enables autostart only with --autostart', () => {
  const fixture = createUnixFixture({
    hashTool: null,
    includeDownloadTools: false,
  });
  try {
    const bashPath = findExecutable('bash');
    const env = {
      HOME: fixture.homeDir,
      PATH: fixture.stubBinDir,
      AIRBRIDGE_BIN_DIR: fixture.binDir,
      AIRBRIDGE_DATA_DIR: fixture.dataDir,
      AIRBRIDGE_UPLOADS_DIR: fixture.uploadsDir,
    };

    const defaultRes = spawnSync(
      bashPath,
      [INSTALL_SH, '--from', fixture.dummyBinPath, '--no-open'],
      { encoding: 'utf8', env },
    );
    assert.equal(defaultRes.status, 0, defaultRes.stderr || defaultRes.stdout);
    assert.match(defaultRes.stdout, /airbridge-stub install .*--no-autostart/);

    const optInRes = spawnSync(
      bashPath,
      [INSTALL_SH, '--from', fixture.dummyBinPath, '--autostart', '--no-open'],
      { encoding: 'utf8', env },
    );
    assert.equal(optInRes.status, 0, optInRes.stderr || optInRes.stdout);
    assert.match(optInRes.stdout, /airbridge-stub install /);
    assert.doesNotMatch(optInRes.stdout, /--no-autostart/);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('generated installer scripts match scripts/lib/installer-common.sh and pass bash -n', () => {
  const checkRes = spawnSync(
    process.execPath,
    [GENERATE_INSTALLERS_SCRIPT, '--check'],
    { encoding: 'utf8' },
  );
  assert.equal(checkRes.status, 0, checkRes.stderr || checkRes.stdout);

  const bashPath = findExecutable('bash');
  assert.ok(bashPath, 'Expected bash to exist on test host');
  for (const scriptPath of [ROOT_INSTALL_SH, INSTALL_SH, COMMON_INSTALL_LIB]) {
    const syntaxRes = spawnSync(bashPath, ['-n', scriptPath], {
      encoding: 'utf8',
    });
    assert.equal(
      syntaxRes.status,
      0,
      `bash -n failed for ${scriptPath}: ${syntaxRes.stderr}`,
    );
  }

  for (const scriptPath of [ROOT_INSTALL_SH, INSTALL_SH]) {
    const content = fs.readFileSync(scriptPath, 'utf8');
    assert.match(content, /^#!\/usr\/bin\/env bash\nset -euo pipefail\n/);
    assert.match(content, /GENERATED FILE/);
    assert.match(content, /scripts\/lib\/installer-common\.sh/);
  }
});

test('generate-installers.mjs --check fails when a generated script is hand-edited', () => {
  const tmpRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), 'airbridge-gen-installers-'),
  );
  try {
    const tmpLib = path.join(tmpRoot, 'scripts', 'lib', 'installer-common.sh');
    fs.mkdirSync(path.dirname(tmpLib), { recursive: true });
    fs.copyFileSync(COMMON_INSTALL_LIB, tmpLib);

    const genRes = spawnSync(
      process.execPath,
      [GENERATE_INSTALLERS_SCRIPT, '--root', tmpRoot],
      { encoding: 'utf8' },
    );
    assert.equal(genRes.status, 0, genRes.stderr || genRes.stdout);

    const passCheck = spawnSync(
      process.execPath,
      [GENERATE_INSTALLERS_SCRIPT, '--check', '--root', tmpRoot],
      { encoding: 'utf8' },
    );
    assert.equal(passCheck.status, 0, passCheck.stderr || passCheck.stdout);

    const editedScript = path.join(tmpRoot, 'server-go', 'install.sh');
    fs.appendFileSync(editedScript, '# manual edit\n', 'utf8');

    const failCheck = spawnSync(
      process.execPath,
      [GENERATE_INSTALLERS_SCRIPT, '--check', '--root', tmpRoot],
      { encoding: 'utf8' },
    );
    assert.notEqual(
      failCheck.status,
      0,
      'Expected --check to fail on hand-edited output script',
    );
    assert.match(failCheck.stderr, /server-go\/install\.sh/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('server-go/install.sh and root install.sh share ENGINE_MARKER_FILE behavior across install and uninstall', () => {
  const goFixture = createUnixFixture({
    hashTool: null,
    includeDownloadTools: false,
  });
  const nodeFixture = createUnixFixture({
    hashTool: null,
    includeDownloadTools: false,
  });
  try {
    // 1. Install via server-go/install.sh -> writes "go" marker; uninstall via root install.sh delegates to binary and removes marker.
    const goInstall = runUnixInstall(goFixture, [
      '--from',
      goFixture.dummyBinPath,
    ]);
    assert.equal(goInstall.status, 0, goInstall.stderr || goInstall.stdout);
    const goMarkerPath = path.join(goFixture.dataDir, '.install-engine');
    assert.equal(fs.readFileSync(goMarkerPath, 'utf8').trim(), 'go');

    const crossUninstallGo = runRootUnixInstall(goFixture, ['--uninstall']);
    assert.equal(
      crossUninstallGo.status,
      0,
      crossUninstallGo.stderr || crossUninstallGo.stdout,
    );
    assert.match(crossUninstallGo.stdout, /airbridge-stub uninstall /);
    assert.equal(fs.existsSync(goMarkerPath), false);

    // 2. Install stable Node SEA via root install.sh -> writes "node-sea" marker; uninstall via server-go/install.sh removes binary without calling Go uninstall.
    const nodeInstall = runRootUnixInstall(nodeFixture, [
      '--from',
      nodeFixture.dummyBinPath,
    ]);
    assert.equal(
      nodeInstall.status,
      0,
      nodeInstall.stderr || nodeInstall.stdout,
    );
    const nodeMarkerPath = path.join(nodeFixture.dataDir, '.install-engine');
    assert.equal(fs.readFileSync(nodeMarkerPath, 'utf8').trim(), 'node-sea');

    const crossUninstallNode = runUnixInstall(nodeFixture, ['--uninstall']);
    assert.equal(
      crossUninstallNode.status,
      0,
      crossUninstallNode.stderr || crossUninstallNode.stdout,
    );
    assert.doesNotMatch(crossUninstallNode.stdout, /airbridge-stub uninstall/);
    assert.equal(fs.existsSync(nodeFixture.installedBinPath), false);
    assert.equal(fs.existsSync(nodeMarkerPath), false);
  } finally {
    fs.rmSync(goFixture.root, { recursive: true, force: true });
    fs.rmSync(nodeFixture.root, { recursive: true, force: true });
  }
});

test('server-go/install.sh rejects --channel as an unknown option', () => {
  const fixture = createUnixFixture({
    hashTool: null,
    includeDownloadTools: false,
  });
  try {
    const res = runUnixInstall(fixture, ['--channel', 'stable']);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /Unknown option: --channel/);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

function createGoStubScript(
  logPath,
  { servicePath = '', appBundlePath = '' } = {},
) {
  return `#!/bin/sh
if [ "\${1:-}" = "install" ] && [ "\${2:-}" = "--help" ]; then
  cat >&2 <<'EOF'
Usage of install:
  -bin-path string
    	Installed AirBridge binary path
  -no-autostart
    	Do not register login auto-start service
  -uninstall-cmd string
    	Uninstall command hint to display
EOF
  exit 0
fi
echo "go-stub $*" >> "${logPath}"
echo "go-stub $*"
if [ "\${1:-}" = "install" ]; then
  ${servicePath ? `mkdir -p "$(dirname "${servicePath}")" && echo "service" > "${servicePath}"` : ':'}
  ${appBundlePath ? `mkdir -p "${appBundlePath}" && echo "app" > "${appBundlePath}/Info.plist"` : ':'}
elif [ "\${1:-}" = "uninstall" ]; then
  ${servicePath ? `rm -f "${servicePath}"` : ':'}
  ${appBundlePath ? `rm -rf "${appBundlePath}"` : ':'}
fi
`;
}

test('root install.sh cleans up prior Go services when switching from go-beta to stable on Linux', () => {
  const logRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), 'airbridge-switch-linux-'),
  );
  const logPath = path.join(logRoot, 'go-stub.log');
  const servicePath = path.join(logRoot, 'airbridge.service');
  const goFixture = createUnixFixture({
    includeGoMarker: true,
    expectedApiUrl: 'https://api.github.com/repos/ursishant/airbridge/releases',
    dummyBinContent: createGoStubScript(logPath, { servicePath }),
  });
  const stableFixture = createUnixFixture({
    includeGoMarker: false,
    assetName: 'AirBridge-v1.2.0-linux-x64.tar.xz',
    binName: 'AirBridge-linux-x64',
    expectedApiUrl:
      'https://api.github.com/repos/ursishant/airbridge/releases/latest',
    releasesBuilder: ({ assets }) => ({
      tag_name: 'v1.2.0',
      draft: false,
      assets,
    }),
    dummyBinContent: '#!/bin/sh\necho "node-sea-stub $*"\n',
  });
  try {
    const userUpload = path.join(goFixture.uploadsDir, 'keep-me.txt');
    fs.writeFileSync(userUpload, 'important-user-data\n');

    const goRes = runRootUnixInstall(goFixture, [
      '--channel',
      'go-beta',
      '--autostart',
      '--no-open',
    ]);
    assert.equal(goRes.status, 0, goRes.stderr || goRes.stdout);
    assert.equal(
      fs
        .readFileSync(path.join(goFixture.dataDir, '.install-engine'), 'utf8')
        .trim(),
      'go',
    );
    assert.equal(fs.existsSync(servicePath), true);
    const goInode = fs.statSync(goFixture.installedBinPath).ino;

    // Switch back to stable using the same install/data/uploads dirs.
    const switchFixture = {
      ...stableFixture,
      homeDir: goFixture.homeDir,
      binDir: goFixture.binDir,
      dataDir: goFixture.dataDir,
      uploadsDir: goFixture.uploadsDir,
      installedBinPath: goFixture.installedBinPath,
    };
    const stableRes = runRootUnixInstall(switchFixture);
    assert.equal(stableRes.status, 0, stableRes.stderr || stableRes.stdout);
    assert.equal(
      fs
        .readFileSync(path.join(goFixture.dataDir, '.install-engine'), 'utf8')
        .trim(),
      'node-sea',
    );
    assert.equal(
      fs.existsSync(servicePath),
      false,
      'Go service must be removed',
    );
    assert.equal(fs.readFileSync(userUpload, 'utf8'), 'important-user-data\n');
    assert.notEqual(
      fs.statSync(goFixture.installedBinPath).ino,
      goInode,
      'Stable binary replacement must stay atomic',
    );

    const logContent = fs.readFileSync(logPath, 'utf8');
    assert.match(
      logContent,
      new RegExp(
        `go-stub uninstall --bin-path ${goFixture.installedBinPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} --data-dir ${goFixture.dataDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} --uploads-dir ${goFixture.uploadsDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} --keep-binary`,
      ),
    );
  } finally {
    fs.rmSync(logRoot, { recursive: true, force: true });
    fs.rmSync(goFixture.root, { recursive: true, force: true });
    fs.rmSync(stableFixture.root, { recursive: true, force: true });
  }
});

test('root install.sh removes macOS app bundle with --app-dir and --app-name when switching from go-beta to stable', () => {
  const logRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), 'airbridge-switch-macos-'),
  );
  const logPath = path.join(logRoot, 'go-stub.log');
  const appDir = path.join(logRoot, 'Applications');
  const appName = 'AirBridgeTest.app';
  const appBundlePath = path.join(appDir, appName);
  const goFixture = createUnixFixture({
    osName: 'Darwin',
    archName: 'arm64',
    assetName: 'AirBridge-2.0.0-macos-arm64.tar.xz',
    binName: 'AirBridge-2.0.0-macos-arm64',
    includeGoMarker: true,
    recordMacosTools: true,
    expectedApiUrl: 'https://api.github.com/repos/ursishant/airbridge/releases',
    dummyBinContent: createGoStubScript(logPath, { appBundlePath }),
  });
  const stableFixture = createUnixFixture({
    osName: 'Darwin',
    archName: 'arm64',
    assetName: 'AirBridge-v1.2.0-macos-arm64.tar.xz',
    binName: 'AirBridge-macos-arm64',
    includeGoMarker: false,
    recordMacosTools: true,
    expectedApiUrl:
      'https://api.github.com/repos/ursishant/airbridge/releases/latest',
    releasesBuilder: ({ assets }) => ({
      tag_name: 'v1.2.0',
      draft: false,
      assets,
    }),
    dummyBinContent: '#!/bin/sh\necho "node-sea-stub $*"\n',
  });
  try {
    const goRes = runRootUnixInstall(goFixture, [
      '--channel',
      'go-beta',
      '--app-dir',
      appDir,
      '--app-name',
      appName,
      '--no-open',
    ]);
    assert.equal(goRes.status, 0, goRes.stderr || goRes.stdout);
    assert.equal(fs.existsSync(appBundlePath), true);

    const switchFixture = {
      ...stableFixture,
      homeDir: goFixture.homeDir,
      binDir: goFixture.binDir,
      dataDir: goFixture.dataDir,
      uploadsDir: goFixture.uploadsDir,
      installedBinPath: goFixture.installedBinPath,
    };
    const stableRes = runRootUnixInstall(switchFixture, [
      '--app-dir',
      appDir,
      '--app-name',
      appName,
    ]);
    assert.equal(stableRes.status, 0, stableRes.stderr || stableRes.stdout);
    assert.equal(
      fs.existsSync(appBundlePath),
      false,
      'macOS app bundle must be removed',
    );
    assert.equal(
      fs
        .readFileSync(path.join(goFixture.dataDir, '.install-engine'), 'utf8')
        .trim(),
      'node-sea',
    );

    const logContent = fs.readFileSync(logPath, 'utf8');
    assert.match(logContent, /go-stub uninstall .*--keep-binary/);
    assert.match(
      logContent,
      new RegExp(
        `--app-dir ${appDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} --app-name ${appName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`,
      ),
    );
  } finally {
    fs.rmSync(logRoot, { recursive: true, force: true });
    fs.rmSync(goFixture.root, { recursive: true, force: true });
    fs.rmSync(stableFixture.root, { recursive: true, force: true });
  }
});

test('root install.sh detects prior Go binary even when .install-engine marker is missing', () => {
  const logRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), 'airbridge-switch-nomarker-'),
  );
  const logPath = path.join(logRoot, 'go-stub.log');
  const servicePath = path.join(logRoot, 'airbridge.service');
  const stableFixture = createUnixFixture({
    includeGoMarker: false,
    assetName: 'AirBridge-v1.2.0-linux-x64.tar.xz',
    binName: 'AirBridge-linux-x64',
    expectedApiUrl:
      'https://api.github.com/repos/ursishant/airbridge/releases/latest',
    releasesBuilder: ({ assets }) => ({
      tag_name: 'v1.2.0',
      draft: false,
      assets,
    }),
    dummyBinContent: '#!/bin/sh\necho "node-sea-stub $*"\n',
  });
  try {
    writeExecutable(
      stableFixture.installedBinPath,
      createGoStubScript(logPath, { servicePath }),
    );
    fs.writeFileSync(servicePath, 'service\n');
    assert.equal(
      fs.existsSync(path.join(stableFixture.dataDir, '.install-engine')),
      false,
    );

    const res = runRootUnixInstall(stableFixture);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.equal(fs.existsSync(servicePath), false);
    assert.equal(
      fs
        .readFileSync(
          path.join(stableFixture.dataDir, '.install-engine'),
          'utf8',
        )
        .trim(),
      'node-sea',
    );
    assert.match(
      fs.readFileSync(logPath, 'utf8'),
      /go-stub uninstall .*--keep-binary/,
    );
  } finally {
    fs.rmSync(logRoot, { recursive: true, force: true });
    fs.rmSync(stableFixture.root, { recursive: true, force: true });
  }
});

test('root install.sh --from auto-detects local Go binary without --channel go-beta', () => {
  const logRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-from-go-'));
  const logPath = path.join(logRoot, 'go-stub.log');
  const fixture = createUnixFixture({
    hashTool: null,
    includeDownloadTools: false,
    dummyBinContent: createGoStubScript(logPath),
  });
  try {
    const res = runRootUnixInstall(fixture, [
      '--from',
      fixture.dummyBinPath,
      '--port',
      '6262',
      '--https-port',
      '6643',
      '--no-open',
    ]);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.equal(
      fs
        .readFileSync(path.join(fixture.dataDir, '.install-engine'), 'utf8')
        .trim(),
      'go',
    );
    assert.match(
      res.stdout,
      /go-stub install .*--port 6262 --https-port 6643.*--no-autostart --no-open/,
    );
  } finally {
    fs.rmSync(logRoot, { recursive: true, force: true });
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('root install.sh --from keeps non-Go binaries as node-sea and respects explicit --channel stable', () => {
  const logRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), 'airbridge-from-nodesea-'),
  );
  const logPath = path.join(logRoot, 'go-stub.log');
  const nodeSeaFixture = createUnixFixture({
    hashTool: null,
    includeDownloadTools: false,
    dummyBinContent: '#!/bin/sh\necho "node-sea-stub $*"\n',
  });
  const forcedStableFixture = createUnixFixture({
    hashTool: null,
    includeDownloadTools: false,
    dummyBinContent: createGoStubScript(logPath),
  });
  try {
    const nodeRes = runRootUnixInstall(nodeSeaFixture, [
      '--from',
      nodeSeaFixture.dummyBinPath,
    ]);
    assert.equal(nodeRes.status, 0, nodeRes.stderr || nodeRes.stdout);
    assert.equal(
      fs
        .readFileSync(
          path.join(nodeSeaFixture.dataDir, '.install-engine'),
          'utf8',
        )
        .trim(),
      'node-sea',
    );
    assert.doesNotMatch(nodeRes.stdout, /node-sea-stub install/);

    const forcedRes = runRootUnixInstall(forcedStableFixture, [
      '--from',
      forcedStableFixture.dummyBinPath,
      '--channel',
      'stable',
    ]);
    assert.equal(forcedRes.status, 0, forcedRes.stderr || forcedRes.stdout);
    assert.equal(
      fs
        .readFileSync(
          path.join(forcedStableFixture.dataDir, '.install-engine'),
          'utf8',
        )
        .trim(),
      'node-sea',
    );
    assert.doesNotMatch(forcedRes.stdout, /go-stub install/);
  } finally {
    fs.rmSync(logRoot, { recursive: true, force: true });
    fs.rmSync(nodeSeaFixture.root, { recursive: true, force: true });
    fs.rmSync(forcedStableFixture.root, { recursive: true, force: true });
  }
});

test('root install.sh and server-go/install.sh reject missing or empty option values with clear error and usage', () => {
  const fixture = createUnixFixture({
    hashTool: null,
    includeDownloadTools: false,
  });
  try {
    const rootValueFlags = [
      '--channel',
      '--from',
      '--tag',
      '--port',
      '--https-port',
      '--app-dir',
      '--app-name',
    ];
    for (const flag of rootValueFlags) {
      const dangling = runRootUnixInstall(fixture, [flag]);
      assert.notEqual(
        dangling.status,
        0,
        `root install.sh ${flag} must exit non-zero`,
      );
      assert.match(dangling.stderr, new RegExp(`option ${flag} requires`, 'i'));
      assert.match(dangling.stderr, /Usage: install\.sh/i);

      const empty = runRootUnixInstall(fixture, [flag, '']);
      assert.notEqual(
        empty.status,
        0,
        `root install.sh ${flag} "" must exit non-zero`,
      );
      assert.match(empty.stderr, new RegExp(`option ${flag} requires`, 'i'));
      assert.match(empty.stderr, /Usage: install\.sh/i);
    }

    const bashPath = findExecutable('bash');
    const env = {
      HOME: fixture.homeDir,
      PATH: fixture.stubBinDir,
      AIRBRIDGE_BIN_DIR: fixture.binDir,
      AIRBRIDGE_DATA_DIR: fixture.dataDir,
      AIRBRIDGE_UPLOADS_DIR: fixture.uploadsDir,
    };
    const goValueFlags = [
      '--from',
      '--tag',
      '--port',
      '--https-port',
      '--app-dir',
      '--app-name',
    ];
    for (const flag of goValueFlags) {
      const dangling = spawnSync(bashPath, [INSTALL_SH, flag], {
        encoding: 'utf8',
        env,
      });
      assert.notEqual(
        dangling.status,
        0,
        `server-go/install.sh ${flag} must exit non-zero`,
      );
      assert.match(dangling.stderr, new RegExp(`option ${flag} requires`, 'i'));
      assert.match(dangling.stderr, /Usage: install\.sh/i);

      const empty = spawnSync(bashPath, [INSTALL_SH, flag, ''], {
        encoding: 'utf8',
        env,
      });
      assert.notEqual(
        empty.status,
        0,
        `server-go/install.sh ${flag} "" must exit non-zero`,
      );
      assert.match(empty.stderr, new RegExp(`option ${flag} requires`, 'i'));
      assert.match(empty.stderr, /Usage: install\.sh/i);
    }
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('root install.sh and server-go/install.sh fail during preflight when xz is missing before downloading', () => {
  const fixture = createUnixFixture({
    includeXz: false,
    failOnCurl: true,
  });
  try {
    const rootRes = runRootUnixInstall(fixture);
    assert.notEqual(
      rootRes.status,
      0,
      'root install.sh must fail when xz is missing',
    );
    assert.match(rootRes.stderr, /\bxz\b/i);
    assert.doesNotMatch(rootRes.stderr, /unexpected curl invocation/i);
    assert.equal(fs.existsSync(fixture.installedBinPath), false);

    const goRes = runUnixInstall(fixture);
    assert.notEqual(
      goRes.status,
      0,
      'server-go/install.sh must fail when xz is missing',
    );
    assert.match(goRes.stderr, /\bxz\b/i);
    assert.doesNotMatch(goRes.stderr, /unexpected curl invocation/i);
    assert.equal(fs.existsSync(fixture.installedBinPath), false);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('root install.sh and server-go/install.sh install airbridge-server without creating airbridge and print airbridge-server instructions', () => {
  const stableFixture = createUnixFixture({
    hashTool: null,
    includeDownloadTools: false,
    dummyBinContent: '#!/bin/sh\necho "node-sea-stub $*"\n',
  });
  const goFixture = createUnixFixture({
    hashTool: null,
    includeDownloadTools: false,
  });
  try {
    const stableRes = runRootUnixInstall(stableFixture, [
      '--from',
      stableFixture.dummyBinPath,
    ]);
    assert.equal(stableRes.status, 0, stableRes.stderr || stableRes.stdout);
    assert.equal(fs.existsSync(stableFixture.installedBinPath), true);
    assert.equal(fs.existsSync(stableFixture.legacyBinPath), false);
    assert.match(stableRes.stdout, /airbridge-server/);
    assert.doesNotMatch(stableRes.stdout, /run 'airbridge' from any terminal/i);

    const goRes = runUnixInstall(goFixture, ['--from', goFixture.dummyBinPath]);
    assert.equal(goRes.status, 0, goRes.stderr || goRes.stdout);
    assert.equal(fs.existsSync(goFixture.installedBinPath), true);
    assert.equal(fs.existsSync(goFixture.legacyBinPath), false);
    assert.match(goRes.stdout, /--bin-path .*airbridge-server/);
  } finally {
    fs.rmSync(stableFixture.root, { recursive: true, force: true });
    fs.rmSync(goFixture.root, { recursive: true, force: true });
  }
});

test('root install.sh and server-go/install.sh clean up legacy airbridge server binaries on upgrade and uninstall', () => {
  const logRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), 'airbridge-legacy-cleanup-'),
  );
  const goLogPath = path.join(logRoot, 'legacy-go.log');
  const goServicePath = path.join(logRoot, 'legacy-airbridge.service');
  const legacyGoUpgradeFixture = createUnixFixture({
    hashTool: null,
    includeDownloadTools: false,
    dummyBinContent: '#!/bin/sh\necho "node-sea-stub $*"\n',
  });
  const legacyNodeUninstallFixture = createUnixFixture({
    hashTool: null,
    includeDownloadTools: false,
    dummyBinContent: '#!/bin/sh\necho "node-sea-stub $*"\n',
  });
  const legacyGoUninstallFixture = createUnixFixture({
    hashTool: null,
    includeDownloadTools: false,
  });
  try {
    // 1. Upgrade from legacy Go binary at ~/.local/bin/airbridge -> cleans up service & legacy binary, installs airbridge-server.
    writeExecutable(
      legacyGoUpgradeFixture.legacyBinPath,
      createGoStubScript(goLogPath, { servicePath: goServicePath }),
    );
    fs.writeFileSync(goServicePath, 'legacy-service\n');
    fs.writeFileSync(
      path.join(legacyGoUpgradeFixture.dataDir, '.install-engine'),
      'go\n',
    );

    const upgradeRes = runRootUnixInstall(legacyGoUpgradeFixture, [
      '--from',
      legacyGoUpgradeFixture.dummyBinPath,
    ]);
    assert.equal(upgradeRes.status, 0, upgradeRes.stderr || upgradeRes.stdout);
    assert.equal(fs.existsSync(legacyGoUpgradeFixture.installedBinPath), true);
    assert.equal(fs.existsSync(legacyGoUpgradeFixture.legacyBinPath), false);
    assert.equal(fs.existsSync(goServicePath), false);
    assert.match(fs.readFileSync(goLogPath, 'utf8'), /go-stub uninstall /);

    // 2. Uninstall cleans up legacy Node SEA binary at ~/.local/bin/airbridge.
    writeExecutable(
      legacyNodeUninstallFixture.legacyBinPath,
      '#!/bin/sh\necho "legacy-node-sea"\n',
    );
    fs.writeFileSync(
      path.join(legacyNodeUninstallFixture.dataDir, '.install-engine'),
      'node-sea\n',
    );
    const uninstallNodeRes = runRootUnixInstall(legacyNodeUninstallFixture, [
      '--uninstall',
    ]);
    assert.equal(
      uninstallNodeRes.status,
      0,
      uninstallNodeRes.stderr || uninstallNodeRes.stdout,
    );
    assert.equal(
      fs.existsSync(legacyNodeUninstallFixture.legacyBinPath),
      false,
    );

    // 3. Uninstall via server-go/install.sh cleans up legacy Go binary even without .install-engine marker.
    const goUninstallLog = path.join(logRoot, 'legacy-go-uninstall.log');
    const goUninstallService = path.join(
      logRoot,
      'legacy-go-uninstall.service',
    );
    writeExecutable(
      legacyGoUninstallFixture.legacyBinPath,
      createGoStubScript(goUninstallLog, { servicePath: goUninstallService }),
    );
    fs.writeFileSync(goUninstallService, 'legacy-service\n');

    const uninstallGoRes = runUnixInstall(legacyGoUninstallFixture, [
      '--uninstall',
    ]);
    assert.equal(
      uninstallGoRes.status,
      0,
      uninstallGoRes.stderr || uninstallGoRes.stdout,
    );
    assert.equal(fs.existsSync(legacyGoUninstallFixture.legacyBinPath), false);
    assert.equal(fs.existsSync(goUninstallService), false);
    assert.match(fs.readFileSync(goUninstallLog, 'utf8'), /go-stub uninstall /);
  } finally {
    fs.rmSync(logRoot, { recursive: true, force: true });
    fs.rmSync(legacyGoUpgradeFixture.root, { recursive: true, force: true });
    fs.rmSync(legacyNodeUninstallFixture.root, {
      recursive: true,
      force: true,
    });
    fs.rmSync(legacyGoUninstallFixture.root, { recursive: true, force: true });
  }
});

test('install.sh preserves a user-installed Node CLI at ~/.local/bin/airbridge during install and uninstall', () => {
  const fixture = createUnixFixture({
    hashTool: null,
    includeDownloadTools: false,
    dummyBinContent: '#!/bin/sh\necho "node-sea-stub $*"\n',
  });
  try {
    writeExecutable(
      fixture.legacyBinPath,
      '#!/usr/bin/env node\nconsole.log("airbridge-cli");\n',
    );

    const installRes = runRootUnixInstall(fixture, [
      '--from',
      fixture.dummyBinPath,
    ]);
    assert.equal(installRes.status, 0, installRes.stderr || installRes.stdout);
    assert.equal(fs.existsSync(fixture.installedBinPath), true);
    assert.equal(
      fs.existsSync(fixture.legacyBinPath),
      true,
      'Node CLI at ~/.local/bin/airbridge must be preserved during install',
    );

    const uninstallRes = runRootUnixInstall(fixture, ['--uninstall']);
    assert.equal(
      uninstallRes.status,
      0,
      uninstallRes.stderr || uninstallRes.stdout,
    );
    assert.equal(fs.existsSync(fixture.installedBinPath), false);
    assert.equal(
      fs.existsSync(fixture.legacyBinPath),
      true,
      'Node CLI at ~/.local/bin/airbridge must be preserved during uninstall',
    );
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

function runPsCommand(fixture, commandBody) {
  const psEscape = (value) => value.replaceAll("'", "''");
  const releaseJsonPath = path.join(fixture.root, 'fixtures', 'releases.json');
  const zipPath = path.join(fixture.root, 'fixtures', WIN_ASSET_NAME);
  const sumsPath = path.join(fixture.root, 'fixtures', 'SHA256SUMS.txt');
  const assetUrl = `https://example.invalid/downloads/${WIN_ASSET_NAME}`;
  const sumsUrl = 'https://example.invalid/downloads/SHA256SUMS.txt';
  const script = `
$ErrorActionPreference = 'Stop'
function Get-Process { param([string]$Name, [string]$ErrorAction) return @() }
function Invoke-RestMethod {
  param([string]$Uri, [hashtable]$Headers)
  return (Get-Content -Raw -Path '${psEscape(releaseJsonPath)}' | ConvertFrom-Json)
}
function Invoke-WebRequest {
  param([string]$Uri, [string]$OutFile)
  if ($Uri -eq '${assetUrl}') {
    Copy-Item -Force '${psEscape(zipPath)}' $OutFile
  } elseif ($Uri -eq '${sumsUrl}') {
    Copy-Item -Force '${psEscape(sumsPath)}' $OutFile
  } else {
    throw "Unexpected URL: $Uri"
  }
}
function Invoke-AirBridgeCli {
  param([string]$Executable, [string[]]$Arguments)
  Write-Host ("airbridge-cli-stub " + ($Arguments -join " | "))
}
${commandBody}
`;
  return spawnSync('pwsh', ['-NoProfile', '-Command', script], {
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: fixture.homeDir,
      LOCALAPPDATA: fixture.localAppData,
      APPDATA: fixture.appData,
      TEMP: fixture.tempDir,
    },
  });
}

test(
  'install.ps1 defaults to --no-autostart, enables autostart only with -AutoStart, and emits resolved local --uninstall-cmd',
  psTestOptions,
  () => {
    const fixture = createPsFixture();
    const psEscape = (value) => value.replaceAll("'", "''");
    const resolvedPs1 = fs.realpathSync(INSTALL_PS1);
    try {
      const defaultRes = runPsCommand(
        fixture,
        `& '${psEscape(INSTALL_PS1)}' -From '${psEscape(fixture.dummyExePath)}' -NoOpen`,
      );
      assert.equal(
        defaultRes.status,
        0,
        defaultRes.stderr || defaultRes.stdout,
      );
      assert.match(defaultRes.stdout, /--no-autostart/);
      assert.doesNotMatch(defaultRes.stdout, /\.\\install\.ps1 -Uninstall/);
      assert.ok(
        defaultRes.stdout.includes(
          `--uninstall-cmd | & "${resolvedPs1}" -Uninstall`,
        ),
        `Expected resolved local uninstall command, got: ${defaultRes.stdout}`,
      );

      const optInRes = runPsCommand(
        fixture,
        `& '${psEscape(INSTALL_PS1)}' -From '${psEscape(fixture.dummyExePath)}' -AutoStart -NoOpen`,
      );
      assert.equal(optInRes.status, 0, optInRes.stderr || optInRes.stdout);
      assert.doesNotMatch(optInRes.stdout, /--no-autostart/);

      const conflictRes = runPsCommand(
        fixture,
        `& '${psEscape(INSTALL_PS1)}' -From '${psEscape(fixture.dummyExePath)}' -AutoStart -NoAutoStart -NoOpen`,
      );
      assert.equal(
        conflictRes.status,
        0,
        conflictRes.stderr || conflictRes.stdout,
      );
      assert.match(conflictRes.stdout, /--no-autostart/);
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  },
);

test(
  'install.ps1 falls back to installed binary uninstall command when executed via piped irm | iex',
  psTestOptions,
  () => {
    const fixture = createPsFixture();
    const psEscape = (value) => value.replaceAll("'", "''");
    try {
      const pipedRes = runPsCommand(
        fixture,
        `Invoke-Expression (Get-Content -Raw -Path '${psEscape(INSTALL_PS1)}')`,
      );
      assert.equal(pipedRes.status, 0, pipedRes.stderr || pipedRes.stdout);
      assert.match(pipedRes.stdout, /--no-autostart/);
      assert.doesNotMatch(pipedRes.stdout, /\.\\install\.ps1 -Uninstall/);
      assert.ok(
        pipedRes.stdout.includes(
          `--uninstall-cmd | "${fixture.installedBinPath}" uninstall`,
        ),
        `Expected binary fallback uninstall command, got: ${pipedRes.stdout}`,
      );
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  },
);
