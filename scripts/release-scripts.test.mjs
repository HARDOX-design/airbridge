import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import {
  TRAY_TARGETS,
  resolveDefaultTarget,
} from '../tools/tray-helper/build.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const PARITY_SCRIPT = path.join(
  REPO_ROOT,
  'scripts',
  'check-version-parity.mjs',
);

function createFixtureRepo(versions) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-release-test-'));
  fs.mkdirSync(path.join(dir, 'server'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'frontend'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'AirBridge.app', 'Contents'), {
    recursive: true,
  });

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

test('check-version-parity passes when all four manifests match the tag version', () => {
  const fixture = createFixtureRepo({
    root: '1.2.3',
    server: '1.2.3',
    frontend: '1.2.3',
    plist: '1.2.3',
  });
  try {
    const result = runParity(['--tag', 'v1.2.3', '--root', fixture]);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /All 4 manifests match version 1\.2\.3/);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test('check-version-parity fails with non-zero exit when any single manifest diverges', () => {
  const keys = ['root', 'server', 'frontend', 'plist'];
  for (const divergentKey of keys) {
    const versions = {
      root: '1.2.3',
      server: '1.2.3',
      frontend: '1.2.3',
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

const STANDALONE_RUNTIME_MANIFEST = path.join(
  REPO_ROOT,
  'scripts',
  'standalone-node-runtime.json',
);

const REQUIRED_STANDALONE_ARCHIVES = [
  'darwin-arm64.tar.xz',
  'darwin-x64.tar.xz',
  'linux-arm64.tar.xz',
  'linux-x64.tar.xz',
  'win-x64.zip',
];

function validateStandaloneNodeRuntimeManifest(rawJson) {
  const manifest = JSON.parse(rawJson);

  assert.equal(
    typeof manifest === 'object' &&
      manifest !== null &&
      !Array.isArray(manifest),
    true,
    'Manifest root must be a JSON object',
  );
  assert.equal(
    typeof manifest.version,
    'string',
    'Manifest version must be a string',
  );
  assert.match(
    manifest.version,
    /^22\.\d+\.\d+$/,
    `Manifest version must be a Node 22.x.y string, got ${manifest.version}`,
  );

  assert.equal(
    typeof manifest.archives === 'object' &&
      manifest.archives !== null &&
      !Array.isArray(manifest.archives),
    true,
    'Manifest archives must be a JSON object',
  );

  for (const key of REQUIRED_STANDALONE_ARCHIVES) {
    assert.equal(
      Object.hasOwn(manifest.archives, key),
      true,
      `Missing required archive key: ${key}`,
    );
  }
  assert.deepEqual(
    Object.keys(manifest.archives).sort(),
    [...REQUIRED_STANDALONE_ARCHIVES].sort(),
    'Manifest archives must contain only the five required release target keys',
  );

  for (const key of REQUIRED_STANDALONE_ARCHIVES) {
    const entry = manifest.archives[key];
    assert.equal(
      typeof entry === 'object' && entry !== null && !Array.isArray(entry),
      true,
      `Archive entry for ${key} must be an object`,
    );

    const expectedFilename = `node-v${manifest.version}-${key}`;
    assert.equal(
      entry.filename,
      expectedFilename,
      `Archive filename for ${key} must be ${expectedFilename}, got ${entry.filename}`,
    );
    assert.equal(
      typeof entry.sha256,
      'string',
      `Archive sha256 for ${key} must be a string`,
    );
    assert.match(
      entry.sha256,
      /^[0-9a-f]{64}$/,
      `Archive sha256 for ${key} must be a 64-character lowercase hex digest`,
    );
  }

  return manifest;
}

test('standalone-node-runtime.json pins a valid Node 22.x.y version and all five release archives', () => {
  const raw = fs.readFileSync(STANDALONE_RUNTIME_MANIFEST, 'utf8');
  const manifest = validateStandaloneNodeRuntimeManifest(raw);
  assert.equal(Object.keys(manifest.archives).length, 5);
});

test('standalone-node-runtime manifest validation rejects malformed JSON, wrong Node major versions, missing keys, mismatched filenames, and invalid SHA-256 digests', () => {
  const validManifest = JSON.parse(
    fs.readFileSync(STANDALONE_RUNTIME_MANIFEST, 'utf8'),
  );

  assert.throws(
    () => validateStandaloneNodeRuntimeManifest('{not valid json'),
    SyntaxError,
  );

  const wrongMajor = structuredClone(validManifest);
  wrongMajor.version = '20.1.0';
  assert.throws(
    () => validateStandaloneNodeRuntimeManifest(JSON.stringify(wrongMajor)),
    /Node 22\.x\.y/,
  );

  const missingKey = structuredClone(validManifest);
  delete missingKey.archives['win-x64.zip'];
  assert.throws(
    () => validateStandaloneNodeRuntimeManifest(JSON.stringify(missingKey)),
    /Missing required archive key: win-x64\.zip/,
  );

  const mismatchedFilename = structuredClone(validManifest);
  mismatchedFilename.archives['linux-x64.tar.xz'].filename =
    'node-v22.0.0-linux-x64.tar.xz';
  assert.throws(
    () =>
      validateStandaloneNodeRuntimeManifest(JSON.stringify(mismatchedFilename)),
    /Archive filename for linux-x64\.tar\.xz/,
  );

  const truncatedSha = structuredClone(validManifest);
  truncatedSha.archives['darwin-arm64.tar.xz'].sha256 = 'a'.repeat(63);
  assert.throws(
    () => validateStandaloneNodeRuntimeManifest(JSON.stringify(truncatedSha)),
    /64-character lowercase hex digest/,
  );

  const uppercaseSha = structuredClone(validManifest);
  uppercaseSha.archives['darwin-x64.tar.xz'].sha256 = 'A'.repeat(64);
  assert.throws(
    () => validateStandaloneNodeRuntimeManifest(JSON.stringify(uppercaseSha)),
    /64-character lowercase hex digest/,
  );

  const nonHexSha = structuredClone(validManifest);
  nonHexSha.archives['win-x64.zip'].sha256 = `${'a'.repeat(63)}g`;
  assert.throws(
    () => validateStandaloneNodeRuntimeManifest(JSON.stringify(nonHexSha)),
    /64-character lowercase hex digest/,
  );
});

test('tray-helper build supports linux-arm64 alongside existing targets', () => {
  assert.equal(Object.hasOwn(TRAY_TARGETS, 'linux-arm64'), true);
  assert.equal(TRAY_TARGETS['linux-arm64'].os, 'linux');
  assert.equal(TRAY_TARGETS['linux-arm64'].arch, 'arm64');
  assert.equal(TRAY_TARGETS['linux-arm64'].binName, 'airbridge-tray');
  assert.equal(resolveDefaultTarget('linux', 'arm64'), 'linux-arm64');
  assert.equal(resolveDefaultTarget('linux', 'x64'), 'linux-x64');
  assert.equal(resolveDefaultTarget('darwin', 'arm64'), 'macos-arm64');
  assert.equal(resolveDefaultTarget('darwin', 'x64'), 'macos-x64');
  assert.equal(resolveDefaultTarget('win32', 'x64'), 'windows-x64');
});
