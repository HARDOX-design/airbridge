'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { describe, it, beforeEach, afterEach } = require('node:test');

const { whichSync } = require('../lib/whichSync');
const { findExecutableInPath } = require('../lib/osClipboard');

function makeExecutable(filePath) {
  fs.writeFileSync(filePath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.chmodSync(filePath, 0o755);
}

function makeNonExecutable(filePath) {
  fs.writeFileSync(filePath, 'plain text\n', { mode: 0o644 });
  fs.chmodSync(filePath, 0o644);
}

describe('whichSync', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-which-sync-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns null for empty or non-string binary names', () => {
    assert.equal(whichSync(''), null);
    assert.equal(whichSync(null), null);
    assert.equal(whichSync(undefined), null);
    assert.equal(whichSync(123), null);
    assert.equal(whichSync({}), null);
  });

  it('resolves executable absolute paths and rejects missing or non-executable ones', () => {
    const execPath = path.join(tmpDir, 'my-tool');
    const nonExecPath = path.join(tmpDir, 'readme.txt');
    const missingPath = path.join(tmpDir, 'does-not-exist');

    makeExecutable(execPath);
    makeNonExecutable(nonExecPath);

    assert.equal(whichSync(execPath), execPath);
    assert.equal(whichSync(nonExecPath), null);
    assert.equal(whichSync(missingPath), null);
  });

  it('filters out directories when checkIsFile is true for absolute paths and PATH scans', () => {
    const dirA = path.join(tmpDir, 'bin-a');
    const dirB = path.join(tmpDir, 'bin-b');
    fs.mkdirSync(dirA);
    fs.mkdirSync(dirB);

    const sameNameDir = path.join(dirA, 'tool');
    fs.mkdirSync(sameNameDir);
    fs.chmodSync(sameNameDir, 0o755);

    const realExec = path.join(dirB, 'tool');
    makeExecutable(realExec);

    const env = { PATH: [dirA, dirB].join(path.delimiter) };

    // Default checkIsFile=false matches fs.accessSync behavior (directories with X_OK match)
    assert.equal(whichSync(sameNameDir), sameNameDir);
    assert.equal(whichSync('tool', { env, platform: 'linux' }), sameNameDir);

    // checkIsFile=true skips directories and resolves the real executable in dirB
    assert.equal(whichSync(sameNameDir, { checkIsFile: true }), null);
    assert.equal(
      whichSync('tool', { env, platform: 'linux', checkIsFile: true }),
      realExec,
    );
  });

  it('scans PATH directories in order and ignores empty segments', () => {
    const dir1 = path.join(tmpDir, 'dir1');
    const dir2 = path.join(tmpDir, 'dir2');
    fs.mkdirSync(dir1);
    fs.mkdirSync(dir2);

    const bin1 = path.join(dir1, 'demo');
    const bin2 = path.join(dir2, 'demo');
    const onlyInDir2 = path.join(dir2, 'second-only');
    makeExecutable(bin1);
    makeExecutable(bin2);
    makeExecutable(onlyInDir2);

    const env = {
      PATH: ['', dir1, '', dir2, ''].join(path.delimiter),
    };

    assert.equal(whichSync('demo', { env, platform: 'linux' }), bin1);
    assert.equal(
      whichSync('second-only', { env, platform: 'linux' }),
      onlyInDir2,
    );
    assert.equal(whichSync('missing-bin', { env, platform: 'linux' }), null);
  });

  it('returns null when custom env is missing PATH or is null', () => {
    assert.equal(whichSync('sh', { env: {} }), null);
    assert.equal(whichSync('sh', { env: { PATH: '' } }), null);
    assert.equal(whichSync('sh', { env: null }), null);
  });

  it('expands Windows PATHEXT extensions when platform is win32 and usePathext is true', () => {
    const winDir = path.join(tmpDir, 'win-bin');
    fs.mkdirSync(winDir);

    const cmdFile = path.join(winDir, 'runner.CMD');
    const customFile = path.join(winDir, 'helper.CUSTOM');
    const bareFile = path.join(winDir, 'bare');
    makeExecutable(cmdFile);
    makeExecutable(customFile);
    makeExecutable(bareFile);

    // Default PATHEXT (.EXE;.CMD;.BAT) when PATHEXT is unset
    assert.equal(
      whichSync('runner', {
        platform: 'win32',
        env: { PATH: winDir },
      }),
      cmdFile,
    );

    // Custom PATHEXT takes precedence
    assert.equal(
      whichSync('helper', {
        platform: 'win32',
        env: { PATH: winDir, PATHEXT: '.FOO;.CUSTOM' },
      }),
      customFile,
    );

    // usePathext=false disables PATHEXT expansion even on win32
    assert.equal(
      whichSync('runner', {
        platform: 'win32',
        env: { PATH: winDir },
        usePathext: false,
      }),
      null,
    );
    assert.equal(
      whichSync('bare', {
        platform: 'win32',
        env: { PATH: winDir },
        usePathext: false,
      }),
      bareFile,
    );
  });

  it('preserves osClipboard.findExecutableInPath contract', () => {
    const dirA = path.join(tmpDir, 'clip-a');
    const dirB = path.join(tmpDir, 'clip-b');
    fs.mkdirSync(dirA);
    fs.mkdirSync(dirB);

    const dirEntry = path.join(dirA, 'xclip');
    fs.mkdirSync(dirEntry);
    fs.chmodSync(dirEntry, 0o755);

    const execEntry = path.join(dirB, 'xclip');
    makeExecutable(execEntry);

    const winCmd = path.join(dirB, 'winclip.CMD');
    makeExecutable(winCmd);

    const env = { PATH: [dirA, dirB].join(path.delimiter) };

    assert.equal(findExecutableInPath('', env), '');
    assert.equal(findExecutableInPath(null, env), '');
    assert.equal(findExecutableInPath('missing-tool', env), '');
    assert.equal(findExecutableInPath(dirEntry, env), '');
    assert.equal(findExecutableInPath(execEntry, env), execEntry);
    assert.equal(findExecutableInPath('xclip', env), execEntry);
    assert.equal(findExecutableInPath('winclip', env), '');
    assert.equal(findExecutableInPath('xclip', {}), '');
  });
});
