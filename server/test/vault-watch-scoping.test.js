const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const multer = require('multer');
const { createFilesRouter } = require('../routes/files');

const TEST_ROOT_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-vault-watch-test-'),
);
const UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
const CHUNKS_TEMP_DIR = path.join(TEST_ROOT_DIR, 'chunks');
fs.mkdirSync(UPLOADS_DIR, { recursive: true });
fs.mkdirSync(CHUNKS_TEMP_DIR, { recursive: true });

after(() => {
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

function createHarness(overrides = {}) {
  let watchCallback = null;
  let activeUploadsDir = overrides.uploadsDir || UPLOADS_DIR;
  let onChangeHandler = null;
  const broadcasts = [];
  const upload = multer({ dest: CHUNKS_TEMP_DIR });

  const router = createFilesRouter({
    UPLOADS_DIR: activeUploadsDir,
    getUploadsDir: () => activeUploadsDir,
    storageManager: {
      onChange: (cb) => {
        onChangeHandler = cb;
      },
    },
    CHUNKS_TEMP_DIR,
    upload,
    chunkUpload: upload,
    broadcastFilesUploaded: () => {},
    broadcast: (msg) => broadcasts.push(msg),
    isMac: false,
    isWindows: false,
    stateStore: {
      getState: () => ({ roomSettings: { allowUploads: true } }),
      save: () => {},
    },
    vaultWatchDebounceMs: 40,
    watchVault: (_dir, _opts, cb) => {
      watchCallback = cb;
      return { close() {}, unref() {} };
    },
    ...overrides,
  });

  const app = express();
  app.use(express.json());
  app.use('/api', router);

  const server = http.createServer(app);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${port}`,
        broadcasts,
        emitWatch: (eventType, filename) => {
          assert.ok(watchCallback, 'watchVault callback should be registered');
          watchCallback(eventType, filename);
        },
        switchVaultDir: (nextDir) => {
          activeUploadsDir = nextDir;
          if (typeof onChangeHandler === 'function') {
            onChangeHandler(nextDir);
          }
        },
      });
    });
  });
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('Vault fs.watch scoped vault_changed broadcasts', () => {
  it('batches multiple folder changes within the debounce window and evicts only affected dirStatsCache entries', async () => {
    const folderA = path.join(UPLOADS_DIR, 'folder_a');
    const folderB = path.join(UPLOADS_DIR, 'folder_b');
    const folderC = path.join(UPLOADS_DIR, 'folder_c');
    fs.mkdirSync(folderA, { recursive: true });
    fs.mkdirSync(folderB, { recursive: true });
    fs.mkdirSync(folderC, { recursive: true });
    fs.writeFileSync(path.join(folderA, 'a1.txt'), 'a1');
    fs.writeFileSync(path.join(folderB, 'b1.txt'), 'b1');
    fs.writeFileSync(path.join(folderC, 'c1.txt'), 'c1');

    const { server, baseUrl, broadcasts, emitWatch } = await createHarness();
    const originalReaddir = fs.promises.readdir;

    try {
      // Warm dirStatsCache
      const warmRes = await fetch(`${baseUrl}/api/files`);
      assert.equal(warmRes.status, 200);

      // Modify folder_a and folder_b on disk and emit watcher events within one debounce window
      fs.writeFileSync(path.join(folderA, 'a2.txt'), 'a2');
      fs.writeFileSync(path.join(folderB, 'b2.txt'), 'b2');
      emitWatch('change', 'folder_a/a2.txt');
      emitWatch('change', 'folder_b\\sub\\b2.txt');
      // Ignored temp/dot files should not pollute affectedFolders
      emitWatch('change', 'folder_c/.DS_Store');
      emitWatch('change', 'folder_c/temp.part');

      await wait(80);

      assert.equal(broadcasts.length, 1);
      assert.equal(broadcasts[0].type, 'vault_changed');
      assert.equal(broadcasts[0].fullRefresh, false);
      assert.deepEqual([...broadcasts[0].affectedFolders].sort(), [
        'folder_a',
        'folder_b',
      ]);

      // Verify only folder_a and folder_b are re-scanned, while folder_c stays cached
      const readdirCalls = [];
      fs.promises.readdir = async function instrumentedReaddir(
        targetPath,
        ...args
      ) {
        readdirCalls.push(path.resolve(String(targetPath)));
        return originalReaddir.call(this, targetPath, ...args);
      };

      const res = await fetch(`${baseUrl}/api/files`);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.files.find((f) => f.name === 'folder_a')?.fileCount, 2);
      assert.equal(body.files.find((f) => f.name === 'folder_b')?.fileCount, 2);
      assert.equal(body.files.find((f) => f.name === 'folder_c')?.fileCount, 1);

      assert.equal(
        readdirCalls.filter((p) => p === path.resolve(folderA)).length,
        1,
      );
      assert.equal(
        readdirCalls.filter((p) => p === path.resolve(folderB)).length,
        1,
      );
      assert.equal(
        readdirCalls.filter((p) => p === path.resolve(folderC)).length,
        0,
      );
    } finally {
      fs.promises.readdir = originalReaddir;
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('broadcasts empty affectedFolders with fullRefresh: false for root-level loose files', async () => {
    const { server, broadcasts, emitWatch } = await createHarness();
    try {
      fs.writeFileSync(path.join(UPLOADS_DIR, 'loose.txt'), 'hello');
      emitWatch('rename', 'loose.txt');
      await wait(80);

      assert.equal(broadcasts.length, 1);
      assert.deepEqual(broadcasts[0], {
        type: 'vault_changed',
        affectedFolders: [],
        fullRefresh: false,
      });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('sets fullRefresh: true and clears all dirStatsCache when fs.watch emits a missing or empty filename', async () => {
    const folderD = path.join(UPLOADS_DIR, 'folder_d');
    fs.mkdirSync(folderD, { recursive: true });
    fs.writeFileSync(path.join(folderD, 'd1.txt'), 'd1');

    const { server, baseUrl, broadcasts, emitWatch } = await createHarness();
    const originalReaddir = fs.promises.readdir;

    try {
      await fetch(`${baseUrl}/api/files`);

      emitWatch('change', null);
      await wait(80);

      assert.equal(broadcasts.length, 1);
      assert.equal(broadcasts[0].type, 'vault_changed');
      assert.equal(broadcasts[0].fullRefresh, true);
      assert.deepEqual(broadcasts[0].affectedFolders, []);

      const readdirCalls = [];
      fs.promises.readdir = async function instrumentedReaddir(
        targetPath,
        ...args
      ) {
        readdirCalls.push(path.resolve(String(targetPath)));
        return originalReaddir.call(this, targetPath, ...args);
      };

      await fetch(`${baseUrl}/api/files`);
      assert.ok(
        readdirCalls.includes(path.resolve(folderD)),
        'Expected folder_d cache to be cleared on fullRefresh',
      );
    } finally {
      fs.promises.readdir = originalReaddir;
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('makes zero fs.statSync calls on root file bursts and deduplicates duplicate root events before fs.promises.stat', async () => {
    const { server, broadcasts, emitWatch } = await createHarness();
    const originalStatSync = fs.statSync;
    const originalStat = fs.promises.stat;
    const statSyncCalls = [];
    const asyncStatCalls = [];

    try {
      const file1 = path.join(UPLOADS_DIR, 'burst_1.txt');
      const file2 = path.join(UPLOADS_DIR, 'burst_2.txt');
      fs.writeFileSync(file1, 'one');
      fs.writeFileSync(file2, 'two');

      fs.statSync = function instrumentedStatSync(targetPath, ...args) {
        statSyncCalls.push(path.resolve(String(targetPath)));
        return originalStatSync.call(this, targetPath, ...args);
      };
      fs.promises.stat = async function instrumentedStat(targetPath, ...args) {
        asyncStatCalls.push(path.resolve(String(targetPath)));
        return originalStat.call(this, targetPath, ...args);
      };

      // Emit repeated raw events for the same root files within one debounce window
      for (let i = 0; i < 10; i++) {
        emitWatch('change', 'burst_1.txt');
        emitWatch('rename', 'burst_2.txt');
      }

      await wait(100);

      assert.equal(
        statSyncCalls.length,
        0,
        'Raw watcher callback must not invoke fs.statSync',
      );
      assert.equal(
        asyncStatCalls.filter((p) => p === path.resolve(file1)).length,
        1,
        'Duplicate root events for burst_1.txt should deduplicate to one async stat',
      );
      assert.equal(
        asyncStatCalls.filter((p) => p === path.resolve(file2)).length,
        1,
        'Duplicate root events for burst_2.txt should deduplicate to one async stat',
      );
      assert.equal(broadcasts.length, 1);
      assert.deepEqual(broadcasts[0], {
        type: 'vault_changed',
        affectedFolders: [],
        fullRefresh: false,
      });
    } finally {
      fs.statSync = originalStatSync;
      fs.promises.stat = originalStat;
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('skips all stat calls and broadcasts during HTTP-suppressed bursts', async () => {
    const { server, baseUrl, broadcasts, emitWatch } = await createHarness();
    const originalStatSync = fs.statSync;
    const originalStat = fs.promises.stat;
    const statSyncCalls = [];
    const asyncStatCalls = [];

    try {
      const targetFile = path.join(UPLOADS_DIR, 'http_deleted.txt');
      const burstFile = path.join(UPLOADS_DIR, 'suppressed_burst.txt');
      fs.writeFileSync(targetFile, 'bye');
      fs.writeFileSync(burstFile, 'stay');

      // Perform an HTTP mutation to set lastHttpMutationAt
      const delRes = await fetch(`${baseUrl}/api/files/http_deleted.txt`, {
        method: 'DELETE',
      });
      assert.equal(delRes.status, 200);
      broadcasts.length = 0;

      fs.statSync = function instrumentedStatSync(targetPath, ...args) {
        statSyncCalls.push(path.resolve(String(targetPath)));
        return originalStatSync.call(this, targetPath, ...args);
      };
      fs.promises.stat = async function instrumentedStat(targetPath, ...args) {
        asyncStatCalls.push(path.resolve(String(targetPath)));
        return originalStat.call(this, targetPath, ...args);
      };

      emitWatch('rename', 'suppressed_burst.txt');
      emitWatch('change', 'suppressed_burst.txt');

      await wait(100);

      assert.equal(statSyncCalls.length, 0);
      assert.equal(
        asyncStatCalls.length,
        0,
        'HTTP-suppressed watcher burst must make zero fs.promises.stat calls',
      );
      assert.equal(
        broadcasts.filter((b) => b.type === 'vault_changed').length,
        0,
      );
    } finally {
      fs.statSync = originalStatSync;
      fs.promises.stat = originalStat;
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('populates affectedFolders for new uncached root directories and ignores vanished ENOENT entries', async () => {
    const { server, broadcasts, emitWatch } = await createHarness();
    const originalStatSync = fs.statSync;
    const statSyncCalls = [];

    try {
      const newDir = path.join(UPLOADS_DIR, 'fresh_root_dir');
      fs.mkdirSync(newDir, { recursive: true });
      fs.writeFileSync(path.join(newDir, 'item.txt'), 'data');

      fs.statSync = function instrumentedStatSync(targetPath, ...args) {
        statSyncCalls.push(path.resolve(String(targetPath)));
        return originalStatSync.call(this, targetPath, ...args);
      };

      emitWatch('rename', 'fresh_root_dir');
      emitWatch('rename', 'vanished_before_debounce.txt');

      await wait(100);

      assert.equal(statSyncCalls.length, 0);
      assert.equal(broadcasts.length, 1);
      assert.deepEqual(broadcasts[0], {
        type: 'vault_changed',
        affectedFolders: ['fresh_root_dir'],
        fullRefresh: false,
      });
    } finally {
      fs.statSync = originalStatSync;
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('aborts stale async refresh if the watcher restarts while fs.promises.stat is in flight', async () => {
    const altDir = path.join(TEST_ROOT_DIR, 'uploads_alt');
    fs.mkdirSync(altDir, { recursive: true });

    const { server, broadcasts, emitWatch, switchVaultDir } =
      await createHarness();
    const originalStat = fs.promises.stat;
    let releaseStat = null;
    const statStarted = new Promise((resolve) => {
      fs.promises.stat = async function delayedStat(targetPath, ...args) {
        resolve();
        await new Promise((r) => {
          releaseStat = r;
        });
        return originalStat.call(this, targetPath, ...args);
      };
    });

    try {
      const inFlightDir = path.join(UPLOADS_DIR, 'inflight_dir');
      fs.mkdirSync(inFlightDir, { recursive: true });

      emitWatch('rename', 'inflight_dir');
      await statStarted;

      // Restart watcher to a new destination while async stat is pending
      switchVaultDir(altDir);
      releaseStat();
      await wait(80);

      assert.equal(
        broadcasts.filter((b) => b.type === 'vault_changed').length,
        0,
        'Stale async refresh must not broadcast after watcher restart',
      );
    } finally {
      if (releaseStat) releaseStat();
      fs.promises.stat = originalStat;
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
