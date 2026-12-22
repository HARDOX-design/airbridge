import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const PARITY_SCRIPT = path.join(
  REPO_ROOT,
  'scripts',
  'check-version-parity.mjs',
);
const PACKAGE_SCRIPT = path.join(REPO_ROOT, 'scripts', 'package-extension.mjs');
const TEMPLATE_PATH = path.join(REPO_ROOT, 'scripts', 'INSTALL.txt.template');

function createFixtureRepo(versions) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-release-test-'));
  fs.mkdirSync(path.join(dir, 'server'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'frontend'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'extension', 'assets'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'extension', 'icons'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'AirBridge.app', 'Contents'), {
    recursive: true,
  });
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });

  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'airbridge', version: versions.root }, null, 2),
  );
  fs.writeFileSync(
    path.join(dir, 'server', 'package.json'),
    JSON.stringify({ name: 'server', version: versions.server }, null, 2),
  );
  fs.writeFileSync(
    path.join(dir, 'frontend', 'package.json'),
    JSON.stringify({ name: 'frontend', version: versions.frontend }, null, 2),
  );
  fs.writeFileSync(
    path.join(dir, 'extension', 'manifest.json'),
    JSON.stringify(
      { manifest_version: 3, name: 'AirBridge', version: versions.extension },
      null,
      2,
    ),
  );
  fs.writeFileSync(
    path.join(dir, 'AirBridge.app', 'Contents', 'Info.plist'),
    `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
    <key>CFBundleShortVersionString</key>
    <string>${versions.plist}</string>
</dict>
</plist>
`,
  );

  fs.writeFileSync(
    path.join(dir, 'extension', 'assets', 'dashboard.js'),
    'console.log("fresh");\n',
  );
  fs.writeFileSync(
    path.join(dir, 'extension', 'assets', 'dashboard.css'),
    'body { color: #000; }\n',
  );
  fs.writeFileSync(
    path.join(dir, 'extension', 'icons', 'airbridge-16.png'),
    'pngdata',
  );
  fs.writeFileSync(path.join(dir, 'extension', 'background.js'), '// worker\n');
  fs.writeFileSync(
    path.join(dir, 'extension', 'install-host-macos.command'),
    '#!/bin/bash\n',
  );
  fs.copyFileSync(
    TEMPLATE_PATH,
    path.join(dir, 'scripts', 'INSTALL.txt.template'),
  );

  return dir;
}

function runParity(args, envOverrides = {}) {
  const env = { ...process.env };
  delete env.GITHUB_REF_NAME;
  Object.assign(env, envOverrides);
  return spawnSync(process.execPath, [PARITY_SCRIPT, ...args], {
    encoding: 'utf8',
    env,
  });
}

test('check-version-parity passes when all five manifests match the tag version', () => {
  const fixture = createFixtureRepo({
    root: '1.2.3',
    server: '1.2.3',
    frontend: '1.2.3',
    extension: '1.2.3',
    plist: '1.2.3',
  });
  try {
    const result = runParity(['--tag', 'v1.2.3', '--root', fixture]);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /All 5 manifests match version 1\.2\.3/);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test('check-version-parity fails with non-zero exit when any single manifest diverges', () => {
  const keys = ['root', 'server', 'frontend', 'extension', 'plist'];
  for (const divergentKey of keys) {
    const versions = {
      root: '1.2.3',
      server: '1.2.3',
      frontend: '1.2.3',
      extension: '1.2.3',
      plist: '1.2.3',
    };
    versions[divergentKey] = '1.2.4';

    const fixture = createFixtureRepo(versions);
    try {
      const result = runParity(['--tag', 'v1.2.3', '--root', fixture]);
      assert.notEqual(
        result.status,
        0,
        `Expected failure when ${divergentKey} diverges, got exit 0`,
      );
      assert.match(result.stderr, /Version parity check failed/);
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  }
});

test('check-version-parity supports GITHUB_REF_NAME env var and rejects invalid tags', () => {
  const fixture = createFixtureRepo({
    root: '2.0.0',
    server: '2.0.0',
    frontend: '2.0.0',
    extension: '2.0.0',
    plist: '2.0.0',
  });
  try {
    const okResult = runParity(['--root', fixture], {
      GITHUB_REF_NAME: 'v2.0.0',
    });
    assert.equal(okResult.status, 0, okResult.stderr || okResult.stdout);

    const badTagResult = runParity(['--root', fixture], {
      GITHUB_REF_NAME: '2.0.0',
    });
    assert.notEqual(badTagResult.status, 0);
    assert.match(badTagResult.stderr, /must start with "v"/);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test('package-extension builds versioned ZIP without macOS helper and matching SHA256SUMS.txt', () => {
  const fixture = createFixtureRepo({
    root: '1.3.0',
    server: '1.3.0',
    frontend: '1.3.0',
    extension: '1.3.0',
    plist: '1.3.0',
  });
  const outDir = path.join(fixture, 'out');
  try {
    const result = spawnSync(
      process.execPath,
      [
        PACKAGE_SCRIPT,
        '--version',
        '1.3.0',
        '--out-dir',
        outDir,
        '--root',
        fixture,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(result.status, 0, result.stderr || result.stdout);

    const zipPath = path.join(outDir, 'AirBridge-Extension-v1.3.0.zip');
    const checksumsPath = path.join(outDir, 'SHA256SUMS.txt');
    assert.ok(fs.existsSync(zipPath), 'ZIP archive should exist');
    assert.ok(fs.existsSync(checksumsPath), 'SHA256SUMS.txt should exist');

    const listing = execFileSync('unzip', ['-Z1', zipPath], {
      encoding: 'utf8',
    })
      .trim()
      .split('\n');
    assert.ok(listing.includes('AirBridge-Extension-v1.3.0/manifest.json'));
    assert.ok(
      listing.includes('AirBridge-Extension-v1.3.0/assets/dashboard.js'),
    );
    assert.ok(
      listing.includes('AirBridge-Extension-v1.3.0/assets/dashboard.css'),
    );
    assert.ok(listing.includes('AirBridge-Extension-v1.3.0/INSTALL.txt'));
    assert.ok(
      !listing.some((entry) => entry.includes('install-host-macos.command')),
      'ZIP must not include install-host-macos.command',
    );

    const installTxt = execFileSync(
      'unzip',
      ['-p', zipPath, 'AirBridge-Extension-v1.3.0/INSTALL.txt'],
      {
        encoding: 'utf8',
      },
    );
    assert.match(installTxt, /VERSION 1\.3\.0/);
    assert.match(installTxt, /AirBridge-Extension-v1\.3\.0/);
    assert.ok(
      !installTxt.includes('{{VERSION}}'),
      'Template placeholders must be replaced',
    );

    const expectedHash = crypto
      .createHash('sha256')
      .update(fs.readFileSync(zipPath))
      .digest('hex');
    const checksumsContent = fs.readFileSync(checksumsPath, 'utf8');
    assert.equal(
      checksumsContent,
      `${expectedHash}  AirBridge-Extension-v1.3.0.zip\n`,
    );

    const shaCheck = spawnSync('sha256sum', ['-c', 'SHA256SUMS.txt'], {
      cwd: outDir,
      encoding: 'utf8',
    });
    assert.equal(shaCheck.status, 0, shaCheck.stderr || shaCheck.stdout);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});
