const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_ROOT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'airbridge-cache-sf-test-'));
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(TEST_ROOT_DIR, 'uploads');
process.env.AIRBRIDGE_DATA_DIR = path.join(TEST_ROOT_DIR, 'data');

after(async () => {
  try { await stateStore?.writeQueue; } catch (_) {}
  try { fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true }); } catch (_) {}
});

const { app, stateStore, UPLOADS_DIR } = require('../index');

function createServer() {
  const testServer = http.createServer(app);
  return new Promise((resolve) => {
    testServer.listen(0, '127.0.0.1', () => {
      const port = testServer.address().port;
      resolve({ testServer, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

function populateFolder(folderName, fileCount, contentPrefix = 'data') {
  const folderPath = path.join(UPLOADS_DIR, folderName);
  fs.mkdirSync(folderPath, { recursive: true });
  for (let i = 0; i < fileCount; i++) {
    fs.writeFileSync(path.join(folderPath, `file_${i}.txt`), `${contentPrefix}-${i}`);
  }
  return folderPath;
}

describe('Single-Flight Coalescing & Scoped Folder Cache Invalidation', () => {
  it('coalesces 8 concurrent GET /api/files requests and evicts only the modified folder on delete', async () => {
    const { testServer, baseUrl } = await createServer();
    const originalReaddir = fs.promises.readdir;

    try {
      const folderA = populateFolder('folder_a', 5, 'alpha');
      const folderB = populateFolder('folder_b', 5, 'beta');
      const folderC = populateFolder('folder_c', 5, 'gamma');

      // Warm caches with an initial listing
      const warmRes = await fetch(`${baseUrl}/api/files`);
      assert.equal(warmRes.status, 200);
      const warmData = await warmRes.json();
      assert.equal(warmData.files.find((f) => f.name === 'folder_a')?.fileCount, 5);
      assert.equal(warmData.files.find((f) => f.name === 'folder_b')?.fileCount, 5);
      assert.equal(warmData.files.find((f) => f.name === 'folder_c')?.fileCount, 5);

      // Delete one file inside folder_a via API
      const delRes = await fetch(`${baseUrl}/api/files/delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: 'folder_a/file_0.txt' }),
      });
      assert.equal(delRes.status, 200);

      // Instrument fs.promises.readdir with a slight delay so all 8 requests overlap in-flight
      const readdirCalls = [];
      fs.promises.readdir = async function instrumentedReaddir(targetPath, ...args) {
        readdirCalls.push(path.resolve(String(targetPath)));
        await new Promise((r) => setTimeout(r, 25));
        return originalReaddir.call(this, targetPath, ...args);
      };

      const responses = await Promise.all(
        Array.from({ length: 8 }, () => fetch(`${baseUrl}/api/files`))
      );
      for (const res of responses) {
        assert.equal(res.status, 200);
        const body = await res.json();
        const fa = body.files.find((f) => f.name === 'folder_a');
        const fb = body.files.find((f) => f.name === 'folder_b');
        const fc = body.files.find((f) => f.name === 'folder_c');
        assert.equal(fa?.fileCount, 4);
        assert.equal(fb?.fileCount, 5);
        assert.equal(fc?.fileCount, 5);
      }

      const rootPath = path.resolve(UPLOADS_DIR);
      const rootScans = readdirCalls.filter((p) => p === rootPath).length;
      const folderAScans = readdirCalls.filter((p) => p === path.resolve(folderA)).length;
      const folderBScans = readdirCalls.filter((p) => p === path.resolve(folderB)).length;
      const folderCScans = readdirCalls.filter((p) => p === path.resolve(folderC)).length;

      assert.equal(rootScans, 1, `Expected 1 top-level readdir, got ${rootScans}`);
      assert.equal(folderAScans, 1, `Expected 1 modified-folder scan for folder_a, got ${folderAScans}`);
      assert.equal(folderBScans, 0, `Expected 0 scans for unmodified folder_b, got ${folderBScans}`);
      assert.equal(folderCScans, 0, `Expected 0 scans for unmodified folder_c, got ${folderCScans}`);
    } finally {
      fs.promises.readdir = originalReaddir;
      await new Promise((resolve) => testServer.close(resolve));
    }
  });

  it('invalidates cachedFilesList on top-level loose file upload and delete without evicting folder stats', async () => {
    const { testServer, baseUrl } = await createServer();
    const originalReaddir = fs.promises.readdir;

    try {
      const folderKeep = populateFolder('folder_keep', 4, 'keep');

      // Force a fresh scan so folder_keep is populated into dirStatsCache
      const primeFile = path.join(UPLOADS_DIR, 'prime_keep.txt');
      fs.writeFileSync(primeFile, 'prime');
      await fetch(`${baseUrl}/api/files/delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: 'prime_keep.txt' }),
      });

      const warmRes = await fetch(`${baseUrl}/api/files`);
      assert.equal(warmRes.status, 200);
      const warmData = await warmRes.json();
      assert.equal(warmData.files.find((f) => f.name === 'folder_keep')?.fileCount, 4);

      // Upload a top-level loose file via POST /api/upload
      const form = new FormData();
      form.append('files', new Blob(['hello loose world'], { type: 'text/plain' }), 'loose_note.txt');
      const uploadRes = await fetch(`${baseUrl}/api/upload`, { method: 'POST', body: form });
      assert.equal(uploadRes.status, 200);
      const uploadData = await uploadRes.json();
      const uploadedName = uploadData.files[0].name;

      const readdirCalls = [];
      fs.promises.readdir = async function instrumentedReaddir(targetPath, ...args) {
        readdirCalls.push(path.resolve(String(targetPath)));
        return originalReaddir.call(this, targetPath, ...args);
      };

      const afterUploadRes = await fetch(`${baseUrl}/api/files`);
      assert.equal(afterUploadRes.status, 200);
      const afterUploadData = await afterUploadRes.json();
      assert.ok(afterUploadData.files.some((f) => f.name === uploadedName && !f.isDirectory));
      assert.equal(
        readdirCalls.filter((p) => p === path.resolve(folderKeep)).length,
        0,
        'Top-level loose file upload must not evict unrelated folder_keep from dirStatsCache'
      );

      // Now delete the top-level loose file
      readdirCalls.length = 0;
      const deleteRes = await fetch(`${baseUrl}/api/files/delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: uploadedName }),
      });
      assert.equal(deleteRes.status, 200);

      const afterDeleteRes = await fetch(`${baseUrl}/api/files`);
      assert.equal(afterDeleteRes.status, 200);
      const afterDeleteData = await afterDeleteRes.json();
      assert.ok(!afterDeleteData.files.some((f) => f.name === uploadedName));
      assert.equal(
        readdirCalls.filter((p) => p === path.resolve(folderKeep)).length,
        0,
        'Top-level loose file delete must not evict unrelated folder_keep from dirStatsCache'
      );
    } finally {
      fs.promises.readdir = originalReaddir;
      await new Promise((resolve) => testServer.close(resolve));
    }
  });

  it('prevents stale scan results from populating cachedFilesList when a mutation occurs mid-scan', async () => {
    const { testServer, baseUrl } = await createServer();
    const originalReaddir = fs.promises.readdir;

    try {
      const targetFile = path.join(UPLOADS_DIR, 'race_target.txt');
      fs.writeFileSync(targetFile, 'before-delete');

      // Invalidate cache cleanly via a delete of a dummy file
      const dummy = path.join(UPLOADS_DIR, 'race_dummy.txt');
      fs.writeFileSync(dummy, 'tmp');
      await fetch(`${baseUrl}/api/files/delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: 'race_dummy.txt' }),
      });

      let releaseFirstScan;
      const firstScanStarted = new Promise((resolve) => {
        const firstScanGate = new Promise((resGate) => {
          releaseFirstScan = resGate;
        });
        let intercepted = false;
        fs.promises.readdir = async function pausedReaddir(targetPath, ...args) {
          const result = await originalReaddir.call(this, targetPath, ...args);
          if (!intercepted && path.resolve(String(targetPath)) === path.resolve(UPLOADS_DIR)) {
            intercepted = true;
            resolve();
            await firstScanGate;
          }
          return result;
        };
      });

      // Start first GET /api/files (reads directory while race_target.txt still exists, then pauses)
      const firstReqPromise = fetch(`${baseUrl}/api/files`);
      await firstScanStarted;

      // Perform a mutation while the first scan is still in-flight
      const delRes = await fetch(`${baseUrl}/api/files/delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: 'race_target.txt' }),
      });
      assert.equal(delRes.status, 200);

      // Release the first scan so it completes AFTER the mutation
      releaseFirstScan();
      const firstRes = await firstReqPromise;
      assert.equal(firstRes.status, 200);

      // Restore readdir and verify the next GET /api/files returns the accurate post-mutation state
      fs.promises.readdir = originalReaddir;
      const nextRes = await fetch(`${baseUrl}/api/files`);
      assert.equal(nextRes.status, 200);
      const nextData = await nextRes.json();
      assert.ok(
        !nextData.files.some((f) => f.name === 'race_target.txt'),
        'Stale in-flight scan must not overwrite cachedFilesList after a concurrent mutation'
      );
    } finally {
      fs.promises.readdir = originalReaddir;
      await new Promise((resolve) => testServer.close(resolve));
    }
  });

  it('clears inflightFilesListPromise in finally so failed scans do not block subsequent requests', async () => {
    const { testServer, baseUrl } = await createServer();
    const originalReaddir = fs.promises.readdir;

    try {
      // Force cache invalidation
      const tmpFile = path.join(UPLOADS_DIR, 'err_recovery_tmp.txt');
      fs.writeFileSync(tmpFile, 'tmp');
      await fetch(`${baseUrl}/api/files/delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: 'err_recovery_tmp.txt' }),
      });

      let shouldFail = true;
      fs.promises.readdir = async function failingReaddir(targetPath, ...args) {
        if (shouldFail && path.resolve(String(targetPath)) === path.resolve(UPLOADS_DIR)) {
          await new Promise((r) => setTimeout(r, 15));
          throw new Error('Simulated EIO');
        }
        return originalReaddir.call(this, targetPath, ...args);
      };

      const failedResponses = await Promise.all([
        fetch(`${baseUrl}/api/files`),
        fetch(`${baseUrl}/api/files`),
      ]);
      for (const res of failedResponses) {
        assert.equal(res.status, 500);
      }

      // Subsequent request must recover and succeed
      shouldFail = false;
      const recoveryRes = await fetch(`${baseUrl}/api/files`);
      assert.equal(recoveryRes.status, 200);
      const recoveryData = await recoveryRes.json();
      assert.ok(Array.isArray(recoveryData.files));
    } finally {
      fs.promises.readdir = originalReaddir;
      await new Promise((resolve) => testServer.close(resolve));
    }
  });

  it('shares getDirectoryStatsAsync across concurrent non-host peers with targeted files while preserving visibility', async () => {
    const { testServer, baseUrl } = await createServer();
    const originalReaddir = fs.promises.readdir;

    try {
      const sharedFolder = populateFolder('shared_peer_folder', 6, 'shared');
      const privateFolder = populateFolder('private_peer_folder', 2, 'secret');
      fs.writeFileSync(path.join(UPLOADS_DIR, 'secret_for_alice.txt'), 'alice-only');

      // Mark private_peer_folder files and secret_for_alice.txt as targeted to peer_alice
      stateStore.setTargetedFile('secret_for_alice.txt', { recipientIds: ['peer_alice'] });
      stateStore.setTargetedFile('private_peer_folder/file_0.txt', { recipientIds: ['peer_alice'] });
      stateStore.setTargetedFile('private_peer_folder/file_1.txt', { recipientIds: ['peer_alice'] });

      // Invalidate shared_peer_folder by uploading & deleting a file inside it
      fs.writeFileSync(path.join(sharedFolder, 'temp_kick.txt'), 'kick');
      await fetch(`${baseUrl}/api/files/delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: 'shared_peer_folder/temp_kick.txt' }),
      });

      const sharedFolderWalks = [];
      fs.promises.readdir = async function instrumentedReaddir(targetPath, ...args) {
        const resolved = path.resolve(String(targetPath));
        if (resolved === path.resolve(sharedFolder)) {
          sharedFolderWalks.push(resolved);
          await new Promise((r) => setTimeout(r, 30));
        }
        return originalReaddir.call(this, targetPath, ...args);
      };

      // Fire 4 concurrent non-host requests (2 unauthorized peers, 2 authorized peer_alice)
      const [bob1, bob2, alice1, alice2] = await Promise.all([
        fetch(`${baseUrl}/api/files`, {
          headers: { 'x-airbridge-simulated-peer': 'true', 'x-airbridge-device-id': 'peer_bob' },
        }),
        fetch(`${baseUrl}/api/files`, {
          headers: { 'x-airbridge-simulated-peer': 'true', 'x-airbridge-device-id': 'peer_charlie' },
        }),
        fetch(`${baseUrl}/api/files`, {
          headers: { 'x-airbridge-simulated-peer': 'true', 'x-airbridge-device-id': 'peer_alice' },
        }),
        fetch(`${baseUrl}/api/files`, {
          headers: { 'x-airbridge-simulated-peer': 'true', 'x-airbridge-device-id': 'peer_alice' },
        }),
      ]);

      const bob1Data = await bob1.json();
      const bob2Data = await bob2.json();
      const alice1Data = await alice1.json();
      const alice2Data = await alice2.json();

      // Unauthorized peers must NOT see targeted files or private folders
      for (const data of [bob1Data, bob2Data]) {
        assert.ok(!data.files.some((f) => f.name === 'secret_for_alice.txt'));
        assert.ok(!data.files.some((f) => f.name === 'private_peer_folder'));
        assert.equal(data.files.find((f) => f.name === 'shared_peer_folder')?.fileCount, 6);
      }

      // Authorized peer_alice MUST see targeted files and private folders
      for (const data of [alice1Data, alice2Data]) {
        assert.ok(data.files.some((f) => f.name === 'secret_for_alice.txt'));
        assert.equal(data.files.find((f) => f.name === 'private_peer_folder')?.fileCount, 2);
        assert.equal(data.files.find((f) => f.name === 'shared_peer_folder')?.fileCount, 6);
      }

      // All 4 concurrent non-host requests must share a single getDirectoryStatsAsync walk for shared_peer_folder
      assert.equal(
        sharedFolderWalks.length,
        1,
        `Expected 1 shared directory walk for shared_peer_folder across 4 concurrent peers, got ${sharedFolderWalks.length}`
      );
    } finally {
      fs.promises.readdir = originalReaddir;
      stateStore.removeTargetedFile('secret_for_alice.txt');
      stateStore.removeTargetedFile('private_peer_folder/file_0.txt');
      stateStore.removeTargetedFile('private_peer_folder/file_1.txt');
      await new Promise((resolve) => testServer.close(resolve));
    }
  });

  it('evicts only affected folders on bulk-delete and chunked folder upload', async () => {
    const { testServer, baseUrl } = await createServer();
    const originalReaddir = fs.promises.readdir;

    try {
      const bulkFolderA = populateFolder('bulk_scoped_a', 3, 'ba');
      const bulkFolderB = populateFolder('bulk_scoped_b', 3, 'bb');
      fs.writeFileSync(path.join(UPLOADS_DIR, 'bulk_loose.txt'), 'loose');

      // Force a fresh scan so both folders are cached
      const primeFile = path.join(UPLOADS_DIR, 'prime_bulk.txt');
      fs.writeFileSync(primeFile, 'prime');
      await fetch(`${baseUrl}/api/files/delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: 'prime_bulk.txt' }),
      });
      const warmRes = await fetch(`${baseUrl}/api/files`);
      assert.equal(warmRes.status, 200);
      const warmData = await warmRes.json();
      assert.equal(warmData.files.find((f) => f.name === 'bulk_scoped_a')?.fileCount, 3);
      assert.equal(warmData.files.find((f) => f.name === 'bulk_scoped_b')?.fileCount, 3);

      // Bulk delete one file inside bulk_scoped_a and one top-level loose file
      const bulkDelRes = await fetch(`${baseUrl}/api/files/bulk-delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filenames: ['bulk_scoped_a/file_0.txt', 'bulk_loose.txt'] }),
      });
      assert.equal(bulkDelRes.status, 200);

      const readdirCalls = [];
      fs.promises.readdir = async function instrumentedReaddir(targetPath, ...args) {
        readdirCalls.push(path.resolve(String(targetPath)));
        return originalReaddir.call(this, targetPath, ...args);
      };

      const afterBulkRes = await fetch(`${baseUrl}/api/files`);
      assert.equal(afterBulkRes.status, 200);
      const afterBulkData = await afterBulkRes.json();
      assert.equal(afterBulkData.files.find((f) => f.name === 'bulk_scoped_a')?.fileCount, 2);
      assert.equal(afterBulkData.files.find((f) => f.name === 'bulk_scoped_b')?.fileCount, 3);
      assert.equal(readdirCalls.filter((p) => p === path.resolve(bulkFolderA)).length, 1);
      assert.equal(readdirCalls.filter((p) => p === path.resolve(bulkFolderB)).length, 0);

      // Upload a chunked file into bulk_scoped_a and verify bulk_scoped_b is still not re-walked
      readdirCalls.length = 0;
      const chunkPayload = 'chunked-file-content';
      const chunkForm = new FormData();
      chunkForm.append('chunk', new Blob([chunkPayload], { type: 'text/plain' }), 'new_in_a.txt');
      chunkForm.append('fileId', 'chunk_scoped_test_01');
      chunkForm.append('chunkIndex', '0');
      chunkForm.append('totalChunks', '1');
      chunkForm.append('chunkSize', String(chunkPayload.length));
      chunkForm.append('fileSize', String(chunkPayload.length));
      chunkForm.append('filename', 'new_in_a.txt');
      chunkForm.append('relativePath', 'bulk_scoped_a/new_in_a.txt');
      const chunkRes = await fetch(`${baseUrl}/api/upload-parallel`, {
        method: 'POST',
        body: chunkForm,
      });
      assert.equal(chunkRes.status, 200);

      const afterChunkRes = await fetch(`${baseUrl}/api/files`);
      assert.equal(afterChunkRes.status, 200);
      const afterChunkData = await afterChunkRes.json();
      assert.equal(afterChunkData.files.find((f) => f.name === 'bulk_scoped_a')?.fileCount, 3);
      assert.equal(readdirCalls.filter((p) => p === path.resolve(bulkFolderA)).length, 1);
      assert.equal(readdirCalls.filter((p) => p === path.resolve(bulkFolderB)).length, 0);
    } finally {
      fs.promises.readdir = originalReaddir;
      await new Promise((resolve) => testServer.close(resolve));
    }
  });
});
