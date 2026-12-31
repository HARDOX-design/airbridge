import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { INTERNAL_WORKER_FLAG } = require('../server/lib/autoUpdater.js');
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STANDALONE_ENTRY = path.join(__dirname, 'standalone-entry.cjs');

function computeExpectedDigest(entries) {
  const hash = crypto.createHash('sha256');
  for (const [key, value] of [...entries].sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  )) {
    hash.update(key);
    hash.update(Buffer.from(value));
  }
  return hash.digest('hex').slice(0, 12);
}

function createHarness(t) {
  const tmpDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'airbridge-sea-entry-test-'),
  );
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const homeDir = path.join(tmpDir, 'home');
  const xdgCacheHome = path.join(tmpDir, 'xdg-cache');
  const localAppData = path.join(tmpDir, 'local-app-data');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(xdgCacheHome, { recursive: true });
  fs.mkdirSync(localAppData, { recursive: true });

  const preloadPath = path.join(tmpDir, 'mock-sea-preload.cjs');
  fs.writeFileSync(
    preloadPath,
    `'use strict';
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');

const config = JSON.parse(fs.readFileSync(process.env.TEST_SEA_CONFIG, 'utf8'));
const resultPath = process.env.TEST_SEA_RESULT;

const assetBuffers = new Map();
for (const [key, base64] of Object.entries(config.assets || {})) {
  assetBuffers.set(key, Buffer.from(base64, 'base64'));
}

const chmodCalls = [];
const renameCalls = [];
const mkdtempCalls = [];

const origChmodSync = fs.chmodSync.bind(fs);
fs.chmodSync = (targetPath, mode) => {
  chmodCalls.push({ path: targetPath, mode });
  if (config.failChmod) {
    const err = new Error('EPERM: mock chmod failure');
    err.code = 'EPERM';
    throw err;
  }
  return origChmodSync(targetPath, mode);
};

const origRenameSync = fs.renameSync.bind(fs);
fs.renameSync = (oldPath, newPath) => {
  renameCalls.push({ oldPath, newPath });
  if (config.failRename) {
    const err = new Error('EEXIST: mock rename failure');
    err.code = 'EEXIST';
    throw err;
  }
  return origRenameSync(oldPath, newPath);
};

const origMkdtempSync = fs.mkdtempSync.bind(fs);
fs.mkdtempSync = (prefix, options) => {
  const dir = origMkdtempSync(prefix, options);
  mkdtempCalls.push(dir);
  return dir;
};

const mockSea = {
  isSea: () => true,
  getAsset(key, encoding) {
    if (key === 'asset-manifest.json') {
      return JSON.stringify(config.manifest);
    }
    const buf = assetBuffers.get(key);
    if (!buf) {
      throw new Error('Missing SEA asset: ' + key);
    }
    return encoding ? buf.toString(encoding) : buf;
  },
  getRawAsset(key) {
    const buf = assetBuffers.get(key);
    if (!buf) {
      throw new Error('Missing SEA raw asset: ' + key);
    }
    return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  },
};

const origLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === 'node:sea') {
    return mockSea;
  }
  if (
    request === '../server/lib/autoUpdater' &&
    config.mockUpdater &&
    parent &&
    path.basename(parent.filename) === 'standalone-entry.cjs'
  ) {
    const actual = origLoad.apply(this, arguments);
    return {
      ...actual,
      runAutoUpdaterWorker: async () => {
        fs.writeFileSync(
          resultPath,
          JSON.stringify({ updaterCalled: true, argv: process.argv.slice(2) }),
          'utf8',
        );
        return typeof config.mockUpdaterExitCode === 'number'
          ? config.mockUpdaterExitCode
          : 0;
      },
    };
  }
  if (
    request === '../bin/airbridge.js' &&
    config.mockCli &&
    parent &&
    path.basename(parent.filename) === 'standalone-entry.cjs'
  ) {
    return {
      runCli: async (args) => {
        fs.writeFileSync(
          resultPath,
          JSON.stringify({
            cliCalled: true,
            args,
            mkdtempCalls,
            renameCalls,
            chmodCalls,
          }),
          'utf8',
        );
        return typeof config.mockCliExitCode === 'number'
          ? config.mockCliExitCode
          : 0;
      },
    };
  }
  if (
    request === '../server/index.js' &&
    parent &&
    path.basename(parent.filename) === 'standalone-entry.cjs'
  ) {
    const summary = {
      serverLoaded: true,
      env: {
        AIRBRIDGE_PUBLIC_DIR: process.env.AIRBRIDGE_PUBLIC_DIR,
        AIRBRIDGE_TRAY_HELPER_PATH: process.env.AIRBRIDGE_TRAY_HELPER_PATH,
        AIRBRIDGE_FALLBACK_UPLOADS_DIR:
          process.env.AIRBRIDGE_FALLBACK_UPLOADS_DIR,
        AIRBRIDGE_STANDALONE: process.env.AIRBRIDGE_STANDALONE,
        AIRBRIDGE_HIDDEN: process.env.AIRBRIDGE_HIDDEN,
        AIRBRIDGE_NO_TRAY: process.env.AIRBRIDGE_NO_TRAY,
        AUTO_OPEN: process.env.AUTO_OPEN,
      },
      chmodCalls,
      renameCalls,
      mkdtempCalls,
    };
    fs.writeFileSync(resultPath, JSON.stringify(summary), 'utf8');
    return {};
  }
  return origLoad.apply(this, arguments);
};
`,
    'utf8',
  );

  let runCounter = 0;
  function runEntryRaw({
    manifest = [],
    assets = {},
    failRename = false,
    failChmod = false,
    extraArgs = [],
    mockCli = false,
    mockCliExitCode = 0,
    mockUpdater = false,
    mockUpdaterExitCode = 0,
  }) {
    runCounter += 1;
    const configPath = path.join(tmpDir, `config-${runCounter}.json`);
    const resultPath = path.join(tmpDir, `result-${runCounter}.json`);
    const encodedAssets = {};
    for (const [key, value] of Object.entries(assets)) {
      encodedAssets[key] = Buffer.from(value).toString('base64');
    }
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        manifest,
        assets: encodedAssets,
        failRename,
        failChmod,
        mockCli,
        mockCliExitCode,
        mockUpdater,
        mockUpdaterExitCode,
      }),
      'utf8',
    );

    const env = {
      ...process.env,
      HOME: homeDir,
      USERPROFILE: homeDir,
      XDG_CACHE_HOME: xdgCacheHome,
      LOCALAPPDATA: localAppData,
      TEST_SEA_CONFIG: configPath,
      TEST_SEA_RESULT: resultPath,
    };
    delete env.AIRBRIDGE_PUBLIC_DIR;
    delete env.AIRBRIDGE_TRAY_HELPER_PATH;
    delete env.AIRBRIDGE_FALLBACK_UPLOADS_DIR;
    delete env.AIRBRIDGE_STANDALONE;
    delete env.AIRBRIDGE_HIDDEN;
    delete env.AIRBRIDGE_NO_TRAY;
    delete env.AUTO_OPEN;

    const proc = spawnSync(
      process.execPath,
      ['--require', preloadPath, STANDALONE_ENTRY, ...extraArgs],
      {
        encoding: 'utf8',
        env,
      },
    );

    const result = fs.existsSync(resultPath)
      ? JSON.parse(fs.readFileSync(resultPath, 'utf8'))
      : null;

    return { proc, result };
  }

  function runEntry(options) {
    const { proc, result } = runEntryRaw(options);

    assert.equal(
      proc.status,
      0,
      `standalone-entry exited with ${proc.status}: ${proc.stderr || proc.stdout}`,
    );

    return result;
  }

  const cacheBase =
    process.platform === 'darwin'
      ? path.join(homeDir, 'Library', 'Caches', 'AirBridge')
      : process.platform === 'win32'
        ? path.join(localAppData, 'AirBridge')
        : path.join(xdgCacheHome, 'airbridge');

  return { runEntry, runEntryRaw, homeDir, cacheBase };
}

test('extracts public/ and tray/ SEA assets, computes digests, and reuses cache on hit', (t) => {
  const { runEntry, homeDir, cacheBase } = createHarness(t);

  const assets = {
    'public/assets/app.js': 'console.log("airbridge");\n',
    'public/index.html': '<!doctype html><title>AirBridge</title>\n',
    'tray/airbridge-tray': '#!/bin/sh\necho tray\n',
  };
  const manifest = [
    'public/index.html',
    'public/assets/app.js',
    'tray/airbridge-tray',
  ];

  const expectedWebDigest = computeExpectedDigest([
    ['public/assets/app.js', assets['public/assets/app.js']],
    ['public/index.html', assets['public/index.html']],
  ]);
  const expectedTrayDigest = computeExpectedDigest([
    ['tray/airbridge-tray', assets['tray/airbridge-tray']],
  ]);

  const firstRun = runEntry({ manifest, assets });

  const expectedWebRoot = path.join(cacheBase, 'web', expectedWebDigest);
  const expectedTrayRoot = path.join(cacheBase, 'tray', expectedTrayDigest);
  const expectedTrayPath = path.join(
    expectedTrayRoot,
    'tray',
    'airbridge-tray',
  );

  assert.equal(
    firstRun.env.AIRBRIDGE_PUBLIC_DIR,
    path.join(expectedWebRoot, 'public'),
  );
  assert.equal(firstRun.env.AIRBRIDGE_TRAY_HELPER_PATH, expectedTrayPath);
  assert.equal(
    firstRun.env.AIRBRIDGE_FALLBACK_UPLOADS_DIR,
    path.join(homeDir, 'Downloads', 'AirBridge'),
  );
  assert.equal(firstRun.env.AIRBRIDGE_STANDALONE, '1');

  assert.equal(
    fs.readFileSync(path.join(expectedWebRoot, '.ready'), 'utf8'),
    expectedWebDigest,
  );
  assert.equal(
    fs.readFileSync(path.join(expectedWebRoot, 'public', 'index.html'), 'utf8'),
    assets['public/index.html'],
  );
  assert.equal(
    fs.readFileSync(
      path.join(expectedWebRoot, 'public', 'assets', 'app.js'),
      'utf8',
    ),
    assets['public/assets/app.js'],
  );
  assert.equal(
    fs.readFileSync(path.join(expectedTrayRoot, '.ready'), 'utf8'),
    expectedTrayDigest,
  );
  assert.equal(
    fs.readFileSync(expectedTrayPath, 'utf8'),
    assets['tray/airbridge-tray'],
  );
  assert.equal(firstRun.mkdtempCalls.length, 2);
  assert.equal(firstRun.renameCalls.length, 2);

  if (process.platform !== 'win32') {
    assert.deepEqual(firstRun.chmodCalls, [
      { path: expectedTrayPath, mode: 0o755 },
    ]);
    assert.equal(fs.statSync(expectedTrayPath).mode & 0o777, 0o755);
  }

  // Second run should hit the existing .ready markers without staging or renaming
  const secondRun = runEntry({ manifest, assets });
  assert.equal(
    secondRun.env.AIRBRIDGE_PUBLIC_DIR,
    path.join(expectedWebRoot, 'public'),
  );
  assert.equal(secondRun.env.AIRBRIDGE_TRAY_HELPER_PATH, expectedTrayPath);
  assert.equal(secondRun.mkdtempCalls.length, 0);
  assert.equal(secondRun.renameCalls.length, 0);

  if (process.platform !== 'win32') {
    assert.deepEqual(secondRun.chmodCalls, [
      { path: expectedTrayPath, mode: 0o755 },
    ]);
  }
});

test('falls back to stagingDir when fs.renameSync fails', (t) => {
  const { runEntry, cacheBase } = createHarness(t);

  const assets = {
    'public/index.html': '<h1>fallback</h1>',
    'tray/airbridge-tray': '#!/bin/sh\necho fallback\n',
  };
  const manifest = Object.keys(assets);

  const result = runEntry({ manifest, assets, failRename: true });

  assert.equal(result.mkdtempCalls.length, 2);
  assert.equal(result.renameCalls.length, 2);

  const [webStagingDir, trayStagingDir] = result.mkdtempCalls;
  assert.ok(webStagingDir.startsWith(path.join(cacheBase, 'web') + path.sep));
  assert.ok(trayStagingDir.startsWith(path.join(cacheBase, 'tray') + path.sep));

  assert.equal(
    result.env.AIRBRIDGE_PUBLIC_DIR,
    path.join(webStagingDir, 'public'),
  );
  assert.equal(
    result.env.AIRBRIDGE_TRAY_HELPER_PATH,
    path.join(trayStagingDir, 'tray', 'airbridge-tray'),
  );
  assert.equal(
    fs.readFileSync(path.join(webStagingDir, 'public', 'index.html'), 'utf8'),
    assets['public/index.html'],
  );
  assert.equal(
    fs.readFileSync(
      path.join(trayStagingDir, 'tray', 'airbridge-tray'),
      'utf8',
    ),
    assets['tray/airbridge-tray'],
  );

  if (process.platform !== 'win32') {
    assert.deepEqual(result.chmodCalls, [
      {
        path: path.join(trayStagingDir, 'tray', 'airbridge-tray'),
        mode: 0o755,
      },
    ]);
  }
});

test('filters out path-traversal and non-string manifest keys and skips empty tray extraction', (t) => {
  const { runEntry, cacheBase } = createHarness(t);

  const assets = {
    'public/index.html': '<h1>safe</h1>',
    'public/../escape.txt': 'should-not-be-extracted',
    'tray/../escape-tray': 'should-not-be-extracted',
    'other/ignored.txt': 'ignored',
  };
  const manifest = [
    null,
    42,
    'public/../escape.txt',
    'public/index.html',
    'tray/../escape-tray',
    'other/ignored.txt',
  ];

  const expectedWebDigest = computeExpectedDigest([
    ['public/index.html', assets['public/index.html']],
  ]);
  const expectedWebRoot = path.join(cacheBase, 'web', expectedWebDigest);

  const result = runEntry({ manifest, assets });

  assert.equal(
    result.env.AIRBRIDGE_PUBLIC_DIR,
    path.join(expectedWebRoot, 'public'),
  );
  assert.equal(result.env.AIRBRIDGE_TRAY_HELPER_PATH, undefined);
  assert.equal(result.mkdtempCalls.length, 1);
  assert.equal(result.chmodCalls.length, 0);
  assert.equal(fs.existsSync(path.join(expectedWebRoot, 'escape.txt')), false);
  assert.equal(fs.existsSync(path.join(cacheBase, 'tray')), false);
});

test('ignores fs.chmodSync errors on non-Windows platforms', (t) => {
  if (process.platform === 'win32') {
    t.skip('chmodSync is skipped on win32');
    return;
  }

  const { runEntry } = createHarness(t);
  const assets = {
    'public/index.html': '<h1>chmod-error</h1>',
    'tray/airbridge-tray': '#!/bin/sh\necho tray\n',
  };

  const result = runEntry({
    manifest: Object.keys(assets),
    assets,
    failChmod: true,
  });

  assert.equal(result.chmodCalls.length, 1);
  assert.equal(
    result.chmodCalls[0].path,
    result.env.AIRBRIDGE_TRAY_HELPER_PATH,
  );
  assert.equal(result.chmodCalls[0].mode, 0o755);
});

test('keeps --hidden and --no-tray server flags on the server path', (t) => {
  const { runEntry } = createHarness(t);
  const assets = {
    'public/index.html': '<h1>server-flags</h1>',
  };
  const manifest = Object.keys(assets);

  const hiddenResult = runEntry({
    manifest,
    assets,
    extraArgs: ['--hidden'],
  });
  assert.equal(hiddenResult.serverLoaded, true);
  assert.equal(hiddenResult.env.AIRBRIDGE_HIDDEN, '1');
  assert.equal(hiddenResult.env.AUTO_OPEN, 'false');
  assert.equal(hiddenResult.env.AIRBRIDGE_NO_TRAY, undefined);

  const noTrayResult = runEntry({
    manifest,
    assets,
    extraArgs: ['--no-tray'],
  });
  assert.equal(noTrayResult.serverLoaded, true);
  assert.equal(noTrayResult.env.AIRBRIDGE_HIDDEN, undefined);
  assert.equal(noTrayResult.env.AIRBRIDGE_NO_TRAY, '1');

  const bothResult = runEntry({
    manifest,
    assets,
    extraArgs: ['--no-tray', '--hidden'],
  });
  assert.equal(bothResult.serverLoaded, true);
  assert.equal(bothResult.env.AIRBRIDGE_HIDDEN, '1');
  assert.equal(bothResult.env.AUTO_OPEN, 'false');
  assert.equal(bothResult.env.AIRBRIDGE_NO_TRAY, '1');
});

test('routes CLI subcommands and flags to bin/airbridge.js without booting server or extracting SEA assets', (t) => {
  const { runEntryRaw } = createHarness(t);
  const assets = {
    'public/index.html': '<h1>should-not-extract</h1>',
  };
  const manifest = Object.keys(assets);

  // Real CLI: --help
  const helpRun = runEntryRaw({
    manifest,
    assets,
    extraArgs: ['--help'],
  });
  assert.equal(helpRun.proc.status, 0);
  assert.equal(helpRun.proc.stderr, '');
  assert.match(helpRun.proc.stdout, /Usage:/);
  assert.equal(helpRun.result, null);

  // Real CLI: completions bash
  const compRun = runEntryRaw({
    manifest,
    assets,
    extraArgs: ['completions', 'bash'],
  });
  assert.equal(compRun.proc.status, 0);
  assert.equal(compRun.proc.stderr, '');
  assert.match(compRun.proc.stdout, /_airbridge_completions|complete -F/);
  assert.equal(compRun.result, null);

  // Real CLI: unknown flag exits non-zero, writes nothing to stdout, does not boot server
  const unknownRun = runEntryRaw({
    manifest,
    assets,
    extraArgs: ['--definitely-unknown-flag'],
  });
  assert.equal(unknownRun.proc.status, 1);
  assert.equal(unknownRun.proc.stdout, '');
  assert.match(unknownRun.proc.stderr, /Error:/);
  assert.equal(unknownRun.result, null);

  // Real CLI: mixed server flag + subcommand does NOT boot server
  const mixedRun = runEntryRaw({
    manifest,
    assets,
    extraArgs: ['--hidden', 'discover'],
  });
  assert.equal(mixedRun.proc.status, 1);
  assert.equal(mixedRun.proc.stdout, '');
  assert.match(mixedRun.proc.stderr, /Error:/);
  assert.equal(mixedRun.result, null);

  // Mocked CLI: discover and send pass exact args and propagate exit code without SEA extraction
  const discoverRun = runEntryRaw({
    manifest,
    assets,
    extraArgs: ['discover', '--json'],
    mockCli: true,
    mockCliExitCode: 0,
  });
  assert.equal(discoverRun.proc.status, 0);
  assert.equal(discoverRun.result.cliCalled, true);
  assert.deepEqual(discoverRun.result.args, ['discover', '--json']);
  assert.equal(discoverRun.result.mkdtempCalls.length, 0);

  const sendRun = runEntryRaw({
    manifest,
    assets,
    extraArgs: ['send', './report.pdf'],
    mockCli: true,
    mockCliExitCode: 1,
  });
  assert.equal(sendRun.proc.status, 1);
  assert.equal(sendRun.result.cliCalled, true);
  assert.deepEqual(sendRun.result.args, ['send', './report.pdf']);
  assert.equal(sendRun.result.mkdtempCalls.length, 0);
});

test('keeps INTERNAL_WORKER_FLAG routed to the auto-updater worker', (t) => {
  const { runEntryRaw } = createHarness(t);

  const workerRun = runEntryRaw({
    extraArgs: [INTERNAL_WORKER_FLAG, '/tmp/source', '/tmp/target'],
    mockUpdater: true,
    mockUpdaterExitCode: 0,
  });
  assert.equal(workerRun.proc.status, 0);
  assert.equal(workerRun.result.updaterCalled, true);
  assert.deepEqual(workerRun.result.argv, [
    INTERNAL_WORKER_FLAG,
    '/tmp/source',
    '/tmp/target',
  ]);
});
