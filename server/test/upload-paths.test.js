const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { resolveUploadTarget, isSafeVaultPathAsync, getCachedUploadPaths, hasHiddenPathSegment } = require('../lib/uploadPaths');

const VAULT = path.resolve('/tmp/airbridge-test-vault');

describe('resolveUploadTarget', () => {
  it('preserves nested folder structure', () => {
    const t = resolveUploadTarget(VAULT, 'project/src/app.ts');
    assert.equal(t.cleanRel, 'project/src/app.ts');
    assert.equal(t.targetDir, path.join(VAULT, 'project', 'src'));
    assert.equal(t.fileName, 'app.ts');
    assert.equal(t.isNested, true);
  });

  it('normalizes windows backslashes', () => {
    const t = resolveUploadTarget(VAULT, 'project\\src\\app.ts');
    assert.equal(t.cleanRel, 'project/src/app.ts');
    assert.equal(t.targetDir, path.join(VAULT, 'project', 'src'));
  });

  it('strips leading ../ sequences', () => {
    const t = resolveUploadTarget(VAULT, '../../etc/x.txt');
    assert.equal(t.cleanRel, 'etc/x.txt');
    assert.equal(t.targetDir, path.join(VAULT, 'etc'));
  });

  it('flattens mid-path escape attempts to the vault root', () => {
    const t = resolveUploadTarget(VAULT, 'a/../../evil/x.txt');
    assert.equal(t.cleanRel, 'x.txt');
    assert.equal(t.targetDir, VAULT);
    assert.equal(t.fileName, 'x.txt');
    assert.equal(t.isNested, false);
  });

  it('flattens deep escape attempts to the vault root', () => {
    const t = resolveUploadTarget(VAULT, 'sub/../../../../tmp/pwn.txt');
    assert.equal(t.cleanRel, 'pwn.txt');
    assert.equal(t.targetDir, VAULT);
  });

  it('treats absolute paths as vault-relative', () => {
    const t = resolveUploadTarget(VAULT, '/abs/path/x.txt');
    assert.equal(t.cleanRel, 'abs/path/x.txt');
    assert.equal(t.targetDir, path.join(VAULT, 'abs', 'path'));
  });

  it('keeps plain files at the vault root', () => {
    const t = resolveUploadTarget(VAULT, 'notes.txt');
    assert.equal(t.cleanRel, 'notes.txt');
    assert.equal(t.targetDir, VAULT);
    assert.equal(t.isNested, false);
  });

  it('sanitizes hidden dotfiles and control characters while staying inside the vault', () => {
    const tEnv = resolveUploadTarget(VAULT, '.env');
    assert.equal(tEnv.fileName, '_.env');
    assert.equal(tEnv.cleanRel, '_.env');

    const tGit = resolveUploadTarget(VAULT, '.git/hooks/post-checkout');
    assert.equal(tGit.cleanRel, '_.git/hooks/post-checkout');
    assert.equal(tGit.targetDir, path.join(VAULT, '_.git', 'hooks'));

    const tCtrl = resolveUploadTarget(VAULT, 'bad\x00file.txt');
    assert.equal(tCtrl.fileName, 'bad_file.txt');

    const tWinReserved = resolveUploadTarget(VAULT, 'CON/nul.txt');
    assert.equal(tWinReserved.cleanRel, '_CON/_nul.txt');
    assert.equal(tWinReserved.fileName, '_nul.txt');

    const tTrailingDotSpace = resolveUploadTarget(VAULT, 'report.txt. ');
    assert.equal(tTrailingDotSpace.fileName, 'report.txt');
  });

  it('falls back to a safe name for empty or dot-only input', () => {
    for (const raw of ['', '.', '..', 'a/..']) {
      const t = resolveUploadTarget(VAULT, raw);
      assert.equal(t.cleanRel, 'file');
      assert.equal(t.targetDir, VAULT);
      assert.equal(t.fileName, 'file');
    }
  });

  it('never resolves outside the vault', () => {
    const raws = ['a/../../evil', '..', '../..', 'a/b/../../../../x', '/etc/passwd', 'a/..'];
    for (const raw of raws) {
      const t = resolveUploadTarget(VAULT, raw);
      const resolved = path.resolve(t.targetDir, t.fileName);
      assert.ok(
        resolved.startsWith(VAULT + path.sep),
        `${JSON.stringify(raw)} escaped to ${resolved}`
      );
    }
  });
});

describe('isSafeVaultPathAsync', () => {
  it('allows safe existing and missing paths inside root and rejects escapes and symlinks', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-safe-async-'));
    const vaultDir = path.join(tmpRoot, 'vault');
    const outsideDir = path.join(tmpRoot, 'outside');
    fs.mkdirSync(path.join(vaultDir, 'nested'), { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(vaultDir, 'nested', 'ok.txt'), 'ok');
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'secret');

    try {
      assert.equal(await isSafeVaultPathAsync(vaultDir, path.join(vaultDir, 'nested', 'ok.txt')), true);
      assert.equal(await isSafeVaultPathAsync(vaultDir, path.join(vaultDir, 'does-not-exist', 'new.txt')), true);
      assert.equal(await isSafeVaultPathAsync(vaultDir, path.join(outsideDir, 'secret.txt')), false);
      assert.equal(await isSafeVaultPathAsync(vaultDir, path.join(vaultDir, '..', 'outside', 'secret.txt')), false);

      let symlinkCreated = true;
      const linkPath = path.join(vaultDir, 'sym-dir');
      try {
        fs.symlinkSync(outsideDir, linkPath, 'dir');
      } catch (err) {
        if (err.code === 'EPERM' || err.code === 'EACCES') symlinkCreated = false;
        else throw err;
      }
      if (symlinkCreated) {
        assert.equal(await isSafeVaultPathAsync(vaultDir, linkPath), false);
        assert.equal(await isSafeVaultPathAsync(vaultDir, path.join(linkPath, 'secret.txt')), false);
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('getCachedUploadPaths', () => {
  function resolveForFile(req, file) {
    let rawRel = file.originalname || '';
    const pathsArray = getCachedUploadPaths(req);
    if (pathsArray) {
      if (req._fileIndex === undefined) req._fileIndex = 0;
      if (pathsArray[req._fileIndex]) {
        rawRel = pathsArray[req._fileIndex];
      }
    }
    const target = resolveUploadTarget(VAULT, rawRel);
    req._fileIndex = (req._fileIndex || 0) + 1;
    return target;
  }

  it('parses JSON.parse once across multiple files on the same request and resolves each by index', () => {
    const paths = ['folder/a.txt', 'folder/sub/b.txt', 'c.txt'];
    const req = { body: { paths: JSON.stringify(paths) } };
    const originalParse = JSON.parse;
    let parseCount = 0;
    JSON.parse = (...args) => {
      parseCount += 1;
      return originalParse(...args);
    };

    try {
      const files = [
        { originalname: 'a.txt' },
        { originalname: 'b.txt' },
        { originalname: 'c.txt' },
      ];
      const targets = files.map((file) => resolveForFile(req, file));
      assert.equal(parseCount, 1);
      assert.deepEqual(
        targets.map((t) => t.cleanRel),
        ['folder/a.txt', 'folder/sub/b.txt', 'c.txt']
      );
      assert.deepEqual(req._parsedPaths, paths);
    } finally {
      JSON.parse = originalParse;
    }
  });

  it('caches null on malformed JSON without reparsing and falls back to file.originalname', () => {
    const req = { body: { paths: '{malformed-json' } };
    const originalParse = JSON.parse;
    let parseCount = 0;
    JSON.parse = (...args) => {
      parseCount += 1;
      return originalParse(...args);
    };

    try {
      const t1 = resolveForFile(req, { originalname: 'first.txt' });
      const t2 = resolveForFile(req, { originalname: 'second.txt' });
      assert.equal(parseCount, 1);
      assert.equal(req._parsedPaths, null);
      assert.equal(t1.cleanRel, 'first.txt');
      assert.equal(t2.cleanRel, 'second.txt');
    } finally {
      JSON.parse = originalParse;
    }
  });

  it('caches null on valid non-array JSON payloads without reparsing', () => {
    const req = { body: { paths: JSON.stringify({ not: 'an-array' }) } };
    const originalParse = JSON.parse;
    let parseCount = 0;
    JSON.parse = (...args) => {
      parseCount += 1;
      return originalParse(...args);
    };

    try {
      assert.equal(getCachedUploadPaths(req), null);
      assert.equal(getCachedUploadPaths(req), null);
      assert.equal(parseCount, 1);
      assert.equal(req._parsedPaths, null);
    } finally {
      JSON.parse = originalParse;
    }
  });

  it('supports pre-parsed array values without invoking JSON.parse', () => {
    const paths = ['dir/one.txt', 'dir/two.txt'];
    const req = { body: { paths } };
    const originalParse = JSON.parse;
    let parseCount = 0;
    JSON.parse = (...args) => {
      parseCount += 1;
      return originalParse(...args);
    };

    try {
      assert.strictEqual(getCachedUploadPaths(req), paths);
      assert.strictEqual(getCachedUploadPaths(req), paths);
      assert.equal(parseCount, 0);
      assert.strictEqual(req._parsedPaths, paths);
    } finally {
      JSON.parse = originalParse;
    }
  });

  it('leaves _parsedPaths unset when req.body.paths is missing so late-arriving fields work', () => {
    const req = { body: {} };
    assert.equal(getCachedUploadPaths(req), null);
    assert.equal(req._parsedPaths, undefined);

    req.body.paths = JSON.stringify(['late/file.txt']);
    assert.deepEqual(getCachedUploadPaths(req), ['late/file.txt']);
    assert.deepEqual(req._parsedPaths, ['late/file.txt']);
  });

  it('falls back to file.originalname when req._fileIndex is out of bounds', () => {
    const req = { body: { paths: JSON.stringify(['only/first.txt']) } };
    const t1 = resolveForFile(req, { originalname: 'first.txt' });
    const t2 = resolveForFile(req, { originalname: 'extra.txt' });
    assert.equal(t1.cleanRel, 'only/first.txt');
    assert.equal(t2.cleanRel, 'extra.txt');
  });
});

describe('hasHiddenPathSegment', () => {
  it('detects top-level dotfiles, nested dotfiles, and dot-directories', () => {
    assert.equal(hasHiddenPathSegment('.hidden_marker.txt'), true);
    assert.equal(hasHiddenPathSegment('.env'), true);
    assert.equal(hasHiddenPathSegment('folder/.secret.txt'), true);
    assert.equal(hasHiddenPathSegment('.git/config'), true);
    assert.equal(hasHiddenPathSegment('project/.hidden/nested/file.txt'), true);
    assert.equal(hasHiddenPathSegment('project\\.hidden\\file.txt'), true);
    assert.equal(hasHiddenPathSegment(' .leading_space_dot.txt'), true);
    assert.equal(hasHiddenPathSegment('.active.bin.file123.part'), true);
  });

  it('allows normal files, interior dots, nested folders, and empty inputs', () => {
    assert.equal(hasHiddenPathSegment('notes.txt'), false);
    assert.equal(hasHiddenPathSegment('archive.tar.gz'), false);
    assert.equal(hasHiddenPathSegment('project/src/app.v2.test.ts'), false);
    assert.equal(hasHiddenPathSegment('project\\sub.dir\\report.2026.pdf'), false);
    assert.equal(hasHiddenPathSegment(''), false);
    assert.equal(hasHiddenPathSegment(null), false);
    assert.equal(hasHiddenPathSegment(undefined), false);
  });
});
