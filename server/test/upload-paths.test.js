const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  resolveUploadTarget,
  isSafeVaultPathAsync,
  canonicalizeVaultPath,
  canonicalizeVaultPathAsync,
  getCachedUploadPaths,
  hasHiddenPathSegment,
  normalizeManifestRelativePath,
  validateFilenameSegment,
} = require('../lib/uploadPaths');
const vaultPaths = require('../security/vaultPaths');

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
    const raws = [
      'a/../../evil',
      '..',
      '../..',
      'a/b/../../../../x',
      '/etc/passwd',
      'a/..',
    ];
    for (const raw of raws) {
      const t = resolveUploadTarget(VAULT, raw);
      const resolved = path.resolve(t.targetDir, t.fileName);
      assert.ok(
        resolved.startsWith(VAULT + path.sep),
        `${JSON.stringify(raw)} escaped to ${resolved}`,
      );
    }
  });
});

describe('isSafeVaultPathAsync', () => {
  it('allows safe existing and missing paths inside root and rejects escapes and symlinks', async () => {
    const tmpRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-safe-async-'),
    );
    const vaultDir = path.join(tmpRoot, 'vault');
    const outsideDir = path.join(tmpRoot, 'outside');
    fs.mkdirSync(path.join(vaultDir, 'nested'), { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(vaultDir, 'nested', 'ok.txt'), 'ok');
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'secret');

    try {
      assert.equal(
        await isSafeVaultPathAsync(
          vaultDir,
          path.join(vaultDir, 'nested', 'ok.txt'),
        ),
        true,
      );
      assert.equal(
        await isSafeVaultPathAsync(
          vaultDir,
          path.join(vaultDir, 'does-not-exist', 'new.txt'),
        ),
        true,
      );
      assert.equal(
        await isSafeVaultPathAsync(
          vaultDir,
          path.join(outsideDir, 'secret.txt'),
        ),
        false,
      );
      assert.equal(
        await isSafeVaultPathAsync(
          vaultDir,
          path.join(vaultDir, '..', 'outside', 'secret.txt'),
        ),
        false,
      );

      let symlinkCreated = true;
      const linkPath = path.join(vaultDir, 'sym-dir');
      try {
        fs.symlinkSync(outsideDir, linkPath, 'dir');
      } catch (err) {
        if (err.code === 'EPERM' || err.code === 'EACCES')
          symlinkCreated = false;
        else throw err;
      }
      if (symlinkCreated) {
        assert.equal(await isSafeVaultPathAsync(vaultDir, linkPath), false);
        assert.equal(
          await isSafeVaultPathAsync(
            vaultDir,
            path.join(linkPath, 'secret.txt'),
          ),
          false,
        );
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('deduplicates ancestor lstat calls with verifiedDirs while preserving fsImpl compatibility and rejecting symlinks', async () => {
    const tmpRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-safe-dedup-'),
    );
    const vaultDir = path.join(tmpRoot, 'vault');
    const outsideDir = path.join(tmpRoot, 'outside');
    const nestedDir = path.join(vaultDir, 'a', 'b', 'c');
    fs.mkdirSync(nestedDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'secret');

    const files = ['f1.txt', 'f2.txt', 'f3.txt', 'f4.txt'].map((name) => {
      const full = path.join(nestedDir, name);
      fs.writeFileSync(full, `body-${name}`);
      return full;
    });

    try {
      const verifiedDirs = new Set();
      let lstatCalls = 0;
      const instrumentedFs = {
        promises: {
          lstat: async (p) => {
            lstatCalls += 1;
            return fs.promises.lstat(p);
          },
        },
      };

      // Concurrent checks of 4 depth-4 files sharing 3 ancestor directories
      const results = await Promise.all(
        files.map((file) =>
          isSafeVaultPathAsync(vaultDir, file, {
            fsImpl: instrumentedFs,
            verifiedDirs,
          }),
        ),
      );
      assert.deepEqual(results, [true, true, true, true]);
      // 3 shared ancestor dirs + 4 leaf files = 7 lstat calls (never 4 * 4 = 16)
      assert.equal(lstatCalls, 7);
      assert.equal(verifiedDirs.has(path.join(vaultDir, 'a')), true);
      assert.equal(verifiedDirs.has(path.join(vaultDir, 'a', 'b')), true);
      assert.equal(verifiedDirs.has(path.join(vaultDir, 'a', 'b', 'c')), true);
      assert.equal(verifiedDirs.has(files[0]), false);

      // Direct Set as 3rd argument is also accepted
      assert.equal(
        await isSafeVaultPathAsync(vaultDir, files[0], verifiedDirs),
        true,
      );

      // Legacy 3rd-argument fsImpl remains backward-compatible
      lstatCalls = 0;
      assert.equal(
        await isSafeVaultPathAsync(vaultDir, files[0], instrumentedFs),
        true,
      );
      assert.equal(lstatCalls, 4);

      // Symlinked leaf under already-verified ancestors and symlinked dir are both rejected
      let symlinkCreated = true;
      const leafSym = path.join(nestedDir, 'sym-leaf.txt');
      const dirSym = path.join(vaultDir, 'sym-dir');
      try {
        fs.symlinkSync(path.join(outsideDir, 'secret.txt'), leafSym, 'file');
        fs.symlinkSync(outsideDir, dirSym, 'dir');
      } catch (err) {
        if (err.code === 'EPERM' || err.code === 'EACCES')
          symlinkCreated = false;
        else throw err;
      }
      if (symlinkCreated) {
        assert.equal(
          await isSafeVaultPathAsync(vaultDir, leafSym, {
            fsImpl: instrumentedFs,
            verifiedDirs,
          }),
          false,
        );
        assert.equal(
          await isSafeVaultPathAsync(
            vaultDir,
            path.join(dirSym, 'secret.txt'),
            { fsImpl: instrumentedFs, verifiedDirs },
          ),
          false,
        );
        assert.equal(verifiedDirs.has(dirSym), false);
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
        ['folder/a.txt', 'folder/sub/b.txt', 'c.txt'],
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
    assert.equal(
      hasHiddenPathSegment('project\\sub.dir\\report.2026.pdf'),
      false,
    );
    assert.equal(hasHiddenPathSegment(''), false);
    assert.equal(hasHiddenPathSegment(null), false);
    assert.equal(hasHiddenPathSegment(undefined), false);
  });
});

describe('normalizeManifestRelativePath', () => {
  it('is re-exported from vaultPaths while keeping stripLeadingAndTrailingSlashes private', () => {
    assert.strictEqual(
      normalizeManifestRelativePath,
      vaultPaths.normalizeManifestRelativePath,
    );
    assert.equal(vaultPaths.stripLeadingAndTrailingSlashes, undefined);
  });

  it('trims surrounding whitespace, normalizes backslashes, and strips redundant or trailing slashes', () => {
    assert.equal(normalizeManifestRelativePath('notes.txt'), 'notes.txt');
    assert.equal(
      normalizeManifestRelativePath('  folder/sub/report.pdf  '),
      'folder/sub/report.pdf',
    );
    assert.equal(
      normalizeManifestRelativePath('project\\src\\app.ts'),
      'project/src/app.ts',
    );
    assert.equal(
      normalizeManifestRelativePath('folder//sub///file.txt'),
      'folder/sub/file.txt',
    );
    assert.equal(normalizeManifestRelativePath('folder/sub/'), 'folder/sub');
    assert.equal(normalizeManifestRelativePath('folder/sub///'), 'folder/sub');
    assert.equal(normalizeManifestRelativePath('a/b/../c.txt'), 'a/c.txt');
    assert.equal(
      normalizeManifestRelativePath('archive.tar.gz'),
      'archive.tar.gz',
    );
  });

  it('rejects non-string, empty, whitespace-only, and null-byte inputs', () => {
    for (const bad of [
      null,
      undefined,
      123,
      {},
      [],
      '',
      '   ',
      '\t\n',
      'file\0.txt',
      'folder/bad\0name.txt',
    ]) {
      assert.equal(
        normalizeManifestRelativePath(bad),
        '',
        `Expected ${JSON.stringify(bad)} to be rejected`,
      );
    }
  });

  it('rejects absolute paths and Windows drive prefixes', () => {
    for (const bad of [
      '/',
      '/etc/passwd',
      '///leading/slashes.txt',
      '\\windows\\system32\\cmd.exe',
      '\\\\server\\share\\file.txt',
      'C:/Users/alice/file.txt',
      'c:\\Users\\alice\\file.txt',
      'D:relative-on-drive.txt',
      '  /trimmed/abs.txt  ',
      '  C:\\trimmed\\drive.txt  ',
    ]) {
      assert.equal(
        normalizeManifestRelativePath(bad),
        '',
        `Expected ${JSON.stringify(bad)} to be rejected`,
      );
    }
  });

  it('rejects parent traversal and current-directory-only paths', () => {
    for (const bad of [
      '.',
      './',
      '..',
      '../',
      '../secret.txt',
      '..\\secret.txt',
      'a/../../secret.txt',
      'a/b/../../../escape.txt',
      'a/..',
      'a/b/../..',
    ]) {
      assert.equal(
        normalizeManifestRelativePath(bad),
        '',
        `Expected ${JSON.stringify(bad)} to be rejected`,
      );
    }
  });

  it('rejects hidden dot-prefixed segments', () => {
    for (const bad of [
      '.env',
      '.git/config',
      'folder/.secret.txt',
      'project/.hidden/nested/file.txt',
      'project\\.hidden\\file.txt',
      'folder/ .leading-space-dot.txt',
    ]) {
      assert.equal(
        normalizeManifestRelativePath(bad),
        '',
        `Expected ${JSON.stringify(bad)} to be rejected`,
      );
    }
  });
});

describe('canonicalizeVaultPath and canonicalizeVaultPathAsync', () => {
  function createCaseInsensitiveFsMock(
    vaultRoot,
    canonicalRoot,
    canonicalEntries,
    { symlinkPaths = new Set() } = {},
  ) {
    const base = path.resolve(vaultRoot);
    const realBase = path.resolve(canonicalRoot);
    const lowerMap = new Map();
    for (const rel of canonicalEntries) {
      const normalized = rel.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
      lowerMap.set(normalized.toLowerCase(), normalized);
    }
    const lowerSymlinks = new Set(
      Array.from(symlinkPaths).map((rel) =>
        rel
          .replace(/\\/g, '/')
          .replace(/^\/+|\/+$/g, '')
          .toLowerCase(),
      ),
    );
    let realpathCalls = 0;

    function lookup(p) {
      const resolved = path.resolve(p);
      if (resolved === base || resolved === realBase) {
        return { isRoot: true, canonicalRel: '', isSymlink: false };
      }
      const rel = path.relative(base, resolved).replace(/\\/g, '/');
      if (rel.startsWith('..') || path.isAbsolute(rel)) {
        const err = new Error(`ENOENT: ${p}`);
        err.code = 'ENOENT';
        throw err;
      }
      const key = rel.toLowerCase();
      if (lowerSymlinks.has(key)) {
        return { isRoot: false, canonicalRel: rel, isSymlink: true };
      }
      const match = lowerMap.get(key);
      if (!match) {
        const err = new Error(`ENOENT: ${p}`);
        err.code = 'ENOENT';
        throw err;
      }
      return { isRoot: false, canonicalRel: match, isSymlink: false };
    }

    const lstatSync = (p) => {
      const info = lookup(p);
      return { isSymbolicLink: () => info.isSymlink };
    };
    const realpathSyncNative = (p) => {
      realpathCalls += 1;
      const info = lookup(p);
      return info.isRoot ? realBase : path.join(realBase, info.canonicalRel);
    };
    const realpathSync = Object.assign((p) => realpathSyncNative(p), {
      native: realpathSyncNative,
    });
    const realpathNativeCb = (p, cb) => {
      try {
        cb(null, realpathSyncNative(p));
      } catch (err) {
        cb(err);
      }
    };
    const realpath = Object.assign((p, cb) => realpathNativeCb(p, cb), {
      native: realpathNativeCb,
    });

    return {
      fsImpl: {
        lstatSync,
        realpathSync,
        realpath,
        promises: {
          lstat: async (p) => lstatSync(p),
          realpath: async (p) => realpathSyncNative(p),
        },
      },
      getRealpathCalls: () => realpathCalls,
    };
  }

  it('resolves canonical on-disk casing relative to realpath.native(root) on case-insensitive mounts', async () => {
    const vaultRoot = path.resolve('/var/folders/mock/uploads');
    const canonicalRoot = path.resolve('/private/var/folders/mock/uploads');
    const { fsImpl } = createCaseInsensitiveFsMock(vaultRoot, canonicalRoot, [
      'CanaryFile.txt',
      'SecretFolder',
      'SecretFolder/CanaryFile.txt',
    ]);

    const syncFile = canonicalizeVaultPath(
      vaultRoot,
      path.join(vaultRoot, 'canaryfile.txt'),
      { fsImpl },
    );
    assert.equal(syncFile.ok, true);
    assert.equal(syncFile.exists, true);
    assert.equal(syncFile.relFromUploads, 'CanaryFile.txt');
    assert.equal(
      syncFile.canonicalFullPath,
      path.resolve(vaultRoot, 'CanaryFile.txt'),
    );

    const asyncNested = await canonicalizeVaultPathAsync(
      vaultRoot,
      path.join(vaultRoot, 'secretfolder', 'CANARYFILE.TXT'),
      { fsImpl },
    );
    assert.equal(asyncNested.ok, true);
    assert.equal(asyncNested.exists, true);
    assert.equal(asyncNested.relFromUploads, 'SecretFolder/CanaryFile.txt');
    assert.equal(
      asyncNested.canonicalFullPath,
      path.resolve(vaultRoot, 'SecretFolder/CanaryFile.txt'),
    );
  });

  it('rejects symlinks before calling realpath.native', async () => {
    const vaultRoot = path.resolve('/tmp/airbridge-sym-order');
    const { fsImpl, getRealpathCalls } = createCaseInsensitiveFsMock(
      vaultRoot,
      vaultRoot,
      ['SecretFolder'],
      { symlinkPaths: new Set(['SecretFolder/Link.txt', 'SymDir']) },
    );

    const syncRes = canonicalizeVaultPath(
      vaultRoot,
      path.join(vaultRoot, 'secretfolder', 'link.txt'),
      { fsImpl },
    );
    assert.equal(syncRes.ok, false);
    assert.equal(syncRes.symlinkBlocked, true);
    assert.equal(getRealpathCalls(), 0);

    const asyncRes = await canonicalizeVaultPathAsync(
      vaultRoot,
      path.join(vaultRoot, 'symdir', 'nested.txt'),
      { fsImpl },
    );
    assert.equal(asyncRes.ok, false);
    assert.equal(asyncRes.symlinkBlocked, true);
    assert.equal(getRealpathCalls(), 0);
  });

  it('handles ENOENT cleanly and canonicalizes existing parent directories for new uploads', async () => {
    const vaultRoot = path.resolve('/tmp/airbridge-enoent-mock');
    const { fsImpl } = createCaseInsensitiveFsMock(vaultRoot, vaultRoot, [
      'SecretFolder',
    ]);

    const missingInExistingDirSync = canonicalizeVaultPath(
      vaultRoot,
      path.join(vaultRoot, 'secretfolder', 'NewUpload.txt'),
      { fsImpl },
    );
    assert.equal(missingInExistingDirSync.ok, true);
    assert.equal(missingInExistingDirSync.exists, false);
    assert.equal(
      missingInExistingDirSync.relFromUploads,
      'SecretFolder/NewUpload.txt',
    );

    const missingCompletelyAsync = await canonicalizeVaultPathAsync(
      vaultRoot,
      path.join(vaultRoot, 'BrandNewDir', 'File.txt'),
      { fsImpl },
    );
    assert.equal(missingCompletelyAsync.ok, true);
    assert.equal(missingCompletelyAsync.exists, false);
    assert.equal(missingCompletelyAsync.relFromUploads, 'BrandNewDir/File.txt');
  });

  it('rejects outside-vault paths and real filesystem symlinks', async () => {
    const tmpRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-canon-real-'),
    );
    const vaultDir = path.join(tmpRoot, 'vault');
    const outsideDir = path.join(tmpRoot, 'outside');
    fs.mkdirSync(path.join(vaultDir, 'SubDir'), { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(vaultDir, 'SubDir', 'RealFile.txt'), 'ok');
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'secret');

    try {
      const okReal = await canonicalizeVaultPathAsync(
        vaultDir,
        path.join(vaultDir, 'SubDir', 'RealFile.txt'),
      );
      assert.equal(okReal.ok, true);
      assert.equal(okReal.exists, true);
      assert.equal(okReal.relFromUploads, 'SubDir/RealFile.txt');

      const outsideRes = await canonicalizeVaultPathAsync(
        vaultDir,
        path.join(outsideDir, 'secret.txt'),
      );
      assert.equal(outsideRes.ok, false);

      let symlinkCreated = true;
      const linkPath = path.join(vaultDir, 'escape-link');
      try {
        fs.symlinkSync(outsideDir, linkPath, 'dir');
      } catch (err) {
        if (err.code === 'EPERM' || err.code === 'EACCES')
          symlinkCreated = false;
        else throw err;
      }
      if (symlinkCreated) {
        const symSync = canonicalizeVaultPath(
          vaultDir,
          path.join(linkPath, 'secret.txt'),
        );
        assert.equal(symSync.ok, false);
        assert.equal(symSync.symlinkBlocked, true);

        const symAsync = await canonicalizeVaultPathAsync(
          vaultDir,
          path.join(linkPath, 'secret.txt'),
        );
        assert.equal(symAsync.ok, false);
        assert.equal(symAsync.symlinkBlocked, true);
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('reuses realRoot and verifiedDirs across calls and returns stat when includeStat is true', async () => {
    const tmpRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-canon-singlepass-'),
    );
    const vaultDir = path.join(tmpRoot, 'vault');
    const nestedDir = path.join(vaultDir, 'a', 'b', 'c');
    fs.mkdirSync(nestedDir, { recursive: true });
    const files = ['f1.txt', 'f2.txt', 'f3.txt', 'f4.txt'].map((name) => {
      const full = path.join(nestedDir, name);
      fs.writeFileSync(full, `content-${name}`);
      return full;
    });

    try {
      const realRoot = await fs.promises.realpath(vaultDir);
      const verifiedDirs = new Set();
      let lstatCalls = 0;
      let realpathCalls = 0;
      const instrumentedFs = {
        promises: {
          lstat: async (p) => {
            lstatCalls += 1;
            return fs.promises.lstat(p);
          },
          realpath: async (p) => {
            realpathCalls += 1;
            return fs.promises.realpath(p);
          },
        },
      };

      // Concurrent canonicalization of 4 depth-4 files sharing 3 ancestor directories
      const results = await Promise.all(
        files.map((file) =>
          canonicalizeVaultPathAsync(vaultDir, file, {
            fsImpl: instrumentedFs,
            realRoot,
            verifiedDirs,
            includeStat: true,
          }),
        ),
      );

      for (let i = 0; i < results.length; i++) {
        assert.equal(results[i].ok, true);
        assert.equal(results[i].exists, true);
        assert.equal(results[i].realRoot, realRoot);
        assert.equal(results[i].relFromUploads, `a/b/c/f${i + 1}.txt`);
        assert.ok(results[i].stat && results[i].stat.isFile());
      }

      // 3 shared ancestor dirs + 4 leaf files = 7 lstat calls total (never 4 * 4 = 16)
      assert.equal(lstatCalls, 7);
      // realRoot was provided, so only 4 leaf realpath calls (0 root realpath calls)
      assert.equal(realpathCalls, 4);
      assert.equal(verifiedDirs.has(path.join(vaultDir, 'a')), true);
      assert.equal(verifiedDirs.has(path.join(vaultDir, 'a', 'b')), true);
      assert.equal(verifiedDirs.has(path.join(vaultDir, 'a', 'b', 'c')), true);

      // Missing file under verified ancestors returns exists: false and stat: null
      const missingRes = await canonicalizeVaultPathAsync(
        vaultDir,
        path.join(nestedDir, 'does-not-exist.txt'),
        { fsImpl: instrumentedFs, realRoot, verifiedDirs, includeStat: true },
      );
      assert.equal(missingRes.ok, true);
      assert.equal(missingRes.exists, false);
      assert.equal(missingRes.stat, null);
      assert.equal(missingRes.relFromUploads, 'a/b/c/does-not-exist.txt');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('validateFilenameSegment', () => {
  it('accepts valid filenames including interior dots, spaces, unicode, and 255-character names', () => {
    const validNames = [
      'report.pdf',
      'archive.tar.gz',
      'Q4 Roadmap (final).docx',
      'resume_2026-v2.txt',
      '日本語ファイル.png',
      'console.log',
      'aux_file.txt',
      'a'.repeat(255),
    ];
    for (const name of validNames) {
      const res = validateFilenameSegment(name);
      assert.deepEqual(
        res,
        { ok: true, name },
        `Expected ${JSON.stringify(name)} to be valid`,
      );
    }
  });

  it('trims surrounding whitespace only when trim option is enabled', () => {
    const untrimmedTrailingSpace = validateFilenameSegment('report.txt ');
    assert.equal(untrimmedTrailingSpace.ok, false);

    const trimmed = validateFilenameSegment('  report.txt  ', { trim: true });
    assert.deepEqual(trimmed, { ok: true, name: 'report.txt' });

    const trimmedTrailingDot = validateFilenameSegment('  report.txt.  ', {
      trim: true,
    });
    assert.equal(trimmedTrailingDot.ok, false);
  });

  it('rejects non-string, empty, and whitespace-only inputs', () => {
    for (const bad of [null, undefined, 123, {}, [], '', '   ', '\t\n']) {
      const res = validateFilenameSegment(bad);
      assert.equal(
        res.ok,
        false,
        `Expected ${JSON.stringify(bad)} to be rejected`,
      );
      assert.equal(typeof res.error, 'string');
    }
  });

  it('rejects segments longer than 255 characters', () => {
    const res = validateFilenameSegment('a'.repeat(256));
    assert.equal(res.ok, false);
  });

  it('rejects path separators by default and honors rejectPathSeparators: false', () => {
    for (const bad of ['sub/file.txt', 'sub\\file.txt', 'bad\0file.txt']) {
      const res = validateFilenameSegment(bad);
      assert.equal(
        res.ok,
        false,
        `Expected ${JSON.stringify(bad)} to be rejected`,
      );
    }

    const allowedSlash = validateFilenameSegment('sub/file.txt', {
      rejectPathSeparators: false,
    });
    assert.deepEqual(allowedSlash, { ok: true, name: 'sub/file.txt' });

    // NUL is still rejected by ASCII control-character validation even when path separators are allowed
    const stillRejectsNul = validateFilenameSegment('bad\0file.txt', {
      rejectPathSeparators: false,
    });
    assert.equal(stillRejectsNul.ok, false);
  });

  it('rejects ASCII control characters', () => {
    for (const bad of [
      'bad\x00.txt',
      'bad\x07.txt',
      'bad\n.txt',
      'bad\r.txt',
      'bad\x1f.txt',
      'bad\x7f.txt',
    ]) {
      const res = validateFilenameSegment(bad);
      assert.equal(
        res.ok,
        false,
        `Expected ${JSON.stringify(bad)} to be rejected`,
      );
    }
  });

  it('rejects dot-prefixed names including . and ..', () => {
    for (const bad of ['.', '..', '.env', '.gitignore', ' .secret']) {
      const res = validateFilenameSegment(bad);
      assert.equal(
        res.ok,
        false,
        `Expected ${JSON.stringify(bad)} to be rejected`,
      );
    }
  });

  it('rejects trailing dots and spaces', () => {
    for (const bad of ['file.', 'file.txt.', 'file ', 'file. ']) {
      const res = validateFilenameSegment(bad);
      assert.equal(
        res.ok,
        false,
        `Expected ${JSON.stringify(bad)} to be rejected`,
      );
    }
  });

  it('rejects Windows reserved device names case-insensitively with or without extensions', () => {
    for (const bad of [
      'CON',
      'con',
      'prn.txt',
      'AUX.log',
      'nul',
      'COM1',
      'com9.pdf',
      'LPT1',
      'lpt9.tar.gz',
    ]) {
      const res = validateFilenameSegment(bad);
      assert.equal(
        res.ok,
        false,
        `Expected ${JSON.stringify(bad)} to be rejected`,
      );
    }
  });
});
