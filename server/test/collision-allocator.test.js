const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-collision-allocator-'),
);
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

const {
  createDirectoryNameAllocator,
  findAvailableSuffixedNameAsync,
  placeParallelFileWithPolicy,
} = require('../lib/collisionPolicy');
const { app, stateStore, UPLOADS_DIR } = require('../index');

after(async () => {
  try {
    await stateStore?.writeQueue;
  } catch {}
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

describe('createDirectoryNameAllocator and shared collision policy', () => {
  it('caches a single readdir per directory across concurrent allocations and reserves names in memory', async () => {
    const rootDir = path.join(TEST_ROOT_DIR, 'alloc-single-readdir');
    const subDir = path.join(rootDir, 'docs');
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(subDir, 'report.pdf'), 'v1');
    fs.writeFileSync(path.join(subDir, 'report (2).pdf'), 'v2');

    let readdirCount = 0;
    const origReaddir = fs.promises.readdir;
    fs.promises.readdir = async function spyReaddir(target, ...args) {
      if (path.resolve(String(target)) === path.resolve(subDir)) {
        readdirCount += 1;
      }
      return origReaddir.call(this, target, ...args);
    };

    try {
      const allocator = createDirectoryNameAllocator({ uploadsRoot: rootDir });

      // Reserve an upcoming candidate before snapshot loads to verify pre-load reservation tracking
      allocator.reserve(subDir, 'report (4).pdf');

      const results = await Promise.all([
        allocator.allocateCandidate(subDir, 'report.pdf'),
        allocator.allocateCandidate(subDir, 'report.pdf'),
        allocator.allocateCandidate(subDir, 'report.pdf'),
      ]);

      assert.deepEqual(
        results.map((r) => r.fileName),
        ['report (3).pdf', 'report (5).pdf', 'report (6).pdf'],
      );
      assert.equal(readdirCount, 1);
    } finally {
      fs.promises.readdir = origReaddir;
    }
  });

  it('rejects symlink candidates with HTTP 403 when rejectSymlinkCandidates is enabled and enforces case-insensitive matching', async () => {
    const rootDir = path.join(TEST_ROOT_DIR, 'alloc-symlink-case');
    const outsideDir = path.join(TEST_ROOT_DIR, 'alloc-outside');
    fs.mkdirSync(rootDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const outsideFile = path.join(outsideDir, 'secret.txt');
    fs.writeFileSync(outsideFile, 'do-not-modify');
    fs.writeFileSync(path.join(rootDir, 'Note.TXT'), 'v1');
    fs.symlinkSync(outsideFile, path.join(rootDir, 'Note (2).TXT'));

    const allocator = createDirectoryNameAllocator({
      uploadsRoot: rootDir,
      caseInsensitive: true,
    });

    await assert.rejects(
      () =>
        allocator.allocateCandidate(rootDir, 'note.txt', {
          rejectSymlinkCandidates: true,
        }),
      (err) => err && err.httpStatus === 403 && err.status === 403,
    );

    // Without rejectSymlinkCandidates, skips the occupied symlink name and allocates (3)
    const next = await allocator.allocateCandidate(rootDir, 'note.txt', {
      rejectSymlinkCandidates: false,
    });
    assert.equal(next.fileName, 'note (3).txt');
  });

  it('falls back to a random hex suffix after 1,000 occupied candidates', async () => {
    const rootDir = path.join(TEST_ROOT_DIR, 'alloc-hex-fallback');
    fs.mkdirSync(rootDir, { recursive: true });

    const fakeEntries = Array.from({ length: 1001 }, (_, i) => ({
      name: i === 0 ? 'item.txt' : `item (${i + 1}).txt`,
      isSymbolicLink: () => false,
    }));

    const origReaddir = fs.promises.readdir;
    fs.promises.readdir = async function fakeReaddir(target, ...args) {
      if (path.resolve(String(target)) === path.resolve(rootDir)) {
        return fakeEntries;
      }
      return origReaddir.call(this, target, ...args);
    };

    try {
      const allocator = createDirectoryNameAllocator({ uploadsRoot: rootDir });
      const res = await allocator.allocateCandidate(rootDir, 'item.txt');
      assert.equal(res.suffixed, true);
      assert.match(res.fileName, /^item \([0-9a-f]{8}\)\.txt$/);
    } finally {
      fs.promises.readdir = origReaddir;
    }
  });

  it('retries atomically on EEXIST race in placeParallelFileWithPolicy without overwriting the racing file', async () => {
    const rootDir = path.join(TEST_ROOT_DIR, 'parallel-eexist-race');
    const targetDir = path.join(rootDir, 'folder');
    fs.mkdirSync(targetDir, { recursive: true });

    fs.writeFileSync(path.join(targetDir, 'photo.jpg'), 'v1');
    fs.writeFileSync(path.join(targetDir, 'photo (2).jpg'), 'v2');
    const partPath = path.join(rootDir, 'incoming.part');
    fs.writeFileSync(partPath, 'v4-winner');

    let readdirCalls = 0;
    let simulatedRace = false;
    const origReaddir = fs.promises.readdir;
    const origLink = fs.promises.link;

    fs.promises.readdir = async function spyReaddir(target, ...args) {
      if (path.resolve(String(target)) === path.resolve(targetDir)) {
        readdirCalls += 1;
      }
      return origReaddir.call(this, target, ...args);
    };
    fs.promises.link = async function racingLink(existingPath, newPath) {
      if (
        !simulatedRace &&
        path.basename(String(newPath)) === 'photo (3).jpg'
      ) {
        simulatedRace = true;
        fs.writeFileSync(newPath, 'concurrent-other-request');
        const err = new Error('file exists');
        err.code = 'EEXIST';
        throw err;
      }
      return origLink.call(this, existingPath, newPath);
    };

    try {
      const placement = await placeParallelFileWithPolicy({
        uploadsRoot: rootDir,
        partPath,
        targetDir,
        baseName: 'photo.jpg',
        finalDest: path.join(targetDir, 'photo.jpg'),
        policy: 'auto_suffix',
      });

      assert.equal(
        placement.finalDest,
        path.resolve(targetDir, 'photo (4).jpg'),
      );
      assert.equal(placement.suffixed, true);
      assert.equal(placement.skipped, false);
      assert.equal(readdirCalls, 1);
      assert.equal(
        fs.readFileSync(path.join(targetDir, 'photo (3).jpg'), 'utf8'),
        'concurrent-other-request',
      );
      assert.equal(
        fs.readFileSync(path.join(targetDir, 'photo (4).jpg'), 'utf8'),
        'v4-winner',
      );
    } finally {
      fs.promises.readdir = origReaddir;
      fs.promises.link = origLink;
    }
  });

  it('reuses a single request-scoped directory snapshot across multi-file /api/upload requests targeting one folder', async () => {
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const prevPolicy = stateStore.getState().roomSettings.collisionPolicy;
    const folderDir = path.join(UPLOADS_DIR, 'shared-batch');
    fs.mkdirSync(folderDir, { recursive: true });
    fs.writeFileSync(path.join(folderDir, 'dup.txt'), 'existing-1');
    fs.writeFileSync(path.join(folderDir, 'dup (2).txt'), 'existing-2');

    let folderReaddirCalls = 0;
    const origReaddir = fs.promises.readdir;
    fs.promises.readdir = async function spyReaddir(target, ...args) {
      if (path.resolve(String(target)) === path.resolve(folderDir)) {
        folderReaddirCalls += 1;
      }
      return origReaddir.call(this, target, ...args);
    };

    try {
      stateStore.getState().roomSettings.collisionPolicy = 'auto_suffix';
      const form = new FormData();
      const paths = [];
      for (let i = 0; i < 6; i++) {
        paths.push('shared-batch/dup.txt');
      }
      form.append('paths', JSON.stringify(paths));
      for (let i = 0; i < 6; i++) {
        form.append('files', new Blob([`payload-${i}`]), 'dup.txt');
      }

      const res = await fetch(`${baseUrl}/api/upload`, {
        method: 'POST',
        body: form,
      });
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.success, true);
      assert.deepEqual(data.files.map((f) => f.name).sort(), [
        'dup (3).txt',
        'dup (4).txt',
        'dup (5).txt',
        'dup (6).txt',
        'dup (7).txt',
        'dup (8).txt',
      ]);
      assert.equal(
        folderReaddirCalls,
        1,
        `Expected 1 readdir on shared-batch for the entire multi-file upload, got ${folderReaddirCalls}`,
      );
    } finally {
      fs.promises.readdir = origReaddir;
      stateStore.getState().roomSettings.collisionPolicy = prevPolicy;
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('reuses passed allocator in findAvailableSuffixedNameAsync without calling fs.promises.access', async () => {
    const rootDir = path.join(TEST_ROOT_DIR, 'find-avail-alloc');
    fs.mkdirSync(rootDir, { recursive: true });
    fs.writeFileSync(path.join(rootDir, 'a.txt'), 'v1');

    let accessCalls = 0;
    const origAccess = fs.promises.access;
    fs.promises.access = async function spyAccess(...args) {
      accessCalls += 1;
      return origAccess.apply(this, args);
    };

    try {
      const allocator = createDirectoryNameAllocator({ uploadsRoot: rootDir });
      const first = await findAvailableSuffixedNameAsync(
        rootDir,
        rootDir,
        'a.txt',
        allocator,
      );
      const second = await findAvailableSuffixedNameAsync(
        rootDir,
        rootDir,
        'b.txt',
        allocator,
      );
      const third = await findAvailableSuffixedNameAsync(
        rootDir,
        rootDir,
        'b.txt',
        allocator,
      );

      assert.equal(first.fileName, 'a (2).txt');
      assert.equal(first.suffixed, true);
      assert.equal(second.fileName, 'b.txt');
      assert.equal(second.suffixed, false);
      assert.equal(third.fileName, 'b (2).txt');
      assert.equal(third.suffixed, true);
      assert.equal(accessCalls, 0);
    } finally {
      fs.promises.access = origAccess;
    }
  });
});
