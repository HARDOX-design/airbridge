import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CHECK_SCRIPT = path.join(__dirname, 'check-syntax.mjs');

function writeFile(rootDir, relPath, content) {
  const fullPath = path.join(rootDir, relPath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content, 'utf8');
}

function createFixture() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-syntax-'));
  writeFile(
    tmpDir,
    'bin/airbridge.js',
    '#!/usr/bin/env node\nconst cli = true;\n',
  );
  writeFile(
    tmpDir,
    'server/index.js',
    'const ok = true;\nmodule.exports = { ok };\n',
  );
  writeFile(tmpDir, 'server/test/sample.test.js', 'const x = 1 + 1;\n');
  writeFile(tmpDir, 'extension/background.js', 'const ready = true;\n');
  writeFile(tmpDir, 'extension/popup.js', 'const popup = true;\n');
  writeFile(
    tmpDir,
    'extension/manifest.json',
    '{"manifest_version": 3, "name": "AirBridge"}\n',
  );
  writeFile(tmpDir, 'native-host/host.cjs', 'module.exports = () => true;\n');
  writeFile(
    tmpDir,
    'native-host/install.cjs',
    'module.exports = () => true;\n',
  );
  writeFile(tmpDir, 'scripts/helper.mjs', 'export const ok = true;\n');
  return tmpDir;
}

function runCheck(rootDir, extraArgs = []) {
  return execFileSync(
    process.execPath,
    [CHECK_SCRIPT, '--root', rootDir, ...extraArgs],
    {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
}

test('passes on valid JS/CJS/MJS files and valid extension/manifest.json', (t) => {
  const tmpDir = createFixture();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const output = runCheck(tmpDir);
  assert.match(
    output,
    /Syntax check passed: 8 JS\/CJS\/MJS file\(s\) and 1 JSON manifest\(s\)\./,
  );
});

test('skips generated build outputs and node_modules', (t) => {
  const tmpDir = createFixture();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  writeFile(tmpDir, 'extension/assets/bundle.js', 'function broken( {\n');
  writeFile(tmpDir, 'server/public/app.js', 'const broken = ;\n');
  writeFile(tmpDir, 'server/node_modules/pkg/index.js', 'const broken = ;\n');
  writeFile(tmpDir, 'frontend/dist/index.js', 'const broken = ;\n');

  const output = runCheck(tmpDir);
  assert.match(
    output,
    /Syntax check passed: 8 JS\/CJS\/MJS file\(s\) and 1 JSON manifest\(s\)\./,
  );
});

test('fails on syntax errors in bin, server, extension, or native-host', (t) => {
  const targets = [
    'bin/airbridge.js',
    'server/index.js',
    'extension/background.js',
    'extension/popup.js',
    'native-host/host.cjs',
  ];

  for (const relPath of targets) {
    const tmpDir = createFixture();
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    writeFile(tmpDir, relPath, 'function broken( {\n');

    assert.throws(
      () => runCheck(tmpDir),
      (error) => error.status === 1 && error.stderr.includes(relPath),
      `Expected syntax failure for ${relPath}`,
    );
  }
});

test('fails on invalid JSON in extension/manifest.json', (t) => {
  const tmpDir = createFixture();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  writeFile(tmpDir, 'extension/manifest.json', '{"manifest_version": 3, }\n');

  assert.throws(
    () => runCheck(tmpDir),
    (error) =>
      error.status === 1 && error.stderr.includes('extension/manifest.json'),
  );
});
