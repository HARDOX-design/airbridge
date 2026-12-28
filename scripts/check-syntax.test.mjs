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
  writeFile(tmpDir, 'scripts/helper.mjs', 'export const ok = true;\n');
  writeFile(
    tmpDir,
    'tools/tray-helper/build.mjs',
    'export const built = true;\n',
  );
  writeFile(tmpDir, 'docs/app.js', 'const docsReady = true;\n');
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

test('passes on valid JS/CJS/MJS files', (t) => {
  const tmpDir = createFixture();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const output = runCheck(tmpDir);
  assert.match(output, /Syntax check passed: 6 JS\/CJS\/MJS file\(s\)/);
});

test('skips generated build outputs and node_modules', (t) => {
  const tmpDir = createFixture();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  writeFile(tmpDir, 'server/public/app.js', 'const broken = ;\n');
  writeFile(tmpDir, 'server/node_modules/pkg/index.js', 'const broken = ;\n');
  writeFile(
    tmpDir,
    'tools/standalone/node_modules/pkg/index.js',
    'const broken = ;\n',
  );
  writeFile(tmpDir, 'frontend/dist/index.js', 'const broken = ;\n');

  const output = runCheck(tmpDir);
  assert.match(output, /Syntax check passed: 6 JS\/CJS\/MJS file\(s\)/);
});

test('fails on syntax errors in bin, server, scripts, tools/tray-helper, or docs', (t) => {
  const targets = [
    'bin/airbridge.js',
    'server/index.js',
    'scripts/helper.mjs',
    'tools/tray-helper/build.mjs',
    'docs/app.js',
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
