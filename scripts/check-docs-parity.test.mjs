import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CHECK_SCRIPT = path.join(__dirname, 'check-docs-parity.mjs');
const REPO_ROOT = path.resolve(__dirname, '..');

function writeFile(rootDir, relPath, content) {
  const fullPath = path.join(rootDir, relPath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content, 'utf8');
}

function createFixture() {
  const tmpDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'airbridge-docs-parity-'),
  );
  writeFile(tmpDir, 'docs/screenshots/desktop-dark.png', 'png-placeholder');
  writeFile(
    tmpDir,
    'README.md',
    [
      '# AirBridge',
      '![Desktop Dark](docs/screenshots/desktop-dark.png)',
      '- Multi-Client WebSocket Mesh (Unlimited or 1-100 Peers)',
    ].join('\n'),
  );
  writeFile(
    tmpDir,
    'server-go/README.md',
    [
      '# AirBridge Go Backend',
      '## Not Ported Yet (Contributions Welcome)',
      '- **Office/host helpers**: `POST /api/office/download-token`.',
      '- **Desktop/settings helpers**: `POST /api/host/stage`, `GET /api/battery`.',
      '## Contributing a Route',
    ].join('\n'),
  );
  writeFile(
    tmpDir,
    'server-go/internal/httpapi/server.go',
    [
      'package httpapi',
      'func (s *Server) routes() {',
      '  s.mux.HandleFunc("GET /api/health", s.handleHealth)',
      '  s.mux.HandleFunc("GET /api/thumbnails/", s.handleServeThumbnail)',
      '  s.mux.HandleFunc("POST /api/clipboard/image/{id}/copy-host", s.handleClipboardImageCopyHost)',
      '  s.mux.HandleFunc("GET /api/network-settings", s.handleGetNetworkSettings)',
      '  s.mux.HandleFunc("/api/", s.handleAPIUnmatched)',
      '}',
    ].join('\n'),
  );
  writeFile(
    tmpDir,
    'frontend/src/utils/networkDiagnostics.ts',
    'export const hint = "Run the offline firewall commands below, or connect both devices over a mobile hotspot or USB tethering.";\n',
  );
  writeFile(
    tmpDir,
    'package.json',
    JSON.stringify(
      {
        name: 'airbridge-fixture',
        scripts: {
          'lint:non-frontend':
            'oxlint --deny-warnings bin server scripts tools/tray-helper docs',
          'format:check':
            'prettier --check "bin/**/*.{js,cjs,mjs}" "server/**/*.{js,cjs,mjs}" "scripts/**/*.{js,cjs,mjs}" "tools/tray-helper/**/*.{js,cjs,mjs}" "docs/**/*.{js,cjs,mjs}"',
        },
      },
      null,
      2,
    ),
  );
  writeFile(
    tmpDir,
    '.github/workflows/ci.yml',
    [
      'name: CI',
      'jobs:',
      '  workflow-lint:',
      '    steps:',
      '      - name: Run zizmor',
      '        uses: zizmorcore/zizmor-action@1b4550e929643b8b26a62303c6bd64814271a4f1 # v0.9.2',
      '        with:',
      '          collect: all',
      '          strict-collection: true',
      '  cli:',
      '    steps:',
      '      - name: Check CLI and script syntax',
      '        run: node scripts/check-syntax.mjs bin scripts tools/tray-helper',
      '      - name: Check docs and Go parity',
      '        run: node scripts/check-docs-parity.mjs',
      '      - name: Run syntax checker tests',
      '        run: node --test scripts/check-syntax.test.mjs',
      '      - name: Run docs parity checker tests',
      '        run: node --test scripts/check-docs-parity.test.mjs',
    ].join('\n'),
  );
  writeFile(
    tmpDir,
    '.github/workflows/release-go.yml',
    [
      'name: Release Go Engine',
      'jobs:',
      '  build:',
      '    steps:',
      '      - name: Compile Go binary',
      '        run: |',
      '          ./server-go/scripts/build-target.sh compile --target linux-x64',
    ].join('\n'),
  );
  writeFile(
    tmpDir,
    'AGENTS.md',
    [
      '# Repository Guidelines',
      '```bash',
      'bash -n server-go/scripts/build.sh',
      'bash -n server-go/scripts/build-target.sh',
      'shellcheck server-go/scripts/build.sh server-go/scripts/build-target.sh',
      '```',
      '```bash',
      'node scripts/check-syntax.mjs bin scripts tools/tray-helper',
      'node scripts/check-docs-parity.mjs',
      'node --test scripts/check-syntax.test.mjs',
      'node --test scripts/check-docs-parity.test.mjs',
      '```',
    ].join('\n'),
  );
  writeFile(
    tmpDir,
    'CONTRIBUTING.md',
    [
      '# Contributing',
      'Verify syntax, lint, and formatting across `bin/`, `server/`, `scripts/`, `tools/tray-helper/`, and `docs/`.',
      '```bash',
      'actionlint',
      'zizmor --strict-collection --collect=all .',
      '```',
    ].join('\n'),
  );
  return tmpDir;
}

function runCheck(rootDir) {
  return execFileSync(process.execPath, [CHECK_SCRIPT, '--root', rootDir], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

test('passes on the real repository', () => {
  const output = runCheck(REPO_ROOT);
  assert.match(output, /Docs parity check passed\./);
});

test('passes on a clean synthetic fixture', (t) => {
  const tmpDir = createFixture();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const output = runCheck(tmpDir);
  assert.match(output, /Docs parity check passed\./);
});

test('fails when a referenced screenshot file is missing', (t) => {
  const tmpDir = createFixture();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  writeFile(
    tmpDir,
    'README.md',
    '# AirBridge\n<img src="docs/screenshots/missing-modal.png" alt="Missing" />\n',
  );

  assert.throws(
    () => runCheck(tmpDir),
    (error) =>
      error.status === 1 &&
      error.stderr.includes('docs/screenshots/missing-modal.png'),
  );
});

test('fails when On The Go modal references or Up to 50 Peers return', (t) => {
  const tmpDir = createFixture();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  writeFile(
    tmpDir,
    'README.md',
    '# AirBridge\nCheckable On The Go steps\nUp to 50 Peers\n',
  );

  assert.throws(
    () => runCheck(tmpDir),
    (error) =>
      error.status === 1 &&
      error.stderr.includes('On The Go') &&
      error.stderr.includes('Up to 50 Peers'),
  );
});

test('fails when frontend troubleshooting copy references removed Hotspot / USB Cable mode', (t) => {
  const tmpDir = createFixture();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  writeFile(
    tmpDir,
    'frontend/src/components/NetworkTroubleshooterModal.tsx',
    'export const msg = "switch to Hotspot / USB Cable mode";\n',
  );

  assert.throws(
    () => runCheck(tmpDir),
    (error) =>
      error.status === 1 &&
      error.stderr.includes('NetworkTroubleshooterModal.tsx'),
  );
});

test('fails when a route registered in server-go/internal/httpapi/ remains in Not Ported Yet', (t) => {
  const tmpDir = createFixture();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  writeFile(
    tmpDir,
    'server-go/README.md',
    [
      '# AirBridge Go Backend',
      '## Not Ported Yet (Contributions Welcome)',
      '- `GET /api/thumbnails/*`',
      '- `POST /api/clipboard/image/:id/copy-host`',
      '- `GET/POST /api/network-settings*`',
      '## Contributing a Route',
    ].join('\n'),
  );

  assert.throws(
    () => runCheck(tmpDir),
    (error) =>
      error.status === 1 &&
      error.stderr.includes('GET /api/thumbnails/*') &&
      error.stderr.includes('POST /api/clipboard/image/:id/copy-host') &&
      error.stderr.includes('GET/POST /api/network-settings*'),
  );
});

test('fails when tray launching is listed in Not Ported Yet while tray.go exists', (t) => {
  const tmpDir = createFixture();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  writeFile(tmpDir, 'server-go/internal/tray/tray.go', 'package tray\n');
  writeFile(
    tmpDir,
    'server-go/README.md',
    [
      '# AirBridge Go Backend',
      '## Not Ported Yet (Contributions Welcome)',
      '- Optional: native tray helper launching.',
    ].join('\n'),
  );

  assert.throws(
    () => runCheck(tmpDir),
    (error) =>
      error.status === 1 &&
      error.stderr.includes('server-go/internal/tray/tray.go'),
  );
});

test('fails when AGENTS.md omits a cli job script check or test from ci.yml', (t) => {
  const tmpDir = createFixture();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  writeFile(
    tmpDir,
    'AGENTS.md',
    [
      '# Repository Guidelines',
      'bash -n server-go/scripts/build-target.sh',
      'node scripts/check-syntax.mjs bin scripts tools/tray-helper',
      'node --test scripts/check-syntax.test.mjs',
    ].join('\n'),
  );

  assert.throws(
    () => runCheck(tmpDir),
    (error) =>
      error.status === 1 &&
      error.stderr.includes('node scripts/check-docs-parity.mjs') &&
      error.stderr.includes('node --test scripts/check-docs-parity.test.mjs'),
  );
});

test('fails when AGENTS.md omits a server-go/scripts/*.sh script invoked by release-go.yml', (t) => {
  const tmpDir = createFixture();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  writeFile(
    tmpDir,
    'AGENTS.md',
    [
      '# Repository Guidelines',
      'bash -n server-go/scripts/build.sh',
      'shellcheck server-go/scripts/build.sh',
      'node scripts/check-syntax.mjs bin scripts tools/tray-helper',
      'node scripts/check-docs-parity.mjs',
      'node --test scripts/check-syntax.test.mjs',
      'node --test scripts/check-docs-parity.test.mjs',
    ].join('\n'),
  );

  assert.throws(
    () => runCheck(tmpDir),
    (error) =>
      error.status === 1 &&
      error.stderr.includes('server-go/scripts/build-target.sh'),
  );
});

test('fails when CONTRIBUTING.md uses outdated zizmor flags', (t) => {
  const tmpDir = createFixture();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  writeFile(
    tmpDir,
    'CONTRIBUTING.md',
    [
      '# Contributing',
      'Verify across `bin/`, `server/`, `scripts/`, `tools/tray-helper/`, and `docs/`.',
      'zizmor --strict-collection --collect=workflows .',
    ].join('\n'),
  );

  assert.throws(
    () => runCheck(tmpDir),
    (error) =>
      error.status === 1 &&
      error.stderr.includes('zizmor --strict-collection --collect=all .'),
  );
});

test('fails when CONTRIBUTING.md omits a non-frontend lint/format directory from package.json', (t) => {
  const tmpDir = createFixture();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  writeFile(
    tmpDir,
    'CONTRIBUTING.md',
    [
      '# Contributing',
      'Verify across `bin/`, `server/`, and `scripts/`.',
      'zizmor --strict-collection --collect=all .',
    ].join('\n'),
  );

  assert.throws(
    () => runCheck(tmpDir),
    (error) =>
      error.status === 1 &&
      error.stderr.includes('tools/tray-helper/') &&
      error.stderr.includes('docs/'),
  );
});

test('ignores commented-out workflow commands in ci.yml and release-go.yml', (t) => {
  const tmpDir = createFixture();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  writeFile(
    tmpDir,
    '.github/workflows/ci.yml',
    [
      'name: CI',
      'jobs:',
      '  workflow-lint:',
      '    steps:',
      '      - name: Run zizmor',
      '        uses: zizmorcore/zizmor-action@1b4550e929643b8b26a62303c6bd64814271a4f1 # v0.9.2',
      '        with:',
      '          collect: all',
      '          strict-collection: true',
      '  cli:',
      '    steps:',
      '      # - run: node --test scripts/commented-out.test.mjs',
      '      - name: Check CLI and script syntax',
      '        run: node scripts/check-syntax.mjs bin scripts tools/tray-helper',
      '      - name: Check docs and Go parity',
      '        run: node scripts/check-docs-parity.mjs',
      '      - name: Run syntax checker tests',
      '        run: node --test scripts/check-syntax.test.mjs',
      '      - name: Run docs parity checker tests',
      '        run: node --test scripts/check-docs-parity.test.mjs',
    ].join('\n'),
  );
  writeFile(
    tmpDir,
    '.github/workflows/release-go.yml',
    [
      'name: Release Go Engine',
      'jobs:',
      '  build:',
      '    steps:',
      '      - name: Compile Go binary',
      '        run: |',
      '          # ./server-go/scripts/commented-out.sh',
      '          ./server-go/scripts/build-target.sh compile --target linux-x64',
    ].join('\n'),
  );

  const output = runCheck(tmpDir);
  assert.match(output, /Docs parity check passed\./);
});
