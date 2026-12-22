const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const express = require('express');

const { createUploadPreflightManager } = require('../lib/uploadPreflight');
const { resolveVaultRealRootAsync } = require('../lib/uploadPaths');
const {
  resolveVaultRealRootAsync: vaultResolveVaultRealRootAsync,
} = require('../security/vaultPaths');
const { createFilesRouter } = require('../routes/files');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-canon-cache-'),
);

after(() => {
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

function createFsSpy() {
  const counts = {
    lstat: 0,
    access: 0,
    realpathRootCalls: new Map(),
    realpathTotal: 0,
  };
  const origLstat = fs.promises.lstat;
  const origAccess = fs.promises.access;
  const origRealpathPromises = fs.promises.realpath;
  const origRealpathNative = fs.realpath.native;

  const trackRealpath = (targetPath) => {
    counts.realpathTotal++;
    const resolved = path.resolve(String(targetPath));
    counts.realpathRootCalls.set(
      resolved,
      (counts.realpathRootCalls.get(resolved) || 0) + 1,
    );
  };

  fs.promises.lstat = function (...args) {
    counts.lstat++;
    return origLstat.apply(this, args);
  };
  fs.promises.access = function (...args) {
    counts.access++;
    return origAccess.apply(this, args);
  };
  fs.promises.realpath = function (targetPath, ...rest) {
    trackRealpath(targetPath);
    return origRealpathPromises.call(this, targetPath, ...rest);
  };
  if (typeof origRealpathNative === 'function') {
    fs.realpath.native = function (targetPath, ...rest) {
      trackRealpath(targetPath);
      return origRealpathNative.call(this, targetPath, ...rest);
    };
  }

  return {
    counts,
    reset() {
      counts.lstat = 0;
      counts.access = 0;
      counts.realpathTotal = 0;
      counts.realpathRootCalls.clear();
    },
    restore() {
      fs.promises.lstat = origLstat;
      fs.promises.access = origAccess;
      fs.promises.realpath = origRealpathPromises;
      fs.realpath.native = origRealpathNative;
    },
  };
}

describe('Upload canonicalization caching and bounded concurrency', () => {
  it('reuses realRoot and verifiedDirs in createPreflightSession, skips fs.promises.access, and preserves order and collision checks', async () => {
    const uploadsRoot = path.join(TEST_ROOT_DIR, 'preflight-root');
    const dirCount = 4;
    const filesPerDir = 15;
    const totalFiles = dirCount * filesPerDir;

    for (let d = 0; d < dirCount; d++) {
      fs.mkdirSync(path.join(uploadsRoot, 'nested', 'deep', `dir_${d}`), {
        recursive: true,
      });
    }
    // Seed one existing colliding file
    fs.writeFileSync(
      path.join(uploadsRoot, 'nested', 'deep', 'dir_1', 'item_5.txt'),
      'existing',
    );

    const manifest = [];
    for (let i = 0; i < totalFiles; i++) {
      const d = i % dirCount;
      manifest.push({
        relativePath: `nested/deep/dir_${d}/item_${i}.txt`,
        size: 100 + i,
      });
    }
    // Add a case-insensitive duplicate of the first entry at the end
    manifest.push({
      relativePath: 'nested/deep/dir_0/ITEM_0.txt',
      size: 50,
    });

    const manager = createUploadPreflightManager();
    const spy = createFsSpy();
    try {
      const result = await manager.createPreflightSession({
        files: manifest,
        destinationDir: uploadsRoot,
      });

      assert.equal(result.ok, true);
      assert.equal(result.status, 'pending');
      assert.equal(result.collisionCount, 2);
      assert.equal(result.files.length, manifest.length);

      // Verify manifest ordering and exact collision flags
      for (let i = 0; i < manifest.length; i++) {
        assert.equal(result.files[i].relativePath, manifest[i].relativePath);
      }
      assert.equal(result.files[5].hasCollision, true);
      assert.equal(result.files[manifest.length - 1].hasCollision, true);
      assert.equal(result.files[0].hasCollision, false);

      // Zero fs.promises.access calls
      assert.equal(spy.counts.access, 0);

      // Root realpath resolved exactly once
      const rootCalls =
        spy.counts.realpathRootCalls.get(path.resolve(uploadsRoot)) || 0;
      assert.equal(rootCalls, 1);

      // Unique directories: 'nested', 'nested/deep', plus 4 leaf dirs = 6 unique dirs
      // Bounded lstat: each file + at most 1 per unique directory (no repeated ancestor walks)
      const uniqueDirs = 2 + dirCount;
      assert.equal(spy.counts.lstat, manifest.length + uniqueDirs);
    } finally {
      spy.restore();
      manager.dispose();
    }
  });

  it('validates manifest synchronously before async canonicalization, handles missing root, and keeps verifiedDirs request-scoped', async () => {
    const uploadsRoot = path.join(TEST_ROOT_DIR, 'preflight-scope-root');
    const outsideDir = path.join(TEST_ROOT_DIR, 'outside-target');
    const dirA = path.join(uploadsRoot, 'folderA');
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const manager = createUploadPreflightManager();
    const spy = createFsSpy();
    try {
      // Invalid entry later in manifest fails synchronously with zero FS syscalls
      const badRes = await manager.createPreflightSession({
        files: [
          { relativePath: 'folderA/ok.txt', size: 10 },
          { relativePath: '.hidden/secret.txt', size: 10 },
        ],
        destinationDir: uploadsRoot,
      });
      assert.equal(badRes.ok, false);
      assert.equal(badRes.status, 400);
      assert.match(badRes.error, /Invalid or hidden file path/);
      assert.equal(spy.counts.lstat, 0);
      assert.equal(spy.counts.realpathTotal, 0);
      assert.equal(spy.counts.access, 0);

      // Missing destinationDir falls back to realRoot = null cleanly
      const missingRoot = path.join(TEST_ROOT_DIR, 'nonexistent-root');
      const missingRes = await manager.createPreflightSession({
        files: [{ relativePath: 'sub/a.txt', size: 5 }],
        destinationDir: missingRoot,
      });
      assert.equal(missingRes.ok, true);
      assert.equal(missingRes.status, 'approved');
      assert.equal(missingRes.collisionCount, 0);

      // First request verifies folderA as a normal directory
      const firstRes = await manager.createPreflightSession({
        files: [{ relativePath: 'folderA/file1.txt', size: 5 }],
        destinationDir: uploadsRoot,
      });
      assert.equal(firstRes.ok, true);

      // Replace folderA with a symlink before the second request: must NOT reuse stale verifiedDirs
      fs.rmSync(dirA, { recursive: true, force: true });
      fs.symlinkSync(outsideDir, dirA);

      const secondRes = await manager.createPreflightSession({
        files: [{ relativePath: 'folderA/file1.txt', size: 5 }],
        destinationDir: uploadsRoot,
      });
      assert.equal(secondRes.ok, false);
      assert.equal(secondRes.status, 403);
      assert.equal(
        secondRes.error,
        'Access denied: symbolic links are not allowed',
      );
    } finally {
      spy.restore();
      manager.dispose();
    }
  });

  it('reuses per-root realRoot and verifiedDirs in POST /api/upload and preserves ordering, skipped cleanup, and targeted side effects', async () => {
    const defaultRoot = path.join(TEST_ROOT_DIR, 'upload-default-root');
    const overrideRoot = path.join(TEST_ROOT_DIR, 'upload-override-root');
    const chunksDir = path.join(TEST_ROOT_DIR, 'upload-chunks');
    fs.mkdirSync(path.join(defaultRoot, 'alpha', 'beta', 'dir_0'), {
      recursive: true,
    });
    fs.mkdirSync(path.join(defaultRoot, 'alpha', 'beta', 'dir_1'), {
      recursive: true,
    });
    fs.mkdirSync(path.join(overrideRoot, 'custom', 'sub'), { recursive: true });
    fs.mkdirSync(chunksDir, { recursive: true });

    const reqFiles = [];
    const perReqMeta = new Map();
    const expectedOrder = [];

    // 10 files in defaultRoot across 2 dirs
    for (let i = 0; i < 10; i++) {
      const dirName = `dir_${i % 2}`;
      const rel = `alpha/beta/${dirName}/def_${i}.txt`;
      const fullPath = path.join(defaultRoot, rel);
      fs.writeFileSync(fullPath, `def-${i}`);
      reqFiles.push({
        path: fullPath,
        filename: `def_${i}.txt`,
        originalname: `def_${i}.txt`,
        size: 5,
        mimetype: 'text/plain',
      });
      expectedOrder.push(rel);
    }

    // 1 skipped file stored in chunksDir (should be unlinked and placed in skippedFiles)
    const skippedTempPath = path.join(chunksDir, 'skipped_temp.tmp');
    fs.writeFileSync(skippedTempPath, 'temp');
    reqFiles.push({
      path: skippedTempPath,
      filename: 'skipped_temp.tmp',
      originalname: 'already.txt',
      size: 4,
      mimetype: 'text/plain',
    });
    perReqMeta.set('skipped_temp.tmp', {
      skipped: true,
      existingRelPath: 'alpha/beta/dir_0/already.txt',
      existingFileName: 'already.txt',
    });

    // 6 files in overrideRoot
    for (let i = 0; i < 6; i++) {
      const rel = `custom/sub/ovr_${i}.txt`;
      const fullPath = path.join(overrideRoot, rel);
      fs.writeFileSync(fullPath, `ovr-${i}`);
      reqFiles.push({
        path: fullPath,
        filename: `ovr_${i}.txt`,
        originalname: `ovr_${i}.txt`,
        size: 5,
        mimetype: 'text/plain',
      });
      perReqMeta.set(path.resolve(fullPath), {
        uploadsRoot: overrideRoot,
        policy: 'overwrite',
      });
      expectedOrder.push(rel);
    }

    const uploadCollisionMeta = new WeakMap();
    const targetedCalls = [];
    const app = express();
    app.use(express.json());

    const stubUpload = {
      array: () => (req, _res, next) => {
        req.files = reqFiles;
        req.body = {
          sender: 'RegressionPeer',
          recipients: JSON.stringify(['peer-1']),
        };
        uploadCollisionMeta.set(req, perReqMeta);
        next();
      },
      single: () => (_req, _res, next) => next(),
    };

    const router = createFilesRouter({
      UPLOADS_DIR: defaultRoot,
      getUploadsDir: () => defaultRoot,
      uploadCollisionMeta,
      CHUNKS_TEMP_DIR: chunksDir,
      upload: stubUpload,
      chunkUpload: { single: () => (_req, _res, next) => next() },
      broadcastFilesUploaded: () => {},
      broadcast: () => {},
      isMac: false,
      isWindows: false,
      stateStore: {
        getState: () => ({ roomSettings: {} }),
        setTargetedFile: (relPath, meta) => {
          targetedCalls.push({ relPath, recipientIds: meta.recipientIds });
        },
        save: () => {},
      },
    });
    app.use('/api', router);

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    const spy = createFsSpy();
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/upload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.success, true);

      // Exact ordering preserved for uploadedFiles and skippedFiles
      assert.deepEqual(
        data.files.map((f) => f.relativePath),
        expectedOrder,
      );
      assert.equal(data.skippedFiles.length, 1);
      assert.equal(
        data.skippedFiles[0].relativePath,
        'alpha/beta/dir_0/already.txt',
      );
      assert.equal(data.skippedFiles[0].skipped, true);

      // Skipped temp file was cleaned up
      let tempExists = true;
      try {
        await fs.promises.lstat(skippedTempPath);
      } catch (err) {
        if (err && err.code === 'ENOENT') tempExists = false;
      }
      assert.equal(tempExists, false);

      // Targeted file side effects applied in exact req.files order
      assert.deepEqual(
        targetedCalls.map((c) => c.relPath),
        expectedOrder,
      );

      // Root realpath called exactly once per unique destination root
      assert.equal(
        spy.counts.realpathRootCalls.get(path.resolve(defaultRoot)) || 0,
        1,
      );
      assert.equal(
        spy.counts.realpathRootCalls.get(path.resolve(overrideRoot)) || 0,
        1,
      );

      // Bounded lstat: 16 uploaded files + 4 unique dirs in defaultRoot + 2 unique dirs in overrideRoot = 22
      // (+1 lstat above for tempExists check)
      const uniqueDirsTotal = 4 + 2;
      assert.equal(
        spy.counts.lstat,
        expectedOrder.length + uniqueDirsTotal + 1,
      );
    } finally {
      spy.restore();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('resolveVaultRealRootAsync', () => {
  it('re-exports the shared helper from vaultPaths through uploadPaths', () => {
    assert.strictEqual(
      resolveVaultRealRootAsync,
      vaultResolveVaultRealRootAsync,
    );
  });

  it('resolves existing root directories to their canonical real path', async () => {
    const existingRoot = path.join(TEST_ROOT_DIR, 'existing-real-root');
    fs.mkdirSync(existingRoot, { recursive: true });
    const expected = fs.realpathSync.native
      ? fs.realpathSync.native(existingRoot)
      : fs.realpathSync(existingRoot);

    const resolved = await resolveVaultRealRootAsync(existingRoot);
    assert.equal(resolved, expected);
  });

  it('returns null for ENOENT and ENOTDIR errors', async () => {
    const missingRoot = path.join(TEST_ROOT_DIR, 'missing-real-root');
    assert.equal(await resolveVaultRealRootAsync(missingRoot), null);

    const regularFile = path.join(TEST_ROOT_DIR, 'not-a-dir.txt');
    fs.writeFileSync(regularFile, 'file');
    assert.equal(
      await resolveVaultRealRootAsync(path.join(regularFile, 'child')),
      null,
    );

    for (const code of ['ENOENT', 'ENOTDIR']) {
      const err = Object.assign(new Error(`simulated ${code}`), { code });
      const fakeFs = {
        promises: {
          realpath: async () => {
            throw err;
          },
        },
      };
      assert.equal(
        await resolveVaultRealRootAsync('/simulated/root', fakeFs),
        null,
      );
    }
  });

  it('rejects for non-missing errors such as EACCES and ELOOP', async () => {
    for (const code of ['EACCES', 'ELOOP']) {
      const err = Object.assign(new Error(`simulated ${code}`), { code });
      const fakeFs = {
        promises: {
          realpath: async () => {
            throw err;
          },
        },
      };
      await assert.rejects(
        () => resolveVaultRealRootAsync('/simulated/root', fakeFs),
        (caught) => caught === err && caught.code === code,
      );
    }
  });
});
