import { spawnSync } from 'node:child_process';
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
